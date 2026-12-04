'use strict';
const https = require('node:https');
const { BrokerError, fail } = require('./errors');
const { tokenText } = require('./whatsapp-secrets');
const C = require('./meta-marketing-contract');
const FIELDS = Object.freeze({ ad_account: 'id,account_id,name,account_status,currency,timezone_name',
  facebook_page: 'id,name', instagram_business: 'id,name,username', instagram_parent: 'id,instagram_business_account',
  instagram_profile: 'id,name,username,profile_picture_url', capi_dataset: 'id' });
function createMetaMarketingHttp({ request = https.request, timeoutMs = 8000,pacer,appId,now=Date.now,authorize=()=>{},graphVersion,beforePost,onPost } = {}) {
  if(graphVersion!==undefined&&!/^v(?:24|25|26|27)\.0$/.test(graphVersion))fail('invalid_request');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) fail('invalid_request');
  const pacing=require('./meta-marketing-graph-pacing').scoped({pacer,request,now},appId);request=pacing.request;
  // Reuse only the fixed inspection protocol; no WhatsApp send action is exposed.
  const inspect = require('./whatsapp-http').createWhatsappHttp({ request, timeoutMs });
  const execute=async input => {
    if (!input || Object.keys(input).some(key => !['action', 'id', 'token', 'proof', 'candidate', 'signal', 'event'].includes(key))) fail('invalid_request');
    const isPost=input.action==='capi_event';
    if (!isPost && Object.hasOwn(input,'event')) fail('invalid_request');
    if (input.action === 'inspect' && !graphVersion) return inspect(input);
    if(input.action==='inspect')return require('./meta-marketing-business-inspect-http').inspect({input,request,timeoutMs,graphVersion});
    const { action, id, token, proof, signal } = input;
    if ((!isPost && !Object.hasOwn(FIELDS, action)) || !C.graphId(id) || input.candidate !== undefined || !Buffer.isBuffer(token)
      || !tokenText(token.toString('utf8')) || typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof)) fail('invalid_request');
    if (signal?.aborted) fail('provider_timeout');
    const query = new URLSearchParams({ ...(isPost ? {} : { fields: FIELDS[action] }), appsecret_proof: proof });
    const body = isPost ? Buffer.from(JSON.stringify({data:[input.event]})) : null;
    return new Promise((resolve, reject) => {
      let req, response, timer, settled = false;
      const chunks = [];
      const finish = (error, value) => {
        if (settled) return;
        settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
        for(const chunk of chunks)chunk.fill(0);
        error ? reject(error) : resolve(value);
      };
      const abort = () => { finish(new BrokerError('provider_timeout')); response?.destroy(); req?.destroy(); };
      timer = setTimeout(abort, timeoutMs); timer.unref?.();
      try {
        if (isPost) onPost();
        req = request({ protocol: 'https:', hostname: 'graph.facebook.com', port: 443, method: isPost ? 'POST' : 'GET',
          path: `/${graphVersion||C.GRAPH_VERSION}/${action === 'ad_account' ? 'act_' : ''}${id}${isPost ? '/events' : ''}?${query}`, agent: false,
          rejectUnauthorized: true, minVersion: 'TLSv1.2', headers: { authorization: 'Bearer ' + token.toString('utf8'),
            accept: 'application/json', 'accept-encoding': 'identity',
            ...(body ? {'content-type':'application/json','content-length':body.length} : {}) } }, res => {
          response = res;
          if(settled){res.destroy();return;}
          if (String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json'
            || !['', 'identity'].includes(String(res.headers['content-encoding'] || '').toLowerCase())
            || res.statusCode >= 300 && res.statusCode < 400) { finish(new BrokerError('provider_failed')); res.destroy(); req?.destroy(); return; }
          let bytes = 0;
          res.on('data', chunk => { bytes += chunk.length;
            if (bytes > 131072) { chunk.fill(0); finish(new BrokerError('provider_failed')); res.destroy(); req?.destroy(); }
            else if (!settled) chunks.push(chunk);
            else chunk.fill(0);
          });
          res.on('aborted', () => finish(new BrokerError('provider_failed'))); res.on('error', () => finish(new BrokerError('provider_failed')));
          res.on('end', () => {
            if (settled) return;
            let raw;
            try {
              raw=Buffer.concat(chunks);
              const value = JSON.parse(raw.toString('utf8'));
              if (!value || typeof value !== 'object' || Array.isArray(value)) fail('provider_failed');
              if ([190, 102].includes(value.error?.code)) fail('credential_revoked');
              if ([401, 403].includes(res.statusCode) || [10, 200].includes(value.error?.code)) fail('provider_unauthorized');
              if (res.statusCode === 429 || [4, 17, 32, 613].includes(value.error?.code)) fail('rate_limited');
              if (res.statusCode !== 200 || value.error) fail('provider_failed');
              finish(null, value);
            } catch (error) { finish(error instanceof BrokerError ? error : new BrokerError('provider_failed')); }
            finally { raw?.fill(0); }
          });
        });
        req.on('error', () => finish(new BrokerError('provider_failed')));
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted || settled) abort();
        else if (body) req.end(body);
        else req.end();
      } catch { finish(new BrokerError('provider_failed')); req?.destroy(); }
    }).finally(()=>body?.fill(0));
  };
  return input=>pacing.run(input?.signal,async()=>{
    if(input?.action==='capi_event'){
      if(typeof beforePost!=='function'||typeof onPost!=='function')fail('operation_denied');
      await beforePost();
      authorize();
    }
    return execute(input);
  },authorize);
}
module.exports = { createMetaMarketingHttp };

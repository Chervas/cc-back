'use strict';
const K=require('./meta-marketing-credential-shape');
const https = require('node:https');
const { BrokerError, fail } = require('./errors'), { tokenText } = require('./whatsapp-secrets');
const C = require('./meta-marketing-oauth-contract'), M = require('./meta-marketing-contract');
function createMetaMarketingOAuthHttp({ request = https.request, timeoutMs = 8000, now = () => Date.now(),pacer,agencyBootstrap } = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) fail('invalid_request');
  async function exchange(params, signal, { version = M.GRAPH_VERSION, beforeDispatch, requireExpiry, revocation } = {}) {
    if (signal.aborted) fail('provider_timeout');
    const pacing = require('./meta-marketing-graph-pacing').scoped({ pacer, request, now }, params.client_id);
    const dispatch = () => new Promise((resolve, reject) => {
      let req, response, timer, settled = false, bytes = 0; const chunks = [];
      const finish = (error, value) => {
        if (settled) return; settled = true; clearTimeout(timer); signal.removeEventListener('abort', abort);
        for (const chunk of chunks) chunk.fill(0); chunks.length = 0; error ? reject(error) : resolve(value);
      };
      const abort = () => { finish(new BrokerError('provider_timeout')); response?.destroy(); req?.destroy(); };
      timer = setTimeout(abort, timeoutMs); timer.unref?.();
      try {
        req = pacing.request({ protocol: 'https:', hostname: 'graph.facebook.com', port: 443, method: 'GET',
          path: `/${version}/oauth/${revocation ? 'revoke' : 'access_token'}?${new URLSearchParams(params)}`, agent: false,
          rejectUnauthorized: true, minVersion: 'TLSv1.2', headers: { accept: 'application/json', 'accept-encoding': 'identity' } }, res => {
          response = res;
          if (settled) { res.destroy(); return; }
          if (res.statusCode !== 200 || String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json'
            || !['', 'identity'].includes(String(res.headers['content-encoding'] || '').toLowerCase())) {
            finish(new BrokerError(res.statusCode === 429 ? 'rate_limited' : 'provider_failed')); res.destroy(); req?.destroy(); return;
          }
          res.on('data', chunk => { bytes += chunk.length;
            if (bytes > 32768) { finish(new BrokerError('provider_failed')); chunk.fill(0); res.destroy(); req?.destroy(); }
            else if (!settled) chunks.push(chunk);
          });
          res.on('aborted', () => finish(new BrokerError('provider_failed'))); res.on('error', () => finish(new BrokerError('provider_failed')));
          res.on('end', () => {
            if (settled) return; let raw;
            try {
              raw = Buffer.concat(chunks); const value = JSON.parse(raw.toString('utf8'));
              if(pacer&&[4,17,32,613].includes(value?.error?.code))fail('rate_limited');
              if (revocation) {
                if (!C.exact(value, 'success') || ![true, 'true'].includes(value.success)) fail('provider_failed');
                finish(null, true);
                return;
              }
              if (!value || value.error || !tokenText(value.access_token) || value.token_type !== undefined && value.token_type.toLowerCase?.() !== 'bearer') fail('oauth_credentials_incomplete');
              const expiries = [value.expires_in, value.expires].filter(v => v !== undefined);
              if (requireExpiry && (value.token_type !== 'bearer' || !Number.isSafeInteger(value.expires_in))) fail('oauth_credentials_incomplete');
              if (expiries.some(v => !Number.isSafeInteger(v) || v <= 0 || v > 366 * 86400)) fail('oauth_credentials_incomplete');
              finish(null, { token: Buffer.from(value.access_token), expiresAt: expiries.length ? now() + Math.min(...expiries) * 1000 : null });
              delete value.access_token;
            } catch (e) { finish(new BrokerError(e instanceof BrokerError ? e.code : 'provider_failed')); }
            finally { raw?.fill(0); }
          });
        });
        req.on('error', () => finish(new BrokerError('provider_failed'))); signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted || settled) abort(); else req.end();
      } catch (error) { finish(error instanceof BrokerError ? error : new BrokerError('provider_failed')); req?.destroy(); }
    });
    return pacing.run(signal, async () => {
      if (beforeDispatch) await beforeDispatch();
      if (signal.aborted) fail('provider_timeout');
      return dispatch();
    });
  }
  return {
    async revokePreviousCapiToken({ binding, entry, token, previousToken, appSecret, signal, beforeDispatch }) {
      if (entry.appId !== K.bindingFor(binding).appId || typeof beforeDispatch !== 'function' || !(signal instanceof AbortSignal)
        || ![token, previousToken].every(value => Buffer.isBuffer(value) && tokenText(value.toString('utf8')))
        || token.equals(previousToken) || !Buffer.isBuffer(appSecret) || !/^[a-f0-9]{32}$/.test(appSecret.toString('ascii'))) fail('invalid_request');
      return exchange({ client_id: entry.appId, client_secret: appSecret.toString('ascii'),
        access_token: token.toString('utf8'), revoke_token: previousToken.toString('utf8') }, signal,
      { version: K.graphVersion(binding), revocation: true, beforeDispatch });
    },
    async withRefreshedCapiToken({ binding, entry, token, appSecret, signal, beforeDispatch }, work) {
      const owner = K.bindingFor(binding);
      if (entry.appId !== owner.appId || typeof beforeDispatch !== 'function' || typeof work !== 'function'
        || !(signal instanceof AbortSignal) || !Buffer.isBuffer(token) || !tokenText(token.toString('utf8'))
        || !Buffer.isBuffer(appSecret) || !/^[a-f0-9]{32}$/.test(appSecret.toString('ascii'))) fail('invalid_request');
      let candidate;
      try {
        candidate = await exchange({ client_id: entry.appId, client_secret: appSecret.toString('ascii'),
          grant_type: 'fb_exchange_token', fb_exchange_token: token.toString('utf8'), set_token_expires_in_60_days: 'true' },
        signal, { version: K.graphVersion(binding), beforeDispatch, requireExpiry: true });
        if (signal.aborted) fail('provider_timeout');
        if (candidate.token.equals(token) || candidate.expiresAt === null
          || candidate.expiresAt <= now() || candidate.expiresAt > now() + 61 * 86400000) fail('oauth_credentials_incomplete');
        const result = await work(candidate.token, candidate.expiresAt);
        if (JSON.stringify(result)?.includes(candidate.token.toString('utf8'))) fail('provider_failed');
        return result;
      } catch (error) { throw require('./meta-marketing-graph-pacing').safeError(error); }
      finally { candidate?.token.fill(0); }
    },
    verifyBusiness:input=>require('./meta-marketing-agency-contract').isBinding(input.binding)?require('./meta-marketing-agency-http').createMetaMarketingAgencyHttp({request,timeoutMs,now,pacer,bootstrap:agencyBootstrap}).verifyPages(input):Promise.resolve(true),
    discover: require('./meta-marketing-discovery-http').createMetaMarketingDiscoveryHttp({ request, timeoutMs, now,pacer }),
    readCandidate: require('./meta-marketing-candidate-read-http').createMetaMarketingCandidateReadHttp({ request, timeoutMs, now,pacer }),
    async withExchangedToken({ binding, flowId, code, appSecret, signal: callerSignal,authorize=()=>{},inspectQuickChat }, work) {
      if(require('./meta-marketing-agency-contract').isBinding(binding))return require('./meta-marketing-agency-http').createMetaMarketingAgencyHttp({request,timeoutMs,now,pacer,bootstrap:agencyBootstrap}).withExchangedToken({binding,flowId,code,appSecret,signal:callerSignal||AbortSignal.timeout(25000),authorize},work);
      if(K.business(binding))return require('./meta-marketing-business-http').createMetaMarketingBusinessHttp({request,timeoutMs,now,pacer}).withExchangedToken({binding,code,appSecret,signal:callerSignal||AbortSignal.timeout(25000),authorize},work);
      const b = C.bindingFor(binding);
      if (!Buffer.isBuffer(code) || !/^[\x21-\x7e]{1,4096}$/.test(code.toString('latin1'))
        || !Buffer.isBuffer(appSecret) || !/^[a-f0-9]{32}$/.test(appSecret.toString('latin1'))
        || callerSignal !== undefined && !(callerSignal instanceof AbortSignal) || typeof work !== 'function') fail('invalid_request');
      const ownCode = Buffer.from(code), ownApp = Buffer.from(appSecret);
      const signal = AbortSignal.any([AbortSignal.timeout(25000), ...(callerSignal ? [callerSignal] : [])]);
      let short, long, applicationToken, borrowed, abortWork;
      const wipe = () => { ownCode.fill(0); ownApp.fill(0); short?.token.fill(0); long?.token.fill(0); applicationToken?.fill(0); borrowed?.fill(0); };
      signal.addEventListener('abort', wipe, { once: true });
      try {
        const inspect=require('./meta-marketing-http').createMetaMarketingHttp({request,timeoutMs,pacer,appId:b.appId,now});
        short = await exchange({ client_id: b.appId, client_secret: ownApp.toString('ascii'), redirect_uri: b.redirectUri, code: ownCode.toString('ascii') }, signal);
        if (signal.aborted) fail('provider_timeout');
        long = await exchange({ client_id: b.appId, client_secret: ownApp.toString('ascii'), grant_type: 'fb_exchange_token', fb_exchange_token: short.token.toString('utf8') }, signal);
        if (signal.aborted) fail('provider_timeout');
        applicationToken = Buffer.concat([Buffer.from(b.appId + '|'), ownApp]);
        let inspected;
        try { inspected = await inspect({ action: 'inspect', id: b.appId, token: applicationToken, candidate: long.token, signal }); }
        catch (error) { if (error?.code === 'credential_revoked') fail('secret_unavailable'); throw error; }
        if (signal.aborted) fail('provider_timeout');
        const metadata = C.inspected(inspected, binding, now());
        const quickChatProof = inspectQuickChat?.(inspected);
        if (long.expiresAt !== null) metadata.expiresAt = Math.min(metadata.expiresAt ?? long.expiresAt, long.expiresAt);
        const assertFresh = () => { if (signal.aborted) fail('provider_timeout');
          if ([metadata.expiresAt, metadata.dataAccessExpiresAt].some(v => v !== null && v <= now())) fail('credential_revoked'); };
        assertFresh(); borrowed = Buffer.from(long.token);
        const result = await Promise.race([Promise.resolve().then(() => { assertFresh(); return work(borrowed, metadata, signal, quickChatProof); }),
          new Promise((resolve, reject) => { abortWork = () => reject(new BrokerError('provider_timeout')); signal.addEventListener('abort', abortWork, { once: true }); if (signal.aborted) abortWork(); })]);
        assertFresh(); const encoded = JSON.stringify(result);
        if (typeof encoded !== 'string' || [ownCode, ownApp, short.token, long.token].some(v => encoded.includes(v.toString('utf8')))) fail('provider_failed');
        return result;
      } catch (e) { throw require('./meta-marketing-graph-pacing').safeError(e); }
      finally { if (abortWork) signal.removeEventListener('abort', abortWork); signal.removeEventListener('abort', wipe); wipe(); }
    },
  };
}
module.exports = { createMetaMarketingOAuthHttp };

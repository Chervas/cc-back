'use strict';
const { setTimeout: delay } = require('node:timers/promises');
const K=require('./meta-marketing-credential-shape');
const { DescribeSecretCommand, GetSecretValueCommand, PutSecretValueCommand, ListSecretVersionIdsCommand, UpdateSecretVersionStageCommand } = require('@aws-sdk/client-secrets-manager');
const { BrokerError, fail } = require('./errors'); const C = require('./meta-marketing-oauth-contract');
const { tokenText } = require('./whatsapp-secrets');
const RETENTION_VISIBILITY_DELAYS = [75, 150, 300];
function createMetaMarketingOAuthSecrets({ client, accountId, prefix, kmsKeyArn }) {
  if (!/^\d{12}$/.test(accountId) || !/^\/clinicaclick\/integrations\/prod\/meta-marketing\/(dev|staging)\/$/.test(prefix)
    || !new RegExp(`^arn:aws:kms:eu-west-3:${accountId}:key/[a-f0-9-]+$`).test(kmsKeyArn)) fail('invalid_request');
  const base = `arn:aws:secretsmanager:eu-west-3:${accountId}:secret:${prefix}`;
  const cleanError = e => {const safe=new BrokerError(e instanceof BrokerError ? new BrokerError(e.code).code : 'secret_unavailable');
    if(e instanceof BrokerError&&e.knownNotApplied===true)Object.defineProperty(safe,'knownNotApplied',{value:true});
    if(safe.code==='rate_limited'&&Number.isSafeInteger(e.retryAfterMs)&&e.retryAfterMs>0&&e.retryAfterMs<=86400000)safe.retryAfterMs=e.retryAfterMs;return safe;};
  const check = signal => { if (signal?.aborted) fail('provider_timeout'); };
  function arn(value) {
    if (typeof value !== 'string' || !value.startsWith(base) || value.length > 2048 || !/^[A-Za-z0-9/_+=.@-]+$/.test(value.slice(base.length))) fail('secret_unavailable');
    return value;
  }
  async function describe(id, signal) {
    check(signal); const value = await client.send(new DescribeSecretCommand({ SecretId: arn(id) }), { abortSignal: signal }); check(signal);
    if (value.ARN !== id || value.KmsKeyId !== kmsKeyArn || value.DeletedDate || !value.VersionIdsToStages) fail('secret_unavailable');
    return value;
  }
  function hasRetentionStage(info, version, stage) {
    const stages = info.VersionIdsToStages[version];
    if (!Array.isArray(stages) || stages.includes('AWSCURRENT') || stages.includes('AWSPREVIOUS')
        || Object.entries(info.VersionIdsToStages).some(([owner, labels]) => owner !== version && labels.includes(stage))) {
      fail('secret_version_changed');
    }
    return stages.includes(stage);
  }
  async function verifyStage(id, version, stage, signal, visibilityDelays = null) {
    for (;;) {
      const info = await describe(id, signal);
      const visible = visibilityDelays
        ? hasRetentionStage(info, version, stage)
        : !stage || info.VersionIdsToStages[version]?.includes(stage);
      if (visible) return;
      if (!visibilityDelays?.length) fail('secret_version_changed');
      try { await delay(visibilityDelays.shift(), undefined, { signal }); }
      catch (error) { check(signal); throw error; }
    }
  }
  async function read(id, version, stage, signal, visibilityDelays) {
    await verifyStage(id, version, stage, signal, visibilityDelays);
    const value = await client.send(new GetSecretValueCommand({ SecretId: id, VersionId: version, ...(stage ? { VersionStage: stage } : {}) }), { abortSignal: signal }); check(signal);
    const stages = value.VersionStages === undefined ? [] : value.VersionStages;
    if (value.ARN !== id || value.VersionId !== version || !Array.isArray(stages) || stage && !stages.includes(stage)
      || typeof value.SecretString !== 'string' || Buffer.byteLength(value.SecretString) > 65536) fail('secret_unavailable');
    return { ...value, VersionStages: stages };
  }
  async function slot(binding, signal) {
    const b = K.bindingFor(binding); arn(binding.clientSecretArn); const r = await read(binding.secretArn, b.slotVersionId, 'AWSCURRENT', signal);
    const v = JSON.parse(r.SecretString);
    if (!C.exact(v, 'version,provider,connectionRef,scopeKey,clinicSetDigest,appId') || v.version !== 1 || v.provider !== 'meta-marketing-oauth-slot'
      || v.connectionRef !== binding.connectionRef || v.scopeKey !== b.scopeKey || v.clinicSetDigest !== C.clinicDigest(b) || v.appId !== b.appId) fail('secret_unavailable');
    return b;
  }
  async function capacity(binding, signal) {
    const r = await client.send(new ListSecretVersionIdsCommand({ SecretId: arn(binding.secretArn), IncludeDeprecated: true, MaxResults: 100 }), { abortSignal: signal }); check(signal);
    if (r.ARN !== binding.secretArn || !Array.isArray(r.Versions) || r.NextToken || r.Versions.length >= 90) fail('rate_limited');
  }
  function envelope(binding, flow, value, token) {
    const b = K.bindingFor(binding), metadata = K.metadata(value, binding);
    if (!C.uuid(flow.id) || !/^[a-f0-9]{64}$/.test(flow.scope_digest) || flow.clinic_digest !== C.clinicDigest(b)
      || !Number.isSafeInteger(flow.expires_at) || flow.expires_at <= 0
      || !Buffer.isBuffer(token) || !tokenText(token.toString('utf8'))) fail('invalid_request');
    const v = { version: 1, provider: 'meta-marketing-oauth-candidate', flowId: flow.id, connectionRef: binding.connectionRef,
      scopeKey: b.scopeKey, scopeDigest: flow.scope_digest, clinicSetDigest: flow.clinic_digest, authorizationExpiresAt: flow.expires_at,
      ...metadata, accessToken: token.toString('utf8') };
    const body = Buffer.from(JSON.stringify(v)); if (body.length > 65536) { body.fill(0); fail('invalid_request'); }
    return { body, digest: C.hash(body), metadata };
  }
  function validateEnvelope(body, binding, flow) {
    let parsed, token;
    try {
      parsed = JSON.parse(body.toString('utf8')); token = Buffer.from(parsed.accessToken || '');
      const metadata = Object.fromEntries(K.keys(binding).map(k => [k, parsed[k]]));
      const encoded = envelope(binding, flow, metadata, token);
      try { if (!body.equals(encoded.body)) fail('secret_unavailable'); return encoded.metadata; } finally { encoded.body.fill(0); }
    } finally { token?.fill(0); if (parsed && typeof parsed === 'object') delete parsed.accessToken; }
  }
  async function candidate(binding, flow, expectedDigest, signal, work, {requirePending=false,retentionStage=null,visibilityDelays=null}={}) {
    if(typeof requirePending!=='boolean'||retentionStage!==null&&!/^CC_META_CREDENTIAL_[a-f0-9]{32}$/.test(retentionStage)
      ||requirePending&&retentionStage!==null||visibilityDelays!==null&&retentionStage===null)fail('invalid_request');
    const b = await slot(binding, signal);
    const app = await describe(binding.clientSecretArn, signal);
    if (!app.VersionIdsToStages[b.appVersionId]?.includes('AWSCURRENT')) fail('secret_version_changed');
    const requiredStage=retentionStage||(requirePending?'AWSPENDING':null);
    const r = await read(binding.secretArn, flow.id, requiredStage, signal, visibilityDelays);
    // AWSPENDING is a convenience label, never the candidate identity: another
    // attempt may move it. Only the immutable version, digest and flow count.
    if (r.VersionStages.includes('AWSCURRENT') || r.VersionStages.includes('AWSPREVIOUS')) fail('secret_version_changed');
    const body = Buffer.from(r.SecretString); let borrowed, abort;
    try {
      if (!/^[a-f0-9]{64}$/.test(expectedDigest) || C.hash(body) !== expectedDigest) fail('secret_unavailable');
      const metadata = validateEnvelope(body, binding, flow); let result;
      if (work) {
        const parsed = JSON.parse(body.toString('utf8')); borrowed = Buffer.from(parsed.accessToken); delete parsed.accessToken;
        abort = () => borrowed.fill(0); signal?.addEventListener('abort', abort, { once: true }); check(signal);
        result = await work(borrowed, metadata); check(signal);
        const text = JSON.stringify(result); if (typeof text !== 'string' || text.includes(borrowed.toString('utf8'))) fail('secret_unavailable');
      }
      await slot(binding, signal);
      const currentApp = await describe(binding.clientSecretArn, signal);
      if (!currentApp.VersionIdsToStages[b.appVersionId]?.includes('AWSCURRENT')) fail('secret_version_changed');
      // An active enrollment must not depend on an unlabelled version which AWS
      // may garbage-collect. Version/digest remain its identity; this label pins
      // retention and is never moved by enrollment.
      if(requiredStage)await verifyStage(binding.secretArn,flow.id,requiredStage,signal,visibilityDelays);
      return work ? result : { versionId: flow.id, digest: expectedDigest, metadata };
    } finally { if (abort) signal?.removeEventListener('abort', abort); borrowed?.fill(0); body.fill(0); }
  }
  async function application(binding, work, signal, checkCapacity) {
      let secret; let borrowed; let abort;
      try {
        const b = await slot(binding, signal); if (checkCapacity) await capacity(binding, signal);
        const r = await read(binding.clientSecretArn, b.appVersionId, 'AWSCURRENT', signal);
        const value = JSON.parse(r.SecretString);
        if (!C.exact(value, 'version,provider,appId,appSecret') || value.version !== 1 || value.provider !== 'meta-app'
          || value.appId !== b.appId || typeof value.appSecret !== 'string' || !/^[a-f0-9]{32}$/.test(value.appSecret)) fail('secret_unavailable');
        secret = Buffer.from(value.appSecret); borrowed = Buffer.from(secret); delete value.appSecret;
        abort = () => { secret.fill(0); borrowed.fill(0); }; signal?.addEventListener('abort', abort, { once: true }); check(signal);
        const result = await work(borrowed); check(signal);
        const info = await describe(binding.clientSecretArn, signal);
        if (!info.VersionIdsToStages[b.appVersionId]?.includes('AWSCURRENT')) fail('secret_version_changed');
        await slot(binding, signal);
        if (JSON.stringify(result)?.includes(secret.toString('utf8'))) fail('secret_unavailable'); return result;
      } catch (e) { throw cleanError(e); } finally { if (abort) signal?.removeEventListener('abort', abort); secret?.fill(0); borrowed?.fill(0); }
  }
  const capiStage = versionId => 'CC_CAPI_' + versionId.replaceAll('-', '');
  async function withCapiVersion(binding, entry, stage, work, signal) {
    let token;
    const wipe = () => token?.fill(0);
    try {
      if (!entry.secretArn.startsWith(base + 'capi/') || entry.secretArn === binding.secretArn
        || entry.secretArn === binding.clientSecretArn || entry.appId !== K.bindingFor(binding).appId) fail('secret_unavailable');
      return await application(binding, async appSecret => {
        const result = await read(entry.secretArn, entry.versionId, stage, signal);
        const secret = JSON.parse(result.SecretString);
        delete result.SecretString;
        if (!C.exact(secret, 'version,kind,appId,subjectId,datasetId,token') || secret.version !== 1
          || secret.kind !== 'meta-marketing-capi' || !['appId', 'subjectId', 'datasetId'].every(key => secret[key] === entry[key])
          || !tokenText(secret.token)) fail('secret_unavailable');
        token = Buffer.from(secret.token);
        delete secret.token;
        signal.addEventListener('abort', wipe, { once: true });
        check(signal);
        const assertCurrent = async () => {
          await verifyStage(entry.secretArn, entry.versionId, 'AWSCURRENT', signal);
          await verifyStage(binding.clientSecretArn, K.bindingFor(binding).appVersionId, 'AWSCURRENT', signal);
        };
        const assertVersion = () => verifyStage(entry.secretArn, entry.versionId, stage, signal);
        const output = await work({ token, appSecret, assertCurrent, assertVersion });
        await verifyStage(entry.secretArn, entry.versionId, stage, signal);
        if (JSON.stringify(output)?.includes(token.toString('utf8'))) fail('secret_unavailable');
        return output;
      }, signal, false);
    } catch (error) { throw cleanError(error); }
    finally { signal.removeEventListener('abort', wipe); wipe(); }
  }
  return {
    encode: envelope,
    withApplication: (binding, work, signal) => application(binding, work, signal, true),
    async putCapiRotationCandidate(entry, versionId, token, signal) {
      if (!entry.secretArn.startsWith(base + 'capi/') || !C.uuid(versionId) || entry.versionId === versionId
        || !Buffer.isBuffer(token) || !tokenText(token.toString('utf8'))) fail('invalid_request');
      const stage = capiStage(versionId);
      const SecretString = JSON.stringify({ version: 1, kind: 'meta-marketing-capi', appId: entry.appId,
        subjectId: entry.subjectId, datasetId: entry.datasetId, token: token.toString('utf8') });
      try {
        await verifyStage(entry.secretArn, entry.versionId, 'AWSCURRENT', signal);
        await client.send(new PutSecretValueCommand({ SecretId: entry.secretArn, ClientRequestToken: versionId,
          SecretString, VersionStages: [stage] }), { abortSignal: signal });
        const saved = await read(entry.secretArn, versionId, stage, signal, [...RETENTION_VISIBILITY_DELAYS]);
        if (saved.SecretString !== SecretString || saved.VersionStages.includes('AWSCURRENT')) fail('secret_version_changed');
        await verifyStage(entry.secretArn, entry.versionId, 'AWSCURRENT', signal);
      } catch (error) { throw cleanError(error); }
    },
    withCapiCredential: (binding, entry, work, signal) => withCapiVersion(binding, entry, 'AWSCURRENT', work, signal),
    withCapiCandidate: (binding, entry, work, signal) => withCapiVersion(binding, entry, capiStage(entry.versionId), work, signal),
    withPreviousCapiCredential: (binding, entry, work, signal) => withCapiVersion(binding, entry, 'AWSPREVIOUS', work, signal),
    async currentCapiVersion(entry, signal) {
      if (!entry.secretArn.startsWith(base + 'capi/')) fail('secret_unavailable');
      try {
        const info = await describe(entry.secretArn, signal);
        const current = Object.entries(info.VersionIdsToStages).filter(([, labels]) => labels.includes('AWSCURRENT'));
        if (current.length !== 1) fail('secret_version_changed');
        return current[0][0];
      } catch (error) { throw cleanError(error); }
    },
    async promoteCapiCandidate(entry, nextVersion, signal, beforeDispatch) {
      if (!entry.secretArn.startsWith(base + 'capi/') || !C.uuid(nextVersion) || nextVersion === entry.versionId) fail('invalid_request');
      try {
        await verifyStage(entry.secretArn, nextVersion, capiStage(nextVersion), signal);
        await verifyStage(entry.secretArn, entry.versionId, 'AWSCURRENT', signal);
        beforeDispatch();
        await client.send(new UpdateSecretVersionStageCommand({ SecretId: entry.secretArn, VersionStage: 'AWSCURRENT',
          RemoveFromVersionId: entry.versionId, MoveToVersionId: nextVersion }), { abortSignal: signal });
        await verifyStage(entry.secretArn, nextVersion, 'AWSCURRENT', signal);
      } catch (error) { throw cleanError(error); }
    },
    async clearCapiCandidateStage(entry, signal) {
      if (!entry.secretArn.startsWith(base + 'capi/') || !C.uuid(entry.versionId)) fail('invalid_request');
      try {
        const info = await describe(entry.secretArn, signal);
        const labels = info.VersionIdsToStages[entry.versionId];
        if (!labels?.includes('AWSCURRENT')) fail('secret_version_changed');
        const stage = capiStage(entry.versionId);
        if (!labels.includes(stage)) return;
        await client.send(new UpdateSecretVersionStageCommand({ SecretId: entry.secretArn, VersionStage: stage,
          RemoveFromVersionId: entry.versionId }), { abortSignal: signal });
        await verifyStage(entry.secretArn, entry.versionId, 'AWSCURRENT', signal);
      } catch (error) { throw cleanError(error); }
    },
    async withLeadVerification(binding, reference, work, signal) {
      let body,borrowed,abort;
      try {
        const b=await slot(binding,signal);
        if(!C.exact(reference,'secretArn,versionId')||reference.secretArn===binding.secretArn||reference.secretArn===binding.clientSecretArn||!/^[A-Za-z0-9-]{32,64}$/.test(reference.versionId)||typeof work!=='function')fail('invalid_request');
        const result=await read(reference.secretArn,reference.versionId,'AWSCURRENT',signal);body=Buffer.from(result.SecretString);
        const value=JSON.parse(body.toString('utf8'));
        if(!C.exact(value,'version,kind,appId,verifyToken')||value.version!==1||value.kind!=='meta-marketing-leads-webhook-verify'||value.appId!==b.appId||typeof value.verifyToken!=='string'||!/^[A-Za-z0-9_-]{43,128}$/.test(value.verifyToken))fail('secret_unavailable');
        borrowed=Buffer.from(value.verifyToken);delete value.verifyToken;abort=()=>borrowed.fill(0);signal?.addEventListener('abort',abort,{once:true});check(signal);
        const output=await work(borrowed);check(signal);await slot(binding,signal);
        const current=await describe(reference.secretArn,signal);if(!current.VersionIdsToStages[reference.versionId]?.includes('AWSCURRENT'))fail('secret_version_changed');
        if(JSON.stringify(output)?.includes(borrowed.toString('utf8')))fail('secret_unavailable');return output;
      }catch(e){throw cleanError(e);}finally{if(abort)signal?.removeEventListener('abort',abort);borrowed?.fill(0);body?.fill(0);}
    },
    async withCandidate(binding, flow, digest, work, signal, options) {
      try { return await application(binding, appSecret => candidate(binding, flow, digest, signal,
        (token, metadata) => work({ token, appSecret, metadata }),options), signal, false); }
      catch (e) { throw cleanError(e); }
    },
    async preflight(binding, signal) {
      try { await slot(binding, signal); await capacity(binding, signal); const b = K.bindingFor(binding);
        const r = await describe(binding.clientSecretArn, signal); if (!r.VersionIdsToStages[b.appVersionId]?.includes('AWSCURRENT')) fail('secret_version_changed');
      } catch (e) { throw cleanError(e); }
    },
    async retentionCapacity(binding, reserve, signal) {
      try {
        await slot(binding,signal);await capacity(binding,signal);
        if(!Number.isSafeInteger(reserve)||reserve<0||reserve>2)fail('invalid_request');
        const info=await describe(binding.secretArn,signal),labels=new Set(Object.values(info.VersionIdsToStages).flat());
        if(labels.size+reserve>20)fail('rate_limited');
      }catch(e){throw cleanError(e);}
    },
    async retainCandidate(binding,flow,digest,label,signal) {
      try {
        if(!/^CC_META_CREDENTIAL_[a-f0-9]{32}$/.test(label)||!C.uuid(flow?.id))fail('invalid_request');
        await candidate(binding,flow,digest,signal);
        const before=await describe(binding.secretArn,signal),owners=Object.entries(before.VersionIdsToStages).filter(([,stages])=>stages.includes(label));
        if(owners.length&&!(owners.length===1&&owners[0][0]===flow.id))fail('secret_version_changed');
        const retained=owners.length===1;
        if(!retained){
          if(new Set(Object.values(before.VersionIdsToStages).flat()).size>=20)fail('rate_limited');
          // Only the token slot, one immutable candidate version and our custom
          // label. Never move AWSCURRENT/AWSPREVIOUS or touch the app secret.
          const result=await client.send(new UpdateSecretVersionStageCommand({SecretId:binding.secretArn,VersionStage:label,MoveToVersionId:flow.id}),{abortSignal:signal});check(signal);
          if(result.ARN!==binding.secretArn)fail('secret_unavailable');
        }
        // Only a successful stage update permits brief retries for its missing
        // label. Both candidate observations share the same read budget.
        const visibilityDelays=retained?[]:[...RETENTION_VISIBILITY_DELAYS];
        await candidate(binding,flow,digest,signal,undefined,{retentionStage:label,visibilityDelays});
      }catch(e){throw cleanError(e);}
    },
    async stage(binding, flow, encoded, signal) {
      let body;
      try {
        if (!Buffer.isBuffer(encoded?.body) || encoded.body.length > 65536 || C.hash(encoded.body) !== encoded.digest) fail('invalid_request');
        body = Buffer.from(encoded.body); validateEnvelope(body, binding, flow); await slot(binding, signal); await capacity(binding, signal);
        const result = await client.send(new PutSecretValueCommand({ SecretId: binding.secretArn, ClientRequestToken: flow.id,
          SecretString: body.toString('utf8'), VersionStages: ['AWSPENDING'] }), { abortSignal: signal }); check(signal);
        if (result.ARN !== binding.secretArn || result.VersionId !== flow.id || !result.VersionStages?.includes('AWSPENDING')
          || result.VersionStages.includes('AWSCURRENT')) fail('secret_unavailable');
        return await candidate(binding, flow, encoded.digest, signal);
      } catch (e) { throw cleanError(e); } finally { body?.fill(0); }
    },
    async candidate(binding, flow, digest, signal) { try { return await candidate(binding, flow, digest, signal); } catch (e) { throw cleanError(e); } },
    invalidate() {}, // No cache, alternate version, promotion, creation or deletion.
  };
}
module.exports = { createMetaMarketingOAuthSecrets };

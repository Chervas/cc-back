'use strict';
const googleCutoverAdmission = require('./googleCutoverAdmission').application;

// No models, .env loading, AWS SDK, bootstrap or provider tokens in this consumer adapter.
const https = require('node:https');
const { createHash, createPrivateKey, randomUUID, sign } = require('node:crypto');
const aiLimits = require('../../services/integrations-broker/src/ai-limits');
const emailLimits = require('../../services/integrations-broker/src/email-limits');
const publicMediaLimits = require('../../services/integrations-broker/src/public-media-limits');
const activationLimits = require('../../services/integrations-broker/src/whatsapp-activation-limits');
const metaCooldownReads = new Set([
  ...Object.values(require('../../services/integrations-broker/src/meta-marketing-ads-contract').OPERATIONS),
  'meta.marketing.capi.destination.check.v1',
]);
const SAFE_CODES = new Set(['invalid_request', 'invalid_signature', 'scope_denied', 'operation_denied', 'whatsapp_template_not_authorized', 'whatsapp_authorized_phone_unavailable', 'whatsapp_coexistence_profile_unverified', 'connection_blocked', 'asset_revoked',
  'request_replayed', 'idempotency_conflict', 'outcome_unknown', 'rate_limited', 'provider_disabled', 'provider_failed',
  'whatsapp_capacity_concurrency', 'whatsapp_capacity_minute', 'whatsapp_capacity_fairness', 'whatsapp_broker_draining',
  'provider_timeout', 'provider_unauthorized', 'credential_revoked', 'secret_unavailable', 'audit_unavailable', 'internal_error',
  'secret_version_changed', 'oauth_state_invalid', 'oauth_identity_mismatch', 'oauth_credentials_incomplete',
  'oauth_flow_busy', 'oauth_flow_interrupted', 'meta_lead_receipt_review_required',
  'business_profile_mutation_busy', 'business_profile_regular_hours_required', 'business_profile_location_unavailable',
  'optimization_conflict', 'optimization_expired', 'optimization_busy', 'optimization_cooldown',
  'optimization_reviewed', 'optimization_review_pending',
  ...Object.values(require('../../services/integrations-broker/src/whatsapp-provider-errors').PROVIDER_ERRORS),
  ...Object.values(require('../../services/integrations-broker/src/bedrock-errors').PROVIDER_ERRORS),
  ...Object.keys(require('../../services/integrations-broker/src/google-data-manager-validation-errors').CODES)]);
const error = code => Object.assign(new Error(code), { code });
function metaLeadCooldownError(value, status, headers = {}) {
  if (status !== 429 || value?.error?.code !== 'rate_limited') return null;
  const exact = (object, keys) => object && Object.getPrototypeOf(object) === Object.prototype
    && Object.keys(object).sort().join(',') === keys;
  const delay = value.error.retryAfterMs;
  if (!exact(value, 'error') || !exact(value.error, 'code,retryAfterMs')
    || !Number.isSafeInteger(delay) || delay < 1 || delay > 86400000) throw error('broker_response_invalid');
  const header = headers['retry-after'];
  if (header !== undefined && (typeof header !== 'string' || !/^[1-9][0-9]{0,4}$/.test(header)
    || Number(header) !== Math.ceil(delay / 1000))) throw error('broker_response_invalid');
  return Object.assign(error('rate_limited'), { retryAfterMs: delay });
}
function metaMaintenanceCooldownError(value,status,headers={}){
  if(status!==429||value?.error?.code!=='rate_limited')return null;
  if(value&&Object.getPrototypeOf(value)===Object.prototype&&Object.keys(value).join(',')==='error'
    &&value.error&&Object.getPrototypeOf(value.error)===Object.prototype&&Object.keys(value.error).join(',')==='code')return error('rate_limited');
  return metaLeadCooldownError(value,status,headers);
}
function createIntegrationsBrokerClient({ origin, keyId, privateKey, audience, ca, timeoutMs = 15000, transportProfile = 'default' }) {
  const ai = transportProfile === 'ai';
  const email = transportProfile === 'email';
  const publicMedia = transportProfile === 'public-media';
  const onboarding = transportProfile === 'whatsapp-onboarding';
  const whatsapp = transportProfile === 'whatsapp-authorized';
  const metaMarketing = transportProfile === 'meta-marketing';
  const maxTimeout = ai ? aiLimits.MAX_TIMEOUT_MS : onboarding ? activationLimits.CLIENT_TIMEOUT_MS
    : publicMedia ? publicMediaLimits.MAX_TIMEOUT_MS : 30000;
  let base; let key;
  try {
    base = new URL(origin); key = createPrivateKey(privateKey);
    if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash
      || key.asymmetricKeyType !== 'ed25519' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(keyId)
      || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(audience) || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimeout
      || !['default', 'ai', 'email', 'public-media', 'whatsapp-onboarding', 'whatsapp-authorized', 'meta-marketing'].includes(transportProfile)) throw Error();
  } catch { throw error('broker_configuration_invalid'); }
  const executeOriginal = (command, options = {}) => {
      const operationLimit = onboarding && command.operation !== activationLimits.ACTIVATE ? 30000 : maxTimeout;
      const budget = options.timeoutMs === undefined ? Math.min(timeoutMs, operationLimit) : options.timeoutMs;
      if (!Number.isInteger(budget) || budget < 1 || budget > operationLimit
        || whatsapp && !String(command.operation).startsWith('meta.whatsapp.authorized.')
        || metaMarketing && !String(command.operation).startsWith('meta.marketing.')
        || onboarding && !/^meta\.whatsapp\.onboarding\.(?:prepare|begin|finish|status|abort|profile|activate|activation-status)\.v1$/.test(command.operation)
        || ai && !aiLimits.isAiOperation(command.operation)
        || email && !emailLimits.isEmailOperation(command.operation)
        || publicMedia && !publicMediaLimits.isPublicMediaOperation(command.operation)) return Promise.reject(error('invalid_request'));
      const requestId = command.requestId || randomUUID();
      const body = Buffer.from(JSON.stringify({ ...command, requestId, version: 1, audience, issuedAt: Date.now(), nonce: randomUUID() }));
      if (body.length > (ai ? aiLimits.MAX_REQUEST_BYTES : email ? emailLimits.MAX_REQUEST_BYTES
        : publicMedia ? publicMediaLimits.MAX_REQUEST_BYTES
          : whatsapp ? require('../../services/integrations-broker/src/whatsapp-image').MAX_REQUEST_BYTES : metaMarketing ? 131072 : 32768)) return Promise.reject(error('invalid_request'));
      const message = Buffer.from(`clinicaclick-broker-v1\nPOST\n/v1/execute\n${createHash('sha256').update(body).digest('hex')}`);
      return new Promise((resolve, reject) => {
        let settled = false; let timer; let connected = false;
        const finish = (err, value) => { if (settled) return; settled = true; clearTimeout(timer); err ? reject(err) : resolve(value); };
        const req = https.request(new URL('/v1/execute', base), { method: 'POST', ca, rejectUnauthorized: true,
          minVersion: 'TLSv1.2', agent: false, headers: { 'content-type': 'application/json', 'content-length': body.length,
            'x-broker-key-id': keyId, 'x-broker-signature': sign(null, message, key).toString('base64url') } }, res => {
          const chunks = []; let size = 0;
          const scRowsResponse = command.operation === 'google.search_console.queries.read.v1' || command.operation === 'google.search_console.pages.read.v1';
          const maxResponse=ai?aiLimits.MAX_RESPONSE_BYTES:email?emailLimits.MAX_RESPONSE_BYTES:publicMedia?publicMediaLimits.MAX_RESPONSE_BYTES:command.operation==='meta.whatsapp.authorized.media.read.v1'?Math.ceil(32*1024*1024/3)*4+4096:scRowsResponse?16*1024*1024+16384:1048576;
          res.on('data', chunk => { size += chunk.length; if (size > maxResponse) req.destroy(error('broker_response_invalid')); else chunks.push(chunk); });
          res.on('error', () => finish(error('broker_unavailable')));
          res.on('aborted', () => finish(error('broker_unavailable')));
          res.on('end', () => {
            try {
              const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (command.operation?.startsWith('meta.marketing.leads.') && res.statusCode !== 200) {
                const cooldown = metaLeadCooldownError(value, res.statusCode, res.headers);
                if (cooldown) return finish(cooldown);
              }
              if ((command.operation?.startsWith('meta.marketing.credential.maintenance.') ||
                  command.operation === 'meta.marketing.social.subscribe.v1' || command.operation === 'meta.marketing.social.history.v1' ||
                  metaCooldownReads.has(command.operation)) && res.statusCode !== 200) {
                const cooldown=metaMaintenanceCooldownError(value,res.statusCode,res.headers);if(cooldown)return finish(cooldown);
              }
              if(command.operation==='meta.marketing.enrollment.assets.v1'&&res.statusCode!==200){
                const cooldown=metaMaintenanceCooldownError(value,res.statusCode,res.headers);
                if(cooldown)return finish(Object.assign(cooldown,{httpStatus:429}));
              }
              if (res.statusCode !== 200) return finish(error(SAFE_CODES.has(value?.error?.code) ? value.error.code : 'broker_unavailable'));
              if (value.requestId !== requestId || typeof value.replayed !== 'boolean' || !value.data || typeof value.data !== 'object' || Array.isArray(value.data)) throw Error();
              finish(null, value);
            } catch { finish(error('broker_response_invalid')); }
          });
        });
        timer = setTimeout(() => { finish(error('broker_timeout')); req.destroy(); }, Math.min(timeoutMs, budget));
        req.on('socket', socket => socket.once('secureConnect', () => { connected = true; }));
        req.on('error', cause => finish(Object.assign(error('broker_unavailable'), {
          beforeDispatch: !connected && ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN'].includes(cause?.code),
        })));
        req.end(body);
      });
    };
  return {
    execute(command, options = {}) {
      if (typeof command?.operation === 'string' && command.operation.startsWith('google.')) {
        return googleCutoverAdmission.run('broker_rpc', () => executeOriginal(command, options));
      }
      return executeOriginal(command, options);
    },
  };
}
module.exports = { createIntegrationsBrokerClient, metaLeadCooldownError, metaMaintenanceCooldownError };

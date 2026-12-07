'use strict';

const { createHash, createHmac } = require('node:crypto');
const { fail } = require('./errors');
const { canonical } = require('./canonical');
const { exact } = require('./meta-marketing-oauth-contract');
const { scopeKey } = require('./meta-marketing-admission-contract');
const { bindingFor } = require('./meta-marketing-credential-shape');
const { GRAPH_VERSION, graphId, inspectCredential } = require('./meta-marketing-contract');
const { createMetaMarketingHttp } = require('./meta-marketing-http');
const Event = require('./meta-marketing-capi-event');

const OPERATION = 'meta.marketing.capi.destination.check.v1';
const COHORT = 'meta-marketing-capi-destination-v1';
const revision = entry => createHash('sha256').update(canonical(entry)).digest('hex');

function config(value, environment, account) {
  const prefix = `arn:aws:secretsmanager:eu-west-3:${account}:secret:/clinicaclick/integrations/prod/meta-marketing/${environment}/capi/`;
  if (!exact(value, 'cohort,destinations') || value.cohort !== COHORT || !Array.isArray(value.destinations)
    || !value.destinations.length || value.destinations.length > 64) fail('invalid_request');
  const seen = new Set();
  for (const entry of value.destinations) {
    let fields = 'scopeKey,assetRef,clinicId,datasetId,appId,subjectId,secretArn,versionId';
    if (entry && Object.hasOwn(entry, 'appScopedSubjectId')) {
      fields += ',appScopedSubjectId';
      if (!graphId(entry.appScopedSubjectId)) fail('invalid_request');
    }
    const withDelivery = entry && Object.hasOwn(entry, 'delivery');
    if (!exact(entry, withDelivery ? fields + ',delivery' : fields)
      || !scopeKey(entry.scopeKey) || typeof entry.assetRef !== 'string' || !/^meta-ad_account:[1-9][0-9]{0,29}$/.test(entry.assetRef)
      || !Number.isSafeInteger(entry.clinicId) || entry.clinicId < 1 || entry.clinicId > 2147483647
      || ![entry.datasetId, entry.appId, entry.subjectId].every(graphId)
      || typeof entry.secretArn !== 'string' || !entry.secretArn.startsWith(prefix)
      || !/^[A-Za-z0-9_-]{1,128}$/.test(entry.secretArn.slice(prefix.length))
      || typeof entry.versionId !== 'string' || !/^[A-Za-z0-9-]{32,64}$/.test(entry.versionId)) fail('invalid_request');
    if (withDelivery) Event.deliveryConfig(entry.delivery);
    const key = canonical([entry.scopeKey, entry.assetRef, entry.clinicId, entry.datasetId]);
    if (seen.has(key) || seen.has(entry.secretArn)) fail('invalid_request');
    seen.add(key);
    seen.add(entry.secretArn);
  }
  return value;
}

function validate(payload) {
  if (!exact(payload, 'clinicId,datasetId') || !Number.isSafeInteger(payload.clinicId)
    || payload.clinicId < 1 || payload.clinicId > 2147483647
    || (payload.datasetId !== null && !graphId(payload.datasetId))) fail('invalid_request');
}

function select(settings, request, binding, now = Date.now()) {
  const isSend = request.operation === Event.SEND;
  if (isSend) Event.validate(request.payload);
  else validate(request.payload);
  const identity = bindingFor(binding);
  const { clinicId, datasetId } = request.payload;
  if (!identity.clinicIds.includes(clinicId)) fail('scope_denied');
  const entries = settings?.destinations.filter(value => value.scopeKey === identity.scopeKey
    && value.assetRef === request.assetRef && value.clinicId === clinicId && (datasetId === null || value.datasetId === datasetId)
    && value.appId === identity.appId) || [];
  // An automatic check is still a read of one explicitly authorized destination.
  if (entries.length !== 1) fail('scope_denied');
  const [entry] = entries;
  if (isSend) {
    if (request.payload.destinationRevision !== revision(entry)) fail('scope_denied');
    Event.authorize(entry, request, now);
  }
  return entry;
}

function createCapiTransport({ request, pacer, now = Date.now } = {}) {
  return async ({ binding, entry, token, appSecret, signal, authorize, assertCurrent, event, markDispatched, inspectForRenewal, allowInvalidToken }) => {
    const graph = createMetaMarketingHttp({ request, pacer, now, authorize, appId: entry.appId,
      graphVersion: bindingFor(binding).graphVersion || GRAPH_VERSION, beforePost: assertCurrent, onPost: markDispatched });
    const appToken = Buffer.concat([Buffer.from(entry.appId + '|'), appSecret]);
    try {
      const debug = await graph({ action: 'inspect', id: entry.appId, token: appToken, candidate: token, signal });
      if (allowInvalidToken && debug?.data?.is_valid === false) return { invalid: true };
      const credential = inspectCredential(debug, { appId: entry.appId, subjectId: entry.appScopedSubjectId ?? entry.subjectId,
        scopes: ['ads_management'] }, now(), ['ads_management']);
      if (credential.tokenType !== 'SYSTEM_USER') fail('oauth_identity_mismatch');
      const proof = createHmac('sha256', appSecret).update(token).digest('hex');
      if (event) {
        Event.validate({clinicId:entry.clinicId,datasetId:entry.datasetId,destinationRevision:revision(entry),event});
        const body = await graph({ action: 'capi_event', id: entry.datasetId, token, proof, signal, event });
        return Event.receipt(body, entry.datasetId);
      }
      const dataset = await graph({ action: 'capi_dataset', id: entry.datasetId, token, proof, signal });
      if (dataset.id !== entry.datasetId) fail('scope_denied');
      const verifiedAt = now();
      const limits = [credential.expiresAt, credential.dataAccessExpiresAt].filter(value => value !== null);
      const credentialExpiresAt = limits.length ? Math.min(...limits) : null;
      if (credentialExpiresAt !== null && credentialExpiresAt <= verifiedAt) fail('credential_revoked');
      if (inspectForRenewal) {
        const scopes = [...debug.data.scopes].sort();
        const targets = (debug.data.granular_scopes || []).map(({ scope, target_ids }) =>
          [scope, target_ids ? [...target_ids].sort() : null]).sort(([a], [b]) => a.localeCompare(b));
        return { credentialExpiresAt, tokenExpiresAt: credential.expiresAt,
          grantDigest: createHash('sha256').update(canonical([scopes, targets])).digest('hex') };
      }
      return {
        clinicId: entry.clinicId,
        credentialExpiresAt,
        datasetId: entry.datasetId,
        credentialVerified: true,
        datasetReadVerified: true,
        deliveryVerified: false,
        eligibleEvents: [...(entry.delivery?.events || [])].sort(),
        eligibleWebOrigins: [...(entry.delivery?.webOrigins || [])].sort(),
        verifiedAt,
        destinationRevision: revision(entry),
      };
    } finally { appToken.fill(0); }
  };
}

module.exports = { OPERATION, COHORT, config, validate, select, revision, createCapiTransport };

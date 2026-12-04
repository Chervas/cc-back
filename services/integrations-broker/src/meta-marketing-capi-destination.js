'use strict';

const { createHash, createHmac } = require('node:crypto');
const { fail } = require('./errors');
const { canonical } = require('./canonical');
const { exact } = require('./meta-marketing-oauth-contract');
const { scopeKey } = require('./meta-marketing-admission-contract');
const { bindingFor } = require('./meta-marketing-credential-shape');
const { GRAPH_VERSION, graphId, inspectCredential } = require('./meta-marketing-contract');
const { createMetaMarketingHttp } = require('./meta-marketing-http');

const OPERATION = 'meta.marketing.capi.destination.check.v1';
const COHORT = 'meta-marketing-capi-destination-v1';

function config(value, environment, account) {
  const prefix = `arn:aws:secretsmanager:eu-west-3:${account}:secret:/clinicaclick/integrations/prod/meta-marketing/${environment}/capi/`;
  if (!exact(value, 'cohort,destinations') || value.cohort !== COHORT || !Array.isArray(value.destinations)
    || !value.destinations.length || value.destinations.length > 64) fail('invalid_request');
  const seen = new Set();
  for (const entry of value.destinations) {
    if (!exact(entry, 'scopeKey,assetRef,clinicId,datasetId,appId,subjectId,secretArn,versionId')
      || !scopeKey(entry.scopeKey) || typeof entry.assetRef !== 'string' || !/^meta-ad_account:[1-9][0-9]{0,29}$/.test(entry.assetRef)
      || !Number.isSafeInteger(entry.clinicId) || entry.clinicId < 1 || entry.clinicId > 2147483647
      || ![entry.datasetId, entry.appId, entry.subjectId].every(graphId)
      || typeof entry.secretArn !== 'string' || !entry.secretArn.startsWith(prefix)
      || !/^[A-Za-z0-9_-]{1,128}$/.test(entry.secretArn.slice(prefix.length))
      || typeof entry.versionId !== 'string' || !/^[A-Za-z0-9-]{32,64}$/.test(entry.versionId)) fail('invalid_request');
    const key = canonical([entry.scopeKey, entry.assetRef, entry.clinicId, entry.datasetId]);
    if (seen.has(key) || seen.has(entry.secretArn)) fail('invalid_request');
    seen.add(key);
    seen.add(entry.secretArn);
  }
  return value;
}

function validate(payload) {
  if (!exact(payload, 'clinicId,datasetId') || !Number.isSafeInteger(payload.clinicId)
    || payload.clinicId < 1 || payload.clinicId > 2147483647 || !graphId(payload.datasetId)) fail('invalid_request');
}

function select(settings, request, binding) {
  validate(request.payload);
  const identity = bindingFor(binding);
  const { clinicId, datasetId } = request.payload;
  const entry = settings?.destinations.find(value => value.scopeKey === identity.scopeKey
    && value.assetRef === request.assetRef && value.clinicId === clinicId && value.datasetId === datasetId
    && value.appId === identity.appId);
  if (!entry || !identity.clinicIds.includes(clinicId)) fail('scope_denied');
  return entry;
}

function createCheck({ request, pacer, now = Date.now } = {}) {
  return async ({ binding, entry, token, appSecret, signal, authorize }) => {
    const graph = createMetaMarketingHttp({ request, pacer, now, authorize, appId: entry.appId,
      graphVersion: bindingFor(binding).graphVersion || GRAPH_VERSION });
    const appToken = Buffer.concat([Buffer.from(entry.appId + '|'), appSecret]);
    try {
      const debug = await graph({ action: 'inspect', id: entry.appId, token: appToken, candidate: token, signal });
      const credential = inspectCredential(debug, { appId: entry.appId, subjectId: entry.subjectId,
        scopes: ['ads_management'] }, now(), ['ads_management']);
      if (credential.tokenType !== 'SYSTEM_USER') fail('oauth_identity_mismatch');
      const proof = createHmac('sha256', appSecret).update(token).digest('hex');
      const dataset = await graph({ action: 'capi_dataset', id: entry.datasetId, token, proof, signal });
      if (dataset.id !== entry.datasetId) fail('scope_denied');
      return {
        clinicId: entry.clinicId,
        datasetId: entry.datasetId,
        credentialVerified: true,
        datasetReadVerified: true,
        deliveryVerified: false,
        verifiedAt: now(),
        destinationRevision: createHash('sha256').update(canonical(entry)).digest('hex'),
      };
    } finally { appToken.fill(0); }
  };
}

module.exports = { OPERATION, COHORT, config, validate, select, createCheck };

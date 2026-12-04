'use strict';

const { randomUUID } = require('node:crypto');
const Capi = require('../../services/integrations-broker/src/meta-marketing-capi-destination');
const { createConfiguredMetaMarketingClient, forModels: scopeForModels } = require('./metaMarketingBrokerReader.service');

const fail = code => { throw Object.assign(Error(code), { code }); };
const exact = (object, keys) => object && Object.getPrototypeOf(object) === Object.prototype
  && Object.keys(object).sort().join(',') === keys;

function createMetaWorkspaceCapiBroker({ scope, reader, now = Date.now,
  enabled = () => process.env.CAMPAIGN_WORKSPACE_META_CAPI_DESTINATION_CHECK_ENABLED === 'true' } = {}) {
  async function check(context, clinicId, datasetId, { timeoutMs = 30000 } = {}) {
    const payload = { clinicId, datasetId };
    Capi.validate(payload);
    if (!enabled()) fail('workspace_meta_capi_pending');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) fail('invalid_request');
    const deadline = now() + timeoutMs;
    const authority = await scope.assertContext(context);
    if (authority.kind !== 'ad_account' || !authority.clinicIds.includes(payload.clinicId)) fail('scope_denied');
    if (!enabled()) fail('workspace_meta_capi_pending');
    const budget = deadline - now();
    if (budget <= 0) fail('broker_timeout');
    const requestId = randomUUID();
    const response = await reader.execute({ requestId, operation: Capi.OPERATION, tenantRef: authority.tenantRef, assetRef: authority.assetRef,
      connectionRef: authority.connectionRef, payload }, { timeoutMs: budget });
    await scope.assertContext(context);
    if (!enabled()) fail('workspace_meta_capi_pending');
    if (now() >= deadline) fail('broker_timeout');
    const result = response?.data;
    if (response?.requestId !== requestId
      || !exact(result, 'clinicId,credentialVerified,datasetId,datasetReadVerified,deliveryVerified,destinationRevision,verifiedAt')
      || result.clinicId !== clinicId || result.datasetId !== datasetId || result.credentialVerified !== true
      || result.datasetReadVerified !== true || result.deliveryVerified !== false
      || typeof result.destinationRevision !== 'string' || !/^[a-f0-9]{64}$/.test(result.destinationRevision)
      || !Number.isSafeInteger(result.verifiedAt) || Math.abs(result.verifiedAt - now()) > 60000) fail('broker_response_invalid');
    return result;
  }
  return { check };
}

const clients = new WeakMap();
function forModels(models) {
  if (!clients.has(models)) clients.set(models, createMetaWorkspaceCapiBroker({
    scope: scopeForModels(models), reader: createConfiguredMetaMarketingClient(),
  }));
  return clients.get(models);
}

module.exports = { createMetaWorkspaceCapiBroker, forModels };

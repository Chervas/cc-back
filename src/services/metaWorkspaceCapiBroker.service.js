'use strict';

const { randomUUID } = require('node:crypto');
const Capi = require('../../services/integrations-broker/src/meta-marketing-capi-destination');
const Event = require('../../services/integrations-broker/src/meta-marketing-capi-event');
const { graphId } = require('../../services/integrations-broker/src/meta-marketing-contract');
const { createConfiguredMetaMarketingClient, forModels: scopeForModels } = require('./metaMarketingBrokerReader.service');
const { workspaceSignalWorkerEnabled } = require('../lib/campaignWorkspaceRollout');

const fail = code => { throw Object.assign(Error(code), { code }); };
const cooldowns = new WeakMap();
const cooldownDelay = error => cooldowns.get(error);
const exact = (object, keys) => object && Object.getPrototypeOf(object) === Object.prototype
  && Object.keys(object).sort().join(',') === keys;
const deliveryEnabled = () => workspaceSignalWorkerEnabled('meta_ads')
  && process.env.CAMPAIGN_WORKSPACE_META_CAPI_DELIVERY_ENABLED === 'true'
  && Boolean(process.env.META_MARKETING_CAPI_BROKER_KEY_ID && process.env.META_MARKETING_CAPI_BROKER_KEY_FILE
    && process.env.META_MARKETING_CAPI_BROKER_KEY_ID !== process.env.META_MARKETING_BROKER_KEY_ID
    && process.env.META_MARKETING_CAPI_BROKER_KEY_FILE !== process.env.META_MARKETING_BROKER_KEY_FILE);
const validEvents = events => Array.isArray(events) && new Set(events).size === events.length
  && events.every(event => Event.EVENTS.includes(event));
const validWebOrigins = origins => Array.isArray(origins) && origins.length <= 16
  && new Set(origins).size === origins.length && origins.every(Event.origin);
const credentialCurrent = (check, time) => !Object.hasOwn(check, 'credentialExpiresAt')
  || check.credentialExpiresAt === null
  || Number.isSafeInteger(check.credentialExpiresAt) && check.credentialExpiresAt > time;

function createMetaWorkspaceCapiBroker({ scope, reader, sender, now = Date.now, canDeliver = deliveryEnabled,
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
    let response;
    try {
      response = await reader.execute({ requestId, operation: Capi.OPERATION, tenantRef: authority.tenantRef, assetRef: authority.assetRef,
        connectionRef: authority.connectionRef, payload }, { timeoutMs: budget });
    } catch (error) {
      if (error?.code === 'rate_limited' && Number.isSafeInteger(error.retryAfterMs) && error.retryAfterMs > 0 && error.retryAfterMs <= 86400000) {
        await scope.assertContext(context);
        if (!enabled()) fail('workspace_meta_capi_pending');
        cooldowns.set(error, error.retryAfterMs);
      }
      throw error;
    }
    await scope.assertContext(context);
    if (!enabled()) fail('workspace_meta_capi_pending');
    if (now() >= deadline) fail('broker_timeout');
    const result = response?.data;
    const keys = 'credentialVerified,datasetId,datasetReadVerified,deliveryVerified,destinationRevision';
    const legacy = exact(result, `clinicId,${keys},verifiedAt`);
    const eligibilityKeys = `${keys},eligibleEvents,eligibleWebOrigins,verifiedAt`;
    const time = now();
    if (response?.requestId !== requestId
      || !legacy && !((exact(result, `clinicId,${eligibilityKeys}`)
        || exact(result, `clinicId,credentialExpiresAt,${eligibilityKeys}`))
        && validEvents(result.eligibleEvents) && validWebOrigins(result.eligibleWebOrigins)
        && result.eligibleEvents.some(event => ['Lead', 'Contact'].includes(event)) === (result.eligibleWebOrigins.length > 0))
      || result.clinicId !== clinicId || !graphId(result.datasetId) || (datasetId !== null && result.datasetId !== datasetId)
      || result.credentialVerified !== true
      || result.datasetReadVerified !== true || result.deliveryVerified !== false
      || typeof result.destinationRevision !== 'string' || !/^[a-f0-9]{64}$/.test(result.destinationRevision)
      || !Number.isSafeInteger(result.verifiedAt) || Math.abs(result.verifiedAt - time) > 60000
      || !credentialCurrent(result, Math.max(time, result.verifiedAt))) fail('broker_response_invalid');
    return result;
  }
  async function send(context, payload) {
    if (!canDeliver()) fail('workspace_meta_capi_pending');
    Event.validate(payload);
    const authority = await scope.assertContext(context);
    if (authority.kind !== 'ad_account' || !authority.clinicIds.includes(payload.clinicId)) fail('scope_denied');
    if (!canDeliver()) fail('workspace_meta_capi_pending');
    const requestId = Event.requestId(payload);
    const response = await sender.execute({ requestId, operation: Event.SEND, tenantRef: authority.tenantRef, assetRef: authority.assetRef,
      connectionRef: authority.connectionRef, payload }, { timeoutMs: 12000 });
    const data = response?.data;
    if (response?.requestId !== requestId || !exact(data, 'eventsReceived,status,warningCount')
      || ![0, 1].includes(data.eventsReceived) || !Number.isSafeInteger(data.warningCount) || data.warningCount < 0
      || data.status !== (data.eventsReceived === 0 ? 'rejected' : data.warningCount ? 'warning' : 'accepted')) fail('broker_response_invalid');
    return data;
  }
  return { check, send };
}

const clients = new WeakMap();
function forModels(models) {
  if (!clients.has(models)) clients.set(models, createMetaWorkspaceCapiBroker({
    scope: scopeForModels(models), reader: createConfiguredMetaMarketingClient(),
    sender: createConfiguredMetaMarketingClient({ capi: true }),
  }));
  return clients.get(models);
}

module.exports = { createMetaWorkspaceCapiBroker, forModels, deliveryEnabled, validEvents, validWebOrigins, cooldownDelay, credentialCurrent };

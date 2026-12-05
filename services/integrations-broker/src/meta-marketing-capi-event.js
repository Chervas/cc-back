'use strict';

const { createHash } = require('node:crypto');
const { canonical } = require('./canonical');
const { exact } = require('./meta-marketing-oauth-contract');
const { graphId } = require('./meta-marketing-contract');
const { fail } = require('./errors');

const SEND = 'meta.marketing.capi.event.send.v1';
const principal = environment => `${environment}:meta-marketing-capi`;
const WEB_EVENTS = ['Lead', 'Contact'];
const CRM_EVENTS = ['QualifiedLead', 'Schedule'];
const EVENTS = [...WEB_EVENTS, ...CRM_EVENTS];
const sha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

function origin(value) {
  if (typeof value !== 'string' || value.length > 255) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.port && url.hostname.includes('.') && value === url.origin ? value : null;
  } catch { return null; }
}

function deliveryConfig(value) {
  if (!exact(value, 'policyRef,events,webOrigins') || typeof value.policyRef !== 'string'
    || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(value.policyRef)
    || !Array.isArray(value.events) || !value.events.length || new Set(value.events).size !== value.events.length
    || !value.events.every(name => EVENTS.includes(name)) || !Array.isArray(value.webOrigins) || value.webOrigins.length > 16
    || !value.webOrigins.every(origin) || new Set(value.webOrigins).size !== value.webOrigins.length
    || value.events.some(name => WEB_EVENTS.includes(name)) !== (value.webOrigins.length > 0)) fail('invalid_request');
}

function validUserData(value, web) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return false;
  if (!web) return exact(value, 'lead_id') && graphId(value.lead_id);
  const hashes = ['em', 'ph'];
  return hashes.some(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => {
    const field = value[key];
    if (hashes.includes(key)) return Array.isArray(field) && field.length > 0 && field.length <= 2
      && field.every(sha) && new Set(field).size === field.length;
    if (key === 'client_user_agent') return typeof field === 'string' && field.length <= 1024
      && /^[\x20-\x7e]+$/.test(field) && !!field.trim();
    return ['fbp', 'fbc'].includes(key) && typeof field === 'string' && /^fb\.\d\.\d{10,16}\.[A-Za-z0-9_-]{1,256}$/.test(field);
  }) && Object.hasOwn(value, 'client_user_agent');
}

function validate(payload) {
  if (!exact(payload, 'clinicId,datasetId,destinationRevision,event') || !Number.isSafeInteger(payload.clinicId)
    || payload.clinicId < 1 || payload.clinicId > 2147483647 || !graphId(payload.datasetId)
    || !sha(payload.destinationRevision)) fail('invalid_request');
  const event = payload.event;
  const common = 'event_name,event_time,event_id,action_source,user_data';
  const web = WEB_EVENTS.includes(event?.event_name);
  const webId = web && typeof event.event_id === 'string'
    && /^(?:ccweb_[0-9a-f]{32}|ccw_(?:evt_)?[0-9a-f]{64})$/.test(event.event_id);
  if (!exact(event, common + (web ? ',event_source_url' : ',custom_data')) || !EVENTS.includes(event.event_name)
    || !Number.isSafeInteger(event.event_time) || event.event_time < 1
    || !(uuid(event.event_id) || sha(event.event_id) || webId) || !validUserData(event.user_data, web)) fail('invalid_request');
  if (web) {
    if (event.action_source !== 'website' || typeof event.event_source_url !== 'string'
      || !event.event_source_url.endsWith('/') || !origin(event.event_source_url.slice(0, -1))) fail('invalid_request');
  } else if (event.action_source !== 'system_generated' || !exact(event.custom_data, 'event_source,lead_event_source')
    || event.custom_data.event_source !== 'crm' || event.custom_data.lead_event_source !== 'ClinicaClick') fail('invalid_request');
}

function requestId({ clinicId, datasetId, event }) {
  const key = createHash('sha256').update(canonical([SEND, clinicId, datasetId, event.event_name, event.event_id])).digest('hex');
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-4${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`;
}

function authorize(entry, request, now) {
  const { event } = request.payload;
  if (!entry?.delivery || !entry.delivery.events.includes(event.event_name)) fail('scope_denied');
  if (event.event_source_url && !entry.delivery.webOrigins.includes(event.event_source_url.slice(0, -1))) fail('scope_denied');
  if (request.requestId !== requestId(request.payload) || event.event_time * 1000 < now - 7 * 86400000
    || event.event_time * 1000 > now) fail('invalid_request');
}

function receipt(body, datasetId) {
  if (!body || Object.getPrototypeOf(body) !== Object.prototype || body.error !== undefined
    || body.id !== undefined && body.id !== datasetId || ![0, 1].includes(body.events_received)
    || body.messages !== undefined && (!Array.isArray(body.messages) || body.messages.some(message => typeof message !== 'string'))) fail('provider_failed');
  const warningCount = body.messages?.length || 0;
  return {
    eventsReceived: body.events_received,
    warningCount,
    status: body.events_received === 1 ? warningCount ? 'warning' : 'accepted' : 'rejected',
  };
}

module.exports = { SEND, EVENTS, origin, principal, deliveryConfig, validate, requestId, authorize, receipt };

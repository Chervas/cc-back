'use strict';
const { createHmac, timingSafeEqual } = require('node:crypto');
const { exact, fail } = require('./reader-protocol'); const { UUID, APPOINTMENT_DELETE_ACTION } = require('./event');
const { CLINICAL_ACTIONS } = require('./clinical-action-contract');
const ACTIONS = ['auth.sign_in', 'auth.token_sign_in', 'auth.unlock', 'auth.email_code', 'auth.password_reset', 'integration.meta.scope_block', 'session.issued', 'session.renewed', 'session.revoked', 'session.expired', 'audit.records.read',
  ...require('./access-policy-contract').PERMISSION_ACTIONS, ...require('./realtime-contract').REALTIME_ACTIONS,
  ...require('./patient-read-contract').PATIENT_READ_ACTIONS, 'integration.asset.disconnect', 'integration.asset.map',
  'integration.oauth.authorize', 'integration.oauth.activate', 'integration.whatsapp.authorization_state', 'integration.asset.enrollment', 'integration.google_ads.action_plan', 'integration.google_ads.destinations', 'integration.google_ads.destination_list',
  'integration.meta.access_check', 'integration.meta.asset_list', 'integration.meta.active_asset_list', 'integration.meta.enrollment', 'integration.meta.credential_renewal', 'integration.meta.business_handover', 'integration.meta.credential_maintenance', 'integration.google_ads.receipt_list', 'integration.google_ads.receipt_check',
  'integration.google_business_profile.mutation','integration.whatsapp.activate','integration.whatsapp.routing',
  ...require('./delegation-event').ACTIONS, APPOINTMENT_DELETE_ACTION, ...CLINICAL_ACTIONS];
const APPOINTMENT_FILTER_KEYS = ['clinicId', 'appointmentId'];
const CLINICAL_FILTER_KEYS = ['patientId', 'consentId'];
function criteriaFor(v) {
  const selected = [...APPOINTMENT_FILTER_KEYS, ...CLINICAL_FILTER_KEYS].filter(key => v && Object.hasOwn(v, key));
  exact(v, ['from', 'to', 'action', 'userId', ...selected]);
  if (selected.some(key => typeof v[key] !== 'string' || !/^[1-9]\d{0,18}$/.test(v[key]))) fail();
  const date = value => typeof value === 'string' && /^20\d\d-\d\d-\d\d$/.test(value) && Number.isFinite(Date.parse(value + 'T00:00:00Z'))
    && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value;
  if (!date(v.from) || !date(v.to) || v.to < v.from || Date.parse(v.to) - Date.parse(v.from) > 30 * 86400000
    || !(v.action === null || ACTIONS.includes(v.action)) || !(v.userId === null || typeof v.userId === 'string' && /^[1-9]\d{0,9}$/.test(v.userId))) fail();
  return { from: v.from, to: v.to, action: v.action, userId: v.userId, ...Object.fromEntries(selected.map(key => [key, v[key]])) };
}
const stamp = v => typeof v === 'string' && /^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
function cursorCodec(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) fail();
  const digest = raw => createHmac('sha256', key).update('audit-view-cursor-v1\0').update(raw).digest();
  return {
    seal(value) { const raw = Buffer.from(JSON.stringify(value)).toString('base64url'); return raw + '.' + digest(raw).toString('base64url'); },
    open(token, actorId, sessionRef, criteria, now) {
      if (typeof token !== 'string' || token.length > 2048 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token)) fail();
      const [raw, mac] = token.split('.'); if (!timingSafeEqual(Buffer.from(mac, 'base64url'), digest(raw))) fail();
      let v; try { v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')); } catch { fail(); }
      exact(v, ['actorId', 'sessionRef', 'criteria', 'snapshot', 'expiresAt', 'lastAt', 'lastId']);
      if (v.actorId !== actorId || v.sessionRef !== sessionRef || !stamp(v.snapshot) || !stamp(v.lastAt)
        || typeof v.lastId !== 'string' || !UUID.test(v.lastId) || !Number.isSafeInteger(v.expiresAt) || v.expiresAt <= now
        || v.expiresAt > now + 600000 || JSON.stringify(criteriaFor(v.criteria)) !== JSON.stringify(criteria)) fail();
      return v;
    },
  };
}
module.exports = { criteriaFor, cursorCodec, ACTIONS, APPOINTMENT_FILTER_KEYS, CLINICAL_FILTER_KEYS, stamp };

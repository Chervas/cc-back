'use strict';

const { UUID, fail } = require('./event');
const { exact } = require('./reader-protocol');
const { definitions } = require('./clinical-action-contract');
const id = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value);
const uuid = value => typeof value === 'string' && UUID.test(value);
const timestamp = value => typeof value === 'string' && /^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const appointmentStates = new Set(['pendiente', 'info_enviada', 'info_confirmada', 'recordatorio_enviado',
  'recordatorio_confirmado', 'cambio_solicitado', 'completada', 'no_asistio', 'cancelada', 'reprogramada',
  'ha_acudido', 'en_atencion']);
const consentStates = new Set(['pending', 'sent', 'viewed', 'signed', 'completed', 'rejected', 'revoked',
  'expired', 'cancelled', 'superseded', 'voided']);
const keys = ['version', 'eventId', 'correlationId', 'sequence', 'occurredAt', 'action', 'stage', 'outcome',
  'actor', 'sessionRef', 'scope', 'resource', 'patientId', 'appointmentId', 'previousStatus', 'nextStatus', 'capturePolicy'];

function clinicalActionEvent(value) {
  exact(value, keys);
  exact(value.actor, ['type', 'id']);
  exact(value.scope, ['type', 'id']);
  exact(value.resource, ['type', 'id']);
  const definition = Object.hasOwn(definitions, value.action) && definitions[value.action];
  if (value.version !== 34 || !uuid(value.eventId) || !uuid(value.correlationId) || !timestamp(value.occurredAt)
    || !Number.isSafeInteger(value.sequence) || value.sequence < 0 || value.sequence > 4294967295
    || value.stage !== 'completed' || value.outcome !== 'success' || value.capturePolicy !== 'clinical-mutation-v1'
    || !definition || !definition[1].includes(value.actor.type) || value.resource.type !== definition[0]
    || value.scope.type !== 'clinic' || !id(value.scope.id) || !id(value.resource.id) || !id(value.patientId)) fail();
  if (value.actor.type === 'user' ? !id(value.actor.id) || !(value.sessionRef === null || uuid(value.sessionRef))
    : value.actor.id !== null || value.sessionRef !== null) fail();
  if (!(value.appointmentId === null || id(value.appointmentId))
    || value.resource.type === 'appointment' && value.appointmentId !== value.resource.id
    || value.resource.type === 'patient' && (value.patientId !== value.resource.id || value.appointmentId !== null)) fail();
  const states = value.resource.type === 'appointment' ? appointmentStates
    : value.resource.type === 'consent' ? consentStates : new Set();
  if ([value.previousStatus, value.nextStatus].some(state => state !== null && !states.has(state))) fail();
  if (value.action === 'appointment.status_changed' && (!value.previousStatus || !value.nextStatus
    || value.previousStatus === value.nextStatus)) fail();
  return Object.fromEntries(keys.map(key => [key, ['actor', 'scope', 'resource'].includes(key) ? { ...value[key] } : value[key]]));
}

module.exports = { clinicalActionEvent };

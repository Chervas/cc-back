'use strict';

const { UUID, fail, APPOINTMENT_DELETE_ACTION } = require('./event');
const { exact } = require('./reader-protocol');
const { stamp } = require('./view-contract');

const id = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value);
const uuid = value => typeof value === 'string' && UUID.test(value);

function appointmentDeletionEvent(value) {
  exact(value, ['version', 'eventId', 'correlationId', 'occurredAt', 'action', 'stage', 'outcome', 'reason',
    'actor', 'sessionRef', 'scope', 'resource', 'previousStatus', 'capturePolicy']);
  exact(value.actor, ['type', 'id']);
  exact(value.scope, ['type', 'id']);
  exact(value.resource, ['type', 'id']);
  if (value.version !== 33 || !uuid(value.eventId) || !uuid(value.correlationId) || !stamp(value.occurredAt)
    || value.action !== APPOINTMENT_DELETE_ACTION || value.stage !== 'completed' || value.outcome !== 'success'
    || value.reason !== 'cancelled_appointment_removed' || value.previousStatus !== 'cancelada'
    || value.capturePolicy !== 'appointment-deletion-v1' || value.actor.type !== 'user' || !id(value.actor.id)
    || !(value.sessionRef === null || uuid(value.sessionRef))
    || value.scope.type !== 'clinic' || !id(value.scope.id) || value.resource.type !== 'appointment' || !id(value.resource.id)) fail();
  return { version: 33, eventId: value.eventId, correlationId: value.correlationId, occurredAt: value.occurredAt,
    action: APPOINTMENT_DELETE_ACTION, stage: 'completed', outcome: 'success', reason: 'cancelled_appointment_removed',
    actor: { type: 'user', id: value.actor.id }, sessionRef: value.sessionRef,
    scope: { type: 'clinic', id: value.scope.id }, resource: { type: 'appointment', id: value.resource.id },
    previousStatus: 'cancelada', capturePolicy: 'appointment-deletion-v1' };
}

module.exports = { appointmentDeletionEvent };

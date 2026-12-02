'use strict';

const { randomUUID } = require('node:crypto');
const { UUID, APPOINTMENT_DELETE_ACTION } = require('../../services/platform-audit/src/event');

function enabled(value = process.env.PLATFORM_AUDIT_APPOINTMENT_DELETION_ENABLED) {
  if (![undefined, '', 'false', 'true'].includes(value)) throw Error('appointment_deletion_audit_invalid_configuration');
  return value === 'true';
}

async function recordAppointmentDeletion({ req, appointment, transaction, db, now = new Date() }) {
  if (!enabled()) return;
  if (!transaction || !appointment || String(appointment.estado).trim().toLowerCase() !== 'cancelada') {
    throw Error('appointment_deletion_audit_requires_cancelled_appointment_and_transaction');
  }
  const sessionId = req.authSession?.id;
  await require('./platformAudit.repository').createRepository(db.PlatformAuditEvent).append({
    version: 33, eventId: randomUUID(), correlationId: randomUUID(), occurredAt: now.toISOString(),
    action: APPOINTMENT_DELETE_ACTION, stage: 'completed', outcome: 'success', reason: 'cancelled_appointment_removed',
    actor: { type: 'user', id: String(req.userData?.userId) },
    sessionRef: typeof sessionId === 'string' && UUID.test(sessionId) ? sessionId : null,
    scope: { type: 'clinic', id: String(appointment.clinica_id) }, resource: { type: 'appointment', id: String(appointment.id_cita) },
    previousStatus: 'cancelada', capturePolicy: 'appointment-deletion-v1',
  }, { transaction });
}

module.exports = { enabled, recordAppointmentDeletion };

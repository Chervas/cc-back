'use strict';

const { randomUUID } = require('node:crypto');
const { Op } = require('sequelize');
const audit = require('./platformAudit.clinicalActions');

async function auditPatientDeletion({ db, transaction, patient, actor, authorizeClinic }) {
  if (!audit.enabled()) return;
  const patientId = patient.id_paciente;
  const correlationId = randomUUID();
  const authorized = new Set([Number(patient.clinica_id)]);
  const authorize = async clinicId => {
    const id = Number(clinicId);
    if (authorized.has(id)) return;
    await authorizeClinic(id);
    authorized.add(id);
  };
  // The caller holds the parent exclusively. InnoDB cannot attach new appointments
  // or membership rows to that parent before the cascade commits.
  const memberships = await db.PacienteClinica.findAll({ attributes: ['clinica_id'],
    where: { paciente_id: patientId }, order: [['clinica_id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE });
  for (const membership of memberships) await authorize(membership.clinica_id);
  const preserved = () => Object.assign(Error('La ficha conserva evidencia de consentimiento y requiere revisión antes de eliminarse.'), {
    status: 409, code: 'patient_consent_history_preserved',
  });
  for (const model of [db.PacienteConsentimiento, db.PatientConsentExternalAttestation].filter(Boolean)) {
    if (await model.findOne({ attributes: ['id'], where: { paciente_id: patientId }, transaction, lock: transaction.LOCK.UPDATE })) throw preserved();
  }
  await audit.record({ db, transaction, actor, action: 'patient.deleted', clinicId: patient.clinica_id,
    resourceId: patientId, patientId, correlationId });
  let sequence = 0;
  async function recordChildren(model, idColumn, attributes, action, references) {
    if (!model) return;
    let lastId = 0;
    while (true) {
      const children = await model.findAll({ where: { paciente_id: patientId, [idColumn]: { [Op.gt]: lastId } },
        attributes: [idColumn, 'clinica_id', ...attributes], order: [[idColumn, 'ASC']],
        limit: 150, transaction, lock: transaction.LOCK.UPDATE });
      if (!children.length) return;
      for (const child of children) {
        await authorize(child.clinica_id);
        await audit.record({ db, transaction, actor, action, clinicId: child.clinica_id, resourceId: child[idColumn],
          patientId, correlationId, sequence: ++sequence, ...references(child) });
      }
      lastId = children.at(-1)[idColumn];
    }
  }
  await recordChildren(db.CitaPaciente, 'id_cita', ['estado'], 'appointment.deleted_with_patient',
    row => ({ appointmentId: row.id_cita, previousStatus: row.estado }));
  // Match the native consent writer lock order. Preserve existing executed
  // consent evidence; only unsigned package/document drafts can cascade.
  await recordChildren(db.ConsentSignaturePackage, 'id', ['cita_id'], 'consent.package_deleted_with_patient',
    row => ({ appointmentId: row.cita_id }));
  await recordChildren(db.PatientConsentDocument, 'id', ['cita_id', 'status', 'signed_at', 'professional_signed_at', 'revoked_at'],
    'consent.deleted_with_patient', row => {
      if (row.signed_at || row.professional_signed_at || row.revoked_at || ['signed', 'completed', 'revoked', 'rejected'].includes(row.status)) {
        throw preserved();
      }
      return { appointmentId: row.cita_id, previousStatus: row.status };
    });
}

module.exports = { auditPatientDeletion };

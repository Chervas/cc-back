'use strict';

const { bookingEntry } = require('../lib/booking-entry');
const { bookingVisibility } = require('../lib/treatment-booking-visibility');
const { individualBookingEligible } = require('../lib/appointment-booking-catalog');
const { bookingError, loadScopedTreatment } = require('./treatmentBookingProfile.service');

async function assessmentInCatalogue({ db, clinic, assessmentId, transaction }) {
  let assessment;
  try {
    assessment = await loadScopedTreatment({ db, clinic, treatmentId: assessmentId, transaction });
  } catch (error) {
    if (error.code !== 'treatment_not_found') throw error;
  }
  if (!assessment || bookingEntry(assessment)?.kind !== 'assessment'
    || bookingVisibility(assessment) || !individualBookingEligible(assessment, Number(clinic.id_clinica))) {
    throw bookingError('booking_assessment_unavailable',
      'La consulta de valoración vinculada necesita revisión en el catálogo de esta clínica.', { can_force: false });
  }
  return assessment;
}

async function proposeEntry({ db, clinic, assessmentId, patientId, transaction, now = new Date() }) {
  if (!assessmentId) return { state: 'direct' };
  const where = {
    clinica_id: clinic.id_clinica, paciente_id: patientId, tratamiento_id: assessmentId,
  };
  if (patientId) {
    const { Op } = db.Sequelize;
    const completed = await db.CitaPaciente.findOne({
      where: { ...where, [Op.or]: [
        { estado: 'completada', [Op.or]: [
          { care_completed_at: { [Op.lte]: now } }, { care_completed_at: null, fin: { [Op.lte]: now } },
        ] },
        { estado: 'ha_acudido', care_legacy_attendance: true, fin: { [Op.lte]: now } },
      ] }, attributes: ['id_cita'], transaction,
    });
    if (completed) return { state: 'direct' };
  }
  const assessment = await assessmentInCatalogue({ db, clinic, assessmentId, transaction });
  const result = {
    state: 'assessment_required',
    assessment: { id: Number(assessment.id_tratamiento), name: assessment.nombre },
  };
  if (!patientId) return result;
  const { Op } = db.Sequelize;
  const pending = await db.CitaPaciente.findOne({
    where: { ...where, estado: { [Op.notIn]: ['cancelada', 'no_asistio', 'completada'] },
      [Op.or]: [{ fin: { [Op.gt]: now } }, { estado: 'en_atencion', care_started_at: { [Op.ne]: null } }] },
    attributes: ['id_cita', 'inicio'], order: [['inicio', 'ASC'], ['id_cita', 'ASC']], transaction,
  });
  return pending ? {
    ...result,
    state: 'assessment_pending',
    appointment: { id: Number(pending.id_cita), start: new Date(pending.inicio).toISOString() },
  } : result;
}

function rejectIfAssessmentPending(result) {
  if (result.state === 'direct') return;
  throw bookingError('booking_assessment_required',
    result.state === 'assessment_pending'
      ? 'El paciente ya tiene reservada su consulta de valoración. Completa esa cita antes de reservar este servicio.'
      : 'Reserva primero la consulta de valoración indicada en esta ficha.',
    { ...result, can_force: false });
}

async function assertTreatmentEntry({ db, clinic, treatment, patientId, transaction, existingAppointmentId, voucherId, now }) {
  // Existing appointments and versions already contracted have their own operational rules.
  if (existingAppointmentId || voucherId) return;
  const assessmentId = bookingEntry(treatment)?.assessment_treatment_id;
  if (assessmentId) rejectIfAssessmentPending(await proposeEntry({ db, clinic, assessmentId, patientId, transaction, now }));
}

module.exports = { assessmentInCatalogue, proposeEntry, rejectIfAssessmentPending, assertTreatmentEntry };

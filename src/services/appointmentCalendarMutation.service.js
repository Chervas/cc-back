'use strict';

const { bookingCapabilities, bookingError } = require('./treatmentBookingProfile.service');
const { resolveInstallationKeys } = require('./appointmentBookingAvailability.service');
const { lockBookingResources } = require('./appointmentBookingCommand.service');
const { buildDoctorAvailabilityContext, buildDoctorBloqueoRowsForDate, buildWindowsFromHorarios,
  resolveClinicTimezone, formatDateLocal, dayIndexFromLocalDate, inAnyWindow, hasActiveSchedule } = require('../lib/availability-calendar');

const overlaps = (a, b, c, d) => new Date(a) < new Date(d) && new Date(c) < new Date(b);

/** Bulk validation of the frozen reservations affected by a calendar change.
 * Only intervals/resource IDs are read, never patient identities or notes.
 * Existing anomalies can be repaired incrementally; a change cannot introduce
 * a newly uncovered phase. No SQL per appointment or candidate time slot.
 */
async function uncoveredPhases({ db, rows, transaction, installationMapping = null }) {
  if (!rows.length) return new Set();
  const { Op } = db.Sequelize;
  const doctorIds = [...new Set(rows.map(r => Number(r.doctor_id)).filter(Boolean))];
  const installationIds = [...new Set(rows.map(r => Number(r.installation_id)).filter(Boolean))];
  const clinicIds = [...new Set(rows.map(r => Number(r.appointment.clinica_id)))];
  const minStart = new Date(Math.min(...rows.map(r => new Date(r.start_at).getTime())));
  const maxEnd = new Date(Math.max(...rows.map(r => new Date(r.end_at).getTime())));
  const [links, rooms, clinics, doctorBlocks, roomBlocks, clinicHours] = await Promise.all([
    doctorIds.length ? db.DoctorClinica.findAll({ where: { doctor_id: { [Op.in]: doctorIds }, clinica_id: { [Op.in]: clinicIds } },
      include: [{ model: db.DoctorHorario, as: 'horarios', include: [{ model: db.DoctorHorarioExcepcion, as: 'excepciones' }] }], transaction }) : [],
    installationIds.length ? db.Instalacion.findAll({ where: { id: { [Op.in]: installationIds } },
      include: [{ model: db.InstalacionHorario, as: 'horarios' }], transaction }) : [],
    db.Clinica.findAll({ where: { id_clinica: { [Op.in]: clinicIds } }, attributes: ['id_clinica', 'configuracion'], transaction }),
    doctorIds.length ? db.DoctorBloqueo.findAll({ where: { doctor_id: { [Op.in]: doctorIds }, fecha_inicio: { [Op.lt]: maxEnd },
      [Op.or]: [{ fecha_fin: { [Op.gt]: minStart } }, { recurrente: { [Op.ne]: 'none' } }] },
      include: [{ model: db.DoctorBloqueoExcepcion, as: 'excepciones' }], transaction }) : [],
    // The caller supplies every physical alias for installation mutations.
    installationIds.length ? db.InstalacionBloqueo.findAll({ where: { instalacion_id: { [Op.in]: installationMapping?.physicalInstallationIds || installationIds },
      fecha_inicio: { [Op.lt]: maxEnd }, fecha_fin: { [Op.gt]: minStart } }, transaction }) : [],
    db.ClinicaHorario.findAll({ where: { clinica_id: { [Op.in]: clinicIds } }, transaction }),
  ]);
  const blockScopes = await require('../lib/personal-block-scope').loadPersonalBlockScopes({ db, doctorIds, transaction, links });
  const result = new Set(), cache = new Map();
  for (const row of rows) {
    const clinicId = Number(row.appointment.clinica_id), timeZone = resolveClinicTimezone(clinics.find(c => Number(c.id_clinica) === clinicId));
    const date = formatDateLocal(new Date(row.start_at), timeZone), dow = dayIndexFromLocalDate(date);
    const resourceKey = row.resource_key, key = `${resourceKey}:${clinicId}:${date}`;
    // Equipment rows include turnaround beyond the clinical visit; room/staff
    // phase rows already validate the clinic opening hours for the actual care.
    if (resourceKey.startsWith('equipment:')) continue;
    const clinicKey = `clinic:${clinicId}:${date}`;
    if (!cache.has(clinicKey)) {
      const hours = clinicHours.filter(h => Number(h.clinica_id) === clinicId);
      cache.set(clinicKey, hasActiveSchedule(hours) ? buildWindowsFromHorarios(hours, dow, date, timeZone) : null);
    }
    const clinicWindows = cache.get(clinicKey);
    const phaseKey = `${row.appointment_id}:${resourceKey}:${new Date(row.start_at).toISOString()}`;
    if (clinicWindows && !inAnyWindow(clinicWindows, new Date(row.start_at), new Date(row.end_at))) result.add(phaseKey);
    if (resourceKey.startsWith('patient:')) continue;
    if (!cache.has(key)) {
      if (resourceKey.startsWith('doctor:')) {
        const doctorId = Number(row.doctor_id), dc = links.find(l => Number(l.doctor_id) === doctorId && Number(l.clinica_id) === clinicId);
        const context = buildDoctorAvailabilityContext({ doctorId, clinicaId: clinicId, dc, dow, fechaLocal: date, timeZone });
        cache.set(key, { windows: dc?.activo && dc?.recibe_citas ? context.docWins : [],
          blocks: buildDoctorBloqueoRowsForDate(blockScopes.filter(doctorBlocks.filter(b => Number(b.doctor_id) === doctorId), clinicId), date, timeZone) });
      } else {
        const room = rooms.find(r => Number(r.id) === Number(row.installation_id));
        cache.set(key, { windows: room?.activo ? buildWindowsFromHorarios(room.horarios || [], dow, date, timeZone) : [],
          blocks: roomBlocks.filter(b => installationMapping
            ? installationMapping.keys.get(Number(b.instalacion_id)) === resourceKey
            : Number(b.instalacion_id) === Number(row.installation_id)) });
      }
    }
    const value = cache.get(key);
    if (!inAnyWindow(value.windows, new Date(row.start_at), new Date(row.end_at))
      || value.blocks.some(b => overlaps(row.start_at, row.end_at, b.fecha_inicio, b.fecha_fin))) result.add(phaseKey);
  }
  return result;
}

// Personal keeps guarding legacy appointments when the new ledger gate is
// closed. When open, a frozen ledger appointment replaces its legacy primary
// doctor interval, even if that doctor's ID is absent from its real phases.
async function legacyDoctorReservations({ db, doctors, enabled, now, transaction }) {
  if (!doctors.length) return [];
  const { Op } = db.Sequelize;
  const appointments = await db.CitaPaciente.findAll({
    where: { doctor_id: { [Op.in]: doctors }, estado: { [Op.ne]: 'cancelada' }, fin: { [Op.gt]: now } },
    attributes: ['id_cita', 'doctor_id', 'clinica_id', 'inicio', 'fin'],
    order: [['id_cita', 'ASC']], limit: 2001, transaction, lock: transaction.LOCK.UPDATE,
  });
  if (appointments.length > 2000) throw bookingError('booking_calendar_review_required',
    'Hay muchas reservas afectadas. Revisa el cambio de horario por partes.');
  const ids = appointments.map(row => Number(row.id_cita));
  const frozen = enabled && ids.length ? await db.AppointmentBookingOccupancy.findAll({
    where: { appointment_id: { [Op.in]: ids } }, attributes: ['appointment_id'], group: ['appointment_id'], transaction,
  }) : [];
  const frozenIds = new Set(frozen.map(row => Number(row.appointment_id)));
  return appointments.filter(row => !frozenIds.has(Number(row.id_cita))).map(row => ({
    appointment_id: Number(row.id_cita), resource_key: `doctor:${Number(row.doctor_id)}`,
    doctor_id: Number(row.doctor_id), installation_id: null, start_at: row.inicio, end_at: row.fin,
    appointment: { clinica_id: row.clinica_id },
  }));
}

async function withCalendarMutation({ db, doctorId = null, doctorIds = [], installationId = null, clinicId = null, clinic = null, mutate,
  enabled = bookingCapabilities().simple, protectLegacyAppointments = false, now = new Date(), transaction: suppliedTransaction = null,
  undoContext = null, auditActor = null, onValidated = null,
  realtimeEnabled = process.env.AVAILABILITY_REALTIME_ENABLED === 'true',
  notify = require('../lib/calendar-availability-invalidation').notifyCalendarAvailability }) {
  if (!Array.isArray(doctorIds)) throw Error('CALENDAR_MUTATION_SCOPE_INVALID');
  const doctors = [...new Set([...doctorIds, ...(doctorId !== null ? [doctorId] : [])].map(Number))];
  if ((!doctors.length && !installationId && !clinicId) || doctors.length > 31
    || [...doctors, installationId, clinicId].filter(v => v !== null)
    .some(v => !Number.isSafeInteger(Number(v)) || Number(v) <= 0)) throw Error('CALENDAR_MUTATION_SCOPE_INVALID');
  const execute = async transaction => {
    if (transaction.options?.isolationLevel !== 'READ COMMITTED') throw Error('booking_requires_read_committed');
    if (!enabled && !protectLegacyAppointments) {
      if (doctors.length) await require('./personalCalendarUndo.service').lockRevisions({ db, doctorIds: doctors, transaction });
      const value = await mutate(transaction);
      if (doctors.length) await require('./personalCalendarUndo.service').bumpRevisions({ db, doctorIds: doctors, transaction });
      return value;
    }
    if (!enabled && (!doctors.length || installationId || clinicId)) throw Error('CALENDAR_LEGACY_SCOPE_INVALID');
    // Shared by bookings, exclusive only when editing the clinic's opening
    // hours. Unrelated bookings remain parallel; there is no global clinic mutex.
    if (clinicId) {
      const found = await db.Clinica.findByPk(clinicId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!found) throw bookingError('clinic_not_found', 'Clínica no encontrada.', null, 404);
    }
    if (installationId && !clinic) {
      const room = await db.Instalacion.findByPk(installationId, { transaction });
      if (!room) throw bookingError('installation_not_found', 'Instalación no encontrada.', null, 404);
      clinic = await db.Clinica.findByPk(room.clinica_id, { transaction });
    }
    const mapping = installationId ? await resolveInstallationKeys({ db, clinic, installationIds: [Number(installationId)], transaction, enabled: true }) : null;
    const keys = [...doctors.map(id => `doctor:${id}`), ...(mapping ? [mapping.keys.get(Number(installationId))] : [])];
    if (enabled) await lockBookingResources({ db, resourceKeys: keys, transaction });
    // A doctor may have no pivot row yet. The durable revision is its shared
    // mutex even with the ledger gate closed; lock before reading any snapshot.
    await require('./personalCalendarUndo.service').lockRevisions({ db, doctorIds: doctors, transaction });
    if (!enabled) await db.DoctorClinica.findAll({ where: { doctor_id: { [db.Sequelize.Op.in]: [...doctors].sort((a, b) => a - b) } },
      attributes: ['id'], order: [['doctor_id', 'ASC'], ['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE });
    const { Op } = db.Sequelize;
    const rows = enabled ? await db.AppointmentBookingOccupancy.findAll({ where: { ...(clinicId ? {} : { resource_key: { [Op.in]: keys } }), end_at: { [Op.gt]: now } },
      include: [{ model: db.CitaPaciente, as: 'appointment', required: true, attributes: ['clinica_id'], where: { estado: { [Op.ne]: 'cancelada' }, ...(clinicId ? { clinica_id: Number(clinicId) } : {}) } }],
      order: [['start_at', 'ASC']], limit: 2001, transaction }) : [];
    if (protectLegacyAppointments) rows.push(...await legacyDoctorReservations({ db, doctors, enabled, now, transaction }));
    if (rows.length > 2000) throw bookingError('booking_calendar_review_required', 'Hay muchas reservas afectadas. Revisa el cambio de horario por partes.');
    if (clinicId) await lockBookingResources({ db, resourceKeys: rows.map(r => r.resource_key), transaction });
    // Each equivalent room must observe a block entered under any of its aliases.
    // Preserve the actual booked room for its own opening hours; alias block
    // projection is supplied to the validator below.
    const undoService = require('./personalCalendarUndo.service');
    const canCaptureUndo = undoContext && db.PersonalCalendarUndoReceipt && db.PersonalCalendarRevision;
    const undoBefore = canCaptureUndo ? await undoService.loadSnapshot({ db, doctorIds: doctors, transaction }) : null;
    const before = await uncoveredPhases({ db, rows, transaction, installationMapping: mapping });
    const value = await mutate(transaction);
    const after = await uncoveredPhases({ db, rows, transaction, installationMapping: mapping });
    const introduced = [...after].filter(key => !before.has(key));
    if (introduced.length) throw bookingError('booking_calendar_conflict',
      'El cambio dejaría citas reservadas fuera de horario o dentro de un bloqueo. Reprograma esas citas antes de guardar el cambio.',
      { affected_appointments: new Set(introduced.map(key => key.split(':')[0])).size });
    if (onValidated) await onValidated(transaction, value);
    const revisions = await undoService.bumpRevisions({ db, doctorIds: doctors, transaction });
    if (canCaptureUndo) {
      const undoAfter = await undoService.loadSnapshot({ db, doctorIds: doctors, transaction });
      if (auditActor) {
        const audit = require('./platformAudit.clinicalActions');
        if (audit.scheduleEnabled()) {
          const changes = undoService.changesBetween(undoBefore, undoAfter);
          await audit.recordAvailabilityScopes({ db, transaction, actor: auditActor,
            scopes: undoService.changedScopes(undoBefore, undoAfter, changes) });
        }
      }
      const undo = await undoService.createReceipt({ db, doctorIds: doctors, actorId: undoContext.actorId,
        before: undoBefore, after: undoAfter, revisions, transaction, enabled, now: undoContext.now ? undoContext.now() : new Date() });
      return { value, undo };
    }
    return value;
  };
  const executeAndNotify = async transaction => {
    const result = await execute(transaction);
    if (realtimeEnabled) transaction.afterCommit(async () => {
      try {
        if (doctors.length) {
          for (const id of doctors) await notify({ db, doctorId: id, installationId, clinicId });
        } else await notify({ db, doctorId, installationId, clinicId });
      }
      catch (_) { console.warn('[availability-realtime] calendar_refresh_failed'); }
    });
    return result;
  };
  return suppliedTransaction ? executeAndNotify(suppliedTransaction) : db.sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, executeAndNotify);
}

// Account merges must not rewrite a doctor's identity underneath immutable
// booking/budget snapshots. This rare administrative operation fails closed
// with an actionable review instead of partially migrating clinical history.
async function assertDoctorIdentityMutable({ db, doctorIds, transaction, enabled = bookingCapabilities().simple }) {
  if (transaction?.options?.isolationLevel !== 'READ COMMITTED') throw Error('booking_requires_read_committed');
  const doctors = [...new Set(doctorIds.map(Number))].sort((a, b) => a - b);
  // Sharing takes resource anchors, then durable revisions. Take the same
  // mutexes before reading: a link committed while we wait must be visible to
  // the identity guard, including when the booking ledger is disabled.
  if (enabled) await lockBookingResources({ db, resourceKeys: doctors.map(id => `doctor:${id}`), transaction });
  await require('./personalCalendarUndo.service').lockRevisions({ db, doctorIds: doctors, transaction });
  const shared = await db.DoctorClinica.findOne({ where: { doctor_id: { [db.Sequelize.Op.in]: doctors },
    shared_schedule_source_id: { [db.Sequelize.Op.ne]: null } }, attributes: ['id'], transaction,
    skipSharedScheduleProjection: true });
  if (shared) throw bookingError('personal_schedule_sharing_unlink_required',
    'Desvincula los calendarios compartidos antes de fusionar la identidad del profesional.');
  if (!enabled) return;
  const { Op, fn, col, where, literal } = db.Sequelize;
  const refersToDoctor = (column, path) => ({ [Op.or]: doctors.map(id =>
    where(fn('JSON_CONTAINS', fn('JSON_EXTRACT', col(column), literal(db.sequelize.escape(path))), JSON.stringify(Number(id))), 1)) });
  const evidence = await Promise.all([
    db.AppointmentBookingOccupancy.findOne({ where: { doctor_id: { [Op.in]: doctors } }, attributes: ['id'], transaction }),
    db.Tratamiento.findOne({ where: refersToDoctor('clinical_config', '$.booking_profile.phases[*].professionals.ids'), attributes: ['id_tratamiento'], transaction }),
    db.PatientProgramSession.findOne({ where: refersToDoctor('snapshot', '$.booking_profile.phases[*].professionals.ids'), attributes: ['id'], transaction }),
    db.EconomicBudgetVersion.findOne({ where: refersToDoctor('lines', '$[*].program_snapshot.appointments[*].booking_profile.phases[*].professionals.ids'), attributes: ['id'], transaction }),
  ]);
  if (evidence.some(Boolean)) throw bookingError('booking_calendar_identity_review_required',
    'Este profesional figura en tratamientos o reservas con historial protegido. Revisa sus asignaciones antes de fusionar las cuentas.');
}

function sendCalendarMutationError(error, res) {
  if (!/^(booking_calendar_|personal_schedule_sharing_)/.test(error?.code || '')) return false;
  res.status(error.status || 409).json({ message: error.message, code: error.code, details: error.details || null });
  return true;
}

module.exports = { withCalendarMutation, uncoveredPhases, sendCalendarMutationError, assertDoctorIdentityMutable };

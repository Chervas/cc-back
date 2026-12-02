'use strict';

const { hash } = require('../lib/cliniccloud-import/adapter');
const { planRevision, schedulingState } = require('../lib/program-replan');
const { seriesIssues } = require('../lib/program-booking');
const { importReviewVersion, appointmentImportReview } = require('../lib/appointment-import-review');
const { hasCompletedAppointmentCare } = require('../lib/appointment-care');
const { localInstant } = require('../lib/program-reschedule');

const actions = new Set(['link', 'unlink', 'performed']);
const strategies = new Set(['single', 'following']);
const inactive = new Set(['cancelada', 'no_asistio', 'reprogramada']);
const recordable = new Set(['pendiente', 'info_enviada', 'info_confirmada', 'recordatorio_enviado',
  'recordatorio_confirmado', 'cambio_solicitado', 'ha_acudido', 'en_atencion']);
const positive = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;
const json = value => typeof value === 'string' ? JSON.parse(value) : value || {};
const id = appointment => Number(appointment?.id_cita) || null;
const plain = appointment => appointment?.toJSON ? appointment.toJSON() : appointment;
const fail = (code, message, statusCode = 409, details = null) => { throw Object.assign(new Error(message), { code, statusCode, details }); };
const interval = appointment => [new Date(appointment.inicio).toISOString(), new Date(appointment.fin).toISOString()];

function command(raw) {
  if (!raw || !actions.has(raw.action) || !strategies.has(raw.strategy) || !/^[a-zA-Z0-9_-]{1,64}$/.test(raw.session_key || '')
    || !/^[a-f0-9]{64}$/.test(raw.expected_plan_revision || '')) fail('program_session_change_invalid', 'Elige una sesión y actualiza sus citas.', 400);
  const base = { action: raw.action, strategy: raw.strategy, session_key: raw.session_key, expected_plan_revision: raw.expected_plan_revision };
  if (raw.action === 'unlink') return base;
  if (raw.action === 'performed' && raw.attested !== true) fail('program_care_attestation_required', 'Confirma que esta atención se realizó.', 400);
  if (positive(raw.appointment_id) && !raw.historical) return { ...base, appointment_id: Number(raw.appointment_id) };
  const historical = raw.historical;
  if (raw.action !== 'performed' || !historical || raw.appointment_id != null || !positive(historical.doctor_id)
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(historical.start || '') || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(historical.end || '')) {
    fail('program_session_appointment_invalid', 'Elige una cita o indica el intervalo real y el profesional de la atención.', 400);
  }
  return { ...base, historical: { start: historical.start, end: historical.end, doctor_id: Number(historical.doctor_id) } };
}

function reserved(session, now) {
  const appointment = session?.appointment;
  return session?.scheduling_status === 'reserved' && appointment && new Date(appointment.inicio) > now
    && !appointment.arrived_at && !appointment.care_started_at && !appointment.care_completed_at && !session.record?.consumption_movement_id;
}

function treatmentShape(session) {
  const profile = session.booking_profile;
  return hash({
    treatments: session.treatment_ids,
    duration: session.duration_minutes,
    phases: profile.phases.map(({ key, label, ...phase }) => phase),
    version: profile.version,
    scheduling: profile.scheduling_mode,
  });
}

function scopedStatus(session, slot, complete) {
  if (!slot) return 'pending';
  if (complete) return 'completed';
  return schedulingState(session.record, slot);
}

function appointmentView(appointment) {
  if (!appointment) return null;
  const [start_at, end_at] = interval(appointment);
  return { id: id(appointment), start_at, end_at, status: appointment.estado,
    performed: hasCompletedAppointmentCare(appointment), doctor_id: Number(appointment.doctor_id) || null };
}

function createService({ db, load, assertSchedulable, now, consume, assertRelativeSessions, validateLinkedReservation }) {
  async function historicalRow(plan, session, evidence, transaction) {
    const start = localInstant(evidence.start, plan.timeZone), end = localInstant(evidence.end, plan.timeZone);
    if (end > now() || start >= end || end - start > 86400000) fail('program_care_range_invalid', 'Indica un intervalo de atención ya pasado.');
    const doctor = await db.DoctorClinica.findOne({ where: { clinica_id: plan.voucher.clinic_id,
      doctor_id: evidence.doctor_id, activo: true }, transaction });
    if (!doctor) fail('program_care_professional_invalid', 'Elige un profesional activo de esta clínica.');
    const overlap = await db.CitaPaciente.findOne({ where: { paciente_id: plan.voucher.patient_id, clinica_id: plan.voucher.clinic_id,
      estado: { [db.Sequelize.Op.notIn]: [...inactive] }, inicio: { [db.Sequelize.Op.lt]: end }, fin: { [db.Sequelize.Op.gt]: start } }, transaction });
    if (overlap) fail('program_care_appointment_exists', 'Ya hay una cita en ese horario. Selecciónala para registrar la atención.');
    return { clinica_id: plan.voucher.clinic_id, paciente_id: plan.voucher.patient_id, doctor_id: evidence.doctor_id,
      inicio: start, fin: end, estado: 'completada', tratamiento_id: session.treatment_ids[0], tipo_cita: 'continuacion',
      source_system: 'retrospective_care' };
  }

  async function candidateFor(plan, target, request, transaction, lock) {
    if (request.action === 'unlink') return null;
    if (request.historical) return historicalRow(plan, target, request.historical, transaction);
    if (id(target.appointment) === request.appointment_id && request.action !== 'performed') {
      fail('program_session_unchanged', 'Esta cita ya corresponde a la sesión elegida.');
    }
    const row = await db.CitaPaciente.findOne({ where: { id_cita: request.appointment_id, clinica_id: plan.voucher.clinic_id,
      paciente_id: plan.voucher.patient_id }, transaction, ...(lock ? { lock: transaction.LOCK.UPDATE } : {}) });
    const data = plain(row), same = id(target.appointment) === id(data);
    if (!data || (!same && (data.voucher_id || json(data.import_metadata).program_session)) || data.es_provisional
      || inactive.has(data.estado)) fail('program_session_appointment_unavailable', 'La cita debe pertenecer al mismo paciente y clínica y estar disponible para vincular.');
    if (!same) {
      const claimed = await db.EconomicBudgetEvent.findOne({ where: { event_type: 'appointment_linked',
        metadata: { appointment_id: request.appointment_id } }, attributes: ['id'], transaction });
      if (claimed) fail('program_session_appointment_claimed', 'Esta cita ya está vinculada a otro concepto de presupuesto.');
    }
    if (request.action === 'performed') {
      if (new Date(data.fin) > now() || data.care_legacy_attendance
        || (!hasCompletedAppointmentCare(data) && !recordable.has(data.estado))) fail('program_care_appointment_unavailable', 'Elige una cita pasada con atención acreditada.');
      if ((data.tratamiento_id && (!target.treatment_ids.includes(Number(data.tratamiento_id))
        || target.treatment_ids.length !== 1 && !same)) || (!data.tratamiento_id && data.care_started_at && !same)) {
        fail('program_care_treatment_mismatch', 'El tratamiento de la cita debe corresponder a la sesión seleccionada.');
      }
      return data;
    }
    if (!reserved({ appointment: data, scheduling_status: 'reserved' }, now())) fail('program_session_link_future_required', 'Elige una cita futura. Para atenciones pasadas, usa Registrar sesión realizada.');
    const review = appointmentImportReview(data);
    if (review?.pending_assignment?.length || review?.resources_need_review) fail('program_link_import_review_required', 'Revisa primero el tratamiento, el profesional y los recursos de la cita.');
    return { ...data, arrangement_booking: await validateLinkedReservation(plan, target, data, transaction, lock) };
  }

  async function previewChange(plan, request, transaction, lock) {
    assertSchedulable(plan);
    if (planRevision(plan) !== request.expected_plan_revision) fail('program_session_revision_changed', 'Las sesiones han cambiado. Actualiza el plan.');
    const target = plan.sessions.find(row => row.key === request.session_key);
    const recordingOwnCare = request.action === 'performed' && request.appointment_id && id(target?.appointment) === request.appointment_id
      && !target.appointment.care_legacy_attendance && ['reserved', 'completed'].includes(target.scheduling_status);
    if (!target || target.record?.consumption_movement_id || !recordingOwnCare
      && (!['pending','reserved'].includes(target.scheduling_status)
        || target.appointment && !inactive.has(target.appointment.estado) && !reserved(target, now()))) {
      fail('program_session_not_editable', 'Elige una sesión pendiente o una cita futura que aún no se haya iniciado.');
    }
    if (request.action === 'unlink' && !reserved(target, now())) fail('program_session_not_linked', 'Esta sesión ya está sin cita.');
    const candidate = await candidateFor(plan, target, request, transaction, lock);
    const entries = plan.sessions.map(row => ({ row, appointment: plain(row.appointment), origin: row }));
    const first = entries.findIndex(entry => entry.row.key === target.key), detached = [];
    const selected = entries[first];
    if (selected.appointment && id(selected.appointment) !== id(candidate)) detached.push(selected.appointment);
    Object.assign(selected, { appointment: candidate, origin: id(target.appointment) === id(candidate) ? target : null, selected: true });
    if (request.strategy === 'following') {
      const suffix = entries.slice(first + 1);
      const shiftLeft = request.action === 'unlink';
      const movable = shiftLeft ? suffix : entries.slice(first);
      const original = movable.filter(entry => entry.row.appointment
        && (shiftLeft || id(entry.row.appointment) !== id(candidate)));
      if (!original.length || suffix.some(entry => entry.row.appointment && !reserved(entry.row, now()))
        || suffix.some(entry => entry.row.record?.consumption_movement_id || !['pending','reserved'].includes(entry.row.scheduling_status))) {
        fail('program_session_following_unavailable', 'El tramo posterior tiene sesiones sin reservas compatibles o conserva atención registrada.');
      }
      const targets = shiftLeft ? entries.slice(first) : suffix;
      for (const entry of targets) Object.assign(entry, { appointment: null, origin: null });
      let targetIndex = 0;
      for (const source of original) {
        const destination = targets[targetIndex];
        if (!destination || treatmentShape(destination.row) !== treatmentShape(source.row)) {
          // A resource replan is a different command. Keep the unassigned visit
          // visible at its existing hour; never silently repurpose clinical work.
          if (shiftLeft) fail('program_session_following_incompatible', 'Las citas siguientes tienen tratamiento, duración o recursos distintos.');
          detached.push(plain(source.row.appointment));
          continue;
        }
        Object.assign(destination, { appointment: plain(source.row.appointment), origin: source.row });
        targetIndex++;
      }
      if (!targetIndex) fail('program_session_following_incompatible', 'No hay citas posteriores compatibles para recolocar.');
    }
    const retainedIds = new Set(entries.map(entry => id(entry.appointment)).filter(Boolean));
    const unlinked = [...new Map(detached.filter(appointment => !retainedIds.has(id(appointment))).map(appointment => [id(appointment), appointment])).values()];
    const changed = entries.filter(entry => id(entry.appointment) !== id(entry.row.appointment) || entry.selected && request.action === 'performed');
    if (!changed.length) fail('program_session_unchanged', 'Este cambio no modifica ninguna sesión.');
    const activeCount = entries.filter(entry => entry.selected && request.action === 'performed'
      || entry.appointment && !hasCompletedAppointmentCare(entry.appointment) && !inactive.has(entry.appointment.estado)
      && !entry.row.record?.consumption_movement_id && entry.row.scheduling_status !== 'completed').length;
    if (activeCount > Number(plan.voucher.available_units)) fail('program_units_insufficient', 'No quedan unidades disponibles para estas citas.');
    const issues = seriesIssues(entries.map(entry => ({ ...entry.row,
      start_at: entry.appointment && !inactive.has(entry.appointment.estado) ? entry.appointment.inicio : null,
      end_at: entry.appointment && !inactive.has(entry.appointment.estado) ? entry.appointment.fin : null })), plan.snapshot.cadence, plan.timeZone);
    if (issues.length) fail('program_cadence_conflict', 'La propuesta no conserva el orden o la pauta del programa.', 409, issues);
    assertRelativeSessions(changed.filter(entry => entry.appointment && !(entry.selected && request.action === 'performed')).map(entry => entry.row));
    const rows = entries.map(({ row, appointment, selected: chosen }) => {
      const performed = chosen && request.action === 'performed';
      const after = appointmentView(appointment);
      return { key: row.key, label: row.label, before: appointmentView(row.appointment),
        after: performed ? { ...after, performed: true, status: 'completada' } : after,
        status: scopedStatus(row, appointment, performed) };
    });
    const preview = { rows, detached: unlinked.map(appointmentView), reminders_changed: false, consumed_units: request.action === 'performed' ? 1 : 0 };
    return { changed, unlinked, preview: { ...preview, sha256: hash({ request, preview,
      appointment_revision: candidate && id(candidate) ? importReviewVersion(candidate) : null }) } };
  }

  async function read(options) {
    const plan = await load(options);
    if (!plan.operationallyAuthorized) fail('program_purchase_not_schedulable', 'La compra debe estar aceptada para vincular sus citas.');
    const rows = await db.CitaPaciente.findAll({ where: { clinica_id: plan.voucher.clinic_id,
      paciente_id: plan.voucher.patient_id, estado: { [db.Sequelize.Op.notIn]: [...inactive] } },
      order: [['inicio', 'DESC'], ['id_cita', 'DESC']], limit: 150 });
    const professionals = await db.DoctorClinica.findAll({ where: { clinica_id: plan.voucher.clinic_id, activo: true },
      attributes: ['doctor_id'], order: [['doctor_id', 'ASC']],
      ...(db.Usuario ? { include: [{ model: db.Usuario, as: 'doctor', attributes: ['id_usuario', 'nombre', 'apellidos'] }] } : {}) });
    const candidates = rows.filter(row => !row.es_provisional && (!row.voucher_id || Number(row.voucher_id) === Number(plan.voucher.id)))
      .map(row => ({ ...appointmentView(row), current_session_key: plan.sessions.find(session => id(session.appointment) === id(row))?.key || null,
        treatment_id: Number(row.tratamiento_id) || null, past: new Date(row.fin) <= now(), legacy: !!row.care_legacy_attendance }));
    return { revision: planRevision(plan), clinic_id: Number(plan.voucher.clinic_id), timezone: plan.timeZone,
      professionals: [...new Map(professionals.map(row => [Number(row.doctor_id), { id: Number(row.doctor_id),
        name: [row.doctor?.nombre, row.doctor?.apellidos].filter(Boolean).join(' ') || `Profesional ${row.doctor_id}` }])).values()],
      sessions: plan.sessions.map(row => ({ key: row.key, label: row.label, status: row.scheduling_status,
        can_detach: !!reserved(row, now()), consumed: !!row.record?.consumption_movement_id,
        treatment_ids: row.treatment_ids, appointment: appointmentView(row.appointment) })), candidates };
  }

  async function preview(options) {
    return (await previewChange(await load(options), command(options.payload), null, false)).preview;
  }

  async function apply(options) {
    const request = command(options.payload), { request_key, preview_sha256 } = options.payload;
    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(request_key || '') || !/^[a-f0-9]{64}$/.test(preview_sha256 || '')) {
      fail('program_session_confirmation_required', 'Revisa la propuesta antes de confirmar.', 400);
    }
    const requestHash = hash({ request, preview_sha256, actor: Number(options.actorId) });
    return db.sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, async transaction => {
      const plan = await load({ ...options, transaction, lock: true });
      const previous = await db.PatientProgramBookingRequest.findOne({ where: { voucher_id: plan.voucher.id, request_key }, transaction });
      if (previous) {
        if (previous.request_sha256 !== requestHash) fail('program_session_request_conflict', 'La solicitud anterior ya se utilizó para otro cambio.');
        return { ...json(previous.result), replayed: true };
      }
      const draft = await previewChange(plan, request, transaction, true);
      if (draft.preview.sha256 !== preview_sha256) fail('program_session_preview_changed', 'Las citas han cambiado. Revisa la propuesta de nuevo.');
      const actorId = options.actorId, affected = [];
      // Release all keys first so a permutation cannot violate the unique
      // appointment_id index. Every mutation remains in this transaction.
      for (const { row } of draft.changed) if (row.record?.appointment_id) await row.record.update({ appointment_id: null }, { transaction });
      for (const appointment of draft.unlinked) {
        const metadata = { ...json(appointment.import_metadata) };
        delete metadata.program_session;
        await db.CitaPaciente.update({ voucher_id: null, import_metadata: metadata, updated_by: actorId },
          { where: { id_cita: id(appointment) }, transaction });
        affected.push({ action: 'unlinked', appointment_id: id(appointment),
          key: plan.sessions.find(row => id(row.appointment) === id(appointment))?.key || null });
      }
      for (const { row, appointment, origin, selected } of draft.changed) {
        if (!appointment) continue;
        const performed = selected && request.action === 'performed';
        const careChange = performed && !hasCompletedAppointmentCare(appointment);
        const booking = appointment.arrangement_booking;
        const snapshot = { ...plan.snapshot.appointments[row.position], ...(origin?.record ? json(origin.record.snapshot) : {}),
          ...(booking ? { booking_profile: booking.booking_profile, duration_minutes: booking.duration_minutes,
            ...(booking.duration_selection ? { duration_selection: booking.duration_selection } : {}) } : {}),
          key: row.key, label: row.label, offset_days: row.offset_days, program_cadence: plan.snapshot.cadence,
          ...(id(appointment) ? { linked_appointment: { id: id(appointment), source_system: appointment.source_system || null } } : {}) };
        const record = row.record || await db.PatientProgramSession.create({ voucher_id: plan.voucher.id, session_key: row.key,
          position: row.position, snapshot_sha256: plan.snapshot.sha256, snapshot }, { transaction });
        const metadata = { ...json(appointment.import_metadata), program_session: { session_id: String(record.id), key: row.key } };
        if (careChange) Object.assign(metadata, { retrospective_care: { actor_id: actorId, recorded_at: now().toISOString() }, automation_policy: 'hold',
          notification_suppression: { appointment_details: true, day_before: true, same_day: true } });
        const values = { voucher_id: plan.voucher.id, import_metadata: metadata, updated_by: actorId,
          ...(careChange ? { estado: 'completada', care_schedule_start: appointment.inicio, care_completed_at: appointment.fin,
            care_completed_by: actorId, tratamiento_id: appointment.tratamiento_id || row.treatment_ids[0] } : {}) };
        let saved;
        if (id(appointment)) {
          await db.CitaPaciente.update(values, { where: { id_cita: id(appointment) }, transaction });
          saved = { ...appointment, ...values };
        } else saved = await db.CitaPaciente.create({ ...appointment, ...values, created_by: actorId }, { transaction });
        await record.update({ appointment_id: id(saved), snapshot: { ...snapshot, linked_appointment: { id: id(saved),
          source_system: saved.source_system || null } } }, { transaction });
        if (performed) {
          const result = await consume({ db, appointment: saved, voucher: plan.voucher, transaction, actorId });
          if (!result.consumed && !result.already_consumed) fail('program_care_not_consumed', 'No se ha podido registrar el consumo de esta sesión.');
        }
        affected.push({ appointment_id: id(saved), action: !id(appointment) ? 'created' : performed ? 'performed' : 'linked', key: row.key });
      }
      for (const event of affected) await db.PatientOperationalEvent.create({ patient_id: plan.voucher.patient_id,
        clinic_id: plan.voucher.clinic_id, actor_user_id: actorId, event_type: 'appointment.program_linked', source: 'presupuesto',
        occurred_at: now(), metadata: { appointment_id: event.appointment_id, session_action: event.action, program_session_key: event.key || null,
          program_name: plan.snapshot.name, strategy: request.strategy, session_number: event.key ? plan.sessions.find(row => row.key === event.key).position + 1 : null,
          preserved_schedule: event.action !== 'created', reminders_changed: false } }, { transaction });
      const result = { sessions: affected, consumed_units: draft.preview.consumed_units, reminders_changed: false };
      await db.PatientProgramBookingRequest.create({ voucher_id: plan.voucher.id, request_key, request_sha256: requestHash,
        result, created_by: actorId }, { transaction });
      return result;
    });
  }
  return { read, preview, apply };
}
module.exports = { createService };

'use strict';

const { QueryTypes } = require('sequelize');
const { getPhoneLookupCandidates, normalizePhoneDigits } = require('../lib/phone');

const EVENT = 'patient.incident.unwanted';
const BOOKING_STATUSES = ['cancelada', 'no_asistio', 'reprogramada', 'ha_acudido', 'en_atencion', 'completada'];
const positive = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;
const clinicScope = ids => [...new Set(ids.filter(positive).map(Number))];
const liveEvent = event => event?.metadata?.active === true;

function activeUnwantedPatientsSql(onlyPatientIds = false) {
  return `SELECT e.patient_id FROM PatientOperationalEvents e
    INNER JOIN (
      SELECT MAX(id) AS id FROM PatientOperationalEvents
      WHERE event_type = :eventType ${onlyPatientIds ? 'AND patient_id IN (:patientIds)' : ''}
      GROUP BY patient_id
    ) latest ON latest.id = e.id
    WHERE JSON_UNQUOTE(JSON_EXTRACT(e.metadata, '$.active')) = 'true'`;
}

async function activeUnwantedPatientIds({ db, patientIds, transaction }) {
  const ids = [...new Set(patientIds.filter(positive).map(Number))];
  if (!ids.length || !db.PatientOperationalEvent) return new Set();
  const rows = await db.sequelize.query(activeUnwantedPatientsSql(true), {
    replacements: { eventType: EVENT, patientIds: ids }, type: QueryTypes.SELECT, transaction,
  });
  return new Set(rows.map(row => Number(row.patient_id)));
}

async function findUnwantedRecipients({ db, clinicIds, recipients, channels, transaction }) {
  const clinics = clinicScope(clinicIds);
  if (!recipients.length || !clinics.length || !db.PatientOperationalEvent) return new Set();

  // Start from the incidents. A campaign may have thousands of contacts and
  // imported rows may have an exact destination even without a patient id.
  const rows = await db.sequelize.query(`SELECT c.id_clinica AS clinic_id,
    p.id_paciente, p.telefono_movil, p.telefono_secundario, p.email
    FROM (${activeUnwantedPatientsSql()}) unwanted
    INNER JOIN Pacientes p ON p.id_paciente = unwanted.patient_id
    INNER JOIN Clinicas c ON c.id_clinica IN (:clinicIds) AND (
      c.id_clinica = p.clinica_id OR EXISTS (SELECT 1 FROM PacienteClinicas pc
        WHERE pc.paciente_id = p.id_paciente AND pc.clinica_id = c.id_clinica)
    )`, { replacements: { eventType: EVENT, clinicIds: clinics }, type: QueryTypes.SELECT, transaction });

  const patientIds = new Set();
  const phones = new Set();
  const emails = new Set();
  const emailKey = value => String(value || '').trim().toLowerCase();
  for (const row of rows) {
    patientIds.add(Number(row.id_paciente));
    if (channels.includes('whatsapp')) for (const value of [row.telefono_movil, row.telefono_secundario]) {
      const phone = normalizePhoneDigits(value);
      if (phone) phones.add(`${row.clinic_id}:${phone}`);
    }
    if (channels.includes('email') && emailKey(row.email)) emails.add(`${row.clinic_id}:${emailKey(row.email)}`);
  }
  return new Set(recipients.filter(item => {
    const clinic = Number(item.clinica_id) || clinics[0];
    return patientIds.has(Number(item.paciente_id))
      || phones.has(`${clinic}:${normalizePhoneDigits(item.phone)}`)
      || emails.has(`${clinic}:${emailKey(item.email)}`);
  }));
}

function manualExpression(patientSql) {
  return `COALESCE((SELECT JSON_UNQUOTE(JSON_EXTRACT(e.metadata, '$.active'))
    FROM PatientOperationalEvents e WHERE e.patient_id = ${patientSql} AND e.event_type = '${EVENT}'
    ORDER BY e.id DESC LIMIT 1), 'false') = 'true'`;
}

const appointmentHistoryDate = "CASE WHEN a.estado = 'reprogramada' THEN LEAST(a.inicio, a.updated_at) ELSE a.inicio END";

async function appointmentHistorySql(scopeSql, { db, transaction } = {}) {
  // Visit packages have their own migration and may be absent in CRM.
  // Without that table there are no linked extraction rows to exclude.
  const visitMembersAvailable = await db.sequelize.getQueryInterface().tableExists(
    'AppointmentVisitMembers', { transaction, logging: false },
  );
  const excludeExtractions = visitMembersAvailable
    ? "AND NOT EXISTS (SELECT 1 FROM AppointmentVisitMembers avm WHERE avm.appointment_id = a.id_cita AND avm.role = 'prp_extraction')"
    : '';
  return `FROM CitasPacientes a WHERE (${scopeSql})
    AND COALESCE(a.es_provisional, 0) = 0
    ${excludeExtractions}
    AND a.estado IN (${BOOKING_STATUSES.map(value => `'${value}'`).join(',')})
    AND ${appointmentHistoryDate} BETWEEN DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 YEAR) AND UTC_TIMESTAMP()
    AND NOT (a.estado = 'reprogramada' AND COALESCE(a.reschedule_reason, '') IN ('clinic_schedule','administrative_error'))
    ORDER BY ${appointmentHistoryDate} DESC, a.id_cita DESC`;
}

async function attendanceExpression(db, clinicIds) {
  const ids = clinicScope(clinicIds);
  if (!ids.length) return 'FALSE';
  const from = await appointmentHistorySql(`a.paciente_id = Paciente.id_paciente AND a.clinica_id IN (${ids.join(',')})`, { db });
  const latest = `(SELECT a.estado ${from} LIMIT 1)`;
  const previous = `(SELECT a.estado ${from} LIMIT 1 OFFSET 1)`;
  return `((${latest} = 'cancelada' AND ${previous} = 'cancelada')
    OR (${latest} IN ('no_asistio','reprogramada') AND ${previous} = 'no_asistio'))`;
}

async function patientFilter({ db, value, clinicIds }) {
  if (!value || value === 'all') return null;
  if (value === 'unwanted') return manualExpression('Paciente.id_paciente');
  if (value === 'attendance') {
    return `(NOT (${manualExpression('Paciente.id_paciente')}) AND ${await attendanceExpression(db, clinicIds)})`;
  }
  throw Object.assign(new Error('Filtro de incidencias inválido'), { status: 400, code: 'patient_incident_filter_invalid' });
}

function attendanceIncident(rows) {
  const [latest, previous] = rows;
  if (!latest || !previous) return null;
  const statuses = [previous.estado, latest.estado];
  const qualifies = statuses[0] === 'cancelada' && statuses[1] === 'cancelada'
    || statuses[0] === 'no_asistio' && ['no_asistio', 'reprogramada'].includes(statuses[1]);
  if (!qualifies) return null;
  const events = [previous, latest].map(row => ({ state: row.estado, date: new Date(row.incident_at || row.inicio).toISOString() }));
  const revision = [previous, latest].map(row => `${row.id_cita}:${row.estado}:${new Date(row.incident_at || row.inicio).getTime()}`).join('|');
  return { label: 'No suele acudir', events, revision };
}

async function attendance({ db, clinicIds, patientId, leadId, transaction }) {
  const ids = clinicScope(clinicIds);
  if (!ids.length || !positive(patientId) && !positive(leadId)) return null;
  const identities = [positive(patientId) ? 'a.paciente_id = :patientId' : '', positive(leadId) ? 'a.lead_intake_id = :leadId' : ''].filter(Boolean);
  const scope = `a.clinica_id IN (:clinicIds) AND (${identities.join(' OR ')})`;
  const history = await appointmentHistorySql(scope, { db, transaction });
  const rows = await db.sequelize.query(`SELECT a.id_cita, a.estado, ${appointmentHistoryDate} AS incident_at ${history} LIMIT 2`, {
    replacements: { clinicIds: ids, patientId: Number(patientId) || null, leadId: Number(leadId) || null },
    type: QueryTypes.SELECT, transaction,
  });
  return attendanceIncident(rows);
}

async function latestEvent({ db, patientId, transaction, activeOnly = false }) {
  if (!positive(patientId) || !db.PatientOperationalEvent) return null;
  return db.PatientOperationalEvent.findOne({
    where: { patient_id: patientId, event_type: EVENT },
    ...(activeOnly ? { attributes: ['id', [db.sequelize.literal("JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.active'))"), 'activeFlag']] } : {}),
    order: [['id', 'DESC']], raw: true, transaction,
  });
}

async function bookingIncident(options) {
  const event = await latestEvent(options);
  if (event?.activeFlag === 'true' || liveEvent(event)) return { kind: 'unwanted', label: 'No deseado', revision: `unwanted:${event.id}` };
  const warning = await attendance(options);
  return warning ? { ...warning, kind: 'attendance' } : null;
}

async function summary({ db, patientId, clinicIds, transaction }) {
  const event = await latestEvent({ db, patientId, transaction });
  const active = liveEvent(event);
  const mayReadReason = active && clinicScope(clinicIds).includes(Number(event.clinic_id));
  let author = null;
  if (mayReadReason && positive(event.actor_user_id)) {
    const actor = await db.Usuario.findByPk(event.actor_user_id, { attributes: ['nombre', 'apellidos'], raw: true, transaction });
    if (actor) author = [actor.nombre, actor.apellidos].filter(Boolean).join(' ');
  }
  return {
    unwanted: active ? {
      ...(mayReadReason ? { reason: event.metadata.reason, occurred_at: event.occurred_at, author,
        review_id: event.metadata.review_id || null } : {}),
      editable_in_clinic: mayReadReason ? event.clinic_id : null,
    } : null,
    attendance: active ? null : await attendance({ db, patientId, clinicIds, transaction }),
  };
}

async function setUnwanted({ db, patientId, clinicId, actorId, active, reason, reviewId, transaction }) {
  const current = await latestEvent({ db, patientId, transaction });
  if (liveEvent(current) && Number(current.clinic_id) !== Number(clinicId)) {
    throw Object.assign(new Error('La incidencia se gestiona desde la clínica que la registró.'), { status: 409, code: 'patient_incident_other_clinic' });
  }
  if (active && liveEvent(current) && current.metadata.reason === reason && (current.metadata.review_id || null) === (reviewId || null)) return;
  if (!active && !liveEvent(current)) return;
  await db.PatientOperationalEvent.create({
    patient_id: patientId, clinic_id: clinicId, actor_user_id: actorId,
    event_type: EVENT, source: reviewId ? 'google_reviews' : 'patient_record',
    metadata: { active, ...(active ? { reason, ...(reviewId ? { review_id: reviewId } : {}) } : {}) },
  }, { transaction });
}

async function unwantedRecipient({ db, clinicId, patientId, phone, email, transaction }) {
  if (!db.PatientOperationalEvent || !positive(clinicId)) return false;
  if (positive(patientId) && liveEvent(await latestEvent({ db, patientId, transaction }))) return true;
  const digits = normalizePhoneDigits(phone);
  const candidates = getPhoneLookupCandidates(digits);
  if (digits) candidates.push(`00${digits}`);
  const address = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!candidates.length && !address) return false;
  const identities = [
    ...(candidates.length ? ['telefono_movil', 'telefono_secundario'].map(field =>
      `(p.${field} IN (:phones) OR REGEXP_REPLACE(p.${field}, '[^0-9]', '') IN (:phones))`) : []),
    ...(address ? ['LOWER(p.email) = :email'] : []),
  ];
  const rows = await db.sequelize.query(`SELECT p.telefono_movil, p.telefono_secundario, p.email FROM Pacientes p
    WHERE (${identities.join(' OR ')})
      AND (p.clinica_id = :clinicId OR EXISTS (SELECT 1 FROM PacienteClinicas pc
        WHERE pc.paciente_id = p.id_paciente AND pc.clinica_id = :clinicId))
      AND ${manualExpression('p.id_paciente')}`, {
    replacements: { clinicId, phones: candidates, email: address }, type: QueryTypes.SELECT, transaction,
  });
  return rows.some(row => (digits && [row.telefono_movil, row.telefono_secundario].some(value => normalizePhoneDigits(value) === digits))
    || (address && String(row.email || '').trim().toLowerCase() === address));
}

async function assertCommercialAllowed(options) {
  if (!await unwantedRecipient(options)) return;
  throw Object.assign(new Error('El paciente tiene bloqueadas las comunicaciones comerciales.'), {
    code: 'PATIENT_INCIDENT_COMMERCIAL_BLOCK', status: 409, statusCode: 409, retryable: false,
  });
}

module.exports = {
  patientFilter, attendanceIncident, attendance, bookingIncident, summary, setUnwanted,
  activeUnwantedPatientIds, findUnwantedRecipients, unwantedRecipient, assertCommercialAllowed,
};

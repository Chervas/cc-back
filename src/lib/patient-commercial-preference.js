'use strict';

const { createHash } = require('node:crypto');
const { normalizePhoneDigits, getPhoneIdentityCandidates } = require('./phone');

const EVENT = 'patient.commercial_preference_changed';
const SOURCE = 'patient_record';
const CHANNELS = ['whatsapp', 'email', 'sms'];
const key = (clinicId, patientId, channel) => `${clinicId}:${patientId}:${channel}`;
const digits = patient => normalizePhoneDigits(patient?.telefono_movil);
const emailAddress = value => String(value || '').trim().toLowerCase();
const validEmail = value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value);
const contact = (patient, channel) => channel === 'email'
  ? (validEmail(emailAddress(patient?.email)) ? emailAddress(patient.email) : null)
  : digits(patient);
const contactHash = (patient, channel) => {
  const endpoint = contact(patient, channel);
  return endpoint ? createHash('sha256').update(endpoint).digest('hex') : null;
};

async function events({ db, clinicIds, patientIds, channels = CHANNELS, transaction, limit }) {
  if (!db.PatientOperationalEvent || !clinicIds.length || patientIds?.length === 0) return [];
  const { Op } = db.Sequelize;
  return db.PatientOperationalEvent.findAll({
    where: { clinic_id: { [Op.in]: clinicIds }, event_type: EVENT, source: SOURCE,
      channel: { [Op.in]: channels }, ...(patientIds ? { patient_id: { [Op.in]: patientIds } } : {}) },
    attributes: ['id', 'patient_id', 'clinic_id', 'channel', 'actor_user_id', 'metadata', 'occurred_at'],
    order: [['id', 'DESC']], raw: true, transaction, ...(limit ? { limit } : {}),
  });
}

function latest(rows) {
  const decisions = new Map();
  for (const row of rows) {
    if (!CHANNELS.includes(row.channel) || row.metadata?.version !== 1 || typeof row.metadata.allowed !== 'boolean') continue;
    const identity = key(row.clinic_id, row.patient_id, row.channel);
    if (!decisions.has(identity)) decisions.set(identity, row);
  }
  return decisions;
}

function effective(row, patient, channel) {
  if (!row?.metadata?.allowed) return row?.metadata?.allowed === false ? 'refused' : null;
  const current = contactHash(patient, channel);
  return current && row.metadata.contact_hash === current ? 'allowed' : null;
}

async function refusals({ db, clinicIds, patientIds, phone, email, channel, transaction }) {
  const result = { patientIds: new Set(), phoneDigits: new Set() };
  if (!db.PatientOperationalEvent || !CHANNELS.includes(channel) || !clinicIds?.length
    || (patientIds?.length === 0 && !phone && !email)) return result;
  const { Op } = db.Sequelize;
  const ids = new Set((patientIds || []).map(Number).filter(Boolean));
  const number = normalizePhoneDigits(phone);
  if ((number || email) && db.Paciente) {
    const candidates = getPhoneIdentityCandidates(phone);
    const matches = await db.Paciente.findAll({
      where: number
        ? { [Op.or]: [{ telefono_movil: { [Op.in]: candidates } }, { telefono_secundario: { [Op.in]: candidates } }] }
        : db.Sequelize.where(db.Sequelize.fn('LOWER', db.Sequelize.fn('TRIM', db.Sequelize.col('email'))), emailAddress(email)),
      attributes: ['id_paciente', 'telefono_movil', 'telefono_secundario', 'email'], raw: true, transaction, limit: 101,
    });
    if (matches.length > 100) throw Object.assign(Error('patient_commercial_contact_review_required'), { status: 409, retryable: false });
    for (const patient of matches) {
      if (!number || [patient.telefono_movil, patient.telefono_secundario].some(value => normalizePhoneDigits(value) === number))
        ids.add(Number(patient.id_paciente));
    }
  }
  const selectedIds = patientIds || number || email ? [...ids] : null;
  const decisions = latest(await events({ db, clinicIds, patientIds: selectedIds, channels: [channel], transaction }));
  for (const row of decisions.values()) if (row.metadata.allowed === false) result.patientIds.add(Number(row.patient_id));
  if (channel === 'whatsapp' && result.patientIds.size && db.Paciente) {
    const patients = await db.Paciente.findAll({
      where: { id_paciente: { [Op.in]: [...result.patientIds] } }, attributes: ['telefono_movil', 'telefono_secundario'], raw: true, transaction,
    });
    for (const patient of patients) {
      for (const value of [patient.telefono_movil, patient.telefono_secundario]) {
        const normalized = normalizePhoneDigits(value);
        if (normalized) result.phoneDigits.add(normalized);
      }
    }
  }
  return result;
}

module.exports = { EVENT, SOURCE, CHANNELS, key, contact, contactHash, events, latest, effective, refusals };

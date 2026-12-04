'use strict';

const { normalizePhoneDigits, getPhoneIdentityCandidates } = require('../lib/phone');
const { verifiedSignedChoices } = require('../lib/bs-privacy-commercial-preferences');
const manualPreferences = require('../lib/patient-commercial-preference');

const IMPORT_SOURCE = 'cliniccloud_publicidad_legacy';
const ATTESTATION = 'patient.commercial_channels_attested';
const INCIDENT = 'patient.incident.unwanted';
const labels = {
  no_mobile: 'Sin móvil válido', not_selected: 'Fuera de la selección',
  historical_refusal: 'Negativa registrada en Clinic Cloud', signed_refusal: 'Comunicaciones rechazadas',
  no_evidence: 'Sin autorización verificable para WhatsApp', opted_out: 'Baja comercial',
  channel_opt_out: 'Baja de WhatsApp', incident: 'Paciente no deseado',
  shared_mobile: 'Móvil compartido entre fichas', duplicate_mobile: 'Móvil duplicado en la selección',
  already_processed: 'Envío ya registrado', contact_changed: 'Móvil o clínica de la ficha cambiado',
};

function mobile(value) {
  const digits = normalizePhoneDigits(value);
  return digits && /^(?!0)\d{9,15}$/.test(digits) && (!/^34\d{9}$/.test(digits) || /^34[67]/.test(digits)) ? digits : null;
}

const listKey = (clinic, key) => `${clinic}:${key}`;
function json(value) {
  if (typeof value !== 'string') return value || {};
  try { return JSON.parse(value) || {}; } catch { return {}; }
}
const dateValue = value => new Date(value || 0).getTime();

function groupBy(rows, getKey) {
  const groups = new Map();
  for (const row of rows) {
    const key = getKey(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

function patientDecision(patient, { history = [], documents = [], attestations = [], importedRestrictions = [], manual = null }) {
  const preference = manualPreferences.effective(manual, patient, 'whatsapp');
  if (preference === 'refused') return 'opted_out';
  const historicalNo = history.filter(row => ['NO', 'conflicto'].includes(row.flag));
  const cutOff = Math.max(0, ...[...historicalNo, ...importedRestrictions].map(row => dateValue(row.created_at)));
  const latest = documents.filter(row => row.answer).sort((a, b) => dateValue(b.date) - dateValue(a.date) || b.id - a.id)[0];
  if (latest?.answer === 'no') return 'signed_refusal';
  if (latest?.answer === 'yes' && dateValue(latest.date) > cutOff) return null;
  if (cutOff) return 'historical_refusal';
  if (preference === 'allowed') return null;
  const attested = attestations.some(row => {
    const metadata = json(row.metadata);
    const evidence = metadata.original_evidence;
    if (Number(patient.clinica_id) !== 72 || Number(row.clinic_id) !== 72 || row.source !== 'clinic_historical_attestation'
      || !row.actor_user_id || metadata.attestation_ref !== 'bs-medical-commercial-channels-2026-11-25'
      || !Array.isArray(metadata.channels) || !metadata.channels.includes('whatsapp')) return false;
    return evidence?.kind === 'clinic_cloud_marketing_yes'
      ? history.some(entry => Number(entry.id) === Number(evidence.id) && entry.flag === 'SI')
      : evidence?.kind === 'signed_marketing_yes_without_channels'
        && documents.some(entry => Number(entry.id) === Number(evidence.id) && entry.legacyYes);
  });
  return attested ? null : 'no_evidence';
}

function alreadyProcessed(row) {
  return !!(row.app_message_id || row.provider_message_id || row.sent_at ||
    row.dispatch_status && !['pending', 'skipped'].includes(row.dispatch_status));
}

function evaluate(rows, evidence, { clinicId, externalConsent = false, now = new Date(), inFlightId = null } = {}) {
  const reasons = new Map();
  const selected = rows.filter(row => row.selected !== false && row.selected !== 0);
  const used = new Set(rows.filter(row => Number(row.id) !== inFlightId && alreadyProcessed(row)).map(row => mobile(row.phone)).filter(Boolean));
  const phoneGroups = groupBy(selected, row => mobile(row.phone));
  const exclusions = {};
  let eligible = 0;
  let unpriced = 0;
  for (const [phone, items] of phoneGroups) {
    let chosen = false;
    for (const row of items) {
      const patientId = Number(row.paciente_id) || null;
      const clinic = Number(row.clinica_id || clinicId);
      const owners = evidence.owners.get(listKey(clinic, phone)) || [];
      const owner = patientId && owners.find(value => Number(value.id_paciente) === patientId);
      const patientKey = listKey(clinic, patientId);
      const phoneKey = listKey(clinic, phone);
      const restrictions = [...(evidence.optOutByPhone.get(phoneKey) || []), ...(evidence.optOutByPatient.get(patientKey) || [])];
      let reason;
      if (!phone) reason = 'no_mobile';
      else if (used.has(phone)) reason = 'already_processed';
      else if (row.dispatch_status === 'skipped' || row.status && row.status !== 'ready') reason = row.last_error_code || 'not_selected';
      else if (!clinic || patientId && (!owner || owner.fecha_baja || mobile(owner.telefono_movil) !== phone)) reason = 'contact_changed';
      else if (restrictions.some(item => item.scope === 'whatsapp_channel') || evidence.channelRefusals.has(phoneKey)) reason = 'channel_opt_out';
      else if (restrictions.some(item => !item.imported)) reason = 'opted_out';
      else if (owners.some(patient => evidence.incidents.has(Number(patient.id_paciente)))) reason = 'incident';
      else if (owners.some(patient => evidence.rejected.has(Number(patient.id_paciente)))) reason = 'signed_refusal';
      else if (owners.length > 1 || new Set(items.map(item => Number(item.paciente_id) || null)).size > 1) reason = 'shared_mobile';
      else if (owners.length) {
        const id = Number(owners[0].id_paciente);
        reason = patientDecision(owners[0], {
          history: evidence.history.get(listKey(clinic, id)), documents: evidence.documents.get(listKey(clinic, id)),
          attestations: evidence.attestations.get(id), importedRestrictions: restrictions,
          manual: evidence.manual?.get(manualPreferences.key(clinic, id, 'whatsapp')),
        });
      } else if (!externalConsent) reason = 'no_evidence';
      if (!reason && chosen) reason = 'duplicate_mobile';
      if (reason) {
        reasons.set(Number(row.id), reason);
        exclusions[reason] = (exclusions[reason] || 0) + 1;
      } else {
        chosen = true;
        eligible++;
        if (!/^34[67]\d{8}$/.test(phone)) unpriced++;
      }
    }
  }
  return { reasons, stats: { calculated_at: now.toISOString(), selected: selected.length, unique_mobiles: phoneGroups.size - Number(phoneGroups.has(null)),
    recipients: eligible, excluded: selected.length - eligible, exclusions, unpriced } };
}

async function assess(db, rows, { clinicIds, clinicId, externalConsent = false, transaction = null, now = new Date(), inFlightId = null } = {}) {
  const clinics = [...new Set((clinicIds || [clinicId]).map(Number).filter(Boolean))];
  if (!clinics.length) throw Error('whatsapp_audience_scope_required');
  const phones = [...new Set(rows.map(row => mobile(row.phone)).filter(Boolean))];
  const { Op, QueryTypes } = db.Sequelize;
  const targets = phones.length <= 100 ? [...new Set(phones.flatMap(phone => [phone, `00${phone}`,
    ...getPhoneIdentityCandidates(phone).map(value => value.replace(/\D/g, ''))]))] : [];
  const patients = phones.length ? await db.sequelize.query(`SELECT p.id_paciente, p.clinica_id, p.telefono_movil,
    p.telefono_secundario, p.fecha_baja, c.id_clinica AS delivery_clinic FROM Pacientes p JOIN Clinicas c
    ON (c.id_clinica=p.clinica_id OR EXISTS (SELECT 1 FROM PacienteClinicas pc WHERE pc.paciente_id=p.id_paciente AND pc.clinica_id=c.id_clinica))
    WHERE c.id_clinica IN (:clinics) ${targets.length ? `AND (REGEXP_REPLACE(p.telefono_movil, '[^0-9]', '') IN (:targets)
      OR REGEXP_REPLACE(p.telefono_secundario, '[^0-9]', '') IN (:targets))` : ''}`, {
    replacements: { clinics, targets }, type: QueryTypes.SELECT, transaction,
  }) : [];
  const requestedPhones = new Set(phones);
  const owners = new Map();
  for (const patient of patients) {
    for (const phone of new Set([mobile(patient.telefono_movil), mobile(patient.telefono_secundario)])) {
      if (!requestedPhones.has(phone)) continue;
      const key = listKey(patient.delivery_clinic, phone);
      if (!owners.has(key)) owners.set(key, []);
      owners.get(key).push(patient);
    }
  }
  const ids = [...new Set([...owners.values()].flat().map(row => Number(row.id_paciente)))];
  const args = { raw: true, transaction };
  const patientWhere = { paciente_id: { [Op.in]: ids } };
  const clinicWhere = { clinica_id: { [Op.in]: clinics } };
  const [history, docs, events, rejects, optOuts, manual] = await Promise.all([
    ids.length && db.PatientCustomField ? db.PatientCustomField.findAll({ ...args, where: { ...patientWhere, ...clinicWhere,
      field_key: 'cliniccloud_publicidad_historica', source: IMPORT_SOURCE, source_column: 'PUBLICIDAD' },
    attributes: ['id','paciente_id','clinica_id','value','created_at'] }) : [],
    ids.length && db.PatientConsentDocument ? db.PatientConsentDocument.findAll({ ...args, where: { ...patientWhere, ...clinicWhere,
      purpose: 'data_protection', status: 'signed', revoked_at: null },
    attributes: ['id','paciente_id','clinica_id','clinic_template_id','clinic_template_version_id','purpose','status','signed_at',
      'expires_at','revoked_at','snapshot_json','snapshot_html'] }) : [],
    ids.length && db.PatientOperationalEvent ? db.PatientOperationalEvent.findAll({ ...args, where: {
      patient_id: { [Op.in]: ids }, event_type: { [Op.in]: [ATTESTATION, INCIDENT] } }, order: [['id','DESC']],
    attributes: ['patient_id','clinic_id','actor_user_id','source','event_type','metadata'] }) : [],
    ids.length && db.PacienteConsentimiento ? db.PacienteConsentimiento.findAll({ ...args,
      where: { ...patientWhere, tipo: 'comunicaciones', estado: 'rechazado' }, attributes: ['paciente_id'] }) : [],
    db.MarketingContactOptOut ? db.MarketingContactOptOut.findAll({ ...args, where: { ...clinicWhere, channel: 'whatsapp', status: 'active',
      scope: { [Op.in]: ['marketing','whatsapp_channel','all','wrong_recipient'] },
      ...(phones.length <= 100 ? { [Op.or]: [patientWhere, { phone_digits: { [Op.in]: phones } }] } : {}) },
    attributes: ['clinica_id','paciente_id','phone_digits','scope','source','inbound_message_id','trigger_message_id','created_at'] }) : [],
    manualPreferences.events({ db, clinicIds: clinics, patientIds: ids, channels: ['whatsapp'], transaction }),
  ]);
  const versions = new Map();
  const templates = new Map();
  if (docs.length) {
    const [sourceVersions, sourceTemplates] = await Promise.all([
      db.ClinicConsentTemplateVersion.findAll({ ...args, where: { id: { [Op.in]: [...new Set(docs.map(doc => doc.clinic_template_version_id))] } },
        attributes: ['id','clinic_template_id','locale','status','body_html','body_json','variable_schema'] }),
      db.ClinicConsentTemplate.findAll({ ...args, where: { id: { [Op.in]: [...new Set(docs.map(doc => doc.clinic_template_id))] } },
        attributes: ['id','clinic_id','purpose'] }),
    ]);
    for (const version of sourceVersions) versions.set(version.id, version);
    for (const template of sourceTemplates) templates.set(template.id, template);
  }
  const decisions = [];
  const phonesByPatient = new Map(patients.map(row => [listKey(row.delivery_clinic, row.id_paciente), mobile(row.telefono_movil)]));
  const channelDecisions = new Map();
  for (const doc of docs) {
    const answers = verifiedSignedChoices(doc, { now, sourceVersion: versions.get(doc.clinic_template_version_id),
      sourceTemplate: templates.get(doc.clinic_template_id) });
    if (!answers) continue;
    const signedPhone = mobile(json(doc.snapshot_json).context?.paciente?.telefono);
    const key = listKey(doc.clinica_id, signedPhone);
    if (signedPhone && answers.sms_whatsapp) {
      const prior = channelDecisions.get(key);
      if (!prior || dateValue(doc.signed_at) > dateValue(prior.date) || dateValue(doc.signed_at) === dateValue(prior.date) && doc.id > prior.id) {
        channelDecisions.set(key, { answer: answers.sms_whatsapp, date: doc.signed_at, id: doc.id });
      }
    }
    const answer = answers.commercial === 'no' || answers.commercial_whatsapp === 'no' ? 'no'
      : answers.commercial === 'yes' && answers.commercial_whatsapp === 'yes' ? 'yes' : null;
    // Affirmative evidence must identify the current endpoint. A signed refusal still applies to the patient.
    const currentPhone = phonesByPatient.get(listKey(doc.clinica_id, doc.paciente_id));
    decisions.push({ id: doc.id, clinica_id: doc.clinica_id, paciente_id: doc.paciente_id, date: doc.signed_at, legacyYes: answers.commercial === 'yes' && !answers.commercial_whatsapp,
      answer: answer === 'yes' && (!signedPhone || signedPhone !== currentPhone) ? null : answer });
  }
  const latestIncidents = new Map();
  for (const row of events.filter(event => event.event_type === INCIDENT)) {
    if (!latestIncidents.has(row.patient_id)) latestIncidents.set(row.patient_id, json(row.metadata).active === true);
  }
  const restrictions = optOuts.map(row => ({ ...row, imported: row.scope === 'marketing' && row.source === IMPORT_SOURCE
    && !row.inbound_message_id && !row.trigger_message_id }));
  const evidence = { owners, history: groupBy(history.map(row => ({ ...row, flag: json(row.value).publicidad })), row => listKey(row.clinica_id, row.paciente_id)),
    documents: groupBy(decisions, row => listKey(row.clinica_id, row.paciente_id)),
    attestations: groupBy(events.filter(row => row.event_type === ATTESTATION), row => Number(row.patient_id)),
    incidents: new Set([...latestIncidents].filter(([, active]) => active).map(([id]) => Number(id))),
    rejected: new Set(rejects.map(row => Number(row.paciente_id))),
    manual: manualPreferences.latest(manual),
    channelRefusals: new Set([...channelDecisions].filter(([, decision]) => decision.answer === 'no').map(([key]) => key)),
    optOutByPhone: groupBy(restrictions.filter(row => row.phone_digits), row => listKey(row.clinica_id, mobile(row.phone_digits))),
    optOutByPatient: groupBy(restrictions.filter(row => row.paciente_id), row => listKey(row.clinica_id, row.paciente_id)),
  };
  return { ...evaluate(rows, evidence, { clinicId, externalConsent, now, inFlightId }), evidence };
}

module.exports = { assess, evaluate, patientDecision, mobile, labels, alreadyProcessed };

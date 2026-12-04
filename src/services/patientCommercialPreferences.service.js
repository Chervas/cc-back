'use strict';

const { createHash } = require('node:crypto');
const preferences = require('../lib/patient-commercial-preference');
const privacy = require('./patientPrivacyProfile.service');
const { normalizePhoneDigits } = require('../lib/phone');

const fail = (code, message, statusCode = 409) => Object.assign(Error(message), { code, statusCode, retryable: false });
const iso = value => value && Number.isFinite(+new Date(value)) ? new Date(value).toISOString() : null;
const allowedKeys = ['clinic_id', 'clinica_id', 'commercial'];

async function view({ db, patientId, clinicId, transaction }) {
  const patient = await db.Paciente.findByPk(patientId, { attributes: ['id_paciente', 'telefono_movil', 'email'], raw: true, transaction });
  if (!patient) throw fail('patient_not_found', 'No se encuentra el paciente.', 404);
  const phone = normalizePhoneDigits(patient.telefono_movil);
  const { Op } = db.Sequelize;
  const [recorded, original, whatsappRows, clinic] = await Promise.all([
    preferences.events({ db, clinicIds: [clinicId], patientIds: [patientId], transaction }),
    privacy.view({ db, patientId, clinicId, transaction }),
    db.MarketingContactOptOut.findAll({
      where: { clinica_id: clinicId, scope: 'marketing', channel: 'whatsapp',
        [Op.or]: [{ paciente_id: patientId }, ...(phone ? [{ phone_digits: phone }] : [])] },
      attributes: ['id', 'status', 'source', 'opted_out_at'], order: [['opted_out_at', 'DESC'], ['id', 'DESC']], raw: true, transaction,
    }),
    db.Clinica.findByPk(clinicId, { attributes: ['grupoClinicaId'], raw: true, transaction }),
  ]);
  const choices = original.choice_answers || {};
  const documentDate = iso(original.commercial_evidence?.recorded_at || original.document?.signed_at);
  const documentSource = original.commercial_evidence?.kind || 'signed_privacy_document';
  const email = preferences.contact(patient, 'email');
  const emailRestriction = email && db.EmailSuppression ? await require('./emailDelivery.service').findActiveSuppression({
    emailHash: require('./emailDelivery.service').hashEmail(email), stream: 'marketing', clinicaId: clinicId, groupId: clinic?.grupoClinicaId,
  }, { transaction }) : null;
  const activeWhatsapp = whatsappRows.find(row => row.status === 'active');
  const latest = preferences.latest(recorded);
  const channels = Object.fromEntries(preferences.CHANNELS.map(channel => {
    const manual = latest.get(preferences.key(clinicId, patientId, channel));
    const hasContact = !!preferences.contact(patient, channel);
    const choice = choices[`commercial_${channel}`];
    const refusedInDocument = choices.commercial === 'no' || choice === 'no';
    const external = channel === 'whatsapp' ? activeWhatsapp : channel === 'email' ? emailRestriction : null;
    const effective = preferences.effective(manual, patient, channel);
    const state = external || refusedInDocument || effective === 'refused' ? 'refused'
      : effective === 'allowed' || (choice === 'yes' && choices.commercial === 'yes') ? 'allowed' : 'not_recorded';
    const source = external ? (channel === 'email' ? 'email_suppression' : 'whatsapp_opt_out')
      : refusedInDocument ? documentSource : effective ? preferences.SOURCE
        : state === 'allowed' ? documentSource : null;
    return [channel, {
      state, source, has_contact: hasContact, can_authorize: hasContact && !external && !refusedInDocument,
      changed_at: iso(external?.opted_out_at || external?.suppressed_at || (effective ? manual.occurred_at : documentDate)),
    }];
  }));
  const history = [
    ...recorded.filter(event => typeof event.metadata?.allowed === 'boolean').map(event => ({
      id: `manual:${event.id}`, channel: event.channel, allowed: event.metadata.allowed, source: preferences.SOURCE,
      actorId: Number(event.actor_user_id) || null, at: iso(event.occurred_at), reference: event.metadata.reference || null,
    })),
    ...whatsappRows.map(row => ({ id: `whatsapp:${row.id}`, channel: 'whatsapp', allowed: false,
      source: 'whatsapp_opt_out', actorId: null, at: iso(row.opted_out_at), reference: null })),
    ...(emailRestriction ? [{ id: `email:${emailRestriction.id}`, channel: 'email', allowed: false,
      source: 'email_suppression', actorId: null, at: iso(emailRestriction.suppressed_at), reference: null }] : []),
    ...(documentDate && ['yes', 'no'].includes(choices.commercial) ? [{ id: `document:${original.document?.id || documentDate}`,
      channel: 'all', allowed: choices.commercial === 'yes', source: documentSource, actorId: null, at: documentDate, reference: null }] : []),
  ].sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 25);
  const actorIds = [...new Set(history.map(row => row.actorId).filter(Boolean))];
  const actors = actorIds.length ? await db.Usuario.findAll({
    where: { id_usuario: { [Op.in]: actorIds } }, attributes: ['id_usuario', 'nombre', 'apellidos'], raw: true, transaction,
  }) : [];
  const names = new Map(actors.map(row => [Number(row.id_usuario), [row.nombre, row.apellidos].filter(Boolean).join(' ')]));
  const version = createHash('sha256').update(JSON.stringify([patientId, clinicId, channels,
    preferences.contactHash(patient, 'whatsapp'), preferences.contactHash(patient, 'email'),
    [...latest.values()].map(row => String(row.id)), activeWhatsapp?.id, emailRestriction?.id, documentDate])).digest('hex');
  return { version, channels, history: history.map(({ actorId, ...entry }) => ({
    ...entry, actor: actorId ? { id: actorId, name: names.get(actorId) || null } : null,
  })) };
}

async function apply({ db, patientId, clinicId, actorId, payload, transaction, authorizeCurrent }) {
  const values = payload?.commercial;
  const reference = typeof values?.reference === 'string' ? values.reference.trim() : '';
  if (!values || Array.isArray(values) || Object.keys(payload).some(key => !allowedKeys.includes(key))
    || Object.keys(values).some(key => !['channel', 'allowed', 'reference', 'version'].includes(key))
    || !preferences.CHANNELS.includes(values.channel) || typeof values.allowed !== 'boolean'
    || typeof values.version !== 'string' || (values.reference != null && typeof values.reference !== 'string')
    || reference.length > 300 || (values.allowed && !reference)) {
    throw fail('patient_commercial_preference_invalid', 'Revisa el canal y registra cómo dio el paciente su autorización.', 400);
  }
  await db.Clinica.findByPk(clinicId, { attributes: ['id_clinica'], transaction, lock: transaction.LOCK.UPDATE });
  const patient = await db.Paciente.findByPk(patientId, { attributes: ['id_paciente', 'telefono_movil', 'email'],
    raw: true, transaction, lock: transaction.LOCK.UPDATE });
  if (!patient) throw fail('patient_not_found', 'No se encuentra el paciente.', 404);
  if (authorizeCurrent) await authorizeCurrent();
  const current = await view({ db, patientId, clinicId, transaction });
  if (current.version !== values.version) throw fail('patient_commercial_preference_changed', 'Las preferencias han cambiado. Vuelve a abrir la ficha.');
  const channel = current.channels[values.channel];
  if (values.allowed && !channel.can_authorize) throw fail('patient_commercial_restriction_preserved',
    channel.has_contact ? 'Este canal tiene un rechazo documentado o una baja activa. Revisa su origen en el historial.'
      : 'Añade un dato de contacto válido para este canal.');
  const changed = channel.source !== preferences.SOURCE || channel.state !== (values.allowed ? 'allowed' : 'refused');
  if (!changed) return { changed, patient_id: patientId, commercial: current };
  await db.PatientOperationalEvent.create({
    clinic_id: clinicId, patient_id: patientId, actor_user_id: actorId, event_type: preferences.EVENT,
    source: preferences.SOURCE, channel: values.channel,
    metadata: { version: 1, allowed: values.allowed, reference: reference || null, previous_state: channel.state,
      contact_hash: preferences.contactHash(patient, values.channel) },
  }, { transaction });
  return { changed, patient_id: patientId, commercial: await view({ db, patientId, clinicId, transaction }) };
}

module.exports = { view, apply };

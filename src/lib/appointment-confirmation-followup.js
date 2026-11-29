'use strict';

const calendar = require('./availability-calendar');
const daily = require('./appointment-reminder-sequence');
const { templateFamilyKey, APPOINTMENT_CONFIRMATION_FOLLOWUP_FAMILY: FAMILY } = require('./appointment-template-scope');
const { normalizePhoneDigits } = require('./phone');

const TRIGGER = 'appointment_reminder_window';
const SEND_TIME = '18:00';
const SEND_WINDOW_MS = 5 * 60_000;
const MIN_SILENCE_MS = 5 * 3_600_000;
const TEMPLATE = 'clinicaclick_segunda_confirmacion_cita';
const USAGE = 'cita_segunda_confirmacion';
const NAME = 'Volver a pedir confirmación de cita';
const BODY = [
  'Hola, {{1}}. ¿Nos confirmas si podrás asistir a tu cita de mañana a las {{2}} en {{3}}?',
  '',
  'Si necesitas cambiar la cita, escríbenos por aquí y te ayudamos. ¡Gracias!',
].join('\n');
const variables = [
  { position: 1, name: 'nombre_paciente', example: 'María' },
  { position: 2, name: 'hora_cita', example: '10:30' },
  { position: 3, name: 'nombre_clinica', example: 'Clínica de pruebas' },
];

function catalogDraft() {
  return {
    name: TEMPLATE, family_key: TEMPLATE, locale: 'es', display_name: NAME,
    category: 'UTILITY', body_text: BODY, variables,
    components: [{ type: 'BODY', text: BODY, example: { body_text: [variables.map(item => item.example)] } }],
    is_generic: false, is_active: false,
  };
}

const isFamily = template => templateFamilyKey(template) === FAMILY;
const time = value => new Date(value || 'invalid').getTime();
const number = daily.id;
const phone = value => String(value || '').replace(/^\+/, '');
const no = reason => ({ allowed: false, reason });

function configMatches(config) {
  return config?.schedule_moment === 'day_before' && config?.schedule_time_mode === 'custom'
    && config?.custom_time === SEND_TIME && config?.only_if_not_confirmed === true;
}

function canSchedule(template, clinicId) {
  return isFamily(template) && template.trigger_type === TRIGGER && configMatches(template.trigger_config)
    && number(template.clinic_id) != null && number(template.clinic_id) === number(clinicId)
    && !template.is_system;
}

function templateDraft(catalogId) {
  const config = { schedule_moment: 'day_before', schedule_time_mode: 'custom',
    custom_time: SEND_TIME, only_if_not_confirmed: true };
  return {
    public_id: 'flw_appointment_confirmation_followup',
    template_key: FAMILY,
    version: 1,
    engine_version: 'v2',
    name: NAME,
    description: 'A las 18:00 del día anterior, comprueba que el recordatorio se envió hace al menos cinco horas, consta entregado y la conversación sigue sin actividad. Pide confirmación una sola vez. La respuesta continúa en el recordatorio original.',
    trigger_type: TRIGGER,
    trigger_config: config,
    is_system: true,
    is_active: false,
    entry_node_id: 'N1',
    nodes: [
      { id: 'N1', type: 'trigger/appointment_reminder_window', config,
        outputs: { on_success: 'N2' }, position: { x: 120, y: 120 } },
      { id: 'N2', type: 'condition/field_check', config: {
        display_label: '¿Sigue sin respuesta después de cinco horas?',
        mode: 'simple', operator: 'equals', right_value: true,
        left_ref: { source: 'node_output', node_id: 'N1', path: 'followup_allowed',
          value_type: 'boolean', label: 'Recordatorio entregado y conversación sin actividad' },
        true_label: 'Sí, pedir confirmación', false_label: 'Omitir el aviso',
      }, outputs: { on_true: 'N3', on_false: 'N4' }, position: { x: 120, y: 290 } },
      { id: 'N3', type: 'action/send_whatsapp', config: {
        display_label: 'Pedir confirmación por WhatsApp',
        message_mode: 'template', catalog_template_id: catalogId, template_name: TEMPLATE, catalog_family_key: TEMPLATE,
        require_current_catalog_body: true, language_code: 'es_ES', recipient_mode: 'context_patient',
        sender_mode: 'clinic_default', communication_scope: 'care', quiet_hours_enabled: true,
        outside_send_window_policy: 'discard', suppress_flow_event: true,
        template_usage: USAGE,
        variables_named: { nombre_paciente: '{{paciente.nombre}}', hora_cita: '{{cita.hora}}',
          nombre_clinica: '{{clinica.nombre}}' },
      }, outputs: { on_success: 'N4', on_fail: 'N4' }, position: { x: 120, y: 460 } },
      { id: 'N4', type: 'control/end', config: {}, outputs: {}, position: { x: 460, y: 460 } },
    ],
  };
}

function sendScope(message) {
  const meta = daily.object(message?.metadata);
  return { phoneId: String(meta.phoneNumberId || meta.phoneId || meta.phone_number_id || ''),
    wabaId: String(meta.wabaId || meta.waba_id || '') };
}

function matchesRoute(eligibility, conversationId, recipient, sender) {
  return number(conversationId) === number(eligibility.conversation.id)
    && phone(recipient) === phone(eligibility.conversation.contact_id)
    && String(sender?.phoneNumberId || '') === eligibility.phoneId
    && String(sender?.wabaId || '') === eligibility.wabaId;
}

async function receptionReady(db, conversation, scope, transaction, now) {
  const health = require('./whatsappInboxHealth');
  const bindings = require('./whatsappAuthorizedBrokerClient').bindingsForClinic(Number(conversation.clinic_id))
    .filter(b => b.sendEnabled && b.phoneId === scope.phoneId && b.wabaId === scope.wabaId);
  if (!bindings.length) return false;
  const reception = await health.forConversation(health.read(), conversation, bindings,
    (...args) => db.sequelize.query(...args), { transaction, now });
  return reception.readyForTimeout === true;
}

function plannedSlot(appointment, zone) {
  const day = calendar.formatDateLocal(new Date(appointment.inicio), zone);
  const prior = new Date(day + 'T12:00:00Z');
  prior.setUTCDate(prior.getUTCDate() - 1);
  const reminderDay = prior.toISOString().slice(0, 10);
  return { day, slot: +calendar.localDateTimeToUtc(reminderDay, SEND_TIME, zone),
    opens: +calendar.localDateTimeToUtc(reminderDay, '00:00', zone) };
}

async function inspect({ db, execution, template, outgoing = null, transaction, now = Date.now(),
  checkReception = receptionReady }) {
  const clinicId = number(execution.clinic_id);
  if (!canSchedule(template, clinicId) || !template.published_at || !template.is_active
    || execution.trigger_type !== TRIGGER || execution.trigger_entity_type !== 'appointment') return no('followup_not_active');
  const appointmentId = number(execution.trigger_entity_id);
  const snapshot = daily.object(execution.context).appointment;
  const appointment = appointmentId && await db.CitaPaciente.findByPk(appointmentId, { raw: true, transaction });
  const patientId = number(appointment?.paciente_id);
  if (!patientId || number(appointment.clinica_id) !== clinicId || number(snapshot?.paciente_id) !== patientId
    || !Number.isFinite(time(appointment.inicio)) || time(appointment.inicio) !== time(snapshot.inicio)
    || time(appointment.inicio) <= now || appointment.estado !== 'recordatorio_enviado'
    || appointment.arrived_at || appointment.care_started_at || appointment.care_completed_at
    || daily.placeholder(appointment) || appointment.source_system || appointment.source_reference
    || require('./whatsappAppointmentEligibility').importHeld(appointment.import_metadata)) return no('followup_appointment_ineligible');
  const suppression = daily.object(daily.object(appointment.import_metadata).notification_suppression
    || daily.object(appointment.import_metadata).notificationSuppression);
  if (suppression.day_before || suppression.dayBefore
    || await require('./whatsappAppointmentEligibility').patientImportHeld(patientId, db)) return no('followup_communication_held');

  const clinic = await db.Clinica.findByPk(clinicId, { attributes: ['id_clinica', 'configuracion'], raw: true, transaction });
  if (!clinic) return no('followup_clinic_missing');
  const { day, slot, opens } = plannedSlot(appointment, calendar.resolveClinicTimezone(clinic));
  if (now < slot || now >= slot + SEND_WINDOW_MS) return no('followup_outside_18h_window');

  const sequence = await db.AppointmentReminderSequence.findOne({ where: {
    clinic_id: clinicId, patient_id: patientId, local_date: day,
  }, raw: true, transaction });
  if (!sequence || number(sequence.anchor_appointment_id) !== appointmentId
    || time(sequence.arrival_at) !== time(appointment.inicio)) return no('followup_first_reminder_unverified');
  if (sequence.response_message_id || sequence.attendance_confirmed_at) return no('followup_response_already_recorded');
  const { day_before: first, no_response: second } = daily.claims(sequence.claims);
  if (second && (number(second.execution_id) !== number(execution.id)
    || (second.message_id && number(second.message_id) !== number(outgoing?.id)))) return no('followup_already_claimed');
  if (!first || number(first.appointment_id) !== appointmentId) return no('followup_first_reminder_unverified');

  const original = await db.FlowExecutionV2.findByPk(first.execution_id, { raw: true, transaction });
  const originalContext = daily.object(original?.context);
  if (originalContext.appointment_visit?.visit_id) return no('followup_visit_requires_own_circuit');
  const waiting = daily.object(original?.waiting_meta);
  if (number(original?.clinic_id) !== clinicId || number(original.trigger_entity_id) !== appointmentId
    || original.trigger_entity_type !== 'appointment' || daily.executionStage(original) !== 'day_before'
    || time(originalContext.appointment?.inicio) !== time(appointment.inicio)
    || original.status !== 'waiting' || waiting.type !== 'delay/wait_response'
    || !(time(original.wait_until) > now) || waiting.last_inbound_message_id
    || originalContext.last_response_context?.response_message_id) return no('followup_first_wait_not_current');
  const originalTemplate = await db.AutomationFlowTemplateV2.findByPk(original.template_version_id, { raw: true, transaction });
  const originalWaitNode = originalTemplate?.nodes?.find(node => node.id === original.current_node_id);
  if (originalWaitNode?.type !== 'delay/wait_response') return no('followup_first_wait_not_current');
  const listened = waiting.listens_to_node_id || originalWaitNode.config?.listens_to_node_id;
  const receipt = originalContext.outputs?.[listened];
  if (!number(receipt?.message_id) || (first.message_id != null && number(first.message_id) !== number(receipt.message_id))) {
    return no('followup_first_reminder_unverified');
  }
  const previous = await db.Message.findByPk(receipt.message_id, { raw: true, transaction });
  const meta = daily.object(previous?.metadata);
  const scope = sendScope(previous);
  if (previous?.direction !== 'outbound' || !['template', 'text'].includes(previous.message_type)
    || !['delivered', 'read'].includes(previous.status) || !/^wamid\./.test(meta.wamid || '')
    || meta.appointment_timeout === true || number(meta.execution_id) !== number(original.id)
    || meta.node_id !== listened || number(previous.conversation_id) !== number(receipt.conversation_id)
    || meta.delivery_unknown || meta.outcome_unknown || !scope.phoneId || !scope.wabaId) return no('followup_first_delivery_unverified');
  const enabledAt = Math.max(time(template.published_at), time(template.updated_at || template.published_at));
  const sentAt = Math.max(time(previous.sent_at), time(meta.provider_acceptance_at || previous.sent_at));
  if (!Number.isFinite(sentAt)) return no('followup_first_delivery_unverified');
  if (!(sentAt >= opens && sentAt >= enabledAt)) return no('followup_before_activation');
  if (sentAt + MIN_SILENCE_MS > slot) return no('followup_five_hours_not_elapsed');

  const conversation = await db.Conversation.findByPk(previous.conversation_id, { raw: true, transaction });
  if (conversation?.channel !== 'whatsapp' || number(conversation.clinic_id) !== clinicId
    || number(conversation.patient_id) !== patientId || !/^[1-9][0-9]{6,14}$/.test(phone(conversation.contact_id))) {
    return no('followup_conversation_changed');
  }
  const patient = await db.Paciente.findByPk(patientId, { attributes: ['telefono_movil'], raw: true, transaction });
  if (normalizePhoneDigits(patient?.telefono_movil) !== phone(conversation.contact_id)) return no('followup_conversation_changed');
  const outgoingMeta = daily.object(outgoing?.metadata);
  if (outgoing && (!matchesRoute({ conversation, ...scope }, outgoing.conversation_id, outgoingMeta.recipient,
    { phoneNumberId: sendScope(outgoing).phoneId, wabaId: sendScope(outgoing).wabaId })
    || outgoingMeta.template_usage !== USAGE || outgoingMeta.template_family_key !== TEMPLATE
    || outgoingMeta.appointment_timeout !== true)) {
    return no('followup_conversation_changed');
  }

  const [activity] = await db.sequelize.query(`SELECT /*+ MAX_EXECUTION_TIME(3000) */ m.id
    FROM Conversations c JOIN Messages m ON m.conversation_id=c.id
    WHERE c.clinic_id=:clinicId AND c.patient_id=:patientId
      AND m.id>:originalId AND m.id<>:outgoingId AND m.createdAt>=:sent
      AND m.message_type<>'event'
      AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(m.metadata,'$.historical')),'false') NOT IN ('true','1')
      AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(m.metadata,'$.source')),'')<>'history'
    LIMIT 1`, { transaction, replacements: { clinicId, patientId, originalId: previous.id,
    outgoingId: number(outgoing?.id) || 0, sent: new Date(sentAt) } });
  if (activity.length) return no('followup_conversation_has_activity');
  if (!await checkReception(db, conversation, scope, transaction, now)) return no('followup_reception_not_ready');
  return { allowed: true, conversation, ...scope, source_message_id: previous.id };
}

module.exports = { FAMILY, TRIGGER, SEND_TIME, TEMPLATE, USAGE, BODY, isFamily, canSchedule,
  plannedSlot, catalogDraft, templateDraft, inspect, matchesRoute };

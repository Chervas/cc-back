'use strict';

const { FORM_CHOICES, formTemplateOptions, optionPayload } = require('../lib/lead-form-whatsapp-templates');
const { extractWhatsappPhoneNumberId } = require('./whatsappServiceWindow.service');
const { recipients, refreshAfterCommit } = require('./leadAssistantHandoff.service');

const TERMINAL_STATES = new Set(['citado', 'acudio_cita', 'convertido', 'descartado']);
const sameAccount = (first, second) => !!first && !!second && String(first) === String(second);
const normalize = text => String(text || '').trim().normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

async function resolve(db, conversation, entry, transaction) {
  const choice = Object.keys(FORM_CHOICES).find(key => optionPayload(key) === entry.buttonPayload);
  if (!choice || !entry.replyTo || normalize(entry.text) !== normalize(FORM_CHOICES[choice])) return null;
  const message = await db.Message.findOne({ where: {
    conversation_id: conversation.id, direction: 'outbound', message_type: 'template', 'metadata.wamid': entry.replyTo,
    id: { [db.Sequelize.Op.lt]: entry.messageId },
  }, attributes: ['id', 'metadata'], raw: true, transaction });
  const meta = message?.metadata;
  if (meta?.source !== 'automations_v2' || meta.template_usage !== 'lead_auto_reply' ||
    !sameAccount(meta.wabaId, entry.wabaId) || !sameAccount(extractWhatsappPhoneNumberId(meta), entry.accountId) ||
    !formTemplateOptions(meta.template_name)?.includes(choice) ||
    !meta.template_components?.some(component => component.type === 'button' &&
      component.parameters?.some(parameter => parameter.type === 'payload' && parameter.payload === entry.buttonPayload))) return null;
  const leadId = Number(meta.lead_intake_id);
  return Number.isSafeInteger(leadId) && leadId > 0 ? { choice, quotedId: message.id, leadId } : null;
}

async function requestCallback(db, thread, leadId, messageId, quotedId, transaction) {
  const featureKey = thread.patient_id ? 'quickchat.read_patients' : 'quickchat.read_leads';
  const route = await recipients(db, thread.clinic_id, transaction, { featureKey });
  for (const userId of route.ids) {
    const dedupeKey = 'lead-form-callback:' + [thread.clinic_id, quotedId, userId].join(':');
    const [notification, created] = await db.Notification.findOrCreate({ where: { dedupeKey }, transaction, defaults: {
      dedupeKey, userId, clinicaId: thread.clinic_id, category: 'general', event: 'automation.system_notification',
      title: 'Llamada solicitada', message: 'El contacto ha pedido que le llaméis cuando podáis.',
      icon: 'heroicons_outline:phone', level: 'warning',
      data: { source: 'lead_form', clinicId: thread.clinic_id, leadId, quickChatConversationId: thread.id,
        quickChatResponseMessageId: messageId },
    } });
    if (created) transaction.afterCommit(() => require('./notificationsRealtime.service').emitNotificationCreated(notification));
  }
  return route.destination;
}

async function apply(db, conversation, entry) {
  const result = await resolve(db, conversation, entry);
  if (!result || !['callback', 'decline'].includes(result.choice)) return null;
  const { choice, leadId, quotedId } = result;
  return db.sequelize.transaction(async transaction => {
    const locked = { transaction, lock: transaction.LOCK.UPDATE };
    const thread = await db.Conversation.findOne({ where: {
      id: conversation.id, clinic_id: conversation.clinic_id, channel: 'whatsapp',
    }, ...locked });
    const inbound = thread && await db.Message.findOne({ where: {
      id: entry.messageId, conversation_id: thread.id, direction: 'inbound',
    }, ...locked });
    if (!inbound) return null;
    const prior = inbound.metadata?.leadFormResponse;
    if (prior) return prior;
    const lead = await db.LeadIntake.findOne({ where: { id: leadId, clinica_id: thread.clinic_id, archived_at: null }, ...locked });
    const applicable = lead && (!thread.lead_id || Number(thread.lead_id) === leadId) && lead.status_lead !== 'descartado';
    const response = { choice, leadId, applied: false };

    if (applicable && choice === 'callback') {
      response.destination = await requestCallback(db, thread, leadId, inbound.id, quotedId, transaction);
      response.applied = true;
    }
    if (applicable && choice === 'decline' && !TERMINAL_STATES.has(lead.status_lead) && !lead.call_outcome_appointment_id) {
      const previousStatus = lead.status_lead;
      await lead.update({ status_lead: 'descartado', motivo_descarte: FORM_CHOICES.decline }, { transaction });
      await db.LeadAttributionAudit.create({ lead_intake_id: leadId,
        raw_payload: { message_id: inbound.id, quoted_message_id: quotedId },
        attribution_steps: { action: 'whatsapp_form_decline', previous_status: previousStatus },
      }, { transaction });
      transaction.afterCommit(async () => {
        require('./socket.service').getIO()?.to('clinic:' + thread.clinic_id).emit('lead:updated',
          { id: leadId, clinic_id: thread.clinic_id });
        await require('./patientDirection.service').handleLeadDiscarded({ lead }).catch(error =>
          console.warn('[lead-form] No se pudo cerrar la asignación:', error.message));
      });
      response.applied = true;
    }
    if (response.applied) {
      await db.LeadAssistantSession.update({ state: 'human', updated_at: new Date() }, { where: {
        conversation_id: thread.id, clinic_id: thread.clinic_id, state: 'active',
        origin_message_id: { [db.Sequelize.Op.lte]: inbound.id },
      }, transaction });
    }
    await inbound.update({ metadata: { ...inbound.metadata, leadFormResponse: response } }, { transaction });
    refreshAfterCommit(transaction, thread.clinic_id, thread.id, inbound.id);
    return response;
  });
}

module.exports = { resolve, apply };

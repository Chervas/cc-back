'use strict';

const { FORM_CHOICES, FORM_AD_MEDIA_PURPOSE, formTemplateOptions, optionPayload } = require('../lib/lead-form-whatsapp-templates');
const { extractWhatsappPhoneNumberId, DEFAULT_WINDOW_MS } = require('./whatsappServiceWindow.service');
const { normalizePhoneE164 } = require('../lib/phone');
const { recipients, refreshAfterCommit } = require('./leadAssistantHandoff.service');

const TERMINAL_STATES = new Set(['citado', 'acudio_cita', 'convertido', 'descartado']);
const sameAccount = (first, second) => !!first && !!second && String(first) === String(second);
const normalize = text => String(text || '').trim().normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

async function resolve(db, conversation, entry, transaction) {
  const choice = Object.keys(FORM_CHOICES).find(key => optionPayload(key) === entry.buttonPayload);
  if (!choice || !entry.replyTo || normalize(entry.text) !== normalize(FORM_CHOICES[choice])) return null;
  const message = await db.Message.findOne({ where: {
    conversation_id: conversation.id, direction: 'outbound', message_type: 'template', 'metadata.wamid': entry.replyTo,
    status: { [db.Sequelize.Op.in]: ['sent', 'delivered', 'read'] },
    id: { [db.Sequelize.Op.lt]: entry.messageId },
  }, attributes: ['id', 'metadata'], raw: true, transaction });
  const meta = message?.metadata;
  if (meta?.source !== 'automations_v2' || meta.template_usage !== 'lead_auto_reply' ||
    !sameAccount(meta.wabaId, entry.wabaId) || !sameAccount(extractWhatsappPhoneNumberId(meta), entry.accountId) ||
    !formTemplateOptions(meta.template_name)?.includes(choice) ||
    !meta.template_components?.some(component => component.type === 'button' &&
      component.parameters?.some(parameter => parameter.type === 'payload' && parameter.payload === entry.buttonPayload))) return null;
  const leadId = Number(meta.lead_intake_id);
  if (!Number.isSafeInteger(leadId) || leadId <= 0) return null;
  const ad = meta.ad_sharing;
  return { choice, quotedId: message.id, leadId,
    ...(ad?.purpose === FORM_AD_MEDIA_PURPOSE && /^\d{6,25}$/.test(ad.ad_id) && { adId: ad.ad_id }) };
}

async function recent(db, thread, entry, transaction) {
  if (!thread.lead_id || !entry.wabaId || !Number.isFinite(entry.at)) return null;
  const { Op } = db.Sequelize;
  const message = await db.Message.findOne({ where: {
    conversation_id: thread.id, direction: 'inbound', id: { [Op.lt]: entry.messageId },
    sent_at: { [Op.between]: [new Date(entry.at - DEFAULT_WINDOW_MS), new Date(entry.at)] },
    [Op.or]: [
      { 'metadata.leadFormResponse.leadId':{[Op.ne]:null} },
      { 'metadata.provider_type':'button','metadata.button.payload':{[Op.in]:Object.keys(FORM_CHOICES).map(optionPayload)} },
    ],
  }, attributes: ['id','content','sent_at', 'metadata'], order: [['id', 'DESC']], raw: true, transaction });
  const meta = message?.metadata;
  if (!sameAccount(meta?.waba_id || meta?.wabaId, entry.wabaId) ||
      !sameAccount(extractWhatsappPhoneNumberId(meta), entry.accountId)) return null;
  // Buttons received before form attribution was stored still quote the exact
  // delivered template. A subsequent refusal or a different form supersedes it.
  if (meta.historical || meta.recovery_without_automation || meta.automatic_actions_allowed === false ||
      (meta.passive_recovery && !meta.fresh_inbound_authorization_id)) return null;
  const response = meta.leadFormResponse || await resolve(db, thread, {
    messageId:message.id, text:message.content, buttonPayload:meta.button?.payload, replyTo:meta.context?.id,
    wabaId:entry.wabaId,accountId:entry.accountId,
  }, transaction);
  return response?.applied !== false && response?.leadId === Number(thread.lead_id) && ['accept', 'later'].includes(response.choice)
    ? { ...response, at: +new Date(message.sent_at) } : null;
}

function asksAboutFormTreatment(text) {
  return /\b(?:vial(?:es)?|ampollas?|mililitros?|ml|sesiones?|tecnica|producto|incluye|consiste|duracion)\b/.test(normalize(text)) && /[?¿]/.test(text);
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
  if (!result) return null;
  const { choice, leadId, quotedId } = result;
  const continues = ['accept', 'later'].includes(choice);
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
    const response = { ...result, applied: false };

    if (applicable && continues && !TERMINAL_STATES.has(lead.status_lead) &&
        normalizePhoneE164(lead.telefono) && normalizePhoneE164(lead.telefono) === normalizePhoneE164(thread.contact_id)) {
      if (!thread.lead_id) await thread.update({ lead_id: leadId }, { transaction });
      response.applied = true;
    }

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
    if (response.applied && !continues) {
      const where = { conversation_id:thread.id, clinic_id:thread.clinic_id };
      const session = await db.LeadAssistantSession.findOne({ where, ...locked });
      if (choice === 'callback') {
        const state = response.destination === 'unassigned' ? 'unassigned' : 'human';
        if (session && session.origin_message_id <= inbound.id && session.state !== 'operator') {
          await session.update({ state, updated_at:new Date() }, { transaction });
        } else if (!session) {
          // A caller can request a person on the very first button, even
          // before a model is assigned. This session only records human ownership.
          const flow = await db.AutomationFlowTemplateV2.findOne({ where:{ clinic_id:thread.clinic_id,
            template_key:'lead_auto_reply_system__clinic_'+thread.clinic_id, published_at:{[db.Sequelize.Op.ne]:null} },
            order:[['version','DESC']], attributes:['id','trigger_config'], raw:true,transaction });
          if (flow) await db.LeadAssistantSession.create({ ...where, template_id:flow.id,
            publication_version:flow.trigger_config?.social_entries?.whatsapp_dm?.version || 0,
            origin_message_id:inbound.id, origin_input:'whatsapp_form_callback', state, updated_at:new Date() }, {transaction});
        }
      } else if (session && session.origin_message_id <= inbound.id && session.state !== 'operator') {
        await session.update({ state:'closed', updated_at:new Date() }, { transaction });
      }
    }
    await inbound.update({ metadata: { ...inbound.metadata, leadFormResponse: response } }, { transaction });
    refreshAfterCommit(transaction, thread.clinic_id, thread.id, inbound.id);
    return response;
  });
}

module.exports = { resolve, recent, asksAboutFormTreatment, apply };

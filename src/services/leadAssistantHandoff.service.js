'use strict';

const WHATSAPP_RESUMED_ORIGIN = 'whatsapp_operator_resume';

// PatientDirectionSettings assigns the person to a clinic. Its is_enabled flag
// governs the separate phone workflow; the director can be assigned before that.
async function recipients(db, clinicId, transaction, {
  featureKey = 'quickchat.read_leads',
  destination,
  canAccess = require('../lib/access-policy').canUserAccessFeature,
} = {}) {
  const permitted = actorId => canAccess({ actorId, clinicId, featureKey, transaction });
  const activeAccount = alias => ({
    model: db.Usuario, as: alias, required: true, where: { estado_cuenta: 'activo' }, attributes: [],
  });
  const assignment = await db.PatientDirectionSetting.findOne({
    where: { clinic_id: clinicId }, attributes: ['director_user_id'],
    include: [activeAccount('director')], transaction, raw: true,
  });
  if (assignment && destination !== 'clinic_team') {
    const director = await db.PatientDirectionProfile.findOne({
      where: { user_id: assignment.director_user_id, is_active: true },
      attributes: ['user_id'], transaction, raw: true,
    });
    if (director && await permitted(director.user_id)) return { destination: 'patient_director', ids: [director.user_id] };
  }
  const members = await db.UsuarioClinica.findAll({
    where: { id_clinica: clinicId, rol_clinica: 'personaldeclinica', estado_invitacion: 'aceptada',
      subrol_clinica: 'Recepción / Comercial ventas' },
    attributes: ['id_usuario'], include: [activeAccount('Usuario')], transaction, raw: true,
    order: [['id_usuario', 'ASC']],
  });
  const reception = [];
  for (const member of members) {
    if (destination === 'clinic_team' && member.id_usuario === assignment?.director_user_id) continue;
    if (await permitted(member.id_usuario)) reception.push(member.id_usuario);
  }
  if (destination === 'clinic_team') return { destination, ids: reception };
  if (reception.length) return { destination: 'reception', ids: reception };
  const clinic = await db.Clinica.findByPk(clinicId, { attributes: ['configuracion'], transaction, raw: true });
  const fallbackId = clinic?.configuracion?.leadAssistantHandoffUserId;
  if (Number.isSafeInteger(fallbackId) && fallbackId > 0) {
    const account = await db.Usuario.findOne({
      where: { id_usuario: fallbackId, estado_cuenta: 'activo' }, attributes: ['id_usuario'], transaction, raw: true,
    });
    if (account && await permitted(account.id_usuario)) return { destination: 'designated_staff', ids: [account.id_usuario] };
  }
  return { destination: 'unassigned', ids: [] };
}

async function notify(db, route, { clinicId, conversationId, messageId, emitCreated, transaction }) {
  for (const userId of route.ids) {
    const dedupeKey = 'lead-assistant-handoff:' + [clinicId, conversationId, messageId, userId].join(':');
    const [notification, created] = await db.Notification.findOrCreate({ where: { dedupeKey }, transaction, defaults: {
      dedupeKey, userId, clinicaId: clinicId, category: 'general', event: 'automation.system_notification',
      title: 'Conversación pendiente de atención', message: 'Abre QuickChat para atender esta conversación.',
      icon: 'heroicons_outline:chat-bubble-left-right', level: 'warning',
      data: { source: 'lead_assistant', clinicId, quickChatConversationId: conversationId, quickChatResponseMessageId: messageId },
    } });
    if (created) transaction.afterCommit(() => emitCreated(notification));
  }
}

// Open QuickChat threads reload their authorized state after a committed transition.
function refreshAfterCommit(transaction, clinicId, conversationId, messageId) {
  transaction.afterCommit(() => {
    const clients = require('./socket.service').getIO()?.to('clinic:' + clinicId);
    clients?.emit('message:updated', { id: Number(messageId), conversation_id: Number(conversationId) });
    clients?.emit('conversation:updated', { id: String(conversationId), clinic_id: Number(clinicId), realtime_refresh: true });
  });
}

// Only invoked from the service that holds the assistant's verified turn.
// Keep the owner change, the audit marker and all recipients in one transaction.
async function handoff(db, { clinicId, conversationId, messageId, templateId, version }, {
  prepareReply,
  destination,
  emitCreated = require('./notificationsRealtime.service').emitNotificationCreated,
  canAccess = require('../lib/access-policy').canUserAccessFeature,
} = {}) {
  return db.sequelize.transaction(async transaction => {
    const locked = { transaction, lock: transaction.LOCK.UPDATE };
    const thread = await db.Conversation.findOne({
      where: { id: conversationId, clinic_id: clinicId }, attributes: ['id', 'channel', 'patient_id'], ...locked,
    });
    if (!thread || !['instagram', 'messenger', 'whatsapp'].includes(thread.channel)) throw new Error('assistant_handoff_scope');
    const session = await db.LeadAssistantSession.findOne({ where: {
      conversation_id: conversationId, clinic_id: clinicId, template_id: templateId, publication_version: version,
    }, ...locked });
    const message = await db.Message.findOne({ where: { id: messageId, conversation_id: conversationId, direction: 'inbound' },
      attributes: ['id', 'metadata', 'content'], ...locked });
    if (!session || !message || message.id < session.origin_message_id) throw new Error('assistant_handoff_scope');
    const former = message.metadata?.assistantHandoff;
    if (prepareReply && message.metadata?.assistantHandoffReply?.state === session.state &&
        ['unassigned', 'human'].includes(session.state)) return { ...former, reply: message.metadata.assistantHandoffReply };
    if (session.state === 'human' && former?.recorded) {
      return prepareReply ? { ...former, reply: message.metadata.assistantHandoffReply } : former;
    }
    if (session.state !== 'active' && !(session.state === 'unassigned' && former?.destination === 'unassigned')) {
      return { recorded: false, destination: null };
    }

    const featureKey = thread.patient_id ? 'quickchat.read_patients' : 'quickchat.read_leads';
    const route = await recipients(db, clinicId, transaction, { featureKey, canAccess, destination });
    await notify(db, route, { clinicId, conversationId, messageId, emitCreated, transaction });
    const result = { recorded: route.destination !== 'unassigned', destination: route.destination };
    const state = result.recorded ? 'human' : 'unassigned';
    const prepared = prepareReply?.(result);
    const reply = prepared && { ...prepared, state };
    await message.update({ metadata: {
      ...message.metadata, assistantHandoff: result, ...(reply && { assistantHandoffReply: reply }),
    } }, { transaction });
    const origin = session.origin_message_id === messageId ? message : await db.Message.findOne({
      where:{id:session.origin_message_id,conversation_id:conversationId}, ...locked,
    });
    if (!origin) throw new Error('assistant_handoff_scope');
    await origin.update({metadata:{...origin.metadata, conversationAttention:{
      revision:(origin.metadata?.conversationAttention?.revision || 0)+1, destination:route.destination, recipientIds:route.ids,
      reason: typeof message.content === 'string' && message.content.trim() && message.content.length <= 1000 &&
        require('./leadAssistantDialogue.service').requestedHumanHandoff(message.content, null) ? 'patient' : 'help',
    }}},{transaction});
    await session.update({ state, updated_at: new Date() }, { transaction });
    refreshAfterCommit(transaction, clinicId, conversationId, messageId);
    return reply ? { ...result, reply } : result;
  });
}

async function pause(db, templateIds, clinicId, transaction, {
  emitCreated = require('./notificationsRealtime.service').emitNotificationCreated,
  canAccess,
} = {}) {
  const { Op } = db.Sequelize;
  const { clinicalManagement } = require('./leadAssistantRequest.service');
  const { explicitOptOut } = require('./socialLeadInterestClassification.service');
  const sessions = await db.LeadAssistantSession.findAll({
    where: { template_id: { [Op.in]: templateIds }, state: 'active', ...(clinicId && { clinic_id: clinicId }) },
    attributes: ['conversation_id', 'clinic_id'],
    order: [['conversation_id','ASC']],
    raw: true,
    transaction,
  });
  const locked = { transaction, lock: transaction.LOCK.UPDATE };
  let transferred = 0;
  for (const candidate of sessions) {
    const thread = await db.Conversation.findOne({
      where: {id:candidate.conversation_id, clinic_id:candidate.clinic_id}, attributes:['id','clinic_id','patient_id'], ...locked,
    });
    const session = thread && await db.LeadAssistantSession.findOne({
      where: { conversation_id:thread.id, clinic_id:thread.clinic_id, template_id:{[Op.in]:templateIds}, state:'active' }, ...locked,
    });
    if (!session) continue;
    const origin = await db.Message.findOne({where:{id:session.origin_message_id, conversation_id:thread.id, direction:'inbound'},...locked});
    if (!origin) continue;
    const latest = await db.Message.findAll({
      where: { conversation_id: thread.id, id: {[Op.gte]:origin.id}, message_type:'text',
        status:{[Op.notIn]:['failed','pending','sending']} },
      attributes: ['id','direction','content','metadata'],
      order:[['id','DESC']], limit:24, raw:true,transaction,
    });
    const newest = latest.find(row => row.direction === 'inbound');
    const lastReply = latest.find(row => row.direction === 'outbound');
    const outstanding = latest.filter(row => row.direction === 'inbound' && (!lastReply || row.id > lastReply.id));
    const booking = latest.find(row => row.direction === 'inbound' && row.metadata?.assistantBooking)?.metadata.assistantBooking;
    const management = clinicalManagement((outstanding.length ? outstanding.map(row=>row.content) : [newest?.content]).join('\n'));
    const featureKey = thread.patient_id ? 'quickchat.read_patients' : 'quickchat.read_leads';
    const route = await recipients(db,thread.clinic_id,transaction,{ featureKey, canAccess, destination:management ? 'clinic_team' : undefined });
    const needsReply = !explicitOptOut(newest?.content) && (outstanding.length > 0 ||
      ['service','offered','contact','confirm'].includes(booking?.stage));
    const state = needsReply ? route.destination === 'unassigned' ? 'unassigned' : 'human' : 'operator';
    const now = new Date();
    const assigned = !needsReply && ['patient_director','designated_staff'].includes(route.destination) && route.ids[0];
    await origin.update({metadata:{...origin.metadata, assistantOperator:assigned ? {actorId:assigned,at:now.toISOString()} : null,
      conversationAttention:{ revision:(origin.metadata?.conversationAttention?.revision || 0)+1,
        destination:route.destination === 'unassigned' && !needsReply ? 'reception' : route.destination,
        recipientIds:route.ids, reason:needsReply ? 'paused' : null },
    }}, {transaction});
    await session.update({state,updated_at:now},{transaction});
    const messageId = newest?.id || origin.id;
    if (needsReply) await notify(db,route,{clinicId:thread.clinic_id,conversationId:thread.id,messageId,emitCreated,transaction});
    refreshAfterCommit(transaction,thread.clinic_id,thread.id,messageId);
    transferred++;
  }
  return transferred;
}

async function takeConversation(db, conversation, actorId) {
  return db.sequelize.transaction(async transaction => {
    const locked = { transaction, lock: transaction.LOCK.UPDATE };
    const local = await db.Conversation.findOne({
      where: { id: conversation.id, clinic_id: conversation.clinic_id }, attributes: ['id'], ...locked,
    });
    const session = local && await db.LeadAssistantSession.findOne({
      where: { conversation_id: local.id, clinic_id: conversation.clinic_id }, ...locked,
    });
    if (!session) return null;
    if (session.state === 'operator') return 'operator';
    const origin = await db.Message.findOne({
      where: { id: session.origin_message_id, conversation_id: local.id }, ...locked,
    });
    if (!origin) throw Error('assistant_session_origin_missing');
    await origin.update({ metadata: { ...origin.metadata, assistantOperator: { actorId, at: new Date().toISOString() } } }, { transaction });
    await session.update({ state: 'operator', updated_at: new Date() }, { transaction });
    refreshAfterCommit(transaction, conversation.clinic_id, local.id, origin.id);
    return session.state;
  });
}

// Use the verified CRM sender and an already delivered correction as the
// boundary of the resumed session. Other manual replies still stop Cleo.
async function resumeAfterManualReply(db, { clinicId, conversationId, messageId, actorId }, {
  canAccess = require('../lib/access-policy').canUserAccessFeature,
} = {}) {
  return db.sequelize.transaction(async transaction => {
    const locked = { transaction, lock: transaction.LOCK.UPDATE };
    const conversation = await db.Conversation.findOne({
      where: { id: conversationId, clinic_id: clinicId, channel: 'whatsapp' }, ...locked,
    });
    if (!conversation) throw Error('assistant_resume_scope');
    const featureKey = conversation.patient_id ? 'quickchat.read_patients' : 'quickchat.read_leads';
    if (!await canAccess({ actorId, clinicId, featureKey, transaction }))
      throw Error('assistant_resume_forbidden');
    const session = await db.LeadAssistantSession.findOne({ where: { conversation_id: conversationId, clinic_id: clinicId }, ...locked });
    if (!session) throw Error('assistant_resume_scope');
    const origin = await db.Message.findOne({ where: { id: session.origin_message_id, conversation_id: conversationId, direction: 'inbound' }, ...locked });
    if (session.state === 'active' && origin?.metadata?.assistantResume?.afterMessageId === messageId) return session.state;
    const reply = await db.Message.findOne({
      where: { conversation_id: conversationId, direction: 'outbound', message_type: { [db.Sequelize.Op.ne]: 'event' },
        status: { [db.Sequelize.Op.ne]: 'failed' } },
      order: [['id', 'DESC']], ...locked,
    });
    if (!origin || session.state !== 'operator' || reply?.id !== messageId || reply.sender_id !== actorId ||
        reply.message_type !== 'text' || !['delivered', 'read'].includes(reply.status) || reply.id <= origin.id)
      throw Error('assistant_resume_correction_unconfirmed');
    await origin.update({ metadata: { ...origin.metadata, assistantResume: { afterMessageId: reply.id, actorId, at: new Date().toISOString() } } }, { transaction });
    await session.update({ state: 'active', origin_input: WHATSAPP_RESUMED_ORIGIN, updated_at: new Date() }, { transaction });
    refreshAfterCommit(transaction, clinicId, conversationId, origin.id);
    return session.state;
  });
}

async function humanReplyBoundary(db, session, transaction) {
  if (session.origin_input !== WHATSAPP_RESUMED_ORIGIN) return session.origin_message_id;
  const origin = await db.Message.findOne({ where: { id: session.origin_message_id, conversation_id: session.conversation_id, direction: 'inbound' },
    attributes: ['metadata'], raw: true, transaction });
  const resumed = origin?.metadata?.assistantResume?.afterMessageId;
  return Number.isSafeInteger(resumed) && resumed > session.origin_message_id ? resumed : session.origin_message_id;
}

module.exports = { recipients, handoff, pause, takeConversation, refreshAfterCommit, resumeAfterManualReply, humanReplyBoundary };

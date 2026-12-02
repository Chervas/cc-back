'use strict';

const { randomUUID } = require('node:crypto');
const { phone, parseContact } = require('../lib/whatsapp-contact-identity');
const {
  extractWhatsappPhoneNumberId,
  resolveWhatsappReplySender,
  DEFAULT_WINDOW_MS,
} = require('./whatsappServiceWindow.service');
const { resolveForTurn } = require('./leadAssistantPromotionImages.service');
const { campaignCopy, appointmentIntent } = require('../lib/inbound-commercial-language');
const { assistantCommercialText, explicitOptOut, asksForCommercialInformation } = require('./socialLeadInterestClassification.service');
const { acceptsOrigin, validOrigins } = require('./leadAssistantOrigin.service');
const { enqueueInboundExecution, enqueueExistingExecution } = require('./leadAssistantExecution.service');
const { backupEmailAnswer } = require('./leadAssistantBookingContact.service');
const forms = require('./leadAutoReplyFormPolicy.service');
const formResponses = require('./leadFormWhatsappChoice.service');
const dispatchWait = require('../lib/whatsapp-dispatch-wait');
const campaigns = require('./marketingWhatsappReplyLead.service');
const { offeredOptions } = require('./inboundLeadCaptureDecision.service');
const answerHours = require('./leadAutoReplySendHours.service');
const replyInput = require('./leadAssistantTurnInput.service');
const { clinicalManagement, commercialText, isConfirmation } = require('./leadAssistantRequest.service');

function inbound(claim, message, conversation, pending = false) {
  if (!claim || !message || !conversation) return null;
  const meta = message?.metadata;
  if (
    conversation?.channel !== 'whatsapp' ||
    claim?.channel !== 'whatsapp' ||
    (pending ? (claim.owner_type !== 'unclaimed' || claim.status !== 'completed')
      : (claim.owner_type && !['dispatching', 'whatsapp_inbound_reply'].includes(claim.owner_type))) ||
    claim.clinic_id !== conversation.clinic_id ||
    claim.conversation_id !== conversation.id ||
    claim.message_id !== message?.id ||
    message.conversation_id !== conversation.id ||
    message.direction !== 'inbound' ||
    message.message_type !== 'text' ||
    !message.content ||
    !/^wamid\.[A-Za-z0-9+/=_:.-]{1,500}$/.test(meta?.wamid || '') ||
    meta.wamid !== claim.provider_message_id ||
    meta.historical ||
    meta.recovery_without_automation ||
    meta.automatic_actions_allowed === false ||
    (meta.passive_recovery && !meta.fresh_inbound_authorization_id)
  )
    return null;
  const accountId = extractWhatsappPhoneNumberId(meta);
  const timestamp = meta.passive_recovery ? message.sent_at : meta.provider_sent_at;
  const at = new Date(timestamp).getTime();
  if (
    !accountId ||
    !timestamp ||
    !Number.isFinite(at) ||
    at > Date.now() ||
    at + DEFAULT_WINDOW_MS <= Date.now()
  )
    return null;
  return {
    messageId: message.id,
    senderId: conversation.contact_id,
    accountId,
    type: 'dm',
    channel: 'whatsapp',
    at,
    expiresAt: new Date(at + DEFAULT_WINDOW_MS).toISOString(),
    text: message.content,
    buttonPayload: meta.provider_type === 'button' ? meta.button?.payload : null,
    replyTo: /^wamid\.[A-Za-z0-9+/=_:.-]{1,500}$/.test(meta.context?.id || '') ? meta.context.id : null,
    campaignId: meta.inboundLeadCapture?.origin === 'whatsapp_campaign' ? meta.inboundLeadCapture.campaignId : meta.whatsapp_campaign_attribution?.campaign_id,
    interest: meta.inboundLeadCapture?.decision?.kind === 'interest',
    captureReason: meta.inboundLeadCapture?.reason,
    wabaId: meta.waba_id || meta.wabaId || null,
    ad: meta.referral?.source_type === 'ad' && (meta.referral.source_id || meta.referral.ctwa_clid) ? {id:meta.referral.source_id || null} : null,
  };
}

async function route(conversation, phoneId, transaction) {
  const whatsapp = require('./whatsapp.service');
  const policy = await require('./patientDirection.service').resolveOutboundPolicy({
    clinicId: conversation.clinic_id,
    phone: phone(conversation.contact_id),
    conversationId: conversation.id,
    leadId: conversation.lead_id,
    patientId: conversation.patient_id,
    purpose: conversation.lead_id ? 'lead_capture' : 'general',
    automation: true,
    previewOnly: true,
  });
  const { clinicConfig, serviceWindow } = await resolveWhatsappReplySender({
    conversation,
    clinicConfig: policy.clinicConfig,
    transaction,
    getSecondaryConfig:
      policy.mode === 'clinic_default' && !policy.assignment
        ? () => whatsapp.getClinicConfig(conversation.clinic_id, { secondaryOnly: true })
        : null,
  });
  return !policy.requiresTakeConfirmation &&
    clinicConfig?.authorizedBroker?.sendEnabled &&
    clinicConfig.phoneNumberId === phoneId &&
    serviceWindow.open &&
    serviceWindow.matchedBy === 'message_phone_number_id' &&
    Date.parse(serviceWindow.lastInboundAt) + DEFAULT_WINDOW_MS > Date.now()
    ? clinicConfig
    : null;
}

function afterHoursChoice(selected) {
  const flow = selected?.template;
  if (!flow || selected.clinicOpenState?.open_now !== false || selected.clinicOpenState.has_schedule !== true
      || flow.trigger_config?.timing !== 'clinic_closed'
      || !/^system_message_received_after_hours(?:__clinic_[1-9][0-9]*)?$/.test(flow.template_key || '')) return null;
  return {flow, action: flow.trigger_config.after_hours_action || 'notice'};
}

async function afterHoursLead(db, thread, entry, flow, version, transaction) {
  if (!assistantCommercialText(entry.text) && !(thread.patient_id && backupEmailAnswer(entry.text)) &&
      !require('./leadAssistantCalendar.service').asksSessionAppointment(entry.text) && !require('./leadAssistantBookingInvitation.service').isAssessmentEnquiry(entry.text) && !require('./leadAssistantTreatmentOptions.service').requestsAlternative(entry.text)) return false;
  if (await require('./leadAssistantBooking.service').excludedPatient(db, {action:'assistant',audience:'leads', version,templateId:flow.id}, thread, entry.messageId, transaction)) return false;
  if (thread.lead_id) {
    const lead = await db.LeadIntake.findOne({where:{id:thread.lead_id, clinica_id:thread.clinic_id, archived_at:null},attributes:['id'],raw:true,transaction});
    if (lead) return true;
  }
  if (asksForCommercialInformation(entry.text)) return true;
  // Follow-up choices in an already qualified conversation may contain just a day or a time.
  const session = await db.LeadAssistantSession.findOne({where:{conversation_id:thread.id,clinic_id:thread.clinic_id,
    template_id:flow.id, publication_version:version,state:'active'},attributes:['origin_message_id'],raw:true,transaction});
  if (!session) return false;
  const origin = await db.Message.findOne({where:{id:session.origin_message_id,conversation_id:thread.id,direction:'inbound'},attributes:['content'],raw:true,transaction});
  return !!origin && asksForCommercialInformation(origin.content);
}

async function plannedPendingReply(db, batchId, claim, thread, transaction) {
  if (!batchId || !claim || !thread?.lead_id) return null;
  const job = await db.JobRequest.findByPk(batchId,{attributes:['type','payload','requested_by','requested_by_role'],raw:true,transaction});
  const payload = job?.payload;
  if (job?.type !== 'lead_auto_reply_backfill' || job.requested_by_role !== 'user' || !job.requested_by ||
      Number(payload?.clinic_id) !== Number(thread.clinic_id) ||
      Number(payload?.open_replies?.[thread.lead_id]) !== Number(claim.id) ||
      !payload.lead_ids?.some(id=>Number(id)===Number(thread.lead_id))) return null;
  const lead = await db.LeadIntake.findOne({where:{id:thread.lead_id,clinica_id:thread.clinic_id,archived_at:null},
    attributes:forms.FORM_ATTRIBUTES,raw:true,transaction});
  if (!lead || forms.isCall(lead) || await forms.hasNearbyCall(db,lead,transaction)) return null;
  return {flowId:payload.flow_id,batchId:Number(batchId)};
}

async function formChoice(db, thread, entry, transaction) {
  if (entry.buttonPayload?.startsWith('lead_form:')) {
    const verified = await formResponses.resolve(db, thread, entry, transaction);
    return verified?.leadId === Number(thread.lead_id) ? { ...verified, at: entry.at } : null;
  }
  const text = entry.text.trim().normalize('NFD').replace(/\p{M}/gu,'').toLowerCase();
  const choice = {'si, por aqui':'accept','si por aqui':'accept','mejor manana':'later','otro canal':'team'}[text];
  if (!choice || !entry.replyTo) return null;
  const template = await db.Message.findOne({where:{
    conversation_id:thread.id,direction:'outbound',message_type:'template','metadata.wamid':entry.replyTo,
  },attributes:['metadata'],raw:true,transaction});
  const name = template?.metadata?.template_name || '';
  const night = /^clinicaclick_lead_solicitud_fuera_horario_v1(?:_v\d+)?$/.test(name);
  if (template?.metadata?.template_usage !== 'lead_auto_reply' ||
      (!night && !/^clinicaclick_lead_(?:solicitud_anuncio_v1|permiso_contacto)(?:_v\d+)?$/.test(name)) ||
      (choice === 'later' && !night)) return null;
  return { choice, at: entry.at };
}

async function plan(db, thread, entry, transaction, selected, pending) {
  if (explicitOptOut(entry.text) || campaignCopy(entry.text).quoted) return null;
  const asksSessionStatus = require('./leadAssistantCalendar.service').asksSessionAppointment(entry.text);
  const ownConfirmation = isConfirmation(entry.text);
  let patientManagement = !!clinicalManagement(entry.text) || (!asksSessionStatus && !ownConfirmation && !!appointmentIntent(entry.text));
  const resolved = selected === undefined
    ? await require('./automationInboundMessage.service').findEffectiveMessageReceivedTemplate({
        clinicId:thread.clinic_id, channel:'whatsapp', receivedAt:new Date(entry.at), transaction})
    : selected;
  const outside = pending ? null : afterHoursChoice(resolved);
  let flow = await db.AutomationFlowTemplateV2.findOne({
    where: {clinic_id:thread.clinic_id, template_key:'lead_auto_reply_system__clinic_' + thread.clinic_id,
      published_at:{[db.Sequelize.Op.ne]:null}}, order:[['version','DESC']], transaction,
  });
  let rule, deferAt, form;
  let campaignId = entry.campaignId || null, campaignMatch;
  const available = flow?.is_active || pending?.preview;
  const commercial = available && flow?.trigger_config?.response_scope === 'commercial';
  if (pending && (!commercial || Number(flow.id) !== Number(pending.flowId))) return null;
  if (commercial && !asksSessionStatus && !ownConfirmation && !patientManagement) {
    patientManagement = ['appointment_management','mixed_appointment_interest'].includes(entry.captureReason) ||
      await require('./inboundAppointmentContext.service').concernsExistingVisit(db, thread, entry, transaction);
  }
  const managedAfterHours = commercial && flow.trigger_config.respond_outside_hours === true &&
    ['message','assistant'].includes(flow.trigger_config.social_entries?.whatsapp_dm?.action);
  async function ownsSession() {
    if (rule.action !== 'assistant') return false;
    const where = { conversation_id:thread.id, clinic_id:thread.clinic_id, template_id:flow.id, publication_version:rule.version };
    if (await db.LeadAssistantSession.count({ where:{...where,state:'active'}, transaction })) return true;
    const message = await db.Message.findOne({where:{id:entry.messageId,conversation_id:thread.id},attributes:['metadata'],raw:true,transaction});
    const receipt = message?.metadata?.assistantHandoffReply;
    return !!receipt?.executionId && receipt.executionId === message.metadata.assistantInbound?.executionId &&
      ['human','unassigned'].includes(receipt.state) &&
      !!await db.LeadAssistantSession.count({where:{...where,state:receipt.state},transaction});
  }
  if (outside && !managedAfterHours) {
    flow = outside.flow;
    const version = flow.trigger_config.after_hours_assistant_version;
    if (outside.action !== 'assistant' || Number(flow.clinic_id) !== Number(thread.clinic_id)
        || !flow.is_active || flow.is_system || !Number.isSafeInteger(version) || version <= 0
        || !flow.nodes?.some(node => node.id === 'after_hours_cleo' && node.type === 'action/attend_with_lead_assistant')) return null;
    if (!await afterHoursLead(db, thread, entry, flow, version, transaction)) return null;
    rule = {action:'assistant', audience:'leads', version};
  } else {
    rule = flow?.trigger_config?.social_entries?.whatsapp_dm;
    if (!flow || !available || flow.is_system || !flow.trigger_config?.configured || flow.trigger_config?.managed_feature !== 'lead_auto_reply'
        || !rule || !['message','assistant'].includes(rule.action)) return null;
    if (rule.action === 'message') {
      if (typeof rule.text !== 'string' || !rule.text.trim() || rule.text.length > 1000) return null;
    } else if (!Number.isSafeInteger(rule.version) || rule.version <= 0 || !['leads','all'].includes(rule.audience)) return null;
    if (commercial) {
      const directForm = await formChoice(db, thread, entry, transaction);
      form = directForm?.leadId ? directForm : null;
      if (!directForm && rule.action === 'assistant' && !entry.ad)
        form = await formResponses.recent(db, thread, entry, transaction);
      const choice = directForm?.choice || (form?.choice === 'later' ? 'later' : null);
      if (choice === 'team') return {flow,rule,teamPreference:true};
      if (choice === 'later') {
        const opening = await require('./clinicOpeningHours.service').resolveLeadAutoReplyWait({
          clinicId:thread.clinic_id,scheduleScope:'clinic_hours',timing:'next_day',now:new Date(directForm?.at ?? form.at),models:db,
        });
        if (!opening.available || !opening.waitUntil || +opening.waitUntil >= Date.parse(entry.expiresAt))
          return {flow,rule,teamPreference:true};
        deferAt = opening.waitUntil;
      } else if (!managedAfterHours && resolved?.clinicOpenState?.has_schedule && resolved.clinicOpenState.open_now === false) return null;
      const calendar = require('./leadAssistantCalendar.service');
      const { isAssessmentEnquiry } = require('./leadAssistantBookingInvitation.service');
      const safeQuestion = commercialText(entry);
      const directInterest = safeQuestion &&
        (directForm?.choice === 'accept' || directForm?.choice === 'later' || entry.interest || entry.earlierInterest || asksForCommercialInformation(safeQuestion)
          || calendar.bookingRequest(entry.text) || isAssessmentEnquiry(entry.text) || (form && formResponses.asksAboutFormTreatment(entry.text)));
      if (!directInterest && !await ownsSession()) return null;
    }
    // Campaign verification is independent of whether the campaign opted into creating leads.
    if (!campaignId && entry.wabaId) {
      const original = await db.Message.findOne({where:{id:entry.messageId,conversation_id:thread.id}, transaction});
      const attribution = original && await campaigns.resolveCampaignReply({
        db, message:original, conversation:thread, transaction,
        binding:{clinicId:thread.clinic_id,phoneId:entry.accountId,wabaId:entry.wabaId},
      });
      campaignMatch = attribution;
      if (attribution?.commercial && attribution.campaignId) campaignId = attribution.campaignId;
      else if (attribution?.excluded && rule.origins) return null;
    }
    if (rule.origins) {
      if (!validOrigins(rule.origins)) return null;
      if (campaignId) {
        if (!rule.origins.includes('bulk_whatsapp')) return null;
      } else if (form?.adId) {
        if (!rule.origins.includes('meta_ads')) return null;
      } else if ((!rule.origins.includes('whatsapp') || entry.ad) && !await acceptsOrigin(db, rule, thread, entry, transaction, flow.id)) return null;
    }
  }
  // Only Cleo's active conversation can answer a question about its own booking.
  // Existing patient appointments stay on the clinic's usual route.
  if ((asksSessionStatus || patientManagement) && !await ownsSession()) return null;
  if (!flow.published_at || (!pending && +new Date(flow.published_at) > entry.at) ||
      (!patientManagement && await require('./leadAssistantBooking.service').excludedPatient(db, {...rule,templateId:flow.id}, thread, entry.messageId, transaction))) return null;
  return {flow, rule, deferAt, form, patientManagement, origin:campaignId ? 'bulk_whatsapp' : entry.ad || form?.adId ? 'meta_ads' : 'whatsapp', campaignId, campaignMatch,
    checkReplyHours: commercial || rule.action === 'assistant',
    allowFreshOutside: managedAfterHours || outside?.action === 'assistant'};
}

function replyHours(db, thread, entry, configured, pending, findOpening = false) {
  if (!configured.checkReplyHours) return { allowed: true };
  // The inbox imports live messages before its verified dispatcher can claim them.
  // inbound() already excludes historical imports and unsigned recovery messages.
  return answerHours.evaluate({db,clinicId:thread.clinic_id,receivedAt:entry.at,expiresAt:entry.expiresAt,findOpening,
    allowFreshOutside:configured.allowFreshOutside && !pending});
}

async function readCampaignContext(db, thread, entry, initial, configured) {
  if (!configured.campaignId || !entry.wabaId) return null;
  const match = configured.campaignMatch || await campaigns.resolveCampaignReply({
    db, conversation: thread, message: initial,
    binding: { clinicId: thread.clinic_id, phoneId: entry.accountId, wabaId: entry.wabaId },
  });
  if (match?.campaignId !== configured.campaignId || !match.commercial || match.excluded) return null;
  const options = offeredOptions(match.offerText).filter(option => /^[\p{L}][\p{L} -]{1,45}$/u.test(option)).slice(0, 8);
  return {
    campaignId: match.campaignId,
    messageId: match.originalId,
    options,
    // The outbound copy identifies an offer; catalogue facts are read separately.
    offerText: match.offerText,
    followsSend: await campaigns.hasSelectionContext({ db, message: initial, campaign: match, allowShortInterest: true }),
  };
}

async function followsLocationQuestion(db, thread, entry) {
  const facts = require('./leadAssistantClinicFacts.service');
  if (entry.text.length > 100 || !entry.wabaId ||
      (!facts.ownLocality(entry.text) && !require('./leadAssistantConversationPolicy.service').areaIn(entry.text))) return false;
  const { Op } = db.Sequelize;
  const previous = await db.Message.findOne({ where: {
    conversation_id:thread.id, id:{[Op.lt]:entry.messageId}, message_type:{[Op.ne]:'event'},
    sent_at:{[Op.between]:[new Date(entry.at - 90_000),new Date(entry.at)]},
  }, attributes:['direction','message_type','content','metadata'],order:[['id','DESC']],raw:true });
  const meta = previous?.metadata;
  if (previous?.direction !== 'inbound' || previous.message_type !== 'text' || !meta?.wamid ||
      meta.historical || meta.recovery_without_automation || meta.automatic_actions_allowed === false ||
      (meta.passive_recovery && !meta.fresh_inbound_authorization_id) ||
      (meta.waba_id || meta.wabaId) !== entry.wabaId || extractWhatsappPhoneNumberId(meta) !== entry.accountId) return false;
  return facts.locationQuestion(previous.content);
}

async function contactRestrictions(thread, transaction) {
  return require('./marketingOptOut.service').getActiveContactRestrictionsForPatient({
    clinicIds:[thread.clinic_id], patientId:thread.patient_id, phone:phone(thread.contact_id),
  }, transaction);
}

async function supersedingReply(db, conversationId, messageId, executionId, transaction) {
  if (
    await db.Message.count({
      where: {
        conversation_id: conversationId,
        direction: 'inbound',
        id: { [db.Sequelize.Op.gt]: messageId },
      },
      transaction,
    })
  )
    return 'newer_inbound';
  const other = await db.Message.findOne({
    where: {
      conversation_id: conversationId,
      direction: 'outbound',
      message_type: { [db.Sequelize.Op.ne]: 'event' },
      id: { [db.Sequelize.Op.gt]: messageId },
      status: { [db.Sequelize.Op.ne]: 'failed' },
      [db.Sequelize.Op.and]: db.sequelize.where(
        db.sequelize.fn(
          'COALESCE',
          db.sequelize.fn(
            'JSON_UNQUOTE',
            db.sequelize.fn(
              'JSON_EXTRACT',
              db.sequelize.col('metadata'),
              db.sequelize.literal("'$.execution_id'")
            )
          ),
          ''
        ),
        { [db.Sequelize.Op.ne]: String(executionId) }
      ),
    },
    attributes: ['id'],
    transaction,
  });
  return other ? 'already_replied' : null;
}

async function authorizeDelivery(db, { message, conversation, intent, selectedBinding }) {
  const marker = message.metadata?.leadAssistantReply;
  const payload = intent.message;
  if (
    !marker ||
    !intent.replyWindowEndsAt ||
    intent.replyWindowEndsAt !== marker.expiresAt ||
    Date.parse(marker.expiresAt) <= Date.now() ||
    selectedBinding.phoneId !== marker.phoneId ||
    message.metadata.source !== 'automations_v2' ||
    message.message_type !== payload.type ||
    message.content !== (payload.text?.body || payload.image?.caption) ||
    (parseContact(conversation.contact_id)
      ? parseContact(conversation.contact_id).bsuid !== payload.recipient
      : !phone(conversation.contact_id) || phone(conversation.contact_id) !== phone(payload.to))
  )
    return false;
  const original = await db.Message.findOne({
    where: { id: marker.messageId, conversation_id: conversation.id, direction: 'inbound' },
  });
  const claim = await db.AutomationInboundMessageClaim.findByPk(marker.claimId);
  const pending = marker.pendingBatchId ? await plannedPendingReply(db,marker.pendingBatchId,claim,conversation) : null;
  const raw = inbound(claim, original, conversation, !!pending);
  const entry = raw && await replyInput.read(db, conversation, raw);
  if (
    !entry ||
    entry.accountId !== selectedBinding.phoneId ||
    entry.expiresAt !== marker.expiresAt ||
    original.metadata.assistantInbound?.executionId !== message.metadata.execution_id
  )
    return false;
  const configured = await plan(db, conversation, entry, undefined, undefined, pending);
  if (!configured || configured.teamPreference || configured.deferAt && +configured.deferAt > Date.now() || configured.flow.id !== marker.templateId || configured.rule.version !== marker.version)
    return false;
  if (!(await replyHours(db, conversation, entry, configured, pending)).allowed) return false;
  if (await supersedingReply(db, conversation.id, entry.messageId, message.metadata.execution_id))
    return false;
  const held = await contactRestrictions(conversation);
  if (held.marketing_opt_out || held.whatsapp_number_invalid || held.whatsapp_channel_opt_out) return false;
  const session = await db.LeadAssistantSession.findOne({
    where: { conversation_id: conversation.id, clinic_id: conversation.clinic_id }, raw: true,
  });
  if (session?.state === 'operator') return false;
  if (configured.rule.action === 'message') {
    return marker.action === 'message' && payload.type === 'text' && !marker.selection &&
      !message.metadata.promotionImage && message.content === configured.rule.text && !['human','unassigned'].includes(session?.state);
  }
  if (!session || Number(session.template_id) !== Number(marker.templateId) || session.publication_version !== marker.version) return false;
  if (marker.bookingInvitation) {
    const invitation = original.metadata.leadAssistantTurn?.reminder;
    return session.state === 'active' && invitation?.state === 'dispatching' &&
      message.automation_delivery_key === 'assistant-wa:'+invitation.attemptId &&
      payload.type === 'text' && invitation.text === message.content && !marker.selection;
  }
  if (payload.type === 'text') return !marker.selection && !message.metadata.promotionImage;
  const image = await resolveForTurn(db, conversation, marker.selection);
  return (
    !!image &&
    marker.selection.executionId === message.metadata.execution_id &&
    marker.selection.messageId === entry.messageId &&
    image.id === original.metadata.leadAssistantTurn?.answer?.imageId &&
    image.url === message.metadata.promotionImage?.url &&
    image.url === payload.image?.link
  );
}

function create({
  db,
  createExecution,
  enqueueJob,
  analyze,
  resolveRoute = route,
  send = (args) => require('./whatsapp.service').sendMessage(args),
  restrictions = contactRestrictions,
  refresh = (thread, message) =>
    require('./socket.service').emit('message:refresh', { id: message.id, conversation_id: thread.id }, [
      'clinic:' + thread.clinic_id,
    ]),
}) {
  async function recover({claim, message, conversation}) {
    // A previous attempt can commit the execution and crash before completing the inbound claim.
    const execution = await db.FlowExecutionV2.findOne({where:{
      idempotency_key:'lead_assistant_whatsapp:' + claim.id, clinic_id:conversation.clinic_id,
      trigger_type:'mensaje_recibido', trigger_entity_type:'message', trigger_entity_id:message.id,
    }});
    if (!execution) return null;
    return enqueueExistingExecution(execution, enqueueJob, 'lead_assistant');
  }

  async function start({ claim, message, conversation, selected, pendingBatchId, nextRunAt }) {
    const pending = pendingBatchId ? await plannedPendingReply(db,pendingBatchId,claim,conversation) : null;
    if (pendingBatchId && !pending) return null;
    const raw = inbound(claim, message, conversation, !!pending);
    const entry = raw && await replyInput.read(db, conversation, raw);
    const configured = entry && (await plan(db, conversation, entry, undefined, selected, pending));
    if (!configured) return null;
    if (configured.teamPreference) return {teamPreference:true};
    const { flow } = configured;
    // Claim and flow identity together prevent a retried dispatcher from sending two replies.
    return enqueueInboundExecution({
      db,
      createExecution,
      enqueueJob,
      flow,
      clinicId: conversation.clinic_id,
      messageId: message.id,
      idempotencyKey: 'lead_assistant_whatsapp:' + claim.id,
      entryNodeId: flow.entry_node_id,
      origin: 'lead_assistant',
      nextRunAt:nextRunAt || configured.deferAt || null,
      context: {
        trigger: {
          type: 'mensaje_recibido',
          data: {
            event_kind: 'whatsapp_dm',
            reply_origin: configured.origin,
            ...(configured.campaignId ? {campaign_id:configured.campaignId} : {}),
            claim_id: claim.id,
            ...(pending ? {pending_batch_id:pending.batchId}:{}),
            conversation_id: conversation.id,
            message_id: message.id,
          },
        },
        conversation: { id: conversation.id, channel: 'whatsapp' },
        outputs: {},
      },
    });
  }

  async function run(execution) {
    const data = execution.context?.trigger?.data || {};
    const claim = await db.AutomationInboundMessageClaim.findByPk(data.claim_id);
    const thread = await db.Conversation.findByPk(data.conversation_id);
    const initial = await db.Message.findByPk(data.message_id);
    const pending = data.pending_batch_id ? await plannedPendingReply(db,data.pending_batch_id,claim,thread) : null;
    const raw = inbound(claim, initial, thread, !!pending);
    const entry = raw && await replyInput.read(db, thread, raw);
    if (
      !entry ||
      execution.idempotency_key !== 'lead_assistant_whatsapp:' + claim.id ||
      execution.trigger_type !== 'mensaje_recibido' ||
      execution.clinic_id !== thread.clinic_id ||
      execution.trigger_entity_id !== initial.id
    )
      return { reason: 'whatsapp_entry_unavailable' };
    const configured = await plan(db, thread, entry, undefined, undefined, pending);
    if (configured?.flow.id !== execution.template_version_id || configured.teamPreference) return { reason: 'automation_inactive' };
    if (configured.deferAt && +configured.deferAt > Date.now()) return { reason:'waiting_for_requested_opening' };
    const timing = await replyHours(db, thread, entry, configured, pending, true);
    if (!timing.allowed) return { reason:'assistant_outside_reply_hours', ...(timing.waitUntil ? { replyAfter: timing.waitUntil.toISOString() } : {}) };
    const rule = configured.rule;
    async function blockReason(transaction) {
      const c = await db.Conversation.findByPk(thread.id, { transaction });
      const stillPending = !pending || await plannedPendingReply(db,pending.batchId,claim,c,transaction);
      const active = c && stillPending && (await plan(db, c, entry, transaction, undefined, pending));
      if (
        !active || active.teamPreference || active.deferAt && +active.deferAt > Date.now() ||
        active.flow.id !== execution.template_version_id ||
        active.rule.version !== rule.version ||
        c.contact_id !== entry.senderId ||
        !(await db.FlowExecutionV2.count({
          where: {
            id: execution.id,
            status: 'running',
            clinic_id: c.clinic_id,
            template_version_id: active.flow.id,
          },
          transaction,
        }))
      )
        return 'automation_inactive';
      if (Date.parse(entry.expiresAt) <= Date.now()) return 'dm_window_closed';
      if (!(await replyHours(db, c, entry, active, pending)).allowed) return 'assistant_outside_reply_hours';
      const session = await db.LeadAssistantSession.findOne({where:{conversation_id:c.id, clinic_id:c.clinic_id}, attributes:['state'], raw:true, transaction});
      if (['operator','closed'].includes(session?.state) || (rule.action === 'message' && ['human','unassigned'].includes(session?.state))) return 'human_takeover';
      const held = await restrictions(c, transaction);
      if (held.marketing_opt_out || held.whatsapp_number_invalid || held.whatsapp_channel_opt_out)
        return 'marketing_opt_out';
      return supersedingReply(db, c.id, entry.messageId, execution.id, transaction);
    }
    const reason = await blockReason();
    if (reason) return { reason };
    const saved = await db.sequelize.transaction(async (transaction) => {
      const m = await db.Message.findByPk(entry.messageId, { transaction, lock: transaction.LOCK.UPDATE });
      const previous = m.metadata.assistantInbound;
      if (previous) return previous.executionId === execution.id ? previous : null;
      const marker = {
        executionId: execution.id,
        attemptId: randomUUID(),
        decision: { kind: commercialText(entry) ? 'interest' : 'review' },
      };
      await m.update({ metadata: { ...m.metadata, assistantInbound: marker } }, { transaction });
      return marker;
    });
    if (!saved) return { reason: 'assistant_turn_unavailable' };
    let deferredDelivery = null;
    async function deliver(c, command, guard) {
      const blocked = (reason) => ({ outcome: 'blocked', reason });
      const key = 'assistant-wa:' + command.attemptId;
      const reservation = await db.sequelize.transaction(async (transaction) => {
        const locked = await db.Conversation.findByPk(c.id, { transaction, lock: transaction.LOCK.UPDATE });
        const existing = await db.Message.findOne({
          where: { conversation_id: c.id, automation_delivery_key: key },
          transaction,
        });
        if (existing?.status === 'pending' && dispatchWait.flowWait(existing)) {
          deferredDelivery = { outcome: 'waiting', reason: existing.metadata.dispatch_wait.reason, message_id: existing.id };
          return { result: deferredDelivery };
        }
        if (existing)
          return {
            result: {
              outcome: ['sent', 'delivered', 'read'].includes(existing.status) ? 'sent' : 'unconfirmed',
              reason: existing.metadata?.failure_code,
            },
          };
        const denied = await guard.blockReason(transaction);
        if (denied) return { result: blocked(denied) };
        const image = command.selection && (await resolveForTurn(db, locked, command.selection, transaction));
        if (command.selection && !image) return { result: blocked('promotion_image_unavailable') };
        if (!(await resolveRoute(locked, entry.accountId, transaction)))
          return { result: blocked('whatsapp_reply_unavailable') };
        const message = await db.Message.create(
          {
            conversation_id: c.id,
            direction: 'outbound',
            message_type: image ? 'image' : 'text',
            automation_delivery_key: key,
            content: command.text,
            status: 'sending',
            metadata: {
              source: 'automations_v2',
              flow_domain: 'marketing',
              communication_scope: 'marketing',
              execution_id: execution.id,
              phone_number_id: entry.accountId,
              leadAssistantReply: {
                messageId: entry.messageId,
                claimId: claim.id,
                phoneId: entry.accountId,
                ...(pending ? {pendingBatchId:pending.batchId}:{}),
                templateId: execution.template_version_id,
                action: rule.action,
                origin: configured.origin,
                ...(configured.campaignId ? {campaignId:configured.campaignId} : {}),
                ...(rule.version ? {version: rule.version} : {}),
                expiresAt: entry.expiresAt,
                ...(command.bookingInvitation ? {bookingInvitation:true} : {}),
                ...(image ? { selection: command.selection } : {}),
              },
              ...(image
                ? { promotionImage: { key: command.selection.key, url: image.url, label: image.label } }
                : {}),
            },
          },
          { transaction }
        );
        return { message, image };
      });
      if (reservation.result) return reservation.result;
      const { message, image } = reservation;
      let result;
      try {
        const denied = await guard.blockReason();
        const clinicConfig = !denied && (await resolveRoute(c, entry.accountId));
        if (!clinicConfig || Date.parse(entry.expiresAt) <= Date.now())
          throw Object.assign(Error(), { code: denied || 'whatsapp_reply_unavailable' });
        const ack = await send({
          to: c.contact_id,
          clinicConfig,
          body: command.text,
          useTemplate: false,
          ...(image ? { image: { link: image.url } } : {}),
          healthContext: {
            messageId: message.id,
            source: 'lead_assistant',
            replyWindowEndsAt: entry.expiresAt,
          },
        });
        const wamid = ack?.messages?.[0]?.id;
        if (!wamid)
          throw Object.assign(Error(), { code: 'whatsapp_delivery_unknown', delivery_unknown: true });
        const channelRole = require('../lib/whatsapp-channel-role').resolveWhatsappChannelRole(clinicConfig);
        await message.update({
          metadata: { ...message.metadata, wamid, ...(channelRole ? {whatsapp_channel_role:channelRole} : {}) },
          status: 'sent',
          sent_at: new Date(),
        });
        await db.Conversation.update(
          { last_message_at: message.sent_at },
          {
            where: {
              id: c.id,
              [db.Sequelize.Op.or]: [
                { last_message_at: null },
                { last_message_at: { [db.Sequelize.Op.lt]: message.sent_at } },
              ],
            },
          }
        );
        result = { outcome: 'sent' };
      } catch (error) {
        const code = error.code || 'whatsapp_delivery_unknown';
        if (dispatchWait.deferred(error)) {
          // The transport has already stored a retry on the same message.
          // Refresh before updating so the retained retry intent is not lost.
          await message.reload();
          if (dispatchWait.accepted(message)) return { outcome: 'sent' };
          if (message.status === 'pending' && dispatchWait.flowWait(message)) {
            deferredDelivery = { outcome: 'waiting', reason: code, message_id: message.id };
            refresh(c, message);
            return deferredDelivery;
          }
        }
        await message.update({
          status: 'failed',
          metadata: {
            ...message.metadata,
            failure_code: code,
            outcome: error.delivery_unknown || code === 'whatsapp_delivery_unknown' ? 'unknown' : 'failed',
            reason: code,
            ...(error.delivery_unknown || code === 'whatsapp_delivery_unknown'
              ? { delivery_unknown: true }
              : {}),
          },
        });
        result = { outcome: 'blocked', reason: code };
      }
      refresh(c, message);
      return result;
    }
    if (rule.action === 'message') {
      const result = await deliver(thread, {text:rule.text, attemptId:saved.attemptId}, {blockReason});
      return deferredDelivery || {reason:result.reason || (result.outcome === 'sent' ? 'whatsapp_prepared_sent' : 'whatsapp_prepared_unconfirmed'), outcome:result.outcome};
    }
    const transport = {
      availability: async (c) => ({
        dm: { available: !!(await resolveRoute(c, entry.accountId)), reason: 'whatsapp_reply_unavailable' },
      }),
      reply: deliver,
      replyWithPromotionImage: deliver,
    };
    const campaign = await readCampaignContext(db, thread, entry, initial, configured);
    const form = campaign ? null : configured.form;
    const ad = entry.ad || (form && await forms.adContext(db, thread, form));
    const result = await require('./leadAssistantTurn.service').attend({
      db,
      social: transport,
      execution,
      entry: { ...entry, campaign, ad, patientManagement:configured.patientManagement, formAccepted: !!form && entry.buttonPayload === 'lead_form:accept',
        unansweredAddress:await followsLocationQuestion(db, thread, entry) },
      thread,
      saved,
      rule,
      initial,
      blockReason,
      analyze,
    });
    return deferredDelivery ? { ...result, ...deferredDelivery, attention: false } : result;
  }
  async function pendingCandidate(lead, flowId) {
    const thread = await db.Conversation.findOne({
      where:{lead_id:lead.id,clinic_id:lead.clinica_id,channel:'whatsapp'},order:[['last_inbound_at','DESC']],
    });
    if (!thread || !thread.last_inbound_at || +new Date(thread.last_inbound_at) <= Date.now() - DEFAULT_WINDOW_MS) return null;
    const message = await db.Message.findOne({
      where:{conversation_id:thread.id, direction:'inbound'},order:[['id','DESC']],
    });
    const claim = message && await db.AutomationInboundMessageClaim.findOne({where:{message_id:message.id}});
    const entry = inbound(claim,message,thread,true);
    if (!entry || message.metadata?.assistantInbound || await supersedingReply(db,thread.id,entry.messageId,null)) return null;
    const configured = await plan(db,thread,entry,undefined,undefined,{flowId,preview:true});
    if (!configured || configured.teamPreference) return null;
    const held = await restrictions(thread);
    if (held.marketing_opt_out || held.whatsapp_number_invalid || held.whatsapp_channel_opt_out || !await resolveRoute(thread,entry.accountId)) return null;
    return {claimId:claim.id};
  }

  async function startPending({ lead, claimId, batchId, nextRunAt }) {
    const claim = await db.AutomationInboundMessageClaim.findByPk(claimId);
    const thread = claim && await db.Conversation.findOne({where:{id:claim.conversation_id,clinic_id:lead.clinica_id,lead_id:lead.id}});
    const message = thread && await db.Message.findOne({where:{id:claim.message_id,conversation_id:thread.id}});
    if (!message || await supersedingReply(db,thread.id,message.id,null)) return null;
    return start({claim,message,conversation:thread,pendingBatchId:batchId,nextRunAt});
  }

  return { start, run, recover, pendingCandidate, startPending };
}
let singleton;
async function applyFormResponse({ claim, message, conversation }) {
  const entry = inbound(claim, message, conversation);
  return entry?.buttonPayload?.startsWith('lead_form:') ?
    formResponses.apply(require('../../models'), conversation, entry) : null;
}

function current() {
  return (singleton ||= create({
    db: require('../../models'),
    createExecution: require('../lib/automation-runtime-stop').createExecution,
    enqueueJob: require('./jobRequests.service').enqueueUniqueJobRequest,
    analyze: (args) => require('./aiOrchestrator.service').analyzeStructured(args),
  }));
}
module.exports = { create, current, authorizeDelivery, afterHoursChoice, applyFormResponse };

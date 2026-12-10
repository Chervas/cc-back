'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { eventKey, digest } = require('./socialInboxEvents');
const { isRevokedMessage } = require('../lib/automation-conversation-context');
const routes = require('./socialInboxRoute.service');
const config = require('./inboundLeadCaptureConfig.service');
const campaigns = require('./marketingWhatsappReplyLead.service');
const decisions = require('./inboundLeadCaptureDecision.service');
const classifierErrors = new Set(['inbound_capture_classifier_invalid', 'inbound_capture_classifier_unavailable']);
const { phone, parseContact, inboundProfileLabel } = require('../lib/whatsapp-contact-identity');
const {
  classifyInterest,
  explicitOptOut,
} = require('./socialLeadInterestClassification.service');
const { enqueueInboundExecution } = require('./leadAssistantExecution.service');
const formResponses = require('./leadFormWhatsappChoice.service');
const reactivation = require('./inboundLeadReactivation.service');
const webWhatsapp = require('./campaignWorkspaceWhatsappReception.service');
const webSignals = require('./campaignWorkspaceWebSignalJob.service');
const { receivedWhatsappGoogleReceipt } = require('./campaignWorkspaceSharedGoogleReceipt.service');
const { workspaceSignalWorkerEnabled } = require('../lib/campaignWorkspaceRollout');

function whatsappEntry(claim, message, thread) {
  const meta = message.metadata || {};
  const accountId = require('./whatsappServiceWindow.service').extractWhatsappPhoneNumberId(meta);
  const wabaId = meta.waba_id || meta.wabaId;
  const at = new Date(meta.passive_recovery ? message.sent_at : meta.provider_sent_at).getTime();
  const quickReply = campaigns.isQuotedQuickReply(message);
  if (
    claim.channel !== 'whatsapp' ||
    thread.channel !== 'whatsapp' ||
    !/^wamid\.[A-Za-z0-9+/=_:.-]{1,500}$/.test(meta.wamid || '') ||
    meta.wamid !== claim.provider_message_id ||
    !/^\d+$/.test(accountId || '') ||
    (wabaId && !/^\d+$/.test(wabaId)) ||
    meta.historical ||
    meta.source === 'history' ||
    meta.echo ||
    meta.is_echo ||
    isRevokedMessage(message) ||
    meta.recovery_without_automation ||
    meta.automatic_actions_allowed === false ||
    (meta.passive_recovery && !meta.fresh_inbound_authorization_id) ||
    !Number.isFinite(at) ||
    at > Date.now() ||
    message.message_type !== 'text' ||
    (meta.provider_type && meta.provider_type !== 'text' && !quickReply) ||
    !message.content ||
    !(phone(thread.contact_id) || parseContact(thread.contact_id))
  )
    return null;
  return {
    channel: 'whatsapp',
    type: 'dm',
    source: 'new',
    echo: false,
    senderId: thread.contact_id,
    alias: inboundProfileLabel(meta, thread.contact_id),
    accountId,
    wabaId,
    ad:
      meta.referral?.source_type === 'ad' && (meta.referral.source_id || meta.referral.ctwa_clid)
        ? { id: meta.referral.source_id || null }
        : null,
    at,
    eventId: meta.wamid,
    messageId: message.id,
    text: message.content.replace(/\[cc_ref:[a-f0-9]{8,64}\]/gi, '').trim(),
    quickReply,
  };
}
function family(channel) {
  return channel === 'whatsapp' ? 'whatsapp' : 'social';
}
function claimKey(clinicId, messageId) {
  return `inbound_capture:${clinicId}:${messageId}`;
}
function create({
  db,
  readSocial,
  classify = classifyInterest,
  createExecution,
  enqueueJob,
  publishLead,
  notifyReactivatedLead,
  restrictions,
  notifyConversation,
  resolveDirectOwner,
  resolveRoute = routes.resolveRoute,
  resolveWebReceipt = webWhatsapp.resolveWebWhatsappReception,
  selectWebCampaign = webWhatsapp.campaignWebWhatsappSelection,
}) {
  async function verified(claim, message, thread, transaction) {
    if (
      !claim ||
      !message ||
      !thread ||
      message.direction !== 'inbound' ||
      message.conversation_id !== thread.id ||
      claim.message_id !== message.id ||
      claim.conversation_id !== thread.id ||
      claim.clinic_id !== thread.clinic_id ||
      claim.channel !== thread.channel
    )
      return null;
    if (thread.channel === 'whatsapp') {
      const entry = whatsappEntry(claim, message, thread);
      if (!entry || !entry.quickReply) return entry ? { entry } : null;
      const binding = { clinicId: thread.clinic_id, phoneId: entry.accountId, wabaId: entry.wabaId };
      const campaign = await campaigns.resolveCampaignReply({ db, message, conversation: thread, binding, transaction });
      return campaign?.commercial && !campaign.excluded ? { entry, campaign } : null;
    }
    if (
      !['instagram', 'messenger'].includes(thread.channel) ||
      !/^[a-f0-9]{64}$/.test(claim.provider_message_id || '')
    )
      return null;
    const entry = await readSocial(claim.provider_message_id, thread.clinic_id, transaction);
    if (
      !entry ||
      entry.source !== 'new' ||
      entry.echo !== false ||
      !['dm', 'comment'].includes(entry.type) ||
      (entry.channel === 'messenger' && entry.type !== 'dm') ||
      entry.messageId !== message.id ||
      entry.conversationId !== thread.id ||
      entry.senderId !== thread.contact_id ||
      entry.channel !== thread.channel ||
      entry.accountId !== thread.social_account_id ||
      message.metadata?.providerId !== entry.eventId ||
      eventKey(entry) !== claim.provider_message_id
    )
      return null;
    const receipt = await db.SocialInboxReceipt.findByPk(claim.provider_message_id, {
      attributes: ['route'],
      transaction,
    });
    const route = await resolveRoute(db, entry, transaction);
    return route?.clinicId === thread.clinic_id && routes.sameRoute(receipt?.route, route) ? { entry } : null;
  }
  async function checkCampaignWeb({ entry, thread, message, transaction }) {
    if (entry.channel !== 'whatsapp' || entry.ad || entry.quickReply || !webWhatsapp.webReference(message)) return null;
    const receipt = await resolveWebReceipt({
      models: db, message, clinicId: Number(thread.clinic_id), occurredAt: entry.at, transaction,
    });
    const selection = await selectWebCampaign({ models: db, thread, receipt, transaction });
    return selection ? { receipt, selection } : null;
  }

  async function enqueue({ claim, message, conversation }) {
    const clinicId = conversation.clinic_id,
      channel = family(conversation.channel);
    let flow = await config.current(db, clinicId, channel);
    if (!flow?.is_active && (channel !== 'whatsapp' || !webWhatsapp.webReference(message))) return { pending: false };
    const verifiedInput = await verified(claim, message, conversation);
    if (!verifiedInput) return { pending: false };
    const key = claimKey(clinicId, message.id);
    const marker = message.metadata?.inboundLeadCapture;
    if (marker?.key === key)
      return {
        pending: false,
        execution_id: marker.executionId,
        lead_id: marker.leadId,
        origin: marker.origin,
        campaign_id: marker.campaignId,
      };
    const campaignWeb = !config.effective(flow, verifiedInput.entry.at);
    if (campaignWeb) {
      const source = await checkCampaignWeb({ entry: verifiedInput.entry, thread: conversation, message });
      if (!source) return { pending: false };
      flow = await config.ensureCampaignWeb(db, clinicId, source.selection.actorId);
      if (!flow?.is_active || flow.trigger_config?.campaign_web !== true || (flow.group_id || null) !== source.selection.groupId) {
        return { pending: false };
      }
    }
    const started = await enqueueInboundExecution({
      db,
      createExecution,
      enqueueJob,
      flow,
      clinicId,
      messageId: message.id,
      idempotencyKey: key,
      entryNodeId: flow.entry_node_id,
      origin: 'inbound_lead_capture',
      context: {
        trigger: {
          type: 'mensaje_recibido',
          data: { claim_id: claim.id, conversation_id: conversation.id, message_id: message.id, channel,
            ...(campaignWeb ? { campaign_web: true } : {}) },
        },
        outputs: {},
      },
    });
    if (!started.execution_id) return { pending: false, reason: started.reason };
    const execution = await db.FlowExecutionV2.findByPk(started.execution_id, { attributes: ['status'] });
    const pending = ['running', 'waiting'].includes(execution?.status);
    if (pending) return { pending: true, execution_id: started.execution_id };
    const fresh = await db.Message.findByPk(message.id, { attributes: ['metadata'] });
    const result = fresh?.metadata?.inboundLeadCapture;
    return {
      pending: false,
      execution_id: started.execution_id,
      lead_id: result?.leadId,
      origin: result?.origin,
      campaign_id: result?.campaignId,
      reason: result?.reason || execution?.status,
    };
  }
  async function identify(execution, transaction) {
    const data = execution?.context?.trigger?.data,
      clinicId = execution?.clinic_id;
    const campaignWeb = data?.campaign_web === true;
    if (
      !data ||
      !config.CHANNELS.includes(data.channel) ||
      (campaignWeb && data.channel !== 'whatsapp') ||
      execution.idempotency_key !== claimKey(clinicId, data.message_id) ||
      execution.trigger_type !== 'mensaje_recibido' ||
      execution.trigger_entity_id !== data.message_id
    )
      return null;
    const options = transaction ? { transaction, lock: transaction.LOCK.UPDATE } : {};
    // The same lock used when publishing the clinical policy serializes a disable with the final write.
    if (transaction) await db.Clinica.findByPk(clinicId, { attributes: ['id_clinica'], ...options });
    const flow = await config.current(db, clinicId, data.channel, transaction, campaignWeb);
    if (
      !flow?.is_active ||
      flow.id !== execution.template_version_id ||
      (flow.group_id || null) !== (execution.group_id || null) ||
      flow.trigger_config.channel !== data.channel ||
      (flow.trigger_config.campaign_web === true) !== campaignWeb
    )
      return null;
    const thread = await db.Conversation.findByPk(data.conversation_id, options);
    const message = await db.Message.findByPk(data.message_id, options);
    const claim = await db.AutomationInboundMessageClaim.findByPk(data.claim_id, { transaction });
    if (!thread || thread.clinic_id !== clinicId || family(thread.channel) !== data.channel) return null;
    const verifiedInput = await verified(claim, message, thread, transaction);
    if (!verifiedInput) return null;
    if (campaignWeb) {
      const source = await checkCampaignWeb({ entry: verifiedInput.entry, thread, message, transaction });
      return source && source.selection.groupId === (flow.group_id || null)
        ? { ...verifiedInput, thread, message, flow, webReceipt: source.receipt } : null;
    }
    if (!config.effective(flow, verifiedInput.entry.at)) return null;
    return { ...verifiedInput, thread, message, flow };
  }
  async function optedOut({ entry, thread }, transaction) {
    const whatsapp = entry.channel === 'whatsapp',
      contactPhone = whatsapp ? phone(thread.contact_id) : null;
    if (restrictions && (thread.patient_id || contactPhone)) {
      const active = await restrictions(
        { clinicIds: [thread.clinic_id], patientId: thread.patient_id, phone: contactPhone },
        transaction,
      );
      if (active.marketing_opt_out || (whatsapp && active.whatsapp_channel_opt_out)) return true;
    }
    return !!(await db.Message.findOne({
      where: {
        conversation_id: thread.id,
        [db.Sequelize.Op.or]: [
          { 'metadata.socialContactOptOut': true },
          { 'metadata.inboundLeadCapture.decision.kind': 'opt_out' },
          { 'metadata.socialLead.decision.kind': 'opt_out' },
        ],
      },
      attributes: ['id'],
      transaction,
    }));
  }
  async function run(execution) {
    const input = await identify(execution);
    if (!input) return { reason: 'capture_not_eligible' };
    const { entry } = input,
      key = execution.idempotency_key;
    const prior = input.message.metadata?.inboundLeadCapture;
    if (prior?.key === key) return prior;
    // A retry must never pay for a second interpretation or act on two conflicting decisions.
    // Reserve just this message and release the database connection before inference.
    const token = randomUUID();
    const reserved = await db.sequelize.transaction(async (transaction) => {
      const message = await db.Message.findByPk(input.message.id, { transaction, lock: transaction.LOCK.UPDATE });
      const record = message.metadata?.inboundLeadCapture;
      if (record?.key === key && record.reason) return { record };
      const reservation = message.metadata?.inboundLeadCaptureClassification;
      if (reservation?.key === key && reservation.templateId === execution.template_version_id) {
        if (reservation.decision) return { decision: reservation.decision };
        if (Date.parse(reservation.until) > Date.now()) return { waiting: reservation.until };
        // The original caller may already have dispatched inference before it crashed.
        // Do not infer again when its result is unknowable.
        if (!classifierErrors.has(reservation.failureCode))
          return { decision: { kind: 'review', privateRequested: false, reason: 'classifier_result_unknown' } };
      }
      const until = new Date(Date.now() + 120000).toISOString();
      await message.update(
        {
          metadata: {
            ...message.metadata,
            inboundLeadCaptureClassification: {
              key,
              templateId: execution.template_version_id,
              executionId: execution.id,
              token,
              until,
            },
          },
        },
        { transaction },
      );
      return {};
    });
    if (reserved.record) return reserved.record;
    if (reserved.waiting) return { pending: true, waitUntil: reserved.waiting };
    let decision = reserved.decision;
    if (!decision) {
      const stopped = explicitOptOut(entry.text) || await optedOut(input);
      const existingVisit = !stopped && await require('./inboundAppointmentContext.service').concernsExistingVisit(db, input.thread, entry);
      decision = decisions.simpleDecision(entry, stopped, existingVisit);
      if (!decision && entry.channel === 'whatsapp' && !entry.ad && !input.message.metadata?.context?.id
          && reactivation.asksToBookAgain(entry.text)) {
        const discarded = await reactivation.findDiscardedThreadLead(db, input.thread);
        if (discarded) decision = { kind: 'interest', privateRequested: false, reactivationLeadId: Number(discarded.id) };
      }
      if (!decision) {
        try {
          decision = await decisions.classifyDecision(entry, {
            clinicId: execution.clinic_id,
            groupId: execution.group_id,
            reportFailure: true,
            beforeDispatch: async () => {
              const active = await identify(execution);
              return !!active && !(await optedOut(active));
            },
          }, classify);
        } catch (error) {
          const failureCode = classifierErrors.has(error?.code) ? error.code : 'inbound_capture_classifier_unavailable';
          await db.sequelize.transaction(async transaction => {
            const message = await db.Message.findByPk(input.message.id, {transaction, lock: transaction.LOCK.UPDATE});
            const current = message.metadata?.inboundLeadCaptureClassification;
            if (current?.token === token && !current.decision)
              await message.update({metadata: {...message.metadata, inboundLeadCaptureClassification:
                {key, templateId: execution.template_version_id, executionId: execution.id, failureCode}}}, {transaction});
          });
          throw Object.assign(Error(failureCode), {code: failureCode});
        }
      }
      await db.sequelize.transaction(async (transaction) => {
        const message = await db.Message.findByPk(input.message.id, {
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        const reservation = message.metadata?.inboundLeadCaptureClassification;
        if (reservation?.token === token)
          await message.update(
            { metadata: { ...message.metadata, inboundLeadCaptureClassification: { ...reservation, decision } } },
            { transaction },
          );
      });
    }
    return db.sequelize.transaction(async (transaction) => {
      const checked = await identify(execution, transaction);
      if (!checked) return { reason: 'capture_not_eligible' };
      const { thread, message, flow } = checked,
        clinicId = thread.clinic_id;
      const prior = message.metadata?.inboundLeadCapture;
      if (prior?.key === key) return prior;
      const whatsapp = entry.channel === 'whatsapp';
      const binding = { clinicId, phoneId: entry.accountId, wabaId: entry.wabaId };
      const webReceipt = whatsapp && !entry.ad && !entry.quickReply && decision.kind === 'interest'
        && webWhatsapp.webReference(message)
        ? checked.webReceipt || await resolveWebReceipt({ models: db, message, clinicId: Number(clinicId),
          occurredAt: entry.at, transaction }) : null;
      const campaign = checked.campaign || (whatsapp && !decision.reactivationLeadId && !webReceipt?.campaign && !checked.webReceipt
        ? await campaigns.resolveCampaignReply({ db, message, conversation: thread, binding, transaction })
        : null);
      if (campaign?.commercial && !campaign.excluded && decisions.eligibleChoice(decision, entry.text, campaign.offerText)
          && await campaigns.hasSelectionContext({ db, message, campaign, transaction }))
        decision = decisions.selectedDecision();
      const record = {
        key,
        executionId: execution.id,
        decision,
        origin: campaign?.commercial ? 'whatsapp_campaign' : whatsapp ? 'whatsapp' : entry.channel,
        campaignId: campaign?.campaignId || null,
        leadId: null,
      };
      const directPhone = whatsapp ? phone(thread.contact_id) : null;
      let reason = decision.reason || (decision.kind === 'review' ? 'intent_ambiguous' : decision.kind);
      if (reason === 'intent_ambiguous' && whatsapp && !campaign && formResponses.asksAboutFormTreatment(entry.text) &&
          await formResponses.recent(db, thread, { ...entry, messageId: message.id }, transaction))
        reason = 'existing_form_conversation';
      if (
        ['interest', 'intent_ambiguous'].includes(reason) && campaign &&
        (campaign.excluded ||
          (!campaign.legacyEnabled &&
            campaign.policy !== 'enabled' &&
            campaign.sentAt < Date.parse(flow.trigger_config.effective_from)))
      )
        reason = campaign.reason || 'campaign_excluded';
      if (reason === 'interest' && (await optedOut(checked, transaction))) reason = 'marketing_opt_out';
      if (decision.reactivationLeadId && decision.reactivationLeadId !== Number(thread.lead_id)) reason = 'lead_link_requires_review';
      if (reason === 'interest') {
        let lead,
          created = false;
        if (campaign) {
          const result = await campaigns.attributeCampaignInfoReply({
            db,
            message,
            conversation: thread,
            binding,
            transaction,
            match: campaign,
            captureFrom: Date.parse(flow.trigger_config.effective_from),
            verifiedInterest: true,
          });
          lead = result?.lead;
          created = !!lead && !result.duplicate;
        } else if (thread.lead_id) {
          lead = await db.LeadIntake.findOne({
            where: { id: thread.lead_id, clinica_id: clinicId, archived_at: null },
            transaction,
          });
        } else {
          const source = whatsapp ? 'quickchat_whatsapp' : 'quickchat_social';
          [lead, created] = await db.LeadIntake.findOrCreate({
            where: {
              external_source: source,
              external_id: digest(source, clinicId, entry.channel, entry.accountId, entry.senderId),
            },
            defaults: {
              clinica_id: clinicId,
              grupo_clinica_id: flow.group_id,
              channel: entry.ad ? 'paid' : 'unknown',
              status_lead: 'nuevo',
              es_paciente: !!thread.patient_id,
              ...(entry.ad ? { source: 'meta_ads' } : whatsapp ? { source: 'whatsapp' } : {}),
              source_detail: whatsapp ? 'whatsapp_dm' : `${entry.channel}_${entry.type}`,
              nombre: (entry.alias || thread.social_alias)?.slice(0, 128) || null,
              telefono: directPhone,
              phone_hash: directPhone ? createHash('sha256').update(directPhone).digest('hex') : null,
              ...webReceipt?.fields,
            },
            transaction,
          });
          if (lead.archived_at || lead.clinica_id !== clinicId) lead = null;
          if (lead) await thread.update({ lead_id: lead.id }, { transaction });
          if (lead && created) {
            const ownerId = !entry.ad && resolveDirectOwner ? await resolveDirectOwner(clinicId, transaction) : null;
            if (ownerId) await lead.update({ asignado_a: ownerId }, { transaction });
            await db.LeadAttributionAudit.create(
              {
                lead_intake_id: lead.id,
                raw_payload: { message_id: message.id },
                attribution_steps: {
                  ...(webReceipt ? { ...webWhatsapp.receiptAttribution(webReceipt),
                    ...receivedWhatsappGoogleReceipt(lead, webReceipt),
                    ...(webReceipt.identity ? { advertising_identity: webReceipt.identity } : {}) } : {}),
                  inbound_capture: {
                    channel: entry.channel,
                    kind: entry.type,
                    conversation_id: thread.id,
                    execution_id: execution.id,
                    ...(ownerId ? { clinic_id: clinicId, director_user_id: ownerId, lead_id: lead.id } : {}),
                  },
                },
              },
              { transaction },
            );
          }
        }
        if (whatsapp && lead?.status_lead === 'descartado') {
          const reopened = await reactivation.reopenDiscardedThreadLead({ db, thread, message, leadId: lead.id,
            executionId: execution.id, at: checked.entry.at, transaction });
          lead = reopened?.lead || null;
          if (reopened && notifyReactivatedLead) {
            transaction.afterCommit(() => notifyReactivatedLead(lead, reopened.followupId));
          }
        }
        record.leadId = lead?.id || null;
        if (!lead) reason = 'lead_link_requires_review';
        else record.outcome = created ? 'created' : 'linked';
        if (lead && webReceipt && !campaign) {
          if (created && webReceipt.fields.consentimiento_canal && workspaceSignalWorkerEnabled('google_ads')) {
            const plan = await webSignals.prepareWebSignals({ models: db, lead, recordId: webReceipt.recordId,
              eventName: 'Contact', googleContactEvent: 'whatsapp_received', transaction });
            await webSignals.persistWebSignalJobs(lead, plan, { transaction });
          }
          if (!created) {
            // Prove reception for this message without reattributing the open lead.
            await db.LeadAttributionAudit.create({
              lead_intake_id: lead.id,
              raw_payload: { message_id: message.id },
              attribution_steps: webWhatsapp.receiptAttribution(webReceipt),
            }, { transaction });
          }
          await db.WhatsAppWebOrigin.update({
            used_at: new Date(entry.at), used_message_id: message.id, used_conversation_id: thread.id,
          }, { where: { id: webReceipt.originId, clinic_id: clinicId, used_at: null }, transaction });
        }
        if (created && publishLead) transaction.afterCommit(() => publishLead({ lead }));
      }
      record.reason = reason;
      if (!record.outcome) record.outcome = ['intent_ambiguous', 'mixed_appointment_interest', 'lead_link_requires_review',
        'attribution_ambiguous', 'classifier_result_unknown'].includes(reason) ? 'review' : 'discarded';
      const metadata = { ...message.metadata, inboundLeadCapture: record };
      delete metadata.inboundLeadCaptureClassification;
      await message.update({ metadata }, { transaction });
      if (notifyConversation) transaction.afterCommit(() =>
        notifyConversation(clinicId, {id: message.id, conversation_id: thread.id}));
      return record;
    });
  }
  return { enqueue, run };
}
let instance;
function current() {
  return (instance ||= create({
    db: require('../../models'),
    readSocial: (...args) =>
      require('./socialInbox.service')
        .service()
        .readEntry(...args),
    createExecution: require('../lib/automation-runtime-stop').createExecution,
    enqueueJob: require('./jobRequests.service').enqueueUniqueJobRequest,
    notifyConversation: (clinicId, packet) =>
      require('./socket.service').emit('message:refresh', packet, [`clinic:${clinicId}`]),
    notifyReactivatedLead: (lead, followupId) =>
      require('./leadCreatedRealtime.service').publishLeadCreated({ lead, followupId }),
    resolveDirectOwner: async (clinicId, transaction) => {
      const { destination, ids } = await require('./leadAssistantHandoff.service').recipients(require('../../models'), clinicId, transaction);
      if (!['patient_director', 'designated_staff'].includes(destination) || ids.length !== 1) return null;
      const allowed = await require('../lib/access-policy').canUserAccessFeature({
        actorId: ids[0], clinicId, featureKey: 'leads.manage', transaction,
      });
      return allowed ? ids[0] : null;
    },
    restrictions: require('./marketingOptOut.service').getActiveContactRestrictionsForPatient,
    publishLead: require('./leadCreatedRealtime.service').publishLeadCreated,
  }));
}
module.exports = {
  create,
  enqueueWhatsapp: (args) => current().enqueue(args),
  enqueueSocial: (args) => current().enqueue(args),
  run: (e) => current().run(e),
};

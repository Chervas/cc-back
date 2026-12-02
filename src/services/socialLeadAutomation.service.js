'use strict';

const { randomUUID } = require('node:crypto');
const { digest, eventKey } = require('./socialInboxEvents');
const routes = require('./socialInboxRoute.service');
const { explicitOptOut, assistantCommercialText, asksForCommercialInformation } = require('./socialLeadInterestClassification.service');
const { windowCheck } = require('./socialInbox.service');
const { enqueueInboundExecution } = require('./leadAssistantExecution.service');
const forms = require('./leadAutoReplyFormPolicy.service');

const { acceptsOrigin } = require('./leadAssistantOrigin.service');
const replyInput = require('./leadAssistantTurnInput.service');
const { clinicalManagement } = require('./leadAssistantRequest.service');

const source = 'quickchat_social';
const allowed = new Set(['instagram_dm', 'instagram_comment', 'messenger_dm']);
const inputKey = (entry) => [entry.channel, entry.type].join('_');
const owned = (entry, conversation) =>
  entry.source === 'new' &&
  entry.echo === false &&
  allowed.has(inputKey(entry)) &&
  entry.channel === conversation.channel &&
  entry.accountId === conversation.social_account_id &&
  entry.senderId === conversation.contact_id;

function create({
  db,
  social,
  dispatch,
  createExecution,
  enqueueJob,
  classify,
  publishLead,
  notifyConversation,
  checkPatientRestrictions,
  analyzeAssistant = args => require('./aiOrchestrator.service').analyzeStructured(args),
  resolve = routes.resolveRoute,
}) {
  async function plan(conversation, entry, transaction, pending) {
    const clinicId = conversation.clinic_id;
    const flow = await db.AutomationFlowTemplateV2.findOne({
      where: {
        clinic_id: clinicId,
        template_key: 'lead_auto_reply_system__clinic_' + clinicId,
        published_at: { [db.Sequelize.Op.ne]: null },
      },
      order: [
        ['version', 'DESC'],
        ['id', 'DESC'],
      ],
      transaction,
    });
    const config = flow?.trigger_config;
    const rule = config?.social_entries?.[inputKey(entry)];
    if (
      !flow || (!flow.is_active && !pending?.preview) ||
      flow.is_system ||
      config?.managed_feature !== 'lead_auto_reply' ||
      !config.configured ||
      !rule ||
      !allowed.has(inputKey(entry)) ||
      (pending ? flow.id !== pending.flowId || config.response_scope !== 'commercial' :
        new Date(flow.published_at).getTime() > Date.parse(entry.at))
    )
      return null;
    if (
      rule.action !== 'notify' &&
      !(rule.action === 'assistant' && entry.channel === 'instagram' && Number.isSafeInteger(rule.version) && rule.version > 0 &&
        ['leads','all'].includes(rule.audience)) &&
      !(
        rule.action === 'message' &&
        entry.channel === 'instagram' &&
        typeof rule.text === 'string' &&
        rule.text.trim() &&
        rule.text.length <= 1000
      )
    )
      return null;
    if (rule.action === 'message' && rule.audience && await require('./leadAssistantBooking.service').excludedPatient(db,rule,conversation,entry.messageId,transaction)) return null;
    if ((rule.action === 'assistant' || (rule.action === 'message' && rule.origins)) && !await acceptsOrigin(db, rule, conversation, entry, transaction, flow.id)) return null;
    return { flow, rule };
  }

  async function selectedByBatch(batchId, thread, entry, transaction) {
    if (!batchId || !thread.lead_id) return null;
    const job = await db.JobRequest.findByPk(batchId, {
      attributes: ['type', 'payload', 'requested_by', 'requested_by_role'], raw: true, transaction,
    });
    const payload = job?.payload;
    if (job?.type !== 'lead_auto_reply_backfill' || job.requested_by_role !== 'user' || !job.requested_by ||
        payload?.clinic_id !== thread.clinic_id || payload?.social_replies?.[thread.lead_id] !== eventKey(entry) ||
        !payload?.lead_ids?.includes(thread.lead_id)) return null;
    const lead = await db.LeadIntake.findOne({
      where: { id: thread.lead_id, clinica_id: thread.clinic_id, archived_at: null },
      attributes: forms.FORM_ATTRIBUTES, raw: true, transaction,
    });
    if (!lead || forms.isCall(lead) || await forms.hasNearbyCall(db, lead, transaction)) return null;
    return { flowId: payload.flow_id, batchId };
  }

  async function pendingCandidate(thread, flowId) {
    const message = await db.Message.findOne({
      where: { conversation_id: thread.id, direction: 'inbound' }, order: [['id', 'DESC']], raw: true,
    });
    const metadata = message?.metadata;
    const event = metadata?.social;
    const decision = metadata?.inboundLeadCapture?.decision;
    if (!event || event.channel !== 'instagram' || !owned(event, thread) || metadata.socialLead ||
        metadata.socialContactOptOut || decision?.kind !== 'interest' || !assistantCommercialText(event.text) ||
        !(decision.privateRequested || (event.type === 'comment' && asksForCommercialInformation(event.text))) ||
        !windowCheck(thread, event.type === 'comment' ? message : null, Date.now(),
          event.type === 'dm' ? await require('./instagramMessagingWindow.service').dmDeadline(db, thread, Date.now()) : undefined).available) return null;
    if (await db.Message.count({ where: {
      conversation_id: thread.id, direction: 'outbound', id: { [db.Sequelize.Op.gt]: message.id },
      status: { [db.Sequelize.Op.ne]: 'failed' },
    } })) return null;
    if (await db.LeadAssistantSession.count({ where: {
      conversation_id: thread.id, clinic_id: thread.clinic_id, state: ['human', 'operator', 'unassigned'],
    } })) return null;
    if (thread.patient_id && (await checkPatientRestrictions({
      clinicIds: [thread.clinic_id], patientId: thread.patient_id,
    })).marketing_opt_out) return null;
    const key = eventKey(event);
    const entry = await social.readEntry(key, thread.clinic_id);
    if (!entry || entry.messageId !== message.id || entry.conversationId !== thread.id || eventKey(entry) !== key) return null;
    const eligible = await plan(thread, entry, undefined, { flowId, preview: true });
    if (!eligible || !['assistant', 'message'].includes(eligible.rule.action) ||
        await require('./leadAssistantBooking.service').excludedPatient(db, {
          ...eligible.rule, templateId: eligible.flow.id,
        }, thread, message.id)) return null;
    const receipt = await db.SocialInboxReceipt.findByPk(key, { attributes: ['route'] });
    const route = await resolve(db, entry);
    return route?.clinicId === thread.clinic_id && routes.sameRoute(receipt?.route, route)
      ? { key, type: inputKey(entry), entry } : null;
  }

  async function startPending({ lead, key, batchId, nextRunAt }) {
    const entry = await social.readEntry(key, lead.clinica_id);
    const thread = entry && await db.Conversation.findOne({
      where: { id: entry.conversationId, clinic_id: lead.clinica_id, lead_id: lead.id, channel: 'instagram' },
    });
    const pending = thread && await selectedByBatch(batchId, thread, entry);
    if (!pending || !owned(entry, thread) || (await pendingCandidate(thread, pending.flowId))?.key !== key) return null;
    const eligible = await plan(thread, entry, undefined, pending);
    if (!eligible) return null;
    return startExecution(eligible.flow, thread, entry, key, { pending, nextRunAt });
  }

  async function enqueue({ entry, receiptKey, conversation, message, transaction }) {
    if (!owned(entry, conversation) || receiptKey !== eventKey(entry)) return;
    if (explicitOptOut(entry.text)) {
      await message.update({ metadata: { ...message.metadata, socialContactOptOut: true } }, { transaction });
    }
    const eligible = await plan(conversation, { ...entry, messageId: message.id }, transaction);
    const capture=await require('./inboundLeadCaptureConfig.service').current(db,conversation.clinic_id,'social',transaction);
    if (!eligible && !require('./inboundLeadCaptureConfig.service').effective(capture,Date.parse(entry.at))) return;
    return dispatch(
      {
        inboundMessage: message,
        conversation,
        clinicId: conversation.clinic_id,
        channel: entry.channel,
        providerMessageId: receiptKey,
        socialTemplateId: eligible?.flow?.id,
      },
      { transaction },
    );
  }

  async function start({ claim, message, conversation }) {
    const key = claim.provider_message_id;
    const entry = await social.readEntry(key, conversation.clinic_id);
    if (
      !entry ||
      !owned(entry, conversation) ||
      entry.messageId !== message.id ||
      entry.conversationId !== conversation.id ||
      key !== eventKey(entry)
    )
      return { reason: 'unverified_social_entry' };
    const eligible = await plan(conversation, entry);
    if (!eligible || eligible.flow.id !== claim.metadata?.social_template_id)
      return { reason: 'social_entry_disabled' };
    return startExecution(eligible.flow, conversation, entry, key);
  }

  function startExecution(flow, conversation, entry, key, { pending, nextRunAt } = {}) {
    return enqueueInboundExecution({
      db, createExecution, enqueueJob, flow, clinicId: conversation.clinic_id,
      messageId: entry.messageId, idempotencyKey: 'social_lead:' + key, entryNodeId: flow.entry_node_id,
      origin: 'social_lead_interest', nextRunAt, context: {
        trigger: {
          type: 'mensaje_recibido',
          data: {
            event_kind: 'social',
            social_receipt_key: key,
            clinic_id: conversation.clinic_id,
            conversation_id: conversation.id,
            message_id: entry.messageId,
            ...(pending ? { pending_batch_id: pending.batchId } : {}),
          },
        },
        conversation: { id: conversation.id, channel: entry.channel },
        outputs: {},
      },
    });
  }

  async function run(execution, assistantNode = false) {
    const data = execution?.context?.trigger?.data;
    const key = data?.social_receipt_key;
    if (
      !/^[a-f0-9]{64}$/.test(key) ||
      execution.idempotency_key !== 'social_lead:' + key ||
      execution.trigger_type !== 'mensaje_recibido' ||
      execution.trigger_entity_id !== data.message_id ||
      execution.clinic_id !== data.clinic_id
    )
      throw Error('social_lead_execution_scope');
    const clinicId = execution.clinic_id;
    const verified = await social.readEntry(key, clinicId);
    if (!verified) return { reason: 'social_entry_unavailable' };
    if (
      verified.messageId !== data.message_id ||
      verified.conversationId !== data.conversation_id ||
      eventKey(verified) !== key
    )
      throw Error('social_lead_entry_scope');
    const thread = await db.Conversation.findByPk(data.conversation_id);
    if (!thread || thread.clinic_id !== clinicId || !owned(verified, thread))
      throw Error('social_lead_thread_scope');
    let entry = assistantNode ? await replyInput.read(db, thread, verified) : verified;
    const current = async (transaction) => {
      const pending = data.pending_batch_id
        ? await selectedByBatch(data.pending_batch_id, thread, entry, transaction) : null;
      if (data.pending_batch_id && !pending) return null;
      const eligible = await plan(thread, entry, transaction, pending);
      if (!eligible || eligible.flow.id !== execution.template_version_id) return null;
      const running = await db.FlowExecutionV2.findOne({
        where: {
          id: execution.id,
          clinic_id: clinicId,
          template_version_id: eligible.flow.id,
          idempotency_key: 'social_lead:' + key,
          status: 'running',
        },
        attributes: ['id'],
        transaction,
      });
      if (!running) return null;
      const present = await social.readEntry(key, clinicId, transaction);
      if (!present || !owned(present, thread) || present.messageId !== entry.messageId || present.conversationId !== thread.id) {
        return null;
      }
      const receipt = await db.SocialInboxReceipt.findByPk(key, { attributes: ['route'], transaction });
      const route = await resolve(db, entry, transaction);
      return route?.clinicId === clinicId && routes.sameRoute(receipt?.route, route) ? eligible : null;
    };
    const selected = await current();
    if (!selected) return { reason: 'social_entry_disabled' };
    if (selected.rule.action === 'assistant' && !assistantNode) return {invoke_assistant:true};
    if (assistantNode && selected.rule.action !== 'assistant') return {reason:'assistant_rule_unavailable'};
    if (assistantNode && entry.type === 'dm' && clinicalManagement(entry.text)) {
      const active = await db.LeadAssistantSession.count({ where:{
        conversation_id:thread.id, state:'active', template_id:execution.template_version_id,
        publication_version:selected.rule.version,
      } });
      if (!active) return { reason:'clinic_request' };
      entry = { ...entry, patientManagement:true };
    }
    const initial = await db.Message.findByPk(entry.messageId);
    if (!initial || initial.conversation_id !== thread.id || initial.direction !== 'inbound')
      throw Error('social_lead_message_scope');
    const recordedDecision = initial.metadata?.socialLead?.decision;
    let decision = recordedDecision || (entry.patientManagement ? {kind:'interest',privateRequested:true} : initial.metadata?.inboundLeadCapture?.decision);
    // Capture can ignore a name or a phone number without ending an active appointment chat.
    if (!recordedDecision && (!decision || ['ignore','review'].includes(decision.kind)) && assistantNode && entry.type==='dm') {
      const calendar=require('./leadAssistantCalendar.service');
      if ((!explicitOptOut(entry.text) && (entry.earlierInterest || (assistantCommercialText(entry.text) && calendar.bookingRequest(entry.text)))) ||
        (await db.LeadAssistantSession.count({where:{conversation_id:thread.id,state:'active',template_id:execution.template_version_id}}) &&
          !explicitOptOut(entry.text))) decision={kind:'interest',privateRequested:true};
    }
    if (!decision && assistantNode && entry.type === 'dm' && assistantCommercialText(entry.text) &&
        /(?:foto|imagen|cartel|creatividad)\s+(?:de (?:la |esta |esa |la oferta )?(?:promo(?:ción)?|oferta)|de\s+[a-z]{1,8}\d+-\d+)/i.test(entry.text)) {
      decision = {kind:'interest',privateRequested:true};
    }
    if (!decision) {
      decision = await classify(entry, {
        clinicId,
        groupId: execution.group_id,
        beforeDispatch: async () => {
          if (!(await current())) throw Error('social_entry_disabled');
        },
      });
    }
    const saved = await db.sequelize.transaction(async (transaction) => {
      const eligible = await current(transaction);
      if (!eligible) return { reason: 'social_entry_disabled' };
      const lock = { transaction, lock: transaction.LOCK.UPDATE };
      const c = await db.Conversation.findByPk(thread.id, lock);
      const m = await db.Message.findByPk(entry.messageId, lock);
      if (
        !owned(entry, c) ||
        c.clinic_id !== clinicId ||
        m.conversation_id !== c.id ||
        m.metadata?.providerId !== entry.eventId
      )
        throw Error('social_lead_message_changed');
      const existing = m.metadata?.socialLead;
      if (existing) {
        if (existing.key !== key || existing.executionId !== execution.id)
          throw Error('social_lead_claim_conflict');
        return existing;
      }
      const record = { key, executionId: execution.id, decision, attemptId: randomUUID() };
      const capture = await require('./inboundLeadCaptureConfig.service').current(db, clinicId, 'social', transaction);
      const separate = assistantNode || eligible.rule.inbound_capture_separate === true || capture?.trigger_config?.managed_feature === 'inbound_lead_capture';
      if (separate) record.leadId = c.lead_id || null;
      if (!separate && decision.kind === 'interest') {
        let lead;
        let created = false;
        if (c.lead_id) {
          lead = await db.LeadIntake.findByPk(c.lead_id, lock);
        } else {
          [lead, created] = await db.LeadIntake.findOrCreate({
            where: {
              external_source: source,
              external_id: digest(source, clinicId, entry.channel, entry.accountId, entry.senderId),
            },
            defaults: {
              clinica_id: clinicId,
              grupo_clinica_id: eligible.flow.group_id || null,
              channel: entry.ad ? 'paid' : 'unknown',
              ...(entry.ad ? { source: 'meta_ads' } : {}),
              source_detail: inputKey(entry),
              status_lead: 'nuevo',
              nombre: (entry.alias || c.social_alias)?.slice(0, 128) || null,
              es_paciente: !!c.patient_id,
            },
            transaction,
          });
        }
        if (!lead || lead.clinica_id !== clinicId || lead.archived_at)
          record.reason = 'lead_link_requires_review';
        else {
          record.leadId = lead.id;
          if (!c.lead_id) {
            await c.update({ lead_id: lead.id }, { transaction });
            transaction.afterCommit(() => notifyConversation(clinicId, { id: m.id, conversation_id: c.id }));
          }
          if (created) {
            await db.LeadAttributionAudit.create(
              {
                lead_intake_id: lead.id,
                raw_payload: { receipt_key: key },
                attribution_steps: {
                  social_interest: {
                    channel: entry.channel,
                    source: entry.type,
                    conversation_id: c.id,
                    message_id: m.id,
                    post_id: entry.postId || null,
                  },
                },
              },
              { transaction },
            );
            transaction.afterCommit(() => publishLead({ lead }));
          }
        }
      }
      await m.update({ metadata: { ...m.metadata, socialLead: record } }, { transaction });
      return record;
    });
    if (saved.reason === 'social_entry_disabled') return { reason: saved.reason };
    const output = { lead_id: saved.leadId || null, reason: saved.reason || saved.decision.kind };
    if (assistantNode && (saved.reason || saved.decision.kind === 'opt_out' ||
        (!entry.patientManagement && await require('./leadAssistantBooking.service').excludedPatient(db,{...selected.rule,templateId:selected.flow.id},thread,entry.messageId)))) return output;
    if (saved.decision.kind === 'ignore' ||
        (selected.flow.trigger_config.response_scope === 'commercial' && saved.decision.kind !== 'interest')) return output;
    if (!assistantNode && (saved.reason || saved.decision.kind !== 'interest')) return { ...output, attention: true };
    const active = await current();
    if (!active) return { ...output, reason: 'social_entry_disabled' };
    const directQuestion = entry.type === 'comment' && saved.decision.kind === 'interest' &&
      asksForCommercialInformation(entry.text);
    if (active.rule.action === 'notify' || (!saved.decision.privateRequested && !directQuestion && !(assistantNode && entry.type === 'dm')))
      return { ...output, attention: true };
    async function blockReason(transaction) {
      if (!(await current(transaction))) return 'automation_inactive';
      const c = await db.Conversation.findByPk(thread.id, { transaction });
      if (!c || c.clinic_id !== clinicId || !owned(entry, c) || ((!assistantNode || saved.leadId) && c.lead_id !== saved.leadId) ||
          (assistantNode && !entry.patientManagement && await require('./leadAssistantBooking.service').excludedPatient(db,{...active.rule,templateId:active.flow.id},c,entry.messageId,transaction)))
        return 'account_changed';
      if (
        c.patient_id &&
        (await checkPatientRestrictions({ clinicIds: [clinicId], patientId: c.patient_id }, transaction))
          .marketing_opt_out
      )
        return 'marketing_opt_out';
      const superseded = await db.Message.findOne({
        where: {
          conversation_id: c.id,
          [db.Sequelize.Op.or]: [
            { 'metadata.socialContactOptOut': true },
            { 'metadata.socialLead.decision.kind': 'opt_out' },
            { direction: 'inbound', id: { [db.Sequelize.Op.gt]: entry.messageId } },
          ],
        },
        attributes: ['metadata'],
        transaction,
      });
      if (superseded)
        return superseded.metadata?.socialContactOptOut || superseded.metadata?.socialLead?.decision?.kind === 'opt_out'
          ? 'marketing_opt_out'
          : 'newer_inbound';
      // A scheduled first response yields to a human takeover before any provider call.
      if (data.pending_batch_id && await db.LeadAssistantSession.count({ where: {
        conversation_id: c.id, clinic_id: clinicId, state: ['human', 'operator', 'unassigned'],
      }, transaction })) return 'human_takeover';
      if (assistantNode) {
        const jsonText = path => db.sequelize.fn('COALESCE', db.sequelize.fn('JSON_UNQUOTE',
          db.sequelize.fn('JSON_EXTRACT', db.sequelize.col('metadata'), db.sequelize.literal(db.sequelize.escape(path)))), '');
        const otherReply = await db.Message.findOne({where:{
          conversation_id:c.id, direction:'outbound', id:{[db.Sequelize.Op.gt]:entry.messageId},
          status:{[db.Sequelize.Op.ne]:'failed'}, [db.Sequelize.Op.or]:[
            db.sequelize.where(jsonText('$.execution_id'),{[db.Sequelize.Op.ne]:String(execution.id)}),
            db.sequelize.where(jsonText('$.source'),{[db.Sequelize.Op.ne]:'automations_v2'}),
          ],
        }, attributes:['id'],transaction});
        return otherReply ? 'already_replied' : null;
      }
      const prior = await db.Message.findOne({
        where: {
          conversation_id: c.id,
          direction: 'outbound',
          id: { [db.Sequelize.Op.gt]: entry.messageId },
          status: { [db.Sequelize.Op.ne]: 'failed' },
        },
        attributes: ['metadata'],
        order: [['id', 'DESC']],
        transaction,
      });
      return prior && prior.metadata?.socialAttempt !== saved.attemptId ? 'already_replied' : null;
    }
    if (assistantNode) {
      const result = await require('./leadAssistantTurn.service').attend({
        db, social, execution, entry, thread, saved, rule:active.rule, initial, blockReason, analyze:analyzeAssistant,
      });
      return { ...output, ...result };
    }
    const commentId = entry.type === 'comment' ? entry.messageId : null;
    const available = await social.availability(thread, commentId ? [initial] : []);
    const gate = commentId ? available.comments[commentId] : available.dm;
    // A replay reconciles the existing attempt even when the private reply has already been reserved.
    if (
      !gate?.available &&
      !(await db.SocialInboxReceipt.findByPk(digest('attempt', saved.attemptId), { attributes: ['key'] }))
    ) {
      return { ...output, reason: gate?.reason || 'reply_unavailable', attention: true };
    }
    const result = await social.reply(
      thread,
      {
        actorId: execution.created_by,
        text: active.rule.text,
        attemptId: saved.attemptId,
        commentMessageId: commentId,
      },
      { executionId: execution.id, blockReason },
    );
    return {
      ...output,
      outcome: result.outcome,
      reason: result.reason || 'interest',
      attention: result.outcome !== 'sent',
    };
  }

  return { enqueue, start, run, pendingCandidate, startPending };
}

let singleton;
function service() {
  return (singleton ||= create({
    db: require('../../models'),
    social: require('./socialInbox.service').service(),
    dispatch: (...args) => require('./automationInboundMessage.service').enqueueInboundDispatch(...args),
    createExecution: require('../lib/automation-runtime-stop').createExecution,
    enqueueJob: require('./jobRequests.service').enqueueUniqueJobRequest,
    classify: (...args) => require('./socialLeadInterestClassification.service').classifyInterest(...args),
    publishLead: require('./leadCreatedRealtime.service').publishLeadCreated,
    notifyConversation: (clinicId, packet) =>
      require('./socket.service').emit('message:refresh', packet, [`clinic:${clinicId}`]),
    checkPatientRestrictions: require('./marketingOptOut.service').getActiveContactRestrictionsForPatient,
  }));
}
module.exports = {
  create,
  enqueue: (e) => service().enqueue(e),
  start: (e) => service().start(e),
  run: (e, assistantNode) => service().run(e, assistantNode),
  pendingCandidate: (thread, flowId) => service().pendingCandidate(thread, flowId),
  startPending: (e) => service().startPending(e),
};

'use strict';

const { randomUUID } = require('node:crypto');
const { commercialOffer, exchangeContext, postReference, respondToLead } = require('./leadAssistantConversation.service');
const { areaByName } = require('./leadAssistantConversationPolicy.service');
const idleReminder = require('./leadAssistantIdleReminder.service');
const {eligibleReminder} = require('./leadAssistantBookingInvitation.service');
const { handoff, refreshAfterCommit, humanReplyBoundary } = require('./leadAssistantHandoff.service');
const processing = require('./leadAssistantProcessing.service');
const input = require('./leadAssistantTurnInput.service');

async function attend({
  db,
  social,
  execution,
  entry,
  thread,
  saved,
  rule,
  initial,
  blockReason,
  analyze,
  bookingOptions,
  recordHandoff = (scope, prepareReply, destination) => handoff(db, scope, { prepareReply, destination }),
}) {
  const scope = {
    clinicId: thread.clinic_id,
    conversationId: thread.id,
    messageId: entry.messageId,
    templateId: execution.template_version_id,
    version: rule.version,
  };
  const stopped = (reason) => ({ reason, attention: false });
  const { excludedPatient } = require('./leadAssistantBooking.service');
  const bookingRule = {...rule,action:'assistant',templateId:scope.templateId};
  if (!entry.patientManagement && await excludedPatient(db, bookingRule, thread, entry.messageId)) return stopped('assistant_audience_excluded');
  const publication = await db.LeadAssistantPublication.findOne({
    where: { clinic_id: scope.clinicId, version: scope.version },
    attributes: ['fields'],
    raw: true,
  });
  if (!publication) return stopped('assistant_version_unavailable');
  const clinic = await db.Clinica.findByPk(scope.clinicId, {
    attributes: ['nombre_clinica', 'configuracion'],
    raw: true,
  });
  const invalid = await blockReason();
  if (invalid) return stopped(invalid);
  // The conversation row serializes this session. Distinct new threads must not lock the same missing-key range.
  const lockTurn = await db.sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, async (transaction) => {
    const locked = { transaction, lock: transaction.LOCK.UPDATE };
    const c = await db.Conversation.findByPk(thread.id, locked);
    if (
      !c ||
      c.clinic_id !== scope.clinicId ||
      c.contact_id !== entry.senderId ||
      (entry.channel !== 'whatsapp' && c.social_account_id !== entry.accountId) ||
      c.channel !== entry.channel ||
      (!entry.patientManagement && await excludedPatient(db, bookingRule, c, entry.messageId, transaction)) ||
      (await blockReason(transaction))
    )
      return null;
    const message = await db.Message.findOne({
      where: { id: scope.messageId, conversation_id: c.id, direction: 'inbound' },
      ...locked,
    });
    if (
      !message ||
      (entry.channel === 'whatsapp' ? message.metadata?.assistantInbound : message.metadata?.socialLead)
        ?.executionId !== execution.id
    )
      return null;
    let session = await db.LeadAssistantSession.findByPk(c.id, locked);
    if (!session) {
      if (entry.patientManagement) return null;
      session = await db.LeadAssistantSession.create(
        {
          conversation_id: c.id,
          clinic_id: scope.clinicId,
          template_id: scope.templateId,
          publication_version: scope.version,
          origin_message_id: message.id,
          origin_input: entry.channel + '_' + entry.type,
          state: 'active',
          updated_at: new Date(),
        },
        { transaction }
      );
      refreshAfterCommit(transaction, c.clinic_id, c.id, message.id);
    }
    if (session.template_id !== scope.templateId || session.publication_version !== scope.version) return null;
    if (session.state !== 'active') {
      const receipt = message.metadata?.assistantHandoffReply;
      if (receipt && ['human', 'unassigned'].includes(session.state) && session.state === receipt.state &&
          receipt.executionId === execution.id && receipt.attemptId === saved.attemptId) return { receipt };
      return null;
    }
    const humanBoundary = await humanReplyBoundary(db, session, transaction);
    const humanMessage = await db.Message.findOne({
      where: {
        conversation_id: c.id,
        direction: 'outbound',
        message_type: { [db.Sequelize.Op.ne]: 'event' },
        id: { [db.Sequelize.Op.gt]: humanBoundary },
        status: { [db.Sequelize.Op.ne]: 'failed' },
        [db.Sequelize.Op.and]: [
          db.sequelize.where(
            db.sequelize.fn(
              'COALESCE',
              db.sequelize.fn(
                'JSON_UNQUOTE',
                db.sequelize.fn(
                  'JSON_EXTRACT',
                  db.sequelize.col('metadata'),
                  db.sequelize.literal("'$.source'")
                )
              ),
              ''
            ),
            { [db.Sequelize.Op.ne]: 'automations_v2' }
          ),
        ],
      },
      attributes: ['id','sender_id'], order: [['id','DESC']],
      transaction,
    });
    if (humanMessage) {
      const origin = await db.Message.findOne({where:{id:session.origin_message_id,conversation_id:c.id},transaction,lock:transaction.LOCK.UPDATE});
      if (origin && humanMessage.sender_id) await origin.update({metadata:{...origin.metadata,
        assistantOperator:{actorId:humanMessage.sender_id,at:new Date().toISOString()}}},{transaction});
      await session.update({ state: 'operator', updated_at: new Date() }, { transaction });
      refreshAfterCommit(transaction, c.clinic_id, c.id, message.id);
      return null;
    }
    const previous = await db.Message.findOne({
      where: {
        conversation_id: c.id,
        direction: 'inbound',
        id: { [db.Sequelize.Op.lt]: message.id, [db.Sequelize.Op.gte]: session.origin_message_id },
        'metadata.leadAssistantTurn.templateId': scope.templateId,
        'metadata.leadAssistantTurn.publicationVersion': scope.version,
      },
      attributes: ['id','metadata','content'],
      order: [['id', 'DESC']],
      transaction,
    });
    const timezone = require('../lib/availability-calendar').resolveClinicTimezone(clinic);
    const priorTurn = previous?.metadata?.leadAssistantTurn;
    let previousReply = priorTurn?.reminder?.state === 'sent' ? priorTurn.reminder.text : priorTurn?.answer?.reply || previous?.metadata?.assistantBooking?.reply;
    let correctedOffer;
    if (humanBoundary > session.origin_message_id && (!previous || previous.id < humanBoundary)) {
      const manual = await db.Message.findOne({where:{id:humanBoundary,conversation_id:c.id,direction:'outbound',message_type:'text',
        status:{[db.Sequelize.Op.in]:['delivered','read']}},attributes:['content'],raw:true,transaction});
      const priorBooking = previous?.metadata?.assistantBooking;
      const offeredSlots = priorBooking?.stage === 'offered' && priorBooking.slots?.length && manual?.content &&
        manual.content.includes(require('./leadAssistantCalendar.service').displayOptions(priorBooking.slots, timezone));
      if (manual?.content && (offeredSlots || require('./leadAssistantDialogue.service').acceptsOfferedTimes('sí', manual.content))) {
        // Recover only the documented offer and booking step. The operator's
        // message and contact details stay out of model history.
        const normalized = ' '+require('./leadAssistantCalendar.service').normalize(manual.content)+' ';
        const sections = require('./leadAssistantPromotionImages.service').offerSections(publication.fields.promotions);
        const names = require('./leadAssistantOfferDiscovery.service').promotionNames;
        const matches = [...sections].filter(([,section])=>names(section.title).some(name=>normalized.includes(' '+name+' ')));
        if (matches.length === 1) correctedOffer = matches[0][0];
        if (!matches.length && entry.campaign && priorTurn?.postReference === postReference(entry)) {
          const campaignOffer = commercialOffer(publication.fields, {...entry,text:previous.content}, null, {timezone});
          // The operator and the verified campaign must agree on the same package terms.
          const {packageTerms} = require('./inboundLeadCaptureDecision.service');
          const approved = campaignOffer?.selectedFromCampaign && packageTerms(require('./leadAssistantOfferDiscovery.service').currentPrice(campaignOffer.terms));
          const confirmed = packageTerms(manual.content);
          if (confirmed && approved && confirmed.price === approved.price && confirmed.count === approved.count) correctedOffer = campaignOffer.key;
        }
        if (offeredSlots) previousReply = priorBooking.reply;
        else if (correctedOffer) previousReply = '¿Quieres que mire horarios para una valoración?';
      }
    }
    const priorCapture = previous?.metadata?.inboundLeadCapture;
    const campaignFromLegacyTurn = !priorTurn?.postReference && entry.campaign &&
      priorCapture?.origin === 'whatsapp_campaign' && priorCapture.campaignId === entry.campaign.campaignId;
    const campaign = entry.campaign?.followsSend || campaignFromLegacyTurn ||
      (entry.campaign && priorTurn?.postReference === postReference(entry)) ? entry.campaign : null;
    const replyEntry = { ...(await input.read(db, c, entry, transaction)), campaign };
    let turn = message.metadata.leadAssistantTurn;
    // Retries finish the selection that was persisted before sending.
    const trackPackage = !turn || Object.hasOwn(turn,'packageChoice');
    const { offer, changed, newSource, correctedArea, bookingChange, selectedTreatment, offerBrowser, browseReply, post, subjectArea, originPromotionKey, packageChoice, choiceReply } = exchangeContext(publication.fields, replyEntry, {
      promotionKey:correctedOffer || priorTurn?.promotionKey,
      bookingStage:previous?.id>=humanBoundary && previous?.metadata?.assistantBooking?.stage,
      offerBrowser:previous?.id>=humanBoundary && !correctedOffer ? priorTurn?.offerBrowser : null,
      bookingChoices:previous?.id>=humanBoundary && !correctedOffer ? priorTurn?.bookingChoices : null,
      originPromotionKey:priorTurn?.originPromotionKey,
      subjectArea:correctedOffer ? null : (previous?.id >= humanBoundary && previous?.metadata?.assistantBooking?.suggestedRoute?.area) || priorTurn?.subjectArea,
      packageChoice:previous?.id >= humanBoundary && !correctedOffer ? priorTurn?.packageChoice : null,
      postReference:priorTurn?.postReference || (campaignFromLegacyTurn ? postReference(entry) : postReference(previous?.metadata?.social)),
    }, timezone, previousReply, {trackPackage,trackBrowser:!turn || Object.hasOwn(turn,'offerBrowser')});
    const contextStartId = changed ? message.id : priorTurn?.contextStartId || session.origin_message_id;
    // A different offer invalidates its booking steps. The commercial dialogue
    // still belongs to this enquiry until another referral or operator takes over.
    const dialogueStartId = newSource ? message.id : Math.max(humanBoundary,
      priorTurn?.dialogueStartId || priorTurn?.contextStartId || session.origin_message_id);
    if (!newSource) replyEntry.calendarPreference = previous?.metadata?.assistantBooking?.calendarPreference;
    if (!turn) {
      turn = {
        templateId: scope.templateId,
        publicationVersion: scope.version,
        executionId: execution.id,
        promotionKey: offer?.key || null,
        originPromotionKey, offerBrowser,
        subjectArea: subjectArea?.name || null,
        postReference: post,
        contextStartId,
        dialogueStartId,
        packageChoice,
        bookingChoices:bookingChange?.keys || null,
        timezone,
        imageAttemptId: randomUUID(),
        firstTurn: session.origin_message_id === message.id,
      };
    }
    if (turn.executionId !== execution.id || turn.promotionKey !== (offer?.key || null)) return null;
    if (!turn.reminder) {
      turn = { ...turn, processingUntil: Date.now() + processing.PROCESSING_TIMEOUT_MS };
      await message.update({ metadata: { ...message.metadata, leadAssistantTurn: turn } }, { transaction });
      transaction.afterCommit(() => processing.publish(scope, turn.processingUntil));
    }
    const savedArea = turn.subjectArea === undefined ? subjectArea : areaByName(turn.subjectArea);
    return { turn, offer, replyEntry, correctedArea, choiceReply, browseReply, bookingChange, selectedTreatment, subjectArea:savedArea, sessionStartId:session.origin_message_id,
      dialogueStartId:turn.dialogueStartId || turn.contextStartId || dialogueStartId,
      previousProposal:!changed && previous?.id >= humanBoundary && previousReply === priorTurn?.answer?.reply ? priorTurn?.answer?.assessmentProposal : null,
      previousAnswer: changed ? null : previousReply, originMessageId: turn.contextStartId || contextStartId };
  });
  if (!lockTurn) return stopped('assistant_turn_unavailable');
  if (lockTurn.receipt) return deliverReceipt(lockTurn.receipt);
  const { turn, offer } = lockTurn;
  const commentId = entry.type === 'comment' ? scope.messageId : null;

  // Store the exact acknowledgement with the staff notification. A retry
  // reconciles the same channel attempt without reopening an assistant session.
  async function handoffAndReply(prepare, target) {
    const destination = await recordHandoff(scope, (route) => {
      const reply = prepare(route);
      return reply && { ...reply, executionId: execution.id, attemptId: saved.attemptId, commentMessageId: commentId };
    }, target);
    return destination.reply ? deliverReceipt(destination.reply) : {
      reason: destination.recorded ? 'assistant_handoff_recorded' : 'assistant_handoff_unassigned',
      attention: false,
    };
  }
  async function deliverReceipt(receipt) {
    const reason = await sessionBlockReason(receipt.state);
    if (reason) return stopped(reason);
    const sent = await social.reply(thread, {
      actorId: execution.created_by, attemptId: receipt.attemptId,
      text: receipt.text, commentMessageId: receipt.commentMessageId,
    }, { executionId: execution.id, assistant:true, blockReason: (transaction) => sessionBlockReason(receipt.state, transaction) });
    return { outcome: sent.outcome, reason: sent.reason || receipt.reason, attention: receipt.attention || sent.outcome !== 'sent' };
  }
  function stillOwnsTurn(transaction) { return sessionBlockReason('active', transaction); }
  async function sessionBlockReason(state, transaction) {
    const blocked = await blockReason(transaction);
    if (blocked) return blocked;
    const active = await db.LeadAssistantSession.findOne({
      where: {
        conversation_id: thread.id,
        clinic_id: scope.clinicId,
        state,
        template_id: scope.templateId,
        publication_version: scope.version,
      },
      attributes: ['conversation_id'],
      transaction,
      raw: true,
    });
    return active ? null : 'assistant_turn_unavailable';
  }
  const memory = require('./leadAssistantCommercialHistory.service');
  const dialogueStart = lockTurn.dialogueStartId;
  async function readExchanges(before, limit) {
    const field = (path,alias) => [db.sequelize.fn('JSON_UNQUOTE',db.sequelize.fn('JSON_EXTRACT',db.sequelize.col('metadata'),db.sequelize.literal("'$."+path+"'"))),alias];
    const rows = await db.Message.findAll({
      where: {
        conversation_id: thread.id, direction:'inbound',
        id:{[db.Sequelize.Op.lt]:before,[db.Sequelize.Op.gte]:dialogueStart},
        'metadata.leadAssistantTurn.templateId':scope.templateId,
        'metadata.leadAssistantTurn.publicationVersion':scope.version,
      },
      attributes:['id',field('leadAssistantTurn.commercialQuestion','question'),field('leadAssistantTurn.answer.reply','reply'),
        ...['area','volume','awaitingSubject','reduceVolume','stage','historyQuestion'].map(key=>field('assistantBooking.'+key,key)),
        field('leadAssistantTurn.reminder.state','reminderState'),field('leadAssistantTurn.reminder.text','reminderText')],
      order:[['id','DESC']],limit,raw:true,
    });
    return rows.map(row=>{
      const valid = value => typeof value==='string' && value.length && value!=='null';
      const messages = memory.exchange(valid(row.question) ? row.question : null, valid(row.reply) ? row.reply : null, {
        area:row.area,volume:row.volume==='true',awaitingSubject:row.awaitingSubject==='true',
        reduceVolume:row.reduceVolume==='true',stage:row.stage,historyQuestion:valid(row.historyQuestion) ? row.historyQuestion : null,
      });
      if (row.reminderState==='sent' && valid(row.reminderText)) messages.push({role:'assistant',text:row.reminderText});
      return {id:row.id,messages};
    });
  }
  async function readDialogue() {
    const rows = [];
    let before = scope.messageId;
    for (;;) {
      const page = await readExchanges(before, memory.pageSize);
      rows.push(...page);
      if (page.length < memory.pageSize || page.at(-1).id <= dialogueStart) return rows.reverse();
      before = page.at(-1).id;
    }
  }
  let transcript, contextualHistory, fullHistory;
  const dialogue = () => transcript ??= readDialogue();
  const currentQuestion = lockTurn.replyEntry.text;
  const reminderScope = {...scope,executionId:execution.id,originMessageId:lockTurn.sessionStartId};
  if (turn.reminder) return idleReminder.resume({db,thread,scope:reminderScope,marker:turn.reminder,
    actorId:execution.created_by,social,blockReason:stillOwnsTurn});
  const plan = respondToLead({
      readClinicFact:(kind,question,history,fields,offer) => require('./leadAssistantClinicFacts.service').read(db,scope.clinicId,kind,question,history,fields,offer),
    entry:lockTurn.replyEntry, fields:publication.fields, clinicName:clinic.nombre_clinica, timezone:turn.timezone,
    offer, subjectArea:lockTurn.subjectArea, correctedArea:lockTurn.correctedArea, firstTurn:turn.firstTurn, previousAnswer:lockTurn.previousAnswer, previousProposal:lockTurn.previousProposal, post:turn.postReference,
    choiceReply:lockTurn.choiceReply, browseReply:lockTurn.browseReply, packageChoice:turn.packageChoice, bookingChange:lockTurn.bookingChange, selectedTreatment:lockTurn.selectedTreatment,
    decisionKind:saved.decision.kind, analyze, clinicId:scope.clinicId, groupId:execution.group_id,
    cachedAnswer:turn.answer,
    beforeDispatch:async () => { if (await stillOwnsTurn()) throw Error('assistant_turn_unavailable'); },
    checkWindow:async () => {
      const availability = await social.availability(thread, commentId ? [initial] : []);
      const window = commentId ? availability.comments[commentId] : availability.dm;
      return window?.available ? null : window?.reason || 'reply_unavailable';
    },
    book:(bookingEntry,readHistory) => {
      const previous = initial.metadata?.assistantBooking;
      if (previous?.executionId === execution.id) return {reply:previous.reply};
      return require('./leadAssistantBooking.service').processTurn({
        db, thread, entry:bookingEntry, readHistory, execution, fields:publication.fields, offer,
        previousAnswer:lockTurn.previousAnswer,
        scope:{ ...scope, audience:rule.audience, originMessageId:lockTurn.originMessageId, promotionKey:offer?.key },
        blockReason:stillOwnsTurn, availability:async () => !!(await social.availability(thread, [])).dm?.available,
        ...bookingOptions,
      });
    },
    readHistory: () => contextualHistory ??= dialogue().then(rows =>
      memory.forModel(rows.filter(row => row.id >= lockTurn.originMessageId), currentQuestion)),
    readDialogueHistory: () => fullHistory ??= dialogue().then(rows => memory.forModel(rows, currentQuestion)),
    saveAnswer:(answer, userText) => db.sequelize.transaction(async (transaction) => {
      const message = await db.Message.findByPk(scope.messageId, {
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const data = message?.metadata?.leadAssistantTurn;
      if (data?.executionId !== execution.id) throw Error('assistant_turn_unavailable');
      if (data.answer) return data.answer;
      await message.update(
        {
          metadata: {
            ...message.metadata,
            leadAssistantTurn: { ...data, answer, commercialQuestion: userText },
          },
        },
        { transaction }
      );
      return answer;
    }),
  });
  return plan.then(deliverPlan).finally(() => processing.finish(db, scope, turn.processingUntil));

  async function deliverPlan(plan) {
    if (plan.kind === 'silent') return stopped(plan.reason);
    if (plan.kind === 'handoff') return handoffAndReply(plan.prepare, plan.destination);
    const { text, image } = plan;
    const selection = image
      ? {
          templateId: scope.templateId,
          version: scope.version,
          executionId: execution.id,
          messageId: scope.messageId,
          key: offer.key,
          id: image.id,
        }
      : null;
    async function followUp(result) {
      if (result.outcome !== 'sent') return result;
      const invitation = eligibleReminder({entry,plan,offer});
      if (!invitation) return result;
      return {...result,...await idleReminder.plan(db,thread,reminderScope,invitation)};
    }
    if (selection && entry.channel === 'whatsapp') {
      const delivered = await social.replyWithPromotionImage(
        thread,
        { actorId: execution.created_by, attemptId: turn.imageAttemptId, text, selection },
        { executionId: execution.id, assistant:true, blockReason: stillOwnsTurn }
      );
      return followUp({
        outcome: delivered.outcome,
        reason: delivered.reason || 'assistant_promotion_image',
        attention: delivered.outcome !== 'sent',
      });
    }
    const result = await social.reply(
      thread,
      { actorId: execution.created_by, attemptId: saved.attemptId, text, commentMessageId: commentId },
      { executionId: execution.id, assistant:true, blockReason: stillOwnsTurn }
    );
    if (result.outcome !== 'sent' || !image || entry.type !== 'dm')
      return followUp({
        outcome: result.outcome,
        reason: result.reason || plan.reason,
        attention: result.outcome !== 'sent',
      });
    const attachment = await social.replyWithPromotionImage(
      thread,
      { actorId: execution.created_by, attemptId: turn.imageAttemptId, selection },
      { executionId: execution.id, assistant:true, blockReason: stillOwnsTurn }
    );
    return followUp({
      outcome: result.outcome,
      image: attachment.outcome || 'blocked',
      reason: attachment.reason || 'assistant_promotion_image',
      attention: attachment.outcome !== 'sent',
    });
  }
}

module.exports = { attend, commercialOffer };

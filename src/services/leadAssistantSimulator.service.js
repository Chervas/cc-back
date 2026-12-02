'use strict';
const memory = require('./leadAssistantCommercialHistory.service');

const { randomUUID, createHash } = require('node:crypto');
const { exchangeContext, respondToLead } = require('./leadAssistantConversation.service');
const { display } = require('./leadAssistantCalendar.service');
const { offerSections } = require('./leadAssistantPromotionImages.service');
const { processTurn } = require('./leadAssistantBooking.service');
const { compose } = require('./leadAssistantTurnInput.service');
const { resolveClinicTimezone } = require('../lib/availability-calendar');

const invitations = require('./leadAssistantBookingInvitation.service');
const dialogue = require('./leadAssistantDialogue.service');
const ttl = 30 * 60 * 1000;
const maxSimulationTurns = 1000;
const fail = (status, error) => Object.assign(new Error(error), { status, code:error });
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function create({ db, analyze, recipients, booking = processTurn, now = Date.now }) {
  const sessions = new Map();
  function sweep() {
    for (const [id, s] of sessions) if (!s.busy && s.until <= now()) sessions.delete(id);
  }
  const expiryTimer = setInterval(sweep, ttl / 6);
  expiryTimer.unref();

  async function start(clinicId, actorId) {
    const [draft, clinic, published] = await Promise.all([
      db.LeadAssistantDraft.findByPk(clinicId, {attributes:['version','fields'],raw:true}),
      db.Clinica.findByPk(clinicId, {attributes:['id_clinica','nombre_clinica','grupoClinicaId','configuracion'],raw:true}),
      db.LeadAssistantPublication.findOne({where:{clinic_id:clinicId},attributes:['version'],order:[['version','DESC']],raw:true}),
    ]);
    if (!clinic) throw fail(404,'clinic_not_found');
    if (!draft || !['tone','context','guardrails','booking'].every(k=>draft.fields?.[k]?.trim()))
      throw fail(409,'assistant_simulator_incomplete');
    sweep();
    const mine = [...sessions.entries()].filter(([,s])=>s.actorId === actorId);
    if (mine.length >= 6) {
      const idle = mine.find(([,s])=>!s.busy);
      if (!idle) throw fail(429,'assistant_simulator_limit');
      sessions.delete(idle[0]);
    }
    if (sessions.size >= 500) throw fail(429,'assistant_simulator_limit');
    const id = randomUUID();
    sessions.set(id, { clinicId, actorId, version:draft.version, clinicName:clinic.nombre_clinica,
      groupId:clinic.grupoClinicaId, timezone:resolveClinicTimezone(clinic), until:now()+ttl,
      calendar:null, channel:null, count:0, receipts:new Map(), history:[], booking:null, context:null, contextStartId:1, origin:null, closed:false, busy:false });
    const promotions = [...offerSections(draft.fields.promotions)].map(([key,p])=>({key,title:p.title.split('\n')[0].slice(0,180)}));
    return { id, clinicName:clinic.nombre_clinica, model:dialogue.platformPolicy().model, version:draft.version, approved:published?.version === draft.version, promotions };
  }

  async function respond(s, fields, message, promotion, index, preceding) {
    if (message === '/simular 1h') {
      const reply = s.reminder;
      s.reminder = null;
      if (reply) {
        s.reminded = true;
        s.lastReply = reply;
        s.lastProposal = null;
        s.history = [...s.history,{id:index,messages:[{role:'assistant',text:reply}]}];
      }
      return {event:'reply',reply:reply || 'Cleo no enviaría un seguimiento en este punto.',
        trace:{version:dialogue.policyVersion,draft:s.version,promotion:null,source:'rules',calls:[]}};
    }
    s.reminder = null;
    const firstTurn = index === 1;
    const entry = {channel:s.channel,type:'dm',text:message,messageId:index,
      ...(preceding.length ? compose([...preceding,message]) : {}),
      ...(firstTurn && promotion ? {ad:{title:promotion}} : {})};
    const { offer, changed, newSource, correctedArea, bookingChange, selectedTreatment, offerBrowser, browseReply, post, subjectArea, originPromotionKey, packageChoice, choiceReply } = exchangeContext(fields, entry, {...s.context,bookingStage:s.booking?.stage}, s.timezone, s.lastReply);
    if (newSource) s.history = [];
    if (changed) {
      if (!newSource) entry.calendarPreference = s.booking?.calendarPreference;
      s.booking = null;
      s.contextStartId = index;
    }
    const alreadyBooked = s.booking?.stage === 'booked';
    s.context = { promotionKey:offer?.key || null, postReference:post, subjectArea:subjectArea?.name || null, originPromotionKey, packageChoice, offerBrowser, bookingChoices:bookingChange?.keys || null };
    let exchange = [];
    let proposal = null;
    const trace = {version:dialogue.policyVersion,draft:s.version,promotion:offer?.title || null,calls:[]};
    const plan = await respondToLead({
      readClinicFact:(kind,question,history,fields,offer) => require('./leadAssistantClinicFacts.service').read(db,s.clinicId,kind,question,history,fields,offer),
      entry, fields, clinicName:s.clinicName, timezone:s.timezone, offer, subjectArea, correctedArea, firstTurn, post, choiceReply, browseReply, packageChoice, bookingChange, selectedTreatment,
      previousAnswer:changed ? null : s.lastReply, previousProposal:changed ? null : s.lastProposal, analyze:async request => {
        const result = await analyze(request);
        trace.calls.push({model:result?._ai_model || require('./aiOrchestrator.service').routeFor({useCase:request.useCase}).primary,
          prompt:request.prompt, extra:request.systemPrompt.slice(dialogue.systemPrompt.length).trim()});
        return result;
      }, clinicId:s.clinicId, groupId:s.groupId,
      beforeDispatch:async () => { if (s.until <= now()) throw fail(410,'assistant_simulator_expired'); },
      checkWindow:async () => null,
      readHistory:async () => memory.forModel(s.history.filter(turn=>turn.id>=s.contextStartId),entry.text),
      readDialogueHistory:async () => memory.forModel(s.history,entry.text),
      saveAnswer:async (answer,userText) => {
        proposal = answer.assessmentProposal || null;
        exchange = memory.exchange(userText, answer.reply);
        return answer;
      },
      book:(bookingEntry,readHistory) => booking({
        db, thread:{clinic_id:s.clinicId,channel:s.channel,patient_id:null,
          contact_id:s.channel === 'whatsapp' ? '+447700900123' : null}, entry:bookingEntry, readHistory,
        scope:{originMessageId:s.contextStartId,messageId:index,version:s.version,promotionKey:offer?.key},
        execution:{created_by:s.actorId}, fields, offer, preview:s, previousAnswer:changed ? null : s.lastReply,
        blockReason:async () => null, availability:async () => true,
      }),
    });
    if (plan.kind === 'booking') {
      exchange = require('./leadAssistantBooking.service').bookingHistory(s.booking);
      if (s.booking?.suggestedRoute?.area) s.context.subjectArea = s.booking.suggestedRoute.area;
    }
    s.lastProposal = plan.kind === 'reply' ? proposal : null;
    s.lastReply = plan.kind === 'booking' ? plan.text : exchange.at(-1)?.text;
    s.history = [...s.history,{id:index,messages:exchange}];
    trace.source = ({booking:'calendar',handoff:'handoff',silent:'opt_out'})[plan.kind] || plan.source || 'rules';
    if (plan.kind === 'silent') {
      if (plan.reason === 'contact_will_reconnect')
        return {reply:'',event:'reply',trace:{...trace,source:'rules'}};
      if (plan.reason === 'assistant_waiting_for_contact')
        return {reply:'',event:'reply',trace:{...trace,source:'calendar'}};
      if (plan.reason === 'opt_out') return { reply:'', event:'opt_out',trace };
      throw fail(409,'assistant_simulator_unavailable');
    }
    if (plan.kind === 'handoff') {
      const { destination } = await recipients(db, s.clinicId, null, {destination:plan.destination});
      return {trace:{...trace,destination},reply:plan.prepare({destination,recorded:destination !== 'unassigned'}).text,event:'handoff'};
    }
    s.reminder = s.reminded || ['contact','confirm','booked','backup_email_done','deferred'].includes(s.booking?.stage) ? null :
      invitations.eligibleReminder({entry,plan,offer});
    const reminder = s.reminder ? {reminderDelayMs:invitations.delayMs} : {};
    if (plan.kind === 'booking') {
      const options = s.booking?.stage === 'offered' && !s.booking.askedAboutCompanion ? s.booking.slots.map((slot,i)=>({
        label:display(slot,s.timezone), message:['La primera','La segunda','La tercera'][i],
      })) : [];
      const stage = s.booking?.stage;
      const canContinue = stage === 'backup_email_done' ? false : s.booking?.awaitingBackupEmail ? true : undefined;
      return {trace,...reminder,reply:plan.text,event:stage==='booked' && !alreadyBooked ? 'booked' : 'reply',
        ...(canContinue === undefined ? {} : {canContinue}), ...(options.length ? {slots:options} : {})};
    }
    return {trace,...reminder,reply:plan.text,event:'reply', ...(plan.image ? {image:{label:plan.image.label,url:plan.image.url}} : {})};
  }

  async function turn(clinicId, actorId, sessionId, input) {
    const { id, message, promotion, calendar = 'clinic', channel = 'instagram', preceding = [] } = input || {};
    if (typeof id !== 'string' || !uuid.test(id) || typeof message !== 'string' || !message.trim() || message.length > 1000 ||
        typeof promotion !== 'string' || promotion.length > 96 || !['demo','clinic'].includes(calendar) ||
        !['instagram','messenger','whatsapp'].includes(channel) || !Array.isArray(preceding) || preceding.length > 12 ||
        preceding.some(text => typeof text !== 'string' || !text.trim() || text.length > 1000))
      throw fail(400,'assistant_simulator_invalid');
    const s = sessions.get(sessionId);
    if (!s || s.clinicId !== clinicId || s.actorId !== actorId || s.until <= now()) throw fail(410,'assistant_simulator_expired');
    const fingerprint = createHash('sha256').update(JSON.stringify([message,promotion,calendar,channel,preceding])).digest('hex');
    const previous = s.receipts.get(id);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw fail(409,'assistant_simulator_invalid');
      return previous.result;
    }
    if (s.closed || s.count >= maxSimulationTurns) throw fail(409,'assistant_simulator_limit');
    if (s.busy) throw fail(409,'assistant_simulator_busy');
    s.busy = true;
    try {
      const draft = await db.LeadAssistantDraft.findByPk(clinicId,{attributes:['version','fields'],raw:true});
      if (draft?.version !== s.version) throw fail(409,'assistant_simulator_changed');
      if ((s.count && (promotion !== s.origin || calendar !== s.calendar || channel !== s.channel)) || (!s.count && promotion && !offerSections(draft.fields.promotions).has(promotion)))
        throw fail(400,'assistant_simulator_invalid');
      // Commit only completed turns, so a failed model/availability call leaves the conversation retryable.
      const next = {...s,calendar,channel};
      const result = await respond(next, draft.fields, message.trim(), promotion, s.count+1, preceding);
      Object.assign(s, {history:next.history,lastReply:next.lastReply,lastProposal:next.lastProposal,booking:next.booking,context:next.context,contextStartId:next.contextStartId,origin:promotion,calendar,channel,
        count:s.count+1,reminder:next.reminder,reminded:next.reminded,closed:!(result.canContinue ?? result.event==='reply'),
        until:now()+ttl+(next.reminder ? invitations.delayMs : 0)});
      s.receipts.set(id,{fingerprint,result});
      return result;
    } finally { s.busy = false; }
  }
  return {start,turn};
}

let instance;
function current() {
  return instance ||= create({db:require('../../models'), analyze:require('./aiOrchestrator.service').analyzeStructured,
    recipients:require('./leadAssistantHandoff.service').recipients});
}
module.exports = {create,current};

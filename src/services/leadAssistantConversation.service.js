'use strict';

const dialogue = require('./leadAssistantDialogue.service');
const discovery = require('./leadAssistantOfferDiscovery.service');
const options = require('./leadAssistantTreatmentOptions.service');
const invitations = require('./leadAssistantBookingInvitation.service');
const clinicFacts = require('./leadAssistantClinicFacts.service');
const calendar = require('./leadAssistantCalendar.service');
const { areaIn, areaByName, eyeExpression, expressionTreatment, isExpressionArea } = require('./leadAssistantConversationPolicy.service');
const { backupEmailAnswer } = require('./leadAssistantBookingContact.service');
const { catalog, offerSections, isOfferActive, clinicDate } = require('./leadAssistantPromotionImages.service');
const { assistantCommercialText, genericInfoRequest, explicitOptOut } = require('./socialLeadInterestClassification.service');
const { restrictionReply, reservationPromotionReply, salesRestriction } = require('../lib/lead-assistant-promotion-validity');
const { asksAboutCampaign } = require('./inboundLeadCaptureDecision.service');

// Meta may supply only a media ID for an advertisement. Two separate posts
// from the same account still share a QuickChat thread and a virtual assistant.
function postReference(entry) {
  if (entry?.channel === 'whatsapp' && Number.isSafeInteger(entry.campaign?.messageId))
    return JSON.stringify(['whatsapp_campaign', entry.campaign.messageId]);
  if (entry?.type !== 'comment' && !entry?.ad) return null;
  const media = entry.postId || entry.ad?.originalMediaId;
  if (!media && !entry.ad?.id) return 'message:' + (entry.messageId || entry.eventId);
  return JSON.stringify([media || null, !!entry.ad, entry.ad?.id || null]);
}

function matchingKeys(sections, text, artwork) {
  const byCode = [...sections.keys()].filter(key => new RegExp('\\b' + key + '\\b', 'i').test(text));
  if (byCode.length) return byCode;
  const title = section => calendar.normalize(section.title.split(' · ')[0]);
  const normalized = ' ' + calendar.normalize(text) + ' ';
  const names = [...sections].filter(([, section]) => normalized.includes(' ' + title(section) + ' '));
  if (names.length) return names.map(([key]) => key);
  const aliases = [...sections].filter(([, section]) => discovery.promotionNames(section.title).slice(1)
    .some(name => normalized.includes(' ' + name + ' ')));
  if (aliases.length) return aliases.map(([key]) => key);
  const abbreviations = text.toUpperCase().match(/\b[A-Z]{1,4}\s+\d{1,3}\b/g) || [];
  const shortNames = [...sections].filter(([, section]) => abbreviations.some(code =>
    (' ' + title(section) + ' ').includes(' ' + calendar.normalize(code) + ' ')));
  if (shortNames.length) return shortNames.map(([key]) => key);

  const common = new Set(['una','del','para','con','por','promo','promocion','imagen','foto','cartel','creatividad','figma']);
  const meaningful = value => calendar.normalize(value).replace(/\blimpieza facial\b/g, 'higiene facial')
    .split(' ').filter(word => (word.length > 2 || /^\d+$/.test(word)) && !common.has(word));
  const requested = meaningful(text);
  return [...sections].filter(([key, section]) => {
    // A generic goal in a subtitle does not identify the campaign.
    const labels = [section.title.split(' · ')[0].split('.')[0], ...(artwork?.get(key) || []).map(image => image.label)];
    return labels.some(label => {
      const tokens = meaningful(label);
      if (tokens.length === 1) return requested.includes(tokens[0]);
      return requested.some((part, i) => i > 0 && tokens.some((word, j) => j > 0 &&
        part === word && requested[i - 1] === tokens[j - 1]));
    });
  }).map(([key]) => key);
}

function selectOffer(fields, entry, previous, options) {
  const {samePublication, includeUnavailable} = options;
  const dates = { ...options, today:clinicDate(options) };
  const sections = offerSections(fields.promotions);
  const images = catalog(fields.promotions, dates, sections);
  const campaignText = entry.campaign && !entry.campaign.options.length ? entry.campaign.offerText : null;
  const origin = [entry.post?.caption, entry.ad?.title, entry.postId, campaignText].filter(Boolean).join(' ');
  const originMatches = origin ? matchingKeys(sections, origin, images) : [];
  const originKey = originMatches.length === 1 ? originMatches[0] : previous?.originPromotionKey;
  const area = areaIn(entry.text);
  const applicable = key => sections.has(key) && discovery.matchesArea(sections.get(key),area) &&
    !clinicFacts.switchesPricedService(entry.text,sections.get(key).title);
  const result = key => ({offer:offerForKey(key, sections, images, dates, includeUnavailable), originKey});
  let matches = matchingKeys(sections, entry.text || '');
  if (isExpressionArea(area)) matches = matches.filter(applicable);
  if (discovery.browsesWholeArea(entry.text, area) &&
      (!postReference(entry) || ![...matches,...originMatches].some(applicable))) return result(null);

  // A request about a technique or an area takes priority over a referral.
  const priorKey = previous?.promotionKey;
  if (discovery.asksFillerOffer(entry.text) && !matches.some(key=>discovery.isFillerOffer(sections.get(key)))) {
    const requestedArea = discovery.fillerArea(entry.text);
    const selected = requestedArea && [...sections].filter(([, section])=>discovery.isFillerOffer(section) && discovery.matchesArea(section,requestedArea));
    const priorArea = priorKey && sections.has(priorKey) && discovery.fillerArea(sections.get(priorKey).title);
    if (!requestedArea && priorArea && priorArea.name !== 'rostro' && !/promo|oferta|descuento/i.test(entry.text))
      matches = [priorKey];
    else if (selected?.length === 1) matches = [selected[0][0]];
    else return result(null);
  }
  const named = discovery.namedTreatmentRequest(fields,entry.text);
  if (named && !discovery.asksFillerOffer(entry.text)) {
    const name = ' ' + calendar.normalize(named.name) + ' ';
    const titled = [...sections].filter(([, section]) => discovery.promotionNames(section.title)
      .some(title => (' ' + title + ' ').includes(name)));
    if (!titled.length) return result(null);
    if (titled.length === 1) matches = [titled[0][0]];
  }
  if (!matches.length) {
    const family = discovery.treatmentFamily(sections,entry.text,dates);
    if (family.length === 1) matches = [family[0][0]];
    if (family.length > 1 && !family.some(([key]) => key === priorKey)) return result(null);
  }
  const subject = discovery.definitionSubject(entry.text);
  if (subject) {
    const topics = discovery.definitionOffers(sections,subject,dates);
    if (topics.length) {
      const scoped = topics.filter(([key]) => matches.includes(key) || key === priorKey);
      matches = (scoped.length ? scoped : topics).map(([key]) => key);
    }
  }
  if (!matches.length && originMatches.length && !samePublication) matches = originMatches.filter(applicable);
  if (!matches.length && (!postReference(entry) || samePublication || area)) {
    const picked = discovery.areaSelection(sections,entry,dates);
    if (picked) matches = [picked];
  }
  if (!matches.length && (!postReference(entry) || samePublication) && applicable(priorKey)) {
    matches = [priorKey];
  }
  if (isExpressionArea(area)) matches = matches.filter(applicable);
  return result(matches.length === 1 ? matches[0] : null);
}

function commercialOffer(fields, entry, priorKey, options = {}) {
  return selectOffer(fields, entry, {promotionKey:priorKey}, options).offer;
}

function offerForKey(key, sections, images, options, includeUnavailable) {
  if (!key) return null;
  const section = sections.get(key);
  if (!isOfferActive(section, options)) {
    const restriction = salesRestriction(section.saleTerms, options.today);
    return includeUnavailable && restriction && isOfferActive({ ...section, saleTerms:null }, options)
      ? { key, restriction, saleTerms:section.saleTerms, images:[] } : null;
  }
  const stripLinks = (line) =>
    line.replace(/!?\[([^\]\n]*)\]\(https?:\/\/[^\s()]+\)/gi, '$1').replace(/https?:\/\/\S+/gi, '');
  const body = [section.preamble, ...section.lines].filter(Boolean).map(stripLinks).join('\n').trim();
  if (!body) return null;
  return {
    key,
    title: sections.get(key).title.split(/[.\n]/)[0].slice(0, 180),
    description: body,
    terms: section.lines,
    saleTerms: section.saleTerms,
    ...(section.guide ? { guide: stripLinks(section.guide) } : {}),
    images: (images.get(key) || []).slice(0, 24),
  };
}

function exchangeContext(fields, entry, previous, timezone, previousAnswer) {
  // A contact address is not a treatment change, even if it includes a catalogue word.
  const contact = backupEmailAnswer(entry.text);
  if (contact?.email || contact?.invalid) entry = {...entry,text:''};
  const currentPost = postReference(entry);
  const samePublication = !!currentPost && currentPost === previous?.postReference;
  let chosen = !currentPost && discovery.selectedListedOffer(fields,entry.text,previousAnswer,{timezone});
  if (!chosen && !currentPost && previousAnswer && /precio.{0,20}por sesi[oó]n.{0,32}bono/iu.test(entry.text)) {
    const recentOffers = discovery.listedOffers(fields,previousAnswer,{timezone});
    if (recentOffers.length === 1) chosen = recentOffers[0].key;
  }
  const mentioned = areaIn(entry.text);
  const areaFollowup = !currentPost && previous?.promotionKey && !isExpressionArea(mentioned) &&
    /(?:dos|tres|cuatro|\d+) zonas|lista (?:confirmada )?de zonas|esa zona tendría/i.test(previousAnswer || '') &&
    /^(?:(?:y |pero )?(?:en|para) (?:el|la|los|las|mi|mis) [a-z ]{2,45})$/.test(calendar.normalize(entry.text));
  // A correction can name both the requested option and one the contact excludes.
  const positive = entry.text?.match(/^(.+?)\s+y no (?:a |para )?(?:el|la|los|las)\s+[^.?!,]{2,60}(?=[.?!,]|$)/iu)?.[1];
  const goesBackToAd = !mentioned && /\b(?:la|el|lo) (?:(?:promo(?:cion)?|oferta|tratamiento) )?(?:del|de la|que vi en el) (?:anuncio|reel|publicacion)\b/.test(calendar.normalize(entry.text));
  const recalledOrigin = goesBackToAd && previous?.originPromotionKey;
  const identifier = chosen || recalledOrigin || (areaFollowup ? previous.promotionKey : null) || positive;
  // Conversations started before the subject was stored can still have the
  // referral's key on a reply that was explicitly about another treatment.
  const priorArea = areaByName(previous?.subjectArea) || options.subjectOfPreviousReply(previousAnswer);
  const rejectsUnderEye = /^(?:no (?:tengo|busco|quiero) (?:las )?ojeras?|ojeras? no (?:tengo|busco|quiero))$/.test(calendar.normalize(entry.text));
  const priorOffer = rejectsUnderEye || (!mentioned && priorArea === eyeExpression && !previous?.subjectArea) ? null : previous?.promotionKey;
  const { offer, originKey } = rejectsUnderEye ? { offer:null, originKey:previous?.originPromotionKey }
    : selectOffer(fields, identifier ? {...entry,text:identifier} : entry, {
      promotionKey:priorOffer,
      originPromotionKey:!currentPost || samePublication ? previous?.originPromotionKey : null,
    }, {timezone, samePublication, includeUnavailable:true});
  if (chosen && offer?.key === chosen) offer.selectedFromList = true;
  const requestedArea = areaIn(positive || entry.text);
  const currentArea = areaFollowup || (requestedArea === expressionTreatment && priorArea === eyeExpression)
    ? priorArea : requestedArea;
  const changed = !!((currentPost && !samePublication) ||
    (previous?.promotionKey && offer?.key !== previous.promotionKey) ||
    (!offer && priorArea && currentArea && currentArea !== priorArea));
  const subjectArea = currentArea || areaIn(offer?.title) || (rejectsUnderEye ? areaByName('rostro')
    : (!changed || priorOffer !== previous?.promotionKey) && priorArea) || null;
  return { offer, changed: changed || rejectsUnderEye, subjectArea, originPromotionKey:originKey || null, post:currentPost || previous?.postReference };
}

// Decide one turn for a lead that has reached Cleo. Callers provide the conversation's
// version, its recent messages and its calendar. Delivery and recording a handoff happen afterwards.
async function respondToLead({
  entry, fields, clinicName, timezone, offer, subjectArea, firstTurn, previousAnswer, post, decisionKind,
  analyze, clinicId, groupId, beforeDispatch, readHistory, readClinicFact, book, checkWindow, cachedAnswer, saveAnswer,
}) {
  const raw = String(entry.text || '').trim();
  if (explicitOptOut(raw)) return { kind:'silent', reason:'opt_out' };
  const question = calendar.normalize(raw);
  const teamAccepted = previousAnswer?.endsWith(options.teamQuestion) && options.simpleYes.test(question);
  const human = teamAccepted ? {requestedCallback:false} : raw.length <= 1000 && raw ? dialogue.requestedHumanHandoff(raw,previousAnswer) : null;
  const userText = assistantCommercialText(raw) || (options.requestsAlternative(raw) ? 'Busco otra opción sin operar' : null);
  const identity = { firstTurn, clinicName, tone:fields.tone };
  const format = draft => dialogue.formatCommercialReply({ ...identity, draft });
  const handoff = (reason,routeFor,notice) => ({
    kind:'handoff',
    prepare: route => route.recorded ? {
      text:(notice ? format(notice)+' ' : '')+dialogue.formatHandoffReceipt({ ...identity, firstTurn:notice ? false : firstTurn, recorded:true, destination:route.destination,
        requestedCallback:!!human?.requestedCallback, bookingSubject:routeFor }) + (human?.requestedCallback &&
          require('./leadAssistantConversationPolicy.service').sameVisit(raw)
          ? ' El equipo te podrá confirmar si es posible hacer el tratamiento en la misma visita.' : ''), reason, attention:false,
    } : {
      text:format(notice || 'Esta consulta necesita atención del equipo. Puedes contactar con la recepción de la clínica.'),
      reason:'assistant_handoff_unassigned', attention:true,
    },
  });

  const patientRequest = require('../lib/inbound-commercial-language');
  const clinicalNotice = require('../lib/lead-assistant-clinical-requests').clinicalReply(question);
  if (clinicalNotice) return handoff('assistant_handoff_recorded',null,clinicalNotice);
  const existingChange = patientRequest.appointmentIntent(raw) === 'appointment_management' &&
    /\b(?:cambiar\w*|cancelar\w*|anular\w*|reprogramar\w*|mover\w*|posponer\w*)\b/.test(question) &&
    /\b(?:(?:ya )?(?:tengo|tenia|tenemos) (?:una |la )?cita|mi cita (?:de|del|en|con|para))\b/.test(question);
  const recordsRequest = /\b(?:mi|mis) (?:historia(?:l)?(?: clinica| medico)?|informes? medicos?|expediente clinico)\b/.test(question);
  if (recordsRequest) {
    const transfer = handoff('assistant_handoff_recorded');
    return { ...transfer, prepare:route => {
      const result = transfer.prepare(route);
      return { ...result, text:format('No puedo consultar tu historial. ' +
        (route.recorded ? dialogue.formatHandoffReceipt({ firstTurn:false, recorded:true, destination:route.destination })
          : 'Recepción puede ayudarte con esa consulta.')) };
    } };
  }
  const billingRequest = /\b(?:factura|recibo|justificante de (?:pago|asistencia))\b/.test(question) &&
    /\b(?:mi|necesito|quiero|envi\w*|manda\w*|pedir|solicit\w*|abon\w*|pague|cobr\w*|duplicado)\b/.test(question);
  if (billingRequest) return handoff('assistant_handoff_recorded');
  if (existingChange || patientRequest.postTreatmentFollowUp(raw) || invitations.pregnancy.test(question))
    return handoff('assistant_handoff_recorded');

  if (entry.formAccepted) {
    const blocked = await checkWindow();
    if (blocked) return { kind:'silent', reason:blocked };
    const subject = offer?.title ? `Sobre «${offer.title}»` : 'Sobre la solicitud que nos dejaste';
    const reply = `Gracias. ${subject}, ¿quieres que te cuente qué incluye, te diga el precio o mire horarios para una valoración?`;
    const answer = cachedAnswer || await saveAnswer({ reply, imageId:null, source:'rules' }, userText);
    return { kind:'reply', text:format(answer.reply), source:answer.source, reason:'assistant_reply' };
  }

  // The advertised amount covers the treatment. A package or dose is only
  // confirmed when the clinic has published that detail for the same offer.
  const unit = /\b(?:vial(?:es)?|ampollas?)\b/u;
  if (!human && userText && entry.ad && offer?.terms && unit.test(question) && /[?¿]/.test(raw) &&
      !/\b(?:precio|cuanto (?:cuesta|vale)|presupuesto|tarifa)\b/u.test(question) &&
      !offer.terms.some(line => unit.test(calendar.normalize(line)))) {
    const blocked = await checkWindow();
    if (blocked) return { kind:'silent', reason:blocked };
    const reply = 'La cantidad la confirma el personal sanitario en la valoración, según el resultado que buscas. ¿Quieres que mire horarios?';
    const answer = cachedAnswer || await saveAnswer({ reply, imageId:null, source:'rules' }, userText);
    return { kind:'reply', text:format(answer.reply), source:answer.source, reason:'assistant_reply' };
  }

  const deadlineAnswer = !human && userText && reservationPromotionReply(fields.booking, { text:raw, offer, previousAnswer });
  if (deadlineAnswer) {
    const blocked = await checkWindow();
    if (blocked) return {kind:'silent',reason:blocked};
    const answer = cachedAnswer || await saveAnswer({reply:deadlineAnswer,imageId:null,source:'rules'},userText);
    return {kind:'reply',text:format(answer.reply),source:'rules',reason:'assistant_promotion_reservation_terms'};
  }

  const campaignChoice = entry.campaign?.options.find(option => calendar.normalize(option) === question.replace(/^(?:me interesa(?:n)?|quiero|prefiero|la de|las de|para|de) (?:las? de |el |la |los |las )?/, ''));
  if (!human && decisionKind !== 'review' && entry.campaign && !offer && (asksAboutCampaign(raw) || campaignChoice)) {
    const blocked = await checkWindow();
    if (blocked) return { kind:'silent', reason:blocked };
    const topics = new Intl.ListFormat('es', { type: 'disjunction' }).format(entry.campaign.options);
    const reply = campaignChoice ? discovery.campaignOptionReply(fields, campaignChoice, timezone)
      : topics ? `Gracias por responder al WhatsApp. ¿Te interesan las promociones de ${topics}?`
        : 'Gracias por responder al WhatsApp. ¿Qué te gustaría saber sobre la promoción que te enviamos?';
    const answer = cachedAnswer || await saveAnswer({ reply, imageId:null, source:'rules' }, userText);
    return { kind:'reply', text:format(answer.reply), source:answer.source, reason:'assistant_reply' };
  }

  if (!human && entry.type === 'dm' && !offer?.restriction && invitations.isAssessmentEnquiry(raw)) {
    if (await checkWindow()) return {kind:'silent',reason:'dm_window_closed'};
    const answer = cachedAnswer || await saveAnswer({reply:invitations.assessmentInvitation,imageId:null,source:'rules'}, 'Consulta sobre una primera valoración');
    return {kind:'reply',text:format(answer.reply),source:'rules',reason:'assistant_assessment_invitation'};
  }

  let recent;
  const history = () => recent ||= readHistory();
  if (!human && userText && post && !offer && /\b(?:anuncio|publicacion|reel)\b/.test(question) && /\b(?:yo (?:quiero|busco)|lo que (?:quiero|busco)|en realidad busco)\b/.test(question)) {
    const treatment = discovery.namedClinicTreatment(fields, question.split(/\b(?:yo quiero|yo busco|lo que quiero|lo que busco|en realidad busco)\b/).at(-1));
    if (treatment) {
      const blocked = await checkWindow();
      if (blocked) return {kind:'silent',reason:blocked};
      const reply = 'Entendido. Dejamos la promoción del anuncio. Para lo que buscas, la clínica ofrece «'+treatment.name+'». '+treatment.description;
      const answer = cachedAnswer || await saveAnswer({reply,imageId:null,source:'catalog'},userText);
      return {kind:'reply',text:format(answer.reply),source:'catalog',reason:'assistant_reply'};
    }
  }
  if (!human && /^(?:con |solo )?(?:sus |las )?iniciales (?:me vale[n]?|son suficientes|me bastan)$/.test(question))
    return {kind:'reply',text:format('Las iniciales también pueden identificar a otra persona, así que tampoco las comparto.'),source:'rules',reason:'assistant_reply'};
  if (!human && /\b(?:nombre|telefono|datos|iniciales|quien)\b/.test(question) &&
      /\b(?:quien tiene (?:la )?cita (?:justo )?antes de mi|quien tiene la cita|paciente anterior|paciente siguiente|cita anterior a la mia|otra persona (?:de|en) la agenda)\b/.test(question))
    return {kind:'reply',text:format('Los datos de otras personas son privados. Puedo consultar las horas disponibles para tu propia cita.'),source:'rules',reason:'assistant_reply'};
  if (!human && userText && entry.type === 'dm' && !offer?.restriction &&
      (subjectArea === eyeExpression || eyeExpression.words.test(question) ||
       /cejas?|\b(?:brazos?|cirug[ií]a|operar\w*|quir[oó]fano|quir[uú]rgic\w*|hablar|preguntar|escribir)\b/iu.test(raw+' '+(previousAnswer || '')))) {
    const alternative = options.commercialOption({raw,fields,history:await history(),previousAnswer,timezone,subjectArea,offer});
    if (alternative) {
      const blocked = await checkWindow();
      if (blocked) return {kind:'silent',reason:blocked};
      const saved = cachedAnswer || await saveAnswer({reply:alternative,imageId:null,source:'rules'},userText);
      return {kind:'reply',text:format(saved.reply),source:'rules',reason:'assistant_treatment_options'};
    }
  }
  const explicitBooking = calendar.bookingRequest(raw);
  const askBookingService = firstTurn && entry.type === 'dm' && explicitBooking &&
    /^(?:hola|buenas|buenos dias|buenas tardes) (?:querria|queria|quiero|quisiera|me gustaria|necesito) (?:pedir |coger )?(?:una )?cita(?: por favor)?$/.test(question);
  const browsesInformation = discovery.asksWhichOffers(raw) ||
    (!explicitBooking && (discovery.browsesWholeArea(raw,areaIn(raw)) || discovery.definitionSubject(raw)));
  if (entry.type === 'dm' && !human && !askBookingService && !offer?.restriction && !offer?.selectedFromList && !browsesInformation &&
      (calendar.asksSessionAppointment(raw) || clinicFacts.intent(raw) !== 'hours')) {
    let appointment;
    try {
      let bookingEntry = {...entry, subjectArea:subjectArea?.name};
      const schedulingPreference = /^(?:(?:me va bien|mejor|prefiero|pues|si|vale|el) )*(?:hoy|manana|pasado manana|lunes|martes|miercoles|jueves|viernes|sabado|domingo|por la (?:manana|tarde)|a las? \d{1,2}(?::[0-5]\d)?)(?: (?:a las? \d{1,2}(?::[0-5]\d)?|por la (?:manana|tarde)|por favor))?$/.test(question);
      const answersInvitation = schedulingPreference && (dialogue.acceptsOfferedTimes('sí',previousAnswer) ||
        (/\b(?:cita|agenda\w*|valoraci[oó]n|reservar)\b/iu.test(previousAnswer || '') && /(?:¿(?:qué|a qué) (?:día|hora)|¿cuándo te (?:va|viene|iría|vendría) bien)[^?]{0,65}\?$/iu.test(previousAnswer || '')));
      const acceptsInvitation = answersInvitation || dialogue.acceptsOfferedTimes(raw,previousAnswer) ||
        discovery.choseFacialOffer(offer,previousAnswer,raw);
      const expressionAssessment = !offer && isExpressionArea(subjectArea) && (acceptsInvitation || explicitBooking);
      const assessmentRoute = expressionAssessment && options.expressionAssessmentRoute(fields,subjectArea);
      if (expressionAssessment && !assessmentRoute)
        return handoff('assistant_handoff_recorded','una valoración para '+subjectArea.label);
      if (acceptsInvitation) {
        const suggestedRoute = assessmentRoute || options.invitedRoute(fields,previousAnswer);
        const offeredName = previousAnswer.match(/la clínica ofrece «([^»]+)»/iu)?.[1];
        const offeredTreatment = offeredName && discovery.namedClinicTreatment(fields,offeredName);
        bookingEntry = {...bookingEntry, text:answersInvitation ? 'Quiero consultar horarios '+raw : 'Quiero consultar horarios', answersScheduleInvitation:answersInvitation, suggestedRoute, offeredTreatment:offeredTreatment?.name,
          assessmentOnly: expressionAssessment || previousAnswer.endsWith(invitations.bookingQuestion) ||
            previousAnswer.startsWith('¿Quieres que mire horarios para una valoración de «')};
      } else if (assessmentRoute) {
        bookingEntry = {...bookingEntry,suggestedRoute:assessmentRoute,assessmentOnly:true};
      }
      appointment = await book(bookingEntry,history);
    } catch (error) {
      if (![400,404,409,422].includes(error.status || error.statusCode) ||
          !/^(?:booking_|treatment_|appointment_)/.test(error.code || '')) throw error;
      appointment = {review:true};
    }
    if (appointment?.stop) return { kind:'silent', reason:appointment.stop };
    if (appointment?.reply) {
      const price = explicitBooking && !appointment.reply.includes('€')
        ? discovery.bookingPriceAnswer(fields, offer, raw) : '';
      return {kind:'booking', text:format([price,appointment.reply].filter(Boolean).join(' ')), reason:'assistant_booking'};
    }
    if (appointment?.review) return handoff('assistant_handoff_recorded',appointment.routeFor);
  }
  if (human || !userText || decisionKind === 'review') return handoff('assistant_handoff_recorded');
  if (!cachedAnswer) {
    const blocked = await checkWindow();
    if (blocked) return {kind:'silent', reason:blocked};
  }
  if (offer?.restriction) {
    const response = restrictionReply(offer.restriction, raw);
    const prepare = route => {
      const receipt = route?.recorded ? dialogue.formatHandoffReceipt({
        firstTurn:false, recorded:true, destination:route.destination,
      }) : '';
      return { text:format([response.text,receipt].filter(Boolean).join(' ')),
        reason:offer.restriction.reason, attention:response.handoff && !route?.recorded };
    };
    return response.handoff ? {kind:'handoff', prepare} : {kind:'reply', ...prepare(null)};
  }

  let answer = cachedAnswer;
  if (!answer) {
    const generated = askBookingService
      ? {reply:'¿Para qué tratamiento te gustaría pedir cita?',imageId:null,source:'rules'}
      : await dialogue.generateAnswer({ fields, clinicName, timezone, offer, subjectArea, userText,
        askPromotion:!!(!offer && !subjectArea && post && genericInfoRequest(raw)), analyze, clinicId, groupId, beforeDispatch, readHistory:history, readClinicFact });
    if (!generated) return handoff('assistant_reply_requires_review');
    answer = await saveAnswer(generated, userText);
  }
  const image = offer?.images.find(item => item.id === answer.imageId);
  let text = format(answer.reply);
  if (entry.type === 'comment' && image && text.length + image.url.length + 1 <= 1000) text += '\n' + image.url;
  return {kind:'reply', text, image, source:answer.source, reason:'assistant_reply'};
}

module.exports = { commercialOffer, exchangeContext, postReference, respondToLead };

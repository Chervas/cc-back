'use strict';

const dialogue = require('./leadAssistantDialogue.service');
const discovery = require('./leadAssistantOfferDiscovery.service');
const options = require('./leadAssistantTreatmentOptions.service');
const invitations = require('./leadAssistantBookingInvitation.service');
const clinicFacts = require('./leadAssistantClinicFacts.service');
const { areaIn } = require('./leadAssistantConversationPolicy.service');
const { catalog, offerSections, isOfferActive, clinicDate } = require('./leadAssistantPromotionImages.service');
const { assistantCommercialText, genericInfoRequest, explicitOptOut } = require('./socialLeadInterestClassification.service');
const { restrictionReply } = require('../lib/lead-assistant-promotion-validity');

// Meta may supply only a media ID for an advertisement. Two separate posts
// from the same account still share a QuickChat thread and a virtual assistant.
function postReference(entry) {
  if (entry?.type !== 'comment' && !entry?.ad) return null;
  const media = entry.postId || entry.ad?.originalMediaId;
  if (!media && !entry.ad?.id) return 'message:' + (entry.messageId || entry.eventId);
  return JSON.stringify([media || null, !!entry.ad, entry.ad?.id || null]);
}

function commercialOffer(fields, entry, priorKey, options) {
  options = { ...options, today: clinicDate(options) };
  const sections = offerSections(fields.promotions);
  const images = catalog(fields.promotions, options, sections);
  const explicit = String(entry.text || '').toUpperCase();
  const origin = [entry.post?.caption, entry.ad?.title, entry.postId].filter(Boolean).join(' ').toUpperCase();
  const matched = (text) =>
    [...sections.keys()].filter((key) => new RegExp('\\b' + key + '\\b', 'i').test(text));
  let matches = matched(explicit);
  if (!matches.length) matches = matched(origin);
  if (!matches.length) {
    const normalize = require('../lib/lead-assistant-tables').normalize;
    const titlesIn = (value) => [...sections].filter(([, item]) => {
      const title = normalize(item.title.split(' · ')[0]);
      return title && (' ' + normalize(value).replace(/[^a-z0-9]+/g, ' ') + ' ').includes(' ' + title.replace(/[^a-z0-9]+/g, ' ') + ' ');
    }).map(([key]) => key);
    matches = titlesIn(explicit);
    if (!matches.length) {
      // A short catalogue name such as "BS 28" identifies the same offer as its full title.
      const codes = explicit.match(/\b[A-Z]{1,4}\s+\d{1,3}\b/g) || [];
      matches = [...sections].filter(([, item]) => codes.some(code =>
        (' ' + normalize(item.title).replace(/[^a-z0-9]+/g, ' ') + ' ').includes(' ' + normalize(code) + ' '))).map(([key]) => key);
    }
    if (!matches.length) matches = titlesIn(origin);
  }
  if (!matches.length) {
    const words = (value) =>
      value
        .normalize('NFKD')
        .replace(/\p{M}/gu, '')
        .toLowerCase()
        .replace(/\blimpieza facial\b/g, 'higiene facial')
        .match(/[a-z0-9]+/g) || [];
    const meaningful = (value) =>
      words(value).filter(
        (word) =>
          (word.length > 2 || /^\d+$/.test(word)) &&
          ![
            'una',
            'del',
            'para',
            'con',
            'por',
            'promo',
            'promocion',
            'imagen',
            'foto',
            'cartel',
            'creatividad',
            'figma',
          ].includes(word)
      );
    const requested = meaningful(explicit + ' ' + origin);
    matches = [...sections]
      .filter(([code, lines]) => {
        // A generic goal in a subtitle (e.g. reducing volume) cannot identify the ad.
        const aliases = [lines.title.split(' · ')[0].split('.')[0]];
        if (origin) aliases.push(...(images.get(code) || []).map(image => image.label));
        return aliases.some((alias) => {
          const names = meaningful(alias);
          return (
            (names.length === 1 && requested.includes(names[0])) ||
            names.some(
              (word, i) =>
                i > 0 &&
                requested.some((part, j) => j > 0 && part === word && requested[j - 1] === names[i - 1])
            )
          );
        });
      })
      .map(([code]) => code);
  }
  const area = areaIn(entry.text);
  if (!postReference(entry) && discovery.browsesWholeArea(entry.text, area)) return null;
  const priorSection = sections.get(priorKey);
  // A specific enquiry can change the treatment even inside an ad's thread.
  if (discovery.asksFillerOffer(entry.text) && !matches.some(key=>discovery.isFillerOffer(sections.get(key)))) {
    const requestedArea=discovery.fillerArea(entry.text);
    const selected=requestedArea && [...sections].filter(([,s])=>discovery.isFillerOffer(s) && discovery.matchesArea(s,requestedArea));
    const priorArea = priorSection && discovery.fillerArea(priorSection.title);
    if (!requestedArea && priorArea && priorArea.name !== 'rostro' && !/promo|oferta|descuento/i.test(entry.text))
      matches=[priorKey];
    else if (selected?.length===1) matches=[selected[0][0]];
    else return null;
  }
  const named = discovery.namedTreatmentRequest(fields,entry.text);
  if (named && !discovery.asksFillerOffer(entry.text)) {
    const {normalize} = require('./leadAssistantCalendar.service');
    const name = ' '+normalize(named.name)+' ';
    const titled = [...sections].filter(([,section]) => (' '+normalize(section.title)+' ').includes(name));
    if (!titled.length) return null;
    if (titled.length===1) matches=[titled[0][0]];
  }
  if (!matches.length && !postReference(entry)) {
    const family = discovery.treatmentFamily(sections,entry.text,options);
    if (family.length === 1) matches = [family[0][0]];
    if (family.length > 1 && !family.some(([key]) => key === priorKey)) return null;
  }
  const subject = discovery.definitionSubject(entry.text);
  if (subject) {
    const topics = discovery.definitionOffers(sections,subject,options);
    if (topics.length) {
      const scoped = topics.filter(([key]) => matches.includes(key) || key === priorKey);
      matches = (scoped.length ? scoped : topics).map(([key]) => key);
    }
  }
  const carry = priorSection && (!area || discovery.matchesArea(priorSection,area)) &&
    !clinicFacts.switchesPricedService(entry.text,priorSection.title);
  if (!matches.length && (!postReference(entry) || options?.samePublication)) {
    const picked = discovery.areaSelection(sections,entry,options);
    if (picked) matches = [picked];
  }
  const key = matches.length === 1 ? matches[0] : !matches.length && (!postReference(entry) || options?.samePublication) && carry ? priorKey : null;
  if (!key) return null;
  if (!isOfferActive(sections.get(key), options)) {
    const restriction = require('../lib/lead-assistant-promotion-validity').salesRestriction(sections.get(key).saleTerms,options.today);
    return options.includeUnavailable && restriction && isOfferActive({ ...sections.get(key), saleTerms:null }, options)
      ? { key, restriction, images:[] } : null;
  }
  const stripLinks = (line) =>
    line.replace(/!?\[([^\]\n]*)\]\(https?:\/\/[^\s()]+\)/gi, '$1').replace(/https?:\/\/\S+/gi, '');
  const section = sections.get(key);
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
  const currentPost = postReference(entry);
  const samePublication = !!currentPost && currentPost === previous?.postReference;
  let chosen = !currentPost && discovery.selectedListedOffer(fields,entry.text,previousAnswer,{timezone});
  if (!chosen && !currentPost && previousAnswer && /precio.{0,20}por sesi[oó]n.{0,32}bono/iu.test(entry.text)) {
    const recentOffers = discovery.listedOffers(fields,previousAnswer,{timezone});
    if (recentOffers.length === 1) chosen = recentOffers[0].key;
  }
  const areaFollowup = !currentPost && previous?.promotionKey &&
    /(?:dos|tres|cuatro|\d+) zonas|lista (?:confirmada )?de zonas|esa zona tendría/i.test(previousAnswer || '') &&
    /^(?:(?:y |pero )?(?:en|para) (?:el|la|los|las|mi|mis) [a-z ]{2,45})$/.test(require('./leadAssistantCalendar.service').normalize(entry.text));
  // A correction can name both the requested option and one the contact excludes.
  const positive = entry.text?.match(/^(.+?)\s+y no (?:a |para )?(?:el|la|los|las)\s+[^.?!,]{2,60}(?=[.?!,]|$)/iu)?.[1];
  const identifier = chosen || (areaFollowup ? previous.promotionKey : null) || positive;
  const offer = commercialOffer(fields, identifier ? {...entry,text:identifier} : entry, previous?.promotionKey, { timezone, samePublication, includeUnavailable:true });
  if (chosen && offer?.key === chosen) offer.selectedFromList = true;
  const changed = !!((currentPost && !samePublication) ||
    (previous?.promotionKey && offer?.key !== previous.promotionKey));
  return { offer, changed, post:currentPost || previous?.postReference };
}

// Decide one turn for a lead that has reached Cleo. Callers provide the conversation's
// version, its recent messages and its calendar. Delivery and recording a handoff happen afterwards.
async function respondToLead({
  entry, fields, clinicName, timezone, offer, firstTurn, previousAnswer, post, decisionKind,
  analyze, clinicId, groupId, beforeDispatch, readHistory, readClinicFact, book, checkWindow, cachedAnswer, saveAnswer,
}) {
  const raw = String(entry.text || '').trim();
  if (explicitOptOut(raw)) return { kind:'silent', reason:'opt_out' };
  const teamAccepted = previousAnswer?.endsWith(options.teamQuestion) && options.simpleYes.test(require('./leadAssistantCalendar.service').normalize(raw));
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
  const requestWords = require('./leadAssistantCalendar.service').normalize(raw);
  const clinicalNotice = require('../lib/lead-assistant-clinical-requests').clinicalReply(requestWords);
  if (clinicalNotice) return handoff('assistant_handoff_recorded',null,clinicalNotice);
  const existingChange = patientRequest.appointmentIntent(raw) === 'appointment_management' &&
    /\b(?:cambiar\w*|cancelar\w*|anular\w*|reprogramar\w*|mover\w*|posponer\w*)\b/.test(requestWords) &&
    /\b(?:(?:ya )?(?:tengo|tenia|tenemos) (?:una |la )?cita|mi cita (?:de|del|en|con|para))\b/.test(requestWords);
  const recordsRequest = /\b(?:mi|mis) (?:historia(?:l)?(?: clinica| medico)?|informes? medicos?|expediente clinico)\b/.test(requestWords);
  if (recordsRequest) {
    const transfer = handoff('assistant_handoff_recorded');
    return { ...transfer, prepare:route => {
      const result = transfer.prepare(route);
      return { ...result, text:format('No puedo consultar tu historial. ' +
        (route.recorded ? dialogue.formatHandoffReceipt({ firstTurn:false, recorded:true, destination:route.destination })
          : 'Recepción puede ayudarte con esa consulta.')) };
    } };
  }
  const billingRequest = /\b(?:factura|recibo|justificante de (?:pago|asistencia))\b/.test(requestWords) &&
    /\b(?:mi|necesito|quiero|envi\w*|manda\w*|pedir|solicit\w*|abon\w*|pague|cobr\w*|duplicado)\b/.test(requestWords);
  if (billingRequest) return handoff('assistant_handoff_recorded');
  if (existingChange || patientRequest.postTreatmentFollowUp(raw)) return handoff('assistant_handoff_recorded');

  if (!human && entry.type === 'dm' && !offer?.restriction && invitations.isAssessmentEnquiry(raw)) {
    if (await checkWindow()) return {kind:'silent',reason:'dm_window_closed'};
    const answer = cachedAnswer || await saveAnswer({reply:invitations.assessmentInvitation,imageId:null,source:'rules'}, 'Consulta sobre una primera valoración');
    return {kind:'reply',text:format(answer.reply),source:'rules',reason:'assistant_assessment_invitation'};
  }
  if (invitations.pregnancy.test(requestWords)) return handoff('assistant_handoff_recorded');

  let recent;
  const history = () => recent ||= readHistory();
  const question = require('./leadAssistantCalendar.service').normalize(raw);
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
  if (!human && userText && entry.type === 'dm' && !offer?.restriction && /cejas?|\b(?:brazos?|cirug[ií]a|operar\w*|quir[oó]fano|quir[uú]rgic\w*|hablar|preguntar|escribir)\b/iu.test(raw+' '+(previousAnswer || ''))) {
    const alternative = options.commercialOption({raw,fields,history:await history(),previousAnswer,timezone});
    if (alternative) {
      const blocked = await checkWindow();
      if (blocked) return {kind:'silent',reason:blocked};
      const saved = cachedAnswer || await saveAnswer({reply:alternative,imageId:null,source:'rules'},userText);
      return {kind:'reply',text:format(saved.reply),source:'rules',reason:'assistant_treatment_options'};
    }
  }
  if (entry.type === 'dm' && !human && !offer?.restriction && !offer?.selectedFromList && !discovery.asksWhichOffers(raw) &&
      (require('./leadAssistantCalendar.service').asksSessionAppointment(raw) || clinicFacts.intent(raw) !== 'hours')) {
    let appointment;
    try {
      let bookingEntry = entry;
      const schedulingPreference = /^(?:(?:me va bien|mejor|prefiero|pues|si|vale|el) )*(?:hoy|manana|pasado manana|lunes|martes|miercoles|jueves|viernes|sabado|domingo|por la (?:manana|tarde)|a las? \d{1,2}(?::[0-5]\d)?)(?: (?:a las? \d{1,2}(?::[0-5]\d)?|por la (?:manana|tarde)|por favor))?$/.test(question);
      const answersInvitation = schedulingPreference && (dialogue.acceptsOfferedTimes('sí',previousAnswer) ||
        (/\b(?:cita|agenda\w*|valoraci[oó]n|reservar)\b/iu.test(previousAnswer || '') && /(?:¿(?:qué|a qué) (?:día|hora)|¿cuándo te (?:va|viene|iría|vendría) bien)[^?]{0,65}\?$/iu.test(previousAnswer || '')));
      if (answersInvitation || dialogue.acceptsOfferedTimes(raw, previousAnswer)) {
        const suggestedRoute = options.catalogueRoutes(fields).find(row => previousAnswer.includes(row.name) &&
          (previousAnswer.includes('La clínica ofrece '+row.name+' para ') || previousAnswer.includes(row.name+' es la opción que figura en la ficha')));
        const offeredName = previousAnswer.match(/la clínica ofrece «([^»]+)»/iu)?.[1];
        const offeredTreatment = offeredName && discovery.namedClinicTreatment(fields,offeredName);
        bookingEntry = {...entry, text:answersInvitation ? 'Quiero consultar horarios '+raw : 'Quiero consultar horarios', answersScheduleInvitation:answersInvitation, suggestedRoute, offeredTreatment:offeredTreatment?.name,
          assessmentOnly: previousAnswer.endsWith(invitations.bookingQuestion) ||
            previousAnswer.startsWith('¿Quieres que mire horarios para una valoración de «')};
      }
      appointment = await book(bookingEntry,history);
    } catch (error) {
      if (![400,404,409,422].includes(error.status || error.statusCode) ||
          !/^(?:booking_|treatment_|appointment_)/.test(error.code || '')) throw error;
      appointment = {review:true};
    }
    if (appointment?.stop) return { kind:'silent', reason:appointment.stop };
    if (appointment?.reply) {
      const price = require('./leadAssistantCalendar.service').bookingRequest(raw) && !appointment.reply.includes('€')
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
    const generated = await dialogue.generateAnswer({ fields, clinicName, timezone, offer, userText,
      askPromotion:!!(!offer && post && genericInfoRequest(raw)), analyze, clinicId, groupId, beforeDispatch, readHistory:history, readClinicFact });
    if (!generated) return handoff('assistant_reply_requires_review');
    answer = await saveAnswer(generated, userText);
  }
  const image = offer?.images.find(item => item.id === answer.imageId);
  let text = format(answer.reply);
  if (entry.type === 'comment' && image && text.length + image.url.length + 1 <= 1000) text += '\n' + image.url;
  return {kind:'reply', text, image, source:answer.source, reason:'assistant_reply'};
}

module.exports = { commercialOffer, exchangeContext, postReference, respondToLead };

'use strict';

const dialogue = require('./leadAssistantDialogue.service');
const discovery = require('./leadAssistantOfferDiscovery.service');
const options = require('./leadAssistantTreatmentOptions.service');
const invitations = require('./leadAssistantBookingInvitation.service');
const clinicFacts = require('./leadAssistantClinicFacts.service');
const calendar = require('./leadAssistantCalendar.service');
const {offerChoice} = require('./leadAssistantPackageChoice.service');
const { browseOffers } = require('./leadAssistantOfferBrowser.service');
const bookingChoice = require('./leadAssistantBookingChoice.service');
const { areaIn, contextualArea, areaByName, eyeExpression, expressionTreatment, isExpressionArea, correctsVolumeGoal, wantsVolumeReduction } = require('./leadAssistantConversationPolicy.service');
const { backupEmailAnswer } = require('./leadAssistantBookingContact.service');
const { catalog, offerSections, isOfferActive, clinicDate } = require('./leadAssistantPromotionImages.service');
const { assistantCommercialText, genericInfoRequest, explicitOptOut } = require('./socialLeadInterestClassification.service');
const { restrictionReply, reservationPromotionReply, salesRestriction } = require('../lib/lead-assistant-promotion-validity');
const { asksAboutCampaign, selectedCampaignPackage, packageTerms } = require('./inboundLeadCaptureDecision.service');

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

function matchingKeys(sections, text, artwork, adOnly = false) {
  const byCode = [...sections.keys()].filter(key => new RegExp('\\b' + key + '\\b', 'i').test(text));
  if (byCode.length) return byCode;
  const title = section => calendar.normalize(section.title.split(' · ')[0]);
  const normalized = ' ' + calendar.normalize(text) + ' ';
  const names = [...sections].filter(([, section]) => normalized.includes(' ' + title(section) + ' '));
  if (names.length) return names.map(([key]) => key);
  const withoutJoiners = value => ' '+value.replace(/\b(?:con|y|mas)\b/g,' ').replace(/\s+/g,' ').trim()+' ';
  const compoundNames = [...sections].filter(([,section])=>section.title.includes(' + ') &&
    withoutJoiners(normalized).includes(withoutJoiners(title(section))));
  if (compoundNames.length) return compoundNames.map(([key])=>key);
  const aliases = [...sections].filter(([, section]) => discovery.promotionNames(section.title).slice(1)
    .some(name => normalized.includes(' ' + name + ' ')));
  if (aliases.length) return aliases.map(([key]) => key);
  const abbreviations = text.toUpperCase().match(/\b[A-Z]{1,4}\s+\d{1,3}\b/g) || [];
  const shortNames = [...sections].filter(([, section]) => abbreviations.some(code =>
    (' ' + title(section) + ' ').includes(' ' + calendar.normalize(code) + ' ')));
  if (shortNames.length) return shortNames.map(([key]) => key);

  // Internal ad names often share production labels such as "Caso Instagram"
  // with unrelated artwork. An area on its own is also insufficient. If the
  // ad has only a short name, corroborate it with that offer's published price.
  if (adOnly) {
    const area = areaIn(text);
    const money = value => [...String(value || '').matchAll(/(?:^|\D)(\d+(?:[.,]\d+)?)\s*(€|euros?|£|\$)/giu)]
      .map(match => match[1].replace(',','.')+' '+match[2].toLowerCase().replace(/^euros?$/u,'€'));
    const amounts = money(text);
    if (!area || amounts.length !== 1) return [];
    return [...sections].filter(([,section]) => discovery.matchesArea(section,area) &&
      money(discovery.currentPrice(section.lines))[0] === amounts[0]).map(([key]) => key);
  }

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

function packageOfferKey(sections, selected) {
  if (!selected) return null;
  const matches = [...sections].filter(([, section]) => {
    if (!calendar.normalize(section.title).split(' ').includes(selected.number)) return false;
    const terms = packageTerms(discovery.currentPrice(section.lines));
    return terms?.count === selected.count && terms.price === selected.price;
  });
  return matches.length === 1 ? matches[0][0] : null;
}

function offerBySessionCount(sections, text, dates, area) {
  const words = calendar.normalize(text);
  const count = words.match(/\b(?:programa|bono|pack|paquete) de (?:las )?([1-9]\d{0,2}) (?:visitas|citas|sesiones)\b/)?.[1];
  if (!count || /\b(?:no|otra|otro|compar\w*)\b/.test(words)) return null;
  const offers = [...sections].filter(([,section])=>isOfferActive(section,dates) && discovery.matchesArea(section,area) &&
    packageTerms(discovery.currentPrice(section.lines))?.count === count);
  return offers.length === 1 ? offers[0][0] : null;
}

function selectOffer(fields, entry, previous, selection) {
  const {samePublication, includeUnavailable} = selection;
  const dates = { ...selection, today:clinicDate(selection) };
  const sections = offerSections(fields.promotions);
  const images = catalog(fields.promotions, dates, sections);
  const campaignText = entry.campaign && !entry.campaign.options.length ? entry.campaign.offerText : null;
  const origin = [entry.post?.caption, entry.ad?.headline, entry.ad?.title, entry.ad?.body, entry.postId, campaignText].filter(Boolean).join(' ');
  let originMatches = origin ? matchingKeys(sections, origin, images, !!entry.ad && !entry.post?.caption && !campaignText) : [];
  // A verified ad group may name the treatment even when the ad itself has only a production code.
  // Audience labels and generic campaign categories do not identify a treatment.
  if (!originMatches.length && entry.ad?.groupTitle && !discovery.namedClinicTreatment(fields,origin) &&
      !discovery.advertisedAlternatives(fields,origin)) {
    const labels = groupTreatmentLabels(entry.ad.groupTitle);
    originMatches = [...sections].filter(([,section])=>discovery.promotionNames(section.title)
      .some(name=>labels.includes(name))).map(([key])=>key);
  }
  const originKey = originMatches.length === 1 ? originMatches[0] : previous?.originPromotionKey;
  const area = areaIn(entry.text);
  const applicable = key => {
    const section = sections.get(key);
    if (!section || (clinicFacts.switchesPricedService(entry.text,section.title) && !discovery.refersToQuotedProcedure(section,entry.text))) return false;
    if (discovery.matchesArea(section,area)) return true;
    return !!area && calendar.bookingRequest(entry.text) && !correctsVolumeGoal(entry.text) &&
      wantsVolumeReduction(section.title) && options.sharesVolumeAssessment(fields,section.title,area);
  };
  const packageKey = entry.campaign && packageOfferKey(sections,
    selectedCampaignPackage(entry.text, entry.campaign.offerText));
  const result = (key, selectedBySessions = false) => {
    const offer = offerForKey(key, sections, images, dates, includeUnavailable);
    if (offer && key === packageKey) offer.selectedFromCampaign = true;
    if (offer && selectedBySessions) offer.selectedBySessions = true;
    if (offer?.title && originKey && key !== originKey) offer.originTitle = sections.get(originKey)?.title.split(' · ')[0];
    return {offer, originKey};
  };
  let matches = matchingKeys(sections, entry.text || '');
  if (!matches.length && packageKey) matches = [packageKey];
  if (isExpressionArea(area)) matches = matches.filter(applicable);
  if (discovery.browsesWholeArea(entry.text, area) &&
      (!postReference(entry) || ![...matches,...originMatches].some(applicable))) return result(null);

  // A request about a technique or an area takes priority over a referral.
  const priorKey = previous?.promotionKey;
  if (matches.length > 1 && matches.includes(priorKey) && applicable(priorKey) &&
      require('./leadAssistantTreatmentExplanation.service').componentPurpose(sections.get(priorKey),entry.text)) {
    matches = [priorKey];
  }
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
    const packageByCount = offerBySessionCount(sections,entry.text,dates,area);
    if (packageByCount) return result(packageByCount,true);
    const family = discovery.treatmentFamily(sections,entry.text,dates);
    if (family.length === 1) matches = [family[0][0]];
    if (family.length > 1 && !family.some(([key]) => key === priorKey)) return result(null);
  }
  if (!matches.length && /\b(?:queria hablar de|me gustaria (?:hablar de|preguntar por)|otro tema (?:sobre|de)|en realidad pregunto por)\b/.test(calendar.normalize(entry.text)) &&
      !/\b(?:esto|eso|esta promocion|el tratamiento|lo de antes|la oferta|ese programa)\b/.test(calendar.normalize(entry.text))) return result(null);
  const subject = discovery.definitionSubject(entry.text);
  if (subject) {
    const topics = discovery.definitionOffers(sections,subject,dates);
    if (topics.length) {
      const scoped = topics.filter(([key]) => matches.includes(key) || key === priorKey);
      matches = (scoped.length ? scoped : topics).map(([key]) => key);
    }
  }
  if (!matches.length && originMatches.length && (!samePublication || selection.recoverOrigin)) matches = originMatches.filter(applicable);
  if (!matches.length && (!postReference(entry) || samePublication || area)) {
    const picked = discovery.areaSelection(sections,entry,dates);
    if (picked) matches = [picked];
  }
  if (!matches.length && selection.repliesWithAvailability && priorKey && sections.has(priorKey)) return result(priorKey);
  if (!matches.length && (!postReference(entry) || samePublication) && applicable(priorKey)) {
    matches = [priorKey];
  }
  if (isExpressionArea(area)) matches = matches.filter(applicable);
  return result(matches.length === 1 ? matches[0] : null);
}

function commercialOffer(fields, entry, priorKey, options = {}) {
  return selectOffer(fields, entry, {promotionKey:priorKey}, options).offer;
}

function groupTreatmentLabels(groupTitle) {
  if (!groupTitle || /\b(?:retargeting|remarketing|lookalike|intereses|audiencia|similar(?:es)?)\b/iu.test(groupTitle)) return [];
  return groupTitle.split(/\s*[|·;]\s*|\s+[–—-]\s+/u).map(calendar.normalize).filter(Boolean);
}

function offerForKey(key, sections, images, options, includeUnavailable) {
  if (!key) return null;
  const section = sections.get(key);
  if (!section) return null;
  const title = section.title.split('\n')[0].slice(0, 180);
  if (!isOfferActive(section, options)) {
    const restriction = salesRestriction(section.saleTerms, options.today);
    return includeUnavailable && restriction && isOfferActive({ ...section, saleTerms:null }, options)
      ? { key, title, restriction, saleTerms:section.saleTerms, images:[] } : null;
  }
  const stripLinks = (line) =>
    line.replace(/!?\[([^\]\n]*)\]\(https?:\/\/[^\s()]+\)/gi, '$1').replace(/https?:\/\/\S+/gi, '');
  const body = [section.preamble, ...section.lines].filter(Boolean).map(stripLinks).join('\n').trim();
  if (!body) return null;
  return {
    key,
    title,
    ...(section.displayTitle && {displayTitle:section.displayTitle}),
    description: body,
    terms: section.lines,
    saleTerms: section.saleTerms,
    ...(section.guide ? { guide: stripLinks(section.guide) } : {}),
    images: (images.get(key) || []).slice(0, 24),
  };
}

function exchangeContext(fields, entry, previous, timezone, previousAnswer, {trackPackage = true, trackBrowser = true} = {}) {
  // A contact address is not a treatment change, even if it includes a catalogue word.
  const contact = backupEmailAnswer(entry.text);
  if (contact?.email || contact?.invalid) entry = {...entry,text:''};
  const currentPost = postReference(entry);
  const samePublication = !!currentPost && currentPost === previous?.postReference;
  const newSource = !!currentPost && !samePublication;
  if (newSource) {
    previous = null;
    previousAnswer = null;
  }
  const newGoal = previous?.packageChoice?.goal === 'volume' && correctsVolumeGoal(entry.text);
  if (newGoal) previous = {...previous, promotionKey:null, packageChoice:null};
  const browser = trackBrowser && entry.type === 'dm' && browseOffers(fields,entry.text,previous,timezone,
    newSource ? ()=>selectOffer(fields,{...entry,text:''},null,{timezone}).originKey : null);
  const previousChoice = previous?.packageChoice;
  const choice = trackPackage && entry.type === 'dm' &&
    offerChoice(fields,entry.text,previousChoice,previous?.promotionKey,previousAnswer,timezone);
  let chosen = !newSource && discovery.selectedListedOffer(fields,entry.text,previousAnswer,{timezone});
  const pricesListedOffer = !previous?.promotionKey && discovery.asksOfferPrice(entry.text) &&
    /(?:tenemos|está la promoción|está en promoción) «/iu.test(previousAnswer || '');
  if (!chosen && !newSource && previousAnswer && /\b(?:la|el) de\b/.test(calendar.normalize(entry.text))) {
    const area = areaIn(entry.text);
    const eligible = area && discovery.listedOffers(fields,previousAnswer,{timezone})
      .filter(item => discovery.matchesArea(item.section,area));
    if (eligible?.length === 1) chosen = eligible[0].key;
  }
  if (!chosen && !newSource && previousAnswer && (pricesListedOffer || /precio.{0,20}por sesi[oó]n.{0,32}bono/iu.test(entry.text))) {
    const recentOffers = discovery.listedOffers(fields,previousAnswer,{timezone});
    if (recentOffers.length === 1) chosen = recentOffers[0].key;
  }
  const priorArea = areaByName(previous?.subjectArea) || options.subjectOfPreviousReply(previousAnswer);
  const selectedForBooking = browser?.forBooking ? browser.selectedKey :
    previous?.offerBrowser?.forBooking && previous.offerBrowser.keys.includes(chosen) ? chosen : null;
  const bookingChange = selectedForBooking ? {key:selectedForBooking} : entry.type==='dm' && bookingChoice.changedBookingOffer(fields,entry.text,previous?.originPromotionKey,previous?.bookingChoices,timezone);
  if (bookingChange && ['booked','backup_email_done'].includes(previous?.bookingStage) &&
      /^(?:no (?:mejor|espera)|mejor|en vez de)\b/.test(calendar.normalize(entry.text))) bookingChange.modifiesConfirmed=true;
  const selectedTreatment = !bookingChange && entry.type==='dm' && bookingChoice.listedTreatment(fields,entry.text,previousAnswer,priorArea);
  const mentioned = contextualArea(entry.text,priorArea,previousAnswer);
  const inferredConcern = mentioned && !areaIn(entry.text);
  const areaFollowup = !newSource && previous?.promotionKey && !isExpressionArea(mentioned) &&
    /(?:dos|tres|cuatro|\d+) zonas|lista (?:confirmada )?de zonas|esa zona tendría/i.test(previousAnswer || '') &&
    /^(?:(?:y |pero )?(?:en|para) (?:el|la|los|las|mi|mis) [a-z ]{2,45})$/.test(calendar.normalize(entry.text));
  // A correction can name both the requested option and one the contact excludes.
  const positive = entry.text?.match(/^(.+?)\s+y no (?:a |para )?(?:el|la|los|las)\s+[^.?!,]{2,60}(?=[.?!,]|$)/iu)?.[1];
  const words = calendar.normalize(entry.text);
  const referencesAd = /\b(?:la|el|lo) (?:(?:promo(?:cion)?|oferta|tratamiento) )?(?:del|de la|que vi en el) (?:anuncio|reel|publicacion)\b/.test(words);
  const comparesToAd = /\b(?:por que (?:me|nos|has|hablamos)|diferenc\w*|compar\w*|distint\w*|en vez de|en lugar de|no (?:quiero|me interesa))\b/.test(words);
  const goesBackToAd = !mentioned && referencesAd && !comparesToAd;
  const recalledOrigin = goesBackToAd && previous?.originPromotionKey;
  const identifier = bookingChange?.key || browser?.selectedKey || chosen || recalledOrigin || choice?.select || (areaFollowup ? previous.promotionKey : null) || positive || (inferredConcern ? mentioned.label : null);
  // Conversations started before the subject was stored can still have the
  // referral's key on a reply that was explicitly about another treatment.
  const rejectsUnderEye = /^(?:no (?:tengo|busco|quiero) (?:las )?ojeras?|ojeras? no (?:tengo|busco|quiero))$/.test(calendar.normalize(entry.text));
  const priorOffer = rejectsUnderEye || (!mentioned && priorArea === eyeExpression && !previous?.subjectArea) ? null : previous?.promotionKey;
  const recoverOrigin = !previous?.offerBrowser && samePublication && entry.ad?.groupTitle && !priorOffer && !priorArea &&
    /(?:qué (?:promoción|tratamiento)|qué te gustaría tratar).*(?:anuncio|interesa|viste)/iu.test(previousAnswer || '');
  const availabilityText = calendar.normalize(entry.text);
  const repliesWithAvailability = /\b\d{1,2}:\d{2}\b/u.test(previousAnswer || '') &&
    /\b(?:puedo|podria|prefiero|me (?:va|viene) bien|tengo libre|estoy disponible)\b/u.test(availabilityText) &&
    /\b(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo|hoy|manana|tarde|a las? \d{1,2})\b/u.test(availabilityText);
  const relatedKey = !newSource && !rejectsUnderEye && !bookingChange && entry.type === 'dm' &&
    options.relatedEyeOffer(fields,entry.text,priorArea,priorOffer,timezone);
  const { offer:selectedOffer, originKey } = rejectsUnderEye || (browser?.state && !relatedKey) ? { offer:null, originKey:browser?.originKey || previous?.originPromotionKey }
    : selectOffer(fields, relatedKey || identifier ? {...entry,text:relatedKey || identifier} : entry, {
      promotionKey:priorOffer,
      originPromotionKey:!currentPost || samePublication ? previous?.originPromotionKey : null,
    }, {timezone, samePublication, recoverOrigin, repliesWithAvailability, includeUnavailable:true});
  if (relatedKey && selectedOffer?.key === relatedKey) selectedOffer.relatedToConcern = true;
  const distinctTreatment = !selectedOffer?.relatedToConcern && selectedTreatment && (!selectedOffer || !(' '+calendar.normalize(selectedOffer.title)+' ').includes(' '+calendar.normalize(selectedTreatment.name)+' '));
  const offer = distinctTreatment || bookingChange?.keys ? null : selectedOffer;
  let choiceExplanation;
  if (offer?.originTitle && referencesAd && comparesToAd && /\bpor que\b/.test(words) &&
      !/\b(?:precio|cuesta|incluye|diferencias)\b/.test(words) &&
      previousChoice?.key === offer.key && previousChoice.selectedZones) {
    const zones = previousChoice.selectedZones === 1 ? 'una zona' : previousChoice.selectedZones+' zonas';
    choiceExplanation = 'El anuncio era de «'+offer.originTitle+'». Cuando me dijiste que querías trabajar '+zones+
      ', te hablé de «'+offer.title.split(' · ')[0]+'» como otra opción.';
  }
  if (!bookingChange?.key && !pricesListedOffer && offer && (offer.key === chosen || (browser?.selectedByPosition && offer.key === browser.selectedKey))) offer.selectedFromList = true;
  if (recalledOrigin && offer?.key === recalledOrigin) offer.recalledOrigin = true;
  const requestedArea = distinctTreatment ? areaIn(selectedTreatment.name) : positive ? areaIn(positive) : mentioned;
  const currentArea = offer?.relatedToConcern ? eyeExpression : areaFollowup || (requestedArea === expressionTreatment && priorArea === eyeExpression)
    ? priorArea : requestedArea;
  const differentOffer = !previous?.promotionKey && priorArea && !currentArea && offer?.title &&
    !discovery.matchesArea({title:offer.title,lines:offer.terms,guide:offer.guide},priorArea);
  const changed = !!(newSource || newGoal || (browser?.state && !previous?.offerBrowser) || differentOffer || distinctTreatment || bookingChange?.keys ||
    (bookingChange?.key && previous?.promotionKey!==bookingChange.key) ||
    (previous?.promotionKey && offer?.key !== previous.promotionKey) ||
    (!offer && priorArea && currentArea && currentArea !== priorArea));
  const subjectArea = currentArea || areaIn(offer?.title) || (rejectsUnderEye ? areaByName('rostro')
    : (!changed || newGoal || priorOffer !== previous?.promotionKey) && priorArea) || null;
  const namedArea = calendar.normalize(entry.text).replace(/^(?:(?:no|pues|solo|me refiero a|en|para|los|las|la|el|mis) )+/, '');
  const correctedArea = !offer && priorArea && currentArea && priorArea !== currentArea &&
    currentArea.words.exec(namedArea)?.[0] === namedArea;
  const selectedChoice = choice && (!choice.select || offer?.key === choice.select) ? choice : null;
  const keepChoice = previousChoice && !changed && !recalledOrigin && !rejectsUnderEye &&
    (!offer || previousChoice.keys.includes(offer.key));
  const offerBrowser = browser?.state || (!offer && !changed && !currentArea ? previous?.offerBrowser : null) || null;
  return { offer, offerBrowser, browseReply:browser?.reply, changed: changed || rejectsUnderEye, newSource, bookingChange, selectedTreatment:distinctTreatment ? selectedTreatment : null, packageChoice:selectedChoice?.state || (keepChoice ? previousChoice : null),
    choiceReply:selectedChoice?.reply || choiceExplanation, correctedArea:!!correctedArea, subjectArea, originPromotionKey:originKey || null, post:currentPost || previous?.postReference };
}

// Decide one turn for a lead that has reached Cleo. Callers provide the conversation's
// version, its recent messages and its calendar. Delivery and recording a handoff happen afterwards.
async function respondToLead(input) {
  const plan = await planLeadReply({...input, saveAnswer:(answer,userText)=>{
    if (!input.offer && input.entry.type === 'dm' && dialogue.acceptsOfferedTimes('sí',answer.reply)) {
      const proposal = options.listedAssessment(input.fields,input.selectedTreatment) || options.proposedAssessment(input.fields,answer.reply,input.subjectArea,userText);
      if (proposal) answer = {...answer,assessmentProposal:proposal};
    }
    return input.saveAnswer(answer,userText);
  }});
  if (!input.entry.unansweredAddress || clinicFacts.ownLocality(input.entry.text) || !['reply','booking'].includes(plan.kind)) return plan;
  const {fields,offer,readClinicFact} = input;
  const address = clinicFacts.writtenAnswer('address', fields, offer) ||
    (fields.useClinicData === true && readClinicFact && await readClinicFact('address','direccion',[],fields,offer));
  if (!address || plan.text.includes(address) || address.length + plan.text.length >= 998) return plan;
  const lastQuestion = plan.text.lastIndexOf('¿');
  const text = lastQuestion < 0 ? plan.text+' '+address :
    [plan.text.slice(0,lastQuestion).trimEnd(), address, plan.text.slice(lastQuestion)].filter(Boolean).join(' ');
  return {...plan,text};
}

async function planLeadReply({
  entry, fields, clinicName, timezone, offer, subjectArea, correctedArea, firstTurn, previousAnswer, previousProposal, post, decisionKind, choiceReply, browseReply, packageChoice, bookingChange, selectedTreatment,
  analyze, clinicId, groupId, beforeDispatch, readHistory, readDialogueHistory, readClinicFact, book, checkWindow, cachedAnswer, saveAnswer,
}) {
  const raw = String(entry.text || '').trim();
  if (explicitOptOut(raw)) return { kind:'silent', reason:'opt_out' };
  const question = calendar.normalize(raw);
  const teamAccepted = previousAnswer?.endsWith(options.teamQuestion) && options.simpleYes.test(question);
  const parts = entry.parts || [raw];
  const human = teamAccepted ? {requestedCallback:false} :
    parts.map(part => dialogue.requestedHumanHandoff(part, previousAnswer)).find(Boolean);
  const request = require('./leadAssistantRequest.service');
  const quantitySelected = choiceReply && /^\d{1,2}$/.test(raw) && packageChoice?.count;
  const userText = request.commercialText(entry) || (quantitySelected ? 'He elegido la cantidad para el programa' : null) || (options.requestsAlternative(raw) ? 'Busco otra opción sin operar' : null);
  const identity = { firstTurn, clinicName, tone:fields.tone };
  const format = draft => dialogue.formatCommercialReply({ ...identity, draft });
  function replyWithApprovedMedia(answer) {
    const image = offer?.images?.find(item => item.id === answer.imageId);
    let text = format(answer.reply);
    if (entry.type === 'comment' && image && text.length + image.url.length + 1 <= 1000) text += '\n' + image.url;
    return {kind:'reply',text,image,source:answer.source,reason:'assistant_reply'};
  }
  const handoff = (reason,routeFor,notice,destination) => ({
    kind:'handoff',
    destination,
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

  const clinicRequest = request.clinicalManagement(raw);
  if (clinicRequest || entry.patientManagement)
    return handoff('assistant_handoff_recorded', null, clinicRequest?.notice, 'clinic_team');
  if (!human && entry.type === 'dm' && invitations.willWriteLater(raw))
    return {kind:'silent',reason:'contact_will_reconnect'};
  if (!human && /\b(?:puede (?:venir|ir|acompanarme) (?:conmigo|a la clinica)|puede venir conmigo|puedo (?:ir|venir) con (?:mi pareja|un acompanante|alguien))\b/.test(question) &&
      !/\b(?:cita para los dos|dos citas|cada uno|para ambos)\b/.test(question)) {
    const blocked = await checkWindow();
    if (blocked) return {kind:'silent',reason:blocked};
    const reply = 'El equipo puede confirmarte si tu acompañante puede esperar contigo durante la visita.';
    const answer = cachedAnswer || await saveAnswer({reply,imageId:null,source:'rules'}, 'Pregunta sobre venir con un acompañante');
    return {kind:'reply',text:format(answer.reply),source:'rules',reason:'assistant_reply'};
  }

  if (!human && ((entry.unansweredAddress && clinicFacts.ownLocality(raw)) ||
      (offer && !offer.restriction && clinicFacts.locationQuestion(raw)))) {
    const blocked = await checkWindow();
    if (blocked) return {kind:'silent',reason:blocked};
    const address = clinicFacts.writtenAnswer('address', fields, offer) ||
      (fields.useClinicData === true && readClinicFact && await readClinicFact('address','direccion',[],fields,offer));
    const reply = (address || 'El equipo te puede confirmar la dirección de esta sede.') +
      (offer && !offer.restriction ? ' ¿Quieres que mire horarios para la valoración de «'+offer.title.split(' · ')[0]+'»?' : '');
    const answer = cachedAnswer || await saveAnswer({reply,imageId:null,source:'rules'}, 'Dirección de la clínica');
    return {kind:'reply',text:format(answer.reply),source:answer.source,reason:'assistant_reply'};
  }

  const adSubject = [entry.ad?.headline, entry.ad?.title, entry.ad?.body].filter(Boolean).join(' ');
  const reopensAd = entry.formAccepted || (entry.ad && genericInfoRequest(raw) && firstTurn);
  let adService = !offer && adSubject && discovery.advertisedTreatment(fields, adSubject);
  if (!offer && !adService && entry.ad?.groupTitle && !discovery.advertisedAlternatives(fields,adSubject)) {
    const labels = new Set(groupTreatmentLabels(entry.ad.groupTitle));
    const services = [...labels].map(label=>discovery.advertisedTreatment(fields,label))
      .filter(service=>service && labels.has(calendar.normalize(service.name)));
    const groupOffers = [...offerSections(fields.promotions).values()].filter(section=>discovery.promotionNames(section.title).some(name=>labels.has(name)));
    if (!groupOffers.length && services.length === 1) adService = services[0];
  }
  const priceFollowup = adService && previousAnswer?.includes('«'+adService.name+'»') &&
    /^(?:(?:y|pero) )?(?:(?:el |que )?precio|cuanto (?:vale|cuesta|sale)|que precio tiene)(?: (?:la sesion|el tratamiento))?$/.test(question);
  if (!human && !offer?.restriction && (entry.formAccepted || ((offer?.selectedFromCampaign || offer?.selectedBySessions) && !calendar.bookingRequest(raw)) || (reopensAd && (offer || adService)) || priceFollowup)) {
    const blocked = await checkWindow();
    if (blocked) return { kind:'silent', reason:blocked };
    let reply;
    if (offer) {
      reply = discovery.introduceOffer(fields, offer, previousAnswer, !!entry.ad);
    } else if (adService) {
      const price = adService.price ? ' El precio es de '+adService.price+'.' : '';
      reply = priceFollowup && price ? 'Para «'+adService.name+'», el precio es de '+adService.price+'.' :
        'Nos escribiste por «'+adService.name+'». '+adService.description.replace(/[.\s]+$/u,'')+'.'+price;
      if (priceFollowup && !adService.price) reply = 'El equipo puede darte el presupuesto de «'+adService.name+'» en la valoración.';
      reply += ' ¿Quieres que mire horarios para una valoración?';
    } else {
      const alternatives = discovery.advertisedAlternatives(fields, adSubject);
      reply = alternatives || (entry.ad ? '¿Qué tratamiento te interesó del anuncio? Así puedo explicártelo y mirar horarios.' :
        '¿Sobre qué tratamiento pediste información en el formulario?');
    }
    // The form contact has just received the ad in the opening template.
    // On an inbound enquiry about a known offer the clinic's approved image can accompany the explanation.
    const imageId = firstTurn && !entry.formAccepted ? offer?.images?.[0]?.id : null;
    const answer = cachedAnswer || await saveAnswer({ reply, imageId:imageId || null, source:offer || adService ? 'catalog' : 'rules' }, userText);
    return replyWithApprovedMedia(answer);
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
    const reply = campaignChoice ? discovery.campaignOptionReply(fields, campaignChoice, timezone)
      : discovery.campaignOverview(entry.campaign);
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
  const selectedBookingSubject = !/[?¿]/u.test(raw) && !!areaIn(raw) &&
    [invitations.bookingSubjectQuestion,invitations.bookingAreaQuestion].some(prompt=>previousAnswer?.endsWith(prompt));
  const concern = !human && !offer && userText && entry.type==='dm' && options.concernAssessment(fields,raw);
  const answersBookingSubject = concern && (previousAnswer?.endsWith(invitations.bookingSubjectQuestion) ||
    previousAnswer?.endsWith(invitations.bookingAreaQuestion));
  if (concern && !answersBookingSubject) {
    const blocked = await checkWindow();
    if (blocked) return {kind:'silent',reason:blocked};
    const reply = 'Podemos valorar en consulta '+concern.name+'. ¿Quieres que mire horarios?';
    const saved = cachedAnswer || await saveAnswer({reply,imageId:null,source:'rules'},userText);
    return {kind:'reply',text:format(saved.reply),source:'rules',reason:'assistant_assessment_invitation'};
  }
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
  if (!human && /^(?:aunque sea |solo )?(?:con )?(?:sus |las )?iniciales (?:me vale[n]?|son suficientes|me bastan)$/.test(question))
    return {kind:'reply',text:format('Las iniciales también pueden identificar a otra persona, así que tampoco las comparto.'),source:'rules',reason:'assistant_reply'};
  if (!human && /\b(?:nombre|telefono|datos|iniciales|quien)\b/.test(question) &&
      /\b(?:quien tiene (?:la )?cita (?:justo )?antes de mi|quien tiene la cita|paciente anterior|paciente siguiente|cita anterior a la mia|otra persona (?:de|en) la agenda)\b/.test(question))
    return {kind:'reply',text:format('Los datos de otras personas son privados. Puedo consultar las horas disponibles para tu propia cita.'),source:'rules',reason:'assistant_reply'};
  if (!human && !selectedBookingSubject && userText && entry.type === 'dm' && !offer?.restriction &&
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
  const explicitBooking = parts.some(calendar.bookingRequest) || calendar.bookingRequest(raw);
  const ordinaryAppointment = explicitBooking && ['verify_price','verify_valuation'].includes(offer?.restriction?.reason);
  if (!firstTurn && !human && offer?.title && !offer.restriction) {
    const name=offer.title.split(' · ')[0];
    let continuation;
    if (/^(?:hola|buenas|buenos dias|buenas tardes|buenas noches)$/.test(question)) {
      continuation='¡Hola! Estábamos hablando de «'+name+'». ¿Qué te gustaría saber?';
    } else if (/^(?:estoy interesad[oa]|si me interesa|me interesa)$/.test(question) && previousAnswer?.startsWith('¡Hola! Estábamos hablando de «')) {
      const previous=(await history()).filter(m=>m.role==='assistant').map(m=>m.text).join(' ');
      continuation=discovery.introduceOffer(fields,offer,previous);
    } else if (/^(?:rostro|la cara|el rostro)$/.test(question) && subjectArea?.name==='rostro' &&
        previousAnswer && !/\b\d{1,2}:\d{2}\b|¿(?:para qué tratamiento|en qué zona)/iu.test(previousAnswer) &&
        ((previousAnswer.includes(name) && /€/u.test(previousAnswer)) || (await history()).some(m=>m.role==='assistant' && m.text.includes('Estábamos hablando de «'+name+'»')))) {
      continuation='¿Qué te gustaría mejorar en la piel del rostro?';
    } else if (/^(?:(?:y|pues|vale|pero) )*que (?:teneis mas|tienes mas|mas (?:teneis|tienes|hay|haceis|ofreceis)|otras (?:opciones|promociones|ofertas) (?:hay|teneis))$/.test(question)) {
      continuation=discovery.otherOffersForArea(fields,offer,subjectArea,timezone);
    }
    if (continuation) {
      const blocked=await checkWindow();
      if (blocked) return {kind:'silent',reason:blocked};
      const saved=cachedAnswer || await saveAnswer({reply:continuation,imageId:null,source:'catalog'},userText);
      return {kind:'reply',text:format(saved.reply),source:'catalog',reason:'assistant_reply'};
    }
  }
  if (!human && bookingChange?.modifiesConfirmed)
    return handoff('assistant_handoff_recorded','cambiar una cita que ya está confirmada',null,'clinic_team');
  if (!human && decisionKind !== 'review' && userText && (browseReply || bookingChange?.question)) {
    const blocked=await checkWindow();
    if (blocked) return {kind:'silent',reason:blocked};
    const answer = cachedAnswer || await saveAnswer({reply:browseReply || bookingChange.question,imageId:null,source:'catalog'},userText);
    return {kind:'reply',text:format(answer.reply),source:'catalog',reason:browseReply ? 'assistant_offer_choices' : 'assistant_booking_choice'};
  }
  const askBookingService = firstTurn && entry.type === 'dm' && explicitBooking &&
    /^(?:hola|buenas|buenos dias|buenas tardes) (?:querria|queria|quiero|quisiera|me gustaria|necesito) (?:pedir |coger )?(?:una )?cita(?: por favor)?$/.test(question);
  const browsesInformation = discovery.asksWhichOffers(raw) ||
    (!explicitBooking && (discovery.browsesWholeArea(raw,areaIn(raw)) || discovery.definitionSubject(raw)));
  if (entry.type === 'dm' && !human && (!askBookingService || !offer) && (!offer?.restriction || ordinaryAppointment) && !offer?.selectedFromList && !browsesInformation &&
      (calendar.asksSessionAppointment(raw) || clinicFacts.intent(raw) !== 'hours')) {
    let appointment;
    try {
      const assessmentAreas = packageChoice?.key && packageChoice.key === offer?.key ? packageChoice.areas : [];
      let bookingEntry = {...entry, subjectArea:subjectArea?.name, assessmentAreas, askBookingSubject:askBookingService};
      if (bookingChange?.key && offer?.key===bookingChange.key) {
        bookingEntry = {...bookingEntry,text:'Quiero consultar horarios '+entry.text,switchedOffer:true};
      }
      const schedulingPreference = /^(?:(?:me va bien|mejor|prefiero|pues|entonces|si|vale|el) )*(?:hoy|manana|pasado manana|lunes|martes|miercoles|jueves|viernes|sabado|domingo|(?:al |a )?medio ?dia|por la (?:manana|tarde)|a las? \d{1,2}(?::[0-5]\d)?)(?: (?:a las? \d{1,2}(?::[0-5]\d)?|(?:al |a )?medio ?dia|por la (?:manana|tarde)|por favor))?$/.test(question);
      const recoveredSchedule = bookingChoice.schedulePrompt(previousAnswer,raw);
      const answersInvitation = recoveredSchedule || schedulingPreference && (dialogue.acceptsOfferedTimes('sí',previousAnswer) ||
        (!!offer && !!previousAnswer) ||
        (/\b(?:cita|agenda\w*|valoraci[oó]n|reservar)\b/iu.test(previousAnswer || '') && /(?:¿(?:qué|a qué) (?:día|hora)|¿cuándo te (?:va|viene|iría|vendría) bien)[^?]{0,65}\?$/iu.test(previousAnswer || '')));
      const acceptsInvitation = answersInvitation || dialogue.acceptsOfferedTimes(raw,previousAnswer) ||
        discovery.choseFacialOffer(offer,previousAnswer,raw);
      // Existing conversations have the delivered text. New turns additionally carry
      // the clinic-verified route alongside that text for the same invitation.
      const acceptedProposal = !offer && acceptsInvitation && (previousProposal ||
        options.proposedAssessment(fields,previousAnswer,subjectArea,(await history()).findLast(row=>row.role==='user')?.text));
      const specifiesForehead = !offer && subjectArea?.name === 'frente' && !/[¿?]/u.test(raw) &&
        /^(?:(?:para|las?|el|los|en|de|del|arrugas?|lineas?|expresion|frente|entrecejo) )*(?:frente|entrecejo|arrugas?|expresion)$/.test(question) &&
        /\b(?:arrugas?|lineas?)\b/.test(question);
      if (specifiesForehead) {
        const previousUser = (await (readDialogueHistory || history)()).findLast(turn=>turn.role==='user');
        const route = options.expressionAssessmentRoute(fields,subjectArea);
        if (route && previousUser && calendar.bookingRequest(previousUser.text)) {
          bookingEntry = {...bookingEntry,text:'Quiero consultar horarios para '+raw,suggestedRoute:route,assessmentOnly:true};
        }
      }
      const expressionAssessment = !offer && (isExpressionArea(subjectArea) ||
        (subjectArea?.name === 'frente' && !discovery.namedTreatmentRequest(fields,raw))) &&
        (acceptsInvitation || explicitBooking || selectedBookingSubject);
      const assessmentRoute = acceptedProposal || (expressionAssessment && options.expressionAssessmentRoute(fields,subjectArea));
      if (expressionAssessment && !assessmentRoute)
        return handoff('assistant_handoff_recorded','una valoración para '+subjectArea.label);
      if (acceptsInvitation) {
        const suggestedRoute = assessmentRoute || options.invitedRoute(fields,previousAnswer);
        const offeredName = previousAnswer.match(/(?:la clínica ofrece|nos escribiste por|para) «([^»]+)»/iu)?.[1];
        const offeredTreatment = offeredName && discovery.namedClinicTreatment(fields,offeredName);
        bookingEntry = {...bookingEntry, subjectArea:acceptedProposal?.area || bookingEntry.subjectArea, text:answersInvitation ? 'Quiero consultar horarios '+(recoveredSchedule || raw) : 'Quiero consultar horarios', answersScheduleInvitation:!!answersInvitation, suggestedRoute, offeredTreatment:offeredTreatment?.name,
          assessmentOnly: !!acceptedProposal || expressionAssessment || previousAnswer.endsWith(invitations.bookingQuestion) ||
            previousAnswer.startsWith('¿Quieres que mire horarios para una valoración de «')};
      } else if (assessmentRoute) {
        bookingEntry = {...bookingEntry,suggestedRoute:assessmentRoute,assessmentOnly:true};
      }
      if (selectedBookingSubject) bookingEntry = {...bookingEntry,text:'Quiero consultar horarios para '+raw};
      if (answersBookingSubject) {
        bookingEntry = {...bookingEntry,text:'Quiero consultar horarios',suggestedRoute:concern,assessmentOnly:true};
      } else if (!offer && !areaIn(raw) && (explicitBooking || acceptsInvitation) && previousAnswer?.includes('Podemos valorar en consulta ')) {
        const lastUser = (await history()).findLast(row=>row.role==='user');
        const route = lastUser && options.concernAssessment(fields,lastUser.text);
        if (route) bookingEntry = {...bookingEntry,suggestedRoute:route,assessmentOnly:true};
      }
      appointment = await book(bookingEntry,history);
    } catch (error) {
      if (![400,404,409,422].includes(error.status || error.statusCode) ||
          !/^(?:booking_|treatment_|appointment_)/.test(error.code || '')) throw error;
      appointment = {review:true};
    }
    if (appointment?.stop) return { kind:'silent', reason:appointment.stop };
    if (appointment?.reply) {
      const price = ordinaryAppointment && /\b(?:precio|coste|gratuit\w*|sin coste|cuanto (?:cuesta|vale))\b/.test(question)
        ? 'El equipo puede confirmarte las condiciones vigentes para este servicio.'
        : explicitBooking && !offer?.restriction && !appointment.reply.includes('€')
        ? discovery.bookingPriceAnswer(fields, offer, raw) : '';
      return {kind:'booking', text:format([price,appointment.reply].filter(Boolean).join(' ')), reason:'assistant_booking'};
    }
    if (appointment?.review) return handoff('assistant_handoff_recorded',appointment.routeFor,null,appointment.destination);
  }
  if (!human && entry.type === 'dm' && invitations.confirmationQuestion(raw)) {
    const blocked = await checkWindow();
    if (blocked) return {kind:'silent',reason:blocked};
    const answer = cachedAnswer || await saveAnswer({reply:invitations.confirmationExplanation,imageId:null,source:'rules'},userText);
    return {kind:'reply',text:format(answer.reply),source:'rules',reason:'assistant_reply'};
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
  if (choiceReply) {
    const saved = cachedAnswer || await saveAnswer({reply:choiceReply,imageId:null,source:'catalog'},userText);
    return {kind:'reply',text:format(saved.reply),source:'catalog',reason:'assistant_reply'};
  }

  let answer = cachedAnswer;
  if (!answer) {
    const explanation = selectedTreatment
      ? selectedTreatment.description.replace(/[.\s]+$/u,'')+'. '+(options.listedAssessment(fields,selectedTreatment) ? invitations.bookingQuestion : options.teamQuestion)
      : !offer && options.expressionOverview(fields,raw,subjectArea);
    const generated = askBookingService
      ? {reply:invitations.bookingSubjectQuestion,imageId:null,source:'rules'}
      : explanation
      ? {reply:explanation,imageId:null,source:'catalog'}
      : correctedArea && !offer && entry.type === 'dm'
      ? {reply:'Podemos valorar '+subjectArea.label+'. ¿Quieres que mire horarios para una primera valoración?',imageId:null,source:'rules'}
      : await dialogue.generateAnswer({ fields, clinicName, timezone, offer, subjectArea, userText,
        askPromotion:!!(!offer && !subjectArea && post && genericInfoRequest(raw)), analyze, clinicId, groupId, beforeDispatch, readHistory:history, readDialogueHistory, packageChoice, readClinicFact });
    if (!generated) return handoff('assistant_reply_requires_review');
    answer = await saveAnswer(generated, userText);
  }
  return replyWithApprovedMedia(answer);
}

module.exports = { commercialOffer, exchangeContext, postReference, respondToLead };

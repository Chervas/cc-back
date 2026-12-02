'use strict';

const {tableRows} = require('../lib/lead-assistant-tables');
const {normalize,defersBooking,bookingRequest} = require('./leadAssistantCalendar.service');
const {areaIn,areaByName,eyeExpression,expressionTreatment,goal,declines} = require('./leadAssistantConversationPolicy.service');
const {assistantCommercialText,genericInfoRequest} = require('./socialLeadInterestClassification.service');
const {offerSections,isOfferActive} = require('./leadAssistantPromotionImages.service');
const {zonePrice,asksConsultationFee,namedClinicTreatment,currentPrice,matchesArea,treatmentFamily} = require('./leadAssistantOfferDiscovery.service');
const {bookingQuestion:firstAssessment} = require('./leadAssistantBookingInvitation.service');
const {namedTariff} = require('./leadAssistantClinicFacts.service');

const teamQuestion = '¿Quieres que el equipo lo compruebe y te responda por aquí?';
const nonSurgical = /\b(?:sin (?:cirugia|operar(?:me)?|pasar por (?:el )?quirofano)|no (?:quiero (?:cirugia|operarme)|quirurgic[oa]s?))\b/;
const simpleYes = /^(?:si|vale|ok|claro|de acuerdo)(?: (?:por favor|gracias|claro|cone|cono))?$/;
const eyeDefinition = 'Las patas de gallo son las líneas que se marcan junto a los ojos al sonreír.';
const skinFirmness = /\b(?:flacidez|firmeza|brazos? (?:caidos?|flojos?|flacidos?|colgantes?|descolgados?)|piel (?:sobrante|suelta|descolgada|colgante|que sobra|que (?:me )?cuelga)|(?:me )?cuelga la piel)\b/;
function requestsAlternative(raw) {
  const text = normalize(raw);
  return nonSurgical.test(text) && !!assistantCommercialText(text.replace(nonSurgical,'otra opcion'));
}
function catalogueRoutes(fields) {
  return tableRows(fields.context || '',[/^tratamiento$/, /casos|indicacion|objetivo/, /servicio de primera cita/, /persona|profesional/])
    .map(([name,indication,service,person]) => ({name,indication:indication.replace(/\[[^\]]*\]\([^)]*\)/g,'').trim(),
      service:service.replace(/[.]$/,'').trim(),person:person.replace(/[.]$/,'').trim()}));
}
function expressionAssessmentRoute(fields, area) {
  const routes = catalogueRoutes(fields).filter(row=>
    /\b(?:valoracion|evaluacion|primera visita)\b/.test(normalize(row.service)) && row.person);
  const specific = area === eyeExpression ? routes.filter(row=>eyeExpression.words.test(normalize(row.name+' '+row.indication))) : [];
  const matching = specific.length ? specific : routes.filter(row=>expressionTreatment.words.test(normalize(row.name)));
  return matching.length===1 ? matching[0] : undefined;
}

function areaAssessmentMapping(mappings,area,includeFacial) {
  const direct = mappings.filter(([title,service]) => area.words.test(normalize(title)) &&
    /\b(?:valoracion|primera visita|evaluacion)\b/.test(normalize(service)));
  const facial = includeFacial && ['rostro','pomulos','surcos'].includes(area.name);
  const candidates = direct.length || !facial ? direct : mappings.filter(([title,service]) =>
    /\b(?:facial|rostro|pomulos|surcos|labios|ojeras?)\b/.test(normalize(title)) &&
    /\b(?:valoracion|evaluacion|consulta inicial) medica\b/.test(normalize(service)));
  const routes = new Set(candidates.map(([,service,person]) => JSON.stringify([normalize(service),normalize(person)])));
  return routes.size === 1 ? candidates[0] : null;
}

// A commercial concern can name more than one area of the same assessment.
// Keep the original areas only when each one resolves to the same clinic route.
function concernAssessment(fields,raw) {
  const phrase = normalize(raw).match(/^me (?:preocupan?|interesan?) (.+)$/);
  if (!phrase || /[¿?]/u.test(raw)) return null;
  const parts = phrase[1].split(/ (?:y|e) /);
  const areas = parts.map(part => {
    const name=part.replace(/^(?:el|la|los|las|mi|mis) /,'');
    const area=areaIn(name);
    return area?.words.exec(name)?.[0] === name ? area : null;
  });
  if (parts.length>3 || areas.some(area=>!area) || new Set(areas).size!==areas.length) return null;
  const mappings = tableRows(fields.booking || '',[/promocion|oferta/,/tratamiento|servicio/,/persona|profesional/]);
  const matches = areas.map(area=>areaAssessmentMapping(mappings,area,true));
  const first = matches[0];
  if (!first?.[2] || !matches.every(route=>route && normalize(route[1])===normalize(first[1]) && normalize(route[2])===normalize(first[2]))) return null;
  return {name:new Intl.ListFormat('es').format(areas.map(area=>area.label)),service:first[1],person:first[2],areas:areas.map(area=>area.name)};
}

// The assessment can have several names in a clinic's catalogue. Only proceed
// when the documented indication and area lead to a single service and person.
function volumeAssessmentRoute(fields, area, mappings) {
  const matches = new Map();
  const documented = catalogueRoutes(fields);
  const instructions = mappings.map(([name, service, person]) => ({name, service, person, indication:''}));
  for (const row of [...instructions, ...documented]) {
    const indication = normalize(row.name+' '+row.indication);
    if (!area.words.test(indication) || !/\b(?:volumen localizado|(?:reduc\w*|reduccion de|exceso de) (?:(?:el|la) )?(?:volumen|grasa)|grasa localizada|adiposidad)\b/.test(indication)) continue;
    const qualifications = indication.replace(/\b(?:sin cirugia|no (?:quirurgic|invasiv)\w*)\b/g,'');
    if (/\b(?:no|excepto|exclu\w*|contraindic\w*|abdominoplastia|liposuccion|lipoescultura|cirugia|quirurgic\w*)\b/.test(qualifications)) continue;
    const override = instructions.filter(item => normalize(item.name) === normalize(row.name));
    for (const route of override.length ? override : [row]) {
      if (!/\b(?:valoracion|evaluacion|primera (?:visita|consulta))\b/.test(normalize(route.service)) || !route.person) continue;
      matches.set(JSON.stringify([normalize(route.service),normalize(route.person)]),route);
    }
  }
  return matches.size === 1 ? matches.values().next().value : null;
}
function sharesVolumeAssessment(fields, title, area) {
  const mappings = tableRows(fields.booking || '',[/promocion|oferta/,/tratamiento|servicio/,/persona|profesional/]);
  const route = volumeAssessmentRoute(fields,area,mappings);
  return !!route && mappings.some(([name,service,person]) =>
    normalize(name)===normalize(title) && normalize(service)===normalize(route.service) &&
    normalize(person)===normalize(route.person));
}
function subjectOfPreviousReply(previousAnswer) {
  if (previousAnswer?.includes(eyeDefinition)) return eyeExpression;
  return null;
}
function invitedRoute(fields,previousAnswer) {
  return catalogueRoutes(fields).find(row => previousAnswer.includes('La clínica ofrece '+row.name+' para ') ||
    previousAnswer.includes(row.name+' es la opción que figura en la ficha'));
}

// A reply can phrase an invitation freely. Only clinic-authored first-visit
// routes can turn that invitation into a calendar action.
function proposedAssessment(fields, reply, topic, userSelection) {
  if (!reply) return null;
  const words = ' '+normalize(reply)+' ';
  const selection = ' '+normalize(userSelection)+' ';
  if (/\bno (?:ofrecemos|hacemos|realizamos|trabajamos|disponemos de|se (?:ofrece|realiza)|(?:esta|tenemos) confirmad[oa])\b/.test(words) ||
      /\b(?:no (?:quiero|busco|me interesa)|descarto|en vez de|en lugar de)\b/.test(selection)) return null;
  const instructions = tableRows(fields.booking || '', [/promocion|oferta/, /tratamiento|servicio/, /persona|profesional/])
    .map(([name,service,person])=>({name,service,person}));
  const routes = catalogueRoutes(fields);
  const names = route => route.name.split(/\s+[·–—]\s+/u).map(normalize)
    .filter(name=>name.length>=4 && !/^(?:tratamiento|promocion|servicio|consulta|valoracion|primera visita|facial|corporal)$/.test(name));
  // A selection can be in the contact's question and the actual invitation can
  // simply be “¿Quieres que mire horarios?”. Conflicting routes stay unresolved.
  let candidates = [...instructions,...routes].filter(route=>names(route).some(name=>
    words.includes(' '+name+' ') || selection.includes(' '+name+' ')));
  // A colloquial name can identify a recognised concern even when the published
  // treatment label is different (e.g. the lines that appear on gesturing).
  if (!candidates.length && (topic === expressionTreatment || topic === eyeExpression)) {
    const matching = expressionAssessmentRoute(fields,topic);
    if (matching) candidates = [matching];
  }
  const verified = new Map();
  for (const candidate of candidates) {
    const overrides = instructions.filter(row=>normalize(row.name) === normalize(candidate.name));
    for (const route of overrides.length ? overrides : [candidate]) {
      if (!route.person || !/\b(?:valoracion|evaluacion|primera (?:visita|consulta)|consulta inicial)\b/.test(normalize(route.service))) return null;
      verified.set(JSON.stringify([normalize(route.service),normalize(route.person)]),route);
    }
  }
  if (verified.size !== 1) return null;
  const {name,service,person} = verified.values().next().value;
  const namedArea = areaIn(name);
  const area = (topic && !['rostro','cutis'].includes(topic.name) ? topic : namedArea || topic)?.name;
  return {name,service,person,...(area ? {area} : {})};
}

function listedAssessment(fields,treatment) {
  if (!treatment) return null;
  const direct=proposedAssessment(fields,treatment.name,areaIn(treatment.name));
  if (direct) return {...direct,subjectTitle:treatment.name};
  // For a medical facial treatment a clinic may publish one general medical
  // assessment. Only use it for a consultation when every documented facial
  // medical route leads to that same service and professional.
  if (!/\bmedicina estetica facial\b/.test(normalize(treatment.heading)) ||
      !/\bfacial(?:es)?\b/.test(normalize(treatment.name))) return null;
  const medical=catalogueRoutes(fields).filter(row=>
    /\b(?:facial|rostro|frente)(?:es)?\b/.test(normalize(row.name+' '+row.indication)) &&
    /\b(?:valoracion|evaluacion) medica\b/.test(normalize(row.service)) && row.person);
  const routes=new Map();
  for (const row of medical) {
    const service=row.service.replace(/\.\s+(?:Derivación inicial|Indicación|Objetivo)\b.*$/iu,'').trim();
    const person=row.person.replace(/,\s*para la (?:primera visita|valoración inicial)$/iu,'').trim();
    routes.set(normalize(service)+'|'+normalize(person),{service,person});
  }
  if (routes.size!==1) return null;
  const {service,person}=routes.values().next().value;
  return {name:treatment.name,service,person,area:'rostro',subjectTitle:treatment.name};
}

function expressionOverview(fields, question, area) {
  if (area !== expressionTreatment || /[¿?]/u.test(question)) return null;
  const words = normalize(question);
  if (!/^(?:(?:hola|pues|busco|quiero|algo|para|me interesan?|me interesaria|me preocupan?|valorar|son|las?|los?|de|lineas|arrugas) )*(?:e[xs]pre[cs]ion(?:es)?|botox|neuromoduladores?)$/.test(words)) return null;
  const route = expressionAssessmentRoute(fields,area);
  if (!route) return null;
  const treatment = namedClinicTreatment(fields,route.name);
  const description = treatment?.description?.replace(/[.\s]+$/u,'');
  const indication = description?.match(/^Consulta para valorar (.+)$/iu)?.[1];
  const technique = route.name.match(/\b(?:neuromoduladores|b[oó]tox|toxina botul[ií]nica)\b/iu)?.[0];
  if (technique && (indication || !description))
    return 'Para '+(indication || area.label)+', el equipo puede valorar el uso de '+technique.toLocaleLowerCase('es')+'. '+firstAssessment;
  const explanation = description && !/[?¿]/u.test(description) ? description.replace(/^Consulta para valorar /iu,'En consulta podemos valorar ') : 'En una primera visita podemos valorar '+area.label;
  return explanation+'. '+firstAssessment;
}
// An offer for the same part of the body and a documented indication are two
// different facts. Keep both subjects when the contact asks how they relate.
const suitability = /\b(?:sirven?|valen|vale para|(?:esto|eso|me) vale|funcionan?|ayudan?|me (?:irian?|van?) bien|es adecuad[oa]|son adecuad[oa]s)\b/;
const eyeArea = areaByName('ojos');
function asksSuitability(raw) {
  const text = normalize(raw);
  if (/\b(?:cuanto|cuantos|precio|euros?)\b/.test(text) || /\d\s*€/.test(raw)) return false;
  return suitability.test(text) || (/[?¿]/.test(raw) && /^(?:pero |entonces )?vale$/.test(text));
}
function relatedEyeOffer(fields, raw, priorArea, priorKey, timezone) {
  const text = normalize(raw);
  const concern = eyeExpression.words.test(text);
  if (!concern && priorArea !== eyeExpression) return null;
  const namedArea = areaIn(text);
  if (namedArea && namedArea !== eyeExpression && namedArea !== eyeArea) return null;
  const byArea = namedArea === eyeArea && /\b(?:promo\w*|oferta|la de|la (?:de la )?zona|el del?|teneis)\b/.test(text);
  const asksFit = !bookingRequest(raw) && asksSuitability(raw);
  if (!byArea && !asksFit) return null;
  const sections = offerSections(fields.promotions);
  const available = [...sections].filter(([,p])=>matchesArea(p,eyeArea) && isOfferActive(p,{timezone}));
  const prior = available.find(([key])=>key === priorKey);
  const family = treatmentFamily(sections,text.replace(eyeExpression.words,'').replace(/^(?:pero |me )?(?:sirven?|valen?|funcionan?) (?:los |las |el |la )?/,'').trim(),{timezone});
  const named = available.filter(([key])=>family.some(([id])=>id===key));
  if (family.length) return named.length===1 ? named[0][0] : null;
  const implicit = /^(?:(?:y|pero|entonces) )?(?:(?:me|eso|esto) )?(?:sirven?|valen?|funcionan?|ayudan?)(?: para (?:eso|esto))?$/.test(text);
  if (prior && (byArea || implicit || (concern && !/\b(?:con|usando|sirven? (?:los?|las?)|valen? (?:los?|las?))\b/.test(text)))) return prior[0];
  return byArea && available.length===1 ? available[0][0] : null;
}
function relatedOfferReply(offer, raw, previousAnswer) {
  const text = normalize(raw);
  const price = currentPrice(offer.terms);
  const {guideSentences,benefitHeading} = require('./leadAssistantTreatmentExplanation.service');
  const benefit = guideSentences(offer,benefitHeading)[0];
  const explicitIndication = matchesArea({title:offer.title,lines:offer.terms,guide:offer.guide},eyeExpression);
  const assessment = explicitIndication
    ? 'La clínica incluye las patas de gallo entre las zonas que se pueden valorar con este tratamiento.'
    : 'Para las patas de gallo que se marcan al sonreír, hace falta valorar si este tratamiento encaja.';
  if (asksSuitability(raw)) {
    if (previousAnswer?.includes(assessment) && !explicitIndication && !eyeExpression.words.test(text))
      return 'No puedo asegurarte que te quite esas líneas. En una valoración pueden ver cómo se marcan al sonreír y orientarte. '+firstAssessment;
    return [assessment,benefit,firstAssessment].filter(Boolean).join(' ');
  }
  return ['Sí, la promoción es «'+offer.title+'».',price && price+'.',benefit,assessment].filter(Boolean).join(' ');
}
function expressionEnquiry({raw,fields,history,previousAnswer,subjectArea,offer}) {
  if (subjectArea !== eyeExpression || bookingRequest(raw) || declines(raw) || asksConsultationFee(raw,history)) return null;
  const text = normalize(raw);
  const named = eyeExpression.words.test(text);
  const asksPromotion = /\b(?:promos?|promocion\w*|ofertas?|descuentos?)\b/.test(text);
  const asksPrice = /\b(?:precios?|tarifas?|presu(?:puesto)?|cuanto (?:cuesta|vale|sale)|que (?:cuesta|vale)|coste)\b/.test(text);
  const asksTreatment = /\b(?:que (?:tratamiento|tecnica|opcion)(?:es|s)?|que (?:usais|aplicais|haceis|teneis|poneis) para|como (?:se |las )?(?:trata|tratais|trabajais)|(?:usais|utilizais|trabajais con|poneis|aplicais|teneis) (?:el |la |los )?(?:botox|neuromoduladores?|toxina botulinica))\b/.test(text);
  if (offer && (asksPromotion || asksPrice || asksTreatment)) return null;
  if (!named && !asksPromotion && !asksPrice && !asksTreatment && !genericInfoRequest(raw)) return null;
  if (/\b(?:marca|cantidad|dosis|riesgos?|efectos secundarios|contraindic\w*|inyecciones?|duracion)\b/.test(text)) return null;

  const route = expressionAssessmentRoute(fields,subjectArea);
  const tariffSubject = asksPrice && !named && namedTariff(raw);
  if (tariffSubject && !/^(?:vial(?:es)?(?: de (?:eso|esto))?|lo que (?:me dices|hemos hablado))$/.test(tariffSubject)) {
    const requested = tariffSubject.replace(/\bbotox\b/g,'neuromoduladores')
      .replace(/ (?:para|por|en) .*\bzonas?$/, '');
    if (!(' '+normalize(route?.name)+' ').includes(' '+requested+' ')) return null;
  }
  const onlyInfo = defersBooking(raw) || /\bsolo (?:quiero saber|queria saber|pregunto|busco informacion)\b/.test(text);
  const invitation = onlyInfo ? '' : ' ' + (route ? firstAssessment : teamQuestion);
  if (asksPromotion) {
    const assessment = route ? ' Podemos valorar las líneas de expresión junto a los ojos.' : '';
    return 'No tengo una promoción confirmada para las patas de gallo.'+assessment+invitation;
  }
  if (asksPrice || asksTreatment) {
    const name = route?.name.split(' · ')[0];
    if (!name || /^(?:consulta|valoraci[oó]n)\b/iu.test(name))
      return 'El equipo tendría que confirmar qué tratamiento ofrece para las patas de gallo'+(asksPrice ? ' y cuánto cuesta' : '')+'.'+invitation;
    const treatment = 'Para las líneas de expresión, en consulta se valora el uso de '+name.charAt(0).toLocaleLowerCase('es')+name.slice(1)+'.';
    const quote = asksPrice && zonePrice(fields,text,history,route.name);
    if (quote) return treatment+' '+quote+(quote.includes('¿') ? '' : invitation);
    return treatment+(asksPrice ? ' El equipo puede confirmar el precio para esa zona en la valoración.' : '')+invitation;
  }
  if (named && /\b(?:es (?:esto|eso)|(?:esto|eso) es|(?:sirve|va bien) para)\b/.test(text)) {
    if (offer) return 'La promoción menciona las líneas de expresión junto a los ojos. El equipo puede valorar si encaja con lo que buscas.';
    if (route && previousAnswer?.endsWith(firstAssessment))
      return 'La valoración que te comentaba es para las líneas de expresión que se marcan junto a los ojos al sonreír.';
  }
  if (onlyInfo) return eyeDefinition;
  return eyeDefinition+(route ? ' Podemos valorar esa zona y explicarte las opciones.' : '')+invitation;
}
function hasBrowService(fields,timezone) {
  const brow = /\bcejas?\b/;
  const bookings = tableRows(fields.booking || '',[/promocion|oferta/,/tratamiento|servicio/,/persona|profesional/]);
  return bookings.some(([name,service])=>brow.test(normalize(name+' '+service))) ||
    [...offerSections(fields.promotions)].some(([,p])=>isOfferActive(p,{timezone}) && brow.test(normalize(p.title))) ||
    catalogueRoutes(fields).some(r=>brow.test(normalize(r.name+' '+r.indication))) ||
    tableRows(fields.context || '',[/^(?:tratamiento|servicio)s?$/, /explicar|descripcion|en que consiste/])
      .some(([name])=>brow.test(normalize(name)));
}
function commercialOption({raw,fields,history,previousAnswer,timezone,subjectArea,offer}) {
  const text = normalize(raw);
  if (/\b(?:hablar|preguntar|consultar|escribir)(?:te)? (?:contigo|ocntigo|por aqui|aqui)\b/.test(text) &&
      /\b(?:pensaba|creia|puedo|podia|puede|podria)\b/.test(text)) return 'Sí, puedes hablar conmigo por aquí. ¿Qué te gustaría consultar?';
  if (offer?.relatedToConcern) return relatedOfferReply(offer,raw,previousAnswer);
  const expression = expressionEnquiry({raw,fields,history,previousAnswer,subjectArea:subjectArea || areaIn(raw),offer});
  if (expression) return expression;
  const area = goal(history,raw).area;
  const browReply = previousAnswer?.includes('cejas') && previousAnswer?.endsWith(teamQuestion);
  if (area?.name === 'cejas' && !hasBrowService(fields,timezone) &&
      (areaIn(text)?.name === 'cejas' || browReply || /^(?:color|relleno|cita|manana|si|alernativas|alternativas)$/.test(text))) {
    if (browReply && /\b(?:no gracias|ahora no|otro dia)\b/.test(text)) return 'De acuerdo, lo dejamos aquí.';
    return (/\b(?:color|finas|pobladas|densidad)\b/.test(text)
      ? /\b(?:finas?|pobladas?|densidad)\b/.test(text)
        ? 'Entiendo, quieres que se vean más pobladas. El equipo puede confirmar qué opciones hay para las cejas.'
        : 'Para el color o la densidad de las cejas, necesito que la clínica confirme qué servicio ofrece.'
      : 'No tengo un servicio de cejas con una agenda confirmada en esta clínica.')+' '+teamQuestion;
  }
  const alternate = requestsAlternative(raw);
  if (!alternate && !(area?.name === 'brazos' && skinFirmness.test(text) &&
      !/\b(?:precio|cuanto (?:cuesta|vale)|tarifa|presupuesto)\b/.test(text))) return null;
  const choices = area ? catalogueRoutes(fields).filter(row => area.words.test(normalize(row.name+' '+row.indication)) &&
    /\b(?:sin (?:cirugia|agujas)|no (?:quirurgic[oa]|invasiv[oa]))\b/.test(normalize(row.name+' '+row.indication))) : [];
  if (!choices.length) return 'No tengo una opción sin cirugía confirmada para lo que buscas. '+teamQuestion;
  const option = choices[0];
  const indication = option.indication.replace(/[.]$/,'');
  const purpose = indication.replace(/^firmeza de /i,'la firmeza de ');
  if (alternate && previousAnswer?.includes(option.name))
    return 'Sí. '+option.name+' es la opción que figura en la ficha para '+purpose+'. '+firstAssessment;
  return 'La clínica ofrece '+option.name+' para '+purpose.charAt(0).toLowerCase()+purpose.slice(1)+'. '+
    (area.name==='brazos' && /firmeza/i.test(purpose) ? 'El equipo puede valorar cuánto cambiaría el aspecto de la piel en tu caso. ' : '')+
    firstAssessment;
}
module.exports = {relatedEyeOffer,commercialOption,requestsAlternative,teamQuestion,simpleYes,catalogueRoutes,subjectOfPreviousReply,expressionAssessmentRoute,areaAssessmentMapping,concernAssessment,volumeAssessmentRoute,sharesVolumeAssessment,invitedRoute,proposedAssessment,listedAssessment,expressionOverview};

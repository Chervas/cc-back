'use strict';

const { normalize, withoutBookingAside } = require('./leadAssistantCalendar.service');
const { areaIn, eyeExpression } = require('./leadAssistantConversationPolicy.service');
const { tableRows } = require('../lib/lead-assistant-tables');
const { offerSections, isOfferActive, displayTitle } = require('./leadAssistantPromotionImages.service');

const promotion = /\b(?:promos?|promocion\w*|ofertas?|descuentos?)\b/;
const browsing = /\b(?:que (?:tienes|teneis|hay|ofreceis)|cuales (?:hay|teneis)|que opciones|ver (?:las |el )?(?:opciones|catalogo)|ensename (?:las|los)|que me podeis ofrecer)\b/;
const reference = /^(?:(?:pues|pero|si) )?(?:de lo que (?:hemos dicho|hablabamos)|l[oa] de (?:antes|la que hablamos)|la que (?:hemos dicho|te dije)|te pregunto|esa misma|eso mismo)$/;
const tariff = /\b(?:precios?|tarifas?|cuanto (?:vale|cuesta|es|sale)|(?:cuesta|vale) (?:algo|dinero)|tiene (?:un )?coste|es gratis|es gratuita)\b|\bque sale(?: en total)?$/;
const visitComparedToTreatment = /\b(?:cita|valoracion|consulta) (?:o|y) (?:por |para |del? |de )?(?:la |el )?(?:sesion|tratamiento)\b/;
const filler = /\b(?:rellenos?|hialuronico)\b/;
const facial = /\b(?:rostro|facial|cara|labios?|ojos?|ojeras?|periocular|cejas?|nariz|pomulos?)\b/;
const appointmentInvitation = ' ¿Quieres que mire horarios para una valoración?';

function words(value) {
  return normalize(value).replace(/\b(?:promso|pormos|prmos|prmo)\b/g, 'promos');
}

function promotionNames(value) {
  const title = words(String(value || '').split(' · ')[0]);
  // A coordinated title can share the same complement across both services.
  const shared = title.match(/^([a-z ]+) y ([a-z]{4,}) ((?:de|del|para) .+)$/);
  return shared ? [title, shared[1] + ' ' + shared[3], shared[2] + ' ' + shared[3]] : [title];
}

function asksWhichOffers(message) {
  const text = words(message);
  return promotion.test(text) && /\b(?:que (?:ofertas?|promos?|promociones|descuentos?)|(?:tienes|teneis|hay|ofreceis|busco|quiero|quisiera|puedo (?:ver|comparar|conocer|consultar)) (?:ver |comparar |conocer |consultar )?(?:las |ahora |alguna?s? |otras? |mas )?(?:ofertas?|promos?|promociones|descuentos?))\b/.test(text);
}

function browsesUnspecifiedOffers(text) {
  return /^(?:(?:hola|buenas|y|pero|entonces) )*(?:(?:quiero|quisiera|busco|me interesan|(?:a )?ver|ensename|mostrame|cuales son|que|teneis|tienes|hay) )?(?:ver )?(?:(?:las|algunas|otras|mas) )?(?:promos|promociones|ofertas|descuentos)(?: (?:vigentes|activ[oa]s|ahora|hay|tienes|teneis|por favor)){0,2}$/.test(text);
}

function matchesArea(section, area) {
  if (!area) return true;
  const title = normalize(section.title);
  if (area === eyeExpression) {
    const excludes = /\b(?:no|excepto|exclu\w*|contraindica\w*|otra (?:tecnica|opcion))\b/;
    return (area.words.test(title) && !excludes.test(title)) ||
      [section.preamble, ...(section.lines || []), section.guide].filter(Boolean)
        .flatMap(text => text.split(/\n|(?<=[.!?])\s+/u))
        .map(words).some(line => area.words.test(line) && !excludes.test(line) &&
          /\b(?:indicaciones?|zonas?|objetivos?|tratar|suavizar|reducir|atenuar)\b/.test(line));
  }
  if (area.name === 'cutis') return /\b(?:cutis|facial|rostro|piel de la cara)\b/.test(title) ||
    (/\b(?:piel del rostro|peeling facial|higiene facial|indiba facial)\b/.test(words((section.lines || []).join(' '))) &&
      !areaIn(section.title));
  return area.name === 'rostro' ? facial.test(title) : area.words.test(title);
}

function browsesWholeArea(message, area) {
  const text = words(message);
  const skinRequest = area?.name === 'cutis' && text.split(' ').length <= 6;
  return (area?.name === 'rostro' || area?.name === 'cutis') && (skinRequest || promotion.test(text) || browsing.test(text)) &&
    !/\b(?:polinucleotid\w*|higiene|relleno|indiba|neuromodulador\w*)\b/.test(text);
}

function activeInArea(sections, area, options) {
  return [...sections].filter(([, section]) => matchesArea(section, area) && isOfferActive(section, options));
}

// Compare a short product enquiry with distinctive treatment names from this clinic.
function sameCatalogueWord(typed, word) {
  const allowance = word.length >= 11 && typed.slice(0,5) === word.slice(0,5) ? 2 : 1;
  if (typed.slice(0,3) !== word.slice(0,3) || Math.abs(typed.length-word.length) > allowance) return false;
  // A bounded spelling check, including adjacent transpositions. Only catalogue
  // words are candidates; the longer names can tolerate two typing errors.
  function matches(i,j,left) {
    while (i < typed.length && j < word.length && typed[i] === word[j]) { i++; j++; }
    if (i === typed.length || j === word.length) return typed.length-i + word.length-j <= left;
    if (!left) return false;
    return matches(i+1,j,left-1) || matches(i,j+1,left-1) || matches(i+1,j+1,left-1) ||
      (typed[i] === word[j+1] && typed[i+1] === word[j] && matches(i+2,j+2,left-1));
  }
  return matches(0,0,allowance);
}

function treatmentFamily(sections, message, options) {
  const tokens = words(message).split(' ');
  if (tokens.length > 9) return [];
  const joined = tokens.slice(0, -1).map((token,i)=>token+tokens[i+1]).filter(token=>token.length>=10);
  const area = areaIn(message);
  const candidates = [...sections].filter(([,section]) => {
    const first = words(section.title).split(' ')[0];
    if (first.length < 7 || /^(?:tratamiento|programa|promocion|valoracion|consulta|diagnostico|servicio|oferta)s?$/.test(first)) return false;
    return [...tokens,...joined].some(token => token.length >= 6 && sameCatalogueWord(token,first)) &&
      (!area || matchesArea(section,area)) && isOfferActive(section,options);
  });
  const exact = candidates.filter(([,section]) => tokens.includes(words(section.title).split(' ')[0]));
  return exact.length ? exact : candidates;
}

function definitionSubject(message) {
  const enquiry = words(message).replace(/\bexplicam e\s*(?=que\b)|\bexplica me(?= que\b)/g, 'explicame ')
    .replace(/\bque (?:osn|sno)\b/g, 'que son')
    .replace(/^(?:(?:hola|buenas|oye|y|pero|entonces|mejor|primero|una pregunta|no (?:lo )?entiendo|me explico mal) )+/, '')
    .replace(/\s+/g,' ');
  if (/^(?:que|q) (?:son|es)(?: (?:eso|esto|exactamente|en realidad))?$/.test(enquiry)) return null;
  const match = enquiry.match(/^(?:(?:me puedes explicar|me podrias explicar|queria saber|quiero saber|me explicas|explicame) )?(?:(?:que|q) (?:es|son)|en que consisten?) (.+)$/) ||
    enquiry.match(/^(.+?) (?:que|q) (?:es|son)(?: exactamente)?$/) ||
    enquiry.match(/^(?:explicame|me (?:puedes |podrias )?explica[rs]|cuentame (?:un poco )?sobre) (.+)$/);
  if (!match) return null;
  const subject = match[1].replace(/^(?:als|lsa) /,'las ').replace(/^(?:exactamente |realmente )?(?:(?:el|la|los|las|un|una) )?(?:tratamiento (?:de|con) )?/, '');
  if (subject.length > 100 || /^(?:pack|bono|paquete)$/.test(subject) || /\b(?:promo|promocion|oferta|programa|proceso|cita|valoracion|consulta|sesion|tratamiento|precio|eso|esto|lo que|mejor|diferencia|drenajes?)\b/.test(subject)) return null;
  if (/\b(?:cuanto|cuesta|me sirve|para mi|quien|disponibilidad|que pasa)\b/.test(subject)) return null;
  return subject;
}

function packagedTreatment(title) {
  return words(title.split(' · ')[0]).match(/^(?:bono|pack|paquete|programa|promocion)\b.{0,60}? (?:de|del) (.+)$/)?.[1];
}

function definitionOffers(sections,subject,options) {
  const exact = [...sections].filter(([,section]) =>
    words(section.title.split(' · ')[0]) === subject && isOfferActive(section,options));
  if (exact.length) return exact;
  const aliases = [...sections].filter(([,section]) =>
    promotionNames(section.title).slice(1).includes(subject) && isOfferActive(section,options));
  if (aliases.length) return aliases;
  // A patient normally names the technique, not the package surrounding its name.
  const packages = [...sections].filter(([,section]) => {
    const treatment = packagedTreatment(section.title);
    return treatment && treatment === subject && isOfferActive(section,options);
  });
  return packages.length ? packages : treatmentFamily(sections,subject,options);
}

function listedOffers(fields, reply, options) {
  const text=' '+words(reply)+' ';
  return [...offerSections(fields.promotions)].map(([key,section])=>{
    const label=words(section.title.split(' · ')[0]);
    return {key,section,at:text.indexOf(' '+label+' ')};
  }).filter(item=>item.at>=0 && isOfferActive(item.section,options)).sort((a,b)=>a.at-b.at);
}

function otherOffersForArea(fields,offer,area,timezone) {
  if (!area) return null;
  const others=[...offerSections(fields.promotions || '')].filter(([key,section])=>
    key!==offer.key && isOfferActive(section,{timezone}) && matchesArea(section,area));
  if (!others.length) return null;
  const titles=others.slice(0,3).map(([,item])=>'«'+item.title.split(' · ')[0]+'»');
  return 'Para '+area.label+' también tenemos '+new Intl.ListFormat('es').format(titles)+'. ¿Qué te gustaría saber?';
}

function listedPosition(message) {
  const match = words(message).match(/^(?:(?:si|vale) )?(?:(?:me interesa|quiero|prefiero|me quedo con) )?(?:la|el) (primer[oa]|segund[oa]|tercer[oa])(?: (?:promo|promocion|oferta|tratamiento))?$/);
  return match ? ['primer','segund','tercer'].indexOf(match[1].slice(0,-1)) : -1;
}

function selectedListedOffer(fields, message, previous, options) {
  const index = listedPosition(message);
  if (index < 0 || !previous || /\b\d{1,2}:\d{2}\b/.test(previous)) return null;
  const items = listedOffers(fields,previous,options);
  return items.length >= 2 ? items[index]?.key : null;
}

function treatmentAlternatives(sections, includePrice = true) {
  if (!includePrice) {
    const labels = sections.map(section => section.title.split(' · ')[0]);
    const qualified = labels.map(title => title.match(/^(.+?) para (.+)$/iu));
    const sameTreatment = qualified.every(match => match && match[1] === qualified[0][1]);
    return new Intl.ListFormat('es',{type:'disjunction'}).format(sameTreatment ? qualified.map(match => match[2]) : labels);
  }
  return new Intl.ListFormat('es',{type:'disjunction'}).format(sections.map(section => {
    const price = currentPrice(section.lines)?.match(/(?:desde\s+)?\d+(?:[.,]\d+)?\s*(?:€|euros?)/i)?.[0];
    return '«'+section.title.split(' · ')[0]+'»'+(price ? ' ('+price+')' : '');
  }));
}

function asksIfPriceApplies(userText) {
  const text = words(userText);
  return /[€$£]|\beuros?\b/i.test(userText) && /\b(?:me lo dejas|me lo dejais|me lo igualas|me cobrais|me valen? (?:tambien|para)|(?:vale|valen|sirve|sirven|se aplica|se aplican) tambien para|tambien (?:vale|valen|sirve|sirven) para|pag[oó] mi|mi amiga pago)\b/.test(text);
}

function asksAboutArea(message, area) {
  if (!area) return false;
  const subject = words(message).replace(area.words,'zona').replace(/\b(?:trantamientos?|tratamietos?)\b/g,'tratamientos')
    .replace(/^(?:(?:hola|buenas|y|pero|entonces) )+/,'').replace(/ por favor$/,'');
  return /^(?:(?:que (?:tratamientos? |opciones |promos? |ofertas? )?(?:teneis|tienes|hay|ofreceis)|(?:teneis|tienes|hay) (?:tratamientos?|algo|opciones|promos?|ofertas?)) para (?:el |la |los |las )?zona|(?:que )?(?:tratamientos? |opciones |promos? |ofertas? )?para (?:el |la |los |las )?zona (?:que )?(?:(?:opciones|tratamientos?|promos?|ofertas?) )?(?:teneis|tienes|hay|ofreceis))$/.test(subject);
}

function areaSelection(sections, entry, options) {
  const text = words(entry.text);
  const area = areaIn(text);
  if (!area || ['rostro','cutis'].includes(area.name) || /\b(?:reducir|papada|volumen|grasa|alerg\w*|dolor|despues|no quiero|no me interesa)\b/.test(text)) return null;
  const asksAreaPrice = tariff.test(text) && [area.label, area.name].some(label => {
    const prefix = 'lo de ' + words(label) + ' ';
    return text.startsWith(prefix) && /^(?:como|cuanto|que|cual)\b/.test(text.slice(prefix.length));
  });
  if (!(asksAreaPrice || asksAboutArea(text,area) || promotion.test(text) || asksIfPriceApplies(entry.text) || text.split(' ').length <= 4 || /\b(?:que entra|que incluye|que (?:ten[eé]is|hay|ofreceis) para|algo para|me interesan?|opciones para|sobre todo|(?:info|informacion) (?:de|sobre|para)|para (?:la zona|debajo|el contorno))\b/.test(text))) return null;
  const matches = activeInArea(sections, area, options).filter(([, section]) =>
    !filler.test(text) || filler.test(words(section.title)));
  return matches.length === 1 ? matches[0][0] : null;
}

function campaignOptionReply(fields, option, timezone) {
  const topic = words(option);
  const area = areaIn(topic);
  const surgery = /\b(?:cirugia|cirujan\w*|quirurgic\w*|liposuccion|abdominoplastia|dermolipectomia)\b/;
  const body = /\b(?:corporal|cuerpo|volumen localizado|drenaje linfatico|ondas acusticas)\b/;
  const sections = [...offerSections(fields.promotions).values()].filter(section => {
    if (!isOfferActive(section, { timezone })) return false;
    if (area) return matchesArea(section, area);
    const label = words([section.title, section.preamble, ...section.lines].filter(Boolean).join(' '));
    if (topic === 'cirugia') return surgery.test(label);
    if (['cuerpo', 'corporal'].includes(topic)) return body.test(label) && !surgery.test(label);
    return (' ' + words(section.title) + ' ').includes(' ' + topic + ' ');
  });
  if (!sections.length) return '¿Qué tratamiento quieres consultar en esa categoría? Puedo contarte qué incluye y mirar disponibilidad para una valoración.';
  return 'Para ' + option.toLocaleLowerCase('es') + ' tenemos ' + treatmentAlternatives(sections.slice(0, 5), false) +
    (sections.length === 1 ? '. ¿Qué te gustaría saber?' : '. ¿Cuál te interesa?');
}

// A comparison with a filler or the presence of hyaluronic acid in another
// technique doesn't make that offer a dermal filler. Use positive descriptions
// of the actual treatment, independently of the campaign that opened the thread.
function describesFiller(text) {
  const value = words(text);
  return /\brellenos?\b/.test(value) &&
    !/\b(?:no|sin|alternativa|diferencia|diferente|comparacion|frente|sustituye|versus)\b/.test(value);
}

function isFillerOffer(section) {
  if (!section) return false;
  if (describesFiller(section.title)) return true;
  const detail = (section.guide || '').split('\n').filter(line =>
    /^(?:[-*]\s+)?(?:\*\*)?(?:qu[eé] se hace|en qu[eé] consiste|t[eé]cnica|tratamiento)\b/i.test(line));
  return [...(section.lines || []), ...detail].some(line =>
    line.replace(/https?:\/\/\S+/gi,'').split(/[.!?;]/u).some(part =>
      describesFiller(part) && /\b(?:mediante|con|aplica\w*|tecnica|incluye|perfilado|inyec\w*|consiste|realiza\w*)\b/.test(words(part))));
}

function asksFillerOffer(text) {
  return filler.test(words(text)) && (promotion.test(words(text)) || tariff.test(words(text)));
}

const bareHyaluronicAcid = /^(?:(?:el|un) )?(?:acido )?h?[iauy]{2}lur[io]{1,2}nic[oa]?$/;
const asksTreatmentArea = /^(?:(?:y|pero) )?(?:(?:eso|esto) )?(?:para que (?:zona|parte)(?: es)?|en que zona(?: se (?:hace|aplica))?|que zona (?:trata|trabaja))$/;

function facialSerumWithHyaluronicAcid(offer) {
  if (!offer || !facial.test(words(offer.title))) return false;
  const description = words([offer.description,offer.guide].filter(Boolean).join(' '));
  return /\bserum\b/.test(description) && /\bacido hialuronico\b/.test(description) &&
    !isFillerOffer({...offer,lines:offer.terms});
}

function hyaluronicBookingQuestion(offer) {
  return '¿Buscas una valoración para un relleno con ácido hialurónico o quieres reservar la sesión de '+offer.title+'?';
}

function hyaluronicClarification({offer, userText, history}) {
  const text = words(userText);
  const latest = history.at(-1);
  const asksAboutArea = asksTreatmentArea.test(text) &&
    latest?.role === 'assistant' && offer && latest.text.endsWith(hyaluronicBookingQuestion(offer));
  if (!bareHyaluronicAcid.test(text) && !asksAboutArea) return null;
  if (!facialSerumWithHyaluronicAcid(offer)) return null;
  if (asksAboutArea)
    return offer.title+' es para el rostro. Si buscas un relleno, ¿qué zona te gustaría valorar?';
  const waitingForService = history.slice(-4).some(turn => turn.role === 'user' &&
    require('./leadAssistantCalendar.service').bookingRequest(turn.text));
  return waitingForService ? hyaluronicBookingQuestion(offer) :
    '¿Te refieres a un relleno con ácido hialurónico o a la sesión de '+offer.title+'?';
}

function choseFacialOffer(offer, previousAnswer, message) {
  if (!offer || !previousAnswer?.endsWith(hyaluronicBookingQuestion(offer))) return false;
  const choice = words(message).replace(/^(?:si|vale|pues|prefiero|quiero) /,'');
  const title = words(offer.title);
  return choice === title || /^(?:la del anuncio|la (?:higiene|limpieza) facial)$/.test(choice) ||
    (/^[a-z]{3,12}$/.test(choice) && title.split(' ').at(-1) === choice);
}

function configuredTreatments(fields) {
  return require('../lib/lead-assistant-tables').tableRows(fields.context || '',
    [/^(?:tratamiento|servicio)s?$/, /explicar|descripci[oó]n|en que consiste/], {includeHeading:true})
    .map(({heading,values:[name,description]})=>({heading,name,description}))
    .filter(row=>row.name.length <= 100 && row.description.length <= 420 && !/https?:\/\//i.test(row.name+row.description));
}

function namedTreatmentRequest(fields, message) {
  const text = words(message);
  if (!promotion.test(text)) return null;
  return configuredTreatments(fields).find(({name}) => (' '+text+' ').includes(' '+words(name)+' '));
}

function namedClinicTreatment(fields, message) {
  const text = ' '+words(message)+' ';
  if (/\b(?:botox|neuromoduladores?)\b/.test(text)) {
    const matching = configuredTreatments(fields).filter(row=>/\b(?:botox|neuromoduladores?)\b/.test(words(row.name)));
    if (matching.length === 1) return matching[0];
  }
  const tokens = [...new Set(text.trim().split(' '))].filter(word => word.length >= 6 &&
    !/^(?:valoracion|evaluacion|tratamiento|consulta|quisiera|quiero|gustaria|primera|visita|reservar|agendar|horario|disponibl)\w*$/.test(word));
  const matching = configuredTreatments(fields).filter(({name}) => {
    const title = ' '+words(name)+' ';
    return text.includes(title) || tokens.filter(word => title.includes(' '+word+' ')).length >= 2;
  });
  return matching.length === 1 ? matching[0] : null;
}

function namedDefinition(fields,subject) {
  const named = namedClinicTreatment(fields,subject);
  if (named) return named;
  const tokens = words(subject).split(' ');
  const rows = configuredTreatments(fields).filter(row => {
    const name = words(row.name);
    return !name.includes(' ') && name.length >= 7 && tokens.some(t => sameCatalogueWord(t,name));
  });
  return rows.length === 1 ? rows[0] : null;
}

function fillerArea(message) {
  const text = words(message);
  if (/\b(?:surcos?|nasogenian\w*|comisuras?)\b/.test(text)) return {name:'surcos',words:/\b(?:surcos?|nasogenian\w*|comisuras?)\b/, label:'los surcos'};
  if (/\b(?:nariz|rinomodelacion)\b/.test(text)) return {name:'nariz',words:/\b(?:nariz|rinomodelacion)\b/,label:'la nariz'};
  if (/\b(?:gluteos?|nalgas?)\b/.test(text)) return {name:'gluteos',words:/\b(?:gluteos?|nalgas?)\b/,label:'los glúteos'};
  if (/\bescote\b/.test(text)) return {name:'escote',words:/\bescote\b/,label:'el escote'};
  if (/\b(?:pomulos?|mejillas?)\b/.test(text)) return {name:'pomulos',words:/\b(?:pomulos?|mejillas?)\b/,label:'los pómulos'};
  if (/\b(?:menton|barbilla)\b/.test(text)) return {name:'menton',words:/\b(?:menton|barbilla)\b/,label:'el mentón'};
  return areaIn(message);
}

function fillerTreatments(fields, area) {
  return configuredTreatments(fields).filter(row=>{
    if (!describesFiller(row.name) && !describesFiller(row.description)) return false;
    if (area && area.name !== 'rostro') return area.words.test(words(row.name + ' ' + row.description));
    return facial.test(words(row.heading+' '+row.name)) || /\b(?:rinomodelacion|surcos)\b/.test(words(row.name));
  });
}

function fillerOptions(fields,area,entries,priceOnly) {
  const deals = entries.filter(s => isFillerOffer(s) && (!area || matchesArea(s,area)));
  const treatments = fillerTreatments(fields,area);
  const names = treatments.filter(t => !deals.some(s=>words(s.title)===words(t.name))).slice(0,3).map(t=>t.name);
  const offers = deals.slice(0,3).map(s=>{
    const price=currentPrice(s.lines);
    return '«'+s.title+'»'+(price?' por '+price:'');
  });
  const target=area ? ' para '+area.label : '';
  const offerText=offers.length ? 'Ahora tenemos en promoción '+new Intl.ListFormat('es').format(offers)+'.'
    : 'Ahora mismo no tenemos una promoción de relleno'+target+'.';
  if (priceOnly && !deals.length) {
    const treatment=treatments[0];
    return 'El precio'+target+' se tendría que confirmar con la clínica.'+(treatment ? ' Hacemos '+treatment.name[0].toLocaleLowerCase('es')+treatment.name.slice(1)+'.' : '');
  }
  if (!names.length) return offerText + (deals.length ? ' ¿Qué te gustaría saber?' : ' ¿Quieres que mire horarios para una valoración?');
  const examples = names.map(n=>n[0].toLocaleLowerCase('es')+n.slice(1));
  return offerText+' '+(deals.length?'También hacemos ':'En la clínica hacemos ')+new Intl.ListFormat('es').format(examples)+'.'+
    (area && treatments.length===1?' '+treatments[0].description:' ¿Qué zona te interesa?');
}

function fillerFollowup(fields, history, question) {
  const q=words(question);
  const explain=/\b(?:explicar\w*|explicas|cuentame|en que consist\w*|para que sirve)\b/.test(q);
  if (!explain && !/\b(?:haceis|ofreceis|teneis|realizais) (?:ese|este|el) tratamiento\b/.test(q)) return null;
  const lastSubject=history.filter(m=>m.role==='user' && (filler.test(words(m.text)) || fillerArea(m.text))).at(-1);
  if (!lastSubject || !filler.test(words(lastSubject.text))) return null;
  const treatments=fillerTreatments(fields,fillerArea(lastSubject.text)).slice(0,3);
  if (!treatments.length) return null;
  if (!explain) return 'Sí. Hacemos '+new Intl.ListFormat('es').format(treatments.map(t=>t.name[0].toLocaleLowerCase('es')+t.name.slice(1)))+'. ¿Qué te gustaría saber?';
  const details=treatments.slice(0,2).map(t=>{
    if (/^valoración y posible relleno cuando lo que se quiere tratar es /i.test(t.description))
      return t.description.replace(/^valoración y posible relleno cuando lo que se quiere tratar es /i,'El equipo valora el relleno cuando hay ').replace(/cuando hay el /,'cuando hay ');
    if (/^remodelación estética del perfil de la nariz mediante relleno/i.test(t.description))
      return 'La '+t.name.toLocaleLowerCase('es')+' permite trabajar el perfil de la nariz con relleno cuando está indicado.';
    return t.name+'. '+t.description;
  });
  return details.join(' ')+' ¿Quieres que mire horarios para una valoración?';
}

function currentPrice(lines) {
  const priced = (lines || []).map(line => line.replace(/\*\*/g, '').trim()).find(line =>
    /\d\s*(?:€|euros?|\$|£)/i.test(line) && !line.includes('http') &&
    !/^(?:antes|ahorro|descuento|vigencia|validez)\b/i.test(line));
  if (!priced) return null;
  const current = priced.replace(/\s*\((?:antes|precio anterior|precio habitual)\b[^()]*\)/giu, '')
    .replace(/\s*\b(?:antes|precio anterior)\s*[:\d].*$/iu, '')
    .replace(/^precio\s*:\s*/iu, '').replace(/[.\s]+$/, '').replace(/ · /g, ', ');
  return current && current.length <= 320 ? current : null;
}

// Use a single patient-facing fact approved for this offer. An ad name can
// identify a service, but cannot supply its price or clinical description.
function pricedAfterAssessment(offer) {
  return !currentPrice(offer?.terms) && offer?.terms?.some(line =>
    /\b(?:presupuesto (?:personalizado )?(?:(?:se (?:concreta|define|prepara) )?(?:tras|despues de|segun)) (?:la |una )?valoracion|valoracion\b.{0,60}\bpresupuesto individual)\b/.test(words(line)) &&
    !/\b(?:no|nunca)\b.{0,35}\bpresupuesto\b/.test(words(line)));
}

function refersToQuotedProcedure(section, message) {
  if (!section || !pricedAfterAssessment({terms:section.lines})) return false;
  const name = require('./leadAssistantClinicFacts.service').namedTariff(message);
  if (!['operacion','cirugia','intervencion'].includes(name)) return false;
  return /\b(?:cirujan[oa]|cirugia|intervencion|quirurgic[oa])s?\b/.test(words([section.title,...section.lines,section.guide].join(' ')));
}

// A short price question refers to the last choice. A named fee, dose or
// different treatment must still go through its own approved terms.
function asksOfferPrice(message) {
  const text = words(message)
    .replace(/^(?:(?:hola|buenas|y|pero|entonces|por favor|dime|(?:me |nos )?(?:puedes|podeis|podrias|podriais) (?:decir|indicar)(?:me|nos)?|(?:quiero|queria|quisiera|me gustaria) saber) )+/, '')
    .replace(/(?: (?:por favor|aproximadamente|mas o menos|en total|orientativ[oa]|aproximad[oa]))+$/, '');
  return /^(?:(?:(?:el|su|que|cual es (?:el|su)) )?(?:precio|importe|coste)(?: tiene)?|(?:cuanto|que) (?:cuesta|vale|sale)|a cuanto (?:sale|asciende)|cuanto es)$/.test(text);
}

function assessmentQuote(offer, message, history = []) {
  if (!pricedAfterAssessment(offer)) return null;
  const text = words(message);
  const visit = asksConsultationFee(message,history) || /^(?:(?:y|pero|no) )*(?:la|esa) (?:primera visita|consulta|valoracion)(?: digo)?$/.test(text);
  const named = require('./leadAssistantClinicFacts.service').namedTariff(message);
  const namesCurrentOffer = named && promotionNames(offer.title).some(title => (' '+title+' ').includes(' '+named+' '));
  const price = asksOfferPrice(message) || namesCurrentOffer ||
    /^(?:(?:y|pero|entonces) )*(?:cuanto (?:(?:me|nos) )?(?:vale|cuesta|sale|valdria|costaria|saldria)|(?:el )?precio de) (?:la (?:operacion|cirugia|intervencion)|el tratamiento|este tratamiento)(?: por favor)?$/.test(text);
  if (!visit && !price) return null;
  const estimate = 'El presupuesto de «'+displayTitle(offer)+'» se concreta después de la valoración.';
  const fee = offer.saleTerms?.valuationText;
  if (visit && !fee) return null;
  const recent = history.filter(m=>m.role==='assistant').slice(-3);
  const repeat = recent.some(m=>m.text.includes(estimate));
  const alreadyOffered = recent.at(-1)?.text.endsWith(appointmentInvitation.trim());
  const invitation = alreadyOffered ? ' ¿Te miro horarios?' : appointmentInvitation;
  if (visit) return fee+invitation;
  const conditions = fee && !recent.some(m=>m.text.includes(fee)) ? fee : null;
  const explicitProcedure = ['operacion','cirugia','intervencion'].includes(named);
  const treatment = repeat && explicitProcedure ? 'Para la intervención, el equipo te dará un presupuesto en la valoración.' : estimate;
  return [treatment,conditions].filter(Boolean).join(' ')+invitation;
}

function introduceOffer(fields, offer, previous = '', fromAd = false) {
  const title = displayTitle(offer);
  const { guideSentences, benefitHeading, procedureHeading } = require('./leadAssistantTreatmentExplanation.service');
  const coordinatedByTeam = tableRows(fields.booking || '',[/promocion|oferta/,/persona|profesional/])
    .some(([name,person]) => words(name) === words(offer.title) && /^equipo\b/.test(words(person)));
  const invitation = coordinatedByTeam
    ? ' '+require('./leadAssistantTreatmentOptions.service').teamQuestion
    : appointmentInvitation;
  const price = currentPrice(offer.terms);
  const details = [
    guideSentences(offer, benefitHeading)[0],
    guideSentences(offer, procedureHeading)[0],
    namedClinicTreatment(fields, title)?.description,
  ];
  const detail = details.find(line => line && line.length <= 230 && !previous?.includes(line) &&
    !/[€$£]|https?:|\b(?:ficha|argumentario|lead|si (?:pregunta|la persona))\b/iu.test(line) && !price?.includes(line));
  const headline = 'La promoción de «' + title + '»' + (price ? (/^\d|^desde \d/i.test(price) ? ' es de ' : '. ') + price : '');
  const quotedAfterAssessment = pricedAfterAssessment(offer);
  if (detail && price && previous?.includes(title) && previous.includes(price))
    return detail.replace(/[.\s]+$/u,'') + '.' + invitation;
  const assessment = offer.saleTerms?.valuationText;
  return [price ? headline + '.' : (fromAd ? 'Nos escribiste por el anuncio de «' : 'Te cuento sobre «') + title + '».',
    assessment && !previous?.includes(assessment) && assessment,
    detail && detail.replace(/[.\s]+$/u,'')+'.',quotedAfterAssessment && 'El presupuesto se prepara después de la valoración.']
    .filter(Boolean).join(' ') + invitation;
}

function advertisedTreatment(fields, reference) {
  if (!reference) return null;
  const treatment = namedClinicTreatment(fields, reference);
  if (!treatment) return null;
  const tariffs = tableRows(fields.context || '', [/^(?:tratamiento|servicio)s?$/, /precio|tarifa|importe/])
    .filter(([name]) => words(name) === words(treatment.name)).map(([, line]) => line);
  const price = tariffs.length === 1 && !/pendiente|por confirmar|caducad|hasta el|https?:/iu.test(tariffs[0])
    ? tariffs[0].split(/(?<=[.!?])\s+/u)[0] : null;
  return { ...treatment, price: price && price.length <= 170 && /\d\s*(?:€|euros?|£|\$)/iu.test(price) ? price.replace(/[.\s]+$/u,'') : null };
}

function advertisedAlternatives(fields, reference) {
  const area = areaIn(reference);
  if (!area) return null;
  const adWords = words(reference).split(' ');
  const routes = require('./leadAssistantTreatmentOptions.service').catalogueRoutes(fields);
  const matches = routes.filter(row => {
    const brand = words(row.name).split(' ')[0];
    return brand.length >= 4 && adWords.includes(brand) &&
      !/^(?:tratamiento|servicio|consulta|valoracion|medicina|programa|bono|pack|sesion|facial|corporal|clinica|promo|oferta)/u.test(brand) &&
      matchesArea({title:row.name+' '+row.indication},area);
  });
  const names = [...new Set(matches.map(row=>row.name))];
  if (names.length < 2 || names.length > 3 || new Set(names.map(name=>words(name).split(' ')[0])).size !== 1) return null;
  return 'Para '+area.label+' tenemos '+new Intl.ListFormat('es',{type:'disjunction'}).format(names.map(name=>'«'+name+'»'))+'. ¿Sobre cuál quieres información?';
}

function campaignOverview(campaign) {
  // Refer to what was actually sent. Audience-specific mailings can use a
  // different name or terms from the current catalogue.
  const statements = String(campaign.offerText || '').split(/\n|(?<=[.!?])\s+/u)
    .map(line => line.replace(/\*/g,'').trim())
    .filter(line => line.length >= 12 && line.length <= 250 && /\d\s*(?:€|euros?|£|\$)/iu.test(line) &&
      /\p{L}{3}/u.test(line) && !/^(?:antes|normalmente|precio anterior|ahorro|en vez de|hola|buen[oa]s?|querid[oa])\b|https?:|@|\d[\s.-]*(?:\d[\s.-]*){8}|[¿?{}<>]|\b(?:baja|responde|escr[íi]be|contacta|llama|historia|diagnóstico personal)\b/iu.test(line));
  const fact = statements.length === 1 ? 'El WhatsApp que recibiste decía «'+statements[0].replace(/[.\s]+$/u,'')+'».' : '';
  const topics = new Intl.ListFormat('es', { type:'disjunction' }).format(campaign.options || []);
  if (topics) return [fact, '¿Quieres ver las promociones de '+topics+'?'].filter(Boolean).join(' ');
  return fact ? fact + appointmentInvitation : '¿Qué te gustaría saber sobre la promoción del WhatsApp que recibiste?';
}

// A comparison is usable only when it is an actual question and answer in this offer's guide.
function fillerComparison(offer) {
  const line = offer.guide?.split('\n').find(item => {
    const question = words(item.split('?')[0]);
    return /\b(?:por que|diferencia|compar)\w*\b/.test(question) && filler.test(question);
  });
  const answer = line?.match(/[?]»?\s*(?:\*\*)?\s*[«“"]([^»”"\n]+)[»”"]/u)?.[1];
  return answer && answer.length <= 550 ? answer.split(/(?<=[.!?])\s+/u).slice(0, 2).join(' ') : null;
}

function priceWhenDeferring(offer, message, fields) {
  const vial = pricePerVial(fields, offer, message);
  if (vial) return vial;
  const text = words(message);
  const parts = String(message).split(/[,;.!?¿¡]/u).map(words).filter(Boolean);
  const sessionPrice = /\b(?:cuanto (?:cuesta|vale|sale)|precio (?:de|del)) (?:la |el )?(?:sesion|tratamiento)\b/.test(text);
  const requestsPrice = sessionPrice || parts.some(part => /^(?:(?:solo |solamente )?(?:quiero|queria|necesito)(?: saber)? (?:el |su )?(?:precio|tarifa)(?: de (?:esa|esta|la) (?:promocion|oferta))?|cuanto (?:cuesta|vale|sale)(?: (?:esa|esta|la) (?:promocion|oferta))?)$/.test(part));
  if (!offer || !requestsPrice || /\b(?:habitual|normal|sin (?:oferta|descuento)|consulta|valoracion|financiacion|anestesia)\b/.test(text)) return '';
  const price = currentPrice(offer.terms);
  return price ? 'El precio de «' + offer.title + '» es ' + price + '.' : '';
}

function asksConsultationFee(message, history = [], assessmentBooking = false) {
  const text = withoutBookingAside(message)
    .replace(/\b(?:me|te|le|nos|os|les) cuesta (?:(?:mucho|un poco|bastante) )?(?:[a-z]{2,}(?:ar|er|ir)(?:lo|la|me|se|los|las)?|trabajo)\b/g, ' ')
    .replace(/\b(?:(?:pero|aunque|y) )?(?:(?:de momento|ahora|por ahora) )?no (?:quiero|necesito|me des|me deis|me reserves|me agendes) (?:pedir |reservar )?(?:una |la )?(?:cita|valoracion|consulta)\b/g, ' ')
    .trim();
  const visit = /\b(?:cita|valoracion|consulta|primera visita)\b/;
  const price = /\b(?:precio|cuesta|coste|cuanto (?:vale|sale)|vale dinero|gratis|gratuit[ao]|se (?:paga|cobra)|cobrais)\b/;
  // In a discussion of a treatment session, "cuánto vale y cuánto dura la cita"
  // describes that session unless a first assessment has actually been offered.
  if (!assessmentBooking && /\b(?:duracion|dura)\b/.test(text) && !/\b(?:consulta|valoracion|primera visita)\b/.test(text)) return false;
  if (visit.test(text) && price.test(text) && !/\b(?:tratamiento|producto|sesion)\b/.test(text)) return true;
  const clarification = /^(?:(?:no|pero|si) )?(?:(?:me refiero a|pregunto por|decia) )?(?:el precio de )?(?:la|esa) (?:cita|valoracion|consulta|primera visita)(?: (?:digo|decia|me refiero))?$/.test(text);
  if (clarification && (assessmentBooking || history.slice(-2).some(m => price.test(words(m.text)) || /€/.test(m.text)))) return true;
  return assessmentBooking && /^(?:y )?(?:tiene (?:algun )?(?:precio|coste)|cuanto (?:es|vale|cuesta|sale)|(?:vale|cuesta) (?:algo|dinero)|(?:es |sale )?(?:gratis|gratuita)|se (?:paga|cobra))$/.test(text);
}

function consultationFee(fields, userText, history = [], assessmentBooking = false, offer = null) {
  if (!asksConsultationFee(userText,history,assessmentBooking)) return null;
  const publishedFee = offer?.saleTerms?.valuationText;
  if (publishedFee) return publishedFee;
  const pendingFee = /(?:\b(?:confirma|consulta|comprueba)\w* (?:el |la )?(?:precio|coste|tarifa) (?:de (?:esa |la )?)?(?:consulta|valoracion|cita)\b|\b(?:precio|coste|tarifa) de (?:la |esa )?(?:cita|consulta|valoracion) (?:pendiente|por confirmar|a confirmar)\b)/;
  if (offer?.terms?.some(line=>pendingFee.test(words(line)))) return 'Recepción puede confirmarte el precio de esa valoración.';
  const fees = new Set();
  for (const line of (fields.booking || '').split('\n')) {
    const fee = words(line.replace(/^\s*si te preguntan[^,]*,\s*/iu, '').split(/,\s*los tratamientos/iu)[0]);
    if (!/\b(?:valoracion|consulta|primera visita)\b/.test(fee) ||
        /\b(?:hasta|excepto|salvo|solo|unicamente|cirujano|segun|siempre que|no es|cuando|depende|si)\b/.test(fee)) continue;
    if (/\b(?:es gratis|es gratuita|sin coste|no (?:tiene (?:ningun )?coste|tiene costo|lo tiene))\b/.test(fee)) fees.add('gratuita');
    const fixed = line.trim().replace(/\*\*/g,'').match(/^(?:[-*] )?(?:la |el precio de la )?(?:primera visita|(?:primera )?(?:valoraci[oó]n|consulta)(?: inicial)?)\s*(?:cuesta|tiene un (?:precio|coste) de|es de|:)\s*(\d+(?:[.,]\d{1,2})?\s*(?:€|euros?))\.?$/iu);
    if (fixed) fees.add(fixed[1]);
  }
  if (fees.size !== 1) return null;
  const [price] = fees;
  return price === 'gratuita' ? 'La valoración es gratuita. El tratamiento se paga aparte.' : 'La valoración cuesta '+price+'.';
}

function bookingPriceAnswer(fields, offer, message) {
  const text = words(message);
  const fee = consultationFee(fields,message,[],false,offer);
  if (fee) return fee;
  const vial = pricePerVial(fields, offer, message);
  if (vial) return vial;
  const price = offer && currentPrice(offer.terms);
  if (!price || !tariff.test(text) || /\b(?:habitual|antes|sin descuento|plazos?|financia\w*|otras?)\b/.test(text)) return '';
  if (!/\b(?:tratamiento|sesion|programa|bono|oferta|promo(?:cion)?)\b/.test(text)) return '';
  const comparingVisit = visitComparedToTreatment.test(text);
  const assessment = comparingVisit ? consultationFee(fields,'¿Cuánto cuesta la valoración?',[],false,offer) : null;
  return 'El precio de «'+offer.title+'» es '+price+'.'+(assessment ? ' '+assessment : '');
}

const zoneCounts = ['','una','dos','tres','cuatro','cinco','seis','siete','ocho','nueve'];
const barePrice = /^(?:(?:hola|buenas|y|pero|entonces|por favor|queria|quiero|quisiera|necesito|saber|me dices|dime|el|su|la|que) )*(?:precio|tarifa|cuanto (?:vale|cuesta|sale))(?: por favor)?$/;

function zonePrice(fields, text, history, treatmentName) {
  text = words(text);
  const recent = history.filter(m => m.role === 'user').slice(-3).reverse();
  const previous = recent[0] && words(recent[0].text);
  const asksZones = /\bzonas?\b/.test(text) && tariff.test(text);
  const followsZones = /^(?:y )?(?:si (?:fueran?|son) |(?:para|por|en) )?(?:una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)(?: zonas?)?$/.test(text) &&
    previous && /\bzonas?\b/.test(previous);
  const vial = /\b(?:vial|viales)\b/.test(text) && /\b(?:precio|presu|presupuesto|cuanto|cuesta|vale)\b/.test(text);
  const generic = barePrice.test(text) || (treatmentName && tariff.test(text) && !asksZones);
  if (!asksZones && !followsZones && !vial && !generic) return null;
  const namedVial = vial && text.match(/\bvial(?:es)? (?:de|del|para) (.{2,65})/);

  const numbers = [...text.matchAll(/\b(una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)\b/g)]
    .filter(m=>m[1]!=='una' || /^(?: zona\b| (?:o|y) (?:dos|tres)\b|$)/.test(text.slice(m.index+3)))
    .map(m=>zoneCounts.indexOf(m[1]));
  const sources = tableRows(fields.context || '',[/^(?:tratamiento|servicio)s?$/, /precio|tarifa/]);
  let rows = [];
  if (treatmentName) {
    rows = sources.filter(([name])=>words(name) === words(treatmentName));
  } else {
    for (const raw of [text,...recent.map(m=>words(m.text))]) {
      const question = raw.replace(/\bbotox\b/g,'neuromoduladores');
      rows = sources.filter(([name]) => words(name).split(' ').some(w =>
        w.length >= 7 && !/^(?:consulta|tratamiento|valoracion|programa|corporal|primera|promocion|servicio|expresion)/.test(w) &&
        (' '+question+' ').includes(' '+w+' ')));
      if (rows.length) break;
      if (namedVial || ((areaIn(question) || namedClinicTreatment(fields,question)) && !/\bzonas?\b/.test(question))) break;
    }
  }
  if (rows.length !== 1) {
    if (vial || generic || treatmentName) return null;
    if (rows.length || (!areaIn(text) && ![text,...recent.map(m=>m.text)].some(q=>namedClinicTreatment(fields,q))))
      return '¿De qué tratamiento quieres saber el precio por zonas?';
    return null;
  }
  const [name,price] = rows[0];
  const values = new Map();
  if (vial) {
    const perVial = price.match(/((?:desde\s+)?\d+(?:[.,]\d+)?(?:\s*[–—-]\s*\d+(?:[.,]\d+)?)?\s*(?:€|euros?))\s+(?:por|el|cada|para (?:un|1))\s+vial\b/iu);
    if (perVial) return 'La tarifa que indica la clínica es '+perVial[1]+' por vial.';
  }
  for (const m of price.matchAll(/((?:desde\s+)?\d+(?:[.,]\d+)?(?:\s*[–—-]\s*\d+(?:[.,]\d+)?)?\s*(?:€|euros?))\s+(?:para|por)\s+(una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|[1-9])\s+zonas?\b/giu)) {
    const quantity=Number(m[2]) || zoneCounts.indexOf(m[2].toLowerCase());
    values.set(quantity,values.has(quantity) ? null : m[1]);
  }
  if (generic || vial) {
    if (!values.size || [...values.values()].some(value=>!value)) return null;
    const amounts = [...values].map(([n,amount])=>amount+' para '+zoneCounts[n]+(n===1?' zona':' zonas'));
    const reference = (treatmentName ? 'Como referencia, la clínica indica ' : 'Para «'+name+'», la referencia de la clínica es ')+
      new Intl.ListFormat('es').format(amounts)+'.';
    if (vial) return 'No tengo un precio por vial. '+reference+' '+require('./leadAssistantTreatmentOptions.service').teamQuestion;
    return reference+' El presupuesto para tu caso se concreta en la valoración.';
  }
  if (!values.size) return 'Para «'+name+'» el equipo tendría que confirmarte el precio por zonas.';
  if (!numbers.length) return '¿Para cuántas zonas de «'+name+'» quieres saber el precio?';
  const quotes=[...new Set(numbers)].map(n=>{
    const label='para '+zoneCounts[n]+(n===1?' zona':' zonas');
    return values.get(n) ? label+' la referencia es '+values.get(n) : label+' el equipo tendría que confirmarte el importe';
  });
  return 'Sobre «'+name+'», '+quotes.join(' y ')+'.';
}

function pricePerVial(fields, offer, message, history = []) {
  const query = withoutBookingAside(message);
  if (!tariff.test(query) || !/\b(?:(?:por(?: cada| un)?|cada|un|el) vial(?:es)?|precio del vial)\b/.test(query)) return null;
  const ordinary = require('./leadAssistantClinicFacts.service').regular.test(query);
  const price = !ordinary && currentPrice(offer?.terms);
  const published = price && price.match(/((?:desde\s+)?\d+(?:[.,]\d+)?\s*(?:€|euros?))\s+(?:por|el|cada)\s+vial\b/iu);
  if (published) return 'El precio de la promoción es ' + published[1] + ' por vial.';
  const written = fields && zonePrice(fields, query, history, offer?.title);
  return written || 'El equipo puede confirmarte el precio por vial en la valoración.';
}

function linesOffer(fields, entries, text) {
  if (!/\b(?:arrugas?|lineas (?:finas|de expresion))\b/.test(text)) return null;
  const concerns = /\b(?:arrugas?|lineas (?:finas|de expresion))\b/;
  const options = entries.filter(s=>concerns.test(words(s.title)) || (s.guide || '').split('\n').some(line =>
    /^(?:[-*]\s*)?(?:\*\*)?(?:en qu[eé] lo puedes notar|objetivos?|beneficios?)\b/i.test(line) &&
    concerns.test(words(line)) && !/\b(?:no|sin|excepto)\b/.test(words(line))));
  const expression = configuredTreatments(fields).find(t=>/\b(?:arrugas|lineas) de expresion\b/.test(words(t.name)));
  if (!options.length && expression && /\b(?:frente(?! (?:a|al)\b)|entrecejo)\b/.test(text) && /\b(?:frente|entrecejo)\b/.test(words(expression.description)))
    return 'Para esa zona, la clínica ofrece «'+expression.name+'». '+expression.description+
      ' No tengo una promoción confirmada para esa valoración. ¿Quieres que mire horarios para una valoración?';
  if (!options.length && !expression) return null;
  const fine = options.some(s=>/\blineas finas\b/.test(words(s.guide || s.title)));
  const topic = options.length ? 'La promoción que menciona '+(fine ? 'las líneas finas' : 'las arrugas')+' es '+treatmentAlternatives(options.slice(0,2))+'.' : 'No tengo una promoción confirmada para las arrugas de expresión.';
  const service = expression ? expression.description.replace(/^Consulta para /u,'En consulta el equipo puede ') : '';
  return [topic,service,options.length && service && fine ? '¿Te preocupan más las que se marcan al gesticular o las líneas finas de la piel?' : '¿Qué te gustaría saber?'].filter(Boolean).join(' ');
}

function offerClarification(fields,offer,question,history,timezone,selectedPackage) {
  const text = words(question);
  const asksToCompare = /\b(?:comparar|comparame|compara|diferencias?)\b/.test(text) && /\b(?:cantidad|precio|importe|ml)\b/.test(text);
  const asksForBoth = /\b(?:teneis|tienes|hay|ofreceis)\b/.test(text) && /\bpara .+ y (?:para )?.+/.test(text) &&
    !/\b(?:no|solo|en vez de|sirve|riesgo|podria|puedo|reduce|mejora)\b/.test(text);
  if (asksToCompare || asksForBoth) {
    const sections = [...offerSections(fields.promotions).values()].filter(s=>isOfferActive(s,{timezone}));
    const family = sections.filter(s=>{
      const parts = words(s.title).match(/^(.+?) para (.+)$/);
      return parts && parts[1].length>=7 && text.includes(parts[1]) &&
        parts[2].split(' ').some(w=>w.length>=4 && (' '+text+' ').includes(' '+w+' '));
    });
    if (family.length===2 && family.every(s=>currentPrice(s.lines)) &&
        (!asksForBoth || words(family[0].title).split(' para ')[0]===words(family[1].title).split(' para ')[0])) {
      if (asksForBoth && !asksToCompare) return 'Sí, tenemos '+treatmentAlternatives(family)+'. ¿Sobre cuál quieres saber más?';
      return family.map(s=>'«'+s.title+'». '+currentPrice(s.lines)+'.').join(' ');
    }
  }
  if (!offer) return null;
  const previous = words(history.filter(m => m.role === 'user').at(-1)?.text);
  const others = /\b(?:que mas (?:tienes|teneis|hay)|que otras (?:promos|ofertas)|otras (?:promos|promociones|ofertas))\b/;
  if (others.test(text) || (others.test(previous) && /^(?:promos?|promociones|ofertas?)$/.test(text))) {
    const alternatives = [...offerSections(fields.promotions).values()].filter(s =>
      isOfferActive(s,{timezone}) && s.title !== offer.title);
    if (!alternatives.length) return 'Ahora mismo esta es la única promoción vigente que tengo confirmada.';
    if (!others.test(text) && alternatives.length > 1) return 'Por ejemplo, están '+treatmentAlternatives(alternatives.slice(0,2))+'. ¿Te interesa alguna de esas dos?';
    return 'También tenemos '+new Intl.ListFormat('es').format(alternatives.slice(0,4).map(s=>'«'+s.title.split(' · ')[0]+'»'))+'. ¿Cuál te interesa?';
  }
  const content = [...(offer.terms || []),offer.guide || ''].join('\n').replace(/\*\*/g,'');
  const price = currentPrice(offer.terms);
  const packagePrice = selectedPackage && /^(?:(?:y|pero|entonces) )?(?:cuanto (?:sale|cuesta|vale|es)|(?:que |el )?(?:precio|importe)(?: tiene)?)(?: (?:el |la )?(?:programa|pack|bono|promocion|oferta))?$/.test(text);
  if (offer.recalledOrigin && /^(?:(?:no|mejor|si|prefiero|quiero|volvamos a|vuelvo a) )*(?:la|el|lo) (?:(?:promo(?:cion)?|oferta|tratamiento) )?(?:del|de la) (?:anuncio|reel|publicacion)$/.test(text))
    return introduceOffer(fields,offer,'',true);
  const adPrice = offer.recalledOrigin && /\b(?:precio|importe|cuanto (?:era|eran|cuesta|sale|vale|costaba))\b/.test(text) &&
    !/\b(?:antes|usual|habitual|sin oferta|por sesion|valoracion|consulta)\b/.test(text);
  if (price && (packagePrice || adPrice)) return 'El precio de «'+offer.title.split(' · ')[0]+'» es '+price.split(/[.!?](?:\s|$)/u)[0]+'.';
  if (price && /precio.{0,20}por sesion.{0,32}bono/.test(text))
    return 'La oferta de «'+offer.title+'» figura como '+price+'.';
  if (price && /\b(?:cuanto cuesta|precio|importe)\b/.test(text) && /\b(?:de la oferta publicada|a la segunda y no|a la primera y no)\b/.test(text))
    return 'El precio de «'+offer.title+'» es '+price+'.';
  if (/\b(?:ultimo dia|fecha limite|plazo de compra|cuando (?:caduca|termina))\b/.test(text) && /\b(?:promo\w*|tratamiento|compra|canje)\b/.test(text)) {
    const sale = offer.saleTerms;
    if (sale?.saleEnd) {
      const day=new Intl.DateTimeFormat('es-ES',{timeZone:'UTC',day:'numeric',month:'long',year:'numeric'}).format(new Date(sale.saleEnd+'T12:00:00Z'));
      return 'El plazo de compra termina el '+day+'. '+(sale.redemptionText || 'El equipo tendría que confirmarte hasta cuándo puedes hacerte el tratamiento.');
    }
    return 'El último día para comprar y el plazo para hacerte el tratamiento pueden ser distintos. El equipo tendría que confirmar las fechas de esta oferta.';
  }
  if (/\b(?:ml|mililitros?)\b/.test(text) && /\b(?:enteros|reparten|por zona)\b/.test(text) && !/\bojos?\b/.test(text)) {
    const distribution = (offer.terms || []).flatMap(line=>line.split(/(?<=[.!?])\s+/u))
      .find(line=>/\bml\b.*\brepart(?:en|ir)\b/iu.test(line) && !/[?¿]|https?:/iu.test(line));
    if (distribution) return (text.includes('misma oferta') ? 'La de «'+offer.title+'» es otra promoción. ' : '')+distribution.trim();
  }
  if (/\b(?:que incluye|que entra|en que consiste)\b/.test(text) &&
      /\b(?:programa|la higiene|esta higiene|este tratamiento)\b/.test(text) && price &&
      !/\b(?:anestesia|revision|garantiza|reembols|financia|coste adicional)\b/.test(text)) {
    const {guideSentences,procedureHeading}=require('./leadAssistantTreatmentExplanation.service');
    const procedure = guideSentences(offer,procedureHeading)[0];
    return '«'+offer.title.split(' · ')[0]+'». '+price+'.'+(procedure && !price.includes(procedure) && !/\b\d+ [a-záéíóúñ]+, \d+ /iu.test(price) ? ' '+procedure : '');
  }
  const limit = content.match(/\bhasta (?:\d+|dos|tres|cuatro) zonas?\b/i)?.[0];
  const asksAreas = /\b(?:que zonas|cuales (?:son las zonas|lo puedo aplicar)|(?:en|para) (?:que|cuales) (?:zonas|se puede)|donde (?:se puede|puedo) (?:hacer|aplicar))\b/.test(text);
  const suggested = /^(?:(?:y |pero )?(?:en|para) (?:el|la|los|las|mi|mis) [a-z ]{2,45})$/.test(text);
  if (limit && (asksAreas || (suggested && /\b(?:zonas?|aplicar|cuales)\b/.test(previous)) || /\b(?:ojete|ano|perianal|genitales)\b/.test(text))) {
    const zones = content.match(/^(?:[-*]\s*)?zonas (?:incluidas|permitidas|aplicables|de aplicaci[oó]n)\s*[:.]\s*([^\n!?]{2,180})$/imu)?.[1]?.trim();
    if (zones) return 'Las zonas indicadas para la promoción son '+zones.replace(/[.]+$/,'')+'.';
    const lastAreaReply = history.filter(m=>m.role==='assistant').at(-1)?.text || '';
    if (asksAreas && /no tengo una lista confirmada de zonas/i.test(lastAreaReply))
      return 'El programa abarca '+limit+'. El personal sanitario puede confirmar si se aplica a la zona que te interesa. ¿Qué zona tienes en mente?';
    if (asksAreas && /(?:no especifica|no aparece el listado)/i.test(lastAreaReply))
      return 'No tengo una lista confirmada de zonas. ¿Quieres que mire horarios para que puedas consultarlo en una primera valoración?';
    if (suggested) return 'Esa zona tendría que confirmártela el equipo en la valoración. ¿Quieres que mire horarios para una primera valoración?';
    return 'El programa permite tratar '+limit+', pero la clínica no especifica cuáles. En la valoración pueden confirmarte si incluye la zona que te interesa.';
  }
  if (/\bpauta\b/.test(text) && /\bpauta nutricional escrita\b/i.test(content) && /consulta individual de nutrici[oó]n se distinguen|incluye nutricionista/i.test(content)) {
    return 'El programa incluye una pauta nutricional escrita. '+(/\bestricta\b/.test(text) ? 'La clínica no indica que tengas que seguir una dieta estricta. ' : '')+'Una consulta individual de nutrición se valora aparte.';
  }
  if (/^(?:y )?(?:los )?controles$/.test(text) || /\b(?:cuando|cuantos|que medis)\b.*\bcontroles\b/.test(text)) {
    const timing = content.match(/controles (al inicio[^.\n]{3,110})\./iu);
    const reason = content.match(/Los controles sirven para [^.\n]{3,130}\./iu);
    if (timing && reason) return 'Se hacen '+timing[1]+'. '+reason[0].replace(/^Los controles sirven/u,'Sirven');
  }
  return null;
}

function catalogueReply({ fields, offer, history, userText, timezone, subjectArea }) {
  const text = words(userText);
  const area = fillerArea(text);
  const contextArea = area || subjectArea || history.filter(m => m.role === 'user').map(m => areaIn(m.text)).filter(Boolean).at(-1);
  const zoned = !offer && zonePrice(fields,withoutBookingAside(userText),history);
  if (zoned) return zoned;
  if (!offer && !contextArea && barePrice.test(text) &&
      !history.filter(m=>m.role==='user').slice(-3).some(m=>namedClinicTreatment(fields,m.text) || require('./leadAssistantClinicFacts.service').namedTariff(m.text))) {
    return history.some(m=>m.role==='assistant' && /tratamiento|oferta|promo/i.test(m.text))
      ? 'Para darte el precio necesito saber qué te interesa. ¿Recuerdas la zona o qué aparecía en el anuncio?'
      : '¿De qué tratamiento o promoción quieres saber el precio?';
  }
  const quotedDeal = asksIfPriceApplies(userText);
  const pricing = tariff.test(text) || quotedDeal;
  if (offer && /\b(?:se me va de presupuesto|(?:mas|algo) (?:barat\w*|economic\w*)|no me lo puedo permitir|me parece car[oa])\b/.test(text)) {
    const title = offer.title.split(' · ')[0];
    return 'Te entiendo. Para «' + title + '» solo tengo confirmada la tarifa de esta promoción. ' +
      'Si te encaja otra opción, podemos mirar qué más hay para la zona que te interesa.';
  }
  if (offer && /\b(?:pagar|dividir el pago|fraccionar el pago)\b.{0,32}\b(?:dos|tres|varias|cuotas|plazos|veces)\b/.test(text) &&
      !/\b(?:cuotas?|plazos?|fraccion\w*|financi\w*)\b/.test(words((offer.terms || []).join(' ')))) {
    const finance = (fields.context || '').split('\n').some(line =>
      /\b(?:ofrecemos|tenemos|disponemos de) (?:opciones de )?financiacion\b/.test(words(line)));
    return (finance ? 'La clínica ofrece financiación. ' : '') +
      'Para esta promoción, el equipo tendría que confirmarte en cuántos pagos se puede dividir y el importe de cada uno.';
  }
  if (offer && /\b(?:el mes que viene|el que viene|el proximo mes|mas adelante)\b/.test(text) &&
      /\b(?:precio|oferta|promo\w*|manten\w*|vigencia|canje\w*)\b/.test(text)) {
    if (offer.saleTerms?.redemptionText) return offer.saleTerms.redemptionText;
    const fee = currentPrice(offer.terms)?.match(/\d+(?:[.,]\d+)?\s*(?:€|euros?)/i)?.[0];
    return (fee ? 'El precio de la promoción es ' + fee + '. ' : '') +
      'Para una visita el mes que viene, el equipo tendría que confirmarte si puede mantener esas condiciones.';
  }
  if (pricing && /\b(?:valoracion|consulta|primera visita)\b/.test(text)) return null;
  const followup=fillerFollowup(fields,history,userText);
  if (followup) return followup;
  if (!offer && pricing && contextArea && /^(?:y )?(?:cuanto (?:cuesta|vale|sale)|(?:el )?precio de) (?:el |la )?(?:tratamiento|sesion)$/.test(text)) {
    const options = activeInArea(offerSections(fields.promotions),contextArea,{timezone}).map(([,s])=>s);
    if (options.length) return 'Para '+contextArea.label+' tenemos '+treatmentAlternatives(options.slice(0,4))+'. ¿Te referías a '+(options.length === 1 ? 'ese tratamiento' : 'alguno de ellos')+'?';
  }
  if (offer && area && /^(?:(?:pero|y|entonces) )?que (?:teneis|hay|ofreceis) para (?:el |la |los |las )?[a-z]+$/.test(text)) {
    const options=activeInArea(offerSections(fields.promotions),area,{timezone}).map(([,item])=>item);
    if (options.length) return 'Para '+area.label+' tenemos '+treatmentAlternatives(options.slice(0,5))+'. ¿Qué te gustaría saber?';
  }
  const previous = history.filter(m=>m.role==='assistant').at(-1)?.text || '';
  const comparesProperties = /\b(?:comparar\w*|compara(?:n|s|me|is)?|comparacion\w*|disting\w*|diferenc\w*)\b/.test(text);
  const wantsComparison = comparesProperties || /(?:recomiend|aconsej|compar|para (?:que|cada)|mejor)/.test(text);
  const foreheadLines = area?.name==='frente' && /arrugas?|lineas/.test(text);
  const listed = wantsComparison || foreheadLines ? listedOffers(fields,previous,{timezone}) : [];
  if (wantsComparison && listed.length >= 2) {
    const {guideSentences,benefitHeading,procedureHeading}=require('./leadAssistantTreatmentExplanation.service');
    const previouslyCompared = previous.endsWith('¿Qué te gustaría mejorar en concreto?');
    const statements=listed.slice(0,3).map(({section})=>{
      const detail=guideSentences(section,previouslyCompared ? procedureHeading : benefitHeading)[0];
      return detail ? '«'+section.title.split(' · ')[0]+'». '+detail : null;
    });
    if (statements.every(Boolean)) {
      const facts=statements.join(' ');
      if (facts.length<820 && !history.some(m=>m.role==='assistant' && m.text.includes(facts)))
        return facts+(previouslyCompared ? ' ¿Quieres que mire horarios para una valoración?' : ' ¿Qué te gustaría mejorar en concreto?');
    }
  }
  if (area && /\bsin (?:agujas|pinchazos)\b/.test(text) && /\b(?:limpiar|limpieza|higiene)\b/.test(text)) {
    const matching=activeInArea(offerSections(fields.promotions),area,{timezone}).map(([,s])=>s).filter(s=>
      /\b(?:limpieza|higiene)\b/.test(words(s.title)) && s.lines.some(line=>/\bsin agujas\b/.test(words(line))));
    if (matching.length===1 && currentPrice(matching[0].lines)) {
      const s=matching[0];
      return 'Para la limpieza del rostro figura «'+s.title+'». '+currentPrice(s.lines)+'.';
    }
  }
  const asksOffer = promotion.test(text);
  const asksFiller = filler.test(text);
  if (!offer && !asksOffer && !pricing && !/[¿?]/.test(userText) &&
      /^(?:(?:hola|buenas) )?(?:estoy mirando|me interesa|queria informacion sobre)\b/.test(text)) {
    const treatment = namedClinicTreatment(fields,userText);
    if (treatment) return treatment.description.replace(/^Consulta para /u,'En la consulta el equipo puede ')+' ¿Qué te gustaría saber?';
  }
  if (!offer) {
    const family = treatmentFamily(offerSections(fields.promotions), userText, {timezone});
    if (family.length > 1)
      return 'Puedes elegir entre '+treatmentAlternatives(family.map(([,section])=>section))+'. ¿Quieres que mire horarios para una valoración?';
  }
  if ((asksOffer || (foreheadLines && listed.length) || browsing.test(text) || browsesWholeArea(userText,area) || (asksFiller && pricing)) &&
      (!comparesProperties || asksOffer || pricing) &&
      (!offer || browsesUnspecifiedOffers(text) || (asksFiller && !filler.test(words(offer.title)))) && (!/\b(?:anuncio|publicacion|reel)\b/.test(text) || (area && asksOffer))) {
    const entries = activeInArea(offerSections(fields.promotions), contextArea, { timezone }).map(([, section]) => section);
    const forLines = (asksOffer || (foreheadLines && listed.length)) && !asksFiller && linesOffer(fields,entries,text);
    if (forLines) return forLines;
    if (asksFiller) return fillerOptions(fields,contextArea,entries,pricing && !asksOffer);
    const named = namedTreatmentRequest(fields,userText);
    if (named && !entries.some(s => promotionNames(s.title).includes(words(named.name))))
      return 'Ahora mismo no tenemos una promoción de '+named.name+'. Sí hacemos ese tratamiento. '+named.description+' ¿Quieres que mire horarios para una valoración?';
    if (!entries.length) return contextArea ? 'No encuentro una promoción vigente para ' + contextArea.label + '.' : 'No veo promociones vigentes en el catálogo de la clínica.';
    const names = entries.slice(0, 5).map(displayTitle);
    if (names.length === 1) {
      const terms = currentPrice(entries[0].lines);
      return 'Para ' + (contextArea?.label || 'esa consulta') + ' tenemos «' + names[0] + '».' +
        (terms ? ' ' + terms + '.' : '') + ' ¿Qué te gustaría saber?';
    }
    if (area?.name === 'cutis' && names.length > 1 && previous.includes(names[0])) {
      return 'Para el cutis puedes elegir entre '+treatmentAlternatives(entries.slice(0,5))+'. ¿Cuál te interesa?';
    }
    if (names.length > 1 && previous.includes(names[0]) && browsing.test(text))
      return 'Puedes elegir por zona. Tenemos ' + new Intl.ListFormat('es').format(names) + '. ¿Qué parte te interesa?';
    return (contextArea ? 'Para ' + contextArea.label + ' tenemos ' : 'Entre las promociones vigentes están ') +
      new Intl.ListFormat('es').format(names) + '. ¿Cuál te gustaría ver?';
  }
  if (!offer) return null;
  const selectedName = text.replace(/^(?:hola |buenas )?/u,'')
    .replace(/^(?:(?:quiero|quisiera|queria|me gustaria) )?(?:mas )?(?:info(?:rmacion)?|consultar|saber mas)(?: (?:de|del|sobre|para))? |^me interesa(?: el tratamiento de)? /u,'')
    .replace(/^(?:el|la|los|las) /u,'');
  if (promotionNames(offer.title).includes(selectedName)) return introduceOffer(fields, offer, previous);
  const comparing = asksFiller || /\b(?:recomiendas de los dos|diferencia entre (?:los|las) dos)\b/.test(text);
  if (comparing && !filler.test(words(offer.title))) {
    const comparison = fillerComparison(offer);
    if (comparison) {
      if (/recomiend|de los dos|para mi/.test(text)) return comparison + appointmentInvitation;
      if (/me dijeron|creia|no (?:es|eran|son)|me has dicho/.test(text))
        return 'Son tratamientos distintos. La promoción es de «' + offer.title + '». El relleno se valora aparte.';
      return 'La promoción es de ' + offer.title + '. La ficha habla del relleno como otra opción que se valora por separado.';
    }
  }
  const price = currentPrice(offer.terms);
  if (price && pricing && /\b(?:cuanto (?:tiempo )?dura|duracion)\b/.test(text)) {
    const duration = (offer.description || '').match(/\b\d{1,3}\s*(?:minutos?|min\b|horas?)\b/i)?.[0];
    const priceOnly = price.match(/\d+(?:[.,]\d+)?\s*(?:€|euros?)/i)?.[0];
    if (duration && priceOnly) return 'Cuesta ' + priceOnly + ' y dura ' + duration + '.';
  }
  if (price && /\b(?:que incluye|que entra|en que consiste la (?:oferta|promocion))\b/.test(text) &&
      !/\b(?:valoracion|consulta|anestesia|revision|financiacion)\b/.test(text)) {
    const detail = price.split(/, (?=\d+ (?:sesi[oó]n(?:es)?|citas?|ml)\b)/i);
    if (detail.length > 1 && /[€£$]|euros?/i.test(detail[0]))
      return 'La oferta de «' + offer.title + '» incluye ' + detail.slice(1).join(', ') + ' por ' + detail[0] + '.';
  }
  const selecting = area && (text.split(' ').length <= 4 || /\b(?:algo para|me interesa)\b/.test(text));
  if (!price || !(asksOffer || pricing || selecting || reference.test(text)) ||
      /\b(?:fotos?|imagen\w*|contraindic\w*|duele|embaraz\w*|caduc\w*|otra zona|cuanto dura|financi\w*)\b/.test(text)) return null;
  if (pricing) return /^\d|^desde \d/i.test(price) ? 'El precio de «' + displayTitle(offer) + '» es ' + price + '.' : price + '.';
  if (reference.test(text) && previous.includes(offer.title))
    return 'La de «' + offer.title + '», por ' + price + '.' + appointmentInvitation;
  if (reference.test(text) || (asksOffer && previous.includes(offer.title)))
    return 'Sí, la que está en promoción es «' + offer.title + '». Son ' + price + '.' + appointmentInvitation;
  return introduceOffer(fields, offer, previous);
}

module.exports = { introduceOffer, asksOfferPrice, asksAboutArea, assessmentQuote, refersToQuotedProcedure, packagedTreatment, advertisedTreatment, advertisedAlternatives, campaignOverview, asksWhichOffers, offerClarification, namedDefinition, definitionSubject, definitionOffers, fillerComparison, listedOffers, listedPosition, otherOffersForArea, selectedListedOffer, currentPrice, namedClinicTreatment, visitComparedToTreatment, bookingPriceAnswer, treatmentFamily, treatmentAlternatives, asksConsultationFee, areaSelection, asksFillerOffer, isFillerOffer, namedTreatmentRequest, fillerArea, browsesWholeArea, catalogueReply, consultationFee, matchesArea, priceWhenDeferring, zonePrice, hyaluronicClarification, choseFacialOffer, promotionNames, campaignOptionReply, pricePerVial };

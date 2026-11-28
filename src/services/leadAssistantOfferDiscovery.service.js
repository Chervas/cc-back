'use strict';

const { normalize } = require('./leadAssistantCalendar.service');
const { areaIn } = require('./leadAssistantConversationPolicy.service');
const { offerSections, isOfferActive } = require('./leadAssistantPromotionImages.service');

const promotion = /\b(?:promos?|promocion\w*|ofertas?|descuentos?)\b/;
const browsing = /\b(?:que (?:tienes|teneis|hay|ofreceis)|cuales (?:hay|teneis)|que opciones|ver (?:las |el )?(?:opciones|catalogo)|ensename (?:las|los)|que me podeis ofrecer)\b/;
const reference = /^(?:(?:pues|pero|si) )?(?:de lo que (?:hemos dicho|hablabamos)|l[oa] de (?:antes|la que hablamos)|la que (?:hemos dicho|te dije)|te pregunto|esa misma|eso mismo)$/;
const tariff = /\b(?:precios?|tarifas?|cuanto (?:vale|cuesta|es|sale)|(?:cuesta|vale) (?:algo|dinero)|tiene (?:un )?coste|es gratis|es gratuita)\b/;
const visitComparedToTreatment = /\b(?:cita|valoracion|consulta) (?:o|y) (?:por |para |del? |de )?(?:la |el )?(?:sesion|tratamiento)\b/;
const filler = /\b(?:rellenos?|hialuronico)\b/;
const facial = /\b(?:rostro|facial|cara|labios?|ojos?|ojeras?|periocular|cejas?|nariz|pomulos?)\b/;
const appointmentInvitation = ' ¿Quieres que mire horarios para una valoración?';

function words(value) {
  return normalize(value).replace(/\b(?:promso|pormos|prmos|prmo)\b/g, 'promos');
}

function matchesArea(section, area) {
  if (!area) return true;
  const title = normalize(section.title);
  if (area.name === 'cutis') return /\b(?:cutis|facial|rostro|piel de la cara)\b/.test(title);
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
  if (typed === word) return true;
  if (Math.abs(typed.length - word.length) > 1 || typed.slice(0,3) !== word.slice(0,3)) return false;
  let i = 0;
  while (i < typed.length && typed[i] === word[i]) i++;
  if (typed.length !== word.length) {
    const [longer, shorter] = typed.length > word.length ? [typed,word] : [word,typed];
    return longer.slice(i+1) === shorter.slice(i);
  }
  return typed.slice(i+1) === word.slice(i+1) ||
    (typed[i] === word[i+1] && typed[i+1] === word[i] && typed.slice(i+2) === word.slice(i+2));
}

function treatmentFamily(sections, message, options) {
  const tokens = words(message).split(' ');
  if (tokens.length > 9) return [];
  const area = areaIn(message);
  return [...sections].filter(([,section]) => {
    const first = words(section.title).split(' ')[0];
    if (first.length < 7 || /^(?:tratamiento|programa|promocion|valoracion|consulta|diagnostico|servicio|oferta)s?$/.test(first)) return false;
    return tokens.some(token => token.length >= 6 && sameCatalogueWord(token,first)) &&
      (!area || matchesArea(section,area)) && isOfferActive(section,options);
  });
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

function areaSelection(sections, entry, options) {
  const text = words(entry.text);
  const area = areaIn(text);
  if (!area || ['rostro','cutis'].includes(area.name) || /\b(?:reducir|papada|volumen|grasa|alerg\w*|dolor|despues|no quiero|no me interesa)\b/.test(text)) return null;
  if (!(promotion.test(text) || asksIfPriceApplies(entry.text) || text.split(' ').length <= 4 || /\b(?:que entra|que incluye|algo para|me interesan?|opciones para|sobre todo|(?:info|informacion) (?:de|sobre|para)|para (?:la zona|debajo|el contorno))\b/.test(text))) return null;
  const matches = activeInArea(sections, area, options).filter(([, section]) =>
    !filler.test(text) || filler.test(words(section.title)));
  return matches.length === 1 ? matches[0][0] : null;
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
  const tokens = [...new Set(text.trim().split(' '))].filter(word => word.length >= 6 &&
    !/^(?:valoracion|evaluacion|tratamiento|consulta|quisiera|quiero|gustaria|primera|visita|reservar|agendar|horario|disponibl)\w*$/.test(word));
  const matching = configuredTreatments(fields).filter(({name}) => {
    const title = ' '+words(name)+' ';
    return text.includes(title) || tokens.filter(word => title.includes(' '+word+' ')).length >= 2;
  });
  return matching.length === 1 ? matching[0] : null;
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
  const current = priced.replace(/\s*\b(?:antes|precio anterior)\s*[:\d].*$/iu, '')
    .replace(/^precio\s*:\s*/iu, '').replace(/[.\s]+$/, '').replace(/ · /g, ', ');
  return current && current.length <= 320 ? current : null;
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

function priceWhenDeferring(offer, message) {
  const text = words(message);
  const parts = String(message).split(/[,;.!?¿¡]/u).map(words).filter(Boolean);
  const requestsPrice = parts.some(part => /^(?:(?:solo |solamente )?(?:quiero|queria|necesito)(?: saber)? (?:el |su )?(?:precio|tarifa)(?: de (?:esa|esta|la) (?:promocion|oferta))?|cuanto (?:cuesta|vale|sale)(?: (?:esa|esta|la) (?:promocion|oferta))?)$/.test(part));
  if (!offer || !requestsPrice || /\b(?:habitual|normal|sin (?:oferta|descuento)|consulta|valoracion|financiacion|anestesia)\b/.test(text)) return '';
  const price = currentPrice(offer.terms);
  return price ? 'El precio de «' + offer.title + '» es ' + price + '.' : '';
}

function asksConsultationFee(message, history = [], assessmentBooking = false) {
  const text = words(message);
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

function consultationFee(fields, userText, history = [], assessmentBooking = false) {
  if (!asksConsultationFee(userText,history,assessmentBooking)) return null;
  const free = (fields.booking || '').split('\n').some(line => {
    const fee = words(line.replace(/^\s*si te preguntan[^,]*,\s*/iu, '').split(/,\s*los tratamientos/iu)[0]);
    return /\b(?:valoracion|consulta)\b/.test(fee) &&
      /\b(?:es gratis|es gratuita|sin coste|no (?:tiene (?:ningun )?coste|tiene costo|lo tiene))\b/.test(fee) &&
      !/\b(?:hasta|excepto|salvo|solo|unicamente|cirujano|segun|siempre que|no es|cuando|depende|si)\b/.test(fee);
  });
  return free ? 'La valoración es gratuita. El tratamiento se paga aparte.' : null;
}

function bookingPriceAnswer(fields, offer, message) {
  const text = words(message);
  const fee = consultationFee(fields,message);
  if (fee) return fee;
  const price = offer && currentPrice(offer.terms);
  if (!price || !tariff.test(text) || /\b(?:habitual|antes|sin descuento|plazos?|financia\w*|otras?)\b/.test(text)) return '';
  if (!/\b(?:tratamiento|sesion|programa|bono|oferta|promo(?:cion)?)\b/.test(text)) return '';
  const comparingVisit = visitComparedToTreatment.test(text);
  const assessment = comparingVisit ? consultationFee(fields,'¿Cuánto cuesta la valoración?') : null;
  return 'El precio de «'+offer.title+'» es '+price+'.'+(assessment ? ' '+assessment : '');
}

function catalogueReply({ fields, offer, history, userText, timezone }) {
  const text = words(userText);
  const area = fillerArea(text);
  const contextArea = area || history.filter(m => m.role === 'user').map(m => areaIn(m.text)).filter(Boolean).at(-1);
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
  const previous = history.filter(m => m.role === 'assistant').at(-1)?.text || '';
  if ((asksOffer || browsing.test(text) || browsesWholeArea(userText,area) || (asksFiller && pricing)) &&
      (!offer || (asksFiller && !filler.test(words(offer.title)))) && (!/\b(?:anuncio|publicacion|reel)\b/.test(text) || (area && asksOffer))) {
    const entries = activeInArea(offerSections(fields.promotions), contextArea, { timezone }).map(([, section]) => section);
    if (asksFiller) return fillerOptions(fields,contextArea,entries,pricing && !asksOffer);
    const named = namedTreatmentRequest(fields,userText);
    if (named && !entries.some(s => words(s.title) === words(named.name)))
      return 'Ahora mismo no tenemos una promoción de '+named.name+'. Sí hacemos ese tratamiento. '+named.description+' ¿Quieres que mire horarios para una valoración?';
    if (!entries.length) return contextArea ? 'No encuentro una promoción vigente para ' + contextArea.label + '.' : 'No veo promociones vigentes en el catálogo de la clínica.';
    const names = entries.slice(0, 5).map(s => s.title.split(' · ')[0]);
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
  if (pricing) return 'El precio de «' + offer.title + '» es ' + price + '.';
  if (reference.test(text) && previous.includes(offer.title))
    return 'La de «' + offer.title + '», por ' + price + '.' + appointmentInvitation;
  if (reference.test(text) || (asksOffer && previous.includes(offer.title)))
    return 'Sí, la que está en promoción es «' + offer.title + '». Son ' + price + '.' + appointmentInvitation;
  return 'Para esa zona está la promoción «' + offer.title + '». ' + price + '.' + (asksOffer ? appointmentInvitation : '');
}

module.exports = { namedClinicTreatment, visitComparedToTreatment, bookingPriceAnswer, treatmentFamily, treatmentAlternatives, asksConsultationFee, areaSelection, asksFillerOffer, isFillerOffer, namedTreatmentRequest, fillerArea, browsesWholeArea, catalogueReply, consultationFee, matchesArea, priceWhenDeferring };

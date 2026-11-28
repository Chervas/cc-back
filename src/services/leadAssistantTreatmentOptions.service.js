'use strict';

const {tableRows} = require('../lib/lead-assistant-tables');
const {normalize} = require('./leadAssistantCalendar.service');
const {areaIn,goal} = require('./leadAssistantConversationPolicy.service');
const {assistantCommercialText} = require('./socialLeadInterestClassification.service');
const {offerSections,isOfferActive} = require('./leadAssistantPromotionImages.service');

const teamQuestion = '¿Quieres que el equipo lo compruebe y te responda por aquí?';
const nonSurgical = /\b(?:sin (?:cirugia|operar(?:me)?|pasar por (?:el )?quirofano)|no (?:quiero (?:cirugia|operarme)|quirurgic[oa]s?))\b/;
const simpleYes = /^(?:si|vale|ok|claro|de acuerdo)(?: (?:por favor|gracias|claro|cone|cono))?$/;
function requestsAlternative(raw) {
  const text = normalize(raw);
  return nonSurgical.test(text) && !!assistantCommercialText(text.replace(nonSurgical,'otra opcion'));
}
function catalogueRoutes(fields) {
  return tableRows(fields.context || '',[/^tratamiento$/, /casos|indicacion|objetivo/, /servicio de primera cita/, /persona|profesional/])
    .map(([name,indication,service,person]) => ({name,indication:indication.replace(/\[[^\]]*\]\([^)]*\)/g,'').trim(),
      service:service.replace(/[.]$/,'').trim(),person:person.replace(/[.]$/,'').trim()}));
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
function commercialOption({raw,fields,history,previousAnswer,timezone}) {
  const text = normalize(raw);
  if (/\b(?:hablar|preguntar|consultar|escribir)(?:te)? (?:contigo|ocntigo|por aqui|aqui)\b/.test(text) &&
      /\b(?:pensaba|creia|puedo|podia|puede|podria)\b/.test(text)) return 'Sí, puedes hablar conmigo por aquí. ¿Qué te gustaría consultar?';
  const area = goal(history,raw).area;
  const browReply = previousAnswer?.includes('cejas') && previousAnswer?.endsWith(teamQuestion);
  if (area?.name === 'cejas' && !hasBrowService(fields,timezone) &&
      (areaIn(text)?.name === 'cejas' || browReply || /^(?:color|relleno|cita|manana|si|alernativas|alternativas)$/.test(text))) {
    if (browReply && /\b(?:no gracias|ahora no|otro dia)\b/.test(text)) return 'De acuerdo, lo dejamos aquí.';
    return (/\b(?:color|finas|pobladas|densidad)\b/.test(text)
      ? 'Para el color o la densidad de las cejas, necesito que la clínica confirme qué servicio ofrece.'
      : 'No tengo un servicio de cejas con una agenda confirmada en esta clínica.')+' '+teamQuestion;
  }
  const alternate = requestsAlternative(raw);
  if (!alternate && !(area?.name === 'brazos' && /\b(?:flacidez|firmeza|piel (?:sobrante|suelta|descolgada|que sobra))\b/.test(text))) return null;
  const choices = area ? catalogueRoutes(fields).filter(row => area.words.test(normalize(row.name+' '+row.indication)) &&
    /\b(?:sin (?:cirugia|agujas)|no (?:quirurgic[oa]|invasiv[oa]))\b/.test(normalize(row.name+' '+row.indication))) : [];
  if (!choices.length) return 'No tengo una opción sin cirugía confirmada para lo que buscas. '+teamQuestion;
  const option = choices[0];
  const indication = option.indication.replace(/[.]$/,'');
  const purpose = indication.replace(/^firmeza de /i,'la firmeza de ');
  if (alternate && previousAnswer?.includes(option.name))
    return 'Sí. '+option.name+' es la opción que figura en la ficha para '+purpose+'. ¿Quieres que mire horarios para una primera valoración?';
  return 'La clínica ofrece '+option.name+' para '+purpose.charAt(0).toLowerCase()+purpose.slice(1)+'. '+
    (area.name==='brazos' && /firmeza/i.test(purpose) ? 'El equipo puede valorar cuánto cambiaría el aspecto de la piel en tu caso. ' : '')+
    '¿Quieres que mire horarios para una primera valoración?';
}
module.exports = {commercialOption,requestsAlternative,teamQuestion,simpleYes,catalogueRoutes};

'use strict';

const {tableRows} = require('../lib/lead-assistant-tables');
const {normalize,defersBooking} = require('./leadAssistantCalendar.service');
const {areaIn,goal} = require('./leadAssistantConversationPolicy.service');
const {assistantCommercialText} = require('./socialLeadInterestClassification.service');
const {offerSections,isOfferActive} = require('./leadAssistantPromotionImages.service');

const teamQuestion = '¿Quieres que el equipo lo compruebe y te responda por aquí?';
const nonSurgical = /\b(?:sin (?:cirugia|operar(?:me)?|pasar por (?:el )?quirofano)|no (?:quiero (?:cirugia|operarme)|quirurgic[oa]s?))\b/;
const simpleYes = /^(?:si|vale|ok|claro|de acuerdo)(?: (?:por favor|gracias|claro|cone|cono))?$/;
const eyeExpressionLines = /\b(?:patas de g(?:all|ay|ai|al)o|(?:arrugas?|lineas) (?:de expresion )?(?:(?:al lado|en el rabillo) (?:del ojo|de los ojos)|alrededor de los ojos (?:al sonreir|al gesticular)))\b/;
const eyeDefinition = 'Las patas de gallo son las líneas que se marcan junto a los ojos al sonreír.';
const skinFirmness = /\b(?:flacidez|firmeza|brazos? (?:caidos?|flojos?|flacidos?|colgantes?|descolgados?)|piel (?:sobrante|suelta|descolgada|colgante|que sobra|que (?:me )?cuelga)|(?:me )?cuelga la piel)\b/;
const firstAssessment = '¿Quieres que mire horarios para una primera valoración?';
function requestsAlternative(raw) {
  const text = normalize(raw);
  return nonSurgical.test(text) && !!assistantCommercialText(text.replace(nonSurgical,'otra opcion'));
}
function catalogueRoutes(fields) {
  return tableRows(fields.context || '',[/^tratamiento$/, /casos|indicacion|objetivo/, /servicio de primera cita/, /persona|profesional/])
    .map(([name,indication,service,person]) => ({name,indication:indication.replace(/\[[^\]]*\]\([^)]*\)/g,'').trim(),
      service:service.replace(/[.]$/,'').trim(),person:person.replace(/[.]$/,'').trim()}));
}
function eyeAssessmentRoute(fields) {
  const routes = catalogueRoutes(fields).filter(row=>/\b(?:arrugas?|lineas) de expresion\b/.test(normalize(row.name)) &&
    /\b(?:valoracion|evaluacion|primera visita)\b/.test(normalize(row.service)) && row.person);
  return routes.length===1 ? routes[0] : undefined;
}
function invitedRoute(fields,previousAnswer) {
  if (previousAnswer.includes(eyeDefinition) && previousAnswer.endsWith(firstAssessment)) return eyeAssessmentRoute(fields);
  return catalogueRoutes(fields).find(row => previousAnswer.includes('La clínica ofrece '+row.name+' para ') ||
    previousAnswer.includes(row.name+' es la opción que figura en la ficha'));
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
  if (eyeExpressionLines.test(text) && !/\b(?:precio|cuanto (?:cuesta|vale)|tarifa|presupuesto|no (?:me refiero|hablo) a)\b/.test(text)) {
    if (defersBooking(raw) || /\bsolo (?:quiero saber|queria saber|pregunto|busco informacion)\b/.test(text)) return eyeDefinition;
    if (eyeAssessmentRoute(fields))
      return eyeDefinition+' Podemos valorar esa zona y explicarte qué opciones encajan con lo que buscas. '+firstAssessment;
    return eyeDefinition+' El equipo puede comprobar qué valoración ofrece la clínica para esa zona. '+teamQuestion;
  }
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
module.exports = {commercialOption,requestsAlternative,teamQuestion,simpleYes,catalogueRoutes,eyeExpressionLines,invitedRoute};

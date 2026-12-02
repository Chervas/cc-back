'use strict';

const { normalize, defersBooking } = require('./leadAssistantCalendar.service');
const { assistantCommercialText } = require('./socialLeadInterestClassification.service');

const delayMs = 60 * 60 * 1000;
const assessmentInvitation = 'El equipo sanitario tiene que valorar si este tratamiento es adecuado para ti. ¿Quieres que mire horarios para una primera valoración?';
const offeredSlotsReminder = '¿Te encaja alguno de los horarios que te propuse o prefieres otro día?';
const bookingQuestion = '¿Quieres que mire horarios para una primera valoración?';
const bookingSubjectQuestion = '¿Para qué tratamiento te gustaría pedir cita?';
const bookingAreaQuestion = '¿Qué zona o tratamiento te gustaría valorar? Así puedo buscar la agenda adecuada.';
function confirmationQuestion(raw) {
  const text = normalize(raw);
  if (/^(?:(?:y|pero|entonces) )?como (?:se confirma|confirmo|puedo confirmar) (?:una |la )?(?:cita|reserva)(?: por whatsapp)?$/.test(text)) return true;
  return /\b(?:que diferencia|a partir de (?:que|cuando)|cuando (?:se |queda)|(?:solo )?por (?:preguntar|pedir informacion))\b/.test(text) &&
    /\b(?:inform(?:acion|arme)|preguntar|consultar)\b/.test(text) && /\b(?:confirm\w*|reservad[ao])\b/.test(text);
}
const confirmationExplanation = 'Puedes pedir información o mirar horarios sin compromiso. Para reservar, eliges una hora y te pedimos que la confirmes. Después recibirás la confirmación por aquí.';
function willWriteLater(raw) {
  const text = normalize(raw);
  if (/[?¿]/u.test(raw) || /\b(?:pero|cuanto cuesta|que precio|que incluye|donde estais|donde estan|me podeis|podrias)\b/.test(text)) return false;
  return /\b(?:(?:os|les|te) (?:vuelvo a escribir|escribire|avisare|llamare)(?: yo)?|(?:os|les|te) escribo (?:yo |cuando |otro dia|manana)|volver[eé] a (?:escribiros|escribirles|escribirte|llamaros|llamarles))\b/.test(text);
}

// Only a simple eligibility enquiry can be handled administratively. Additional
// symptoms, requests for personal advice and conversations taken by staff keep their usual route.
const pregnancy = /\b(?:embaraz|emabaraz|emabraz|embraz|enbaraz|embarzas|embarax|embarzad)\w*/;
function isAssessmentEnquiry(raw) {
  const text = normalize(raw);
  if (!pregnancy.test(text)) return false;
  const rest = text.replace(pregnancy,' ' ).replace(/\s+/g,' ').trim();
  return /^(?:(?:hola|vale|ok|pero|y|si|ahora|actualmente|estoy|estuviera|estuviese|me he quedado|durante el|el|de \d{1,2} (?:meses|semanas))\s*)*(?:(?:me lo )?(?:puedo|podria|pueden|podeis)(?: (?:hacer(?:me|lo|melo)?|aplicar(?:me|lo)?|hacerlo|seguir|recibir|contratar|usar|el|la|este|esta|ese|eso|tratamiento|programa|promo|igualmente))*|es (?:adecuado|apto|compatible|seguro))?$/.test(rest);
}
function eligibleReminder({entry,plan,offer}) {
  if (entry.type !== 'dm' || !['instagram','whatsapp'].includes(entry.channel) ||
      !['reply','booking'].includes(plan.kind) || !assistantCommercialText(entry.text)) return null;
  const text = normalize(entry.text);
  if (defersBooking(text) || /\b(?:no|gracias|adios|hasta luego|otro dia|pensarlo|pensare|despido|dejalo|embaraz\w*|emabaraz\w*)\b/.test(text)) return null;
  const offeredTimes = plan.kind === 'booking' && /\b\d{1,2}:\d{2}\b/.test(plan.text) && /(?:cuál te viene|te viene bien)/i.test(plan.text);
  const interested = offer && /\b(?:info|informacion|me interesa|cuanto (?:vale|cuesta)|precio|que incluye|quiero saber)\b/.test(text);
  if (!offeredTimes && !(plan.kind === 'reply' && interested)) return null;
  if (/personal sanitario|tiene que valorar|no tengo confirmado|no hemos reservado/i.test(plan.text)) return null;
  if (offeredTimes) return offeredSlotsReminder;
  const title = offer?.title?.split(' · ')[0];
  return title ? '¿Quieres que mire horarios para una valoración de «'+title+'»?' : bookingQuestion;
}

module.exports = {delayMs,offeredSlotsReminder,assessmentInvitation,bookingQuestion,bookingSubjectQuestion,bookingAreaQuestion,isAssessmentEnquiry,eligibleReminder,pregnancy,confirmationQuestion,confirmationExplanation,willWriteLater};

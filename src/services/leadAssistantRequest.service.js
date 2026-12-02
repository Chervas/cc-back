'use strict';

const { appointmentIntent, campaignCopy, postTreatmentFollowUp } = require('../lib/inbound-commercial-language');
const { clinicalReply } = require('../lib/lead-assistant-clinical-requests');
const { assistantCommercialText, asksForCommercialInformation } = require('./socialLeadInterestClassification.service');
const { normalize, asksSessionAppointment } = require('./leadAssistantCalendar.service');

const isConfirmation = text => /^(?:si )?confirmo (?:la |mi )?cita$/.test(normalize(text));

function clinicalManagement(text) {
  const words = normalize(text);
  const existing = /\b(?:mi|mis|nuestra|nuestras) (?:citas?|visitas?|reservas?)\b|\b(?:tengo|tenia|tenemos) (?:una |la )?cita\b|\bcita (?:del|de la|que (?:tengo|ya |me disteis|hemos confirmado))\b/.test(words);
  const followUp = /\b(?:revision|seguimiento|control) (?:de (?:peso|la operacion|los dos|las dos|mi tratamiento|mi ultima|mi sesion)|postoperatori\w*|tras |despues de )\b/.test(words) ||
    /\b(?:revision|seguimiento|control)\b.{0,80}\b(?:ya (?:fui|fuimos|he (?:ido|estado)|hemos (?:ido|estado)|somos pacientes|estuve)|de mi (?:ultima|tratamiento|operacion))\b/.test(words) ||
    /\b(?:para (?:la|una) (?:revision|seguimiento)|cita (?:para|de) (?:la )?(?:revision|seguimiento))\b/.test(words);
  const records = /\b(?:mi|mis|mio|mios) (?:historia(?:l)?(?: clinica| medico)?|informes? medicos?|expediente clinico)\b/.test(words);
  const billing = /\b(?:factura|recibo|justificante de (?:pago|asistencia))\b/.test(words) &&
    /\b(?:mi|necesito|quiero|envi\w*|manda\w*|pedir|solicit\w*|abon\w*|pague|cobr\w*|duplicado|perdi|recuper\w*|pasa(?:r(?:me|le)?|is))\b/.test(words);
  const managing = !isConfirmation(text) && appointmentIntent(text) &&
    (existing || /\b(?:cambiar|cancelar|anular|reagendar|mover|reprogramar|posponer) (?:una|la|mi) cita\b/.test(words));
  const asksTeamAboutVisit = existing && /\b(?:sobre|por|acerca de) (?:mi|nuestra|la) (?:cita|reserva|visita)\b/.test(words) &&
    /\b(?:persona|recepcion\w*|equipo|llam\w*)\b/.test(words);
  const medical = clinicalReply(words);
  const pregnancy = /\b(?:embaraz\w*|emabaraz\w*)\b/.test(words) && /\b(?:estoy|puedo|puede|tengo|quede|quedar|sigo|es seguro)\b/.test(words);
  if (medical) return { notice: medical };
  if (records) return { notice: 'El equipo de la clínica puede ayudarte con tu solicitud de historial.' };
  if (billing || followUp || postTreatmentFollowUp(text) || pregnancy || asksTeamAboutVisit ||
    (managing && !asksSessionAppointment(text))) return {};
  return null;
}

function commercialText(entry) {
  const project = text => {
    const copy = campaignCopy(text);
    if (copy.quoted) {
      // Only a separate, explicit enquiry survives a pasted campaign footer.
      text = copy.rest.split(/[.!?;\n,]+/u).findLast(asksForCommercialInformation) || '';
    }
    const price = /\b(?:cuanto (?:sale|cuesta|vale)|precio|presupuesto|coste)\b/.test(normalize(text));
    const quote = price && /\b(?:cirug[ií]a|operaci[oó]n) de\b/iu.test(text)
      ? text.replace(/\b(?:(?:el|la) )?(?:cirug[ií]a|operaci[oó]n) de\s+/giu,'') : text;
    return assistantCommercialText(quote);
  };
  return (entry.parts || [entry.text]).map(project).filter(Boolean).join('\n') || null;
}

module.exports = { clinicalManagement, commercialText, isConfirmation };

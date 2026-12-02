'use strict';

const normalize = text => String(text || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
const instruction = /\b(?:respon(?:de|da|diendo)|respond(?:er|a)|contesta(?:r)?|conteste|escrib(?:e|a|ir)|envi(?:a|ar|e)|manda(?:r)?|pon(?:ga)?|reply(?:\s+with)?|respond(?:\s+with)?|text|type|respon(?:eu)?|escriu(?:re)?)\s+(?:(?:con|a|amb|with)\s+)?(?:(?:la (?:palabra|paraula)|el (?:texto|codigo)|the word)\s+)?[*_«“"'‘]*(?:baja|baixa|stop|unsubscribe|info(?:rmacion)?)(?![\p{L}\d_])[*_»”"'’]*/giu;
const standaloneQuote = /(?:^|\n)\s*>[^\n]*|[«“"]\s*(?:baja|baixa|stop|unsubscribe|no me (?:escribas|escribais|contactes|contacteis)(?: mas)?|dame de baja)\s*[»”"]/giu;

function campaignCopy(text) {
  const source = normalize(text);
  const rest = source.replace(instruction, ' ').replace(standaloneQuote, ' ');
  return {quoted:rest !== source, rest};
}

// These phrases refer to a medical leave or explicitly keeping a subscription.
function withdrawalText(text) {
  return campaignCopy(text).rest
    .replace(/\bbaja (?:laboral|medica|por (?:enfermedad|maternidad|paternidad|incapacidad))\b/g,' ')
    .replace(/\bno (?:quiero|deseo|solicito|pido) (?:la baja|(?:darme|darnos) de baja|que me (?:deis|den|des) de baja)\b/g,' ');
}

const appointment = /\b(?:mi|mis|nuestra|la|las|una|esta|esa|su)\s+citas?\b|\b(?:mi|la|una)\s+(?:reserva|visita|consulta|hora)\b|\b(?:tengo|tenia|tenemos)\s+(?:(?:una?|la)\s+)?cita\b/;
const change = /\b(?:cambi\w*|cancel\w*|anul\w*|reprogram\w*|reagend\w*|aplaz\w*|adelant\w*|confirm\w*|modific\w*|mover|movamos|pospon\w*|traslad\w*|record\w*|recuerd\w*)\b/;
const askTime = /\b(?:cuando|a que hora|que dia|donde)\b/;
const mixed = /\b(?:precio\w*|presupuesto\w*|tarifa\w*|cuanto (?:cuestan?|valen?|salen?)|oferta\w*|bono\w*|promocion\w*|descuento\w*)\b/;
function appointmentIntent(text) {
  const value = normalize(text);
  if (/^(?:[¿?\s]*)(?:(?:que|como|cual) (?:recuerdas|recordais|te acuerdas)|(?:recuerdas|recordais|te acuerdas) (?:que|cual|como|lo que))\b[^?]{0,80}\bprefer\w*/.test(value)) return null;
  const existing = appointment.test(value) && (change.test(value) || (askTime.test(value) && /\b(?:mi|mis|tengo|tenia|tenemos|reservad\w*|programad\w*)\b/.test(value)));
  if (!existing || require('./lead-assistant-promotion-validity').isReservationPromotionQuestion(text)) return null;
  return mixed.test(value) ? 'mixed_appointment_interest' : 'appointment_management';
}

// Bare availability questions are ambiguous for a known patient. A named new
// service or an explicit first visit supplies its own commercial context.
function possibleAppointmentChange(text) {
  const value = normalize(text).replace(/[^a-z0-9/:-]+/g, ' ').trim();
  const when = /\b(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo|hoy|manana|tarde|mediodia|\d{1,2}[/:.-]\d{1,2})\b/;
  if (!when.test(value) || /\b(?:para (?:una? |la |el )?(?:primer[ao]? |otra? |nuev[oa] )?(?:valoracion|consulta|tratamiento|sesion)|primera visita|otra cita|nueva cita|me interesa)\b/.test(value)) return false;
  const conflict = /\b(?:no (?:voy a poder|puedo|podre|me viene bien|me va bien)|(?:me (?:han cambiado|cambiaron) el turno|me toca trabajar|tengo que trabajar|trabajo ese dia)|me (?:ha surgido|surgio) (?:algo|un imprevisto))\b/.test(value);
  if (conflict && !mixed.test(value)) return true;
  if (!/\b(?:huecos?|disponibilidad|podeis|podria(?:is)?|tendria(?:is)?|teneis|puede ser|mejor)\b/.test(value)) return false;
  // Only schedule vocabulary may remain. “¿Hay hueco el jueves para bótox?”
  // names a service and continues through normal lead qualification.
  const remaining = value.replace(/\b(?:hola+|buen[oa]s?|dias?|tardes?|noches?|hay|habeis|teneis|tienen|tendria(?:is|n)?|podeis|podria(?:is|n)?|puede|ser|mejor|algun[oa]?|huecos?|libres?|disponibilidad|horas?|disponibles?|el|la|los|las|un|una|a|al|por|para|favor|de|del|o|y|en|este|esta|que|sobre|entre|semana|proxim[oa]|lunes|martes|miercoles|jueves|viernes|sabado|domingo|hoy|manana|mediodia|tarde|gracias)\b|[0-9 :/.\-]/g, '');
  return !remaining;
}

function postTreatmentFollowUp(text) {
  const value = normalize(text);
  // First-person reports about a result that has already occurred. Prospective questions about efficacy stay eligible.
  const receivedTreatment = /\b(?:me hice|me hicieron|me habeis hecho|me pusieron|me aplicaron|tras mi|desde (?:mi|la ultima))\b/.test(value);
  const reportsDiscomfort = /\b(?:me duele|sigo con|(?:sigue[n]?|tengo|noto) (?:la |las |una |unas )?(?:molestias?|dolor|hinchazon))\b/.test(value);
  if (receivedTreatment && reportsDiscomfort) return true;
  if (/^(?:(?:y|pero) )?si (?:despues )?no (?:noto|veo|notara|viera)\b/.test(value)) return false;
  return /\b(?:no|apenas)\s+me\s+(?:ha\s+hecho|hizo|hace)\s+(?:ningun\s+|mucho\s+|apenas\s+)?efecto\b/.test(value)
    || /\b(?:no he notado|no noto|no he visto|sigo sin (?:notar|ver))\s+(?:(?:ningun(?:a)?|el|los|la)\s+)?(?:efecto|resultados?|mejoria|cambios?)\b/.test(value)
    || /\b(?:despues de|tras|desde)\s+(?:mi |el |la |la ultima |mi ultima )(?:tratamiento|sesion|inyeccion|intervencion)\b.{0,90}\b(?:me duele|me ha salido|tengo dolor|sigo con|me ha quedado)\b/.test(value);
}

module.exports = {campaignCopy, appointmentIntent, possibleAppointmentChange, withdrawalText, postTreatmentFollowUp};

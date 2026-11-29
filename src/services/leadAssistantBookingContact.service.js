'use strict';

const { normalize } = require('./leadAssistantCalendar.service');

const backupEmailPrompt = ' Si quieres, déjame tu correo por si falla el recordatorio por móvil.';
const invalidBackupEmail = 'Ese correo parece estar mal escrito. ¿Me lo pasas de nuevo? Tu cita sigue confirmada.';

function offersBackupEmail(booking) {
  return (booking || '').split(/\r?\n/).some(line =>
    /\b(?:pregunta|pide|solicita|recoge)\w*\b.{0,190}\b(?:correo electr[oó]nico|email|e-mail)\b/i.test(line) &&
    !/\bno\s+(?:(?:hace falta|debes?)\s+)?(?:pregunt|pid|solicit|recog)/i.test(line));
}

function validContactEmail(address) {
  if (!address || address.length > 254 || address.indexOf('@') > 64) return false;
  return /^[a-z0-9_%+-]+(?:\.[a-z0-9_%+-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(address);
}

function backupEmailAnswer(value) {
  const text = String(value || '').trim();
  if (text.length > 300) return null;
  if (/^(?:no|ahora no|sin correo|solo (?:por |el )?movil|prefiero no (?:darlo|dejarlo|dar mi correo))(?: gracias)?$/.test(normalize(text)))
    return { declined:true };
  const withoutAcknowledgement = text.replace(/^(?:si|sí|claro|vale)[, .]+/iu,'');
  const labelled = withoutAcknowledgement.match(/^(?:(?:mi )?(?:correo(?: electr[oó]nico)?|e-?mail)(?: es)?|te dejo mi correo)[: ]+(.*)$/iu);
  const email = (labelled?.[1] ?? withoutAcknowledgement.replace(/^es\s+/iu,'')).trim().replace(/[.!]$/,'');
  if (validContactEmail(email)) return { email };
  if (labelled || /^\S*@\S*$/.test(email)) return { invalid:true };
  return null;
}

module.exports = { offersBackupEmail, backupEmailAnswer, backupEmailPrompt, invalidBackupEmail, validContactEmail };

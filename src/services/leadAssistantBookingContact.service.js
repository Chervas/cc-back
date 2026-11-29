'use strict';

const { normalize } = require('./leadAssistantCalendar.service');

const backupEmailPrompt = ' Si quieres, déjame tu correo por si falla el recordatorio por móvil.';

function offersBackupEmail(booking) {
  return (booking || '').split(/\r?\n/).some(line =>
    /\b(?:pregunta|pide|solicita|recoge)\w*\b.{0,190}\b(?:correo electr[oó]nico|email|e-mail)\b/i.test(line) &&
    !/\bno\s+(?:(?:hace falta|debes?)\s+)?(?:pregunt|pid|solicit|recog)/i.test(line));
}

function backupEmailAnswer(value) {
  const text = String(value || '').trim();
  if (text.length > 300) return null;
  const email = text.match(/^(?:(?:(?:si|sí|claro|vale)[, .]+)?(?:(?:mi (?:correo(?: electr[oó]nico)?|email) es|es|te dejo mi correo)[: ]+)?)([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,63})[.!]?$/iu)?.[1];
  if (email && email.length <= 254) return { email };
  if (/^(?:no(?: gracias)?|ahora no|sin correo|solo (?:por |el )?movil|prefiero no (?:darlo|dejarlo|dar mi correo))$/.test(normalize(text)))
    return { declined:true };
  return null;
}

module.exports = { offersBackupEmail, backupEmailAnswer, backupEmailPrompt };

'use strict';

const { DEFAULT_COUNTRY_CODE, normalizePhoneE164 } = require('../lib/phone');
const { normalize } = require('./leadAssistantCalendar.service');

const backupEmailPrompt = ' Si quieres, déjame tu correo por si falla el recordatorio por móvil.';
const invalidBackupEmail = 'Ese correo parece estar mal escrito. ¿Me lo pasas de nuevo? Tu cita sigue confirmada.';

// Interpret a number as contact data only while collecting a booking contact.
function bookingPhone(value) {
  const text = String(value || '').trim().replace(/^(?:perd[oó]n|perdona|disculpa)[, ]+/iu,'')
    .replace(/^(?:(?:te (?:doy|dejo|paso) )?(?:mi |el )?(?:n[uú]mero(?: de (?:tel[eé]fono|m[oó]vil))?|tel[eé]fono|m[oó]vil)(?: es)?|es(?: el)?)[: ]+/iu,'');
  if (!/^(?:\+|00)?[\d(][\d ().-]*$/.test(text)) return null;
  const digits = text.replace(/\D/g,'').replace(/^00/,'');
  const international = /^(?:\+|00)/.test(text);
  const localSpanish = DEFAULT_COUNTRY_CODE === '34' && !international;
  const spanish = international && digits.startsWith('34');
  const valid = digits.length >= 9 && digits.length <= 15 &&
    (!spanish || digits.length === 11) &&
    (!localSpanish || digits.length === 9 || (digits.length === 11 && digits.startsWith('34')));
  return valid ? {phone:normalizePhoneE164((international ? '+' : '')+digits)} : {invalid:true};
}

const invalidBookingPhone = 'Ese número parece incompleto o mal escrito. ¿Me lo envías de nuevo? '+
  (DEFAULT_COUNTRY_CODE === '34' ? 'Si es español, son 9 cifras. Si es de otro país, incluye el prefijo.' : 'Incluye el prefijo del país.');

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
  if (/^(?:no|ahora no|sin correo|solo (?:por )?(?:el )?movil|(?:no (?:gracias )?)?con (?:el |mi )?movil (?:me )?(?:basta|vale)|prefiero no (?:darlo|dejarlo|dar mi correo)|no (?:quiero|voy a|deseo) (?:dar|dejar|compartir) (?:mi |el )?(?:correo(?: electronico)?|email))(?: gracias)?$/.test(normalize(text)))
    return { declined:true };
  const withoutAcknowledgement = text.replace(/^(?:si|sí|claro|vale)[, .]+/iu,'');
  const labelled = withoutAcknowledgement.match(/^(?:(?:mi )?(?:correo(?: electr[oó]nico)?|e-?mail)(?: es)?|te dejo mi correo)[: ]+(.*)$/iu);
  const email = (labelled?.[1] ?? withoutAcknowledgement.replace(/^es\s+/iu,'')).trim().replace(/[.!]$/,'');
  if (validContactEmail(email)) return { email };
  if (labelled || /^\S*@\S*$/.test(email)) return { invalid:true };
  return null;
}

module.exports = { bookingPhone, invalidBookingPhone, offersBackupEmail, backupEmailAnswer, backupEmailPrompt, invalidBackupEmail, validContactEmail };

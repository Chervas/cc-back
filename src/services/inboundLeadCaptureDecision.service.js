'use strict';

const { campaignCopy, postTreatmentFollowUp, appointmentIntent } = require('../lib/inbound-commercial-language');
const { classifyInterest, explicitOptOut, asksForCommercialInformation } = require('./socialLeadInterestClassification.service');
const verdict = (kind, reason) => ({ kind, privateRequested: false, ...(reason ? { reason } : {}) });
const normalize = value => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\*/g, '').trim();
const greeting = /^(?:hola|buenos dias|buenas(?: tardes| noches)?|buen dia)\b[\s,.!¡]*/u;

function asksAboutCampaign(value) {
  const text = normalize(String(value || '')).replace(/^[¡¿\s]+|[.?!\s]+$/gu,'').replace(greeting,'');
  return /^(?:mas )?info(?:rmacion)?(?: por favor)?$/.test(text) ||
    /^(?:(?:si|vale)[,. ]+)?(?:(?:me interesa|estoy interesad[oa])(?: la promo(?:cion)?| la oferta)?|(?:quiero|quisiera|me gustaria) (?:ver las promos|mas info(?:rmacion)?))$/.test(text);
}

function simpleDecision(entry, optedOut, existingVisit = false) {
  if (optedOut || explicitOptOut(entry.text)) return verdict('opt_out');
  if (campaignCopy(entry.text).quoted) return verdict('ignore', 'quoted_campaign');
  const text = normalize(String(entry.text || '')).replace(greeting, '');
  if (/^(?:dile|preguntale|comentale|avisale|confirma(?:le|les))\b.{0,65}\b(?:si (?:quiere|puede|prefiere)|que (?:venga|llame|le (?:damos|ofrecemos|informamos)))\b/.test(text))
    return verdict('ignore', 'clinic_coordination');
  if (postTreatmentFollowUp(entry.text)) return verdict('ignore', 'post_treatment_follow_up');
  const appointment = appointmentIntent(entry.text) || (existingVisit && 'appointment_management');
  if (appointment) return verdict(appointment === 'appointment_management' ? 'ignore' : 'review', appointment);
  if (entry.channel === 'whatsapp' && asksForCommercialInformation(entry.text)) return verdict('interest');
  return null;
}

async function classifyDecision(entry, options, classify = classifyInterest) {
  const result = await classify(entry, options);
  if (!result || !['interest', 'ignore', 'review', 'opt_out'].includes(result.kind) || typeof result.privateRequested !== 'boolean')
    throw Object.assign(Error('inbound_capture_classifier_invalid'), {code:'inbound_capture_classifier_invalid'});
  return { kind: result.kind, privateRequested: result.privateRequested };
}

function optionName(text) {
  return text.trim().replace(/^(?:(?:el|la|los|las)\s+)?(?:de(?:l| la| los| las)?\s+)?/iu, '').trim();
}

function offeredOptions(campaignText) {
  if (!campaignText) return [];
  const options = new Map();
  for (const sentence of campaignText.slice(0, 12000).normalize('NFC').replace(/\*/g, '').split(/[¿?!.\n]/u)) {
    const listed = /^(?:(?:quieres|quiere|te gustar[ií]a) (?:ver|conocer|recibir) (?:nuestras? |las? |los? )?(?:promos?|promoci[oó]n(?:es)?|promociones|ofertas?|descuentos?|bonos?|tratamientos?) (?:de|para|en)\s+|qu[eé] (?:zona|tratamiento|promo|promoci[oó]n|oferta) (?:te interesa|prefieres)\s*[:,]\s*|elige (?:entre|tu (?:zona|tratamiento|promo)\s*:)\s*)(.+)$/iu.exec(sentence.trim());
    if (!listed) continue;
    for (const choice of listed[1].split(/\s*[,/]\s*|\s+(?:y|o|e|u)\s+/iu).map(optionName)) {
      if (choice) options.set(normalize(choice), choice);
    }
  }
  return [...options.values()];
}

function packagePrices(text) {
  return [...text.matchAll(/(?<![\d.,])(\d+(?:[.,]\d+)*)\s*(€|euros?\b|£|\$)/giu)]
    .map(([, amount, unit]) => {
      // Keep the full amount: the last three digits of 1.299 € cannot mean 299 €.
      const value = /^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(amount)
        ? amount.replace(/\./g, '').replace(',', '.') : amount.replace(',', '.');
      return (/^\d+(?:\.\d{1,2})?$/.test(value) ? Number(value) : amount) + unit.replace(/^euros?$/iu, '€');
    });
}

function packageTerms(text) {
  const conditions = normalize(String(text || '')).split(/\b(?:antes|normalmente|anteriormente|por separado)\b/u)[0];
  const prices = new Set(packagePrices(conditions));
  const counts = new Set([...conditions.matchAll(/\b([1-9]\d{0,2})\s+(?:sesiones|citas|visitas)\b/gu)].map(match => match[1]));
  return prices.size === 1 && counts.size === 1 ? { price:[...prices][0], count:[...counts][0] } : null;
}

// A reply may repeat the package name printed in the send, even when the
// closing question lists several other interests. Keep its price and quantity
// together in the same sentence and never use a quoted previous price.
function selectedCampaignPackage(reply, copy) {
  if (!reply || !copy || reply.length > 180) return null;
  const words = text => normalize(text).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const namePattern = /\b(?:programa|pack|bono|plan)\s+([\p{L}][\p{L}-]{1,25}\s+([1-9]\d{0,2}))\b/giu;
  const choice = words(reply).replace(/^(?:hola |buenas )/, '').replace(/^(?:me interesa |quiero |quisiera |prefiero )/, '')
    .replace(/^(?:pedir |reservar |agendar )?(?:una |la )?(?:cita|valoracion) (?:de |para |por )/, '');
  if (/\b(?:no|otro|otra|mejor|cambiar|cancelar)\b/u.test(choice)) return null;
  const requestedPrices = packagePrices(reply);
  const packages = [];
  for (const line of normalize(copy.slice(0, 12000)).split(/[\n!?]|\.(?=\s|$)/u)) {
    const names = [...line.matchAll(namePattern)];
    if (names.length !== 1) continue;
    const [, alias, number] = names[0];
    if (!(' ' + choice + ' ').includes(' ' + words(alias) + ' ')) continue;
    const commercial = line.split(/\b(?:antes|normalmente|anteriormente|por separado)\b/u)[0];
    const terms = packageTerms(commercial);
    if (!terms || requestedPrices.some(price => price !== terms.price)) continue;
    const allowed = new Set((words(commercial) + ' el la los las del de un una por euros euro').split(' '));
    if (choice.split(' ').every(word => allowed.has(word))) packages.push({number, ...terms});
  }
  return packages.length === 1 ? packages[0] : null;
}

function selectsOfferedOption(reply, campaignText) {
  if (!reply || reply.length > 120 || !campaignText) return false;
  const body = normalize(reply).replace(/\s+/gu, ' ').replace(/^¡/u,'').replace(greeting, '')
    .replace(/^(?:si\b[,.! ]*|(?:me interesa|quiero|quisiera|prefiero)\s+)/u, '')
    .replace(/[,.! ]*(?:por favor|gracias)[.! ]*$/u, '').replace(/[.,!]+$/u, '').trim();
  const choice = optionName(body);
  if (!/^[\p{L}]+(?: [\p{L}]+){0,5}$/u.test(choice) ||
      /\b(?:no|ni|sin|hola|baja|stop|gracias|cita|consulta medica|dolor|sintomas?|ningun[oa]?|si|quizas|todo|nada)\b/u.test(choice)) return false;
  // Only the options in an invitation count. Mentions elsewhere in the campaign (including its footer) do not.
  return offeredOptions(campaignText).some(option => normalize(option) === choice);
}

function contextPreserved(messages, allowShortInterest = false) {
  return messages.every(m => m.direction === 'inbound' && m.message_type === 'text' &&
    typeof m.content === 'string' && (/^(?:¡?hola|buenos dias|buenas(?: tardes| noches)?|buen dia)[!. ]*$/u.test(normalize(m.content)) ||
      (allowShortInterest && asksAboutCampaign(m.content))));
}

function eligibleChoice(decision, text, offer) {
  return !decision.reason && ['review', 'ignore'].includes(decision.kind) && (selectsOfferedOption(text, offer) || !!selectedCampaignPackage(text, offer));
}

function selectedDecision() {
  return { kind: 'interest', privateRequested: false, campaignChoice: true };
}

async function simulate({ campaignText, message, history, optedOut }, scope) {
  const entry = { channel:'whatsapp', type:'dm', source:'new', echo:false, text:message };
  let decision = simpleDecision(entry, optedOut);
  if (!decision) decision = await classifyDecision(entry, scope);
  if (eligibleChoice(decision, message, campaignText) &&
      contextPreserved(history.map(content => ({ direction:'inbound', message_type:'text', content }))))
    decision = selectedDecision();
  const reasons = { interest:'commercial_information', review:'intent_ambiguous', ignore:'ignored',
    opt_out:optedOut ? 'prior_opt_out' : 'explicit_opt_out' };
  return { kind:decision.kind, reason:decision.reason || (decision.campaignChoice ? 'campaign_choice' : reasons[decision.kind]) };
}

module.exports = { simpleDecision, classifyDecision, eligibleChoice, selectedDecision, contextPreserved, simulate, offeredOptions, asksAboutCampaign, selectedCampaignPackage, packageTerms };

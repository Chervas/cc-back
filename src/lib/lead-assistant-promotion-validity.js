'use strict';

const { normalize } = require('./lead-assistant-tables');
const { addDays } = require('./personal-schedule-recurring');

const months = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
const datePattern = /\b(?:(\d{4})-(\d{2})-(\d{2})|(\d{1,2})[/-](\d{1,2})[/-](\d{4})|(\d{1,2}) de ([a-z]+)(?: de (\d{4}))?)\b/;
const displayDate = (value, includeYear = false) => new Intl.DateTimeFormat('es-ES', {
  timeZone:'UTC', day:'numeric', month:'long', ...(includeYear ? {year:'numeric'} : {}),
}).format(new Date(value+'T12:00:00Z'));

function dateIn(text, reference) {
  const match = normalize(text).match(datePattern);
  if (!match) return null;
  const year = match[1] || match[6] || match[9] || reference?.slice(0,4);
  const month = Number(match[2] || match[5] || months.indexOf(match[8]) + 1);
  const day = Number(match[3] || match[4] || match[7]);
  if (!year || !month || day < 1) return null;
  const date = [year,String(month).padStart(2,'0'),String(day).padStart(2,'0')].join('-');
  const stamp = Date.parse(date+'T12:00:00Z');
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0,10) === date ? date : null;
}

function scopeWords(value) {
  return normalize(value).match(/[a-z0-9]+/g)?.filter(word => word.length > 2 && !['del','las','los','para','con','por'].includes(word)) || [];
}

// A Markdown validity section may define different terms for each range of
// treatments. Associate a rule with its own table or named offer, then apply
// purchase and redemption deadlines independently.
function saleTerms(preamble, group, title, description) {
  const referenceLine = preamble.split('\n').find(line => /(?:revisad[ao]|actualizad[ao])\s+(?:el|a)\s/i.test(line));
  const reference = referenceLine && dateIn(referenceLine);
  const terms = {};
  const words = new Set(scopeWords(group + ' ' + title));
  const row = normalize(description);
  for (const line of preamble.split('\n')) {
    const scoped = line.match(/^\s*[-*]\s+\*\*([^*]+?)\*\*\s*(.+)$/);
    if (!scoped) continue;
    const names = scopeWords(scoped[1]);
    if (!names.length) continue;
    const body = normalize(scoped[2]);
    const declaredMonth = names.length === 1 && months.indexOf(names[0]);
    if (Number.isInteger(declaredMonth) && declaredMonth >= 0 && reference &&
        Number(reference.slice(5,7)) === declaredMonth+1 &&
        new RegExp('\\b(?:importes|precios|tarifas) de (?:este documento|esta ficha) corresponden a (?:las )?promociones de '+names[0]+'\\b').test(body)) {
      terms.priceMonth = reference.slice(0,7);
    }
    const sameGroup = names.every(name => words.has(name));
    // A row can explicitly refer its initial consultation to the promotion's
    // validity. A diagnostic in the same mixed table does not inherit that rule.
    const conditionalVisit = names.some(name=>words.has(name)) && /valoracion/.test(row) &&
      /(?:segun|sujet[ao] a) (?:la )?vigencia/.test(row) && /valoracion/.test(body);
    if (!sameGroup && !conditionalVisit) continue;
    const sale = body.match(/\b(?:compra|venta|adquisicion)\b[^.!?]{0,95}\b(?:termina|finaliza|vence|hasta)\s+(?:el\s+)?([^.!?]+)/);
    if (sale && sameGroup) terms.saleEnd = dateIn(sale[1],reference);
    if (sale && terms.saleEnd) {
      const sentence = scoped[2].split(/(?<=[.!?])\s+/).find(part => /\bcanjear\w*\s+hasta\b/.test(normalize(part)));
      if (sentence) {
        const end = dateIn(normalize(sentence).split(/\bcanjear\w*\s+hasta\b/)[1],reference);
        if (end) { terms.redemptionEnd = end; terms.redemptionText = sentence.replace(/\*\*|__|`/g,'').trim(); }
      }
    }
    if (sameGroup && reference && /\botro mes\b.{0,55}\bconfirma\w*\b.{0,30}\b(?:tarifa|precio)/.test(body)) {
      terms.priceMonth = reference.slice(0,7);
    }
    if (!/\b(?:sin coste|gratuidad|gratuit[ao])\b/.test(body)) continue;
    const inclusive = body.match(/\b(?:solicitudes|reservas|citas)(?: confirmadas)? hasta (?:el )?(.+?)(?:[.!?]|$)/);
    const exclusive = body.match(/\b(?:solicitudes|reservas|citas) anteriores? (?:al|a) (.+?)(?:[.!?]|$)/);
    const deadline = (inclusive || exclusive) && dateIn((inclusive || exclusive)[1],reference);
    if (!deadline) continue;
    terms.valuationEnd = inclusive ? deadline : addDays(deadline,-1);
    // Quote the clinic's own affirmative statement with its eligibility conditions.
    // An instruction to verify a fee or a discount for another service is not an offer.
    delete terms.valuationText;
    const sentences = scoped[2].replace(/\*\*|__|`/g,'').trim().split(/(?<=[.!?])\s+/u);
    const assessment = sentences.find(sentence => {
      const words = normalize(sentence);
      return /^(?:(?:la|nuestra) )?(?:primera )?(?:valoracion|consulta|visita)(?: inicial| de [a-z -]{1,45}?)? (?:es (?:sin coste|gratuita)|no tiene coste)\b/.test(words) &&
        !/\b(?:no|nunca|tampoco) es (?:sin coste|gratuita)\b/.test(words) &&
        words.includes((inclusive || exclusive)[0].trim()) && sentence.length <= 320 &&
        !/https?:|[{}<>¿?]/u.test(sentence);
    });
    if (assessment && !sentences.some(s=>/^(?:solo|solamente|excepto|salvo|siempre que|condicionad[ao])\b/.test(normalize(s))))
      terms.valuationText = assessment.replace(/[.\s]+$/u,'') + '.';
  }
  // A line in the public table may carry its own first-visit deadline.
  const rowValidity = row.match(/^(?:(?:la |primera )?valoracion|consulta) (?:sin coste|gratuita)\b.{0,140}?\bhasta (?:el )?(.+)$/);
  const ownDeadline = rowValidity && dateIn(rowValidity[1], reference);
  if (ownDeadline && !terms.valuationEnd) {
    terms.valuationEnd = ownDeadline;
    terms.valuationText = 'La valoración es sin coste hasta el '+displayDate(ownDeadline,true)+', incluido.';
  }
  return terms;
}

function salesRestriction(terms, today) {
  if (!terms) return null;
  if (terms.saleEnd && today > terms.saleEnd) return {reason:'sale_ended', ...terms, today};
  if (terms.valuationEnd && today > terms.valuationEnd) return {reason:'verify_valuation'};
  if (terms.priceMonth && today.slice(0,7) !== terms.priceMonth) return {reason:'verify_price'};
  return null;
}

const reservationTiming = /\b(?:plazo|fecha limite|ultimo dia|cuando caduca|hasta|antes|despues|inclu\w+|ahora|hoy|manana|lunes|martes|miercoles|jueves|viernes|\d{1,2} de [a-z]+)\b/;
const hasReservationTiming = question => reservationTiming.test(question) || datePattern.test(question);

function isReservationPromotionQuestion(text, linkedOffer = false) {
  const question = normalize(text || '');
  const asks = /[¿?]/.test(text) || /^(?:(?:y|pero|entonces) )?(?:si|hasta cuando|cuando|sigue|me respetan)\b/.test(question);
  if (!asks || !hasReservationTiming(question) ||
      /\b(?:cambi\w*|cancel\w*|anul\w*|reprogram\w*|reagend\w*|modific\w*|mover|pospon\w*)\b/.test(question)) return false;

  const promo = /\b(?:promo(?:cion(?:es)?)?|oferta|descuento|black friday)\b/.test(question);
  const deadline = /\b(?:hasta cuando|fecha limite|ultimo dia|cuando (?:caduca|termina)|sigue (?:vigente|(?:ahora |todavia )?(?:el precio|la tarifa))|conserv\w*|manten\w*|respet\w*|perder\w*|pierdo)\b/.test(question);
  const conditional = /\bsi (?:confirm\w*|reserv\w*|la cita|la reserva|pido|vengo|voy|compr\w*)\b/.test(question);
  const laterVisit = /\b(?:venir|ir|voy|visita)\b.{0,45}\b(?:despues|diciembre|mas adelante)\b/.test(question);
  return (promo || linkedOffer) && (deadline || conditional || laterVisit);
}

function reservationPromotionReply(booking, { text, offer, previousAnswer = '' }) {
  const question = normalize(text);
  if (!hasReservationTiming(question)) return null;
  const policy = normalize(booking || '').split('\n').find(line => /\bblack friday\b/.test(line) &&
    /\b(?:citas|reservas)(?: que queden)? confirmadas hasta (?:el )?[^.]+? inclusive\b/.test(line));
  const cutoff = policy && dateIn(policy);
  if (!cutoff) return null;

  const terms = offer?.saleTerms;
  const campaignOffer = terms && (terms.priceMonth === cutoff.slice(0,7) || terms.saleEnd === cutoff || terms.valuationEnd === cutoff);
  const followup = /^\s*(?:y |pero )?si\b/.test(question) &&
    normalize(previousAnswer || '').includes('la promocion de black friday se conserva');
  const campaign = /\bblack friday\b/.test(question) || campaignOffer || followup;
  if (!campaign || !isReservationPromotionQuestion(text, campaignOffer || followup)) return null;

  if (terms?.saleEnd) {
    return 'Para ese bono, mantienes el precio de Black Friday si completas la compra hasta el '+
      displayDate(terms.saleEnd)+', incluido.'+(terms.redemptionText ? ' '+terms.redemptionText : '');
  }
  if (!campaignOffer && /\b(?:bonos?|compr\w*)\b/.test(question)) {
    return '¿Qué bono de Black Friday te interesa? Con el nombre puedo comprobar el plazo de compra y hasta cuándo puedes usarlo.';
  }
  const deadline = displayDate(cutoff);
  return 'La promoción de Black Friday se conserva si la cita queda confirmada hasta el '+deadline+
    ', incluido, aunque vengas más adelante. Para las reservas nuevas desde el '+displayDate(addDays(cutoff,1))+
    ' se aplican las promociones vigentes al reservar.';
}

function restrictionReply(restriction, text) {
  if (restriction.reason === 'sale_ended') {
    const question = normalize(text);
    const purchase = /\b(?:comprar\w*|compro|comprase|adquirir\w*|adquiero|contratar\w*|no (?:lo )?(?:he )?comprad?o)\b/.test(question);
    const redeem = /\b(?:canje\w*|ya (?:lo )?(?:compre|tengo)|bono (?:ya )?(?:comprado|adquirido))\b/.test(question);
    if (!purchase && redeem && restriction.redemptionEnd) {
      if (restriction.today <= restriction.redemptionEnd) return {text:restriction.redemptionText, handoff:false};
      return {text:'El plazo de canje de este bono terminó el '+displayDate(restriction.redemptionEnd,true)+'.',handoff:true};
    }
    return {text:'El plazo de compra al precio promocional terminó el '+displayDate(restriction.saleEnd,true)+'. El equipo puede confirmarte las condiciones actuales.',handoff:true};
  }
  return {text:restriction.reason === 'verify_valuation' ? 'La clínica tiene que confirmar si tu valoración sigue siendo gratuita.' :
    'Para darte el precio de esta promoción, la clínica tiene que confirmar la tarifa vigente.',handoff:true};
}
module.exports = {saleTerms, salesRestriction, restrictionReply, isReservationPromotionQuestion, reservationPromotionReply};

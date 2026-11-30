'use strict';

const { normalize } = require('./leadAssistantCalendar.service');
const { areaIn, areaByName } = require('./leadAssistantConversationPolicy.service');
const { matchesArea, listedPosition, asksOfferPrice } = require('./leadAssistantOfferDiscovery.service');
const { offerSections, isOfferActive } = require('./leadAssistantPromotionImages.service');

const more = /\b(?:otras?|mas|distintas?|diferentes?) (?:promos?|promocion(?:es)?|ofertas?|descuentos?)\b|\b(?:promos?|promocion(?:es)?|ofertas?) (?:mas|distintas?|diferentes?)\b/;
const browsing = /^(?:(?:hola|pues|si|no|pero|y) )*(?:busco|quiero (?:ver|conocer)|ensename|muestrame) (?:una?s?|alguna?s?|las) (?:promos?|promocion(?:es)?|ofertas?)(?: (?:que (?:hay|teneis)|activas?|vigentes?|por favor))?$/;
const bookingFollowup = /^(?:(?:y|pero|si|vale|entonces) )*(?:(?:quiero|dame) (?:una )?cita|que horarios hay(?: para (?:una )?valoracion)?)(?: por favor)?$/;
const titles = sections => new Intl.ListFormat('es').format(sections.map(([,s])=>'«'+s.title.split(' · ')[0]+'»'));

// Store only published offer keys. Ordinals and prices after a list refer to
// those choices, even on a channel that attaches the original ad to each turn.
function browseOffers(fields, message, previous, timezone, readOriginKey) {
  const text = normalize(message).replace(/\b(?:busno|busoc)\b/g,'busco').replace(/\b(?:promso|pormos|prmos)\b/g,'promos');
  const choosingSlot = ['offered','contact','confirm','booked'].includes(previous?.bookingStage);
  const prior = choosingSlot ? null : previous?.offerBrowser;
  const declines = /\bno\s+(?:quiero|busco|necesito|me interesa[n]?)\s+(?:ver\s+)?(?:otras?|m[aá]s)\s+(?:promos?|promoci[oó]n(?:es)?|ofertas?|descuentos?)(?:\s+(?:gracias|por favor))?[.! ]*$/iu.test(message);
  if (declines) return {reply:'De acuerdo, dejamos las demás promociones aquí.'};
  const asksMore = (more.test(text) || ((previous?.promotionKey || prior) && /^(?:no |mejor |prefiero |quiero )*(?:otra|otras)(?: por favor)?$/.test(text))) && !/\b(?:si elijo|compara\w*|diferencias? entre|caduca\w*|vence\w*|financi\w*)\b/.test(text);
  const asksToBrowse = browsing.test(text);
  const needsChoice = prior && (asksOfferPrice(text) || bookingFollowup.test(text));
  const position = prior ? listedPosition(message) : -1;
  if (!asksMore && !asksToBrowse && !needsChoice && position < 0) return null;

  const sections = offerSections(fields.promotions);
  const active = [...sections].filter(([,section])=>isOfferActive(section,{timezone}));
  if (position >= 0) {
    const key = prior.keys[position];
    if (key && active.some(([id])=>id===key)) return {selectedKey:key,selectedByPosition:true,forBooking:prior.forBooking === true};
    const available = active.filter(([key])=>prior.keys.includes(key));
    if (available.length) return {state:prior,reply:'Puedes elegir entre '+titles(available)+'. ¿Cuál te interesa?'};
  }
  if (needsChoice && !asksMore && !asksToBrowse) {
    const choices = prior.keys.map(key=>active.find(([id])=>id===key)).filter(Boolean);
    const wantsAppointment = bookingFollowup.test(text);
    if (choices.length === 1) return {selectedKey:choices[0][0], forBooking:wantsAppointment};
    if (choices.length && wantsAppointment) return {state:{...prior,forBooking:true},
      reply:'Para buscarte un hueco, ¿qué promoción quieres valorar? '+titles(choices)+'.'};
    if (choices.length) return {state:prior,reply:'¿Cuál de estas promociones te interesa? '+titles(choices)+'.'};
    return {state:prior,reply:'Ahora mismo no hay otras promociones vigentes entre esas opciones. ¿Qué tratamiento te interesa?'};
  }
  const originKey = readOriginKey?.() || previous?.originPromotionKey;
  // On a new referral a request for information can still introduce that offer.
  if (originKey && readOriginKey && !asksMore) return null;
  const excludedKey = previous?.promotionKey || prior?.excludedKey || originKey || null;
  const area = areaIn(text) || (asksMore && areaByName(prior?.area));
  const eligible = active.filter(([key,s])=>key!==excludedKey && matchesArea(s,area));
  const alreadyShown = prior?.area === (area?.name || null) ? prior.shownKeys || prior.keys : [];
  const choices = eligible.filter(([key])=>!alreadyShown.includes(key)).slice(0,3);
  if (eligible.length && !choices.length) {
    return {state:prior,originKey,reply:'Ya hemos visto las promociones vigentes'+(area ? ' para '+area.label : '')+'. ¿Cuál te gustaría retomar?'};
  }
  const keys = choices.map(([key])=>key);
  const state = {excludedKey,keys,shownKeys:[...alreadyShown,...keys],area:area?.name || null};
  if (!choices.length) {
    return {state,originKey,reply:'Ahora mismo no hay '+(excludedKey ? 'otras ' : '')+'promociones vigentes'+(area ? ' para '+area.label : '')+'. ¿Qué tratamiento te interesa?'};
  }
  const prefix = area ? 'Para '+area.label+' tenemos ' : excludedKey ? 'También tenemos ' : 'Tenemos ';
  return {state,originKey,reply:prefix+titles(choices)+'. ¿Cuál te gustaría ver?'};
}

module.exports = { browseOffers };

'use strict';

const { normalize, bookingRequest } = require('./leadAssistantCalendar.service');
const { areaIn, areaByName, isExpressionArea } = require('./leadAssistantConversationPolicy.service');
const { offerSections, isOfferActive } = require('./leadAssistantPromotionImages.service');
const { currentPrice, listedOffers } = require('./leadAssistantOfferDiscovery.service');

const numbers = ['cero', 'una', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez'];
const zoneQuantity = /\b(hasta )?(\d+|un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez) zonas?\b/;
const visitQuantity = /\b(\d+|un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez) (citas?|sesiones?|visitas?)\b/;
const bodilyAreas = new Set(['abdomen', 'brazos', 'muslos', 'caderas', 'gluteos', 'piernas', 'cintura']);
const volumeIndication = /\b(?:reduc\w*|bajar|tratamiento (?:del|para)) (?:el |la )?(?:volumen|grasa)\b/;
const formatList = new Intl.ListFormat('es');
const formatOptions = new Intl.ListFormat('es', {type:'disjunction'});

function number(word) {
  if (/^\d+$/.test(word)) return Number(word);
  return word === 'un' || word === 'uno' ? 1 : numbers.indexOf(word);
}

function packageTerms(key, section) {
  const published = currentPrice(section.lines);
  if (!published) return null;
  const description = normalize(published.split(/[.!?](?:\s|$)/u)[0]);
  const zones = zoneQuantity.exec(description) || zoneQuantity.exec(normalize(section.title));
  const visits = visitQuantity.exec(description);
  const amount = published.match(/(?:desde\s+)?\d+(?:[.,]\d+)?\s*(?:€|euros?\b|[$£])/iu)?.[0];
  if (!zones || !visits || !amount) return null;
  const maxZones = number(zones[2]);
  const count = number(visits[1]);
  if (maxZones < 1 || maxZones > 10 || count < 1 || count > 100) return null;
  return { key, section, title:section.title.split(' · ')[0], maxZones, upTo:!!zones[1], visits:count, amount };
}

function bareAreas(raw) {
  if (/[¿?]/u.test(raw)) return [];
  const words = normalize(raw.replace(/,/gu,' y '))
    .replace(/^(?:(?:pues|seria|serian|sobre todo|principalmente|me interesa|me interesan|para|en|la zona de) )+/u,'');
  const parts = words.split(/ (?:y|e) /u);
  if (parts.length > 3) return [];
  const result = [];
  for (const part of parts) {
    const term = part.replace(/^(?:(?:el|la|los|las|mi|mis|en|del) )+/u,'');
    const area = areaIn(term);
    if (!area || isExpressionArea(area) || area.words.exec(term)?.[0] !== term) return [];
    if (!result.includes(area.name)) result.push(area.name);
  }
  return result;
}

function summary(item) {
  const zones = (item.upTo ? 'hasta ' : '') + numbers[item.maxZones] + (item.maxZones === 1 ? ' zona' : ' zonas');
  return '«'+item.title+'» ('+item.visits+(item.visits === 1 ? ' cita' : ' citas')+', '+zones+', '+item.amount+')';
}

function mentions(text, item) {
  const alias = normalize(item.title).replace(/^(?:programa|bono|pack) /,'');
  return (' '+normalize(text)+' ').includes(' '+alias+' ');
}

function recordAreas(item,choices,prior,areas,correction) {
  const goal = prior?.goal || (volumeIndication.test(normalize(item.section.title)) ? 'volume' : null);
  const itemArea = areaIn(item.section.title);
  if (!areas.every(name => areaByName(name).words.test(normalize(item.section.title)) ||
        (goal === 'volume' && !itemArea && bodilyAreas.has(name)))) return null;
  const alreadyNamed = !correction && prior?.key === item.key ? prior.areas : [];
  const selected = [...new Set([...alreadyNamed, ...areas])];
  if (selected.length > item.maxZones) return null;
  const count = prior?.key === item.key ? prior.count : selected.length;
  const state = { keys:choices.length ? choices.map(option => option.key) : [item.key], key:item.key, count, areas:selected, goal, ...(prior?.selectedZones ? {selectedZones:prior.selectedZones} : {}) };
  const target = formatList.format(selected.map(name => areaByName(name).label));
  if (selected.length < count) return {state, select:item.key, reply:'De acuerdo, '+target+'. ¿Qué otra zona te gustaría valorar?'};
  const assessment = goal === 'volume' ? 'valorar el volumen en '+target : 'valorar '+target;
  return { state, select:item.key, reply:'En la primera visita podemos '+assessment+' y ver si «'+item.title+'» encaja con lo que buscas. ¿Quieres que mire horarios?' };
}

// Use only a clinic's own active packages and published terms. The referral
// identifies the original ad, while this state records the person's choices.
function offerChoice(fields, raw, prior, previousOfferKey, previousReply, timezone) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const text = normalize(raw);
  const question = normalize(String(previousReply || '').match(/¿([^¿?]+)\?\s*$/u)?.[1] || '');
  const correction = raw.match(/^(?:no[, ]+(?:mejor |quer[ií]a decir )?|(?:perd[oó]n|mejor|quer[ií]a decir)[, ]+)(.+)$/iu);
  const fragment = correction?.[1] || raw;
  const combined = fragment.match(/^(.{1,38}?)(?:\s*,\s*|\s+(?:en|para)\s+)(.+)$/iu);
  const includedAreas = combined ? bareAreas(combined[2]) : [];
  const areas = bareAreas(fragment);
  const packageReference = previousOfferKey && text.match(/\b(?:programa|pack|bono|opcion) de (una|dos|tres|cuatro) (?:solas? )?(zonas?)\b/);
  const quantity = packageReference || normalize(includedAreas.length ? combined[1] : fragment).match(/^(?:(?:pues|solo|solamente|para|me interesa|prefiero|la de|el de) )*(\d{1,2}|una?|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|varias)(?: (zonas?|citas?|sesiones?|visitas?))?(?: (?:sola|solo|por favor))?$/u);
  const asksArea = /\b(?:que|cual(?:es)?) (?:otra )?zonas?\b/.test(question) && !/\b(?:cita|horario|hora)\b/.test(question);
  const asksChoice = /\b(?:zonas?|ambas|alguna de las|cual|que opcion|que programa|que bono)\b/.test(question);
  const search = /\b(?:algo|alguna? opcion|teneis|tienes|ofreceis|que hay|que (?:opciones|programas?|bonos?|promos?|promociones)|busco|me interesa)\b/.test(text) &&
    /\b(?:para (?:el )?volumen(?: localizado)?|(?:reduc\w*|bajar|perder) (?:el |la )?(?:volumen|grasa)(?: localizad[ao])?)\b/.test(text) &&
    !/\b(?:no|precio|cuesta|resultado|garanti\w*|dolor|riesgo)\b/.test(text) && !bookingRequest(raw) && !areaIn(raw);
  const hasSpecificTerms = /[€$£]|\b(?:programa|bono|pack) [a-z]+ \d+\b/iu.test(raw);
  const browsing = search && !hasSpecificTerms;
  const pickingQuantity = quantity && (packageReference || asksChoice || (prior && !prior.key && !question));
  const pendingArea = prior?.key && (correction || prior.areas.length < prior.count);
  if (!browsing && !pickingQuantity && !(areas.length && (asksArea || pendingArea))) return null;

  const packages = [...offerSections(fields.promotions)]
    .filter(([, section]) => isOfferActive(section,{timezone}))
    .map(([key, section]) => packageTerms(key, section)).filter(Boolean);
  if (!packages.length) return null;
  const byKey = key => packages.find(item => item.key === key);
  if (browsing) {
    if (packages.some(item => mentions(raw,item))) return null;
    const choices = packages.filter(item => volumeIndication.test(normalize(item.section.title)));
    if (!choices.length) return null;
    const related = byKey(previousOfferKey);
    if (related && !choices.includes(related) &&
        choices.some(item => mentions([related.section.guide, ...related.section.lines].join(' '),item))) choices.push(related);
    if (choices.length > 3) return null;
    const state = { keys:choices.map(item => item.key), key:null, count:0, areas:[], goal:'volume' };
    if (choices.length === 1) {
      const item = choices[0];
      return { state:{...state,key:item.key,count:1}, select:item.key,
        reply:'Para volumen localizado tienes '+summary(item)+'. ¿Qué zona te gustaría valorar?' };
    }
    const counts = [...new Set(choices.map(item => item.maxZones))].sort((a,b) => a-b);
    const prompt = counts.length === choices.length
      ? '¿Quieres trabajar '+formatOptions.format(counts.map(n => n === 1 ? 'una zona' : numbers[n]+' zonas'))+'?'
      : '¿Qué programa te interesa?';
    return { state, reply:'Para volumen localizado tienes '+formatList.format(choices.map(summary))+'. '+prompt };
  }

  const choices = prior?.keys?.length ? prior.keys.map(byKey).filter(Boolean)
    : packageReference && byKey(previousOfferKey)
    ? packages.filter(item => item.key === previousOfferKey || volumeIndication.test(normalize(item.section.title)))
    : listedOffers(fields,previousReply || '',{timezone}).map(item => byKey(item.key)).filter(Boolean);
  if (pickingQuantity) {
    if (!choices.length || /\d{1,2}:\d{2}/u.test(previousReply || '')) return null;
    const multiple = quantity[1] === 'varias';
    const count = number(quantity[1]);
    const visits = /^(?:citas?|sesiones?|visitas?)$/.test(quantity[2] || '');
    const matches = choices.filter(item => multiple ? item.maxZones > 1 : (visits ? item.visits : item.maxZones) === count);
    if (matches.length !== 1) return null;
    const item = matches[0];
    const desiredZones = multiple ? Math.min(2,item.maxZones) : visits ? 1 : count;
    const state = { keys:choices.map(item => item.key), key:item.key, count:desiredZones, areas:[], goal:prior?.goal || null,
      ...(!visits ? {selectedZones:multiple ? 'varias' : count} : {}) };
    if (includedAreas.length) {
      if (includedAreas.length > desiredZones) return null;
      return recordAreas(item,choices,state,includedAreas,false);
    }
    return { state, select:item.key, reply:'Tienes '+summary(item)+'. '+(desiredZones > 1 ? '¿Qué zonas te gustaría valorar?' : '¿Qué zona te gustaría valorar?') };
  }

  // A conversation begun on an earlier version may only have the last question.
  const named = packages.filter(item => mentions(previousReply,item));
  const item = byKey(prior?.key) || (named.length === 1 && named[0]) || (!named.length && asksArea && byKey(previousOfferKey));
  if (!item) return null;
  return recordAreas(item,choices,prior,areas,!!correction);

}

module.exports = { offerChoice };

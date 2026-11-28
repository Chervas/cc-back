'use strict';

const {normalize} = require('./leadAssistantCalendar.service');
const {namedClinicTreatment,listedOffers,currentPrice} = require('./leadAssistantOfferDiscovery.service');

const purpose = /\b(?:para (?:que|q) (?:me )?(?:sir[vb]es?|sirven|sirbe|sirben|es (?:el|este|ese) tratamiento)|(?:esto|eso|ese tratamiento|el tratamiento) que hace|que (?:hace|beneficios tiene)(?: el| este| ese)? tratamiento|cual es (?:su|el) objetivo)\b/;
const treatmentCorrection = /^(?:(?:perdon|perdona|no|yo no|tu no|eso no) )*(?:(?:me (?:refiero|referia)|pregunto|decia|digo)(?: (?:a|por))? )?(?:el|al|del) tratamiento(?: digo| decia| me refiero| no tu| no yo)?$/;
const acceptance = /^(?:si|vale|ok|claro|cuentame|explicame)(?: (?:por favor|gracias|cuentame|explicame))?$/;
const capabilities = 'Puedo explicarte los tratamientos y promociones de la clínica y consultar horas para una cita.';
const roleQuestion = /\b(?:como (?:asistente|bot|ia)|tu (?:como (?:asistente|bot|ia) |para (?:que|q) sirves|que (?:haces|puedes hacer))|(?:que haces|para (?:que|q) sirves) tu)\b/;
const benefitHeading = /^(?:en que lo puedes notar|objetivos?(?: del tratamiento)?|beneficios?|para que sirve)$/;
const procedureHeading = /^(?:que se hace\b.*|en que consiste(?: el tratamiento)?|procedimiento)$/;

function guideSentences(offer, heading) {
  const lines=[...(offer?.guide || '').split('\n'),...(offer?.terms || offer?.lines || [])];
  for (const line of lines) {
    const parts=line.trim().replace(/^[-*]\s+/, '').replace(/\*\*/g,'').match(/^([^.:]{3,70})[.:]\s+(.+)$/u);
    if (!parts || !heading.test(normalize(parts[1]))) continue;
    const result=parts[2].split(/(?<=[.!?])\s+/u).filter(s=>s.length<=320 &&
      !/https?:|\b(?:ficha interna|explica|comenta al|puedes decir|evita|no prometas|si preguntan)\b/iu.test(s));
    if (result.length) return result;
  }
  return [];
}

function explanation({fields,offer,userText,history,timezone}) {
  const text=normalize(userText);
  const prior = history.filter(m=>m.role==='assistant').at(-1)?.text || '';
  const previousQuestion=history.filter(m=>m.role==='user').at(-1)?.text || '';
  const followup=acceptance.test(text);
  const invitation=normalize(prior.match(/¿([^¿?]+)\?\s*$/u)?.[1] || '');
  const wantsSteps=followup && /\b(?:te cuente|te explique|saber) (?:como es la sesion|en que consiste)\b/.test(invitation);
  const wantsInfo=followup && /\b(?:saber mas|mas informacion|te explique (?:el|este|ese) tratamiento)\b/.test(invitation);
  const repair=treatmentCorrection.test(text) && (purpose.test(normalize(previousQuestion)) || roleQuestion.test(normalize(previousQuestion)) || /\b(?:asistente|te (?:informo|ayudo))\b/i.test(prior));
  if (offer?.selectedFromList) {
    const amount=currentPrice(offer.terms);
    return 'La de «'+offer.title.split(' · ')[0]+'».'+(amount ? ' '+amount+'.' : '')+' ¿Qué te gustaría saber?';
  }
  if (roleQuestion.test(text) && !repair && !/\b(?:me refiero|me referia)\b/.test(text))
    return capabilities;
  if (!purpose.test(text) && !repair && !wantsSteps && !wantsInfo) return null;
  // More specific questions (e.g. suitability for a goal or a second question
  // about a price) need the full commercial reasoning and its own safeguards.
  if (purpose.test(text) && /\b(?:para (?:reducir|quitar|eliminar|aliviar)|precio|cuanto|sirve para mi|cada (?:una|uno))\b/.test(text)) return null;
  let subject=offer;
  if (!subject) {
    const known=listedOffers(fields,prior,{timezone}).map(x=>x.section);
    if (known.length===1) subject=known[0];
    else if (known.length>1) return '¿De cuál quieres que te explique el objetivo? '+new Intl.ListFormat('es',{type:'disjunction'}).format(known.map(s=>'«'+s.title.split(' · ')[0]+'»'))+'.';
  }
  if (!subject) {
    const named=namedClinicTreatment(fields,userText) || namedClinicTreatment(fields,previousQuestion);
    if (named) return named.description;
    if (!repair && /\bpara (?:que|q) sirves\b/.test(text)) return capabilities;
    return '¿Qué tratamiento te interesa? Con el nombre o la zona puedo explicarte para qué sirve.';
  }
  const benefits=guideSentences(subject,benefitHeading);
  const steps=guideSentences(subject,procedureHeading);
  if (wantsSteps && steps.length) {
    const remaining=steps.length > 1 && prior.includes(steps[0]) ? steps.slice(1) : steps;
    return remaining.slice(0,2).join(' ').replace(/la ficha incluye /iu,'se hace ');
  }
  const name=subject.title.split(' · ')[0];
  if (benefits.length) {
    if (repair && prior.includes(benefits[0]) && steps.length) {
      return 'Me refería a «'+name+'». '+steps[0]+' ¿Quieres que te cuente en qué consiste?';
    }
    return benefits[0]+(steps.length ? ' ¿Quieres que te cuente cómo es la sesión?' : '');
  }
  if (steps.length) return steps[0];
  const named=namedClinicTreatment(fields,name);
  return named?.description || 'Para «'+name+'» el equipo tendría que confirmarte qué objetivo tiene en tu caso.';
}

module.exports = {explanation,guideSentences,benefitHeading};

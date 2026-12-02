'use strict';

const {normalize} = require('./leadAssistantCalendar.service');
const {offerSections,displayTitle} = require('./leadAssistantPromotionImages.service');
const {namedDefinition,definitionSubject,definitionOffers,treatmentFamily,fillerComparison,namedClinicTreatment,listedOffers,currentPrice,packagedTreatment} = require('./leadAssistantOfferDiscovery.service');

const purpose = /\b(?:para (?:que|q) (?:me )?(?:sir[vb]es?|sirven|sirbe|sirben|es (?:el|este|ese) tratamiento)|(?:esto|eso|ese tratamiento|el tratamiento) que hace|que (?:hace|beneficios tiene)(?: el| este| ese)? tratamiento|cual es (?:su|el) objetivo)\b/;
const treatmentCorrection = /^(?:(?:perdon|perdona|no|yo no|tu no|eso no) )*(?:(?:me (?:refiero|referia)|pregunto|decia|digo)(?: (?:a|por))? )?(?:el|al|del) tratamiento(?: digo| decia| me refiero| no tu| no yo)?$/;
const acceptance = /^(?:si|vale|ok|claro|cuentame|explicame)(?: (?:por favor|gracias|cuentame|explicame))?$/;
const capabilities = 'Puedo explicarte los tratamientos y promociones de la clínica y consultar horas para una cita.';
const roleQuestion = /\b(?:como (?:asistente|bot|ia)|tu (?:como (?:asistente|bot|ia) |para (?:que|q) sirves|que (?:haces|puedes hacer))|(?:que haces|para (?:que|q) sirves) tu)\b/;
const benefitHeading = /^(?:en que lo puedes notar|objetivos?(?: del tratamiento)?|beneficios?|para que sirve)$/;
const procedureHeading = /^(?:que se hace\b.*|en que consiste(?: el tratamiento)?|procedimiento)$/;
const definitionHeading = /^(?:que es|que son|descripcion|definicion|composicion|ingredientes?)(?: del (?:producto|tratamiento))?$/;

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

function overviewAndPrice(offer, userText) {
  if (!offer) return null;
  const text = normalize(userText);
  const procedure = /\b(?:como (?:es|se hace|se realiza)|en que consiste)\b/;
  const price = /\b(?:que precio|precio tiene|cuanto (?:cuesta|vale|sale)|que coste)\b/;
  const visitPrice = /\b(?:precio de|cuanto (?:cuesta|vale|sale)) (?:la |una |esa )?(?:cita|consulta|valoracion|primera visita)\b/;
  if (!procedure.test(text) || !price.test(text) ||
      visitPrice.test(text) || /\b(?:por (?:vial|mililitro|ml)|(?:el|un) vial|financi\w*|cuotas)\b/.test(text)) return null;
  const amount = currentPrice(offer.terms);
  const steps = guideSentences(offer, procedureHeading).slice(0, 2).join(' ');
  if (!amount || !steps) return null;
  const description = /[.!?]$/.test(steps) ? steps : steps + '.';
  return description + ' El precio de la promoción es ' + amount + '. ¿Quieres que mire horarios para una valoración?';
}

function compareVariants(fields, userText, timezone) {
  const text = normalize(userText);
  const family = text.match(/\b(?:se diferencia[n]?|diferencia (?:hay )?entre|compar(?:a|ame|ais)) (?:los |las |el |la )?([a-z]{6,})\b/)?.[1];
  if (!family) return null;
  const {areaIn} = require('./leadAssistantConversationPolicy.service');
  const candidates = definitionOffers(offerSections(fields.promotions),family,{timezone}).map(([,section])=>({
    section, area:areaIn(section.title), title:displayTitle(section),
  })).filter(item=>item.area?.words.test(text));
  if (candidates.length !== 2 || candidates[0].area === candidates[1].area) return null;
  const asksPrice = /\b(?:precio|tarifa|cuanto (?:cuesta|vale))\b/.test(text);
  const options = candidates.map(({title,section}) => {
    const benefit = guideSentences(section,benefitHeading)[0];
    const price = asksPrice && currentPrice(section.lines);
    return [title+'.',benefit,price && price+'.'].filter(Boolean).join(' ');
  });
  return options.join(' ');
}

// Resolve definitions against this clinic's own entries. A previous answer can
// identify the topic, but it never supplies medical facts for the next answer.
function explainNamedTreatment({fields,offer,userText,history,prior,timezone,continuing}) {
  const text = normalize(userText);
  const mechanism = /\b(?:como (?:funciona[n]?|actua[n]?)|(?:de que|con que) (?:esta[n]? hech[oa]s?|se compone[n]?)|(?:cual es|que tiene[n]?) (?:su |la )?composicion)\b/.test(text);
  const comparison = /\b(?:rellenos?|volumen)\b/.test(normalize(userText)) &&
    /\b(?:es|son|como|aportan?|dan?|rellena[n]?)\b/.test(normalize(userText));
  const current = definitionSubject(userText);
  const reasks = /^(?:(?:pero|y|entonces|si|vale) )*(?:que|q) (?:es|son|osn|sno)(?: (?:eso|esto|exactamente|en realidad))?$/.test(text);
  if (!current && !continuing && !comparison && !mechanism && !reasks) return null;
  const previous = history.filter(m => m.role === 'user' && !acceptance.test(normalize(m.text))).at(-1);
  const sections = offerSections(fields.promotions);
  const previousSubject = definitionSubject(previous?.text);
  let subject = current || previousSubject;
  if (reasks && !subject) {
    const named = treatmentFamily(sections,previous?.text || '',{timezone});
    const listed = listedOffers(fields,prior,{timezone}).map(item=>[item.key,item.section]);
    const options = named.length ? named : listed;
    const names = [...new Set(options.map(([,section])=>normalize(section.title.split(/ para | · /iu)[0])))];
    subject = names.length === 1 ? names[0] : offer?.title;
    if (!subject && listed.length>1) return '¿De cuál quieres que te hable? '+new Intl.ListFormat('es',{type:'disjunction'}).format(listed.slice(0,4).map(([,s])=>s.title.split(' · ')[0]))+'.';
  }
  if (!subject) return null;
  if (/\s[yo] (?:el|la|los|las) /.test(subject) && !subject.includes(' para ')) {
    return '¿Cuál de los dos tratamientos quieres que te explique primero?';
  }
  const selectedEntries = definitionOffers(sections,subject,{timezone});
  let items = selectedEntries.map(([,s]) => s);
  const selected = items.find(s => s.title === offer?.title);
  if (selected) items = [selected];
  if (!items.length) {
    const named = namedDefinition(fields,subject);
    if (named) return named.description;
    return 'No identifico ese nombre en los tratamientos que me ha indicado la clínica. ¿Puedes decirme cómo aparece escrito o para qué zona preguntas?';
  }
  if (items.length === 1 && packagedTreatment(items[0].title) === subject) {
    const item = items[0];
    const detail = guideSentences(item,definitionHeading)[0] || guideSentences(item,procedureHeading)[0];
    if (detail && !prior.includes(detail)) return detail;
    const benefit = guideSentences(item,benefitHeading)[0];
    return (benefit && !prior.includes(benefit) ? benefit+' ' : '')+'El personal sanitario puede explicarte en la valoración cómo se realiza el tratamiento.';
  }
  const titles = items.map(s => s.title.split(' · ')[0]);
  const variants = titles.map(t => t.match(/^(.+?) para (.+)$/iu));
  const family = items.length > 1 && variants.every(v => v && v[1] === variants[0][1]);
  if (items.length > 1 && (!family || items.length > 3)) {
    return '¿De cuál quieres saber más? '+new Intl.ListFormat('es',{type:'disjunction'}).format(titles.slice(0,4).map(t=>'«'+t+'»'))+'.';
  }
  const contrasts = items.map(fillerComparison).filter(Boolean);
  const previouslyAsked = current && previousSubject && definitionOffers(sections,previousSubject,{timezone});
  const sameDefinition = previouslyAsked && previouslyAsked.length === selectedEntries.length &&
    previouslyAsked.every(([key],i)=>selectedEntries[i][0]===key);
  if (reasks || sameDefinition) {
    const definitions = items.map(item=>guideSentences(item,definitionHeading)[0]);
    if (definitions[0] && definitions.every(value=>value===definitions[0])) return definitions[0];
    const name = family ? variants[0][1] : titles[0];
    const documentedUse = guideSentences(items[0],benefitHeading)[0];
    const confirmed = documentedUse && !prior.includes(documentedUse) ? documentedUse+' ' : '';
    return confirmed+'El personal sanitario te puede confirmar la composición exacta del preparado de «'+name+'» en la valoración.';
  }
  const oldFillerClaim = continuing && /\b(?:son|es) (?:un tipo de |un |unos )?relleno/i.test(prior);
  if (((comparison && !current) || oldFillerClaim) && contrasts.length) {
    const correction = oldFillerClaim ? 'Corrijo lo que te dije sobre el relleno. ' : '';
    return correction+contrasts[0];
  }
  if (mechanism && !current) {
    const heading = /\b(?:hech[oa]s?|composicion|compone[n]?)\b/.test(text)
      ? /^(?:composicion|ingredientes?|principios? activos?)$/ : /^(?:mecanismo de accion|como funciona[n]?|como actua[n]?)$/;
    const answers = items.map(s => guideSentences(s,heading)[0]);
    if (answers[0] && answers.every(a => a === answers[0])) return answers[0];
    return 'Ese detalle no figura en la descripción del tratamiento. El personal sanitario te lo puede explicar mejor en la valoración.';
  }
  const details = items.map(section => {
    const steps = guideSentences(section,procedureHeading);
    const benefit = guideSentences(section,benefitHeading)[0];
    const definition = guideSentences(section,definitionHeading)[0];
    const step = steps.find(sentence => /\b(?:sesión|sesiones)\b/iu.test(sentence)) || steps[0];
    return {fact:continuing ? step : definition || benefit || step, step, benefit};
  });
  const lower = text => text.charAt(0).toLocaleLowerCase('es')+text.slice(1);
  // A clinic may explicitly state the purpose in its procedure rather than
  // provide a separate definition. Keep that statement scoped to its variant.
  if (!continuing && family && items.length === 2) {
    const [first,other] = variants;
    const procedure = guideSentences(items[0],procedureHeading)[0];
    const stated = procedure?.match(/\btratamiento m[eé]dico con ([\p{L} -]+?) para ([^.!?]+)[.!]?$/iu);
    if (stated && normalize(stated[1]) === normalize(first[1])) {
      return 'En la clínica usamos '+lower(first[1])+' como tratamiento médico para '+stated[2]+' en '+first[2]+'. También tenemos una opción para '+other[2]+'.'+
        (details.every(d => d.step) ? ' ¿Quieres que te cuente cómo es la sesión en cada caso?' : '');
    }
  }
  const statements = details.map(({fact},i) => {
    if (!fact) return 'El personal sanitario puede explicarte «'+titles[i]+'» con más detalle en la valoración.';
    const label = family ? 'Para '+variants[i][2] : 'En el tratamiento de '+titles[i];
    const prose = fact.replace(/la ficha incluye/iu,'se incluye').replace(/^Valoración de /u,'Se hace una valoración de ');
    return label+', '+(prose.startsWith('Si se indica el tratamiento, ') ? 'si el equipo lo indica, '+prose.slice('Si se indica el tratamiento, '.length) : lower(prose));
  });
  const intro = family && !continuing ? 'Ofrecemos '+lower(variants[0][1])+' en varias modalidades. ' : '';
  const invite = !continuing && details.every(d => d.step && d.benefit && d.step !== d.benefit);
  return intro+statements.join(' ')+(invite ? ' ¿Quieres que te cuente cómo es la sesión?' : '');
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
  const defined = explainNamedTreatment({fields,offer,userText,history,prior,timezone,continuing:wantsSteps || wantsInfo});
  if (defined) return defined;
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

function componentPurpose(offer, userText) {
  const text = normalize(userText);
  const component = text.match(/^(?:(?:y|pero|entonces) )?(?:para que sirve|que aporta) (?:el |la )?([a-z][a-z ]{3,42})$/)?.[1];
  if (!component || !normalize(offer?.title).includes(component)) return null;
  const details = [offer?.guide,...(offer?.terms || offer?.lines || [])].filter(Boolean).join('\n')
    .split(/(?<=[.!?])\s+|\n/u)
    .map(sentence=>sentence.replace(/^[-*]\s+\*\*[^*]+?\.?\*\*\s*|\*\*/g,'').trim());
  return details.find(sentence=>sentence.length < 230 && !/[€$£¿?<>]|https?:/u.test(sentence) &&
    normalize(sentence).includes(component) &&
    /\b(?:orienta a|para (?:cuidar|hidratar|ayudar)|trabaja|contribuye a|busca|objetivo|hidratacion)\b/.test(normalize(sentence)));
}

module.exports = {explanation,overviewAndPrice,compareVariants,componentPurpose,guideSentences,benefitHeading,procedureHeading};

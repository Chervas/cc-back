'use strict';

const {normalize,bookingRequest} = require('./leadAssistantCalendar.service');
const {offerSections,isOfferActive} = require('./leadAssistantPromotionImages.service');
const {tableRows} = require('../lib/lead-assistant-tables');

const areaTerm = word => ({cuerpo:'corporal',corporales:'corporal',cara:'facial',rostro:'facial',faciales:'facial'})[word] || word;
const stripArticle = value => value.replace(/^(?:(?:una?|otra?|la|el|de|del|para|por|cita|valoracion) )+/,'').trim();
function matches(title, tokens) {
  const words=normalize(title).split(' ').map(areaTerm);
  return tokens.length && tokens.every(token=>words.includes(areaTerm(token)) || (token.length>=4 && words.includes(token+'es')));
}

// Resolve an elliptical booking request only against the clinic's active offers.
// An unqualified shared brand may refer back to this enquiry's verified advert.
function changedBookingOffer(fields,raw,origin,previous,timezone) {
  const text=normalize(raw);
  if (/[?¿]/u.test(raw) || /\b(?:no (?:quiero|busco|necesito|reserv)|no me reserves|mejor no|solo (?:queria )?informacion|cuesta|precio)\b/.test(text)) return null;
  const change=text.match(/^(?:(?:no|pues|espera|vale|mejor|entonces|ahora|al final|en realidad) )*(?:dame|reservame|buscame|quiero (?:una )?cita|prefiero (?:una )?cita|me (?:das|buscas) (?:una )?cita) (.+)$/);
  const short=stripArticle(change?.[1] || text);
  if (!change && !(previous?.length && short.split(' ').length<=5)) return null;
  const terms=short.split(' ').filter(t=>t && !['una','con','para','por','del','las','los','la','el','un','de','favor'].includes(t));
  if (!terms.length || terms.length>10 || terms.every(t=>['programa','tratamiento','promo','bono','oferta'].includes(t))) return null;
  const choices=[...offerSections(fields.promotions || '')].filter(([key,offer])=>
    isOfferActive(offer,{timezone}) && (!previous?.length || change || previous.includes(key)) && matches(offer.title,terms));
  const selected=choices.length===1 ? choices[0] : choices.find(([key])=>key===origin);
  if (selected) return {key:selected[0]};
  if (choices.length>=2 && choices.length<=3) return {keys:choices.map(([key])=>key),
    question:'¿Para cuál quieres la cita, '+new Intl.ListFormat('es',{type:'disjunction'}).format(choices.map(([,o])=>'«'+o.title.split(' · ')[0]+'»'))+'?'};
  return null;
}

// A short name picked from a list can identify a non-promotional treatment.
// Do not inherit the calendar of the original offer just because both are facial.
function listedTreatment(fields,raw,previous,area) {
  const text=normalize(raw);
  if (!previous || /[?!¿]/u.test(raw) || bookingRequest(raw)) return null;
  const terms=stripArticle(text.replace(/^(?:me (?:interesa|interesan)|prefiero|quiero|la opcion de) /,'')).split(' ').filter(t=>t.length>=3 && !['los','las','una','del','para','con','por'].includes(t));
  if (terms.length<2 || terms.length>6) return null;
  const rows=tableRows(fields.context || '',[/^(?:tratamiento|servicio)s?$/,/explicar|descripci[oó]n|en que consiste/],{includeHeading:true});
  const names=rows.map(({heading,values:[name,description]})=>({name,description,heading}))
    .filter(t=>t.name.length<=100 && t.description.length<=420 && !/https?:\/\//i.test(t.name+t.description) &&
      matches(t.name,terms));
  const listed=names.filter(t=>(' '+normalize(previous)+' ').includes(' '+normalize(t.name)+' '));
  if (listed.length===1) return listed[0];
  if (names.length===1 && normalize(names[0].name)===terms.join(' ')) return names[0];
  const facial=area && ['rostro','cutis','frente','ojos','expression_lines','expression_around_eyes'].includes(area.name);
  const same=facial ? names.filter(r=>/\bfacial(?:es)?\b/.test(normalize(r.name+' '+r.heading))) : [];
  return same.length===1 ? same[0] : null;
}

// Older replies sometimes asked for a time band or promised a lookup without
// having consulted the calendar. Recover explicit scheduling details from that
// last offer so the next answer can perform the lookup in an open thread.
function schedulePrompt(previous,answer) {
  const prior=normalize(previous);
  if (!/\b(?:valoracion|horarios?|huecos?|cita|agenda)\b/.test(prior) ||
      /\b(?:precio|cuesta|caduca|vence|resultado|recordatorio|llamada|prefieres esperar)\b/.test(prior)) return null;
  const either=/\bmanana o (?:por )?(?:la )?tarde\b/.test(prior);
  const askingDay=/\b(?:que dia|que fecha|para cuando|cuando te (?:va|viene) bien)\b/.test(prior);
  const agreesToSearch=/\b(?:te sirve|quieres|te parece) que (?:lo mire|te (?:mire|busque)|mire).{0,65}\b(?:horarios?|huecos?|dos opciones)\b/.test(prior);
  if (!either && !askingDay && !agreesToSearch) return null;
  const raw=normalize(answer);
  const yes=/^(?:si|vale|ok|adelante|claro|perfecto)(?: por favor)?$/.test(raw);
  const time=/^(?:(?:mejor|el|por|la|a|al|para|si|prefiero) )*(?:lunes|martes|miercoles|jueves|viernes|sabado|domingo|hoy|manana|pasado manana|medio ?dia|tarde)(?: (?:al medio ?dia|por la (?:manana|tarde)))?$/.test(raw);
  if ((!agreesToSearch || !yes) && !time) return null;
  if (either && raw==='manana') return 'por la mañana';
  const middle=/\bmedio ?dia\b/.test(prior) && !either;
  if (time) return raw+(!/\b(?:tarde|medio ?dia|por la manana)\b/.test(raw) && middle ? ' al mediodía' : '');
  const date=/\bpasado manana\b/.test(prior) ? 'pasado mañana' : /\bmanana\b/.test(prior.replace(/(?:por la|de la|esta) manana/g,''))?'mañana':'';
  return [date,middle?'al mediodía':''].filter(Boolean).join(' ') || null;
}

module.exports={changedBookingOffer,listedTreatment,schedulePrompt};

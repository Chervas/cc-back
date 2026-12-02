'use strict';

// The transcript sent to the model contains only the application's commercial
// projection of this enquiry. Booking records and raw messages never enter it.
const pageSize = 128;
const maxCharacters = 100000;
const recentExchanges = 8;

function exchange(question, answer, booking) {
  if (question && answer) return [{ role: 'user', text: question }, { role: 'assistant', text: answer }];
  return require('./leadAssistantBooking.service').bookingHistory(booking);
}

function words(value) {
  return String(value || '').normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().match(/[a-z0-9]+/g) || [];
}
const stop = new Set(words('para como donde cuando desde tenia tengo tienes teneis puedo puedes podemos dije dijiste dicho quiero querria queria eres sobre estoy estamos habia algo alguna algunos saber mejor sabes antes entonces principio acuerdas recuerdas consulta programa clinica promocion tratamiento'));
const preference = /\b(?:prefiero|preferiria|me interesa|me gustaria|solo puedo|solo podria|podria ir|puedo ir|puedo acudir|disponibilidad|por trabajo|mi presupuesto|llegaria|vendria|vengo|iria en|me organizo|busco|quiero|he decidido|cambio de idea|en realidad|mejor que|descarto|no quiero|no puedo)\b/;

// Keep chronological ordering, the initial request and the recent dialogue.
// When lengthy answers take up the allowance, earlier verbatim preferences
// and exchanges relevant to this question get priority over filler.
function forModel(exchanges, question) {
  const scoped = exchanges.filter(row=>row.messages?.length);
  const lengths = scoped.map(row=>row.messages.reduce((sum,m)=>sum+m.text.length,0));
  if (lengths.reduce((a,b)=>a+b,0) <= maxCharacters) return scoped.flatMap(row=>row.messages);
  const chosen = new Set();
  let remaining = maxCharacters;
  function take(index) {
    if (chosen.has(index) || lengths[index] > remaining) return;
    chosen.add(index);
    remaining -= lengths[index];
  }
  for (let i=scoped.length-1;i>=Math.max(0,scoped.length-recentExchanges);i--) take(i);
  take(0);
  const terms = new Set(words(question).filter(word=>word.length>=4 && !stop.has(word)));
  const ranked = scoped.map((row,index)=>{
    const contact = row.messages.filter(message=>message.role==='user').map(message=>message.text).join(' ');
    const tokens = words(contact);
    const matched = [...new Set(tokens)].filter(word=>terms.has(word)).length;
    return {index,rank:matched*2+Number(preference.test(tokens.join(' ')))};
  }).sort((a,b)=>b.rank-a.rank || b.index-a.index);
  for (const {index} of ranked) take(index);
  return scoped.flatMap((row,index)=>chosen.has(index) ? row.messages : []);
}

module.exports = {pageSize,maxCharacters,recentExchanges,exchange,forModel};

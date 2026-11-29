'use strict';

const {normalize} = require('./leadAssistantCalendar.service');
const {namedClinicTreatment} = require('./leadAssistantOfferDiscovery.service');

const device = /\b(?:tecnolog[ií]as?|tecnicas?|aparatos?|maquinas?|dispositivos?|aparatologia|(?:que|cual|tipo de|nombre del) equipo|equipo (?:usa\w*|utiliza\w*|concreto|exacto))\b/;
const brand = /\b(?:(?:que|la|de|alguna|su) marca|marca (?:del?|concreta|exacta)|fabricante|modelo|como se llama el (?:aparato|equipo))\b/;
const substance = /\b(?:que|cual|nombre|tipo de)\b.*\b(?:sustancias?|ingredientes?|producto|principios? activos?|material|composicion)\b/;
const parameter = /\b(?:potencia|longitud de onda|concentracion|intensidad|parametros?)\b/;
const assessment = 'El personal sanitario te lo puede explicar mejor en la valoración.';
const fallback = {
  device:'No tengo confirmado qué tecnología se utiliza',brand:'No tengo confirmado qué equipo se utiliza',
  substance:'No tengo confirmado qué producto se utiliza',parameter:'No tengo confirmado ese dato técnico',
};
function kind(text) {
  if (parameter.test(text)) return 'parameter';
  if (brand.test(text)) return 'brand';
  if (substance.test(text)) return 'substance';
  if (device.test(text)) return 'device';
  return null;
}

// The referenced part of a multi-treatment offer can change during a conversation.
function componentIn(text) {
  const matches=text.matchAll(/\b(?:para (?:aplicar |realizar |hacer )?|en |de |que (?:son|es) |sobre )(?:los |las |el |la )([a-z]{4,})\b/g);
  for (const [,name] of matches) {
    if (!/^(?:aparato|equipo|maquina|modelo|marca|promocion|promo|oferta|programa|sesion|tratamiento|tecnologia|tipo|producto|clinica|consulta|valoracion|zona|caso|datos|nombre)s?$/.test(name)) return name.replace(/s$/,'');
  }
  return null;
}

function factsFrom(offer, named) {
  const lines=[...(offer?.terms || (offer?.description || '').split('\n')),...(offer?.guide || '').split('\n'), named?.description];
  const facts=[];
  for (const raw of lines.filter(Boolean)) {
    let line=raw.replace(/\*\*/g,'').replace(/^[-*]\s+/,'').trim();
    if (/https?:|\||^!\[/.test(line) || line===offer?.title) continue;
    // The author's sample question can mention a method which the answer never confirms.
    if (/^[«“"¿]/u.test(line)) {
      const answer=line.match(/\?[»”"]\s*[«“"]([^»”"]+)[»”"]/u);
      if (!answer) continue;
      line=answer[1];
    }
    if (/^(?:pregunta que abre|cierre)\b/i.test(line)) continue;
    line=line.replace(/^qu[eé] se hace[^.:]{0,45}[.:]\s*/iu,'');
    for (const sentence of line.split(/(?<=[.!?])\s+/u)) {
      if (sentence.length<6 || sentence.length>450 || /[¿?€]|\b(?:explica(?:le)?|puedes decir|no prometas|si preguntan)\b/iu.test(sentence)) continue;
      // A list of bundle quantities cannot identify which machine or substance is used.
      if ((sentence.match(/\b\d+\s+[a-záéíóúñ]/giu)||[]).length>=2 && /,/.test(sentence)) continue;
      facts.push(sentence);
    }
  }
  return [...new Set(facts)].slice(0,50);
}

// Structured extraction uses the existing commercial inference call. Only a literal,
// specific detail from a scoped statement can become a patient-facing answer.
async function answerTechnicalDetail({fields,offer,userText,history,ask}) {
  const text=normalize(userText);
  const recent=history.filter(m=>m.role==='user').slice(-2).reverse();
  const previous=normalize(recent[0]?.text || '');
  const lastReply=history.filter(m=>m.role==='assistant').at(-1)?.text || '';
  if (/\b(?:garantiza\w*|promet\w*)\b/.test(text) && /\b(?:resultado|evolucion|medir|bajar)\b/.test(text)) return null;
  if (/\bequipo (?:de (?:la clinica|recepcion|personas|profesionales)|(?:me |nos )?(?:atiende|atendera|atenderia|atendeis|atenderan|llama|llamara|ver[aá]))\b/.test(text)) return null;
  const explicit=kind(text);
  const follows=!!kind(previous) || lastReply.includes(assessment) || /tecnología médica/i.test(lastReply);
  const proposed=follows && /^(?:(?:y|pero|entonces|o sea|no) )?(?:es |son |cual |cuales |como se llama|con cual|con que (?:lo |los )?(?:haceis|hacen)|me refiero|pero cual|eso ya me lo has dicho|no me has dicho cual)|\bo\b.*\b(?:aparato|presoterapia)\b/.test(text);
  const category=explicit || (proposed ? kind(previous) || 'device' : null);
  const definition=/\b(?:que son|que es|que significa|en que consisten|info(?:rmacion)? (?:sobre|de)) (?:el |los )?drenajes?\b/.test(text);
  if (!category && !definition) return null;
  if (/\b(?:recomiendas|me conviene|mejor para mi|mas adecuada para mi|menos invasiva|me hace falta|para que sirve)\b/.test(text)) return null;
  if (!explicit && /\b(?:precio|cuesta|coste|gratis|gratuit[ao]|valoracion|consulta|cita|horarios?|huecos?|hablar con|direccion|pago|descuento|recordatorio|personal sanitario)\b/.test(text)) return null;
  const title=offer?.title.split(' · ')[0];
  const named=offer ? namedClinicTreatment(fields,title) :
    [userText,...recent.map(m=>m.text)].map(q=>namedClinicTreatment(fields,q)).find(Boolean);
  const scoped=named && (!offer || normalize(named.name)===normalize(title)) ? named : null;
  if (!offer && !scoped) return category ? '¿Por qué tratamiento preguntas? Así puedo comprobar qué detalle ha indicado la clínica.' : null;
  const content=[...(offer?.terms || []),offer?.guide,scoped?.description].filter(Boolean).join('\n');
  const component=componentIn(text) || recent.map(m=>componentIn(normalize(m.text))).find(Boolean);
  const drainage=component==='drenaje' || (!component && /\bdrenajes?\b/.test(text+' '+previous));
  const machineDrainage=/\bdrenajes? linfáticos? con tecnología médica\b/iu.test(content);
  if (!category) {
    if (!machineDrainage) return null;
    const description = factsFrom(offer,scoped).find(line =>
      /^(?:los |el )?drenajes?(?: linfaticos?)? (?:consisten? en|se (?:realiza[n]?|hace[n]?) (?:mediante|aplicando|con)) /.test(normalize(line)));
    return description || 'El programa incluye drenajes linfáticos con tecnología médica. El personal sanitario puede explicarte en la valoración cómo se realizan.';
  }
  let unknown=fallback[category]+(drainage && ['brand','device'].includes(category) ? ' para los drenajes' : '')+'. '+assessment;
  if (machineDrainage && drainage && /\bmanual(?:es)?\b/.test(text))
    unknown='La clínica indica que los drenajes se hacen con tecnología médica. El personal sanitario puede explicarte en la valoración qué equipo se usa y si se combina con maniobras manuales.';
  else if (proposed && !explicit && /\bo\b/.test(text))
    unknown='No puedo confirmarte que se utilice una de esas dos opciones. '+assessment;
  let facts=factsFrom(offer,scoped);
  // Keep the source for the component in question. Equipment named for another
  // phase of a bundle is not evidence for its drainage treatment.
  const componentName=drainage ? 'drenaje' : component;
  if (componentName && !normalize(title || scoped?.name).includes(componentName))
    facts=facts.filter(line=>normalize(line).includes(componentName));
  if (drainage && machineDrainage) {
    facts=facts.filter(line=>/\b(?:con|mediante|manual(?:es)?|utiliz\w*|emple\w*|usa\w*|modelo|marca|tecnica|equipo|aparato)\b/.test(
      normalize(line).replace(/drenajes? linfaticos? con tecnologia medica/g,'')));
  }
  if (!facts.length) return unknown;
  const result=await ask({facts,title:title || scoped.name,category,previous:recent[0]?.text || '',question:userText});
  const index=result?.sentence;
  if (!Number.isInteger(index) || index<1 || index>facts.length || typeof result.detail!=='string') return unknown;
  const detail=result.detail.trim();
  const generic=normalize(detail).replace(/\b(?:con|de|del|la|el|los|las|una?|por|para|en|y|se|utiliza[n]?|usa[n]?|realiza[n]?|hace[n]?|son|es|drenajes?|linfatic[oa]s?|tecnologias?|equipos?|aparatologia|aparatos?|maquinas?|dispositivos?|medical?|medic[oa]s?|avanzad[oa]s?|especializad[oa]s?|profesional(?:es)?|estetic[oa]s?|producto[s]?|especific[oa]s?|corporal(?:es)?|facial(?:es)?|sesion(?:es)?)\b/g,' ').trim();
  const sentence=facts[index-1];
  const start=sentence.indexOf(detail);
  const words=generic.split(/\s+/).filter(Boolean);
  if (!words.some(w=>w!==componentName && w.replace(/s$/,'')!==componentName) ||
      detail.length>100 || /[.!?€<>\n]$|[!?<>\n]/.test(detail) ||
      /\b(?:se (?:hace|realiza|utiliza|incluye|usa)|se (?:hacen|realizan|utilizan|incluyen|usan)|no consta|sin especificar)\b/.test(normalize(detail)) ||
      start<0) return unknown;
  if (category==='substance' && !/\b(?:utiliz\w*|contiene[n]?|incluye[n]?|aplica\w*|emple\w*|inyec\w*|usa[n]?|con|ingredientes?|activos?|composicion|sustancias?|producto[s]?)\b/.test(normalize(sentence))) return unknown;
  if (/\b(?:no se (?:usa|utiliza|emplea)|no (?:usamos|utilizamos|empleamos)|podria|puede (?:usarse|variar|utilizarse)|segun|depende|por confirmar|pendiente de confirmar)\b/.test(normalize(sentence)) ||
      /\b(?:sin|excepto|distinto de|en lugar de|evita)\s*$/i.test(sentence.slice(0,start))) return unknown;
  if (category==='parameter') return 'El dato que indica la clínica es '+detail+'.';
  return (category==='brand' ? 'El equipo que indica la clínica es ' : 'Se utiliza ')+detail.replace(/[.]+$/,'')+'.';
}

module.exports={answerTechnicalDetail,assessment};

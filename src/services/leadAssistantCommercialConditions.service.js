'use strict';

const { normalize, defersBooking } = require('./leadAssistantCalendar.service');

// An unspecified contractual condition cannot be inferred from a package price,
// an ordinary booking rule, or a similar offer in another section of the catalogue.
const conditions = [
  {
    subject: /\b(?:devolu\w*|devolv\w*|devuelv\w*|reembols\w*|retorn\w* el dinero)\b/,
    heading: /^(?:politica de )?(?:devoluciones|reembolsos|garantia de devolucion)$/,
    statement: /^(?:se (?:admiten|aceptan)|no se (?:admiten|aceptan)|admitimos|no admitimos) (?:devoluciones|reembolsos)\b/,
    withExtraSession:true,
    unknown:'El equipo tendría que confirmarte las condiciones de devolución',
  },
  {
    subject: /\b(?:lleg\w*|present\w*)\b.{0,45}\b(?:tarde|retraso)\b|\bretraso\b.{0,40}\b(?:pierdo|precio|promocion|cita)\b/,
    heading: /^(?:politica de )?(?:retrasos|llegadas tarde|puntualidad)$/,
    aboutLateness:true,
    unknown:'El equipo tendría que confirmarte qué ocurre si llegas tarde',
  },
  {
    subject: /\b(?:dos|varias|ambas) personas\b.{0,80}\b(?:precio|igual|misma tarifa|zonas|descuento)\b|\b(?:precio|descuento|tarifa)\b.{0,40}\b(?:dos personas|parejas)\b/,
    heading: /^(?:precio|tarifa|descuento)s? (?:para|por) (?:parejas|dos personas|grupos)$/,
    unknown:'Una tarifa por zonas no indica el precio para dos personas. El equipo tendría que confirmarte si hay una tarifa conjunta',
  },
  {
    subject: /\b(?:repart\w*|compart\w*|transfer\w*|regalar|ceder|pasarle)\b.{0,60}\b(?:bono|citas?|sesiones?|hermana|hermano|amiga|amigo|pareja|otra persona)\b|\b(?:bono|citas?|sesiones?)\b.{0,60}\b(?:transferible|compartir|repartir|cederlas|regalarlas)\b/,
    heading: /^(?:titularidad|transferibilidad|cesion|uso compartido)(?: del bono| de la promocion)?$/,
    statement: /^(?:el|este|los|todos los) bonos? (?:es |son |no es |no son |se puede |se pueden |no se puede |no se pueden )(?:personal|transferible|intransferible|compartir)\w*\b/,
    unknown:'El equipo tendría que confirmarte si podéis repartir las sesiones entre dos personas',
  },
  {
    subject: /\b(?:pagar|comprar|contratar)\b.{0,45}\b(?:la mitad|solo (?:una|dos|tres))\b.{0,28}\b(?:sesiones?|citas?)\b|\b(?:comprar|contratar|pagar)\b.{0,24}\b(?:sesiones?|citas?) sueltas?\b/,
    heading: /^(?:precio de )?(?:sesiones sueltas|citas sueltas|compra parcial)(?: del bono)?$/,
    quoteCurrent:true,
    unknown:'El equipo tendría que confirmarte si puedes contratar sesiones sueltas y cuánto costarían',
  },
  {
    subject: /\b(?:captura|anuncio|folleto|publicacion) (?:antigu[oa]|anterior|viejo)\b.{0,95}\b(?:precio|respet\w*|manten\w*|igual\w*)\b/,
    heading: /^(?:precios anteriores|ofertas anteriores|igualacion de precios)$/,
    quoteCurrent:true,
    unknown:'El equipo tendría que confirmarte si puede respetar el precio anterior',
  },
];

function publishedCondition(sources, condition) {
  for (const [index,source] of sources.entries()) {
    const answers = new Set();
    for (const line of (source || '').split('\n')) {
      const plain = line.trim().replace(/\*\*/g,'').replace(/^[-*]\s+/, '');
      const pair = plain.match(/^([^:]{2,70}):\s*(.{2,320})$/u);
      if (pair && condition.heading.test(normalize(pair[1])) && !/https?:\/\/|\|/.test(pair[2])) answers.add(pair[2]);
      if (!pair && plain.length <= 320 && !/[?¿|]|https?:\/\//.test(plain) &&
          (index < 2 || /^todos los bonos /i.test(plain)) && condition.statement?.test(normalize(plain))) answers.add(plain);
    }
    if (answers.size) return answers.size === 1 ? [...answers][0] : null;
  }
  return null;
}

function commercialCondition(fields, offer, message) {
  const text = normalize(message);
  if (offer && /\b(?:semanas? alternas?|cada (?:dos|tres|2|3) semanas|cada (?:quince|15) dias|espaciar las (?:citas|sesiones))\b/.test(text) &&
      /\b(?:[2-9]|\d{2,}|dos|tres|cuatro|cinco|seis|ocho|diez) (?:citas|sesiones)\b/.test(normalize((offer.terms || []).join(' ')))) {
    const frequency = require('./leadAssistantTreatmentExplanation.service').guideSentences(offer,
      /^(?:frecuencia|periodicidad|intervalo|ritmo)(?: entre (?:las )?sesiones| de (?:las )?sesiones)?$/)[0];
    if (frequency) return frequency;
    return 'El equipo puede confirmar en la valoración cuánto tiempo conviene dejar entre las sesiones.'+
      (defersBooking(message) ? '' : ' ¿Quieres que mire horarios para esa primera visita?');
  }
  const condition = conditions.find(c=>c.subject.test(text));
  if (!condition) return null;
  const source = publishedCondition([(offer?.terms || []).join('\n'),offer?.guide,fields.booking,fields.context],condition);
  if (source) return source;
  if (condition.withExtraSession && /\b(?:regal\w*|otra sesion)\b/.test(text))
    return 'El equipo tendría que confirmarte si existe una devolución o una sesión adicional en ese caso.';
  if (condition.aboutLateness && /\b(?:precio|promo\w*|oferta)\b/.test(text))
    return 'El equipo tendría que confirmarte si llegar tarde afecta al precio de la promoción.';
  const current = condition.quoteCurrent && offer && require('./leadAssistantOfferDiscovery.service').currentPrice(offer.terms);
  const amount = current && current.match(/(?:desde\s+)?\d+(?:[.,]\d+)?\s*(?:€|euros?)/iu)?.[0];
  return (amount ? 'La oferta de «'+offer.title.split(' · ')[0]+'» tiene un precio publicado de '+amount+'. ' : '')+condition.unknown+'.';
}

module.exports = { commercialCondition };

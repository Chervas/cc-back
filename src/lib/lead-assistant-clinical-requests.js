'use strict';

const breathing = /\b(?:me cuesta respirar|no (?:puedo|consigo) respirar|me falta el aire|me (?:estoy ahogando|ahogo)|tengo dificultad(?:es)? para respirar)\b/;
const medication = /\b(?:anticoagulantes?|antiagregantes?|sintrom|warfarina|heparina|apixaban|rivaroxaban|mi medicacion)\b/;

function clinicalReply(text) {
  const current = text.replace(/\b(?:ya )?no me (?:cuesta respirar|falta el aire|estoy ahogando|ahogo)\b/g, '');
  if (breathing.test(current)) {
    const hypothetical = /\b(?:que (?:hago|pasaria) si|y si|en caso de que|si despues|si algun dia|ya no me cuesta|antes me costaba)\b/.test(text);
    return hypothetical
      ? 'Si tienes dificultad para respirar ahora, llama al 112 si estás en España o al número de emergencias del lugar en el que estés. Para una duda previa al tratamiento, el equipo sanitario puede orientarte.'
      : 'Si te cuesta respirar ahora, llama de inmediato al 112 si estás en España o al número local de emergencias. Pide a alguien que llame por ti si lo necesitas. Busca ayuda ahora, sin esperar a que la clínica conteste.';
  }
  if (medication.test(text) || /\b(?:dejo|suspendo|interrumpo|deberia dejar|puedo dejar) (?:de tomar |de tomarme )?(?:mi |el |la |los |las )?(?:medicacion|medicamento|pastillas|antibiotico|aspirina)\b/.test(text))
    return 'El profesional que te ha pautado la medicación debe indicarte si necesitas algún cambio. Continúa siguiendo su pauta y consulta con el equipo sanitario antes del tratamiento.';
  if (/\b(?:soy menor|tengo (?:[1-9]|1[0-7]|diez|once|doce|trece|catorce|quince|dieciseis|diecisiete) anos)\b/.test(text) &&
      /\b(?:tratarme|tratamiento|hacerme|relleno|padres|madre|padre|permiso|consentimiento|autoriza\w*)\b/.test(text))
    return 'El equipo de la clínica debe confirmar si puede atenderte para ese tratamiento y qué autorización o documentación necesitas.';
  return null;
}

module.exports = {clinicalReply};

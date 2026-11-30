'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const {
  bookingRequest,
  requestedCalendar,
  selection,
} = require('../../services/leadAssistantCalendar.service');
const { readContact } = require('../../services/leadAssistantBooking.service');
test('understands booking requests, a preferred local date and morning versus tomorrow', () => {
  for (const q of [
    '¿Me puedes dar una cita?',
    '¿Tenéis cita?',
    '¿Tienes otra hora? Preferiría por la tarde',
    'Me gustaría una primera visita',
    'Quiero reservar',
    '¿Hay sitio?',
  ])
    assert(bookingRequest(q), q);
  for (const q of ['Ya tengo una cita', 'No quiero reservar', 'No me agendes una cita'])
    assert(!bookingRequest(q), q);
  const date = (q) => requestedCalendar(q, 'Europe/Madrid', new Date('2030-01-06T10:00:00Z'));
  assert.equal(date('¿Mañana por la tarde?').date, '2030-01-07');
  assert.equal(date('Por la mañana').days, 7);
  assert.equal(date('Por la mañana').period, 'manana');
  assert.equal(date('Lunes 7 de enero a las 9:15').hourMinute.value, 555);
  assert.equal(date('Martes 7 de enero'), null);
  assert.equal(date('El 30/02/2030'), null);
});

test('earliest appointment preference applies when the lead leaves the date and time open', () => {
  const date = text => requestedCalendar(text, 'Europe/Madrid', new Date('2030-01-06T10:00:00Z'), true);
  assert.equal(date('Lo antes posible, por favor').earliestDay, true);
  for (const text of ['mañana', 'lunes', '7 de enero', 'la semana que viene', 'por la tarde', 'a las 16'])
    assert.equal(date(text).earliestDay, undefined, text);
});
test('needs unambiguous consent to one offered option', () => {
  const slots = ['09:00', '09:15', '09:30'].map((t) => ({ local: '2030-01-07T' + t }));
  for (const q of ['La segunda', 'Sí, la segunda me viene bien', 'No, espera, mejor la segunda', 'A las 9:15'])
    assert.deepEqual(selection(q, slots), { index: 1, confirmed: false });
  assert.deepEqual(selection('Sí, confirmo la segunda', slots), { index: 1, confirmed: true });
  assert.deepEqual(selection('Sí', slots, 1), { index: 1, confirmed: true });
  for (const q of ['Sí', 'No confirmo la segunda', 'La primera si hay', 'La primera o la tercera'])
    assert.equal(selection(q, slots), null);
  assert.equal(readContact('no me contactes'), null);
  assert.equal(readContact('qué tecnología'),null);
  assert.equal(readContact('de qué marca'),null);
});

test('only explicit booking instructions allow two first visits for leads', () => {
  const { allowsLeadPair } = require('../../services/leadAssistantOverlap.service');
  for (const text of [
    'Se pueden citar dos leads a la misma hora',
    'Se permite montar dos leads si no hay cita de paciente',
    'Si ambos son leads, se puede montar. No montar nunca sobre pacientes.',
    'Se permite doblar leads. Nunca doblar a pacientes.',
    'Pueden montar dos leads. Si ya hay una cita agendada que no es lead, no montar.',
    'Se permite doblar leads, pero no montar si hay una cita de paciente.',
  ]) assert.equal(allowsLeadPair(text), true, text);
  for (const text of [
    'Solo si hay permiso se pueden doblar los leads',
    'Se permite montar dos leads los viernes',
    'Se pueden montar dos leads. Doblar leads está prohibido.',
    '¿Se pueden montar dos leads a la vez?',
    'No está permitido citar dos leads a la misma hora',
  ]) assert.equal(allowsLeadPair(text), false, text);
  assert.equal(allowsLeadPair('Se pueden citar dos leads a la misma hora', false), false);
  assert.equal(allowsLeadPair('', true), true);
});

test('offers agenda times in spoken order and collects email and phone together', () => {
  const { displayOptions } = require('../../services/leadAssistantCalendar.service');
  const slots = ['2030-01-07T09:00', '2030-01-07T09:15', '2030-01-08T10:00'].map(local => ({ local, start: local + ':00+01:00' }));
  assert.equal(displayOptions(slots.slice(0, 2), 'Europe/Madrid'), 'el lunes 7 de enero a las 09:00 o a las 09:15');
  assert.equal(displayOptions([slots[0], slots[2]], 'Europe/Madrid'), 'el lunes 7 de enero a las 09:00 o el martes 8 de enero a las 10:00');
  assert.deepEqual(readContact('Mi móvil es 600123453 y mi correo es prueba@example.org'),
    { name: null, phone: '+34600123453', email: 'prueba@example.org' });
});

test('appointment requests in ordinary Spanish, scoped status and informational questions stay distinct',()=>{
 const {bookingRequest,asksSessionAppointment}=require('../../services/leadAssistantCalendar.service');
 for(const text of ['jo qué pesada, sí dame cita','me ibas a dar cita','hola quería cita para algo para el cuello',
   '¿Podéis darme hora para una primera valoración?']) assert(bookingRequest(text),text);
 for(const text of ['¿Qué tal es la valoración?','No quiero reservar','¿Qué hace la radiofrecuencia?'])
   assert(!bookingRequest(text),text);
 assert(asksSessionAppointment('cuando has idcho que era mi cita?'));
 assert(!asksSessionAppointment('Quiero cancelar mi cita'));
});

test('a short booking typo or correction needs the context of a request', () => {
  for (const message of ['Quería vita', 'Quisiera una citra', 'No, cita', 'No, quería una cita', 'Digo cita'])
    assert(bookingRequest(message), message);
  for (const message of ['Vita', 'Quería vitaminas', 'No quiero cita', 'No, cita, no quiero', 'No quiero una citta'])
    assert(!bookingRequest(message), message);
});

test('commercial results, ambiguous acceptances and opening hours are distinct from appointment consent',()=>{
  const calendar=require('../../services/leadAssistantCalendar.service');
  assert(!calendar.bookingRequest('Tengo un hueco oscuro. ¿Me garantizas que desaparecerá en una sesión si pago hoy?'));
  assert(calendar.bookingRequest('Quiero ver qué huecos quedan para una valoración de ojeras.'));
  assert(calendar.bookingRequest('¿Y si mejor me dices las primeras horas de verdad?'));
  for(const q of ['No quiero cita hasta saberlo','No confirmo. Me lo pienso.','La segunda, no, espera: mejor no reserves todavía']) assert(calendar.defersBooking(q));
  for(const q of ['Si abrís a las nueve, ¿ya tengo cita a las nueve?','¿Entonces ya tengo una cita confirmada?','¿Llegaste a reservarla?']) assert(calendar.asksSessionAppointment(q));
});

test('a hypothetical visit is separate from an independent request for actual availability', () => {
  for (const message of ['Antes de pedir cita, ¿cuánto cuesta tratar dos zonas?', 'Si no voy a reservar hoy, ¿cuánto cuesta la sesión?', 'Quiero ver el precio para decidir si pido una cita'])
    assert.equal(bookingRequest(message),false,message);
  assert(bookingRequest('Antes de pedir cita, ¿qué huecos hay el viernes?'));
});

test('an explicit acceptance of an offered time books only an unambiguous matching option', () => {
  const slots = [{local:'2030-01-11T16:45'},{local:'2030-01-11T17:00'}];
  assert.deepEqual(selection('A las 17 sería perfecto',slots,null,true),{index:1,confirmed:true});
  assert.deepEqual(selection('a las 16:45 me viene bien',slots,null,true),{index:0,confirmed:true});
  assert.deepEqual(selection('Me quedo con la de las 17, gracias',slots,null,true),{index:1,confirmed:true});
  assert.deepEqual(selection('A las 17',slots,null,true),{index:1,confirmed:false});
  for (const text of ['¿A las 17 sería perfecto?','A las 17 sería perfecto pero el lunes','No a las 17','A las 19 sería perfecto'])
    assert.equal(selection(text,slots,null,true),null);
  assert.equal(selection('A las 17 sería perfecto',slots,null,false),null);
  assert.equal(selection('A las 17 sería perfecto',[...slots,{local:'2030-01-18T17:00'}],null,true),null);
});

test('midday follows the local start time and the sample and clinic calendars share its bounds',()=>{
  const cal=require('../../services/leadAssistantCalendar.service'), sample=require('../../services/leadAssistantSampleCalendar.service');
  const now=new Date('2030-01-06T12:00:00Z'), timezone='Europe/Madrid';
  for (const wording of ['mañana al mediodía','mañana a medio día','mañana a la hora de comer']){
    const range=cal.requestedCalendar(wording,timezone,now,true);
    assert.equal(range.date,'2030-01-07');assert.equal(range.period,'mediodia');assert.equal(range.days,1);
    const options=sample.sampleSlots({clinic:{configuracion:{timezone}},treatment:{id:4},calendar:range,now});
    assert.equal(options.length,2);assert(options.every(s=>s.local.slice(11,16)>='12:00' && s.local.slice(11,16)<'15:00'));
  }
  for (const [minute,eligible] of [[719,false],[720,true],[899,true],[900,false]]) assert.equal(cal.inDayPeriod('mediodia',minute),eligible);
  assert.equal(cal.requestedCalendar('por la mañana',timezone,now).period,'manana');
  assert.equal(cal.requestedCalendar('mañana por la tarde',timezone,now).period,'tarde');
});

test('a shared brand is resolved by its active advert or an explicit choice, and a named facial service uses its own assessment',()=>{
  const changes=require('../../services/leadAssistantBookingChoice.service');
  const options=require('../../services/leadAssistantTreatmentOptions.service');
  const policy=require('../../services/leadAssistantConversationPolicy.service');
  const fields={promotions:'## Higiene de marca Ámbar facial\n45 €.\n## Bono de marca Ámbar corporal\n90 €.',booking:'',
    context:'## Medicina estética facial\n| Tratamiento | Descripción |\n|---|---|\n| Luz suave facial | Una explicación del centro. |\n'+
      '## Medicina estética corporal\n| Tratamiento | Descripción |\n|---|---|\n| Luz suave corporal | Otra explicación. |\n'+
      '| Tratamiento | Casos | Servicio de primera cita | Profesional |\n|---|---|---|---|\n| Ejemplo documentado | Valoración facial | Consulta de valoración médica | Irene |'};
  const date='Europe/Madrid';
  const opts=changes.changedBookingOffer(fields,'no mejor dame para una de Ámbar',null,null,date);
  assert.equal(opts.keys.length,2);
  const facial=changes.changedBookingOffer(fields,'la facial',null,opts.keys,date);
  const origin=changes.changedBookingOffer(fields,'no mejor dame para una de Ámbar',facial.key,null,date);
  assert.deepEqual(origin,facial);
  const body=changes.changedBookingOffer(fields,'dame cita para Ámbar corporal',facial.key,null,date);
  assert.notEqual(body.key,facial.key);
  assert.deepEqual(changes.changedBookingOffer(fields,'resérvame Ámbar para el cuerpo',facial.key,null,date),body);
  assert.equal(changes.schedulePrompt('Perfecto, te busco una valoración. ¿Te va bien por la mañana o por la tarde?','mediodía'),'mediodia');
  assert.equal(changes.schedulePrompt('Perfecto, te busco una valoración. ¿Te va bien por la mañana o por la tarde?','mañana'),'por la mañana');
  assert.equal(changes.schedulePrompt('Te busco un hueco al mediodía. Dime qué día te viene bien y lo miro.','mañana'),'manana al mediodía');
  assert.equal(changes.schedulePrompt('Mañana al mediodía. Ahora mismo no tengo huecos cargados. ¿Te sirve que lo mire para mañana y te proponga dos opciones?','sí'),'mañana al mediodía');
  assert.equal(changes.schedulePrompt('¿Quieres que te explique la valoración?','mañana'),null);
  assert.equal(changes.changedBookingOffer(fields,'solo quiero información sobre Ámbar',facial.key,null,date),null);
  const selected=changes.listedTreatment(fields,'luz suave','Hay tratamientos para el rostro.',policy.areaByName('rostro'));
  assert.equal(selected.name,'Luz suave facial');
  assert.equal(options.listedAssessment(fields,selected).person,'Irene');
  const ambiguous={...fields,context:fields.context+'\n| Segundo ejemplo | También para el rostro | Valoración médica de otra agenda | Ana |'};
  assert.equal(options.listedAssessment(ambiguous,selected),null);
});

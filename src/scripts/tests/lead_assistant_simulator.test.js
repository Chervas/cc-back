'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {create} = require('../../services/leadAssistantSimulator.service');
function fixture() {
  const fields = {tone:'Identifícate como «Cleo».',context:'Primera visita.',guardrails:'Usa solo las tarifas aprobadas.',
    booking:'Consulta de prueba.',promotions:'C01-01 – Programa de ejemplo\nDos sesiones por 35 €.'};
  const draft = {fields,version:4};
  const db = {LeadAssistantDraft:{findByPk:async()=>draft},LeadAssistantPublication:{findOne:async()=>({version:3})},
    Clinica:{findByPk:async()=>({nombre_clinica:'Clínica ficticia',grupoClinicaId:5})}};
  const calls = [];
  const simulator=create({db,booking:async()=>null,recipients:async()=>({destination:'reception'}),analyze:async args=>{
    calls.push(args);return {reply:'Dos sesiones por 35 €.'};
  }});
  return {simulator,draft,calls};
}
test('saved unapproved version, real commercial request contract, retained context, retry and actor scope',async()=>{
  const {simulator,draft,calls}=fixture();
  const s=await simulator.start(41,3);
  assert(!s.approved);assert.equal(s.version,4);assert.equal(s.promotions[0].key,'C01-01');
  const command={id:randomUUID(),message:'INFO',promotion:s.promotions[0].key};
  await assert.rejects(simulator.turn(42,3,s.id,command),{code:'assistant_simulator_expired'});
  await assert.rejects(simulator.turn(41,4,s.id,command),{code:'assistant_simulator_expired'});
  const answer=await simulator.turn(41,3,s.id,command);
  assert.match(answer.reply,/asistente de IA/);assert.match(answer.reply,/35 €/);assert.equal(answer.event,'reply');
  assert.deepEqual(await simulator.turn(41,3,s.id,command),answer);assert.equal(calls.length,0);
  const next=await simulator.turn(41,3,s.id,{...command,id:randomUUID(),message:'¿Y cuántas sesiones son?'});
  assert(!next.reply.includes('asistente de IA'));assert.equal(calls.length,1);
  const body=JSON.parse(calls[0].inputText);
  assert.equal(calls[0].useCase,'lead_assistant_reply');assert(calls[0].requireBroker);assert.equal(calls[0].clinicId,41);
  assert.match(body.promotion.description,/35 €/);assert.equal(body.commercialHistory.length,2);
  draft.version++;await assert.rejects(simulator.turn(41,3,s.id,{...command,id:randomUUID()}),{code:'assistant_simulator_changed'});
});
test('handoff, clinical follow-up and opt-out finish the test locally',async()=>{
  const {simulator,calls}=fixture();
  for (const [message,event] of [['Quiero hablar con una persona','handoff'],['No he notado ningún cambio después de mi sesión','handoff'],['BAJA','opt_out']]) {
    const {id}=await simulator.start(41,3);
    const result=await simulator.turn(41,3,id,{id:randomUUID(),message,promotion:''});
    assert.equal(result.event,event);
    if (event === 'opt_out') assert.equal(result.reply,'');
    await assert.rejects(simulator.turn(41,3,id,{id:randomUUID(),message:'INFO',promotion:''}),{code:'assistant_simulator_limit'});
  }
  assert.equal(calls.length,0);
});

function bookingSimulator({services = [{id_tratamiento:1,nombre:'Valoración',codigo:'VAL'}],professionals = [],allowed = true, options = {}, now}={}) {
  const fields = {tone:'Breve',context:'Valoraciones',guardrails:'Solo información comercial',
    booking:'Servicio de agenda: VAL\nPide el correo electrónico para el recordatorio.',promotions:'',...options};
  const db = {
    Sequelize:require('sequelize').Sequelize, Tratamiento:{findAll:async()=>services},
    DoctorClinica:{findAll:async()=>professionals},
    LeadAssistantDraft:{findByPk:async()=>({version:1,fields})}, LeadAssistantPublication:{findOne:async()=>null},
    Clinica:{findByPk:async()=>({id_clinica:1,nombre_clinica:'Prueba'})},
  };
  return create({db,analyze:()=>assert.fail('booking is local'),recipients:async()=>({destination:'unassigned'}),
    booking:args=>require('../../services/leadAssistantBooking.service').processTurn({...args,now,mayBook:async()=>allowed})});
}

test('asking how confirmation works can defer an offered time without booking or handing off', async () => {
  const sim = bookingSimulator();
  const {id} = await sim.start(1,42);
  const ask = message => sim.turn(1,42,id,{id:randomUUID(),message,promotion:'',calendar:'demo'});
  assert((await ask('Quiero reservar el 2030-01-07')).slots.length);
  const reply = await ask('No quiero que me reservéis nada todavía. ¿Qué diferencia hay entre pedir información y dejar una cita confirmada?');
  assert.equal(reply.event,'reply');assert.equal(reply.slots,undefined);
  assert.match(reply.reply,/sin compromiso.*eliges una hora.*confirmes/iu);
  const pause = await ask('Les vuelvo a escribir cuando tenga un día libre. Saludos');
  assert.equal(pause.event,'reply');assert.equal(pause.reply,'');assert.equal(pause.reminderDelayMs,undefined);
});

test('earliest booking suggests one remaining slot first and can offer another day without a date', async () => {
  for (const prioritizeEarliestBooking of [false, true]) {
    const sim = bookingSimulator({options: {prioritizeEarliestBooking}, now: new Date('2030-01-07T15:30:00Z')});
    const {id} = await sim.start(1,42);
    const ask = message => sim.turn(1,42,id,{id:randomUUID(),message,promotion:'',calendar:'demo'});
    const offered = await ask('Quiero reservar');
    assert.match(offered.slots[0].label,/lunes 7 de enero.*17:30/);
    assert.equal(offered.slots.length, prioritizeEarliestBooking ? 1 : 2);
    if (prioritizeEarliestBooking) {
      const alternative = await ask('¿Y otro día?');
      assert.equal(alternative.slots.length,2);
      assert(alternative.slots.every(slot=>/martes 8 de enero/.test(slot.label)));
    }
    const specific = await ask('jueves por la tarde');
    assert(specific.slots.every(slot=>/jueves 10 de enero/.test(slot.label)));
  }
});

test('the sample calendar completes a booking with the authorised catalogue and no patient, appointment or transport models', async()=>{
  const sim = bookingSimulator();
  const s=await sim.start(1,42);
  const ask=message=>sim.turn(1,42,s.id,{id:randomUUID(),message,promotion:'',calendar:'demo'});
  const offered=await ask('¿Qué horarios hay para una valoración el 2030-01-07 por la tarde?');
  assert.deepEqual(offered.slots.map(slot=>slot.message),['La primera','La segunda']);
  assert.match(offered.slots[0].label,/16:00/);assert.match(offered.slots[1].label,/17:30/);
  await assert.rejects(sim.turn(1,42,s.id,{id:randomUUID(),message:'La primera',promotion:'',calendar:'clinic'}),{code:'assistant_simulator_invalid'});
  assert.match((await ask('La primera')).reply,/recordatorio/);
  const correction = await ask('No, espera, mejor la segunda');
  assert.match(correction.reply,/nueva hora/);
  assert.match(correction.reply,/recordatorio/);
  assert.equal(correction.event,'reply');
  assert.match((await ask('Ana Prueba, +34600000001, ana@example.invalid')).reply,/17:30/);
  assert.equal((await ask('Confirmo')).event,'booked');
});

test('asking the promotion price does not interrupt contact collection for the selected time', async () => {
  const sim = bookingSimulator({options:{
    booking:'Servicio de agenda: VAL\nPide nombre y un apellido.',
    promotions:'# Limpieza facial\nPrecio: 35 € por sesión.',
  }});
  const session = await sim.start(1,42);
  const ask = message => sim.turn(1,42,session.id,{id:randomUUID(),message,
    promotion:session.promotions[0].key,channel:'whatsapp',calendar:'demo'});
  assert.match((await ask('Quiero reservar el 2030-01-07 por la tarde')).slots[1].label,/17:30/);
  assert.match((await ask('La segunda')).reply,/nombre y un apellido/);
  assert.match((await ask('¿Y el tratamiento cuánto cuesta?')).reply,/35 €/);
  assert.match((await ask('Ana Prueba')).reply,/confirmas.*17:30.*Ana Prueba/iu);
  assert.equal((await ask('Sí confirmo la cita')).event,'booked');
});

test('a configured weekday and time band restrict the appointment, with an earlier visit only by explicit choice', async () => {
  const sim = bookingSimulator({
    now:new Date('2030-01-02T09:00:00Z'),
    professionals:[{doctor_id:9,doctor:{nombre:'Irene'}}],
    options:{
      promotions:'# Primera valoración de ejemplo\n35 € por la consulta.',
      booking:[
        '| Promoción | Servicio | Profesional |',
        '| --- | --- | --- |',
        '| Primera valoración de ejemplo | VAL | Irene |',
        '',
        '| Servicio de agenda | Día de la semana | Franja |',
        '| --- | --- | --- |',
        '| VAL | Lunes | Tarde |',
        '',
        '| Servicio de agenda | Fecha de visita previa | Aviso de la visita previa |',
        '| --- | --- | --- |',
        '| VAL | 2030-01-07 | El lunes 7 el doctor no estará. Puedes pedir una visita previa con Irene. |',
        '',
        'Pide nombre y un apellido.',
      ].join('\n'),
    },
  });
  async function start() {
    const session = await sim.start(1,42);
    return message => sim.turn(1,42,session.id,{id:randomUUID(),message,
      promotion:session.promotions[0].key,channel:'whatsapp',calendar:'demo'});
  }
  const ask = await start();
  const standard = await ask('Quiero cita para la primera valoración de ejemplo.');
  assert(standard.slots.every(slot=>/lunes 14 de enero.*(?:16:00|17:30)/.test(slot.label)));
  assert.match(standard.reply, /con Irene.*lunes 14.*lunes 7 el doctor no estará/);
  const earlier = await ask('Puedo el día 7 aunque no esté el doctor.');
  assert(earlier.slots.every(slot=>/lunes 7 de enero.*(?:16:00|17:30)/.test(slot.label)));
  assert.match(earlier.reply,/visita previa con Irene/);
  assert.match((await ask('La primera')).reply,/nombre y un apellido/);
  assert.match((await ask('Ana Prueba')).reply,/lunes 7 de enero/);
  assert.equal((await ask('Sí confirmo la cita')).event,'booked');

  const other = await start();
  const preferred = await other('Quiero cita para la primera valoración de ejemplo el martes 8 de enero por la mañana.');
  assert(preferred.slots.every(slot=>/lunes 14 de enero.*(?:16:00|17:30)/.test(slot.label)));
  const before = await other('Prefiero el lunes 14 de enero a las 10:00');
  assert(before.slots.every(slot=>/lunes 14 de enero.*(?:16:00|17:30)/.test(slot.label)));
});

test('a contact can resume a chosen hour after a silent acknowledgement and complete the booking',async()=>{
  const sim=bookingSimulator();
  const {id}=await sim.start(1,42);
  const ask=message=>sim.turn(1,42,id,{id:randomUUID(),message,promotion:'',calendar:'demo'});
  await ask('¿Qué horarios hay para una valoración el 2030-01-07 por la tarde?');
  await ask('La primera');
  await ask('sí');
  assert.match((await ask('la que hemos dicho')).reply,/sin confirmar/);
  assert.equal((await ask('ok')).reply,'');
  const resumed=await ask('que sí coñe');
  assert.equal(resumed.event,'reply');
  assert.match(resumed.reply,/16:00.*nombre/);
  assert.doesNotMatch(resumed.reply,/correo|móvil/);
  const asksMobile=await ask('Ana Prueba');
  assert.match(asksMobile.reply,/número de móvil.*recordatorio/);
  assert.doesNotMatch(asksMobile.reply,/correo/);
  assert.match((await ask('+34600000001')).reply,/Confirmas.*16:00.*Ana Prueba/);
  const confirmation=await ask('Confirmo');
  assert.equal(confirmation.event,'booked');
  assert.equal(confirmation.canContinue,true);
  assert.match(confirmation.reply,/queda confirmada.*Si quieres.*correo/);
  for (const incomplete of ['respaldo@.example','Mi correo es ojos@example..invalid']) {
    const retry=await ask(incomplete);
    assert.equal(retry.event,'reply');assert.equal(retry.canContinue,true);
    assert.match(retry.reply,/correo parece estar mal escrito.*de nuevo/);
  }
  const email=await ask('Mi correo es ojos@example.invalid');
  assert.equal(email.canContinue,false);
  assert.match(email.reply,/correo como contacto de respaldo/);
  assert.match(email.reply,/¡Nos vemos el lunes 7 de enero a las 16:00!/);
});

test('declining the proposed day for work offers another date and honours an explicit alternative',async()=>{
  for (const prioritizeEarliestBooking of [true,false]) {
    const sim = bookingSimulator({options:{prioritizeEarliestBooking},now:new Date('2030-01-07T07:00:00Z')});
    const {id}=await sim.start(1,42);
    const ask=message=>sim.turn(1,42,id,{id:randomUUID(),message,promotion:'',calendar:'demo'});
    const first=await ask('¿Hay horarios para una valoración el 2030-01-07?');
    assert(first.slots.every(s=>/lunes 7/.test(s.label)));
    const later=await ask('No puedo ir ese día porque tengo que trabajar');
    assert(later.slots?.length);assert(later.slots.every(s=>/martes 8/.test(s.label)));
    const specified=await ask('Ese día no puedo, ¿el jueves por la tarde?');
    assert(specified.slots?.length);assert(specified.slots.every(s=>/jueves 10/.test(s.label)));
  }
});

test('the simulated WhatsApp sender already supplies the phone number and cannot change channel mid-thread', async () => {
  const sim = bookingSimulator();
  for (const channel of ['whatsapp','instagram','messenger']) {
    const {id}=await sim.start(1,42);
    const ask=(text,via=channel)=>sim.turn(1,42,id,{id:randomUUID(),message:text,promotion:'',calendar:'demo',channel:via});
    await ask('¿Qué horarios hay para el 2030-01-07?');
    await assert.rejects(ask('La primera',channel==='whatsapp'?'instagram':'whatsapp'),{code:'assistant_simulator_invalid'});
    const prompt=(await ask('La primera')).reply;
    assert.match(prompt,/tu nombre/);
    assert.doesNotMatch(prompt,/móvil|correo/);
    const next = await ask('Ana Prueba');
    if (channel==='whatsapp') {
      assert.match(next.reply,/Confirmas/);
      assert.doesNotMatch(next.reply,/móvil|correo/);
      assert.equal((await ask('Confirmo')).canContinue,true);
      const declined=await ask('No, gracias');
      assert.equal(declined.canContinue,false);
      assert.match(declined.reply,/¡Nos vemos el lunes 7 de enero/);
    } else {
      assert.match(next.reply,/tu número de móvil/);
      assert.doesNotMatch(next.reply,/correo/);
    }
  }
});

test('fictitious slots still require a configured service and the same scheduling permission as live slots',async()=>{
  for (const config of [{services:[]},{allowed:false}]) {
    const sim=bookingSimulator(config);
    for (const calendar of ['demo','clinic']) {
      const {id}=await sim.start(1,42);
      const result=await sim.turn(1,42,id,{id:randomUUID(),message:'Quiero una cita',calendar,promotion:''});
      assert.equal(result.event,'handoff');assert.equal(result.slots,undefined);
    }
  }
});

test('a requested assessment follows the clinic’s unique area mapping and never books on a farewell', async () => {
  const fields={tone:'Breve',context:'Información comercial.',guardrails:'No dar consejo individual.',
    booking:['| Promoción | Servicio | Profesional |','|---|---|---|',
      '| Cuidado de cuello | Valoración médica | Alicia |','| Cuidado de abdomen | Valoración corporal | Berta |',
      'Pide el correo electrónico para el recordatorio.'].join('\n'),promotions:''};
  const db={Sequelize:require('sequelize').Sequelize,LeadAssistantDraft:{findByPk:async()=>({version:1,fields})},
    LeadAssistantPublication:{findOne:async()=>null},Clinica:{findByPk:async()=>({id_clinica:1,nombre_clinica:'Ejemplo'})},
    Tratamiento:{findAll:async()=>[{id_tratamiento:1,nombre:'Valoración médica'},{id_tratamiento:2,nombre:'Valoración corporal'}]},
    DoctorClinica:{findAll:async()=>[{doctor_id:4,doctor:{nombre:'Alicia'}},{doctor_id:5,doctor:{nombre:'Berta'}}]}};
  const sim=create({db,recipients:()=>assert.fail('unnecessary handoff'),analyze:()=>assert.fail('no grounded treatment or booking status for the model to invent'),
    booking:args=>require('../../services/leadAssistantBooking.service').processTurn({...args,mayBook:async()=>true})});
  const {id}=await sim.start(1,42);
  const ask=message=>sim.turn(1,42,id,{id:randomUUID(),calendar:'demo',promotion:'',message});
  assert.match((await ask('Algo para reducir la papada')).reply,/papada/);
  assert.doesNotMatch((await ask('Vale, nos vemos!')).reply,/reserv|te esperamos/);
  assert.match((await ask('cuándo era mi cita?')).reply,/todavía no hemos confirmado/);
  const times=await ask('Sí, por favor');assert.equal(times.slots.length,2);
  assert.deepEqual((await ask('vale, dímelos')).slots,times.slots);
  assert(!/¿Para qué tratamiento/.test((await ask('jo qué pesada, sí dame cita')).reply));
  assert.match((await ask('La segunda')).reply,/recordatorio/);
  assert.match((await ask('Ana Prueba, +34600000001, ana@example.invalid')).reply,/Confirmas/);
  assert.equal((await ask('Confirmo')).event,'booked');
});

test('the same simulator carries an ad into browsing, a new concern and an actual calendar request', async () => {
  const fields={
    tone:'Identifícate como «Cleo».', guardrails:'Información comercial.',
    promotions:'# Bono corporal\n35 € por sesión.\n\n# Higiene facial de ejemplo\n40 € por sesión.',
    booking:'Servicio de agenda: Valoración corporal\nServicio de agenda: Valoración facial\nPide el correo electrónico para el recordatorio.',
    context:[
      '| Tratamiento | Casos | Servicio de primera cita | Profesional |',
      '|---|---|---|---|',
      '| Radiofrecuencia sin agujas | Firmeza de la piel de los brazos. | Valoración corporal | Marta |',
      '| Consulta de líneas de expresión | Valoración facial. | Valoración facial | Irene |',
    ].join('\n'),
  };
  const db={Sequelize:require('sequelize').Sequelize,LeadAssistantDraft:{findByPk:async()=>({version:1,fields})},
    LeadAssistantPublication:{findOne:async()=>null},Clinica:{findByPk:async()=>({id_clinica:1,nombre_clinica:'Ejemplo'})},
    Tratamiento:{findAll:async()=>[{id_tratamiento:1,nombre:'Valoración corporal'},{id_tratamiento:2,nombre:'Valoración facial'}]},
    DoctorClinica:{findAll:async()=>[{doctor_id:1,doctor:{nombre:'Marta'}},{doctor_id:2,doctor:{nombre:'Irene'}}]},
  };
  const routes=[];
  const sim=create({db,recipients:()=>assert.fail('These enquiries can be resolved in the conversation'),
    analyze:()=>assert.fail('The clinic provides these explanations and routes'),
    booking:args=>{
      if(args.entry.suggestedRoute)routes.push(args.entry.suggestedRoute.name);
      return require('../../services/leadAssistantBooking.service').processTurn({...args,mayBook:async()=>true});
    }});
  const session=await sim.start(1,42);
  const askAd=message=>sim.turn(1,42,session.id,{id:randomUUID(),calendar:'demo',promotion:session.promotions[0].key,message});
  assert.equal(((await askAd('Hola, qué tal')).reply.match(/Hola/gu)||[]).length,1);
  assert.match((await askAd('quiero promos')).reply,/Bono corporal.*Higiene facial/);
  assert.match((await askAd('¿Qué más tenéis para brazos caídos?')).reply,/Radiofrecuencia sin agujas.*firmeza/);
  assert.equal((await askAd('vale')).slots.length,2);
  const {id}=await sim.start(1,42);
  const ask=message=>sim.turn(1,42,id,{id:randomUUID(),calendar:'demo',promotion:'',message});
  assert.match((await ask('quería vita')).reply,/qué zona/i);
  assert.match((await ask('no, cita')).reply,/Claro, una cita/);
  assert.match((await ask('algo para mejorar el cutis')).reply,/Higiene facial/);
  assert.match((await ask('las patas de gayo')).reply,/patas de gallo.*ojos.*horarios/);
  assert.equal((await ask('vale')).slots.length,2);
  const fromBody = await sim.start(1,42);
  const askFromBody=message=>sim.turn(1,42,fromBody.id,{id:randomUUID(),calendar:'demo',promotion:fromBody.promotions[0].key,message});
  await askFromBody('hola');
  const expressionHours=await askFromBody('quiero cita para botox');
  assert.match(expressionHours.reply,/valorar las líneas de expresión con Irene/);
  assert.equal(expressionHours.trace.promotion,null);
  const company=await askFromBody('podemos ir mi prima y yo');
  assert.match(company.reply,/cada persona necesita su cita.*líneas de expresión/);
  assert.equal(company.slots,undefined);
  const same=await askFromBody('la misma');
  assert.match(same.reply,/líneas de expresión/);
  assert.doesNotMatch(same.reply,/qué zona|Bono corporal/);
  assert.deepEqual(same.slots,expressionHours.slots);
  assert.deepEqual(routes,['Radiofrecuencia sin agujas','Consulta de líneas de expresión','Consulta de líneas de expresión']);
});

test('a change of subject takes precedence over referral prices and a person can return to the original offer', async () => {
  const fields = {
    tone:'Breve', booking:'La valoración es gratuita.', guardrails:'Solo información aprobada.',
    context:[
      '| Tratamiento | Casos | Precio | Servicio de primera cita | Profesional |',
      '| --- | --- | --- | --- | --- |',
      '| Neuromoduladores · Líneas de expresión | Valoración de líneas de expresión | 60–70 € para 1 zona | Valoración facial | Irene |',
    ].join('\n'),
    promotions:'# Perfilado de labios\n200 €\n\n# Cuidado para ojeras\n90 €',
  };
  const db = {LeadAssistantDraft:{findByPk:async()=>({version:1,fields})},
    LeadAssistantPublication:{findOne:async()=>null}, Clinica:{findByPk:async()=>({nombre_clinica:'Centro de prueba'})}};
  const simulator = create({db,booking:async()=>null,recipients:()=>assert.fail('unexpected handoff'),
    analyze:()=>assert.fail('the approved facts suffice')});
  const session = await simulator.start(1,42);
  const ask = message => simulator.turn(1,42,session.id,{id:randomUUID(),calendar:'demo',promotion:session.promotions[0].key,message});

  assert.equal((await ask('hola!')).trace.promotion,'Perfilado de labios');
  const promo = await ask('teneis alguna promo apr apatas de gallo?');
  assert.equal(promo.trace.promotion,null);
  assert.match(promo.reply,/promoción confirmada.*patas de gallo/);
  assert.doesNotMatch(promo.reply,/labios|ojeras|€/);
  assert.match((await ask('para patas de gallo es esto?')).reply,/valoración.*líneas de expresión/);
  const price = await ask('qué tratamiento usais y que precio tienen?');
  assert.equal(price.trace.promotion,null);
  assert.match(price.reply,/neuromoduladores.*60–70 € para una zona.*presupuesto.*valoración/);
  assert.doesNotMatch(price.reply,/labios|ojeras|200 €|90 €/);
  const priceOnly = await ask('Dime el precio pero no quiero cita');
  assert.match(priceOnly.reply,/60–70 €/);
  assert.doesNotMatch(priceOnly.reply,/horarios|gratuita/);
  assert.match((await ask('¿Y cuánto cuesta la consulta?')).reply,/valoración es gratuita/);
  const returnToAd = await ask('¿Y cuánto cuesta la del anuncio?');
  assert.equal(returnToAd.trace.promotion,'Perfilado de labios');
  assert.match(returnToAd.reply,/200 €/);
  const eyeArea = await ask('¿Y tenéis promo para las ojeras?');
  assert.equal(eyeArea.trace.promotion,'Cuidado para ojeras');
  assert.match((await ask('¿Cuánto cuesta?')).reply,/90 €/);
});

test('a new treatment within one enquiry keeps the dialogue and a separate enquiry starts empty',async()=>{
  const {simulator,draft,calls} = fixture();
  draft.fields.promotions = 'C01-02 · Cuidado facial\nPrecio: 35 €.\nC01-03 · Limpieza suave\nPrecio: 28 €.';
  const first = await simulator.start(41,3);
  async function say(session,promotion,message) {
    return simulator.turn(41,3,session.id,{id:randomUUID(),channel:'instagram',calendar:'demo',promotion,message});
  }
  await say(first,'C01-02','INFO');
  await say(first,'C01-02','¿Cómo me preparo para Limpieza suave?');
  const change = JSON.parse(calls.at(-1).inputText);
  assert.equal(change.promotion.title,'Limpieza suave');
  assert(change.commercialHistory.some(m=>m.role==='assistant' && m.text.includes('35 €')));
  const other = await simulator.start(41,3);
  await say(other,'C01-03','¿Cómo me preparo para Limpieza suave?');
  const fresh = JSON.parse(calls.at(-1).inputText);
  assert.equal(fresh.promotion.title,'Limpieza suave');
  assert.deepEqual(fresh.commercialHistory,[]);
});

test('long enquiries keep both speakers, the first request and the latest correction within a bounded commercial projection', async()=>{
  const {forModel,maxCharacters}=require('../../services/leadAssistantCommercialHistory.service');
  const make=(id,question,reply)=>({id,messages:[{role:'user',text:question},{role:'assistant',text:reply}]});
  const short=Array.from({length:90},(_,i)=>make(i,'Pregunta comercial '+i,'Respuesta breve '+i));
  assert.equal(forModel(short,'¿Qué dije al empezar?').length,180);
  const long=Array.from({length:128},(_,i)=>make(i,'¿Qué incluye la visita '+i+'?','Una explicación de la clínica. '.repeat(24)));
  long[0]=make(0,'Al principio vendría en autobús.','Claro.');
  long[32]=make(32,'Por trabajo solo puedo el jueves.','Lo tengo en cuenta.');
  long[93]=make(93,'He cambiado de idea, ahora prefiero el viernes.','Entendido.');
  const projected=forModel(long,'¿Qué día te dije que prefiero por trabajo?');
  assert(projected.reduce((n,v)=>n+v.text.length,0)<=maxCharacters);
  const text=projected.map(m=>m.text);
  assert(text.includes(long[0].messages[0].text));
  assert(text.indexOf(long[32].messages[0].text)>=0 && text.indexOf(long[93].messages[0].text)>text.indexOf(long[32].messages[0].text));
  assert.equal(text.at(-1),long.at(-1).messages[1].text);
  assert.equal(forModel([...short,...short],'hola').length,360);

  const {simulator,calls}=fixture();
  const session=await simulator.start(41,3);
  for (let i=0;i<145;i++){
    const message=i===0?'Prefiero venir en autobús. ¿Cómo es el programa?':i===144?'¿Qué recuerdas de mi última preferencia para la visita?':'¿Qué incluye la primera visita del programa?';
    const turn=await simulator.turn(41,3,session.id,{id:randomUUID(),channel:'instagram',calendar:'demo',message,promotion:'C01-01'});
    assert.equal(turn.event,'reply');
  }
  const payload=JSON.parse(calls.at(-1).inputText);
  assert.equal(payload.userText,'¿Qué recuerdas de mi última preferencia para la visita?');
  assert(payload.commercialHistory.some(m=>m.role==='user' && m.text.includes('autobús')));
  assert.equal(payload.commercialHistory.length,288);
});

test('offer browsing keeps the referral for an explicit return and stays within the active clinic catalogue', async () => {
  const {simulator,draft,calls}=fixture();
  draft.fields.promotions=[
    '## Programa original','70 € por dos visitas.',
    '## Bono de ondas acústicas','85 € por tres sesiones.','Qué se hace. En la sesión se aplican pulsos mecánicos.',
    '## Otra opción facial','55 € por una sesión.',
    '## Paquete antiguo','90 €. Sin vigencia.'
  ].join('\n');
  const session=await simulator.start(41,3);
  const promotion=session.promotions[0].key;
  const ask=message=>simulator.turn(41,3,session.id,{id:randomUUID(),promotion,message});
  const first=await ask('¿Tenéis otra promoción?');
  assert.doesNotMatch(first.reply,/original|antiguo|70 €|90 €/);
  assert.match(first.reply,/Bono de ondas acústicas.*Otra opción facial/);
  assert.match((await ask('¿Cuánto cuesta?')).reply,/Cuál de estas promociones/);
  assert.match((await ask('la primera')).reply,/ondas acústicas.*85 €/);
  assert.match((await ask('que son als ondas acusticas')).reply,/pulsos mecánicos/);
  assert.match((await ask('la del anuncio')).reply,/Programa original.*70 €/);
  assert.equal(calls.length,0);
});

test('a mistyped mobile can be corrected without repeating the name, changing the slot or exposing the contact to the model', async()=>{
  const sim=bookingSimulator({options:{booking:'Servicio de agenda: VAL\nPide nombre y un apellido. Pide el correo electrónico para el recordatorio.'},now:new Date('2030-01-06T12:00:00Z')});
  const {id}=await sim.start(1,42);
  const ask=message=>sim.turn(1,42,id,{id:randomUUID(),channel:'instagram',message,promotion:'',calendar:'demo'});
  const slots=await ask('Quiero reservar el 2030-01-07');
  for (const early of ['Juan','32343423']) {
    const beforeChoice = await ask(early);
    assert.equal(beforeChoice.event,'reply');
    assert.ok(beforeChoice.slots.length > 0);
    assert.match(beforeChoice.reply,/elijamos la hora|después de elegir hora/i);
    assert.equal(beforeChoice.trace.calls.length,0);
  }
  const selected=slots.slots[0].label.match(/\d{2}:\d{2}/)[0];
  assert.match((await ask('La primera')).reply,/apellido/);
  assert.match((await ask('Cruz')).reply,/móvil/);
  for (const text of ['32343423','mi móvil es +34 612 345 67','123456789012345678']) {
    const answer=await ask(text);
    assert.equal(answer.event,'reply');
    assert.match(answer.reply,/9 cifras.*prefijo/);
    assert.doesNotMatch(answer.reply,/nombre|equipo/i);
    assert.equal(answer.trace.calls.length,0);
  }
  const confirmation=await ask('+44 7700 900321');
  assert.match(confirmation.reply,/Confirmas.*Juan Cruz/);
  assert(confirmation.reply.includes(selected));
  assert.equal((await ask('sí')).event,'booked');
});

test('distingue el precio de la zona de la indicación y conserva la duda al repreguntar',async()=>{
  const fields={tone:'Cleo',context:'Primeras visitas.',guardrails:'Informar con la ficha de la clínica.',
    booking:'Se ofrecen primeras valoraciones.',
    promotions:'# Perfilado de labios\n225 €\n\n# Hidratación del contorno de ojos\n87 € · una sesión.\n- **Objetivo.** Mejorar el aspecto de la piel seca.'};
  const db={LeadAssistantDraft:{findByPk:async()=>({version:1,fields})},LeadAssistantPublication:{findOne:async()=>null},
    Clinica:{findByPk:async()=>({nombre_clinica:'Clínica de prueba'})}};
  const simulate=create({db,booking:async()=>null,recipients:()=>assert.fail('unnecessary handoff'),analyze:()=>assert.fail('published facts suffice')});
  const session=await simulate.start(3,42);
  const ask=message=>simulate.turn(3,42,session.id,{id:randomUUID(),channel:'instagram',promotion:session.promotions[0].key,message});
  await ask('¿Hay alguna promo para patas de gallo?');
  const area=await ask('pero no tenéis la de zona de los ojos?');
  assert.match(area.reply,/87 €.*piel seca/);
  assert.doesNotMatch(area.reply,/225|170|260/);
  const suitability=await ask('¿sirve para las patalas de gallo?');
  assert.match(suitability.reply,/valorar si.*encaja/);
  const clarification=await ask('¿pero valen?');
  assert.equal(clarification.event,'reply');
  assert.notEqual(clarification.reply,suitability.reply);
  assert.match(clarification.reply,/asegurarte|valoración/i);
});

test('la relación de zona respeta la vigencia, las opciones ambiguas y los cambios de tratamiento',()=>{
  const {relatedEyeOffer}=require('../../services/leadAssistantTreatmentOptions.service');
  const {eyeExpression}=require('../../services/leadAssistantConversationPolicy.service');
  const fields={promotions:'# Tratamiento del contorno de ojos\nVigencia: 2000-01-01 a 2000-01-31\n20 €'};
  const query=(text,prior)=>relatedEyeOffer(fields,text,eyeExpression,prior,'Europe/Madrid');
  assert.equal(query('¿y la de la zona de los ojos?'),null);
  fields.promotions='# Hidratación de ojos\n87 €\n\n# Valoración ocular para ojos\n25 €';
  assert.equal(query('¿y la de la zona de los ojos?'),null);
  assert.equal(query('¿Me sirven los labios para la cara?','hidratacion-de-ojos'),null);
  assert.equal(query('vale, mira horarios','hidratacion-de-ojos'),null);
  assert.equal(query('¿valen 87 €?','hidratacion-de-ojos'),null);
});

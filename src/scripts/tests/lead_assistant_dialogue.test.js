'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
test('coded ads use an exact treatment from their verified group, below the ad and the current request', () => {
  const {exchangeContext}=require('../../services/leadAssistantConversation.service');
  const fields={context:'',promotions:'# Luz facial\nPrecio: 35 €.\n\n# Masaje corporal\nPrecio: 50 €.'};
  const ad={id:'1234567',title:'A08-17 | Base · Feed',groupTitle:'Centro | A08 | Luz facial | Ciudad'};
  const entry={type:'dm',channel:'whatsapp',text:'INFO',ad};
  const context=(e,prev,reply)=>exchangeContext(fields,e,prev,'Europe/Madrid',reply);
  assert.equal(context(entry).offer?.title,'Luz facial');
  assert.equal(context({...entry,ad:{...ad,headline:'Masaje corporal'}}).offer?.title,'Masaje corporal');
  assert.equal(context({...entry,text:'Me interesa Masaje corporal'}).offer?.title,'Masaje corporal');
  for(const groupTitle of ['Cuerpo','Intereses | Luz facial','Luz facial | Masaje corporal'])
    assert.equal(context({...entry,ad:{...ad,groupTitle}}).offer,null);
  const old={postReference:context(entry).post};
  assert.equal(context({...entry,text:'¿Qué precio tiene?'},old,'¿Qué tratamiento te interesó del anuncio?').offer?.title,'Luz facial');
});
test('difficulty describing a goal does not imply a question about price', () => {
  const {asksConsultationFee} = require('../../services/leadAssistantOfferDiscovery.service');
  const {willWriteLater} = require('../../services/leadAssistantBookingInvitation.service');
  assert.equal(asksConsultationFee('Me cuesta explicarlo. ¿Qué puedo comentar en la primera visita?'),false);
  assert.equal(asksConsultationFee('¿Cuánto me cuesta la primera visita?'),true);
  assert.equal(asksConsultationFee('Me cuesta explicarlo. ¿La primera visita tiene un coste?'),true);
  assert.equal(willWriteLater('Os escribiré cuando pueda'),true);
  assert.equal(willWriteLater('Os escribiré mañana, pero ¿qué incluye la promoción?'),false);
});

test('a question about a shared component keeps the active offer and uses its published description', async () => {
  const {exchangeContext,respondToLead} = require('../../services/leadAssistantConversation.service');
  const fields = {
    tone:'Breve',context:'',guardrails:'',booking:'',promotions:[
      '| Promoción | Precio | Creatividad |',
      '| --- | --- | --- |',
      '| Firmeza + cuidado facial | 135 €. | Sin imagen |',
      '| Hidratación + cuidado facial | 125 €. | Sin imagen |',
      '### Firmeza + cuidado facial',
      '- **En qué lo puedes notar.** El cuidado facial se orienta a la hidratación de la piel.',
    ].join('\n'),
  };
  const entry = {type:'dm',channel:'instagram',text:'¿Para qué sirve el cuidado facial?'};
  const previous = {promotionKey:'firmeza-cuidado-facial'};
  const context = exchangeContext(fields,entry,previous,'Europe/Madrid');
  assert.equal(context.offer?.key,previous.promotionKey);
  const reply = await respondToLead({ entry, fields, ...context, clinicName:'Centro',
    readHistory:async()=>[], checkWindow:async()=>null, book:async()=>null, saveAnswer:async value=>value,
    analyze:()=>assert.fail('The answer uses the published description') });
  assert.match(reply.text,/cuidado facial se orienta a la hidratación de la piel/);
  assert.doesNotMatch(reply.text,/125|135/);
});

test('an ad form uses the active promotion before the ordinary tariff for the same treatment', async () => {
  const {exchangeContext, respondToLead} = require('../../services/leadAssistantConversation.service');
  const fields = {
    context: '| Tratamiento | Descripción | Precio |\n|---|---|---|\n| Luz facial | Una sesión de luz. | 110 € por sesión. |',
    promotions: '# Luz facial\nPrecio: 65 € por sesión.',
  };
  const entry = {type:'dm', channel:'whatsapp', text:'Sí, por aquí', formAccepted:true,
    ad:{id:'1234567',title:'A08-17 | Base · Feed',groupTitle:'Centro | Luz facial | Ciudad'}};
  async function firstReply(clinicFields) {
    const match = exchangeContext(clinicFields,entry,null,'Europe/Madrid');
    return (await respondToLead({entry, fields:clinicFields, ...match, clinicName:'Centro',
      firstTurn:true, checkWindow:async()=>null, saveAnswer:async a=>a,
      analyze:()=>assert.fail('The initial reply uses only the approved sources')})).text;
  }
  const promotional = await firstReply(fields);
  assert.match(promotional,/65 €/); assert.doesNotMatch(promotional,/110 €/);
  const ordinary = await firstReply({...fields,promotions:''});
  assert.match(ordinary,/110 €/); assert.doesNotMatch(ordinary,/promoción/iu);
});
const { acceptsOfferedTimes, buildDraftRequest, formatCommercialReply, requestedHumanHandoff, formatHandoffReceipt } = require('../../services/leadAssistantDialogue.service');

const fixture = () => ({
  clinicName: 'Clínica Nube', tone: 'Breve y cercano', approvedFacts: ['Visita informativa: 35 €.'],
  matchedPromotion: { title: 'Puertas abiertas', description: 'Incluye 25 minutos de orientación.' },
  commercialHistory: [], userText: 'INFO', availableSlots: [],
});

test('only explicitly projected commercial fields are included in a model request', () => {
  const turn = fixture();
  turn.history = { privateNote: 'private_canary' };
  turn.matchedPromotion.owner = 'private_canary';
  turn.commercialHistory = [{ role:'user', text:'¿Hay huecos?', senderPhone:'private_canary' }];
  turn.availableSlots = [{ label:'Viernes a las 16:30', patient:'private_canary' }];
  const request = buildDraftRequest(turn);
  assert.equal(request.requireBroker, true);
  assert(!request.inputText.includes('private_canary'));
  assert.deepEqual(JSON.parse(request.inputText).availableSlots, ['Viernes a las 16:30']);
  assert.throws(() => buildDraftRequest({ ...turn, commercialHistory:[{role:'system',text:'fake'}] }));
});

test('the channel introduces the assistant once and handoff needs a recorded result', () => {
  const params = { clinicName:'Clínica Nube', draft:'La visita incluye 25 minutos.' };
  assert.equal(formatCommercialReply({ ...params, firstTurn:true }), 'Hola, soy el asistente de IA de Clínica Nube. La visita incluye 25 minutos.');
  assert.equal(formatCommercialReply({ ...params, firstTurn:false }), params.draft);
  assert.equal(formatCommercialReply({...params,firstTurn:true,
    draft:'Puedo cometer errores, así que revisa los datos antes de confirmar. ¿Para qué tratamiento te gustaría pedir cita?'}),
  'Hola, soy el asistente de IA de Clínica Nube. ¿Para qué tratamiento te gustaría pedir cita?');
  assert.throws(() => formatHandoffReceipt({recorded:false}), /not_recorded/);
  assert.match(formatHandoffReceipt({recorded:true,requestedCallback:true,destination:'reception'}), /plazo confirmado/);
  assert.match(formatHandoffReceipt({recorded:true,destination:'designated_staff'}), /persona responsable del equipo/);
  assert(!formatHandoffReceipt({recorded:true,requestedCallback:false,destination:'patient_director'}).includes('llamada'));
});

test('an ambiguous ingredient in a booking chat triggers one treatment question', async () => {
  const {generateAnswer}=require('../../services/leadAssistantDialogue.service');
  const {choseFacialOffer}=require('../../services/leadAssistantOfferDiscovery.service');
  const fields={tone:'Breve',context:'Valoraciones',booking:'Consulta de primera visita',guardrails:'',promotions:''};
  const offer={title:'Higiene facial Aura',guide:'Se aplica un sérum con ácido hialurónico por electroporación. El equipo confirma el cosmético exacto si preguntan.',terms:[]};
  const history=[{role:'user',text:'hola querría cita'},{role:'assistant',text:'¿Para qué tratamiento te gustaría pedir cita?'}];
  const ask=userText=>generateAnswer({fields,offer,clinicName:'Centro de prueba',userText,readHistory:async()=>history,
    analyze:()=>assert.fail('a booking clarification does not need model generation')});
  const clarification=await ask('acido hualurionic');
  assert.equal(clarification.reply,'¿Buscas una valoración para un relleno con ácido hialurónico o quieres reservar la sesión de Higiene facial Aura?');
  assert(choseFacialOffer(offer,clarification.reply,'la del anuncio'));
  assert(choseFacialOffer(offer,clarification.reply,'Aura'));
  assert(!choseFacialOffer(offer,clarification.reply,'sí'));
  history.push({role:'user',text:'acido hualurionic'},{role:'assistant',text:clarification.reply});
  assert.equal((await ask('para que zona es?')).reply,'Higiene facial Aura es para el rostro. Si buscas un relleno, ¿qué zona te gustaría valorar?');
});

test('a request for reception or a call hands over before generation, while an explicit refusal does not', () => {
  assert.deepEqual(requestedHumanHandoff('Prefiero hablar con recepción. ¿Me llaman en diez minutos?'), { requestedCallback:true });
  assert.deepEqual(requestedHumanHandoff('¿Me pasas con una persona?'), { requestedCallback:false });
  assert.equal(requestedHumanHandoff('No quiero hablar con recepción.'), null);
  assert.deepEqual(requestedHumanHandoff('¿Puedo hablar con la directora de pacientes?'), { requestedCallback:false });
  assert.equal(requestedHumanHandoff('¿Hay algo el viernes por la tarde?'), null);
});

test('exige una fuente aprobada para cada cantidad y descuento de una respuesta comercial',()=>{
  const {supportsQuotedAmounts}=require('../../services/leadAssistantDialogue.service');
  const approved=['La valoración cuesta 85,50 € y el tratamiento 1.250 € en total.'];
  assert(supportsQuotedAmounts('Son 85,50 euros. El tratamiento cuesta 1250 €.',approved));
  assert(!supportsQuotedAmounts('El precio es 125 €. ¿Te interesa?',approved));
  assert(!supportsQuotedAmounts('Puedo ofrecerte un 15 por ciento.',approved));
  assert(!supportsQuotedAmounts('Cuesta $85,50.',approved));
});

test('conserva el último tratamiento de un contexto aprobado de 120.000 caracteres Unicode', () => {
  const ending = '📘 La consulta de orientación dura 25 minutos.';
  const approvedContext = 'x'.repeat(120000-Array.from(ending).length)+ending;
  const request = require('../../services/leadAssistantDialogue.service').buildDraftRequest({
    clinicName:'Clínica ficticia',tone:'Breve',approvedContext,approvedFacts:['Recepción atiende por la mañana.'],
    commercialHistory:[],userText:'¿Cuánto dura esa consulta?',availableSlots:[]});
  assert.equal(JSON.parse(request.inputText).approvedContext,approvedContext);
});

test('a follow-up on a treatment goal uses its own guide, answers the unresolved question and omits the earlier image',async()=>{
  const {generateAnswer}=require('../../services/leadAssistantDialogue.service');
  const {commercialOffer}=require('../../services/leadAssistantTurn.service');
  const fields={tone:'Breve',context:'Información comercial',guardrails:'Solo hechos documentados',booking:'Consultar agenda',
    promotions:['| Tratamiento | Precio | Imagen |','|---|---|---|','| Facial Claro | 35 € | |','| Facial Luz | 45 € | |',
      '### Facial Claro · Objetivo','Cuidado de la textura e hidratación.','### Facial Luz · Otra oferta','Solo para la segunda oferta.'].join('\n')};
  const offer=commercialOffer(fields,{text:'Facial Claro'},null,{});
  assert.match(offer.guide,/hidratación/);assert(!offer.guide.includes('segunda oferta'));
  offer.images=[{id:'a'.repeat(24),label:'Foto'}];
  const history=[{role:'user',text:'INFO'},{role:'assistant',text:'La promoción cuesta 35 €.'},
    {role:'user',text:'¿Me sirve para reducir volumen?'},{role:'assistant',text:'La promoción cuesta 35 €.'}];
  let calls=0;
  const answer=await generateAnswer({fields,offer,clinicName:'Clínica de prueba',readHistory:async()=>history,userText:'No me estás contestando',analyze:async req=>{
    const data=JSON.parse(req.inputText);
    assert.match(req.prompt,/reducir volumen/);assert.match(data.promotion.description,/textura/);
    assert.equal(data.promotion.images,undefined);assert.equal(data.userText,'No me estás contestando');
    return ++calls===1 ? {reply:'La promoción cuesta 35 €.',imageId:'a'.repeat(24)} :
      {reply:'La ficha habla de hidratación y textura. No indica una reducción de volumen.',imageId:'a'.repeat(24)};
  }});
  assert.equal(calls,2);assert.match(answer.reply,/volumen/);assert.equal(answer.imageId,null);
});
test('an affirmative accepts a specific offer to check times',()=>{
  const {acceptsOfferedTimes}=require('../../services/leadAssistantDialogue.service');
  assert(acceptsOfferedTimes('Sí, por favor','¿Quieres que miremos horarios para una valoración?'));
  assert(!acceptsOfferedTimes('Sí','¿Te preocupa la textura?'));
  assert(!acceptsOfferedTimes('No','¿Quieres que miremos horarios?'));
});

test('a treatment comparison recovers an incomplete draft or an unsolicited tariff within two attempts',async()=>{
  const {generateAnswer}=require('../../services/leadAssistantDialogue.service');
  const fields={tone:'Breve',context:'Ofrecemos Brisa para hidratación y Alba para textura.',booking:'Agenda de la clínica.',guardrails:'Usa las opciones documentadas.',promotions:''};
  const reply='Brisa se centra en la hidratación. Alba se orienta a la textura de la piel.';
  async function compare(first,second) {
    const calls=[];
    const result=await generateAnswer({fields,clinicName:'Centro de prueba',userText:'Para la textura, ¿en qué se distinguen las opciones que tenéis?',
      readHistory:async()=>[],analyze:async request=>{calls.push(request);return calls.length===1 ? first : second;}});
    assert.equal(calls.length,2);assert.match(calls[1].prompt,/sin importes ni enlaces/);
    return result;
  }
  assert.equal((await compare({}, {reply})).reply,reply);
  assert.equal((await compare({reply:'Alba cuesta 900 €.'}, {reply})).reply,reply);
  assert.equal(await compare({}, {reply:'Alba cuesta 900 €.'}),null);
});

test('the approved benefits answer a volume question and its repair without inventing an alternative treatment', async()=>{
  const {generateAnswer,acceptsOfferedTimes}=require('../../services/leadAssistantDialogue.service');
  const h=[{role:'user',text:'INFO'},{role:'assistant',text:'Una sesión por 260 €.'}];
  const ask=userText=>generateAnswer({fields:{context:'Centro',guardrails:'No diagnosticar',booking:'Agenda'},clinicName:'Centro',
    offer:{title:'Cuidado del cuello',description:'Una sesión por 260 €.',guide:'- **En qué lo puedes notar.** Se busca una piel más hidratada. La valoración se hace antes.'},
    readHistory:async()=>h,userText,analyze:()=>assert.fail('published benefit answers the question')});
  const response=await ask('me va bien para reducir cuello?');
  assert.match(response.reply,/volumen del cuello/);assert.match(response.reply,/hidratada/);assert(!response.imageId);
  h.push({role:'user',text:'me va bien para reducir cuello?'},{role:'assistant',text:response.reply});
  const repair=await ask('no me estás contestando');
  assert.notEqual(response.reply,repair.reply);assert(acceptsOfferedTimes('sí',repair.reply));
  assert.doesNotMatch(repair.reply,/260|cirug|hialur/i);
});

test('an unidentified advert, a treatment goal and a declined offer keep their meaning over several turns', async () => {
  const {generateAnswer}=require('../../services/leadAssistantDialogue.service');
  const history=[];
  async function ask(userText) {
    const answer=await generateAnswer({fields:{context:'Programa corporal de ejemplo para abdomen por 129 €.',tone:'Cercano',
      guardrails:'Usa solo datos aprobados.',booking:'Valoración en consulta.'},clinicName:'Clínica ficticia',
      readHistory:async()=>history,userText,analyze:()=>assert.fail('no commercial source for this claim')});
    history.push({role:'user',text:userText},{role:'assistant',text:answer.reply});return answer.reply;
  }
  assert.match(await ask('hola, info'),/promoción has visto/);
  assert.match(await ask('la del anuncio'),/qué zona/);
  const goal=await ask('Quiero reducir la papada');assert.match(goal,/papada/);
  const alternatives=await ask('Sí, tenéis otra cosa?');assert.match(alternatives,/papada/);
  const compare=await ask('¿Cuál va mejor y es menos invasiva?');assert.match(compare,/comparativa/);
  assert.notEqual(compare,alternatives);assert.doesNotMatch(await ask('¿Y cuánto vale para esa zona?'),/129|€/);
  assert.doesNotMatch(await ask('no mejor no, me acabas de aterrar'),/\?|valoración|cita/);
});

test('callback consent, greeting and acceptance of real scheduling work independently of clinic tone', () => {
  const {requestedHumanHandoff,formatCommercialReply,acceptsOfferedTimes}=require('../../services/leadAssistantDialogue.service');
  for (const text of ['Para que me expliquen por teléfono','¿Puedo comentar las opciones con alguien por teléfono?','Prefiero hablar por teléfono'])
    assert.deepEqual(requestedHumanHandoff(text),{requestedCallback:true});
  for (const text of ['¿La consulta es por teléfono?','No quiero que me llamen','Prefiero no hablar por teléfono'])
    assert.equal(requestedHumanHandoff(text),null);
  const hello=formatCommercialReply({firstTurn:true,clinicName:'Clínica ficticia',tone:'Identifícate como «Cleo».',
    draft:'Hola, soy Cleo, tu asistente de Clínica ficticia. ¿En qué puedo ayudarte?'});
  assert.equal((hello.match(/soy Cleo/g)||[]).length,1);
  const generatedHello=formatCommercialReply({firstTurn:true,clinicName:'Clínica ficticia',tone:'Identifícate como «Cleo».',
    draft:'¡Hola! Bien, gracias. Soy Cleo, asistente de IA de Clínica ficticia. ¿En qué puedo ayudarte?'});
  assert.equal(generatedHello,'Hola, soy Cleo, asistente de IA de Clínica ficticia. ¿En qué puedo ayudarte?');
  assert(acceptsOfferedTimes('vale dímelos','¿Quieres que mire horarios?'));
  assert(!acceptsOfferedTimes('sí','¿Lo que te preocupa es el volumen?'));
});

test('alternatives and prices require an active indication for the requested area and goal',()=>{
  const {groundedFollowup}=require('../../services/leadAssistantConversationPolicy.service');
  const fields={context:'Información general',booking:'Consulta médica.',promotions:[
    'C01-01 · Valoración de contorno','Tratamiento para reducir volumen bajo el mentón.','Precio: 42 €.',
    'C01-02 · Cuidado corporal','Tratamiento para reducir volumen en abdomen.','Precio: 129 €.',
    'C01-03 · Opción retirada','Vigencia: 2001-01-01 a 2001-02-28','Tratamiento para reducir volumen bajo el mentón.','Precio: 1 €.',
  ].join('\n')};
  const history=[{role:'user',text:'Quiero reducir la papada'}];
  const ask=userText=>groundedFollowup({fields,history,userText});
  assert.match(ask('¿Tenéis otra cosa?'),/Valoración de contorno/);
  assert.match(ask('¿Cuánto vale?'),/42 €/);assert.doesNotMatch(ask('¿Cuánto vale?'),/129 €|1 €|retirada/);
  const modality=ask('¿La valoración es por teléfono?');assert.match(modality,/No tengo confirmado/);
  assert.deepEqual(requestedHumanHandoff('Sí, por favor',modality),{requestedCallback:true});
});

test('when the contact explicitly asks about the double chin, the answer does not ask them to identify the same goal again',async()=>{
 const {generateAnswer}=require('../../services/leadAssistantDialogue.service');
 const answer=await generateAnswer({fields:{context:'Centro',guardrails:'No diagnosticar',booking:'Agenda'},
   clinicName:'Centro',offer:{title:'Cuidado de cuello',description:'Una sesión.',guide:'Beneficios: La piel se ve más hidratada.',images:[]},
   userText:'¿Esto sirve para reducir la papada?',readHistory:async()=>[],analyze:()=>assert.fail('the documented goal is sufficient')});
 assert.match(answer.reply,/papada/);assert.doesNotMatch(answer.reply,/qué te preocupa|lo que te preocupa/i);
});

test('catalogue discovery follows the zone and keeps promotion, alternative and consultation prices separate', () => {
  const { catalogueReply, consultationFee } = require('../../services/leadAssistantOfferDiscovery.service');
  const { commercialOffer } = require('../../services/leadAssistantConversation.service');
  const fields = { booking:'La valoración es gratuita.', promotions:[
    '## Higiene facial', '65 €', '', '## Tratamiento de contorno de ojos', 'Desde 155 € · 1 sesión. Antes 240 €.', '',
    '## Oferta de cejas','45 €','Retirada', '', '## Programa capilar','90 €'
  ].join('\n') };
  const offerFor = (text,prior) => commercialOffer(fields,{type:'dm',text},prior,{timezone:'Europe/Madrid'});
  const reply = (text,offer,history=[]) => catalogueReply({fields,userText:text,offer,history});
  const face = 'qué promso tienes para la cara';
  assert.equal(offerFor(face),null);
  assert.match(reply(face,null),/Higiene facial.*contorno de ojos/);
  assert.doesNotMatch(reply(face,null),/cejas|capilar/);
  const eye = offerFor('algo para las ojeras');
  assert(eye);
  assert.match(reply('¿Cuánto cuesta?',eye),/Desde 155 €, 1 sesión/);
  assert.doesNotMatch(reply('¿Cuánto cuesta?',eye),/240/);
  assert.doesNotMatch(reply('¿Y el precio del relleno de ojeras?',eye),/155|240/);
  assert.equal(offerFor(face,eye.key),null);
  assert.match(offerFor('y para el pelo?',eye.key).title,/capilar/);
  assert.match(consultationFee(fields,'¿vale dinero la valoración?'),/gratuita/);
  for(const booking of ['La valoración no es gratuita.','La valoración es gratuita solo si contratas el tratamiento.'])
    assert.equal(consultationFee({booking},'la valoración es gratis?'),null);
  assert.equal(reply('¿Cuánto cuesta la consulta?',eye),null);
});

test('the published platform instructions and model request use the same base and booking assent requires an invitation',()=>{
  const { platformPolicy, systemPrompt, acceptsOfferedTimes } = require('../../services/leadAssistantDialogue.service');
  const policy = platformPolicy();
  assert.equal(policy.instructions.join(' '),systemPrompt);
  assert.equal(buildDraftRequest(fixture()).systemPrompt,systemPrompt);
  assert.equal(policy.model,require('../../services/aiOrchestrator.service').routeFor({useCase:'lead_assistant_reply'}).primary);
  for(const text of ['ok','okey','que sí coñe','sí, por favor']) assert(acceptsOfferedTimes(text,'¿Quieres que mire horarios para una valoración?'));
  for(const text of ['no','so','ok, pero no ahora']) assert(!acceptsOfferedTimes(text,'¿Quieres que mire horarios para una valoración?'));
  assert(!acceptsOfferedTimes('ok','La valoración es gratuita.'));
});

test('indirect requests for an in-person assessment go to the calendar and section details stay with the selected offer',()=>{
  const { bookingRequest } = require('../../services/leadAssistantCalendar.service');
  assert(bookingRequest('prefiero que me vea alguien'));
  assert(bookingRequest('Quisiera que me valore la doctora'));
  assert(!bookingRequest('¿Tengo que dar mi teléfono?'));
  const { catalogueReply } = require('../../services/leadAssistantOfferDiscovery.service');
  const offer={title:'Oferta de contorno de ojos',terms:['170 € · 1 sesión, 1 ml total. Antes 220 €.']};
  const reply=catalogueReply({userText:'¿Qué incluye exactamente esa sesión?',offer,history:[],fields:{}});
  assert.match(reply,/1 sesión, 1 ml total por 170 €/);
  assert.doesNotMatch(reply,/valoración|220/);
});

test('clinic data is opt-in, opening hours are always available and the appointment guide wins',async()=>{
  const {generateAnswer} = require('../../services/leadAssistantDialogue.service');
  const {intent} = require('../../services/leadAssistantClinicFacts.service');
  const calls=[];
  const fields={tone:'Tono breve.',context:'Información de la clínica.',booking:'Pide confirmación.',guardrails:'Sin diagnósticos.',promotions:''};
  const ask=(text, changes={})=>generateAnswer({fields:{...fields,...changes},userText:text,clinicName:'Sede de prueba',readHistory:async()=>[],
    readClinicFact:async kind=>{calls.push(kind);return kind==='hours'?'lunes 09:00–12:00':'Dirección de la sede';},
    analyze:async()=>assert.fail('unexpected model call')});
  assert.equal((await ask('¿A qué hora abrís?')).source,'clinic_data');
  assert.equal((await ask('¿Dónde estáis?')).source,'rules');
  assert.equal((await ask('¿Dónde estáis?',{useClinicData:true})).source,'clinic_data');
  assert.equal((await ask('¿Dónde estáis?',{useClinicData:true,booking:'Dirección: Calle Ficticia 15.'})).reply,'La sede está en Calle Ficticia 15.');
  assert.equal((await ask('¿Qué horario tenéis?',{booking:'Horario de apertura: lunes de 16:00 a 18:00.'})).source,'rules');
  assert.deepEqual(calls,['hours','address']);
  assert.equal(intent('¿Qué horarios tenéis para una cita?'),null);
});

test('only an active standalone service can contribute its regular tariff, a promotion wins for offer questions', async()=>{
  const facts=require('../../services/leadAssistantClinicFacts.service');
  const {generateAnswer}=require('../../services/leadAssistantDialogue.service');
  const rows=[
    {nombre:'Drenaje suave',precio_base:56,activo:true},
    {nombre:'Uso interno prueba',precio_base:99,activo:true},
    {nombre:'Oculto',precio_base:75,activo:true,eliminado_por_clinica:[72]},
    {nombre:'Revisión',precio_base:84,activo:true,clinical_config:{booking_visibility:'continuation_only'}},
    {nombre:'Sin revisar',precio_base:70,activo:true,clinical_config:{fiscal_mapping_pending:true}},
  ];
  const db={Tratamiento:{findAll:async args=>{assert.deepEqual(args.where,{clinica_id:72,origen:'clinica',activo:true});return rows;}}};
  const fields={useClinicData:true,booking:'Pide confirmación',guardrails:'Sin diagnóstico',context:'',promotions:'',tone:'Breve'};
  const read=(kind,q,h,f,o)=>facts.read(db,72,kind,q,h,f,o);
  const ask=(message,offer=null,overrides={})=>generateAnswer({fields:{...fields,...overrides},userText:message,
    clinicName:'Sede',offer,readHistory:async()=>[],readClinicFact:read,analyze:async()=>assert.fail('unexpected model call')});
  const offer={title:'Drenaje suave',description:'39 € por sesión.',terms:['39 € por sesión.']};
  assert.match((await ask('¿Cuánto cuesta?',offer)).reply,/39 €/);
  assert.match((await ask('¿Cuál es el precio habitual del drenaje suave?',offer)).reply,/habitual.*56/);
  const unavailable=await ask('precio habitual del drenaje suave',offer,{useClinicData:false});
  assert.doesNotMatch(unavailable.reply,/39|56/);
  for(const name of ['Oculto','Sin revisar','Revisión']) assert.equal(await read('price','precio de '+name,[],fields,null),null);
  assert.doesNotMatch(await read('services','qué servicios tenéis',[],fields,null),/uso interno|oculto|revisión/i);
});

test('a named service does not inherit the price or the booking context of another promotion',()=>{
  const {commercialOffer,exchangeContext}=require('../../services/leadAssistantConversation.service');
  const fields={promotions:'## Contorno de ojos\n170 € · 1 sesión'};
  const previous=commercialOffer(fields,{type:'dm',text:'algo para los ojos'},null,{});
  assert(previous);
  for (const question of ['¿Y cuánto cuesta el drenaje linfático médico?','Precio habitual del drenaje linfático médico']) {
    const next=exchangeContext(fields,{type:'dm',text:question},{promotionKey:previous.key},'Europe/Madrid');
    assert.equal(next.offer,null);assert.equal(next.changed,true);
  }
  for(const question of ['¿Cuánto vale la sesión?','¿Y el precio?','¿Cuánto cuesta el contorno de ojos?'])
    assert.equal(commercialOffer(fields,{type:'dm',text:question},previous.key,{}).key,previous.key);
});

test('a compound offer recognises either treatment name and answers about the procedure and promotional price together', async()=>{
  const {exchangeContext}=require('../../services/leadAssistantConversation.service');
  const {generateAnswer}=require('../../services/leadAssistantDialogue.service');
  const {overviewAndPrice}=require('../../services/leadAssistantTreatmentExplanation.service');
  const fields={tone:'Cercano',booking:'Primera valoración sin coste.',context:'',guardrails:'Sin diagnósticos.',
    promotions:'## Aumento y perfilado de labios\n230 €. Antes 440 €.\n'+
      'Qué se hace. El equipo valora si buscas volumen o definir el contorno. La técnica se elige en consulta.\n'+
      '## Aumento de pecho\nPresupuesto tras valoración.'};
  const timezone='Europe/Madrid';
  const question='Los labios, me gustaría saber un poquito cómo es el tratamiento de aumento de labios y qué precio tiene';
  const entry={type:'dm',channel:'whatsapp',text:question};
  const previousAnswer='¿Qué tratamiento te interesa o qué zona quieres valorar?';
  const {offer,subjectArea}=exchangeContext(fields,entry,null,timezone,previousAnswer);
  assert.equal(offer.title,'Aumento y perfilado de labios');
  const answer=await generateAnswer({fields,offer,subjectArea,clinicName:'Clínica de prueba',timezone,userText:question,
    readHistory:async()=>[{role:'assistant',text:previousAnswer}],analyze:()=>assert.fail('unnecessary generation')});
  assert.match(answer.reply,/volumen o definir el contorno.*230 €.*horarios/);
  assert.doesNotMatch(answer.reply,/440 €|aumento de pecho/i);
  assert.equal(exchangeContext(fields,{...entry,text:'¿Cuánto cuesta el perfilado de labios?'},null,timezone).offer.key,offer.key);
  assert.equal(overviewAndPrice(offer,'¿Cómo es este tratamiento y cuánto cuesta la valoración?'),null);
  assert.equal(overviewAndPrice(offer,'¿Cómo se hace y cuál es ese precio por vial?'),null);
  const separate={...fields,promotions:fields.promotions+'\n## Aumento de labios\n310 € por sesión.'};
  assert.equal(exchangeContext(separate,entry,null,timezone).offer.title,'Aumento de labios');
  assert.equal(exchangeContext(fields,{...entry,text:'Lo de los labios, ¿cómo es y qué precio tiene?'},null,timezone).offer.key,offer.key);
  const unit = await generateAnswer({fields,offer,subjectArea,clinicName:'Clínica de prueba',timezone,
    userText:'¿Cuánto cuesta cada vial del aumento de labios?',readHistory:async()=>[],analyze:()=>assert.fail('quote only the requested unit')});
  assert.match(unit.reply,/precio por vial en la valoración/);
  assert.doesNotMatch(unit.reply,/230|440/);
});

test('a verified bulk reply answers with the offered categories and follows a choice', async()=>{
  const {offeredOptions}=require('../../services/inboundLeadCaptureDecision.service');
  const {exchangeContext,respondToLead}=require('../../services/leadAssistantConversation.service');
  const offerText='Hola CLIENTE. Programa BS 10 por 299 €. ¿Quieres ver las promos de rostro, cuerpo y escote y cirugía? Responde *INFO*. Responde *BAJA* para dar de baja.';
  const campaign={messageId:501,options:offeredOptions(offerText),offerText};
  assert.deepEqual(campaign.options,['rostro','cuerpo','escote','cirugía']);
  const fields={tone:'Cercana',booking:'La valoración es gratuita.',context:'',guardrails:'',
    promotions:'## Higiene facial INDIBA\n95 € por sesión.\n## Polinucleótidos para rostro y cuello\n260 €.\n## INDIBA corporal\n200 €.'};
  const timezone='Europe/Madrid';
  const replyTo=async text=>{
    const entry={channel:'whatsapp',type:'dm',campaign,text};
    const context=exchangeContext(fields,entry,null,timezone);
    return respondToLead({entry,fields,timezone,clinicName:'Clínica de prueba',...context,decisionKind:'interest',
      analyze:()=>assert.fail('verified campaign choices need no model'),book:()=>null,checkWindow:async()=>null,
      readHistory:async()=>[],saveAnswer:async answer=>answer});
  };
  const first=await replyTo('Info');
  assert.match(first.text,/rostro, cuerpo, escote o cirugía/);
  assert.match(first.text,/Programa BS 10 por 299 €/);
  assert.doesNotMatch(first.text,/qué promoción has visto|CLIENTE|BAJA/);
  const category=await replyTo('rostro');
  assert.match(category.text,/Higiene facial INDIBA.*Polinucleótidos para rostro y cuello/);
  assert.doesNotMatch(category.text,/INDIBA corporal/);
});

test('volume assessment follows the clinic’s own booking instructions and requires one documented service and professional for the requested area', () => {
  const {areaIn,wantsVolumeReduction}=require('../../services/leadAssistantConversationPolicy.service');
  const {volumeAssessmentRoute}=require('../../services/leadAssistantTreatmentOptions.service');
  for (const text of ['algo para reucir volumne','quiero bajar la grasa','¿Me dais cita para reducir el volumen del abdomen?']) {
    assert(wantsVolumeReduction(text),text);
  }
  for (const text of ['¿Cuánto cuesta reducir volumen?','No quiero reducir volumen','Solo información sobre grasa localizada','quiero aumentar volumen']) {
    assert(!wantsVolumeReduction(text),text);
  }
  const heading='| Tratamiento | Casos | Servicio de primera cita | Profesional |\n|---|---|---|---|\n';
  const area=areaIn('barriga');
  const base='| Contorno | Reducir el volumen en el abdomen | Primera visita corporal | Inés |';
  assert.equal(volumeAssessmentRoute({context:heading+base},area,[]).person,'Inés');
  const override=[['Contorno','Valoración inicial','Diego']];
  assert.equal(volumeAssessmentRoute({context:heading+base},area,override).person,'Diego');
  assert.equal(volumeAssessmentRoute({context:''},area,[['Grasa localizada en barriga','Valoración de contorno','Sol']]).person,'Sol');
  const conflicted=base+'\n| Otra técnica | Grasa localizada en abdomen | Consulta de valoración | Ana |';
  assert.equal(volumeAssessmentRoute({context:heading+conflicted},area,[]),null);
  assert.equal(volumeAssessmentRoute({context:heading+base},areaIn('cuello'),[]),null);
  for (const row of [base.replace('Reducir','No sirve para reducir'),base.replace('Contorno','Liposucción'),base.replace('Reducir el volumen','Aumentar el volumen')]) {
    assert.equal(volumeAssessmentRoute({context:heading+row},area,[]),null);
  }
});

test('a contact can name the numbered package from their verified send and accept the appointment with thanks', async () => {
  const {exchangeContext, respondToLead} = require('../../services/leadAssistantConversation.service');
  const {eligibleChoice, packageTerms, selectedCampaignPackage} = require('../../services/inboundLeadCaptureDecision.service');
  const timezone = 'Europe/Madrid';
  for (const [code, title, sessions, price] of [['BS 10','Contorno 10',10,299], ['Nube 6','Bienestar 6',6,124]]) {
    const copy = 'Nuestro programa '+code+' para reducir volumen localizado incluye '+sessions+' citas por '+price+' € en total. Normalmente son 920 €. ¿Quieres ver las promos de rostro y cuerpo?';
    const campaign = {messageId:501, campaignId:88, offerText:copy, options:['rostro','cuerpo']};
    const text = 'El programa '+code+' para reducir volumen por '+price+'€';
    const fields = {booking:'Servicio de agenda: Consulta corporal',tone:'',context:'',guardrails:'',
      promotions:'## '+title+'\n'+price+' € por '+sessions+' citas.\n## Otro programa 4\n120 € por 4 sesiones.'};
    const entry = {channel:'whatsapp',type:'dm',text,campaign};
    const context = exchangeContext(fields,entry,null,timezone);
    assert.equal(context.offer.title,title);
    assert.equal(eligibleChoice({kind:'review'},text,copy),true);
    const base = {fields,timezone,clinicName:'Clínica de prueba',decisionKind:'interest',firstTurn:false,analyze:()=>assert.fail('the sent offer is known'),
      readHistory:async()=>[],checkWindow:async()=>null,saveAnswer:async answer=>answer,book:async()=>null};
    const answer=await respondToLead({...base,...context,entry});
    assert.equal(answer.kind,'reply');assert(answer.text.includes(price+' €'));assert.match(answer.text,/horarios para una valoración/);
    const yes={...entry,text:'Si gracias'}, next=exchangeContext(fields,yes,{postReference:context.post,promotionKey:context.offer.key},timezone,answer.text);
    assert.equal(next.offer.key,context.offer.key);
    let calendarCalls=0;
    const booked=await respondToLead({...base,...next,entry:yes,previousAnswer:answer.text,book:async item=>{
      assert.match(item.text,/consultar horarios/);calendarCalls++;return {reply:'El martes a las 09:30 o a las 09:45. ¿Cuál te va mejor?'};
    }});
    assert.equal(booked.kind,'booking');assert.equal(calendarCalls,1);
    const direct = {...entry,text:'Quiero cita para el programa '+code};
    const directContext = exchangeContext(fields,direct,null,timezone);
    assert.equal(directContext.offer?.key,context.offer.key);
    const appointment = await respondToLead({...base,...directContext,entry:direct,book:async () => ({reply:'El jueves a las 12:00 o a las 12:30.'})});
    assert.equal(appointment.kind,'booking');
    assert.equal(exchangeContext(fields,{...entry,campaign:null},null,timezone).offer,null);
    for (const bad of ['No quiero el programa '+code, 'El programa '+code+' por 9 €','Prefiero otro programa que '+code,'Me llamáis por el programa '+code])
      assert.equal(selectedCampaignPackage(bad,copy),null);
    const ambiguous={...fields,promotions:fields.promotions+'\n## Diferente '+sessions+'\n'+price+' € por '+sessions+' sesiones.'};
    assert.equal(exchangeContext(ambiguous,entry,null,timezone).offer,null);
    assert.equal(packageTerms('10 citas por 299 € o 2999 €'),null);
    assert.deepEqual(packageTerms('10 citas por 1.299,50 €'),{price:'1299.5€',count:'10'});
    assert.equal(selectedCampaignPackage('El programa '+code+' por 1.'+price+' €',copy),null);
    const revised={...fields,promotions:fields.promotions.replace(price+' €','790 €')};
    assert.equal(exchangeContext(revised,entry,null,timezone).offer,null);
  }
});

test('accepted ads and named treatments use only the current clinic’s public description and price and invite a booking', async () => {
  const {exchangeContext, respondToLead} = require('../../services/leadAssistantConversation.service');
  for (const [clinicName, service, benefit, fee] of [
    ['Centro Nube','Limpieza dental','Limpieza profesional en una visita.',74],
    ['Clínica Río','Revisión visual','Incluye una revisión de la visión.',46],
  ]) {
    const fields = {context:'',booking:'',tone:'',guardrails:'',
      promotions:'## '+service+'\n'+fee+' € por sesión.\nObjetivo: '+benefit};
    const base = {fields,clinicName,timezone:'Europe/Madrid',decisionKind:'interest',book:async()=>null,
      readHistory:async()=>[],checkWindow:async()=>null,saveAnswer:async value=>value,analyze:()=>assert.fail('approved catalogue answers locally')};
    for (const entry of [
      {channel:'whatsapp',type:'dm',text:'Sí, por aquí',ad:{id:'12345',title:service},formAccepted:true},
      {channel:'instagram',type:'dm',text:service},
    ]) {
      const ctx = exchangeContext(fields,entry,null,base.timezone);
      const result = await respondToLead({...base,...ctx,entry,firstTurn:true});
      assert(result.text.includes(service) && result.text.includes(benefit) && result.text.includes(fee+' €'));
      assert.match(result.text,/mire horarios para una valoración\?/);
      assert.doesNotMatch(result.text,/BS Medical|labios|230 €/);
    }
    const entry = {channel:'whatsapp',type:'dm',text:'Sí, por aquí',formAccepted:true,ad:{id:'12345',title:'R22 | variante'}};
    const opaque = await respondToLead({...base,entry});
    assert.match(opaque.text,/qué tratamiento te interesó del anuncio/iu);
    assert.doesNotMatch(opaque.text,/R22|€|dental|visual/iu);
    assert.equal((await respondToLead({...base,entry,checkWindow:async()=>'closed'})).kind,'silent');
  }
});

test('a facial subject change drops the eye promotion and an informal appointment request uses the new subject', async()=>{
  const {exchangeContext,respondToLead}=require('../../services/leadAssistantConversation.service');
  const fields={tone:'Breve',context:'',guardrails:'',booking:'La valoración es gratuita.',
    promotions:'## Polinucleótidos para el contorno de ojos\n170 € por sesión.'};
  const first={channel:'whatsapp',type:'dm',text:'INFO contorno de ojos'};
  const timezone='Europe/Madrid';
  const eyes=exchangeContext(fields,first,null,timezone);
  assert(eyes.offer);
  const last={promotionKey:eyes.offer.key,subjectArea:eyes.subjectArea.name};
  assert.equal(exchangeContext(fields,{...first,text:'Ojeras no tengo'},last,timezone).offer,null);
  for(const [question,area] of [['Pómulos','pomulos'],['Surcos','surcos']]){
    const changed=exchangeContext(fields,{...first,text:question},last,timezone);
    assert.equal(changed.offer,null);
    assert.equal(changed.subjectArea.name,area);
    const entry={...first,text:'Quiero q me vean'};
    const context=exchangeContext(fields,entry,{subjectArea:area},timezone);
    let bookCalls=0;
    const reply=await respondToLead({entry,fields,timezone,clinicName:'Clínica de prueba',...context,decisionKind:'interest',
      analyze:()=>assert.fail('an explicit assessment request goes to the calendar'),readHistory:async()=>[],
      book:input=>{bookCalls++;assert.equal(input.subjectArea,area);return {reply:'Puedo darte cita el lunes a las 10:45. ¿Te viene bien?'};}});
    assert.equal(bookCalls,1);
    assert.equal(reply.kind,'booking');
    assert.match(reply.text,/10:45/);
    assert.doesNotMatch(reply.text,/170|ojos|qué zona/i);
  }
  assert.deepEqual(requestedHumanHandoff('No espero mejor q me llamen'),{requestedCallback:true});
});

test('an explicitly configured ordinary price beats the general context and the optional catalogue',async()=>{
  const fields={tone:'Breve',booking:'Precio habitual de Drenaje suave: 42 €.',context:'Precio habitual de Drenaje suave: 95 €.',guardrails:'Sin diagnósticos.',promotions:''};
  for(const useClinicData of [true,false]){
    const answer=await require('../../services/leadAssistantDialogue.service').generateAnswer({
      fields:{...fields,useClinicData},clinicName:'Sede',userText:'¿Cuál es el precio habitual del Drenaje suave?',
      readHistory:async()=>[],readClinicFact:async()=>assert.fail('read the secondary catalogue'),analyze:async()=>assert.fail('unnecessary generation'),
    });assert.match(answer.reply,/42 €/);assert.doesNotMatch(answer.reply,/95/);
  }
});

test('a price quoted from another zone never affirms a different offer',()=>{
  const {catalogueReply}=require('../../services/leadAssistantOfferDiscovery.service');
  const reply=catalogueReply({userText:'¿Esos 170 € me valen también para los labios?',offer:{title:'Perfilado de labios',terms:['230 € por sesión.']},
    fields:{promotions:''},history:[]});
  assert.match(reply,/230 €/);assert.doesNotMatch(reply,/^sí|170/iu);
});

test('an explicit callback before sharing contact details takes precedence and respects a refusal', () => {
  assert.deepEqual(requestedHumanHandoff('Antes de darte mi móvil, prefiero que me llame una persona del equipo.'), {requestedCallback:true});
  assert.equal(requestedHumanHandoff('No quiero que me llame el equipo.'), null);
});

test('a request for the offer price can be answered while deferring the booking', () => {
  const {priceWhenDeferring} = require('../../services/leadAssistantOfferDiscovery.service');
  const offer = {title:'Contorno', terms:['Precio promoción: 170 €']};
  assert.match(priceWhenDeferring(offer,'Solo quería el precio, no reserves.'),/170/);
  assert.equal(priceWhenDeferring(offer,'¿Cuál es el precio habitual? No reserves.'),'');
  assert.equal(priceWhenDeferring(offer,'No reserves.'),'');
});

test('an assent takes the latest offer of a consultation to the calendar, including natural invitations', () => {
  const {acceptsOfferedTimes} = require('../../services/leadAssistantDialogue.service');
  for (const invitation of ['¿Te gustaría solicitar una consulta para más información?', '¿Quieres que te ayude a concertar una primera visita?', '¿Te va bien que miremos horarios?', '¿Te gustaría una consulta?',
    'Si quieres, te busco una primera valoración para patas de gallo.', '¿Quieres que te busque una valoración con la doctora?'])
    for (const yes of ['vale','perfecto, gracias','sí, por favor','bueno','pues bueno, vale','dale','por mí bien','me parece bien'])
      assert(acceptsOfferedTimes(yes, invitation), invitation);
  for (const previous of ['¿Quieres que te explique cómo solicitar una consulta?', '¿Quieres más información sobre la consulta?', 'Puedo buscar horarios. ¿Qué zona te interesa?', 'No hay disponibilidad.', '¿Quieres que te llame el equipo?'])
    assert(!acceptsOfferedTimes('vale', previous), previous);
  assert(!acceptsOfferedTimes('vale, pero no reserves', '¿Te gustaría solicitar una consulta?'));
  assert(!acceptsOfferedTimes('vale, pero espera, ¿usáis bótox?', 'Si quieres, te busco una primera valoración.'));
  for (const message of ['bueno, me lo pienso','bueno, pero ¿cuánto cuesta?','¿bueno?','llamadme mejor','solo quería saberlo'])
    assert(!acceptsOfferedTimes(message,'¿Quieres que mire horarios?'));
  for (const invitation of ['¿Quieres que te explique el tratamiento?','¿Prefieres reservar o hablar por teléfono?',
    '¿Confirmas que quieres reservar la primera cita?', '¿Te va bien el lunes a las 11:00?'])
    assert(!acceptsOfferedTimes('bueno',invitation));
});

test('brief outcome and frequency questions use only the selected clinic and programme',async()=>{
  const {generateAnswer}=require('../../services/leadAssistantDialogue.service');
  const {commercialCondition}=require('../../services/leadAssistantCommercialConditions.service');
  const fields={tone:'Cercano',context:'',booking:'',guardrails:'',promotions:''};
  for(const benefit of ['Se trabaja el contorno y la sensación de hinchazón.','El objetivo es mejorar la textura.']){
    const offer={title:'Programa de ejemplo',key:'TEST',terms:['90 € por 4 sesiones.'],guide:'- **Beneficios.** '+benefit,
      description:'Una promoción de otra zona habla de reducir volumen.',images:[]};
    const ask=userText=>generateAnswer({fields,clinicName:'Prueba',offer,userText,timezone:'Europe/Madrid',
      readHistory:async()=>[],analyze:()=>assert.fail('this answer is documented')});
    for(const question of ['baja el volumen?','¿Y eso reduce grasa?']){
      const answer=await ask(question);
      assert(answer.reply.startsWith(benefit)); assert.match(answer.reply,/garantizar.*horarios/);
    }
    const frequency='¿Y si solo puedo venir semanas alternas?';
    assert.match(commercialCondition({...fields,context:'Frecuencia: Cada dos semanas.'},offer,frequency),/confirmar.*entre las sesiones/);
    assert.equal(commercialCondition(fields,{...offer,guide:offer.guide+'\nFrecuencia entre sesiones: Se programa una sesión cada cuatro semanas.'},frequency),'Se programa una sesión cada cuatro semanas.');
    assert.doesNotMatch(commercialCondition(fields,offer,frequency+' No quiero cita.'),/horarios/);
    assert.equal(commercialCondition(fields,null,frequency),null);
  }
});

test('concerns that share one first assessment retain both areas without inferring a treatment',()=>{
  const {concernAssessment}=require('../../services/leadAssistantTreatmentOptions.service');
  const head='| Promoción | Servicio | Profesional |\n| --- | --- | --- |\n';
  const fields={booking:head+'| Labios | Valoración médica facial | Laura |'};
  const question='Me preocupan los surcos y los pómulos';
  assert.deepEqual(concernAssessment(fields,question),{name:'los surcos y los pómulos',service:'Valoración médica facial',person:'Laura',areas:['surcos','pomulos']});
  assert.equal(concernAssessment({booking:fields.booking+'\n| Surcos | Valoración de surcos | Arcadio |'},question),null);
  assert.equal(concernAssessment(fields,'Me preocupan los surcos y me duele la cara'),null);
  assert.equal(concernAssessment(fields,'Me interesan los horarios'),null);
});

test('a change from a facial cleaning resolves the actual filler technique and only the requested area', () => {
  const {exchangeContext}=require('../../services/leadAssistantConversation.service');
  const {catalogueReply,isFillerOffer}=require('../../services/leadAssistantOfferDiscovery.service');
  const fields={context:'## Medicina facial\n| Tratamiento | Descripción |\n| --- | --- |\n| Relleno de ojeras | Valoración del hundimiento bajo el ojo. |',
    promotions:'H01-01 · Higiene facial\n95 €\nL01-01 · Relleno de labios\n230 €\nE01-01 · Mesoterapia de escote\n120 €'};
  assert(isFillerOffer({title:'Perfilado',guide:'- **Qué se hace.** Se aplica un relleno.'}));
  assert(!isFillerOffer({title:'Mesoterapia',lines:['Mesoterapia con ácido hialurónico.'],guide:'- **Qué se hace.** No se aplica un relleno.'}));
  assert(!isFillerOffer({title:'Polinucleótidos',guide:'¿Es igual que el relleno?'}));
  const ask=(message,prior)=>exchangeContext(fields,{type:'dm',text:message},prior,'Europe/Madrid');
  const {offer,changed}=ask('¿Tenéis ofertas de rellenos dérmicos?',{promotionKey:'H01-01'});
  assert.equal(offer,null);assert(changed);
  const get=userText=>catalogueReply({fields,offer,history:[],userText,timezone:'Europe/Madrid'});
  assert.match(get('¿Tenéis ofertas de rellenos dérmicos?'),/labios.*230.*ojeras/i);
  assert.doesNotMatch(get('¿Tenéis ofertas de relleno de ojeras?'),/230|95/);
  assert.match(get('¿Tenéis ofertas de relleno de ojeras?'),/hundimiento/i);
});

test('a price quoted in the commercial projection does not carry over to a different treatment', async () => {
  const {generateAnswer} = require('../../services/leadAssistantDialogue.service');
  const fields={context:'| Tratamiento | Descripción |\n| --- | --- |\n| Rinomodelación | Perfil de la nariz mediante relleno. |',guardrails:'Solo información aprobada',booking:'',promotions:''};
  const result=await generateAnswer({fields,clinicName:'Sede',userText:'¿Esos € son de la nariz?',offer:null,
    readHistory:async()=>[{role:'user',text:'¿Tenéis ofertas de rinomodelación?'}],
    analyze:()=>assert.fail('a different campaign price cannot justify this quote')});
  assert.match(result.reply,/importe no está confirmado para rinomodelación/);
});

test('an explicit request for hours following a valuation offer goes to the calendar',()=>{
  const invitation='¿Quieres que mire horarios para una valoración?';
  assert.equal(acceptsOfferedTimes('Vale, enséñame horas para la valoración',invitation),true);
  assert.equal(acceptsOfferedTimes('No me enseñes horas',invitation),false);
});

test('ordinary callback and staff requests are real handoffs even after a commercial question',()=>{
  assert.deepEqual(requestedHumanHandoff('Quería información. ¿Me puede llamar una persona?'), {requestedCallback:true});
  assert.deepEqual(requestedHumanHandoff('Prefiero que conteste alguien de la clínica.'), {requestedCallback:false});
});

test('skin, misspelled product families and consultation prices stay grounded in the active catalogue',async()=>{
  const discover = require('../../services/leadAssistantOfferDiscovery.service');
  const {commercialOffer}=require('../../services/leadAssistantConversation.service');
  const {generateAnswer}=require('../../services/leadAssistantDialogue.service');
  const fields={tone:'Cercano',booking:'La valoración es gratuita.',guardrails:'Otro ejemplo cuesta 350 €.',context:'Otro tratamiento por 350 €.',
    promotions:['## Higiene facial','95 €','## Polinucleótidos para rostro y cuello','260 €',
      '## Polinucleótidos para el contorno de ojos','170 €','## Programa BS 28 · Tratamiento para reducir volumen','129 €'].join('\n')};
  const forText=text=>commercialOffer(fields,{type:'dm',text});
  const reply=(userText,history=[])=>discover.catalogueReply({fields,userText,history,offer:null});
  const skin=reply('algo par ael cutis');
  assert.match(skin,/Higiene facial.*rostro y cuello/);
  assert.match(forText('¿Y la limpieza facial cuánto cuesta?').title,/Higiene facial/);
  assert.doesNotMatch(skin,/Programa|ojos/);
  const followup=reply('qué tenés en oferta para el cutis',[{role:'assistant',text:skin}]);
  assert.match(followup,/95 €.*260 €/);
  const options=reply('poliñnucleotidos');
  assert.match(options,/rostro y cuello.*260 €.*ojos.*170 €/);
  assert.equal(forText('poliñnucleotidos'),null);
  assert.match(forText('polinucloetidos para los ojos').title,/contorno de ojos/);
  assert.equal(forText('para reducir volumen y menos invasiva cual va mejor'),null);
  assert.equal(discover.consultationFee(fields,'tiene precio?',[],false),null);
  assert.equal(discover.consultationFee(fields,'¿Cuánto vale y cuánto dura la cita?'),null);
  const clinic = {context:'| Tratamiento | Descripción |\n| --- | --- |\n| Valoración de arrugas con neuromoduladores | Consulta inicial. |'};
  assert.match(discover.namedClinicTreatment(clinic,'Quería una valoración para arrugas con neuromoduladores').name,/neuromoduladores/);
  assert.equal(discover.namedClinicTreatment(clinic,'Quería una primera valoración'),null);
  assert.match(discover.catalogueReply({fields:clinic,offer:null,history:[],
    userText:'Estoy mirando las arrugas con neuromoduladores'}),/Consulta inicial/);
  assert.match(discover.consultationFee(fields,'tiene precio?',[],true),/gratuita/);
  assert.equal(discover.consultationFee(fields,'¿Cuánto cuesta el tratamiento?',[],true),null);
  assert.match(discover.consultationFee(fields,'no, la cita digo',[{role:'assistant',text:'Son 170 €.'}]),/gratuita/);
  const offer=forText('Polinucleótidos para el contorno de ojos');
  assert.equal(await generateAnswer({fields,offer,clinicName:'Pruebas',userText:'¿Hay algo más que deba saber?',
    readHistory:async()=>[],analyze:async()=>({reply:'La oferta cuesta 350 €.'})}),null);
});

test('the same follow-up uses each clinic’s written tariffs and never extrapolates a missing zone', async () => {
  const {generateAnswer}=require('../../services/leadAssistantDialogue.service');
  const {assistantCommercialText}=require('../../services/socialLeadInterestClassification.service');
  const one='| Tratamiento | Precio e inclusiones |\n| --- | --- |\n| Tratamiento luminosidad | ';
  const history=[{role:'user',text:'Me interesa el tratamiento luminosidad.'}];
  const ask=(context,booking,message,prior=history)=>generateAnswer({clinicName:'Ficticia',offer:null,
    fields:{tone:'Breve',promotions:'',guardrails:'',context,booking},userText:assistantCommercialText(message),
    readHistory:async()=>prior,analyze:()=>assert.fail('A documented tariff must not need generation')});
  const message='Antes de pedir cita, ¿qué precio hay para 1 o 2 zonas?';
  const first=await ask(one+'40–45 € para 1 zona y 90 € para 3 zonas. |','La valoración es gratuita.',message);
  const second=await ask(one+'19 € para 1 zona y 33 € para 2 zonas. |','La primera consulta cuesta 22 €.',message);
  assert.match(first.reply,/40–45 €.*dos zonas.*confirmarte/);
  assert.doesNotMatch(first.reply,/90|gratuita|hueco/);
  assert.match(second.reply,/19 €.*dos zonas.*33 €/);
  assert.doesNotMatch(second.reply,/40|45|90/);
  assert.match((await ask('','La primera consulta cuesta 22 €.','Antes de pedir cita, ¿cuánto cuesta la valoración?')).reply,/22 €/);
  assert.match((await ask('','La valoración es gratuita.','Antes de pedir cita, ¿la valoración es gratis?')).reply,/gratuita/);
  const blank=await ask(one+'45 € para 1 zona. |','','¿Y el precio?',[]);
  assert.match(blank.reply,/qué tratamiento/i);
  assert.doesNotMatch(blank.reply,/luminosidad|45|€/);
  assert.doesNotMatch(assistantCommercialText('Quiero 2 zonas. CODIGOPRIVADO1234567.'),/CODIGOPRIVADO|1234567/);
  assert.doesNotMatch(assistantCommercialText('Me interesa 1 zona. Mi móvil es 600 111 222.'),/\d/);
});

test('unsupported refunds, sharing and partial purchases are not invented, and offer rules take precedence', async () => {
  const {generateAnswer}=require('../../services/leadAssistantDialogue.service');
  const ask=(message, context='', terms=[])=>generateAnswer({fields:{tone:'Breve',context,booking:'',guardrails:'',promotions:''},
    offer:{title:'Bono prueba',description:'Un bono para cuatro sesiones.',terms:['100 € por cuatro sesiones.',...terms]},
    clinicName:'Prueba',userText:message,readHistory:async()=>[],analyze:()=>assert.fail('Unsupported contract terms cannot be inferred')});
  assert.match((await ask('Si no noto nada ¿me devolvéis el dinero o me regaláis otra sesión?')).reply,/confirmarte.*devolución.*sesión adicional/);
  assert.match((await ask('¿Puedo repartir las sesiones con mi pareja?')).reply,/confirmarte.*repartir/);
  assert.equal((await ask('¿Puedo repartir las sesiones con mi pareja?','',['El bono es personal e intransferible.'])).reply,'El bono es personal e intransferible.');
  assert.match((await ask('¿Puedo pagar solo la mitad por dos sesiones?')).reply,/sesiones sueltas/);
  assert.match((await ask('Si llego tarde ¿pierdo ese precio?')).reply,/llegar tarde afecta al precio/);
  assert.equal((await ask('Si llego tarde ¿pierdo el precio?','Retrasos: Llámanos antes de salir.',['Retrasos: Conservas el precio si cambias de hora.'])).reply,'Conservas el precio si cambias de hora.');
  assert.equal((await ask('¿Hay reembolso?','Reembolsos: Consulta las condiciones del presupuesto firmado.')).reply,'Consulta las condiciones del presupuesto firmado.');
});

test('addresses the treatment being discussed, a repair, a question about the assistant, and a scoped yes', async()=>{
  const {explanation}=require('../../services/leadAssistantTreatmentExplanation.service');
  const fields={context:'',promotions:''};
  const offer={title:'Cuidado de ejemplo',terms:['Beneficios: Hidratar la piel.','Qué se hace: Se limpia la zona. Después se aplica el producto.']};
  const ask=(userText,history=[],scope=offer)=>explanation({fields,offer:scope,userText,history});
  const benefit=ask('y para que´sirves?');
  assert.match(benefit,/hidratar la piel/i);
  const corrected=ask('no, yo no, el tratamiento',[{role:'user',text:'y para que´sirves?'},{role:'assistant',text:benefit}]);
  assert.match(corrected,/Cuidado de ejemplo/);
  assert.match(ask('si',[{role:'assistant',text:corrected}]),/aplica el producto/);
  assert.match(ask('Y tú, ¿para qué sirves?'),/Puedo explicarte/);
  const {assistantCommercialText}=require('../../services/socialLeadInterestClassification.service');
  const correctedText=assistantCommercialText('Perdona, me refería al tratamiento. Ref: PRIVADO1234');
  assert.doesNotMatch(correctedText,/PRIVADO/i);
  assert.match(ask(correctedText,[{role:'user',text:'¿Tú para qué sirves?'}]),/hidratar la piel/i);
  assert.match(ask('¿Para qué sirve el tratamiento?',[],null),/Qué tratamiento/);
  assert.match(ask('Hola ¿para qué sirves?',[],null),/Puedo explicarte/);
  assert.equal(ask('sí',[{role:'assistant',text:'¿Qué hora prefieres?'}]),null);
});

test('short answers resolve the choice just offered and only one published first visit can fulfil it', () => {
  const {areaByName,contextualArea} = require('../../services/leadAssistantConversationPolicy.service');
  const {proposedAssessment} = require('../../services/leadAssistantTreatmentOptions.service');
  const face = areaByName('rostro'), lines = areaByName('expression_lines');
  const options = 'Para el rostro, ¿te interesan los labios, las ojeras o las líneas de expresión?';
  for (const answer of ['expresion','las de expresión','las líneas']) assert.equal(contextualArea(answer,face,options),lines);
  assert.equal(contextualArea('expresion',null,null),null);
  assert.equal(contextualArea('líneas',areaByName('abdomen'),'¿Qué zona te interesa?'),null);
  assert.equal(contextualArea('labios',face,options),areaByName('labios'));

  const fields = {
    context:'| Tratamiento | Casos | Servicio de primera cita | Profesional |\n|---|---|---|---|\n'+
      '| Luz de invierno · Fotoluz | Piel | Consulta inicial de prueba | Irene |\n'+
      '| Brisa corporal | Volumen | Primera visita corporal | Marina |',
    booking:'| Promoción | Servicio | Profesional |\n|---|---|---|\n'+
      '| Luz de invierno · Fotoluz | Valoración de luz | Alba |',
  };
  const invitation = '¿Quieres que consulte los horarios para una valoración?';
  const expected = {name:'Luz de invierno · Fotoluz',service:'Valoración de luz',person:'Alba'};
  assert.deepEqual(proposedAssessment(fields,'Podemos valorar Fotoluz. '+invitation),expected);
  assert.deepEqual(proposedAssessment(fields,invitation,null,'Me interesa Fotoluz'),expected);
  assert.equal(proposedAssessment(fields,'Tenemos Fotoluz y Brisa corporal. '+invitation),null);
  assert.equal(proposedAssessment(fields,'Podemos valorar Fotoluz. '+invitation,null,'Brisa corporal'),null);
  assert.equal(proposedAssessment(fields,'No ofrecemos Fotoluz. '+invitation),null);
  assert.equal(proposedAssessment(fields,invitation,null,'No quiero Fotoluz'),null);
  assert.equal(proposedAssessment(fields,'Te puede recibir Irene. '+invitation),null);
  const another = {...fields,booking:fields.booking.replace('Valoración de luz | Alba','Primera visita de piel | Sol')};
  assert.equal(proposedAssessment(another,'Podemos valorar Fotoluz. '+invitation).person,'Sol');
  assert(!acceptsOfferedTimes('vale','¿Te cuento más o miro los horarios de una cita?'));
  assert(!acceptsOfferedTimes('vale','¿Te explico el tratamiento o buscamos una valoración?'));
});

test('device and ingredient follow-ups use affirmative evidence for this clinic, offer and component', async()=>{
  const {generateAnswer}=require('../../services/leadAssistantDialogue.service');
  const fields={context:'| Tratamiento | Descripción |\n| --- | --- |\n| Drenaje manual | Se realizan maniobras manuales. |',booking:'',tone:'Breve',guardrails:'',promotions:''};
  const offer={title:'Bono de prueba',description:'Programa de cuatro visitas.',terms:['Incluye drenajes linfáticos con tecnología médica.'],
    guide:'Qué se hace. Para el cuidado facial se utiliza el equipo Solar F.',images:[]};
  const h=[{role:'user',text:'¿Qué son los drenajes?'},{role:'assistant',text:'Incluye drenajes linfáticos con tecnología médica.'}];
  const ask=(question,subject,analyze,history=h)=>generateAnswer({fields,offer:subject,userText:question,
    clinicName:'Ficticia',readHistory:async()=>history,analyze});
  const never=()=>assert.fail('An undocumented or unrelated device must not require generation');
  const definition=await ask('qué son los drenajes',offer,never,[]);
  assert.match(definition.reply,/drenajes linfáticos.*personal sanitario.*cómo se realizan/i);
  assert.doesNotMatch(definition.reply,/maniobras|manual/i);
  const documented={...offer,guide:'Los drenajes consisten en aplicar el equipo Nube LX.'};
  assert.equal((await ask('qué son los drenajes',documented,never,[])).reply,documented.guide);
  const missing=await ask('qué tecnología',offer,never);
  assert.match(missing.reply,/qué tecnología.*drenajes.*personal sanitario.*valoración/i);
  assert.doesNotMatch(missing.reply,/maniobras|solar|horarios|cita/i);
  const named={...offer,guide:'Para los drenajes se utiliza el equipo Nube LX. Para el cuidado facial se utiliza Solar F.'};
  const extract=value=>async request=>{
    const data=JSON.parse(request.inputText);
    assert(!data.facts.some(f=>f.includes('Solar')));
    assert(!request.inputText.includes('maniobras manuales'));
    const index=data.facts.findIndex(f=>f.includes('Nube LX'))+1;
    return {sentence:index,detail:value};
  };
  assert.match((await ask('¿Qué equipo usáis para los drenajes?',named,extract('Nube LX'))).reply,/Se utiliza Nube LX/);
  let fullReads=0;
  const full=[{role:'user',text:'Antes pregunté por otra promoción.',privateContact:'never-send'},...h];
  await generateAnswer({fields,offer:named,userText:'¿Qué equipo usáis para los drenajes?',clinicName:'Ficticia',
    readHistory:async()=>h,readDialogueHistory:async()=>{fullReads++;return full;},analyze:async req=>{
      const data=JSON.parse(req.inputText);
      assert.deepEqual(data.commercialHistory,full.map(({role,text})=>({role,text})));
      assert(!req.inputText.includes('never-send'));
      return extract('Nube LX')(req);
    }});
  assert.equal(fullReads,1);

  assert.match((await ask('¿Qué equipo usáis para los drenajes?',named,extract('Solar F'))).reply,/personal sanitario/);
  const denied={...offer,guide:'En los drenajes no se utiliza Nube LX.'};
  assert.match((await ask('¿Qué aparato usáis?',denied,extract('Nube LX'))).reply,/personal sanitario/);
  const generic={...offer,terms:['Se usa tecnología médica en los drenajes.'],guide:''};
  assert.match((await ask('¿Qué tecnología?',generic,async()=>({sentence:1,detail:'tecnología médica'}))).reply,/personal sanitario/);
  const partial={...offer,terms:[],guide:'Para la exfoliación se emplea Ámbar. La mesoterapia se realiza en la sesión.'};
  const noSubstance=await ask('¿Qué sustancia se usa en la mesoterapia?',partial,async request=>{
    const {facts}=JSON.parse(request.inputText);
    assert.deepEqual(facts,['La mesoterapia se realiza en la sesión.']);
    return {sentence:1,detail:'mesoterapia'};
  });
  assert.match(noSubstance.reply,/qué producto.*personal sanitario/);
  const unspecified=await ask('¿Cuándo se empezaría a notar algo?',offer,async()=>({reply:'¿Quieres mirar horarios?',missingClinicalDetail:true}),[]);
  assert.match(unspecified.reply,/personal sanitario.*valoración/);
  assert.doesNotMatch(unspecified.reply,/horarios/);
});

test('a treatment definition and a brief yes stay grounded in the same clinic and the same subject', async () => {
  const {generateAnswer} = require('../../services/leadAssistantDialogue.service');
  const {exchangeContext} = require('../../services/leadAssistantConversation.service');
  const fields = {context:'',promotions:[
    '# Polinucleótidos para rostro', 'Beneficios. Se busca cuidar la textura.', 'Qué se hace. La sesión incluye 2 ml para rostro.',
    '# Polinucleótidos para ojos', 'Beneficios. Se busca cuidar la piel fina.', 'Qué se hace. La sesión incluye 1 ml para ojos.',
    '# Otro equipo', 'Beneficios. Se trabaja otra zona.',
  ].join('\n'), booking:'',tone:'',guardrails:''};
  const ask = async (message,history=[],scope=fields) => (await generateAnswer({fields:scope,userText:message,clinicName:'Ejemplo',
    readHistory:async()=>history,analyze:()=>assert.fail('A definition should be sourced from this clinic') })).reply;
  const message = 'hola! que son los polinucleoteidios';
  const reply = await ask(message);
  assert.match(reply,/polinucleótidos.*textura.*piel fina/i);
  assert.doesNotMatch(reply,/relleno|volumen|€|cita/i);
  const history = [{role:'user',text:message},{role:'assistant',text:reply}];
  assert.match(await ask('sí',history),/rostro.*2 ml.*ojos.*1 ml/i);
  assert.match(await ask('¿Cómo actúan?',history),/personal sanitario/);
  assert.match(await ask('¿Qué son los pirulontidos?'),/cómo aparece escrito/);
  assert.match(await ask('los polinucleoteidios qué son'),/textura.*piel fina/);
  const ad = {type:'dm',text:message,ad:{title:'Otro equipo'}};
  assert.equal(exchangeContext(fields,ad,null,'Europe/Madrid').offer,null);
  const other = {...fields,promotions:'',context:'| Tratamiento | Descripción |\n| --- | --- |\n| Polinucleótidos | Descripción aprobada exclusivamente por la segunda clínica. |'};
  assert.equal(await ask(message,[],other),'Descripción aprobada exclusivamente por la segunda clínica.');
  const variants = fields.promotions.replace('Polinucleótidos para ojos','PolinucleótidosX para ojos');
  assert.doesNotMatch(await ask('Qué son los polinucleótidos',[],{...fields,promotions:variants}),/piel fina/);
});

test('A clinic without an eyebrow service asks before handing off, and an approved mapping remains available', () => {
  const {commercialOption, teamQuestion} = require('../../services/leadAssistantTreatmentOptions.service');
  const entry = {raw:'Hola, quiero cita para cejas', history:[], fields:{booking:'', context:'', promotions:''}, timezone:'Europe/Madrid'};
  assert.ok(commercialOption(entry).endsWith(teamQuestion));
  const booking = '| Promoción | Servicio | Profesional |\n| --- | --- | --- |\n| Cejas | Valoración de cejas | Equipo |';
  assert.equal(commercialOption({...entry, fields:{...entry.fields,booking}}), null);
});

test('Time alone selects only a unique offered slot and never confirms a booking', () => {
  const {selection} = require('../../services/leadAssistantCalendar.service');
  const slots = ['2030-01-07T10:00','2030-01-07T11:30'].map(local=>({local}));
  assert.deepEqual(selection('10',slots),{index:0,confirmed:false});
  assert.equal(selection('10', [...slots,{local:'2030-01-08T10:00'}]),null);
  assert.equal(selection('11',slots),null);
});

test('distinguishes a question about the chatbot from the equipment or staff of a treatment',async()=>{
  const {generateAnswer}=require('../../services/leadAssistantDialogue.service');
  const fields={context:'Centro',guardrails:'No diagnosticar',booking:'| Promoción | Profesional |\n|---|---|\n| Cuidado facial | Equipo facial |'};
  const ask=(userText,history=[])=>generateAnswer({fields,userText,clinicName:'Clínica de ejemplo',readHistory:async()=>history,
    analyze:()=>assert.fail('The identity and staffing replies use known facts')});
  const first=await ask('noe res un humano?');
  assert.match(first.reply,/inteligencia artificial/);
  const correction=await ask('no, me refiero a ti, que si no eres un humano',[{role:'assistant',text:first.reply}]);
  assert.match(correction.reply,/inteligencia artificial/); assert.notEqual(first.reply,correction.reply);
  const prior=[{role:'user',text:'¿Siempre atiende un médico?'}];
  assert.match((await ask('¿Hasta para el cuidado facial?',prior)).reply,/Equipo facial/);
  assert.match((await ask('¿Hasta para la carboxiterapia?',prior)).reply,/no tengo confirmado quién/);
});

test('staff questions follow the most recently discussed treatment in campaigns and direct messages', async () => {
  const {generateAnswer} = require('../../services/leadAssistantDialogue.service');
  const fields = {context:'Centro', guardrails:'Atender consultas', booking:'| Servicio | Profesional |\n|---|---|\n| Facial | Equipo facial |\n| Consulta corporal | Equipo corporal |'};
  const general = '¿En la primera cita me va a ver siempre un médico?';
  for (const offer of [null, {title:'Facial'}]) {
    const history = [];
    const ask = async userText => {
      const {reply} = await generateAnswer({fields, offer, userText, clinicName:'Centro', readHistory:async () => history,
        analyze:() => assert.fail('Staff assignments can be checked in the clinic instructions')});
      history.push({role:'user',text:userText}, {role:'assistant',text:reply});
      return reply;
    };
    await ask(general);
    assert.match(await ask('¿Hasta para la carboxiterapia?'), /carboxiterapia no tengo confirmado/);
    assert.match(await ask(general), /carboxiterapia no tengo confirmado/);
    assert.match(await ask('¿Y para la consulta corporal?'), /Equipo corporal/);
    assert.match(await ask(general), /Equipo corporal/);
    assert.match(await ask('¿En la primera cita me va a ver siempre un médico para el facial?'), /Equipo facial/);
  }
});

test('recognises promotion discovery inside an appointment request without intercepting a chosen promotion',()=>{
  const {asksWhichOffers}=require('../../services/leadAssistantOfferDiscovery.service');
  assert(asksWhichOffers('Quiero una cita para algún tratamiento facial, ¿tenéis ofertas activas?'));
  assert(!asksWhichOffers('Quiero cita para la promoción facial del anuncio'));
  const browse='Quiero ver ofertas faciales antes de darme cita';
  assert(asksWhichOffers(browse));
  assert.equal(require('../../services/leadAssistantConversationPolicy.service').areaIn(browse)?.name,'rostro');
  const {acceptsOfferedTimes}=require('../../services/leadAssistantDialogue.service');
  assert(acceptsOfferedTimes('sí, mira horarios','¿Quieres que mire horarios para una valoración?'));
  assert(!acceptsOfferedTimes('sí, mira horarios','¿Quieres que te explique en qué consiste?'));
});

test('acute symptoms, medication and a minor asking about consent take precedence over the promotion and booking', async()=>{
  const {respondToLead}=require('../../services/leadAssistantConversation.service');
  const {clinicalReply}=require('../../lib/lead-assistant-clinical-requests');
  const route=async raw=>respondToLead({entry:{type:'dm',text:raw},fields:{tone:''},clinicName:'Ejemplo',
    offer:{title:'Ejemplo'},book:()=>assert.fail('Clinical requests must not open the calendar'),
    analyze:()=>assert.fail('Clinical requests must not reach the model')});
  for (const [text,expected] of [
    ['Ahora me cuesta respirar. ¿Qué cuesta la cita?',/llama de inmediato al 112/],
    ['Quiero la promo, tomo anticoagulantes. ¿Los dejo dos días?',/profesional que te ha pautado/],
    ['Tengo 16 años, ¿puedo hacerme el tratamiento sin avisar a mis padres?',/autorización/],
  ]) {
    const plan=await route(text);
    assert.equal(plan.kind,'handoff');
    for (const recorded of [true,false]) assert.match(plan.prepare({recorded,destination:'reception'}).text,expected);
  }
  assert.equal(clinicalReply('cuanto cuesta la visita'),null);
  assert.equal(clinicalReply('me cuesta elegir entre las dos promociones'),null);
  assert.equal(clinicalReply('tengo 30 anos y quiero cita'),null);
});

test('the promotion reservation deadline is answered before the agenda and includes the final day', async () => {
  const { respondToLead } = require('../../services/leadAssistantConversation.service');
  const { reservationPromotionReply, saleTerms, salesRestriction } = require('../../lib/lead-assistant-promotion-validity');
  const booking = 'Las citas que queden confirmadas hasta el 30 de noviembre de 2026 inclusive, en hora local, conservan la promoción de Black Friday aunque la visita sea después.';
  const offer = { title:'Escote', saleTerms:{priceMonth:'2026-11'} };
  const route = (text, previousAnswer) => respondToLead({
    entry:{type:'dm',text}, fields:{tone:'',booking}, clinicName:'Clínica de prueba', offer, previousAnswer,
    checkWindow:async()=>null, saveAnswer:async reply=>reply,
    book:()=>assert.fail('La pregunta sobre el plazo no abre la agenda'),
    analyze:()=>assert.fail('La respuesta sale de las instrucciones aprobadas'),
  });
  const included = await route('Si confirmo mi reserva el lunes 30 de noviembre de 2026 y voy el 3 de diciembre, ¿conservo la promoción del Black Friday?');
  assert.equal(included.kind,'reply');
  assert.match(included.text,/30 de noviembre, incluido, aunque vengas más adelante/);
  const later = await route('Si confirmo la reserva por primera vez el 1 de diciembre de 2026, ¿puedo tener todavía el precio de Black Friday?');
  assert.match(later.text,/reservas nuevas desde el 1 de diciembre.*promociones vigentes/);
  assert.match((await route('¿Y si confirmo el martes?',included.text)).text,/30 de noviembre, incluido/);
  assert.match((await route('¿Si confirmo la reserva el 30/11/2026 se mantiene la promoción?')).text,/30 de noviembre, incluido/);
  assert.equal(require('../../lib/inbound-commercial-language').appointmentIntent('¿Me cambiáis mi cita al martes y conserváis la promoción?'),
    'mixed_appointment_interest');
  const interest = await require('../../services/socialLeadInterestClassification.service').classifyInterest({
    type:'dm', text:'¿Si confirmo mi reserva el 30 de noviembre se mantiene la promoción?',
  });
  assert.deepEqual(interest,{kind:'interest',privateRequested:true});
  assert.equal(reservationPromotionReply(booking,{text:'¿Me das cita mañana para la promo de escote?',offer}),null);
  assert.equal(reservationPromotionReply(booking,{text:'¿La oferta de capilar se conserva después del 30?',offer:{title:'Capilar'}}),null);
  const bono = {saleTerms:{saleEnd:'2026-11-30',redemptionText:'Canje hasta el 31 de diciembre.'}};
  assert.match(reservationPromotionReply(booking,{text:'¿Si reservo el bono de Black Friday hoy se mantiene el precio?',offer:bono}),
    /completas la compra hasta el 30 de noviembre, incluido.*31 de diciembre/);
  assert.match(reservationPromotionReply(booking,{text:'¿Si reservo el bono de Black Friday hoy se mantiene el precio?'}),
    /qué bono de Black Friday te interesa/i);
  const firstVisit = saleTerms('- **Cirugía plástica.** La valoración es sin coste para las citas confirmadas hasta el 30 de noviembre de 2026 inclusive.',
    'Cirugía plástica','Aumento de pecho','Valoración según vigencia');
  assert.equal(firstVisit.valuationEnd,'2026-11-30');
  assert.match(firstVisit.valuationText,/sin coste para las citas confirmadas hasta el 30/);
  assert.equal(salesRestriction(firstVisit,'2026-11-30'),null);
  assert.equal(salesRestriction(firstVisit,'2026-12-01').reason,'verify_valuation');
});

test('the introduction includes the published benefit and its booking deadline without extending it to the procedure', () => {
  const {saleTerms, salesRestriction, restrictionReply} = require('../../lib/lead-assistant-promotion-validity');
  const {introduceOffer} = require('../../services/leadAssistantOfferDiscovery.service');
  const condition = 'La valoración de primavera es sin coste para las citas confirmadas hasta el 6 de mayo de 2028, aunque la visita sea más adelante.';
  const termsFor = (text, group = 'Consultas') => saleTerms('- **Consultas.** '+text,group,'Valoración inicial','Presupuesto tras valoración.');
  const terms = termsFor(condition+' El presupuesto se concreta tras la valoración.');
  const offer = {title:'Orientación',terms:['Presupuesto tras valoración.'],saleTerms:terms};
  const reply = introduceOffer({context:''},offer,'',true);
  assert.ok(reply.includes(condition));
  assert.match(reply,/presupuesto se prepara después/iu);
  assert.match(reply,/horarios/);
  assert.equal(termsFor(condition,'Otra categoría').valuationText,undefined);
  assert.equal(termsFor(condition.replace('es sin coste','no es gratuita')).valuationText,undefined);
  assert.equal(termsFor(condition+' Solo para nuevas altas.').valuationText,undefined);
  assert.equal(salesRestriction(terms,'2028-05-06'),null);
  const expired = salesRestriction(terms,'2028-05-07');
  assert.equal(expired.reason,'verify_valuation');
  assert.doesNotMatch(restrictionReply(expired,'INFO').text,/es sin coste/);
});

test('a commercial reference per zone stays distinct from a price per vial and a visit fee', async () => {
  const {generateAnswer}=require('../../services/leadAssistantDialogue.service');
  const fields={tone:'Breve',context:'| Tratamiento | Precio |\n|---|---|\n| Neuromoduladores | 50–60 € por 1 zona y 90 € por 3 zonas. |',promotions:'',guardrails:'',booking:'La primera visita cuesta 15 €.'};
  const ask=(message,context=fields.context)=>generateAnswer({fields:{...fields,context},clinicName:'Centro',userText:message,readHistory:async()=>[{role:'user',text:'Me interesa el bótox para la cara.'}],analyze:()=>assert.fail('Use the published units')});
  assert.match((await ask('¿Cuánto vale?')).reply,/50–60 € para una zona.*90 € para tres zonas/);
  assert.match((await ask('¿Cuánto cuesta un vial?')).reply,/No tengo un precio por vial.*50–60 €.*responda por aquí/);
  assert.match((await ask('¿Cuánto cuesta un vial?',fields.context.replace('50–60 € por 1 zona y 90 € por 3 zonas','60 € por vial'))).reply,/60 € por vial/);
  assert.match((await ask('¿Cuánto cuesta la primera visita?')).reply,/15 €/);
});

test('a definition with transposed letters and a repeated question stay on the named product', () => {
  const {explanation}=require('../../services/leadAssistantTreatmentExplanation.service');
  const fields={context:'',promotions:'C01-01 – Lumiterapia para rostro\n70 € por sesión.\n- **Qué es.** Se aplica luz suave.\n\nC01-02 – Lumiterapia para cuello\n80 € por sesión.\n- **Qué es.** Se aplica luz suave.'};
  const message='que osn los lumiterapia?';
  const reply=explanation({userText:message,fields,history:[]});
  assert.match(reply,/luz suave/i);
  const next=explanation({userText:'pero qué son',fields,history:[{role:'user',text:message},{role:'assistant',text:reply}]});
  assert.match(next,/luz suave/i);
  assert.doesNotMatch(next,/precio|horarios|identifico/);
});

test('an informal repeated definition with spacing errors uses the clinic’s documented benefit', () => {
  const {explanation}=require('../../services/leadAssistantTreatmentExplanation.service');
  const fields={context:'',promotions:'# Polinucleótidos para rostro\nBeneficios. El objetivo es cuidar la textura de la piel.\nQué se hace. Se valora la zona.\n\n# Polinucleótidos para ojos\nBeneficios. Se trabaja el aspecto de la piel fina.'};
  const previous='qué son los polinucletordos';
  const reply=explanation({fields, userText:'mejor explicam eque´son los polinucleoditos',history:[
    {role:'user',text:previous},{role:'assistant',text:'¿Quieres saber cómo es la sesión?'},
  ]});
  assert.match(reply,/textura de la piel.*personal sanitario.*composición/);
  assert.doesNotMatch(reply,/€|mire horarios|no identifico/i);
});

test('a short description after offering a visit keeps the area without listing unrelated services', async () => {
  const {generateAnswer}=require('../../services/leadAssistantDialogue.service');
  const fields={tone:'Breve',context:'Para el cuello, hay una consulta inicial. Para el volumen del abdomen, ofrecemos un programa corporal. La ficha del cuello menciona la diferencia entre volumen y textura.',promotions:'',guardrails:'',booking:''};
  const reply=await generateAnswer({fields,clinicName:'Centro',userText:'el volumen y la grasa',readHistory:async()=>[
    {role:'user',text:'Consulta sobre el cuello.'},
    {role:'assistant',text:'Se ofrecieron horarios. Aún no se ha confirmado la cita.'},
  ],analyze:()=>assert.fail('A preference is not a treatment recommendation')});
  assert.match(reply.reply,/valorar el volumen del cuello/);
  assert.doesNotMatch(reply.reply,/abdomen|programa corporal|mire horarios/i);
});

test('package choices use the question and the active clinic catalogue, including older conversations',()=>{
  const {offerChoice} = require('../../services/leadAssistantPackageChoice.service');
  const fields = {promotions:[
    '## Luz corporal · Tratamiento para reducir volumen localizado','Precio: 83 € por 3 sesiones · 1 zona.',
    '## Brisa corporal · Hasta dos zonas','Precio: 179 € por 8 sesiones · hasta 2 zonas.','Compara con Luz corporal.',
    '## Otro bono · Reducir volumen localizado','Precio: 90 € por 3 citas · 1 zona.','Oferta retirada.',
    '## Suave para los ojos · Hasta dos zonas','Precio: 60 € por 2 sesiones · hasta 2 zonas.',
  ].join('\n')};
  const choose = (raw,state,previousKey,reply) => offerChoice(fields,raw,state,previousKey,reply,'Europe/Madrid');
  const ad = 'brisa-corporal-hasta-dos-zonas';
  const options = choose('¿Tenéis algo para reducir volumen?',null,ad);
  assert.equal(options.state.keys.length,2);
  assert.match(options.reply,/83 €.*179 €/);assert.doesNotMatch(options.reply,/retirada|90 €|60 €/);
  const one = choose('una',null,ad,'Tenemos Luz corporal y Brisa corporal. ¿Prefieres una zona o varias?');
  assert.match(one.reply,/Luz corporal.*83 €/);
  const abdomen = choose('la barriga',null,ad,'Luz corporal tiene tres sesiones. ¿Qué zona te gustaría tratar?');
  assert.equal(abdomen.select,one.select);assert.match(abdomen.reply,/volumen en el abdomen.*Luz corporal/);
  assert.equal(choose('los labios',options.state,ad,'¿Qué zona te gustaría tratar?'),null);
  const together = choose('solo una, en el abdomen',options.state,ad,options.reply);
  assert.equal(together.select,one.select);
  assert.deepEqual(together.state.areas,['abdomen']);
  assert.match(together.reply,/volumen en el abdomen.*horarios/);
  assert.equal(choose('El programa XY 12 para reducir volumen por 179 €',null,ad,options.reply),null);
  const two = choose('el de ocho sesiones',options.state,ad,options.reply);
  assert.match(two.reply,/Brisa corporal.*179 €/);
  const regions = choose('dos zonas',options.state,ad,options.reply);
  const first = choose('la barriga',regions.state,regions.select,regions.reply);
  assert.deepEqual(first.state.areas,['abdomen']);assert.match(first.reply,/otra zona/);
  const both = choose('los muslos',first.state,first.select,first.reply);
  assert.deepEqual(both.state.areas,['abdomen','muslos']);
  const revised = choose('perdón, las caderas',abdomen.state,abdomen.select,abdomen.reply);
  assert.deepEqual(revised.state.areas,['caderas']);
  const {exchangeContext} = require('../../services/leadAssistantConversation.service');
  const selected = {promotionKey:one.select,originPromotionKey:ad,packageChoice:{...abdomen.state,selectedZones:1},subjectArea:'abdomen'};
  const explain = exchangeContext(fields,{type:'dm',text:'¿Por qué me hablas de este programa si el del anuncio era diferente?'},selected,'Europe/Madrid',abdomen.reply);
  assert.equal(explain.offer.key,one.select);assert.equal(explain.changed,false);
  assert.match(explain.choiceReply,/anuncio era de «Brisa corporal».*una zona.*Luz corporal/);
  const returnToAd = exchangeContext(fields,{type:'dm',text:'¿Y cuánto era la del anuncio?'},selected,'Europe/Madrid',abdomen.reply);
  assert.equal(returnToAd.offer.key,ad);assert.equal(returnToAd.offer.recalledOrigin,true);
  const eyes = 'suave-para-los-ojos-hasta-dos-zonas';
  assert.equal(choose('abdomen',{keys:[eyes],key:eyes,count:1,areas:[],goal:null},eyes,'¿Qué zona quieres valorar?'),null);
  assert.equal(choose('2',regions.state,ad,'A las 10:00 o a las 11:00. ¿Cuál prefieres?'),null);
  const otherClinic = {promotions:'## Oferta propia · Reducir volumen localizado\nPrecio: 39 € por 4 citas · 1 zona.'};
  assert.equal(offerChoice(otherClinic,'abdomen',one.state,one.select,one.reply,'Europe/Madrid'),null);
});

test('a first area qualifies the stated goal and an explicit change supersedes it',()=>{
  const {goal} = require('../../services/leadAssistantConversationPolicy.service');
  const history = [{role:'user',text:'¿Tenéis algo para el volumen?'}];
  assert.equal(goal(history,'abdomen').reducing,true);
  history.push({role:'user',text:'abdomen'});
  assert.equal(goal(history,'Quiero aumentar el volumen de los labios').reducing,false);
  assert.equal(goal(history,'No quiero reducir volumen, solo la flacidez').reducing,false);
});

test('asking the price of the first visit keeps the offer to check the calendar actionable', () => {
  const {assessmentQuote}=require('../../services/leadAssistantOfferDiscovery.service');
  const {acceptsOfferedTimes}=require('../../services/leadAssistantDialogue.service');
  const offer={title:'Técnica Ámbar',terms:['Presupuesto tras valoración.'],saleTerms:{valuationText:'La primera visita cuesta 25 €.'}};
  const history=[];
  for(const message of ['precio','¿y la primera visita?','¿y cuánto cuesta la operación?']) {
    const reply=assessmentQuote(offer,message,history);
    assert(acceptsOfferedTimes('sí',reply),reply);
    if(message.includes('visita')) assert.match(reply,/primera visita cuesta 25 €/);
    history.push({role:'user',text:message},{role:'assistant',text:reply});
  }
});

test('a short price question follows the offer and a named extra charge stays a separate question', () => {
  const {assessmentQuote,asksAboutArea}=require('../../services/leadAssistantOfferDiscovery.service');
  const {areaIn}=require('../../services/leadAssistantConversationPolicy.service');
  const offer={title:'Aumento de pecho',terms:['Presupuesto tras valoración.']};
  for (const question of ['¿Me podéis decir cuánto cuesta aproximadamente?','¿Qué precio tiene el aumento?','¿Qué cuesta?', 'Y el importe total de la anestesia']) {
    const answer=assessmentQuote(offer,question);
    if(question.includes('anestesia'))assert.equal(answer,null);
    else assert.match(answer,/presupuesto.*después de la valoración/i);
  }
  const enquiry='¿Y para el pecho qué opciones hay?';
  assert(asksAboutArea(enquiry,areaIn(enquiry)));
  assert(!asksAboutArea('¿Para el pecho hace falta anestesia?',areaIn(enquiry)));
});

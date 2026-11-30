'use strict';
const assert = require('node:assert/strict');
const D = require('sequelize');
const { withIsolatedCampaignMysql } = require('./fixtures/isolated_campaign_mysql.fixture');
const { create: createInbox } = require('../../services/socialInbox.service');
const { create: createAutomation } = require('../../services/socialLeadAutomation.service');
const { classifyInterest } = require('../../services/socialLeadInterestClassification.service');
const { events, eventKey } = require('../../services/socialInboxEvents');

withIsolatedCampaignMysql(async ({ sql, models: db, report }) => {
  db.Sequelize = D;
  // This fixture exercises channel delivery. Opening-hour boundaries have a
  // separate clock-controlled suite and must not depend on when CI runs.
  require('../../services/clinicOpeningHours.service').resolveClinicOpenState = async () => ({
    has_schedule: true, open_now: true, local_time: '15:00',
  });
  const q = sql.getQueryInterface();
  db.Clinica = sql.define(
    'Clinica',
    {
      id_clinica: { type: D.INTEGER, primaryKey: true },
      grupoClinicaId: D.INTEGER,
      nombre_clinica: D.STRING,
      direccion: D.STRING,
      telefono: D.STRING,
      url_web: D.STRING,
      url_ficha_local: D.STRING,
      configuracion: D.JSON,
    },
    { tableName: 'Clinicas', timestamps: false },
  );
  await db.Clinica.sync();
  await q.createTable('Pacientes', { id_paciente: { type: D.INTEGER, primaryKey: true } });
  await db.Clinica.bulkCreate([
    { id_clinica: 41, nombre_clinica: 'Demo A' },
    { id_clinica: 42, nombre_clinica: 'Demo B' },
  ]);
  const models = [
    'CitaPaciente',
    'LeadIntake',
    'LeadContactAttempt',
    'LeadAttributionAudit',
    'Conversation',
    'Message',
    'SocialInboxReceipt',
    'LeadAssistantPublication',
    'LeadAssistantSession',
    'AutomationFlowTemplateV2',
    'FlowExecutionV2',
    'AutomationInboundMessageClaim',
    'JobRequest',
    'Notification',
    'UsuarioClinica',
  ];
  for (const name of models) {
    db[name] = require('../../../models/' + name.toLowerCase())(sql, D.DataTypes);
    await db[name].sync();
  }
  db.LeadContactAttempt.belongsTo(db.LeadIntake, { foreignKey: 'lead_intake_id', as: 'lead' });
  await db.UsuarioClinica.bulkCreate([
    {
      id_clinica: 41,
      id_usuario: 85,
      rol_clinica: 'personaldeclinica',
      subrol_clinica: 'Recepción / Comercial ventas',
      estado_invitacion: 'aceptada',
    },
    {
      id_clinica: 41,
      id_usuario: 86,
      rol_clinica: 'personaldeclinica',
      subrol_clinica: 'Recepción / Comercial ventas',
      estado_invitacion: 'pendiente',
    },
    {
      id_clinica: 42,
      id_usuario: 87,
      rol_clinica: 'personaldeclinica',
      subrol_clinica: 'Recepción / Comercial ventas',
      estado_invitacion: 'aceptada',
    },
  ]);
  await q.addIndex('LeadIntakes', ['external_source', 'external_id'], { unique: true });
  await q.addIndex('FlowExecutionsV2', ['idempotency_key'], { unique: true });
  await q.addIndex('Conversations', ['clinic_id', 'channel', 'social_account_id', 'contact_id'], {
    unique: true,
  });
  const accounts = { 501: 41, 502: 42, 401: 41 };
  const resolve = async (_, { channel, accountId }) =>
    !accounts[accountId]
      ? null
      : {
          clinicId: accounts[accountId],
          channel,
          accountId,
          pageId: accountId === '502' ? '402' : '401',
          appId: '123',
          connectionRef: 'demo',
          enrollmentId: 'demo',
          tenantRef: 'group-test',
        };
  let automation;
  let acceptLiveAutomatically = true;
  const changedThreads = [];
  const scheduler = require.resolve('../../services/jobScheduler.service');
  require.cache[scheduler] = {
    id: scheduler,
    filename: scheduler,
    loaded: true,
    exports: { triggerImmediate: async () => {} },
  };
  const configService = require('../../services/leadAutoReply.service');
  const rule = { action: 'message', text: 'Gracias por solicitar información.' };
  const entries = { instagram_comment: rule, instagram_dm: rule, messenger_dm: { action: 'notify' } };
  const status = await configService.saveConfig({
    actorUserId: 23, clinicId: 41, input: { sources: [], social_entries: entries, active: true },
  });
  assert.equal(status.active, true);
  assert.equal(status.readiness.ready, true);
  const savedEntries = (await configService.getStatus(41)).config.social_entries;
  assert.deepEqual(savedEntries, entries);
  const flow = await db.AutomationFlowTemplateV2.findByPk(status.flow.id);
  assert.equal(flow.trigger_config.social_entries.instagram_comment.inbound_capture_separate, true);
  assert.equal(flow.trigger_config.social_entries.instagram_dm.inbound_capture_separate, true);
  assert.equal(flow.trigger_config.social_entries.messenger_dm.inbound_capture_separate, undefined);
  // An existing installation can have a reply publication from before independent capture.
  await flow.update({trigger_config:{...flow.trigger_config,social_entries:entries}});
  let expectedFlowId = flow.id;
  const at = Math.max(Date.now(), flow.published_at.getTime());
  const dispatch = require('../../services/automationInboundMessage.service');
  const queue = require('../../services/jobRequests.service');
  const runtime = require('../../lib/automation-runtime-stop');
  const jobs = [],
    claims = [],
    posts = [],
    executions = [],
    published = [];
  const assistantContexts = [];
  const provider = {
    receive: async (_,event) => ({
      available: true,
      post: { caption: event.postId === '987654' ? 'Presentamos la nueva promoción de la clínica.' : 'Comenta INFO para que te escribamos por privado' },
    }),
    availability: async () => ({ available: true }),
    send: async (r, kind, recipient, text, attemptId, imageUrl) => {
      posts.push({ kind, recipient, text, attemptId, ...(imageUrl ? {imageUrl} : {}) });
      const commentSender = {'9951':'780','9952':'780','9953':'780','9976':'816','9981':'899'};
      return { available: true, messageId: 'sent-' + attemptId, recipientId: kind === 'dm' ? recipient : commentSender[recipient] || '771' };
    },
  };
  const social = createInbox({
    db,
    provider,
    resolve,
    enqueue: async (j) => jobs.push(j),
    publish: async () => {},
    dispatchInbound: (e) => acceptLiveAutomatically && automation.enqueue(e),
  });
  automation = createAutomation({
    db,
    social,
    resolve,
    dispatch: async (p, { transaction }) => {
      const result = await dispatch.enqueueInboundDispatch(p, { transaction });
      assert.equal(result.claim.metadata.social_template_id, expectedFlowId);
      transaction.afterCommit(() =>
        claims.push({
          id: result.claim.id,
          jobId: result.job.id,
          provider_message_id: result.claim.provider_message_id,
          threadId: result.claim.conversation_id,
        }),
      );
    },
    createExecution: runtime.createExecution,
    enqueueJob: async (job) => {
      await queue.enqueueUniqueJobRequest(job);
      executions.push(job.payload.execution_id);
    },
    classify: classifyInterest,
    analyzeAssistant:async request => {
      assert.equal(request.useCase,'lead_assistant_reply');
      assert.equal(request.requireBroker,true);
      assert(!request.inputText.includes('https://'));
      const context = JSON.parse(request.inputText);
      assistantContexts.push(context);
      const choice = context.promotion?.images?.[0];
      if (!choice) return {reply:'¿Qué tratamiento viste?'};
      await request.beforeDispatch();
      return {reply:'La oferta incluye una visita informativa.',imageId:choice.id};
    },
    checkPatientRestrictions: async () => ({ marketing_opt_out: false }),
    publishLead: ({ lead }) => published.push(lead.id),
    notifyConversation: (clinicId, packet) =>
      changedThreads.push({
        clinicId,
        body: require('../../lib/socket-payload').packetFor('message:refresh', packet).body,
      }),
  });
  const owner = require('../../services/socialLeadAutomation.service');
  owner.start = automation.start;
  owner.run = automation.run;
  const dm = (channel, accountId, id, text, sender = '771', echo = false) => ({
    object: channel === 'messenger' ? 'page' : 'instagram',
    entry: [
      {
        id: accountId,
        messaging: [
          {
            timestamp: at,
            sender: { id: echo ? accountId : sender },
            recipient: { id: echo ? sender : accountId },
            message: { mid: id, text, is_echo: echo },
          },
        ],
      },
    ],
  });
  const comment = {
    object: 'instagram',
    entry: [
      {
        id: '501',
        time: Math.floor(at / 1000),
        changes: [
          {
            field: 'comments',
            value: {
              id: '991',
              from: { id: '771', username: 'luna_test' },
              media: { id: '881' },
              text: 'INFO',
            },
          },
        ],
      },
    ],
  };
  async function receive(body, history = false) {
    const key = eventKey(events(body)[0]);
    await social.accept(body, { appId: '123', namespace: 'dev', history });
    await social.importReceipt(key);
    return key;
  }
  async function begin(index) {
    const pending = claims[index];
    const job = await db.JobRequest.findByPk(pending.jobId);
    assert.equal(job.type, 'automation_inbound_dispatch');
    await dispatch.runInboundDispatchJob(job.payload, job);
    const claim = await db.AutomationInboundMessageClaim.findByPk(pending.id);
    assert.equal(claim.status, 'completed');
    assert.equal(claim.owner_type, 'social_lead_interest');
    return db.FlowExecutionV2.findByPk(claim.owner_reference_id);
  }
  const key = await receive(comment);
  await receive(comment);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].provider_message_id, key);
  const first = await begin(0),
    replay = await begin(0);
  assert.equal(first.id, replay.id);
  const concurrent = await Promise.all([automation.run(first), automation.run(replay)]);
  const result = concurrent.find((row) => row.outcome === 'sent');
  assert.ok(result, 'one concurrent attempt must reach the provider');
  assert.equal(new Set(concurrent.map((row) => row.lead_id)).size, 1);
  assert.equal(posts[0].kind, 'comment');
  assert.equal(posts[0].recipient, '991');
  assert.equal((await automation.run(replay)).outcome, 'sent');
  assert.equal(posts.length, 1);
  const c = await db.Conversation.findByPk(claims[0].threadId);
  assert.equal(c.lead_id, result.lead_id);
  const sent = await db.Message.findAll({ where: { conversation_id: c.id, direction: 'outbound' } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].content, rule.text);
  assert.equal(sent[0].content, posts[0].text);
  assert.equal(sent[0].metadata.execution_id, first.id);
  assert.equal(sent[0].metadata.socialAttempt, posts[0].attemptId);
  assert.equal(sent[0].metadata.outcome, 'sent');
  assert.equal(published.length, 1);
  assert.deepEqual(changedThreads, [
    {
      clinicId: 41,
      body: { id: first.trigger_entity_id, conversation_id: c.id, realtime_refresh: true, metadata: {} },
    },
  ]);
  const lead = await db.LeadIntake.findByPk(c.lead_id);
  assert.equal(lead.telefono, null);
  assert.equal(lead.email, null);
  assert.equal(lead.utm_source, null);
  const attribution = require('../../lib/lead-attribution-view');
  assert.equal(attribution.resolveLeadMarketingOrigin(lead), 'social_inbox');
  assert.equal(attribution.resolveLeadContactMethod(lead), 'instagram_comment');
  assert.equal(lead.external_source, 'quickchat_social');
  assert.equal(lead.nombre, 'luna_test');
  await receive(dm('instagram', '501', 'followup', 'INFO'));
  assert.equal((await automation.run(await begin(1))).lead_id, lead.id);
  assert.equal(await db.LeadIntake.count(), 1);
  await receive(dm('messenger', '401', 'test-messenger', 'INFO'));
  const messengerExecution = await begin(2);
  const notice = await automation.run(messengerExecution);
  assert.equal(notice.attention, true);
  assert.notEqual(notice.lead_id, lead.id);
  assert.equal(posts.length, 2);
  const graph = flow.nodes;
  const engine = require('../../services/flowEngineV2.service');
  const step = (id, context) =>
    engine._processNode(
      graph.find((n) => n.id === id),
      context,
      { execution: messengerExecution },
    );
  let context = messengerExecution.context;
  const triggered = await step('N1', context);
  const routed = await step(triggered.next_node_id, context);
  assert.equal(routed.next_node_id, 'social_interest');
  const captured = await step(routed.next_node_id, context);
  assert.equal(captured.next_node_id, 'social_notify');
  context = { ...context, ...captured.context_patch };
  const notified = await step(captured.next_node_id, context);
  assert.equal(notified.next_node_id, 'N10');
  await step(captured.next_node_id, context);
  const alerts = await db.Notification.findAll({ attributes: ['userId', 'clinicaId', 'data'], raw: true });
  assert.deepEqual(
    alerts.map((row) => [row.userId, row.clinicaId]),
    [[85, 41]],
  );
  assert.equal(alerts[0].data.quickChatConversationId, claims[2].threadId);
  await receive(dm('instagram', '502', 'foreign', 'INFO'));
  await receive(dm('instagram', '501', 'history', 'INFO'), true);
  await receive(dm('instagram', '501', 'echo', 'INFO', '771', true));
  assert.equal(claims.length, 3);
  await receive(dm('instagram', '501', 'stop', 'STOP'));
  await receive(dm('instagram', '501', 'after-stop', 'INFO'));
  // Dispatch the INFO before the worker assigned to the already persisted opt-out.
  const stopped = await automation.run(await begin(4));
  assert.equal(stopped.attention, true);
  assert.equal(stopped.reason, 'marketing_opt_out');
  assert.equal((await automation.run(await begin(3))).reason, 'opt_out');
  assert.equal(posts.length, 2);
  await receive(dm('instagram', '501', 'medical', 'Quiero información de la promo y tengo fiebre.', '773'));
  const review = await automation.run(await begin(5));
  assert.equal(review.attention, true);
  assert.equal(review.lead_id, null);
  await receive(dm('instagram', '501', 'paused', 'INFO', '775'));
  const suspended = await begin(6);
  await flow.update({ is_active: false });
  assert.equal((await automation.run(suspended)).reason, 'social_entry_disabled');
  await receive(dm('instagram', '501', 'paused-stop', 'No me escribas más', '775'));
  const pausedStop = await db.Message.findOne({ where: { 'metadata.providerId': 'paused-stop' } });
  assert.equal(pausedStop.metadata.socialContactOptOut, true);
  assert.equal(claims.length, 7);
  await flow.update({ is_active: true });
  const withdrawnKey = await receive(dm('instagram', '501', 'withdrawn-before-dispatch', 'INFO', '777'));
  const queuedExecution = await begin(7);
  const withdrawn = await db.SocialInboxReceipt.findByPk(withdrawnKey);
  await withdrawn.update({ state: 'withdrawn', event: { ...withdrawn.event, source: 'withdrawal', text: '' } });
  assert.equal((await automation.run(queuedExecution)).reason, 'social_entry_unavailable');
  assert.equal(await db.LeadIntake.count(), 2);
  assert.equal(posts.length, 2);
  const promo = 'C02-03 · Oferta ficticia\nImagen: https://media.example.com/november.png\n\nC04-01 · Perfilado de labios\n88 €';
  const imageId = require('../../services/leadAssistantPromotionImages.service').catalog(promo).get('C02-03')[0].id;
  const pictureThread = await db.Conversation.create({ clinic_id:41, channel:'instagram', social_account_id:'501',
    contact_id:'778', last_inbound_at:new Date(), last_message_at:new Date() });
  const incoming = await db.Message.create({conversation_id:pictureThread.id, direction:'inbound', content:'¿Puedo ver la foto?',
    metadata:{leadAssistantTurn:{templateId:flow.id,publicationVersion:4,executionId:73,promotionKey:'C02-03'}}});
  const expressionContext = [
    '| Tratamiento | Casos | Precio | Servicio de primera cita | Profesional |',
    '| --- | --- | --- | --- | --- |',
    '| Neuromoduladores · Líneas de expresión | Valoración de las líneas de expresión | 55–65 € para 1 zona | Valoración facial | Irene |',
  ].join('\n');
  await db.LeadAssistantPublication.create({clinic_id:41,version:4,approved_at:new Date(),approved_by:7,fields:{tone:'Cercano',context:expressionContext,guardrails:'Derivar cuestiones clínicas',booking:'Solicitar confirmación',promotions:promo}});
  await db.LeadAssistantSession.create({clinic_id:41,conversation_id:pictureThread.id,template_id:flow.id,publication_version:4,
    origin_message_id:incoming.id,origin_input:'instagram_dm',state:'active',updated_at:new Date()});
  const selection = {templateId:flow.id,version:4,executionId:73,messageId:incoming.id,key:'C02-03',id:imageId};
  const command = {selection,actorId:7,attemptId:require('node:crypto').randomUUID()};
  const args = {executionId:73,blockReason:async()=>null};
  const delivered = await social.replyWithPromotionImage(pictureThread,command,args);
  assert.equal(delivered.outcome,'sent'); assert.equal(delivered.message.message_type,'image');
  assert.equal(delivered.message.metadata.promotionImage.url,'https://media.example.com/november.png');
  assert.equal(posts.at(-1).recipient,'778'); assert.equal(posts.at(-1).imageUrl,delivered.message.metadata.promotionImage.url);
  assert.equal((await social.replyWithPromotionImage(pictureThread,command,args)).outcome,'sent');
  assert.equal(posts.length,3);
  const closed = { ...command, attemptId:require('node:crypto').randomUUID() };
  await pictureThread.update({last_inbound_at:new Date(Date.now()-25*3600000)});
  assert.equal((await social.replyWithPromotionImage(pictureThread,closed,args)).reason,'dm_window_closed');
  assert.equal(posts.length,3);

  const configured = await configService.saveConfig({clinicId:41,actorUserId:1,input:{active:true,sources:[],
    schedule_scope:'all_days',social_entries:{instagram_comment:{action:'assistant',version:4,audience:'leads',origins:['meta_ads']},instagram_dm:{action:'assistant',version:4,audience:'leads',origins:['social_inbox','meta_ads']},whatsapp_dm:{action:'assistant',version:4,audience:'leads',origins:['google_ads']}}}});
  const activeAssistant = await db.AutomationFlowTemplateV2.findByPk(configured.flow.id);
  assert.deepEqual(activeAssistant.trigger_config.social_entries.whatsapp_dm.origins, ['google_ads']);
  const sourceCheck = require('../../services/leadAssistantOrigin.service');
  assert.equal(sourceCheck.validOrigins(['unrecognised']), false);
  assert.equal(sourceCheck.validOrigins([]), false);
  const filter = { origins: ['meta_ads'] };
  assert.equal(await sourceCheck.acceptsOrigin(db, filter, pictureThread, { channel: 'instagram', ad: {} }), true);
  assert.equal(await sourceCheck.acceptsOrigin(db, filter, pictureThread, { channel: 'instagram' }), false);
  assert.equal(await sourceCheck.acceptsOrigin(db, {}, pictureThread, { channel: 'instagram' }), true);

  expectedFlowId = activeAssistant.id;
  assert(activeAssistant.nodes.some(node=>node.type === 'action/attend_with_lead_assistant'));
  const message = dm('instagram','501','assistant-asks-photo','¿Me pasas la foto de la promoción C02-03?','779');
  message.entry[0].messaging[0].timestamp = Math.max(Date.now(),activeAssistant.published_at.getTime());
  const nextClaim = claims.length;
  await receive(message);
  const assistantExecution = await begin(nextClaim);
  const invoke = await automation.run(assistantExecution);
  assert.equal(invoke.invoke_assistant,true);
  const processingEvents = [];
  const realtime = require('../../services/socket.service');
  const getIO = realtime.getIO;
  realtime.getIO = () => ({ to: room => ({ emit: (event, payload) => {
    if (event === 'conversation:updated' && payload.lead_assistant_processing_message_id) {
      assert.equal(room, 'clinic:41');
      processingEvents.push(require('../../lib/socket-payload').packetFor(event, payload).body);
    }
  } }) });
  let response;
  try {
    response = await automation.run(assistantExecution,true);
  } finally {
    realtime.getIO = getIO;
  }
  const inbound = await db.Message.findByPk(assistantExecution.trigger_entity_id);
  assert.equal(processingEvents.length, 2);
  assert.equal(processingEvents[0].id, String(inbound.conversation_id));
  assert.equal(processingEvents[0].lead_assistant_processing_message_id, inbound.id);
  assert.ok(processingEvents[0].lead_assistant_processing_until > Date.now());
  assert.equal(processingEvents[1].lead_assistant_processing_until, 0);
  assert.equal(inbound.metadata.leadAssistantTurn.processingUntil, undefined);
  assert.equal(response.outcome,'sent', JSON.stringify(response));
  assert.equal(response.image,'sent', JSON.stringify(response));
  assert.match(posts.at(-2).text,/asistente de IA de Demo A/);
  assert.equal(posts.at(-1).imageUrl,'https://media.example.com/november.png');
  assert.equal(posts.at(-1).recipient,'779');
  const sentCount = posts.length;
  await automation.run(assistantExecution,true);
  assert.equal(posts.length,sentCount);
  // A person can react to different advertisements inside a single Instagram conversation.
  const adComment = (id, postId, adId, title, sender = '780') => ({
    object:'instagram', entry:[{id:'501',time:Math.ceil(Date.now()/1000),changes:[{field:'comments',value:{
      id, from:{id:sender,username:'qa_dos_anuncios'}, media:{id:postId,ad_id:adId,...(title ? {ad_title:title} : {})}, text:'INFO',
    }}]}],
  });
  async function answerAd(body) {
    if (body.entry[0].messaging) body.entry[0].messaging[0].timestamp = Math.max(Date.now(),activeAssistant.published_at.getTime());
    const claimIndex = claims.length;
    const key = await receive(body);
    const execution = await begin(claimIndex);
    await automation.run(execution);
    const result = await automation.run(execution,true);
    assert.equal(result.outcome,'sent',JSON.stringify(result));
    const event = await social.readEntry(key,41);
    return { message:await db.Message.findByPk(event.messageId), execution, result };
  }
  // Exercise the actual V2 wait and transport. Only the clock on the isolated
  // fixture is advanced; no channel credentials or real recipients are involved.
  const assistantNode = activeAssistant.nodes.find(n => n.type === 'action/attend_with_lead_assistant');
  async function newReminder(sender,suffix) {
    await answerAd(dm('instagram','501','start-'+suffix,'INFO',sender));
    const turn = await answerAd(dm('instagram','501','reminder-'+suffix,'¿Cuánto cuesta C02-03?',sender));
    const node = () => engine._processNode(assistantNode,turn.execution.context,{execution:turn.execution});
    const waiting = await node();
    assert.equal(waiting.kind,'waiting');
    assert.equal(waiting.waiting_meta.resume_mode,'retry_current_node');
    assert(Math.abs(+waiting.wait_until-Date.now()-3600000)<10000);
    const meta = turn.message.metadata;
    const reminder = meta.leadAssistantTurn.reminder;
    await turn.message.update({metadata:{...meta,leadAssistantTurn:{...meta.leadAssistantTurn,
      reminder:{...reminder,dueAt:new Date(Date.now()-1000).toISOString()}}}});
    return {node,turn};
  }
  const idle = await newReminder('812','once');
  const beforeReminder = posts.length;
  const sentReminder = await idle.node();
  assert.equal(sentReminder.kind,'success');
  assert.equal(sentReminder.output.outcome,'sent');
  assert.match(posts.at(-1).text,/mire horarios.*valoración/);
  await idle.node();
  assert.equal(posts.length,beforeReminder+1);
  const noSecond = await answerAd(dm('instagram','501','after-nudge','¿Cuánto cuesta C02-03?','812'));
  assert.equal(noSecond.result.remindAt,undefined);
  const superseded = await newReminder('813','interrupted');
  await answerAd(dm('instagram','501','new-question','Tengo otra pregunta','813'));
  const atNew = posts.length;
  assert.equal((await superseded.node()).kind,'success');
  assert.equal(posts.length,atNew);
  const human = await newReminder('814','takeover');
  await db.LeadAssistantSession.update({state:'operator'},{where:{conversation_id:human.turn.message.conversation_id}});
  const atHuman = posts.length;
  await human.node();
  assert.equal(posts.length,atHuman);
  const shut = await newReminder('815','closed');
  await db.Conversation.update({last_inbound_at:new Date(Date.now()-25*3600000)},{where:{id:shut.turn.message.conversation_id}});
  const atClosed = posts.length;
  assert.equal((await shut.node()).output.reason,'dm_window_closed');
  assert.equal(posts.length,atClosed);
  const earlierLead = await db.LeadIntake.create({clinica_id:41,source:'web',status_lead:'nuevo'});
  const returningThread = await db.Conversation.create({clinic_id:41,channel:'instagram',social_account_id:'501',contact_id:'780',lead_id:earlierLead.id});
  const fromKnown = await answerAd(adComment('9951','980','88101','C02-03'));
  assert.equal(fromKnown.message.metadata.leadAssistantTurn.promotionKey,'C02-03');
  assert.equal(assistantContexts.at(-1).promotion.title,'Oferta ficticia');
  const dmRule = activeAssistant.trigger_config.social_entries.instagram_dm;
  const laterDm = {channel:'instagram',type:'dm',accountId:'501',senderId:'780',messageId:fromKnown.message.id+10000};
  const follows = (rule=dmRule, entry=laterDm, flow=activeAssistant.id) =>
    sourceCheck.acceptsOrigin(db,rule,returningThread,entry,undefined,flow);
  assert(await follows());
  assert.equal(await follows(dmRule,laterDm,activeAssistant.id+1),false);
  assert.equal(await follows({...dmRule,version:dmRule.version+1}),false);
  assert.equal(await follows({...dmRule,origins:['google_ads']}),false);
  assert.equal(await follows(dmRule,{...laterDm,senderId:'999'}),false);
  const privateReply = await db.Message.findOne({where:{conversation_id:returningThread.id,direction:'outbound',
    'metadata.socialAttempt':fromKnown.message.metadata.privateAttempt}});
  assert(await follows(dmRule,{...laterDm,replyTo:privateReply.metadata.providerId}));
  assert.equal(await follows(dmRule,{...laterDm,replyTo:'quoted-other-thread'}),false);
  const activeSession = await db.LeadAssistantSession.findByPk(returningThread.id);
  await activeSession.update({state:'operator'});
  assert.equal(await follows(),false);
  await activeSession.update({state:'active'});
  await privateReply.update({status:'sending'});
  assert.equal(await follows(),false);
  await privateReply.update({status:'sent'});
  const seenBefore = assistantContexts.length;
  const unknown = await answerAd(adComment('9952','981','88102',null));
  assert.equal(unknown.message.metadata.leadAssistantTurn.promotionKey,null,'An unidentified new ad must not inherit the old price or photo');
  assert.equal(assistantContexts.length,seenBefore,'INFO on an unidentified ad asks for the treatment without calling the model');
  const clarification = posts.at(-1);
  assert.equal(clarification.recipient,'9952');
  assert.match(clarification.text,/qu[ée] (?:promoci[oó]n|tratamiento)/i);
  assert.doesNotMatch(clarification.text,/https:|C02-03/);
  const dmTurn = await answerAd(dm('instagram','501','topic-reply-980','¿Qué incluye?','780'));
  const dmReply = await db.Message.findOne({where:{conversation_id:returningThread.id,direction:'outbound',
    'metadata.execution_id':dmTurn.execution.id}});
  assert(await follows(dmRule,{...laterDm,replyTo:dmReply.metadata.providerId}));
  assert.equal(assistantContexts.at(-1).promotion,null);
  assert(!assistantContexts.at(-1).commercialHistory.some(turn=>turn.text.includes('visita informativa')));
  const clarified = await answerAd(dm('instagram','501','topic-clarified-980','Es la C02-03','780'));
  assert.equal(clarified.message.metadata.leadAssistantTurn.promotionKey,'C02-03');
  const samePost = await answerAd(adComment('9953','981','88102',null));
  assert.equal(samePost.message.metadata.leadAssistantTurn.promotionKey,'C02-03');
  const deliveries = posts.length;
  await automation.run(samePost.execution,true);
  assert.equal(posts.length,deliveries);
  assert.equal((await returningThread.reload()).lead_id,earlierLead.id);
  assert.equal((await earlierLead.reload()).source,'web');
  const organic = adComment('9975','982',null,null);
  delete organic.entry[0].changes[0].value.media.ad_id;
  const beforeOrganic = claims.length;
  await receive(organic);
  const organicDm = dm('instagram','501','separate-organic-dm','INFO','780');
  organicDm.entry[0].messaging[0].timestamp = Math.max(Date.now(),activeAssistant.published_at.getTime());
  await receive(organicDm);
  assert.equal(claims.length,beforeOrganic,'A newer organic comment ends the earlier paid context.');

  const lipAd = await answerAd(adComment('9976','983','88103','C04-01','816'));
  assert.equal(lipAd.message.metadata.leadAssistantTurn.originPromotionKey,'C04-01');
  const askedForEyes = await answerAd(dm('instagram','501','expression-promo','teneis alguna promo apr apatas de gallo?','816'));
  assert.equal(askedForEyes.message.metadata.leadAssistantTurn.promotionKey,null);
  assert.match(posts.at(-1).text,/patas de gallo/);
  assert.doesNotMatch(posts.at(-1).text,/88 €|labios/);
  const expressionPrice = await answerAd(dm('instagram','501','expression-price','qué tratamiento usais y que precio tienen?','816'));
  assert.equal(expressionPrice.message.metadata.leadAssistantTurn.originPromotionKey,'C04-01');
  assert.equal(expressionPrice.message.metadata.leadAssistantTurn.promotionKey,null);
  assert.match(posts.at(-1).text,/neuromoduladores.*55–65 € para una zona/);
  const returnToLipAd = await answerAd(dm('instagram','501','ad-price','¿Y cuánto cuesta la del anuncio?','816'));
  assert.equal(returnToLipAd.message.metadata.leadAssistantTurn.promotionKey,'C04-01');
  assert.match(posts.at(-1).text,/88 €/);

  const whatsappApi = require('../../services/leadAssistantWhatsapp.service');
  const inboundWhatsapp = await db.Conversation.create({clinic_id:41,channel:'whatsapp',contact_id:'+34600000041'});
  const waMessage = await db.Message.create({conversation_id:inboundWhatsapp.id,direction:'inbound',message_type:'text',
    content:'¿Me pasas la foto de la promoción C02-03?',status:'sent',sent_at:new Date(),metadata:{wamid:'wamid.FICTICIO',phoneId:'10041',provider_sent_at:new Date().toISOString()}});
  const waClaim = await db.AutomationInboundMessageClaim.create({clinic_id:41,conversation_id:inboundWhatsapp.id,message_id:waMessage.id,
    channel:'whatsapp',claim_key:'whatsapp:wamid.FICTICIO',provider_message_id:'wamid.FICTICIO'});
  const waConfig = {phoneNumberId:'10041',authorizedBroker:{sendEnabled:true}};
  const waPosts = [];
  const waAssistant = whatsappApi.create({db,createExecution:runtime.createExecution,enqueueJob:async()=>{},refresh:()=>{},
    resolveRoute:async(c,number)=>c.id===inboundWhatsapp.id && number===waConfig.phoneNumberId ? waConfig : null,
    restrictions:async()=>({}),analyze:async request=>{
      await request.beforeDispatch();
      assert(!request.inputText.includes('https://'));
      return {reply:'Aquí tienes la foto de la promoción.',imageId:JSON.parse(request.inputText).promotion.images[0].id};
    },send:async payload=>{
      assert.equal(payload.useTemplate,false);
      assert.equal(payload.to,inboundWhatsapp.contact_id);
      assert.equal(payload.image.link,'https://media.example.com/november.png');
      assert.match(payload.body,/asistente de IA de Demo A/);
      const message = await db.Message.findByPk(payload.healthContext.messageId);
      const intent = {replyWindowEndsAt:payload.healthContext.replyWindowEndsAt,message:{to:payload.to,type:'image',image:{...payload.image,caption:payload.body}}};
      const authorize = (copy,binding={phoneId:'10041'})=>whatsappApi.authorizeDelivery(db,{message,conversation:inboundWhatsapp,intent:copy,selectedBinding:binding});
      assert(await authorize(intent));
      assert.equal(await authorize({...intent,message:{...intent.message,to:'+34600000099'}}),false);
      assert.equal(await authorize({...intent,message:{...intent.message,image:{...intent.message.image,link:'https://media.example.com/otro.png'}}}),false);
      assert.equal(await authorize(intent,{phoneId:'1234'}),false);
      waPosts.push(payload);return {messages:[{id:'wamid.FICTICIO.foto'}]};
    }});
  const input = {claim:waClaim,message:waMessage,conversation:inboundWhatsapp};
  assert.equal(await waAssistant.start(input), null);
  const webLead = await db.LeadIntake.create({ clinica_id:41, source:'web', gclid:'ficticio', status_lead:'nuevo' });
  await inboundWhatsapp.update({ lead_id: webLead.id });
  const initiated = await waAssistant.start(input);
  assert(initiated?.execution_id);
  assert.equal((await waAssistant.start(input)).execution_id,initiated.execution_id);
  const waExecution = await db.FlowExecutionV2.findByPk(initiated.execution_id);
  const deliveredPhoto = await waAssistant.run(waExecution);
  assert.equal(deliveredPhoto.outcome,'sent',JSON.stringify(deliveredPhoto));
  assert.equal((await waAssistant.run(waExecution)).outcome,'sent');
  assert.equal(waPosts.length,1);
  await waMessage.update({metadata:{...waMessage.metadata,provider_sent_at:new Date(Date.now()-24*3600000).toISOString()}});
  assert.equal(await waAssistant.start(input),null);
  assert.equal((await waAssistant.run(waExecution)).reason,'whatsapp_entry_unavailable');
  assert.equal(waPosts.length,1);
  const pendingInput = dm('instagram', '501', 'pending-prior-activation', 'INFO', '880');
  acceptLiveAutomatically = false;
  const pendingKey = await receive(pendingInput);
  acceptLiveAutomatically = true;
  const pendingEntry = await social.readEntry(pendingKey, 41);
  const pendingThread = await db.Conversation.findByPk(pendingEntry.conversationId);
  const pendingLead = await db.LeadIntake.create({ clinica_id: 41, status_lead: 'nuevo' });
  await pendingThread.update({ lead_id: pendingLead.id });
  const pendingMessage = await db.Message.findByPk(pendingEntry.messageId);
  await pendingMessage.update({metadata: {...pendingMessage.metadata, inboundLeadCapture:{
    decision:{kind:'interest',privateRequested:true}, leadId:pendingLead.id,
  }}});
  await activeAssistant.update({published_at: new Date(Date.now()+1000), trigger_config:{
    ...activeAssistant.trigger_config, response_scope:'commercial', social_entries:{
      instagram_dm:{action:'message',text:'Respuesta preparada de prueba.'},
    },
  }});
  assert.equal((await automation.pendingCandidate(pendingThread,activeAssistant.id))?.key,pendingKey);
  assert.equal(await automation.startPending({lead:pendingLead,key:pendingKey}),null);
  const pendingJob = await db.JobRequest.create({type:'lead_auto_reply_backfill',requested_by:1,requested_by_role:'user',
    status:'running',payload:{clinic_id:41,flow_id:activeAssistant.id,lead_ids:[pendingLead.id],social_replies:{[pendingLead.id]:pendingKey}}});
  const pendingRun = await automation.startPending({lead:pendingLead,key:pendingKey,batchId:pendingJob.id});
  assert(pendingRun?.execution_id);
  const pendingExecution = await db.FlowExecutionV2.findByPk(pendingRun.execution_id);
  await pendingExecution.update({status:'running'});
  const beforePending = posts.length;
  assert.equal((await automation.run(pendingExecution)).outcome,'sent');
  assert.equal(posts.at(-1).recipient,'880');
  await automation.run(pendingExecution);
  assert.equal(posts.length,beforePending+1);
  assert.equal(await automation.pendingCandidate(pendingThread,activeAssistant.id),null);
  // An ordinary price question on an organic post enters the published flow, even when the post has no CTA.
  const organicOffer = adComment('9981','987654',null,null,'899');
  const commentValue = organicOffer.entry[0].changes[0].value;
  delete commentValue.media.ad_id;
  commentValue.text = '¿Precio?';
  await activeAssistant.update({published_at:new Date(Date.now()-1000),trigger_config:{
    ...activeAssistant.trigger_config,social_entries:{instagram_comment:{action:'message',text:'Te contestamos por privado.'}},
  }});
  const index = claims.length;
  const priorPosts = posts.length;
  const organicKey = await receive(organicOffer);
  const organicEvent = await social.readEntry(organicKey,41);
  const organicMessage = await db.Message.findByPk(organicEvent.messageId);
  assert.doesNotMatch(organicEvent.post.caption,/comenta/i);
  const organicLead = await db.LeadIntake.create({clinica_id:41,status_lead:'nuevo'});
  await db.Conversation.update({lead_id:organicLead.id},{where:{id:organicEvent.conversationId,clinic_id:41}});
  await organicMessage.update({metadata:{...organicMessage.metadata,inboundLeadCapture:{
    leadId:organicLead.id,decision:{kind:'interest',privateRequested:false},
  }}});
  const priceExecution = await begin(index);
  const organicResult = await automation.run(priceExecution);
  assert.equal(organicResult.outcome,'sent',JSON.stringify(organicResult));
  assert.equal(posts.at(-1).recipient,'9981');
  await automation.run(priceExecution);
  assert.equal(posts.length,priorPosts+1);
  report.assertions = [
    'Cleo publishes scoped start and finish for its real response, and the persisted indicator clears after processing.',
    'Instagram pendiente anterior a la activación requiere una selección explícita del operador. Una sola respuesta en la misma conversación.',
    'Un lead previo sigue por DM tras el privado acreditado del anuncio y conserva su origen. Una publicación posterior, otra regla o un privado pendiente impiden heredar ese origen.',
    'Un segundo anuncio sin tratamiento solicita aclaración, separa los datos de la oferta anterior y conserva la aclaración del DM en el mismo anuncio.',
    'Filtro de origen por canal aplicado antes de ejecutar y enviar, con atribución de Leads o de anuncio Meta y reglas anteriores sin filtro.',
    'WhatsApp atiende una entrada con una foto y pie sin plantilla. Misma ejecución, conversación, número, foto aprobada y plazo de 24 h.',
    'Entrada → selector V2 → asistente simulado → respuesta e imagen indicada por la clínica en el mismo DM',
    'Foto de la promoción aprobada en el DM, control de ventana y deduplicación del envío',
    'Saved social-only clinic configuration → persisted V2 graph',
    'Live comment → scoped lead and one private reply',
    'duplicate webhook and worker',
    'DM continuation reuses lead',
    'Messenger team notification',
    'history and echoes excluded',
    'clinic isolation',
    'opt-out before classification and while paused, withdrawn DM, and clinical review',
    'pause before execution',
  ];
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

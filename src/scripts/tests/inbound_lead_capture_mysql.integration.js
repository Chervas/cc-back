'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const D = require('sequelize');
const { withIsolatedCampaignMysql } = require('./fixtures/isolated_campaign_mysql.fixture');

withIsolatedCampaignMysql(async ({ sql, models: db, report }) => {
  const config = require('../../services/inboundLeadCaptureConfig.service');
  const { create } = require('../../services/inboundLeadCapture.service');
  const { eventKey } = require('../../services/socialInboxEvents');
  db.Sequelize = D;
  db.Clinica = sql.define(
    'Clinica',
    { id_clinica: { type: D.INTEGER, primaryKey: true }, grupoClinicaId: D.INTEGER, nombre_clinica: D.STRING,
      estado_clinica: { type: D.BOOLEAN, defaultValue: true } },
    { tableName: 'Clinicas', timestamps: false },
  );
  await db.Clinica.sync();
  db.Paciente = sql.define(
    'Paciente',
    {
      id_paciente: { type: D.INTEGER, primaryKey: true },
      clinica_id: D.INTEGER,
      nombre: D.STRING,
      apellidos: D.STRING,
      telefono_movil: D.STRING,
      telefono_secundario: D.STRING,
      email: D.STRING,
    },
    { tableName: 'Pacientes' },
  );
  db.PacienteClinica = sql.define(
    'PacienteClinica',
    { paciente_id: D.INTEGER, clinica_id: D.INTEGER },
    { tableName: 'PacienteClinicas' },
  );
  db.Paciente.hasMany(db.PacienteClinica, { as: 'clinicasVinculadas', foreignKey: 'paciente_id' });
  await db.Paciente.sync();
  await db.PacienteClinica.sync();
  await db.Clinica.bulkCreate([{ id_clinica: 41 }, { id_clinica: 42 }]);
  for (const name of [
    'AutomationFlowTemplateV2',
    'FlowExecutionV2',
    'FlowExecutionLogV2',
    'JobRequest',
    'LeadIntake',
    'FormSubmissionEvent',
    'CitaPaciente',
    'LeadAssistantSession',
    'LeadAttributionAudit',
    'Conversation',
    'Message',
    'AutomationInboundMessageClaim',
    'SocialInboxReceipt',
    'WhatsAppWebOrigin',
    'CampaignWorkspaceSetting',
  ]) {
    db[name] = require('../../../models/' + name.toLowerCase())(sql, D.DataTypes);
    await db[name].sync();
  }
  db.PatientDirectionAssignment = require('../../../models/PatientDirectionAssignment')(sql, D.DataTypes);
  await db.PatientDirectionAssignment.sync();
  db.FlowExecutionV2.associate(db);
  db.LeadAttributionAudit.associate(db);
  db.FormSubmissionEvent.associate(db);
  db.MarketingCompetitionHeatmapCache = require('../../../models/marketingcompetitionheatmapcache')(
    sql,
    D.DataTypes,
  );
  db.MarketingPatientList = sql.define('MarketingPatientList', {
    clinica_id: D.INTEGER,
    objective_id: D.STRING,
    name: D.STRING,
    criteria: D.JSON,
  });
  db.MarketingPatientListItem = sql.define('MarketingPatientListItem', {
    list_id: D.INTEGER,
    clinica_id: D.INTEGER,
    phone: D.STRING,
      paciente_id: D.INTEGER,
    name: D.STRING,
  });
  await db.MarketingPatientList.sync();
  await db.MarketingPatientListItem.sync();
  const qi = sql.getQueryInterface();
  await qi.addIndex('FlowExecutionsV2', ['idempotency_key'], { unique: true });
  await qi.addIndex('LeadIntakes', ['external_source', 'external_id'], { unique: true });
  const old = await config.current(db, 41, 'whatsapp');
  assert.equal(config.status('whatsapp', old).active, false);
  const [first, same] = await Promise.all([
    config.save(db, 41, 'whatsapp', 11, true),
    config.save(db, 41, 'whatsapp', 11, true),
  ]);
  assert.equal(first.template_id, same.template_id);
  assert.ok(first.public_id);
  assert.equal(first.version, 1);
  assert.equal(await config.current(db, 42, 'whatsapp'), null);
  assert.equal(await config.current(db, 41, 'social'), null);
  const flow = await db.AutomationFlowTemplateV2.findByPk(first.template_id);
  const originalStart = Date.parse(flow.trigger_config.effective_from);
  const since = new Date(Date.now() - 3600000).toISOString();
  await flow.update({ trigger_config: { ...flow.trigger_config, effective_from: since } });
  const timestamp = Date.now() - 1000,
    route = {
      clinicId: 41,
      channel: 'instagram',
      accountId: '501',
      pageId: '600',
      appId: '123',
      connectionRef: 'x',
      enrollmentId: 'y',
      tenantRef: 'clinic:41',
    };
  process.env.JOB_RUNTIME_NAMESPACE = 'dev';
  const scheduler = require.resolve('../../services/jobScheduler.service');
  require.cache[scheduler] = {
    id: scheduler,
    filename: scheduler,
    loaded: true,
    exports: { triggerImmediate: async () => {} },
  };
  const queue = require('../../services/jobRequests.service');
  const socialEntries = new Map(),
    jobs = new Set(),
    published = [], reactivated = [];
  let classified = 0;
  const announcedPage = 'https://clinic.example/ads/ficha?oferta=primera';
  const webCampaign = { provider: 'google_ads', account_id: '5369171649', campaign_id: '100', id: 'google_ads:5369171649:100',
    assigned: true, clinicId: 41, destination: 'web', destinationComplete: true, urls: [announcedPage] };
  const secondCampaign = { ...webCampaign, campaign_id: '101', id: 'google_ads:5369171649:101' };
  const capture = create({
    db,
    readSocial: async (key) => socialEntries.get(key),
    resolveRoute: async (_, event) => ({ ...route, channel: event.channel }),
    createExecution: (row) => db.FlowExecutionV2.create(row),
    enqueueJob: async (input) => {
      jobs.add(input.dedupeScope);
      return queue.enqueueUniqueJobRequest(input);
    },
    resolveDirectOwner: async () => 44,
    resolveWebReceipt: args => require('../../services/campaignWorkspaceWhatsappReception.service').resolveWebWhatsappReception({
      ...args, loadInventory: async () => ({ campaigns: [webCampaign, secondCampaign] }),
      resolveWeb: async () => ({ record: { domains: ['clinic.example'] } }),
    }),
    publishLead: async (e) => published.push(e.lead.id),
    notifyReactivatedLead: (lead, followupId) => reactivated.push({ leadId: lead.id, followupId }),
    restrictions: async () => ({}),
    classify: async (entry) => {
      classified++;
      if (entry.type === 'comment') return require('../../services/socialLeadInterestClassification.service').classifyInterest(entry);
      return { kind: entry.text === 'INFO' ? 'interest' : 'ignore', privateRequested: false };
    },
  });
  require('../../services/inboundLeadCapture.service').run = capture.run;
  async function engine(input) {
    const enqueued = await capture.enqueue(input);
    assert.equal(enqueued.pending, true);
    const job = await db.JobRequest.findOne({
      where: { type: 'automations_v2_execute', 'payload.execution_id': enqueued.execution_id },
    });
    assert.ok(job);
    const claimed = await queue.claimJobById(job.id);
    assert.ok(claimed);
    const result = await require('../../services/jobExecutor.service').runJob(claimed);
    assert.equal(result.status, 'completed', result.error?.stack || JSON.stringify(result));
    const execution = await db.FlowExecutionV2.findByPk(enqueued.execution_id);
    assert.equal(execution.status, 'completed', execution.last_error);
    assert.equal(execution.context.outputs.N1.trigger_type, 'message_received');
    assert.equal(
      execution.context.outputs.N2.leadId,
      (await input.message.reload()).metadata.inboundLeadCapture.leadId,
    );
    const logs = await db.FlowExecutionLogV2.findAll({
      where: { flow_execution_id: execution.id },
      order: [['id', 'ASC']],
    });
    assert.deepEqual(
      logs.map((row) => [row.node_id, row.status]),
      [
        ['N1', 'success'],
        ['N2', 'success'],
        ['N3', 'success'],
      ],
    );
    let listing;
    await require('../../controllers/automationsV2.controller').listExecutions(
      {
        userData: { userId: 1 },
        query: { clinic_id: '41', template_version_id: String(execution.template_version_id) },
      },
      {
        json: (value) => {
          listing = value;
        },
        status(code) {
          throw Error('listing_http_' + code);
        },
      },
    );
    assert(listing.data.some((row) => row.id === execution.id));
    return { result: execution.context.outputs.N2, execution };
  }
  async function contact(channel, contactId) {
    return db.Conversation.create({
      clinic_id: 41,
      channel,
      contact_id: contactId,
      ...(channel !== 'whatsapp' ? { social_account_id: '501' } : {}),
    });
  }
  let n = 0;
  async function inbound(thread, content, extra = {}, dispatchSocial = false) {
    n++;
    const wa = thread.channel === 'whatsapp',
      mid = wa ? 'wamid.fixture' + n : 'social-mid-' + n;
    const entry = {
      source: 'new',
      echo: false,
      type: 'dm',
      at: new Date(timestamp).toISOString(),
      senderId: thread.contact_id,
      accountId: '501',
      channel: thread.channel,
      eventId: mid,
      text: content,
      ...(!wa ? extra : {}),
    };
    const metadata = wa
      ? {
          wamid: mid,
          phone_number_id: '501',
          waba_id: '801',
          provider_type: 'text',
          provider_sent_at: new Date(timestamp).toISOString(),
          ...extra,
        }
      : { providerId: mid, social: entry };
    const m = await db.Message.create({
      conversation_id: thread.id,
      direction: 'inbound',
      message_type: 'text',
      content,
      metadata,
      sent_at: new Date(timestamp),
    });
    const pk = wa ? mid : eventKey(entry);
    let dispatchJob;
    let claim = dispatchSocial
      ? null
      : await db.AutomationInboundMessageClaim.create({
          claim_key: pk,
          message_id: m.id,
          conversation_id: thread.id,
          channel: thread.channel,
          clinic_id: 41,
          provider_message_id: pk,
        });
    if (!wa) {
      Object.assign(entry, { messageId: m.id, conversationId: thread.id, clinicId: 41 });
      socialEntries.set(pk, entry);
      await db.SocialInboxReceipt.create({
        key: pk,
        event: entry,
        route: { ...route, channel: entry.channel },
        message_id: m.id,
        state: 'persisted',
      });
      if (dispatchSocial) {
        const module = require('../../services/socialLeadAutomation.service');
        const dispatch = require('../../services/automationInboundMessage.service');
        const workflow = module.create({
          db,
          social: { readEntry: async (key) => socialEntries.get(key) },
          resolve: async () => route,
          dispatch: async (payload, options) => {
            const out = await dispatch.enqueueInboundDispatch(payload, options);
            claim = out.claim;
            dispatchJob = out.job;
          },
        });
        module.start = workflow.start;
        require('../../services/inboundLeadCapture.service').enqueueSocial = capture.enqueue;
        await db.sequelize.transaction((transaction) =>
          workflow.enqueue({ entry, receiptKey: pk, conversation: thread, message: m, transaction }),
        );
      }
    }
    return { claim, message: m, conversation: thread, dispatchJob };
  }
  async function perform(input) {
    const e = await capture.enqueue(input);
    assert.equal(e.pending, true);
    const execution = await db.FlowExecutionV2.findByPk(e.execution_id);
    const result = await capture.run(execution);
    await execution.update({ status: 'completed' });
    return { result, execution };
  }
  const plain = await contact('whatsapp', '34600000041');
  const older = await inbound(plain, 'INFO', {
    provider_sent_at: new Date(Date.parse(since) - 1000).toISOString(),
  });
  assert.equal((await capture.enqueue(older)).pending, false);
  const recovered = await inbound(plain, 'INFO', { historical: true });
  assert.equal((await capture.enqueue(recovered)).pending, false);
  const original = await inbound(plain, 'INFO', {whatsapp_identity: {
    bsuid:'ES.Fixture123', phone:plain.contact_id, businessId:'901', profileObserved:true, displayName:'Perfil de prueba',
  }});
  const [one, two] = await Promise.all([capture.enqueue(original), capture.enqueue(original)]);
  assert.equal(one.execution_id, two.execution_id);
  const execution = await db.FlowExecutionV2.findByPk(one.execution_id);
  const parallel = await Promise.all([capture.run(execution), capture.run(execution)]);
  const winner = parallel.find((row) => row.leadId);
  assert.ok(winner);
  assert.equal((await db.LeadIntake.findByPk(winner.leadId)).nombre, 'Perfil de prueba');
  assert(parallel.every((row) => row.pending || row.leadId === winner.leadId));
  await execution.update({ status: 'completed' });
  assert.equal((await capture.enqueue(original)).lead_id, winner.leadId);
  const second = await perform(await inbound(await plain.reload(), '¿Tenéis promociones?'));
  assert.equal(second.result.leadId, winner.leadId);
  const before = await db.LeadIntake.count();
  await perform(await inbound(await contact('whatsapp', '34600000043'), 'STOP'));
  assert.equal(await db.LeadIntake.count(), before);
  const followUp = await perform(await inbound(await contact('whatsapp', '34600000049'), 'No he notado ningún cambio después de mi sesión'));
  assert.equal(followUp.result.reason, 'post_treatment_follow_up');
  assert.equal(followUp.result.outcome, 'discarded');
  assert.equal(await db.LeadIntake.count(), before);
  const schedulingPatient = await contact('whatsapp', '34600000819');
  await db.Paciente.create({id_paciente:819,clinica_id:41});
  await schedulingPatient.update({patient_id:819});
  const start = new Date(Date.now() + 86400000);
  await db.CitaPaciente.create({clinica_id:41,paciente_id:819,inicio:start,fin:new Date(+start+900000),estado:'info_enviada'});
  const beforeAppointmentQuestion = classified;
  const changing = await perform(await inbound(schedulingPatient,'El miércoles finalmente tengo que trabajar, ¿tendríais algún hueco jueves o viernes?'));
  assert.equal(changing.result.reason,'appointment_management');
  assert.equal(changing.result.outcome,'discarded');
  assert.equal(await db.LeadIntake.count(),before);
  assert.equal(classified,beforeAppointmentQuestion);

  const sg = await config.save(db, 41, 'social', 11, true);
  const sf = await db.AutomationFlowTemplateV2.findByPk(sg.template_id);
  await sf.update({ trigger_config: { ...sf.trigger_config, effective_from: since } });
  const profile = await contact('instagram', '771');
  assert.equal((await capture.enqueue(await inbound(profile, 'INFO', { source: 'history' }))).pending, false);
  const commercial = await inbound(profile, 'INFO', {}, true);
  assert.equal(commercial.dispatchJob.type, 'automation_inbound_dispatch');
  const jobRunner = require('../../services/jobExecutor.service');
  const claimed = await queue.claimJobById(commercial.dispatchJob.id);
  const held = await jobRunner.runJob(claimed);
  assert.equal(held.status, 'waiting', held.error?.stack || JSON.stringify(held));
  assert.equal((await commercial.claim.reload()).status, 'queued');
  const active = await engine(commercial);
  await queue.markWaiting(claimed.id, {
    nextRunAt: new Date(Date.now() - 1000),
    expectedAttempt: claimed.attempts,
  });
  const next = await queue.claimJobById(claimed.id);
  const completed = await jobRunner.runJob(next);
  assert.equal(completed.status, 'completed', completed.error?.stack || JSON.stringify(completed));
  assert.equal((await commercial.claim.reload()).status, 'completed');
  assert.equal(commercial.claim.owner_type, 'inbound_lead_capture');
  assert.equal(commercial.claim.owner_reference_id, active.execution.id);
  const beforeClassification = classified;
  const ambiguous = await inbound(profile, 'Ficticio ambiguo');
  const ambiguousKey = await capture.enqueue(ambiguous);
  const ambiguousExecution = await db.FlowExecutionV2.findByPk(ambiguousKey.execution_id);
  await Promise.all([capture.run(ambiguousExecution), capture.run(ambiguousExecution)]);
  assert.equal(classified, beforeClassification + 1);
  assert.equal((await ambiguous.message.reload()).metadata.inboundLeadCapture.reason, 'ignore');
  assert.equal(active.result.origin, 'instagram');
  assert.ok(active.result.leadId);
  assert.equal((await capture.run(active.execution)).leadId, active.result.leadId);
  for (const [postId, text] of [['8801', 'Precio porfi?'], ['8802', 'Cuánto es😍💗']]) {
    const question = await inbound(profile, text, { type: 'comment', postId, post: { caption: 'Nuestro tratamiento.' } });
    const reply = await engine(question);
    assert.equal(reply.result.leadId, active.result.leadId);
    assert.equal(reply.result.outcome, 'linked');
    assert.deepEqual((await question.message.reload()).metadata.inboundLeadCapture.decision, { kind: 'interest', privateRequested: false });
  }
  const messenger = await contact('messenger', '779');
  const messengerDm = await engine(await inbound(messenger, 'Gracias'));
  assert.equal(messengerDm.result.origin, 'messenger');
  assert.equal(messengerDm.result.reason, 'ignore');
  assert.equal(messengerDm.result.leadId, null);
  const cancelled = await capture.enqueue(await inbound(profile, 'INFO'));
  const sgOff = await config.save(db, 41, 'social', 11, false);
  const cancelledExecution = await db.FlowExecutionV2.findByPk(cancelled.execution_id);
  assert.equal((await capture.run(cancelledExecution)).reason, 'capture_not_eligible');
  assert.equal(sgOff.version, 2);
  assert.equal((await capture.enqueue(await inbound(profile, 'INFO'))).pending, false);
  assert.equal((await config.current(db, 41, 'whatsapp')).is_active, true);
  const campaign = await db.MarketingPatientList.create({
    clinica_id: 41,
    name: 'Campaña ficticia',
    objective_id: 'mass_sends',
    criteria: { record_kind: 'campaign', template_commercial: true },
  });
  const target = await contact('whatsapp', '34600000042');
  const item = await db.MarketingPatientListItem.create({
    list_id: campaign.id,
    clinica_id: 41,
    phone: target.contact_id,
  });
  async function send(policy, at, mid, overrides = {}, thread = target, content = 'Campaña ficticia') {
    return db.Message.create({
      conversation_id: thread.id,
      direction: 'outbound',
      message_type: 'template',
      status: 'sent',
      content,
      createdAt: new Date(at),
      metadata: {
        kind: 'mass_campaign_send',
        source: 'marketing_bulk_sends',
        dispatch_context: 'campaign',
        list_id: campaign.id,
        item_id: item.id,
        delivery_clinic_id: 41,
        phoneNumberId: '501',
        wabaId: '801',
        wamid: mid,
        template_commercial: true,
        recipient: target.contact_id,
        ...(policy ? { whatsapp_lead_capture_policy: policy } : {}),
        ...overrides,
      },
    });
  }
  await send(null, Date.parse(since) - 3000, 'wamid.old');
  const noRetro = await perform(await inbound(target, 'INFO', { context: { id: 'wamid.old' } }));
  assert.equal(noRetro.result.reason, 'campaign_excluded');
  await send('disabled', timestamp - 15000, 'wamid.disabled');
  const excluded = await perform(await inbound(target, 'INFO', { context: { id: 'wamid.disabled' } }));
  assert.equal(excluded.result.leadId, null);
  await send('inherit', timestamp - 10000, 'wamid.active');
  const camp = await perform(await inbound(target, 'INFO', { context: { id: 'wamid.active' } }));
  assert.equal(camp.result.campaignId, campaign.id);
  assert.ok(camp.result.leadId);
  const ca = await perform(
    await inbound(await target.reload(), '¿Qué promociones hay?', { context: { id: 'wamid.active' } }),
  );
  assert.equal(ca.result.leadId, camp.result.leadId);
  assert.equal(await db.LeadIntake.count(), before + 2);
  const audits = await db.LeadAttributionAudit.findAll({ attributes: ['attribution_steps'], raw: true });
  assert.equal(
    audits.filter((row) => row.attribution_steps.inbound_capture || row.attribution_steps.whatsapp_bulk_send)
      .length,
    3,
  );
  assert.equal(published.length, 3);
  assert.ok(classified > 0);
  assert.ok(jobs.size > 2);
  assert.ok(originalStart > Date.parse(since));
  assert.equal(await db.Message.count({ where: { direction: 'outbound', message_type: 'text' } }), 0);
  const chooser = await contact('whatsapp', '34600000059');
  const chooserItem = await db.MarketingPatientListItem.create({ list_id:campaign.id, clinica_id:41, phone:chooser.contact_id });
  const offer = '¿Quieres ver las promos de rostro, cuerpo y escote y cirugía?';
  const recipient = { item_id:chooserItem.id, recipient:chooser.contact_id };
  await send('inherit', timestamp - 30000, 'wamid.choices', recipient, chooser, offer);
  const selected = await inbound(chooser, 'Hola\nDe rostro');
  const selectedRun = await engine(selected);
  assert.equal(selectedRun.result.decision.campaignChoice, true);
  assert.equal(selectedRun.result.decision.privateRequested, false);
  assert.equal(selectedRun.result.campaignId, campaign.id);
  assert.ok(selectedRun.result.leadId);
  assert.equal((await capture.run(selectedRun.execution)).leadId, selectedRun.result.leadId);
  const brokenContext = await perform(await inbound(chooser, 'De cuerpo'));
  assert.equal(brokenContext.result.leadId, null);
  const quotedOption = await perform(await inbound(chooser, 'De cuerpo', {context:{id:'wamid.choices'}}));
  assert.equal(quotedOption.result.leadId, selectedRun.result.leadId);
  assert.equal(quotedOption.result.outcome, 'linked');
  await send('disabled', timestamp - 5000, 'wamid.nochoices', recipient, chooser, offer);
  assert.equal((await perform(await inbound(chooser, 'De rostro', {context:{id:'wamid.nochoices'}}))).result.leadId, null);
  assert.equal(await db.Message.count({where:{direction:'outbound', message_type:'text'}}), 0);
  const requested = await contact('whatsapp','31600000101');
  const consultation = await inbound(requested,'¿Es posible concertar una cita para la explicación sobre el trasplante capilar el lunes 21 o el martes 22 de diciembre?');
  const bookedInterest = await perform(consultation);
  assert.equal(bookedInterest.result.outcome,'created');
  const captured = await db.LeadIntake.findByPk(bookedInterest.result.leadId);
  assert.equal(captured.asignado_a,44); assert.equal(captured.source,'whatsapp'); assert.equal(captured.campana_id,null);
  const receipt = await db.LeadAttributionAudit.findOne({where:{lead_intake_id:captured.id,'attribution_steps.inbound_capture.lead_id':captured.id}});
  assert.equal(receipt.attribution_steps.inbound_capture.director_user_id,44);
  assert.equal((await requested.reload()).lead_id, captured.id);
  const paused = await config.save(db, 41, 'whatsapp', 11, false);
  assert.equal(paused.active, false);
  const legacy = await db.MarketingPatientList.create({
    clinica_id: 41,
    name: 'Campaña antigua',
    objective_id: 'mass_sends',
    criteria: { record_kind: 'campaign', capture_whatsapp_info_leads: true },
  });
  const legacyItem = await db.MarketingPatientListItem.create({
    list_id: legacy.id,
    clinica_id: 41,
    phone: target.contact_id,
  });
  await send(null, timestamp - 20000, 'wamid.classic', {
    list_id: legacy.id,
    item_id: legacyItem.id,
    capture_whatsapp_info_leads: true,
  });
  const { attributeCampaignInfoReply } = require('../../services/marketingWhatsappReplyLead.service');
  async function attributeClassic(metadata, id) {
    const input = await inbound(target, 'INFO', { ...metadata, context: { id } });
    assert.equal((await capture.enqueue(input)).pending, false);
    return sql.transaction((transaction) =>
      attributeCampaignInfoReply({
        db,
        conversation: target,
        message: input.message,
        binding: { clinicId: 41, phoneId: '501', wabaId: '801' },
        freshDispatch: true,
        transaction,
      }),
    );
  }
  const classicNative = await attributeClassic({ phoneId: '501', wabaId: '801' }, 'wamid.classic');
  const classicFresh = await attributeClassic(
    { passive_recovery: true, fresh_inbound_authorization_id: 'fixture' },
    'wamid.classic',
  );
  assert.equal(classicNative.lead.id, classicFresh.lead.id);
  assert.equal(classicFresh.duplicate, true);
  assert.equal(await attributeClassic({}, 'wamid.disabled'), null);
  assert.equal(await attributeClassic({}, 'wamid.active'), null);
  assert.equal(await db.LeadIntake.count(), 6);
  report.capture = {
    queueToEngineToExecutionListing: true,
    campaignOptionCapture: true,
    distinctLeads: 6,
    historicalCampaignStillCapturesWhilePaused: true,
    unconfiguredSocialReplySkipped: true,
    messengerInbox: true,
    providerSends: 0,
    concurrentReplay: true,
    independentPublications: true,
  };
  const restarted = await config.save(db, 41, 'whatsapp', 11, true);
  const resumedFlow = await db.AutomationFlowTemplateV2.findByPk(restarted.template_id);
  await resumedFlow.update({ trigger_config: { ...resumedFlow.trigger_config, effective_from: since } });

  const discardedRequest = async (mobile, dismissedAt) => {
    const thread = await contact('whatsapp', mobile);
    const lead = await db.LeadIntake.create({
      clinica_id: 41, source: 'meta_ads', channel: 'paid', source_detail: 'leadgen_form:501',
      external_source: 'meta_leadgen', external_id: mobile, campana_id: 517, asignado_a: 44,
      telefono: mobile, status_lead: 'descartado', motivo_descarte: 'otro: aplazó la consulta',
      created_at: new Date(timestamp - 4 * 86400000),
    });
    await thread.update({ lead_id: lead.id });
    await db.LeadAttributionAudit.create({ lead_intake_id: lead.id, created_at: dismissedAt,
      raw_payload: { status_lead: 'descartado' }, attribution_steps: { action: 'status_update' } });
    return { lead, thread };
  };
  const priorDismissal = new Date(timestamp - 60000);
  const bookingAgain = 'Para darme cita tiene que ser después del 16 de diciembre, tengo un compromiso.';
  const openAgain = await discardedRequest('34600000820', priorDismissal);
  const beforeReactivation = await db.LeadIntake.count();
  const beforeNewLeadEvents = published.length;
  const beforeNewClassification = classified;
  const newRequest = await inbound(openAgain.thread, bookingAgain);
  const returned = await engine(newRequest);
  assert.equal(returned.result.outcome, 'linked');
  assert.equal(returned.result.leadId, openAgain.lead.id);
  assert.equal((await openAgain.lead.reload()).status_lead, 'nuevo');
  assert.equal(openAgain.lead.campana_id, 517);
  assert.equal(openAgain.lead.source_detail, 'leadgen_form:501');
  assert.equal(openAgain.lead.asignado_a, 44);
  assert.equal(openAgain.lead.motivo_descarte, 'otro: aplazó la consulta');
  assert.equal(await db.LeadIntake.count(), beforeReactivation);
  assert.equal(published.length, beforeNewLeadEvents);
  assert.equal(classified, beforeNewClassification);
  await capture.run(returned.execution);
  const reopenAudits = await db.LeadAttributionAudit.findAll({ where: {
    lead_intake_id: openAgain.lead.id, 'attribution_steps.action': 'inbound_lead_reactivated',
  } });
  assert.equal(reopenAudits.length, 1);
  const [reopened] = reopenAudits;
  assert.deepEqual(reactivated, [{ leadId: openAgain.lead.id, followupId: reopened.id }]);
  assert.equal(reopened.attribution_steps.next_status, 'nuevo');
  assert.equal(reopened.raw_payload.previous_discard.reason, 'otro: aplazó la consulta');
  assert.ok(reopened.raw_payload.previous_discard.audit_id);
  assert.equal(Date.parse(reopened.raw_payload.previous_discard.at), Math.floor(+priorDismissal / 1000) * 1000);
  const { latestFollowupAt } = require('../../services/inboundLeadReactivation.service');
  const receivedAt = D.fn('COALESCE', latestFollowupAt, D.col('LeadIntake.created_at'));
  const inbox = await db.LeadIntake.findAndCountAll({
    where: { id: openAgain.lead.id,
      [D.Op.and]: [D.where(receivedAt, { [D.Op.gte]: priorDismissal })] },
    attributes: ['created_at', [latestFollowupAt, 'followup_received_at']],
    order: [[receivedAt, 'DESC']], raw: true,
  });
  assert.equal(inbox.count, 1);
  assert.equal(+new Date(inbox.rows[0].followup_received_at), +reopened.created_at);
  assert.ok(+new Date(inbox.rows[0].created_at) < +priorDismissal);
  const alreadyBooked = await discardedRequest('34600000821', priorDismissal);
  await db.Paciente.create({ id_paciente: 820, clinica_id: 41 });
  await db.CitaPaciente.create({ clinica_id: 41, paciente_id: 820, lead_intake_id: alreadyBooked.lead.id,
    inicio: start, fin: new Date(+start + 900000), estado: 'info_enviada' });
  assert.equal((await engine(await inbound(alreadyBooked.thread, bookingAgain))).result.leadId, null);
  assert.equal((await alreadyBooked.lead.reload()).status_lead, 'descartado');
  const closedAfterMessage = await discardedRequest('34600000822', new Date(timestamp + 1000));
  assert.equal((await engine(await inbound(closedAfterMessage.thread, bookingAgain))).result.leadId, null);
  assert.equal((await closedAfterMessage.lead.reload()).status_lead, 'descartado');
  const declined = await discardedRequest('34600000823', priorDismissal);
  assert.equal((await engine(await inbound(declined.thread, 'No quiero que me deis cita'))).result.leadId, null);
  assert.equal((await declined.lead.reload()).status_lead, 'descartado');
  const askingForAddress = await discardedRequest('34600000824', priorDismissal);
  assert.equal((await engine(await inbound(askingForAddress.thread, '¿Dónde está la clínica?'))).result.leadId, null);
  assert.equal((await askingForAddress.lead.reload()).status_lead, 'descartado');
  assert.equal(await db.Message.count({ where: { direction: 'outbound', message_type: 'text' } }), 0);
  report.checks.push('Renewed booking resumes the same discarded lead and attribution without a new intake, appointment or reply.');

  async function newCampaignReply(mobile, { active = false, dismissedAt = priorDismissal, pendingHandoff = false } = {}) {
    const { lead, thread } = await discardedRequest(mobile, dismissedAt);
    const oldOrigin = await db.LeadAttributionAudit.create({ lead_intake_id: lead.id, raw_payload: {},
      attribution_steps: { advertising_identity: { campaign_id: '5151', ad_id: '3030' } } });
    if (active) await lead.update({ status_lead: 'citado' });
    if (pendingHandoff) {
      await db.PatientDirectionAssignment.create({ clinic_id: 41, conversation_id: thread.id,
        lead_intake_id: lead.id, director_user_id: 44, director_phone_asset_id: 1,
        phone_e164: '+' + mobile, status: 'handoff_pending' });
    }
    const recipient = await db.MarketingPatientListItem.create({ list_id: campaign.id, clinica_id: 41, phone: mobile });
    const quoted = 'wamid.new-campaign-' + thread.id;
    await send('inherit', timestamp - 15000, quoted, { item_id: recipient.id, recipient: mobile }, thread);
    const reply = await inbound(thread, 'Más info por aquí', { provider_type: 'button', context: { id: quoted },
      button: { text: 'Más info por aquí', payload: 'Más info por aquí' } });
    return { previous: lead, thread, oldOrigin, reply, ...(await engine(reply)) };
  }
  const renewedCampaign = await newCampaignReply('34600000825');
  const newLeadId = renewedCampaign.result.leadId;
  assert.ok(newLeadId);
  assert.notEqual(newLeadId, renewedCampaign.previous.id);
  assert.equal(renewedCampaign.result.campaignId, campaign.id);
  assert.equal((await renewedCampaign.thread.reload()).lead_id, newLeadId);
  assert.equal((await renewedCampaign.previous.reload()).status_lead, 'descartado');
  assert.equal((await renewedCampaign.oldOrigin.reload()).attribution_steps.advertising_identity.ad_id, '3030');
  assert.equal(await db.LeadAttributionAudit.count({ where: { lead_intake_id: newLeadId,
    'attribution_steps.whatsapp_bulk_send.campaign_id': campaign.id } }), 1);
  await capture.run(renewedCampaign.execution);
  assert.equal(await db.LeadAttributionAudit.count({ where: { lead_intake_id: newLeadId,
    'attribution_steps.action': 'whatsapp_campaign_conversation_relinked' } }), 1);
  for (const [mobile, options] of [
    ['34600000826', { active: true }],
    ['34600000827', { dismissedAt: new Date(timestamp + 1000) }],
    ['34600000828', { pendingHandoff: true }],
  ]) {
    const protectedLink = await newCampaignReply(mobile, options);
    assert.ok(protectedLink.result.leadId);
    assert.notEqual(protectedLink.result.leadId, protectedLink.previous.id);
    assert.equal((await protectedLink.thread.reload()).lead_id, protectedLink.previous.id);
  }
  report.checks.push('A verified campaign reply replaces a closed chat link while preserving both attributions and protected requests.');

  const origin = await db.WhatsAppWebOrigin.create({ ref: 'a0b1c2d3e4f5', clinic_id: 41, page_url: announcedPage,
    google_ads_customer_id: webCampaign.account_id, google_ads_campaign_id: webCampaign.campaign_id,
    createdAt: new Date(timestamp - 20000), expires_at: new Date(timestamp + 30000),
    metadata: { campaign_web_origin: { version: 1, record_id: 7, meta: null } } });
  const webChat = await contact('whatsapp', '+34600000829');
  const webReply = await inbound(webChat, 'INFO\n\n[cc_ref:a0b1c2d3e4f5]', { passive_recovery: true, fresh_inbound_authorization_id: 'fixture' });
  const { result: received, execution: webExecution } = await engine(webReply);
  const linked = await db.LeadIntake.findByPk(received.leadId);
  assert.equal(linked.source, 'google_ads');
  assert.equal(linked.source_detail, 'whatsapp_dm');
  assert.equal(linked.google_ads_campaign_id, '100');
  assert.equal(linked.page_url, announcedPage);
  assert.equal(linked.consentimiento_canal, null);
  assert.equal((await origin.reload()).used_message_id, webReply.message.id);
  await capture.run(webExecution);
  assert.equal(await db.LeadAttributionAudit.count({ where: { lead_intake_id: linked.id, 'attribution_steps.web_contact_receipt': 'whatsapp_web' } }), 1);
  const workspace = await require('../../services/campaignWorkspaceReception.service').loadWebReceiptEvidence({ models: db,
    campaigns: [webCampaign], captureByClinic: new Map() });
  assert.equal(workspace.get(webCampaign.id).ready, true);
  report.checks.push('An authorized fresh WhatsApp message with a web reference creates one campaign lead and proves reception for its exact page.');

  const secondOrigin = await db.WhatsAppWebOrigin.create({
    ref: 'a0b1c2d3e4f6', clinic_id: 41, page_url: announcedPage, google_ads_customer_id: webCampaign.account_id,
    google_ads_campaign_id: secondCampaign.campaign_id, createdAt: new Date(timestamp - 20000), expires_at: new Date(timestamp + 30000),
    metadata: { campaign_web_origin: { version: 1, record_id: 7, meta: null } },
  });
  const secondWebReply = await inbound(await webChat.reload(), 'INFO\n\n[cc_ref:a0b1c2d3e4f6]');
  const originalCount = await db.LeadIntake.count();
  const { result: linkedAgain, execution: secondExecution } = await engine(secondWebReply);
  assert.equal(linkedAgain.leadId, linked.id);
  assert.equal(linkedAgain.outcome, 'linked');
  assert.equal(await db.LeadIntake.count(), originalCount);
  assert.equal((await webChat.reload()).lead_id, linked.id);
  assert.equal((await linked.reload()).google_ads_campaign_id, '100');
  assert.equal(linked.consentimiento_canal, null);
  assert.equal((await secondOrigin.reload()).used_message_id, secondWebReply.message.id);
  await capture.run(secondExecution);
  assert.equal(await db.LeadAttributionAudit.count({ where: { lead_intake_id: linked.id,
    'attribution_steps.web_whatsapp_campaign.campaign_id': '101' } }), 1);
  const repeated = await inbound(webChat, 'INFO\n\n[cc_ref:a0b1c2d3e4f6]');
  await engine(repeated);
  assert.equal(await db.LeadAttributionAudit.count({ where: { lead_intake_id: linked.id,
    'attribution_steps.web_whatsapp_campaign.campaign_id': '101' } }), 1);
  const secondWorkspace = await require('../../services/campaignWorkspaceReception.service').loadWebReceiptEvidence({ models: db,
    campaigns: [secondCampaign], captureByClinic: new Map() });
  assert.equal(secondWorkspace.get(secondCampaign.id).ready, true);
  report.checks.push('A second advertising reference proves reception on an open chat once, keeping the lead, its original campaign and its consent.');

  const organicPage = 'https://clinic.example/ads/ficha?oferta=tercera';
  const { workspaceWhatsappOriginMetadata } = require('../../services/campaignWorkspaceWhatsappReception.service');
  const organicOrigin = await db.WhatsAppWebOrigin.create({ ref: 'a0b1c2d3e4fa', clinic_id: 41, page_url: organicPage,
    createdAt: new Date(timestamp - 20000), expires_at: new Date(timestamp + 30000),
    metadata: workspaceWhatsappOriginMetadata({ body: { utm_source: 'www.google.es', utm_medium: 'organic',
      consent: { analytics: true, marketing: false } }, config: { id: 7 }, authentication: 'intake_config_hmac', pageUrl: organicPage }) });
  const organicChat = await contact('whatsapp', '+34600000833');
  const organicReply = await inbound(organicChat, 'INFO\n\n[cc_ref:a0b1c2d3e4fa]');
  const { result: organicResult, execution: organicExecution } = await engine(organicReply);
  const organicLead = await db.LeadIntake.findByPk(organicResult.leadId);
  assert.equal(organicLead.source, 'seo');
  assert.equal(organicLead.channel, 'organic');
  assert.equal(organicLead.page_url, organicPage);
  assert.equal(require('../../lib/lead-attribution-view').resolveLeadContactMethod(organicLead), 'whatsapp');
  assert.equal(organicLead.google_ads_campaign_id, null);
  assert.equal(organicLead.consentimiento_canal, null);
  assert.equal((await organicOrigin.reload()).used_message_id, organicReply.message.id);
  await capture.run(organicExecution);
  assert.equal(await db.LeadAttributionAudit.count({ where: { lead_intake_id: organicLead.id,
    'attribution_steps.web_whatsapp_origin_kind': 'page' } }), 1);
  const organicCampaign = { ...webCampaign, id: 'google_ads:5369171649:102', campaign_id: '102', urls: [organicPage] };
  const wrongClinic = { ...organicCampaign, clinicId: 42, id: 'g:42' };
  const wrongOffer = { ...organicCampaign, urls: [organicPage.replace('tercera', 'cuarta')], id: 'g:wrong' };
  const organicWorkspace = await require('../../services/campaignWorkspaceReception.service').loadWebReceiptEvidence({ models: db,
    campaigns: [organicCampaign, wrongClinic, wrongOffer], captureByClinic: new Map() });
  assert.equal(organicWorkspace.get(organicCampaign.id).ready, true);
  assert.deepEqual(organicWorkspace.get(organicCampaign.id).attributedKeys, []);
  assert.equal(organicWorkspace.get(wrongClinic.id).ready, false);
  assert.equal(organicWorkspace.get(wrongOffer.id).ready, false);
  assert.equal(await db.JobRequest.count({ where: { type: require('../../services/campaignWorkspaceWebSignalJob.service').JOB_TYPE } }), 0);
  report.checks.push('A received WhatsApp with a consented search origin is counted as organic, keeps its contact method and never enqueues an ad conversion.');

  const rolloutKey = 'CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES';
  const previousRollout = process.env[rolloutKey];
  process.env[rolloutKey] = `clinic:41:google_ads:${webCampaign.account_id}`;
  try {
    const account = { provider: 'google_ads', account_id: webCampaign.account_id, include_future: false, campaign_ids: ['100'] };
    await db.CampaignWorkspaceSetting.create({ id: randomUUID(), scope_type: 'clinic', scope_id: 41, version: 1, updated_by_user_id: 44,
      accounts: [account], activation: {
      schema_version: 2, mode: 'measurement', status: 'active', account_authorizations: [account],
      signals: { enabled: true, events: ['contact'], authorization: { schema_version: 1, clinic_ids: [41],
        destinations: [{ ...account, connection_id: 3, grant_fingerprint: 'd'.repeat(64),
          events: [{ event: 'contact', destination_id: '52' }] }] } },
    } });
    const clickConsent = { version: 'consent_mode_v2', consent_provider: 'clinicaclick', marketing: true,
      ad_storage: 'granted', google_ads_click_measurement: 'granted', google_ads_user_data: 'denied',
      ad_user_data: 'denied', ad_personalization: 'denied' };
    const createReference = (ref) => db.WhatsAppWebOrigin.create({ ref, clinic_id: 41, page_url: announcedPage,
      google_ads_customer_id: webCampaign.account_id, google_ads_campaign_id: webCampaign.campaign_id,
      gclid: 'fictitious-consented-click', createdAt: new Date(timestamp - 20000), expires_at: new Date(timestamp + 30000),
      metadata: { campaign_web_origin: { version: 1, record_id: 7, meta: null, google_click_consent: clickConsent } } });
    const consentedOrigin = await createReference('a0b1c2d3e4f7');
    const consentedChat = await contact('whatsapp', '+34600000830');
    const reply = await inbound(consentedChat, 'INFO\n\n[cc_ref:a0b1c2d3e4f7]');
    const { result: captureResult, execution: consentedExecution } = await engine(reply);
    const consentedLead = await db.LeadIntake.findByPk(captureResult.leadId);
    assert.deepEqual(consentedLead.consentimiento_canal, clickConsent);
    assert.equal((await consentedOrigin.reload()).used_message_id, reply.message.id);
    const where = { type: 'campaign_web_signal', 'payload.lead_id': consentedLead.id };
    const job = await db.JobRequest.findOne({ where });
    assert.equal(job.payload.provider, 'google_ads');
    assert.equal(job.payload.record_id, 7);
    assert.equal(job.payload.event_name, 'Contact');
    assert.doesNotMatch(JSON.stringify(job.payload), /fictitious-consented-click|600000830|granted|clinic.example/);
    await capture.run(consentedExecution);
    assert.equal(await db.JobRequest.count({ where }), 1);

    await createReference('a0b1c2d3e4f8');
    const repeatChat = await inbound(await webChat.reload(), 'INFO\n\n[cc_ref:a0b1c2d3e4f8]');
    assert.equal((await engine(repeatChat)).result.leadId, linked.id);
    assert.equal((await linked.reload()).consentimiento_canal, null);
    assert.equal(await db.JobRequest.count({ where: { type: 'campaign_web_signal', 'payload.lead_id': linked.id } }), 0);
  } finally {
    if (previousRollout === undefined) delete process.env[rolloutKey];
    else process.env[rolloutKey] = previousRollout;
  }
  report.checks.push('A new consented website WhatsApp contact records click-only permission and one Google job; old leads and repeated receipts keep their original permission.');
}).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

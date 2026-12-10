'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');
const { JOB_TYPE, ORIGIN, prepareWebSignals, persistLeadAndWebSignals, persistWebSignalJobs,
  runWebSignalJob, enqueueGoogleWebMilestone } = require('../../services/campaignWorkspaceWebSignalJob.service');
const { CRM_MILESTONE_SOURCE } = require('../../services/campaignWorkspaceSignalPolicy.service');
const { metaWebDestinationKey } = require('../../services/campaignWorkspaceMetaWeb.service');
const { googleWebAuthorizationKey, maybeUploadCampaignGoogleConversion } = require('../../services/campaignWorkspaceGoogleConversion.service');
const { installTreatmentPaymentModels } = require('./fixtures/google_treatment_payment.fixture');

const now = new Date('2026-12-05T00:00:40.000Z');
const refs = [{ setting_id: 'setting', scope_type: 'clinic', scope_id: 1, version: 3 }];
const route = { destinationId: '51', destinationKey: 'a'.repeat(64), metaCapi: { revision: 'f'.repeat(64) },
  authorization: { policyRefs: refs, allowed: true, authorizationSchema: 2 } };
const google = { route, web: { fingerprint: 'b'.repeat(64) }, config: { enabled: true } };
const metaIdentity = { version: 2, verified_by: 'workspace_web_inventory', provider: 'meta_ads',
  clinic_id: 1, account_id: '20', campaign_id: '30', intake_config_id: 9, web_fingerprint: 'c'.repeat(64), campaign_binding: 'd'.repeat(64) };
const accounts = [{ provider: 'meta_ads', account_id: '20', include_future: true, campaign_ids: [] },
  { provider: 'google_ads', account_id: '40', include_future: true, campaign_ids: [] }];
const settings = [{ id: 'setting', scope_type: 'clinic', scope_id: 1, version: 3, accounts, activation: {
  schema_version: 2, mode: 'measurement', status: 'active', account_authorizations: accounts,
  signals: { enabled: true, events: ['contact'], authorization: { schema_version: 1, clinic_ids: [1],
    destinations: [{ ...accounts[0], connection_id: 2, grant_fingerprint: 'c'.repeat(64), transport: 'meta_capi_broker',
      clinic_destinations: [{ clinic_id: 1, dataset_id: '51', destination_revision: 'f'.repeat(64), events: ['contact'] }] },
    { ...accounts[1], connection_id: 3, grant_fingerprint: 'd'.repeat(64), events: [{ event: 'contact', destination_id: '52' }] }] } },
} }];

function harness() {
  const lead = { id: 8, clinica_id: 1, created_at: new Date('2026-12-05T00:00:30.310Z'),
    source: 'web', external_source: 'wordpress_elementor', event_id: 'ccweb_' + 'e'.repeat(32),
    consentimiento_canal: { ad_user_data: 'granted', analytics: true, ad_personalization: 'denied' },
    email: 'ficticio@example.invalid', telefono: '+34600123456', user_agent: 'test UA',
    page_url: 'https://clinic.example/private?campaign=example', google_ads_customer_id: '40', google_ads_campaign_id: '41',
    gclid: 'click-id-fixture' };
  const transaction = {};
  const available = { lead: structuredClone(lead), identity: metaIdentity, consentAudit: [] };
  const jobs = [];
  const stages = [];
  const models = {
    sequelize: { transaction: async fn => {
      try { return await fn(transaction); } catch (error) { jobs.length = 0; stages.length = 0; throw error; }
    } },
    LeadIntake: { findByPk: async id => id === lead.id ? structuredClone(available.lead) : null },
    LeadAttributionAudit: {
      findAll: async ({ attributes }) => attributes.includes('attribution_steps')
        ? available.consentAudit : available.identity ? [{ identity: available.identity }] : [],
      create: async (data, options) => {
        assert.equal(options.transaction, transaction);
        assert.equal(data.lead_intake_id, lead.id);
        stages.push('audit');
      },
    },
  };
  const prepare = overrides => prepareWebSignals({ models, lead, recordId: 9, metaIdentity, eventName: 'Contact', now,
    loadScope: async () => ({ settings }), ...overrides });
  const enqueue = async (job, options) => {
    assert.equal(options.transaction, transaction);
    assert.ok(options.activeStatuses.includes('completed'));
    if (!jobs.some(row => row.dedupeScope === job.dedupeScope)) jobs.push(job);
    stages.push(job.payload.provider);
  };
  const persist = async (plan, insert = enqueue) => persistLeadAndWebSignals({
    createLead: async tx => { assert.equal(tx, transaction); stages.push('lead'); return lead; },
    rawPayload: {}, attributionSteps: {}, models, plan, enqueue: insert,
  });
  const metaContext = async () => ({ destinationKey: metaWebDestinationKey(route, metaIdentity),
    workspaceAuthorization: route.authorization, metaCapi: route.metaCapi });
  const run = (job, dependencies = {}, jobPatch = {}) => runWebSignalJob(job.payload, { ...job, requested_by: null, ...jobPatch },
    { models, env: { CAMPAIGN_WORKSPACE_ACTIVATION_ENABLED: 'true' }, now: () => now,
      loadScope: async () => ({ settings }), resolveGoogle: async () => google, resolveMeta: async () => route, metaContext, ...dependencies });
  return { models, lead, available, stages, jobs, prepare, persist, enqueue, run, transaction, metaContext };
}

test('a configured web lead writes two independent local jobs atomically with the lead and its audit', async () => {
  const h = harness();
  const plan = await h.prepare();
  assert.equal((await h.persist(plan)).id, h.lead.id);
  assert.deepEqual(h.stages, ['lead', 'audit', 'meta_ads', 'google_ads']);
  assert.ok(h.jobs.every(job => job.type === JOB_TYPE && job.origin === ORIGIN && job.maxAttempts === 8));
  assert.notEqual(h.jobs[0].dedupeScope, h.jobs[1].dedupeScope);
  assert.deepEqual(Object.keys(h.jobs[0].payload).sort(), [
    'authorization_key', 'clinic_id', 'event_name', 'lead_id', 'provider', 'record_id', 'schema_version', 'source_key',
  ]);
  assert.doesNotMatch(JSON.stringify(h.jobs), /ficticio|600123456|test UA|clinic.example|click-id-fixture|ccweb|granted/);
  await persistWebSignalJobs(h.lead, plan, { transaction: h.transaction, enqueue: h.enqueue });
  assert.equal(h.jobs.length, 2);
  await assert.rejects(h.persist(plan, async () => { throw Error('fake database failure'); }), /fake database failure/);
  assert.deepEqual(h.stages, []);
  assert.equal(h.jobs.length, 0);
});

test('uses the dedicated Google action once for a received WhatsApp or a callback request', async () => {
  for (const [event, detail] of [['callback_requested', 'tel_modal'], ['whatsapp_received', 'whatsapp_dm']]) {
    const h = harness();
    const selection = structuredClone(settings);
    const { signals } = selection[0].activation;
    signals.events.push(event);
    signals.authorization.destinations[1].events.push({ event, destination_id: '67' });
    const loadScope = async () => ({ settings: selection });
    h.lead.source_detail = detail;
    h.available.lead.source_detail = detail;
    const plan = await h.prepare({ loadScope, googleContactEvent: event });
    assert.deepEqual(plan.requests.map(row => [row.provider, row.eventName]), [['meta_ads', 'Contact'], ['google_ads', event]]);
    await h.persist(plan);
    assert.equal((await h.run(h.jobs[1], { loadScope, sendGoogle: async input => {
      await input.dependencies.validateSource();
      assert.equal(input.eventName, event);
      return { accepted: true, audit_id: 67 };
    } })).status, 'completed');
    h.available.lead.source_detail = 'other';
    assert.equal((await h.run(h.jobs[1], { loadScope, sendGoogle: () => assert.fail('Changed contact reached the transport') })).error_message,
      'workspace_web_signal_source_changed');
    const fallback = await h.prepare({ googleContactEvent: event });
    assert.deepEqual(fallback.requests.map(row => row.eventName), ['Contact', 'Contact']);
  }
});

test('scoped rollout confines web signal staging and queued delivery to one owner, provider and account', async t => {
  const key = 'CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES';
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const h = harness();
  await h.persist(await h.prepare());
  const [metaJob, googleJob] = h.jobs;
  process.env[key] = 'clinic:1:google_ads:40';
  const allowed = await h.prepare();
  assert.deepEqual(allowed.requests.map(row => row.provider), ['google_ads']);
  const denied = () => assert.fail('Out-of-scope job reached the transport');
  const run = (job, sendGoogle = denied) => h.run(job, { env: { [key]: process.env[key] }, sendGoogle, sendMeta: denied });
  assert.equal((await run(metaJob)).error_message, 'workspace_activation_disabled');
  assert.equal((await run(googleJob, async input => {
    await input.dependencies.validateSource();
    return { accepted: true, audit_id: 12 };
  })).status, 'completed');
  for (const scope of ['group:1:google_ads:40', 'clinic:2:google_ads:40', 'clinic:1:google_ads:41']) {
    process.env[key] = scope;
    assert.deepEqual((await h.prepare()).requests, []);
    assert.equal((await run(googleJob)).error_message, 'workspace_web_signal_authorization_changed');
  }
});

test('click measurement opts a web contact into only Google and stays revocable after queueing', async () => {
  const h = harness();
  h.lead.consentimiento_canal = { version: 'consent_mode_v2', consent_provider: 'clinicaclick', marketing: true,
    ad_storage: 'granted', ad_user_data: 'denied', google_ads_user_data: 'denied', google_ads_click_measurement: 'granted' };
  h.available.lead = structuredClone(h.lead);
  await h.persist(await h.prepare());
  assert.deepEqual(h.stages, ['lead', 'audit', 'google_ads']);
  const result = await h.run(h.jobs[0], { sendGoogle: async input => {
    assert.equal(input.consent.google_ads_click_measurement, 'granted');
    assert.equal(input.consent.ad_user_data, 'denied');
    await input.dependencies.validateSource();
    return { accepted: true, audit_id: 12 };
  } });
  assert.equal(result.status, 'completed');
  h.available.lead.consentimiento_canal.marketing = false;
  const stopped = await h.run(h.jobs[0], { sendGoogle: () => assert.fail('Revoked consent') });
  assert.equal(stopped.error_message, 'workspace_web_signal_source_changed');
  h.lead.gclid = null;
  assert.deepEqual((await h.prepare()).requests, []);
});

test('qualified Google web leads and appointments use the durable worker with the milestone date', async () => {
  const h = harness();
  const clinic = { id_clinica: 1, grupoClinicaId: 7 };
  const crmSettings = structuredClone(settings);
  crmSettings[0].activation.signals.events = ['qualified_lead', 'schedule', 'appointment_attended', 'treatment_completed'];
  crmSettings[0].activation.signals.authorization.destinations[1].events = [
    { event: 'qualified_lead', destination_id: '53' }, { event: 'schedule', destination_id: '54' },
    { event: 'appointment_attended', destination_id: '55' }, { event: 'treatment_completed', destination_id: '56' },
  ];
  const scope = async () => ({ settings: crmSettings, clinic });
  h.models.IntakeConfig = { findOne: async ({ where, transaction }) => {
    assert.equal(transaction, h.transaction);
    return where.clinic_id === 1 ? { id: 9 } : null;
  } };
  const appointment = { id_cita: 19, lead_intake_id: 8, clinica_id: 1, estado: 'pendiente', es_provisional: false };
  h.models.CitaPaciente = { findAll: async ({ where }) => {
    assert.equal(where.lead_intake_id, 8);
    assert.equal(where.clinica_id, 1);
    assert.deepEqual(where[Op.or], [{ es_provisional: false }, { es_provisional: null }]);
    return (where.id_cita == null || where.id_cita === appointment.id_cita)
      && where.estado[Op.in].includes(appointment.estado) && !appointment.es_provisional ? [appointment] : [];
  } };
  h.lead.created_at = new Date('2026-10-10T09:00:00Z');
  h.available.lead = structuredClone(h.lead);
  const enqueue = input => enqueueGoogleWebMilestone({ lead: h.lead, occurredAt: now, crmEventSource: CRM_MILESTONE_SOURCE, ...input }, {
    models: h.models, transaction: h.transaction, env: { CAMPAIGN_WORKSPACE_ACTIVATION_ENABLED: 'true' }, now: () => now, loadScope: scope,
    enqueueWebJob: async (job, options) => {
      const created = !h.jobs.some(item => item.dedupeScope === job.dedupeScope);
      await h.enqueue(job, options);
      return { created, job: { id: h.jobs.length } };
    },
  });
  assert.equal((await enqueue({ eventName: 'qualified_lead', eventId: 'lead-8-qualified' })).created, true);
  assert.equal((await enqueue({ eventName: 'schedule', eventId: 'appointment-19' })).created, true);
  assert.equal((await enqueue({ eventName: 'schedule', eventId: 'appointment-19' })).created, false);
  assert.doesNotMatch(JSON.stringify(h.jobs), /ficticio|600123456|click-id-fixture/);
  const sent = [];
  const run = (job, sendGoogle) => h.run(job, { loadScope: scope, sendGoogle: sendGoogle || (async input => {
    assert.equal(input.crmEventSource, CRM_MILESTONE_SOURCE);
    assert.equal(+input.customData.conversion_time, +now);
    await input.dependencies.validateSource(); sent.push(input.eventId);
    return { accepted: true, audit_id: 12 };
  }) });
  assert.equal((await run(h.jobs[0])).status, 'completed');
  assert.equal((await run(h.jobs[1])).status, 'completed');
  assert.deepEqual(sent, ['lead-8-qualified', 'appointment-19']);
  appointment.es_provisional = true;
  assert.equal((await run(h.jobs[1], () => assert.fail('Provisional appointment'))).error_message, 'workspace_google_crm_milestone_not_current');
  appointment.es_provisional = false;
  const changed = await run(h.jobs[1], async input => {
    appointment.estado = 'cancelada';
    await input.dependencies.validateSource();
    assert.fail('Cancelled appointment must not pass revalidation');
  });
  assert.equal(changed.error_message, 'workspace_google_crm_milestone_not_current');
  Object.assign(appointment, { estado: 'ha_acudido', paciente_id: 71, tratamiento_id: 22,
    inicio: now, care_schedule_start: now, arrived_at: now });
  const deliverAfter = new Date(+now + 30500);
  const attendance = { eventName: 'appointment_attended', eventId: 'appointment-19-attended', deliverAfter };
  assert.equal((await enqueue(attendance)).created, true);
  assert.equal(h.jobs[2].status, 'waiting');
  assert.equal(+h.jobs[2].nextRunAt, +now + 31000);
  appointment.estado = 'info_confirmada';
  appointment.arrived_at = null;
  assert.equal((await run(h.jobs[2], () => assert.fail('Undone arrival must not be sent'))).error_message, 'workspace_google_crm_milestone_not_current');
  Object.assign(appointment, { estado: 'ha_acudido', arrived_at: now });
  assert.equal((await run(h.jobs[2])).status, 'completed');
  assert.equal((await enqueue({ eventName: 'treatment_completed', eventId: 'appointment-19-treatment-completed' })).created, true);
  assert.equal((await run(h.jobs[3])).error_message, 'workspace_google_crm_milestone_not_current');
  Object.assign(appointment, { estado: 'completada', care_started_at: now, care_completed_at: now });
  const ledger = installTreatmentPaymentModels(h.models, appointment);
  const treatment = h.jobs[3];
  assert(treatment.maxAttempts > 8);
  const unpaid = await run(treatment, () => assert.fail('A completed visit without a confirmed payment must wait'));
  assert.equal(unpaid.status, 'waiting');
  assert.equal(+unpaid.nextAllowedAt, +now + 6 * 3600000);
  const paidAt = new Date(+now + 2 * 3600000);
  ledger.payments.push({ id: 99, status: 'pending', paidAt, amount: 125 });
  let recheckedAt = new Date(+now + 7 * 3600000);
  const recheck = sendGoogle => h.run(treatment, { loadScope: scope, now: () => recheckedAt, sendGoogle });
  assert.equal((await recheck(() => assert.fail('Unconfirmed payment'))).status, 'waiting');
  ledger.payments[0].status = 'confirmed';
  const valueChanged = await recheck(async input => {
    ledger.payments[0].status = 'voided';
    await input.dependencies.validateSource();
    assert.fail('Payment voided before transmission');
  });
  assert.equal(valueChanged.status, 'waiting');
  ledger.payments[0].status = 'confirmed';
  assert.equal((await recheck(async input => {
    assert.equal(input.eventId, 'appointment-19-treatment-completed');
    assert.equal(+input.customData.conversion_time, +now);
    assert.equal(input.customData.value, 125);
    assert.equal(input.customData.value_is_fallback, false);
    assert.equal(input.customData.value_provenance, 'payment');
    await input.dependencies.validateSource();
    return { accepted: true, audit_id: 47 };
  })).status, 'completed');
  ledger.duplicate = true;
  recheckedAt = new Date(+now + 7 * 86400000 - 60000);
  assert.equal((await recheck(() => assert.fail('Ambiguous budget association'))).retryable, false);
  appointment.care_schedule_start = new Date(+now - 1000);
  assert.equal((await run(h.jobs[2])).error_message, 'workspace_google_crm_milestone_not_current');
  h.available.lead.consentimiento_canal.ad_user_data = 'denied';
  assert.equal((await run(h.jobs[1], () => assert.fail('Revoked consent'))).error_message, 'workspace_web_signal_source_changed');
  assert.doesNotMatch(JSON.stringify(changed), /ficticio|600123456|click-id-fixture/);
});

test('completed chatbot intake stages advertising jobs inside its existing receipt transaction', async () => {
  const { persistLeadAuditAndQuickChatOutbox } = require('../../services/intakeQuickChatOutbox.service');
  const h = harness();
  const plan = await h.prepare();
  await persistLeadAuditAndQuickChatOutbox({
    createLead: async tx => { assert.equal(tx, h.transaction); return h.lead; },
    rawPayload: { phone: h.lead.telefono, email: h.lead.email },
    persistWebSignals: (lead, transaction) => persistWebSignalJobs(lead, plan, { transaction, enqueue: h.enqueue }),
  }, {
    sequelize: h.models.sequelize,
    LeadAttributionAudit: { create: async (_, { transaction }) => { assert.equal(transaction, h.transaction); return { id: 33 }; } },
    enqueueJobRequest: async (job, { transaction }) => {
      assert.equal(transaction, h.transaction);
      assert.deepEqual(job.payload, { lead_id: 8, audit_id: 33 });
      h.jobs.push(job);
      return job;
    },
  });
  assert.deepEqual(h.jobs.map(job => job.type), ['intake_quickchat_summary_materialize', JOB_TYPE, JOB_TYPE]);
});

test('legacy measurement keeps its existing path and consent and campaign checks apply independently', async () => {
  const h = harness();
  assert.equal(await h.prepare({ loadScope: async () => ({ settings: [{ activation: { schema_version: 1 } }] }) }), null);
  for (const patch of [{ eventName: 'Purchase' }, { lead: { ...h.lead, consentimiento_canal: { phone: true, analytics: true } } },
    { lead: { ...h.lead, external_source: 'google_lead_form' } }]) {
    assert.equal((await h.prepare(patch)).requests.length, 0);
  }
  const restricted = structuredClone(settings);
  restricted[0].activation.signals.authorization.destinations.shift();
  const partial = await h.prepare({ loadScope: async () => ({ settings: restricted }) });
  assert.deepEqual(partial.requests.map(row => row.provider), ['google_ads']);
  const organic = await h.prepare({ lead: { ...h.lead, google_ads_customer_id: null, google_ads_campaign_id: null, gclid: null }, metaIdentity: null });
  assert.equal(organic.requests.length, 0);
});

test('a delayed Meta conversion uses the original WordPress event ID and only the permitted web origin', async () => {
  const h = harness();
  h.lead.event_id = h.available.lead.event_id = 'ccw_' + 'b'.repeat(64);
  await h.persist(await h.prepare());
  h.available.lead.created_at.setMilliseconds(0); // MySQL dates may truncate milliseconds.
  h.available.lead.consentimiento_canal = { analytics: true, ad_personalization: 'denied', ad_user_data: 'granted' };
  const result = await h.run(h.jobs[0], { sendMeta: async (input, deps) => {
    await deps.validateSource(input);
    assert.deepEqual(await deps.context({}), await h.metaContext());
    assert.equal(input.eventId, h.lead.event_id);
    assert.equal(input.eventTime, Math.floor(+h.lead.created_at / 1000));
    assert.equal(input.eventSourceUrl, 'https://clinic.example/');
    assert.equal(input.eventName, 'Contact');
    assert.equal(input.userData.em.length, 1);
    return { sent: true, deliveryId: 'receipt' };
  } });
  assert.deepEqual(result, { status: 'completed', delivery_id: 'receipt' });
  const duplicate = await h.run(h.jobs[0], { sendMeta: async () => ({ sent: false, reason: 'meta_event_already_received', deliveryId: 'receipt' }) });
  assert.deepEqual(duplicate, result);
  const unknown = await h.run(h.jobs[0], { sendMeta: async () => ({ sent: false, reason: 'meta_broker_delivery_unresolved' }) });
  assert.equal(unknown.retryable, false);
  const timeout = await h.run(h.jobs[0], { sendMeta: async () => ({ sent: false, reason: 'meta_response_unconfirmed' }) });
  assert.equal(timeout.retryable, true);
});

test('a delayed Google conversion keeps its advertising identity, original occurrence and final local policy check', async () => {
  const h = harness();
  await h.persist(await h.prepare());
  const result = await h.run(h.jobs[1], { sendGoogle: async input => {
    assert.equal(input.eventName, 'Contact');
    assert.equal(input.eventId, h.lead.event_id);
    assert.equal(input.customData.gclid, 'click-id-fixture');
    assert.equal(input.customData.conversion_time.toISOString(), '2026-12-05T00:00:30.000Z');
    assert.equal(input.dependencies.expectedAuthorizationKey, googleWebAuthorizationKey(google));
    h.available.lead.consentimiento_canal = { marketing: false };
    await input.dependencies.validateSource();
    assert.fail('A later withdrawal must prevent transport');
  } });
  assert.equal(result.error_message, 'workspace_web_signal_source_changed');
  assert.equal(result.retryable, false);
});

test('workers refuse invalid scope, replaced destinations, old events, and manual replay', async () => {
  const h = harness();
  await h.persist(await h.prepare());
  const denyTransport = { sendMeta: () => assert.fail('must not send'), sendGoogle: () => assert.fail('must not send') };
  const [metaJob, googleJob] = h.jobs;
  assert.equal((await h.run(metaJob, denyTransport, { requested_by: 2 })).error_message, 'workspace_web_signal_internal_only');
  assert.equal((await h.run(metaJob, { ...denyTransport, env: {} })).error_message, 'workspace_activation_disabled');
  assert.equal((await h.run(metaJob, { ...denyTransport,
    loadScope: async () => ({ settings: [{ ...settings[0], version: settings[0].version + 1 }] }) })).error_message,
    'workspace_web_signal_authorization_changed');
  h.available.consentAudit = [{ attribution_steps: { type: 'lead_patient_attention_v1',
    lead_patient_attention_v1: { version: 1, request_kind: 'patient_care' } } }];
  assert.equal((await h.run(googleJob, denyTransport)).error_message, 'workspace_web_signal_source_changed');
  h.available.consentAudit = [];
  assert.equal((await h.run(googleJob, { ...denyTransport, now: () => new Date(+now + 7 * 86400000) })).error_message, 'workspace_web_signal_expired');
});

test('removing the Google workspace grant after queueing cannot invoke the legacy conversion sender', async () => {
  const result = await maybeUploadCampaignGoogleConversion({ eventName: 'Lead', clinicId: 1, cfgRecord: { id: 9 },
    dependencies: { expectedAuthorizationKey: 'a'.repeat(64), models: {
      Clinica: { findByPk: async () => ({ id_clinica: 1, estado_clinica: true, grupoClinicaId: null }) },
      CampaignWorkspaceSetting: { findAll: async () => [] },
    }, upload: () => assert.fail('The job must not fall back to a legacy advertiser') } });
  assert.deepEqual(result, { sent: false, reason: 'workspace_web_signal_authorization_changed' });
});

test('the executor routes conversion jobs to the independent background integration lane', (t) => {
  const queuePath = require.resolve('../../services/queue.service');
  const originalQueue = require.cache[queuePath];
  require.cache[queuePath] = { id: queuePath, filename: queuePath, loaded: true,
    exports: { queues: {}, createWorker: () => assert.fail('This test must not start a worker') } };
  t.after(() => {
    if (originalQueue) require.cache[queuePath] = originalQueue;
    else delete require.cache[queuePath];
  });
  const { JOB_HANDLERS } = require('../../services/jobExecutor.service');
  const { BACKGROUND_INTEGRATION_JOB_TYPES } = require('../../config/scheduledJobCatalog');
  assert.equal(typeof JOB_HANDLERS[JOB_TYPE], 'function');
  assert.ok(BACKGROUND_INTEGRATION_JOB_TYPES.includes(JOB_TYPE));
});

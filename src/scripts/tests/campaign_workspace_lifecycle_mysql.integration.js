'use strict';

// Real HTTP controllers/services and MySQL persistence. Authentication, provider
// observations are fixtures. Web receipts use the real signed intake handler,
// never a substitute for DEV login, installed-plugin or provider QA.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFile } = require('node:child_process');
const { randomBytes, randomUUID, createHash, createHmac } = require('node:crypto');
const { DataTypes } = require('sequelize');
const { withIsolatedCampaignMysql } = require('./fixtures/isolated_campaign_mysql.fixture');

withIsolatedCampaignMysql(async ({ sql, models, report, registerOwnedLoopbackServer }) => {
  const browserWidth = Number(process.env.CAMPAIGN_WORKSPACE_CHROMIUM_WIDTH || 0);
  assert.ok([0, 320, 390, 1440].includes(browserWidth), 'Use a supported Chromium viewport or omit it');
  models.Sequelize = require('sequelize');
  const modelDirectory = path.resolve(__dirname, '../../../models');
  for (const file of fs.readdirSync(modelDirectory).filter(file => file.endsWith('.js') && file !== 'index.js')) {
    const define = require(path.join(modelDirectory, file));
    if (typeof define === 'function') { const model = define(sql, DataTypes); models[model.name] = model; }
  }
  models.FormSubmissionEvent.associate(models);
  models.LeadAttributionAudit.associate(models);
  models.FlowExecutionV2.associate(models);
  models.GrupoClinica.hasMany(models.Clinica, { foreignKey: 'grupoClinicaId', as: 'clinicas' });
  const tables = ['GrupoClinica', 'Clinica', 'Usuario', 'UsuarioClinica', 'ClinicGoogleAdsAccount', 'GoogleConnectionAssignment', 'ClinicMetaAsset', 'WhatsappChannelBinding', 'SocialAdsEntity',
    'SocialAdsInsightsDaily', 'MetaSignalDelivery', 'MetaConnectionAssignment', 'MetaMarketingBrokerBinding',
    'ExternalCampaignInventory', 'ExternalCampaignAssignment', 'ExternalCampaignAssignmentAudit', 'GoogleAdsAdInventory', 'GoogleAdsAdInsightsDaily',
    'GoogleAdsAdSyncDay', 'GoogleAdsInsightsDaily', 'CampaignWorkspaceSetting', 'CampaignWorkspaceEvent',
    'IntakeConfig', 'CampaignRequest', 'CampaignOptimizationPolicy', 'CampaignWorkspaceOptimizationRun',
    'LeadIntake', 'LeadAttributionAudit', 'FormSubmissionEvent', 'WebEvent', 'WebPageDaily', 'WebClickDaily', 'WebSessionDaily', 'EconomicBudget',
    'EconomicBudgetVersion', 'EconomicBudgetEvent', 'EconomicFundingPart', 'EconomicPayment', 'EconomicConceptAdjustment', 'CitaPaciente',
    'GoogleAdsConversionUploadAttempt', 'JobRequest', 'WebPublication', 'WebArtifact', 'WebIntakeRuntimeReconciliation', 'WhatsAppWebOrigin',
    'AutomationFlowTemplateV2', 'FlowExecutionV2', 'Conversation', 'Message', 'AutomationInboundMessageClaim'];
  await sql.query('ALTER DATABASE campaign_optimization_qa CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci');
  for (const name of tables) {
    const model = models[name]; assert.ok(model, name);
    for (const attr of Object.values(model.rawAttributes)) delete attr.references;
    // sync supplies fixture tables, not the migration chain's explicit index names.
    model._indexes = model._indexes.map((index, i) => index.name?.length > 64
      ? { ...index, name: `qa_${name}_${i}` } : index);
    model.refreshAttributes(); await model.sync();
  }
  const clinic = 59, group = 5, actor = 91002, account = '1234567890';
  const { buildMarketingOriginWhere, buildLeadAttributionView } = require('../../lib/lead-attribution-view');
  const { deriveChannelKey, leadAcquisitionChannelSql } = require('../../controllers/marketingReports.controller').__testing;
  const search = { source: 'web', channel: 'organic', referrer: 'https://www.google.es/' };
  const leadOrigins = [
    { ...search, source_detail: 'tel_modal' },
    { ...search, source_detail: 'web_form', referrer: null, utm_source: ' Bing ', utm_medium: ' Organic ' },
    { source: 'seo', channel: 'organic' },
    { ...search, referrer: 'https://www.google.es/maps/place/clinic' },
    { ...search, referrer: 'https://www.google.es.example.invalid/' },
    { ...search, referrer: null, utm_source: 'google', gclid: ' ' },
    { ...search, gclid: 'google-click' },
    { ...search, fbclid: 'meta-click' },
    { ...search, ttclid: 'tiktok-click' },
    { ...search, utm_medium: 'email', utm_source: 'envios_masivos' },
  ];
  const { Op, literal } = models.Sequelize;
  const originLeads = await models.LeadIntake.bulkCreate(leadOrigins, { hooks: false });
  const idsForOrigin = async origin => (await models.LeadIntake.findAll({
    attributes: ['id'], where: buildMarketingOriginWhere(origin, Op), order: [['id', 'ASC']], raw: true,
  })).map(row => row.id);
  assert.deepEqual(await idsForOrigin('seo'), originLeads.slice(0, 3).map(lead => lead.id));
  assert.deepEqual(await idsForOrigin('web'), originLeads.slice(3, 6).map(lead => lead.id));
  const reportOrigins = await models.LeadIntake.findAll({
    attributes: [[literal(leadAcquisitionChannelSql), 'origin']], order: [['id', 'ASC']], raw: true,
  });
  assert.deepEqual(reportOrigins.map(row => row.origin), leadOrigins.map(deriveChannelKey));
  assert.deepEqual(originLeads.map(lead => buildLeadAttributionView(lead.get({ plain: true })).marketing_origin),
    ['seo', 'seo', 'seo', 'web', 'web', 'web', 'google_ads', 'meta_ads', 'tiktok_ads', 'bulk_email']);
  await models.LeadIntake.destroy({ where: { id: originLeads.map(lead => lead.id) } });
  report.checks.push('Interesados includes the same proven organic contacts as Resultados and keeps them out of the web filter on real MySQL');
  const { confirmedTreatmentValue } = require('../../services/googleTreatmentValue.service');
  const occurredAt = new Date('2026-12-01T10:00:00Z');
  const paidAt = new Date('2026-12-02T10:00:00Z');
  const paymentScope = { clinic_id: clinic, patient_id: 710 };
  const appointment = { id_cita: 101, clinica_id: clinic, paciente_id: 710, tratamiento_id: 9, estado: 'completada' };
  const budget = await models.EconomicBudget.create({ ...paymentScope, public_id: randomUUID(), number: 'QA-paid-care',
    status: 'accepted', accepted_amount: 385 });
  const link = { budget_id: budget.id, version_number: 1 };
  await models.EconomicBudgetVersion.create({ ...link, lines: [{ key: 'paid-care', treatment_id: 9, total: 385 }],
    totals: {}, payment_proposal: {}, design_config: {}, clinic_snapshot: {}, patient_snapshot: {} });
  await models.EconomicBudgetEvent.create({ ...link, event_type: 'appointment_linked', from_status: 'accepted', to_status: 'accepted', metadata: {
    appointment_id: appointment.id_cita, line_key: 'paid-care', budget_version: 1,
  } });
  const payment = await models.EconomicPayment.create({ ...paymentScope, budget_id: budget.id, budget_version: 1,
    public_id: randomUUID(), amount: 240, method: 'card', paid_at: paidAt, application: {} });
  await models.EconomicFundingPart.create({ ...paymentScope, budget_id: budget.id, budget_version: 1,
    line_key: 'paid-care', source_kind: 'payment', payment_id: payment.id, amount: 240, id: randomUUID() });
  assert.equal(await confirmedTreatmentValue(appointment, { models, occurredAt }), null);
  assert.deepEqual(await confirmedTreatmentValue(appointment, { models, valuationAt: paidAt }),
    { value: 240, currency: 'EUR', value_provenance: 'payment', value_is_fallback: false });
  const replacedAppointment = await models.CitaPaciente.create({ clinica_id: clinic, paciente_id: 710, tratamiento_id: 9,
    estado: 'cancelada', inicio: new Date(+occurredAt - 86400000), fin: new Date(+occurredAt - 82800000) });
  const replacementLink = await models.EconomicBudgetEvent.create({ ...link, event_type: 'appointment_linked', from_status: 'accepted', to_status: 'accepted',
    metadata: { appointment_id: replacedAppointment.id_cita, line_key: 'paid-care', budget_version: 1 } });
  const readValue = () => confirmedTreatmentValue(appointment, { models, valuationAt: paidAt });
  assert.equal((await readValue()).value, 240);
  await replacedAppointment.update({ estado: 'pendiente' });
  assert.equal(await readValue(), null);
  await replacedAppointment.update({ estado: 'reprogramada', care_started_at: occurredAt });
  assert.equal(await readValue(), null);
  await replacedAppointment.update({ care_started_at: null });
  const earlierDelivery = await models.GoogleAdsConversionUploadAttempt.create({
    dedupeKey: '9'.repeat(64), clinicaId: clinic, assignmentScope: 'clinic', status: 'accepted', eventName: 'treatment_completed',
    eventId: `appointment-${replacedAppointment.id_cita}-treatment-completed`,
  });
  assert.equal(await readValue(), null);
  await earlierDelivery.update({ status: 'skipped' });
  assert.equal((await readValue()).value, 240);
  await earlierDelivery.destroy();
  await replacementLink.destroy();
  await replacedAppointment.destroy();
  report.checks.push('a paid replacement appointment can use its confirmed value when the released booking had no care or prior Google upload');
  await payment.update({ status: 'voided' });
  assert.equal(await confirmedTreatmentValue(appointment, { models, valuationAt: paidAt }), null);
  report.checks.push('late payments use the real MySQL budget allocation and voided payments are excluded');
  await sql.query('ALTER TABLE ClinicGoogleAdsAccounts MODIFY COLUMN clinicaId INT NOT NULL');
  const groupRepair = require('../../../migrations/20260928180000-repair-google-ads-group-account-nullability');
  await groupRepair.up(sql.getQueryInterface());
  await groupRepair.up(sql.getQueryInterface());
  report.checks.push('group account nullability repair succeeds on real MySQL and is idempotent');
  const domain = 'campaign-lifecycle.example.invalid', url = `https://${domain}/landing`;
  await models.GrupoClinica.create({ id_grupo: group, nombre_grupo: 'Grupo ficticio QA' });
  await models.Clinica.bulkCreate([
    { id_clinica: clinic, grupoClinicaId: group, nombre_clinica: 'Clinica ficticia QA', estado_clinica: true },
    { id_clinica: 71, grupoClinicaId: group, nombre_clinica: 'Clinica sin acceso QA', estado_clinica: true },
  ]);
  await models.UsuarioClinica.create({ id_usuario: actor, id_clinica: clinic, rol_clinica: 'agencia', estado_invitacion: 'aceptada' });
  Object.assign(process.env, { INTAKE_VERIFICATION_ATTESTATION_SECRET: randomBytes(32).toString('hex'),
    CAMPAIGN_WORKSPACE_ACTIVATION_ENABLED: 'true', CAMPAIGN_WORKSPACE_OPTIMIZATION_ENABLED: 'false',
    CAMPAIGN_GOOGLE_LEAD_SYNC_ENABLED: 'false', JOBS_WORKER_ENABLED: 'false', JOBS_CRON_LEADER: 'false',
    JOBS_AUTO_START: 'false', RUNTIME_ROLE: 'backend', JOB_RUNTIME_NAMESPACE: 'qa-workspace-lifecycle' });
  const { createWorkspaceConfigurationHandlers, createWorkspaceHandler } = require('../../controllers/campaignWorkspace.controller');
  const { loadWorkspacePreparation } = require('../../services/campaignWorkspacePreparation.service');
  const { activateWorkspace } = require('../../services/campaignWorkspaceActivation.service');
  const { workspaceSignalDecision } = require('../../services/campaignWorkspaceSignalPolicy.service');
  const { resolveWorkspaceSignalRoute } = require('../../services/campaignWorkspaceSignalRouting.service');
  const { requestSetupChecks, runDestinationRefresh, enqueueDestinationRefreshes, JOB_TYPE, SETUP_ORIGIN, ORIGIN } = require('../../services/campaignWorkspaceDestinationRefresh.service');
  const { hasMarketingClinicScopeAccess, getAccessibleMarketingClinicIds } = require('../../lib/marketingScopeAccess');
  const { buildVerificationConfigHash, issueVerificationAttestation } = require('../../lib/intake-verification-attestation');
  const verifiedSite = (clinicId, host, formCaptureEnabled = true, phoneCaptureEnabled = false, webEventsEnabled = false) => {
    const record = { clinic_id: clinicId, assignment_scope: 'clinic', domains: [host], hmac_key: randomBytes(32).toString('hex'),
      config: { features: { consent_mode_enabled: true, consent_provider: 'clinicaclick',
        form_intercept_enabled: formCaptureEnabled, tel_modal_enabled: phoneCaptureEnabled, webevents_enabled: webEventsEnabled },
        texts: { legal_url: '/legal', cookies_url: '/cookies', privacy_url: '/privacy' } } };
    const configHash = buildVerificationConfigHash({ scopeType: 'clinic', scopeId: clinicId, domains: record.domains,
      config: record.config, hmacKey: record.hmac_key });
    const issued = issueVerificationAttestation({ scopeType: 'clinic', scopeId: clinicId, domain: host, configHash,
      signals: { installed: true, runtime_compatible: true, runtime_version: '3.3.2', consent_mode_detected: true,
        google_consent_mode_detected: true, legal_urls_detected: true,
        legal_pages: Object.fromEntries(['legal', 'cookies', 'privacy'].map(key => [key, { configured: true, reachable: true }])) } });
    assert.ok(issued.token);
    record.config.snippet_verification = { attestations_by_domain: { [host]: issued.token } };
    return record;
  };
  const { landingPages, loadLandingInstallations, refreshLandingChecks } = require('../../services/campaignWorkspaceLandingChecks.service');
  async function observePage(clinicId, pageUrl, inspect = async () => ({ status: 'verified' })) {
    const installations = await loadLandingInstallations({ models, selectedClinics: [{ id_clinica: clinicId }], groups: [] });
    const checked = await refreshLandingChecks({ models, installation: installations.get(clinicId),
      campaign: { destination: 'web', destinationComplete: true, destinationCheckedAt: new Date().toISOString(), urls: [pageUrl] },
      inspect, authorize: async () => true });
    assert.equal(checked, 1);
  }
  const accessOptions = { membershipModel: models.UsuarioClinica, globalAdminCheck: () => false };
  const hasAccess = input => hasMarketingClinicScopeAccess({ ...input, ...accessOptions });
  const scheduledChecks = [];
  let partialSignalEvidence = null;
  const prepare = options => loadWorkspacePreparation(partialSignalEvidence
    ? { ...options, loadEvidence: partialSignalEvidence.loadEvidence, loadSignalReview: partialSignalEvidence.loadSignalReview }
    : options);
  const handlers = createWorkspaceConfigurationHandlers({ models, hasAccess,
    prepare, activate: options => activateWorkspace(partialSignalEvidence
      ? { ...options, loadPreparation: prepare, loadSignalReview: partialSignalEvidence.loadSignalReview,
        resolveRoute: partialSignalEvidence.resolveRoute }
      : options),
    requestReception: options => requestSetupChecks({ ...options, schedule: async jobId => { scheduledChecks.push(jobId); } }) });
  const { ingestLead, receiveIntakeEvent, registerWhatsappOrigin } = require('../../controllers/intake.controller');
  const { loadCampaignWorkspace, loadWebEvidence } = require('../../services/campaignWorkspace.service');
  const { JOB_TYPE: WEB_SIGNAL_JOB } = require('../../services/campaignWorkspaceWebSignalJob.service');
  const express = require('express'), asyncHandler = require('express-async-handler'), jwt = require('jsonwebtoken');
  const secret = randomBytes(32), token = jwt.sign({ userId: actor }, secret, { expiresIn: 600 });
  const app = express(); app.use(express.json({ verify: (req, res, body) => { req.rawBody = body; } }));
  app.post('/api/intake/leads', ingestLead);
  app.post('/api/intake/events', receiveIntakeEvent);
  app.post('/api/intake/whatsapp-origin', registerWhatsappOrigin);
  app.use((req, res, next) => {
    try { req.userData = jwt.verify((req.headers.authorization || '').replace(/^Bearer /, ''), secret, { algorithms: ['HS256'] }); next(); }
    catch { res.status(401).json({ error: 'qa_authentication_required' }); }
  });
  const base = '/api/marketing/campaign-workspace';
  app.get(base, asyncHandler(createWorkspaceHandler({ models, hasAccess,
    // Reports exclude today. Advance only the report clock, never the receipt or lead timestamps.
    load: options => loadCampaignWorkspace({ ...options, now: new Date(Date.now() + 86400000) }),
    accessibleClinics: input => getAccessibleMarketingClinicIds({ ...input, ...accessOptions }) })));
  for (const [method, suffix, handler] of [['get', '/configuration', 'get'], ['put', '/configuration', 'put'],
    ['get', '/preparation', 'preparation'], ['post', '/preparation/reception-check', 'requestReception'],
    ['put', '/preferences', 'preferences'], ['put', '/activation', 'activate']]) {
    app[method](base + suffix, asyncHandler(handlers[handler]));
  }
  const unexpected = [];
  app.use((error, req, res, next) => { unexpected.push(error.message); res.status(500).json({ error: error.message }); });
  const server = http.createServer(app), agent = new http.Agent({ keepAlive: false });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); registerOwnedLoopbackServer(server);
  report.requests = 0;
  const request = (method, suffix, body, { scope = String(clinic), authenticated = true, intake = false, signingKey = null } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body); report.requests++;
    const req = http.request({ host: '127.0.0.1', port: server.address().port, agent, method,
      path: intake ? `/api/intake/${intake === true ? 'leads' : intake}` : `${base}${suffix}?${new URLSearchParams({ scope })}`,
      headers: { ...(authenticated ? { authorization: `Bearer ${token}` } : {}),
        ...(signingKey ? { 'x-cc-signature': createHmac('sha256', signingKey).update(data).digest('hex') } : {}),
        ...(data === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }) } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()), headers: res.headers }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject); if (data !== null) req.write(data); req.end();
  });
  const ok = async promise => { const result = await promise; assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.headers['cache-control'], 'private, no-store'); return result.body; };
  const activation = preparation => ({ expected_version: preparation.configuration.version, preparation_revision: preparation.revision,
    mode: 'measurement', signals: { enabled: false }, confirmed: true });
  try {
    assert.equal((await request('GET', '/configuration', undefined, { authenticated: false })).status, 401);
    assert.equal((await request('GET', '/configuration', undefined, { scope: '71' })).status, 403);
    assert.equal((await request('GET', '/configuration', undefined, { scope: 'group:5' })).status, 403);
    const empty = await ok(request('GET', '/configuration'));
    assert.equal(empty.configuration.version, 0); assert.deepEqual(empty.accounts, []);
    assert.equal((await ok(request('GET', '/preparation'))).receptionReady, false);
    assert.equal(await models.CampaignWorkspaceSetting.count(), 0);
    report.checks.push('empty workspace reads do not create configuration; anonymous, foreign clinic and incomplete group access are refused');

    await models.ClinicGoogleAdsAccount.create({ clinicaId: clinic, assignmentScope: 'clinic', googleConnectionId: 2,
      customerId: account, descriptiveName: 'Cuenta ficticia QA', currencyCode: 'EUR', isActive: true });
    const campaign = await models.ExternalCampaignInventory.create({ provider: 'google_ads', customer_id: account, campaign_id: '200',
      campaign_name: 'Campana ficticia QA', status: 'ENABLED', last_seen_at: new Date() });
    const accounts = [{ provider: 'google_ads', account_id: account, include_future: true, campaign_ids: [] }];
    const saves = await Promise.all([1, 2].map(() => request('PUT', '/configuration', { expected_version: 0, accounts })));
    assert.deepEqual(saves.map(row => row.status).sort(), [200, 409]);
    assert.equal(saves.find(row => row.status === 409).body.error, 'workspace_version_conflict');
    assert.equal(await models.CampaignWorkspaceSetting.count(), 1); assert.equal(await models.CampaignWorkspaceEvent.count(), 1);
    assert.equal((await ok(request('PUT', '/configuration', { expected_version: 1, accounts }))).changed, false);
    assert.equal(await models.CampaignWorkspaceEvent.count(), 1);
    const config = await ok(request('GET', '/configuration'));
    assert.deepEqual(config.configuration.accounts, accounts); assert.equal(config.campaigns[0].clinicId, clinic);
    report.checks.push('concurrent first saves serialize to one setting/event and a 409; reload preserves selection; repeated save is idempotent');

    const preferences = { mode: 'measurement', signals: { enabled: false, events: [] }, optimization: null };
    await ok(request('PUT', '/preferences', { expected_version: 1, preferences }));
    assert.equal((await ok(request('PUT', '/preferences', { expected_version: 2, preferences }))).changed, false);
    assert.equal(await models.CampaignWorkspaceEvent.count(), 2);
    let preparation = await ok(request('GET', '/preparation'));
    assert.equal(preparation.campaigns[0].reason, 'destination_unverified');
    const record = verifiedSite(clinic, domain, false);
    const site = await models.IntakeConfig.create(verifiedSite(clinic, domain, false));
    await campaign.update({ destination_detection: { workspace_google: { version: 1, source: 'workspace_google_ads',
      status: 'checked', complete: true, checked_at: new Date().toISOString(), kind: 'web', urls: [url], forms: [] } } });
    preparation = await ok(request('GET', '/preparation'));
    assert.equal(preparation.receptionReady, false);
    assert.equal(preparation.campaigns[0].reason, 'web_landing_check_required');
    assert.equal(preparation.campaigns[0].webPages[0].status, 'pending');
    const homepage = `https://${domain}/`;
    const interruptedScan = { destination: 'web', destinationComplete: true, destinationCheckedAt: new Date().toISOString(),
      urls: [homepage, url] };
    const installations = await loadLandingInstallations({ models, selectedClinics: [{ id_clinica: clinic }], groups: [] });
    await assert.rejects(refreshLandingChecks({ models, campaign: interruptedScan, installation: installations.get(clinic),
      authorize: async () => true, inspect: async page => {
        if (page.url === url) throw Object.assign(new Error(), { code: 'workspace_destination_site_rate_limited' });
        return { status: 'verified' };
      } }), { code: 'workspace_destination_site_rate_limited' });
    const afterThrottle = await loadLandingInstallations({ models, selectedClinics: [{ id_clinica: clinic }], groups: [] });
    assert.deepEqual(landingPages(interruptedScan, afterThrottle.get(clinic), new Date()).map(page => page.status),
      ['verified', 'pending']);
    report.checks.push('a hosting limit preserves the completed page in MySQL and leaves the throttled ad page pending');
    assert.equal((await ok(request('GET', '/preparation'))).campaigns[0].webPages[0].status, 'pending');
    await observePage(clinic, url, async page => {
      assert.equal(page.url, url);
      return { status: 'verified', contact_actions: { form: false, phone: true, whatsapp: true, booking: 'form_detected' } };
    });
    preparation = await ok(request('GET', '/preparation'));
    assert.equal(preparation.campaigns[0].reason, 'web_capture_required');
    assert.deepEqual(preparation.campaigns[0].webPages[0].contactActions,
      { form: false, phone: true, whatsapp: true, booking: 'form_detected' });
    assert.equal(preparation.campaigns[0].webPages[0].formCaptureDisabled, true);
    assert.match(preparation.campaigns[0].detail, /formularios detectados con la captura de ClinicaClick desactivada/);
    assert.equal(preparation.campaigns[0].webPages[0].received, false);
    report.checks.push('a home-page check leaves the ad URL pending; its own check exposes disabled capture and a new site signature invalidates the observations');
    await site.update({ config: record.config, hmac_key: record.hmac_key });
    assert.equal((await ok(request('GET', '/preparation'))).campaigns[0].webPages[0].status, 'pending');
    await observePage(clinic, url, async () => ({ status: 'verified', server_form: true,
      contact_actions: { form: false, phone: false, whatsapp: false, booking: 'form_detected' } }));
    preparation = await ok(request('GET', '/preparation'));
    assert.equal(preparation.receptionReady, false); assert.equal(preparation.campaigns[0].reason, 'web_reception_unverified');
    assert.equal(preparation.campaigns[0].webPages[0].formCaptureDisabled, undefined);
    const premature = await request('PUT', '/activation', activation(preparation));
    assert.equal(premature.status, 409); assert.equal(premature.body.error, 'workspace_reception_pending');
    report.checks.push('a verified server-side booking path with both browser switches off is prepared; actual receipt is required before activation');

    await models.FormSubmissionEvent.create({ clinic_id: clinic, page_url: url, submitted_at: new Date(), form_id: 'orphan-fixture' });
    const foreignLead = await models.LeadIntake.create({ clinica_id: 71, source: 'web', nombre: 'Contacto ficticio ajeno' });
    await models.FormSubmissionEvent.create({ clinic_id: clinic, lead_intake_id: foreignLead.id,
      page_url: url, submitted_at: new Date(), form_id: 'foreign-fixture' });
    assert.equal((await ok(request('GET', '/preparation'))).receptionReady, false);
    report.checks.push('a form event without a CRM lead or linked to a foreign clinic cannot mark reception ready');

    const formUrl = `https://${domain}/pedir-cita/`;
    const submission = { clinic_id: clinic, source: 'web', source_detail: 'web_form', channel: 'paid', event_id: 'qa-lifecycle-form',
      external_source: 'wordpress_appointment', external_id: 'qa-lifecycle-form', page_url: formUrl,
      attribution: { google_ads_customer_id: account, google_ads_campaign_id: '200', gclid: 'click-ficticio', landing_url: url },
      consent: { version: 'consent_mode_v2', consent_provider: 'clinicaclick', contact: 'granted', marketing: true,
        ad_storage: 'granted', ad_user_data: 'denied', google_ads_user_data: 'denied', google_ads_click_measurement: 'granted' },
      form_submission: { form_id: 'bs-pedir-cita', page_url: formUrl,
        fields: { nombre: 'Contacto ficticio QA', email: 'qa@example.invalid' } } };
    const submit = (body = submission, signingKey = record.hmac_key) => request('POST', '', body,
      { intake: true, authenticated: false, signingKey });
    const beforeLeadCount = await models.LeadIntake.count(), beforeReceiptCount = await models.FormSubmissionEvent.count();
    assert.equal((await submit(submission, null)).status, 401);
    assert.equal((await submit(submission, 'wrong-fictitious-key')).status, 401);
    assert.equal((await submit({ ...submission, page_url: 'https://foreign.example.invalid/landing' })).status, 403);
    assert.equal(await models.LeadIntake.count(), beforeLeadCount);
    assert.equal(await models.FormSubmissionEvent.count(), beforeReceiptCount);
    assert.equal((await ok(request('GET', '/preparation'))).receptionReady, false);
    const accepted = await submit(); assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    const lead = await models.LeadIntake.findByPk(accepted.body.id);
    assert.equal(lead.clinica_id, clinic); assert.equal(lead.email, 'qa@example.invalid');
    assert.equal(lead.google_ads_customer_id, account); assert.equal(lead.google_ads_campaign_id, '200');
    assert.equal(lead.consentimiento_canal.google_ads_click_measurement, 'granted');
    assert.equal(lead.page_url, formUrl); assert.equal(lead.landing_url, url);
    assert.equal(lead.campana_id, null);
    assert.equal(await models.LeadIntake.count(), beforeLeadCount + 1);
    assert.equal(await models.FormSubmissionEvent.count({ where: { lead_intake_id: lead.id, clinic_id: clinic } }), 1);
    const { LEAD_PATIENT_CONTEXT_TYPE } = require('../../lib/lead-patient-context');
    const leadAudits = await models.LeadAttributionAudit.findAll({ where: { lead_intake_id: lead.id }, raw: true });
    assert.equal(leadAudits.filter(audit => audit.attribution_steps?.type === LEAD_PATIENT_CONTEXT_TYPE).length, 1);
    assert.equal(leadAudits.filter(audit => audit.attribution_steps?.type !== LEAD_PATIENT_CONTEXT_TYPE).length, 1);
    const duplicate = await submit(); assert.equal(duplicate.status, 409, JSON.stringify(duplicate.body));
    assert.equal(duplicate.body.id, lead.id); assert.equal(await models.LeadIntake.count(), beforeLeadCount + 1);
    assert.equal(await models.FormSubmissionEvent.count({ where: { lead_intake_id: lead.id, clinic_id: clinic } }), 1);
    assert.equal(await models.GoogleAdsConversionUploadAttempt.count(), 0);
    assert.equal(await models.JobRequest.count(), 0);
    report.checks.push('signed appointment form preserves its Google campaign and original landing, uses one lead and receipt after retry, and makes no advertising job before authorization');
    const stale = await request('PUT', '/activation', activation(preparation));
    assert.equal(stale.status, 409); assert.equal(stale.body.error, 'workspace_preparation_changed');
    preparation = await ok(request('GET', '/preparation')); assert.equal(preparation.receptionReady, true);
    assert.equal((await ok(request('GET', '/preparation'))).revision, preparation.revision);
    const active = await ok(request('PUT', '/activation', activation(preparation)));
    assert.equal(active.configuration.activation.mode, 'measurement'); assert.equal(active.configuration.activation.signals.enabled, false);
    assert.equal(active.configuration.version, 3);
    const restored = await ok(request('GET', '/preparation'));
    assert.equal(restored.existing.mode, 'connect_only'); assert.equal(restored.receptionReady, true);
    assert.equal((await models.IntakeConfig.findOne()).config.features.form_intercept_enabled, false);
    assert.deepEqual((await models.CampaignWorkspaceEvent.findAll({ order: [['version', 'ASC']] })).map(row => row.event_type),
      ['accounts_selected', 'preferences_saved', 'measurement_activated']);
    const summary = await ok(request('GET', ''));
    assert.equal(summary.report.rows.length, 1); assert.equal(summary.report.healthBlocks.length, 6);
    assert.equal(summary.report.current.leads, 1);
    assert.doesNotMatch(JSON.stringify(summary), /Contacto ficticio QA|attestations_by_domain/);
    assert.equal(JSON.stringify(summary).includes(record.hmac_key), false);
    assert.equal(await models.JobRequest.count(), 0);
    report.checks.push('SQL receipt join changes the review revision; fresh review activates measurement without signals/jobs, preserves web settings and restores the real report with six health blocks');

    const laterCampaign = await models.ExternalCampaignInventory.create({ provider: 'google_ads', customer_id: account, campaign_id: '201',
      campaign_name: 'Nueva campana ficticia', status: 'ENABLED', last_seen_at: new Date() });
    const expanded = await ok(request('GET', '/preparation'));
    assert.equal(expanded.counts.total, 2); assert.equal(expanded.counts.ready, 1); assert.equal(expanded.receptionReady, false);
    await laterCampaign.update({ status: 'PAUSED' });
    const withInactive = await ok(request('GET', '/preparation'));
    assert.equal(withInactive.counts.inactive, 1); assert.equal(withInactive.receptionReady, true);
    assert.equal(withInactive.configuration.accounts[0].include_future, true);
    const historical = await ok(request('GET', ''));
    assert.ok(historical.report.rows.some(row => row.campaign.campaign_id === '201' && row.campaign.paused));
    await laterCampaign.update({ status: 'ENABLED' });
    const resumed = await ok(request('GET', '/preparation'));
    assert.equal(resumed.receptionReady, false); assert.notEqual(resumed.revision, withInactive.revision);
    report.checks.push('a paused campaign remains in the SQL report and returns to the readiness review after resuming');
    await ok(request('PUT', '/configuration', { expected_version: 3,
      accounts: [{ ...accounts[0], include_future: false, campaign_ids: ['200'] }] }));
    const narrowed = await ok(request('GET', '/preparation'));
    assert.equal(narrowed.counts.total, 1); assert.equal(narrowed.receptionReady, true);
    const version = narrowed.configuration.version, eventsBefore = await models.CampaignWorkspaceEvent.count();
    models.CampaignWorkspaceEvent.addHook('beforeCreate', 'qa-audit-failure', () => { throw Error('fictitious_audit_failure'); });
    const rejected = await request('PUT', '/configuration', { expected_version: version, accounts: [] });
    models.CampaignWorkspaceEvent.removeHook('beforeCreate', 'qa-audit-failure');
    assert.equal(rejected.status, 500); assert.deepEqual(unexpected.splice(0), ['fictitious_audit_failure']);
    assert.equal((await models.CampaignWorkspaceSetting.findOne()).version, version);
    assert.equal(await models.CampaignWorkspaceEvent.count(), eventsBefore);
    assert.equal((await ok(request('GET', '/preparation'))).counts.total, 1);
    report.checks.push('future campaigns appear unprepared without extending receipt proof; explicit exclusion persists; failed audit rolls back selection and version');
    await models.GrupoClinica.create({ id_grupo: 6, nombre_grupo: 'Grupo agregado ficticio' });
    for (const id of [81, 82]) {
      await models.Clinica.create({ id_clinica: id, grupoClinicaId: 6, nombre_clinica: 'Sede ficticia ' + id, estado_clinica: true });
      await models.UsuarioClinica.create({ id_usuario: actor, id_clinica: id, rol_clinica: 'agencia', estado_invitacion: 'aceptada' });
    }
    const groupAccount = '9876543210';
    const shared = await models.ClinicGoogleAdsAccount.create({ clinicaId: null, grupoClinicaId: 6, assignmentScope: 'group',
      googleConnectionId: 2, customerId: groupAccount, descriptiveName: 'Cuenta compartida ficticia', currencyCode: 'EUR', isActive: true });
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    for (const [index, id] of [81, 82, null].entries()) {
      const campaignId = '300' + index;
      const inventory = await models.ExternalCampaignInventory.create({ provider: 'google_ads', customer_id: groupAccount,
        campaign_id: campaignId, campaign_name: id ? 'Visita compartida' : 'Pendiente sin sede', status: 'ENABLED', last_seen_at: new Date() });
      if (id) await models.ExternalCampaignAssignment.create({ inventory_id: inventory.id, provider: 'google_ads', customer_id: groupAccount,
        campaign_id: campaignId, grupo_clinica_id: 6, clinica_id: id, status: 'active' });
      await models.GoogleAdsInsightsDaily.create({ clinicGoogleAdsAccountId: shared.id, clinicaId: id, customerId: groupAccount,
        campaignId, date, costMicros: [40, 60, 20][index] * 1e6 });
      for (let n = 0; id && n < index + 2; n++) await models.LeadIntake.create({ clinica_id: id, source: 'google_ads',
        channel: 'paid', google_ads_customer_id: groupAccount, google_ads_campaign_id: campaignId, nombre: 'Contacto ficticio agregado' });
    }
    const groupResult = await ok(request('GET', '', undefined, { scope: 'group:6' }));
    assert.equal(groupResult.accounts.length, 1); assert.equal(groupResult.accounts[0].sharedOutsideScope, false);
    assert.equal(groupResult.report.rows.length, 3); assert.equal(groupResult.report.current.spend, 100); assert.equal(groupResult.report.current.leads, 5);
    const unassigned = groupResult.report.rows.find(row => !row.campaign.assigned);
    assert.equal(unassigned.current.spend, 20); assert.equal(unassigned.current.leads, null);
    assert.equal(groupResult.report.healthBlocks.length, 6);
    assert.equal(new Set(groupResult.report.rows.map(row => row.campaign.id)).size, 3);
    const north = await ok(request('GET', '', undefined, { scope: '81' }));
    assert.equal(north.report.rows.length, 1); assert.equal(north.report.rows[0].campaign.clinicId, 81);
    assert.equal(north.report.current.spend, 40); assert.equal(north.report.current.leads, 2);
    assert.equal(north.accounts[0].sharedOutsideScope, true);
    assert.doesNotMatch(JSON.stringify(north), /3001|3002|Pendiente sin sede|Contacto ficticio agregado/);
    const all = await ok(request('GET', '', undefined, { scope: 'all' }));
    assert.equal(all.report.rows.length, 4); assert.equal(all.report.current.leads, 6);
    assert.equal(all.report.current.spend, null, 'A clinic with missing investment keeps the aggregate unavailable');
    assert.equal((await request('GET', '/configuration', undefined, { scope: 'all' })).status, 400);
    report.checks.push('group, clinic and all HTTP reports use SQL assignments; shared campaigns count once, unassigned totals stay excluded and absent investment remains unknown');
    await models.UsuarioClinica.update({ estado_invitacion: 'pendiente' }, { where: { id_usuario: actor, id_clinica: 82 } });
    assert.equal((await request('GET', '', undefined, { scope: 'group:6' })).status, 403);
    assert.equal((await request('GET', '', undefined, { scope: '81,82' })).status, 403);
    const reduced = await ok(request('GET', '', undefined, { scope: 'all' }));
    assert.equal(reduced.report.rows.length, 2); assert.equal(reduced.report.current.leads, 3);
    assert.doesNotMatch(JSON.stringify(reduced), /3001|3002|Pendiente sin sede/);
    assert.equal(await models.CampaignWorkspaceEvent.count(), eventsBefore);
    report.checks.push('revoking one group member immediately removes its campaigns from all, refuses explicit group/CSV and leaves configuration audits unchanged');
    await models.UsuarioClinica.update({ estado_invitacion: 'pendiente' }, { where: { id_usuario: actor } });
    assert.equal((await request('GET', '/configuration')).status, 403);
    assert.equal((await request('PUT', '/configuration', { expected_version: version, accounts: [] })).status, 403);
    assert.equal(await models.CampaignWorkspaceEvent.count(), eventsBefore);
    assert.equal(await models.JobRequest.count(), 0); assert.deepEqual(unexpected, []);
    report.checks.push('revoked membership refuses subsequent reads/writes; no business job or provider request is needed for this lifecycle');
    await models.Usuario.create({ id_usuario: actor, nombre: 'Editor ficticio' });
    await models.UsuarioClinica.update({ estado_invitacion: 'aceptada' }, { where: { id_usuario: actor, id_clinica: [81, 82] } });
    const groupScope = { scope: 'group:6' };
    const groupSelection = [{ provider: 'google_ads', account_id: groupAccount, include_future: true, campaign_ids: [] }];
    await ok(request('PUT', '/configuration', { expected_version: 0, accounts: groupSelection }, groupScope));
    delete process.env.CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED;
    delete process.env.CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES;
    const resumedCampaign = await models.ExternalCampaignInventory.findOne({
      where: { provider: 'google_ads', customer_id: groupAccount, campaign_id: '3001' },
    });
    await resumedCampaign.update({ status: 'PAUSED' });
    await ok(request('PUT', '/preferences', { expected_version: 1, preferences }, groupScope));
    assert.equal(await models.JobRequest.count(), 1);
    assert.equal(scheduledChecks.length, 1);
    report.checks.push('saving the measurement draft persists a reception job before the browser visits preparation');
    const groupPreparation = await ok(request('GET', '/preparation', undefined, groupScope));
    assert.equal(groupPreparation.automaticReceptionCheck, true);
    assert.equal(groupPreparation.receptionReady, false);
    const concurrentChecks = await Promise.all([1, 2].map(() => ok(request('POST', '/preparation/reception-check', {}, groupScope))));
    assert.deepEqual(concurrentChecks, Array(2).fill({ success: true, pending: 1 }));
    const jobs = await models.JobRequest.findAll({ raw: true });
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].requested_by, actor);
    assert.equal(jobs[0].type, JOB_TYPE);
    assert.equal(jobs[0].origin, SETUP_ORIGIN);
    assert.equal(jobs[0].payload.account_id, groupAccount);
    assert.equal(jobs[0].payload.initial_google, true);
    assert.deepEqual(scheduledChecks, [jobs[0].id]);
    assert.deepEqual(unexpected, []);
    report.checks.push('concurrent setup requests lock one MySQL workspace and create one scoped destination job without exposing lead or advertising data');
    await models.JobRequest.update({ status: 'completed' }, { where: { id: jobs[0].id } });
    await resumedCampaign.update({ status: 'ENABLED' });
    const afterResume = await Promise.all([1, 2].map(() => ok(request('POST', '/preparation/reception-check', {}, groupScope))));
    assert.deepEqual(afterResume, Array(2).fill({ success: true, pending: 1 }));
    const newerJob = await models.JobRequest.findOne({ where: { status: 'pending', origin: SETUP_ORIGIN }, raw: true });
    assert.ok(newerJob && newerJob.id !== jobs[0].id);
    assert.equal(newerJob.payload.selection_revision, jobs[0].payload.selection_revision);
    assert.equal(await models.JobRequest.count(), 2);
    assert.deepEqual(scheduledChecks, [jobs[0].id, newerJob.id]);
    report.checks.push('a campaign resumed within the setup cooldown produces one new durable check with the same account selection');

    const independentSites = [];
    const siteActions = [
      { form: false, phone: true, whatsapp: true, booking: 'form_detected' },
      { form: false, phone: true, whatsapp: true, booking: 'unverified' },
    ];
    for (const [index, clinicId] of [81, 82].entries()) {
      const campaignId = '300' + index;
      const host = `sede-${clinicId}.example.invalid`;
      const pageUrl = `https://${host}/contacto`;
      const installation = await models.IntakeConfig.create(verifiedSite(clinicId, host));
      independentSites.push(installation);
      await models.ExternalCampaignInventory.update({ destination_detection: { workspace_google: { version: 1,
        source: 'workspace_google_ads', status: 'checked', complete: true, checked_at: new Date().toISOString(),
        kind: 'web', urls: [pageUrl], forms: [] } } }, { where: { provider: 'google_ads', customer_id: groupAccount, campaign_id: campaignId } });
      await observePage(clinicId, pageUrl, async () => ({ status: 'verified',
        contact_actions: siteActions[index] }));
      const receipt = await request('POST', '', { clinic_id: clinicId, source: 'web', channel: 'paid',
        event_id: `qa-grupo-web-${clinicId}`, google_ads_customer_id: groupAccount, google_ads_campaign_id: campaignId,
        page_url: pageUrl, consent: false, form_submission: { form_id: 'fixture-group-form',
          page_url: pageUrl, fields: { nombre: 'Interesado ficticio del grupo', email: `sede-${clinicId}@example.invalid` } } }, {
        intake: true, authenticated: false, signingKey: installation.hmac_key,
      });
      assert.equal(receipt.status, 201, JSON.stringify(receipt.body));
      assert.equal(Number((await models.LeadIntake.findByPk(receipt.body.id)).clinica_id), clinicId);
      const withReceipt = await ok(request('GET', '/preparation', undefined, groupScope));
      assert.equal(withReceipt.counts.ready, index + 1);
      assert.equal(withReceipt.receptionReady, false);
      if (index === 0) {
        const campaignPage = result => result.campaigns.find(check => check.campaign.campaign_id === campaignId).webPages[0];
        assert.equal(campaignPage(withReceipt).received, true);
        assert.equal(campaignPage(withReceipt).attributed, false);
        await models.LeadAttributionAudit.create({ lead_intake_id: receipt.body.id, attribution_steps: {
          web_ad_identity: { version: 1, verified_by: 'workspace_web_ad_inventory', provider: 'google_ads',
            clinic_id: clinicId, account_id: groupAccount, campaign_id: campaignId, ad_id: '31', adgroup_id: '32',
            intake_config_id: Number(installation.id), web_fingerprint: 'a'.repeat(64), verified_at: new Date().toISOString() },
        } });
        const withAudit = await ok(request('GET', '/preparation', undefined, groupScope));
        assert.equal(campaignPage(withAudit).attributed, true);
        assert.equal(withAudit.revision, withReceipt.revision);
        report.checks.push('a signed form on an exact advertised page confirms reception; an audited identity confirms attribution while preserving the confirmation revision');
        const early = await request('PUT', '/activation', activation(withReceipt), groupScope);
        assert.equal(early.status, 200);
        assert.equal(early.body.configuration.activation.partial_reception, true);
        assert.deepEqual(early.body.configuration.activation.account_authorizations,
          [{ provider: 'google_ads', account_id: groupAccount, include_future: false, campaign_ids: [campaignId] }]);
      }
    }
    const withUnassigned = await ok(request('GET', '/preparation', undefined, groupScope));
    assert.equal(withUnassigned.counts.unassigned, 1);
    assert.equal(withUnassigned.partialReception.ready, 2);
    assert.ok(withUnassigned.partialReception.pending >= 1);
    await ok(request('PUT', '/configuration', { expected_version: withUnassigned.configuration.version,
      accounts: [{ ...groupSelection[0], include_future: false, campaign_ids: ['3000', '3001'] }] }, groupScope));

    const reviewed = await ok(request('GET', '/preparation', undefined, groupScope));
    assert.equal(reviewed.receptionReady, true);
    report.checks.push('both signed forms allow verified campaigns to continue while the unassigned campaign keeps the group review partial; explicitly selecting only the verified campaigns completes it');
    const secondSite = independentSites[1];
    await secondSite.update(verifiedSite(secondSite.clinic_id, secondSite.domains[0]));
    await observePage(secondSite.clinic_id, `https://${secondSite.domains[0]}/contacto`,
      async () => ({ status: 'verified', contact_actions: siteActions[1] }));
    const renewed = await ok(request('GET', '/preparation', undefined, groupScope));
    assert.equal(renewed.configuration.version, reviewed.configuration.version);
    assert.deepEqual(renewed.campaigns, reviewed.campaigns);
    assert.notEqual(renewed.revision, reviewed.revision);
    assert.equal(JSON.stringify(renewed).includes(secondSite.hmac_key), false);
    const staleGroup = await request('PUT', '/activation', activation(reviewed), groupScope);
    assert.equal(staleGroup.status, 409);
    assert.equal(staleGroup.body.error, 'workspace_preparation_changed');
    report.checks.push('renewing one verified web installation invalidates the group confirmation while its reception and selection stay unchanged');

    const localSetting = await models.CampaignWorkspaceSetting.create({ id: randomUUID(), updated_by_user_id: actor,
      scope_type: 'clinic', scope_id: 82, version: 4,
      accounts: groupSelection, preferences, activation: { schema_version: 2, mode: 'measurement', status: 'active', signals: { enabled: false } } });
    const confirmGroup = activation(renewed);
    const ownMeasurement = await request('PUT', '/activation', confirmGroup, groupScope);
    assert.equal(ownMeasurement.status, 409);
    assert.equal(ownMeasurement.body.error, 'workspace_group_clinic_measurement_exists');
    assert.equal((await localSetting.reload()).version, 4);
    await localSetting.destroy();
    const groupSettingBefore = await models.CampaignWorkspaceSetting.findOne({ where: { scope_type: 'group', scope_id: 6 }, raw: true });
    const snapshotSite = async site => createHash('sha256').update(JSON.stringify((await site.reload()).get({ plain: true }))).digest('hex');
    const sitesBeforeActivation = await Promise.all(independentSites.map(snapshotSite));
    models.CampaignWorkspaceEvent.addHook('beforeCreate', 'qa-group-audit-failure', () => { throw Error('fictitious_group_audit_failure'); });
    try {
      const rolledBack = await request('PUT', '/activation', confirmGroup, groupScope);
      assert.equal(rolledBack.status, 500);
      assert.deepEqual(unexpected.splice(0), ['fictitious_group_audit_failure']);
    } finally { models.CampaignWorkspaceEvent.removeHook('beforeCreate', 'qa-group-audit-failure'); }
    assert.deepEqual(await models.CampaignWorkspaceSetting.findByPk(groupSettingBefore.id, { raw: true }), groupSettingBefore);
    assert.equal(await models.CampaignWorkspaceEvent.count({ where: { setting_id: groupSettingBefore.id, event_type: 'measurement_activated' } }), 1);
    const competingConfirmations = await Promise.all([1, 2].map(() => request('PUT', '/activation', confirmGroup, groupScope)));
    assert.deepEqual(competingConfirmations.map(result => result.status).sort(), [200, 409]);
    assert.equal(competingConfirmations.find(result => result.status === 409).body.error, 'workspace_version_conflict');
    const activeGroup = competingConfirmations.find(result => result.status === 200).body.configuration;
    assert.equal(activeGroup.activation.status, 'active');
    assert.equal(activeGroup.activation.signals.enabled, false);
    assert.equal(await models.CampaignWorkspaceEvent.count({ where: { setting_id: groupSettingBefore.id, event_type: 'measurement_activated' } }), 2);
    assert.equal(await models.IntakeConfig.count({ where: { assignment_scope: 'group', group_id: 6 } }), 0);
    assert.deepEqual(await Promise.all(independentSites.map(snapshotSite)), sitesBeforeActivation);
    report.checks.push('an existing clinic mandate is protected; a failed audit rolls back and concurrent confirmations save one group mandate without changing either website');

    const metaId = '8812345678', google = { provider: 'google_ads', account_id: groupAccount };
    const meta = { provider: 'meta_ads', account_id: metaId };
    await models.ClinicMetaAsset.create({ grupoClinicaId: 6, assignmentScope: 'group', metaConnectionId: 4,
      assetType: 'ad_account', metaAssetId: 'act_' + metaId, metaAssetName: 'Meta ficticia QA', isActive: true });
    const metaCampaign = await models.ExternalCampaignInventory.create({ provider: 'meta_ads', customer_id: metaId,
      campaign_id: '4000', campaign_name: 'Meta de la sede ficticia', status: 'ACTIVE', last_seen_at: new Date() });
    await models.ExternalCampaignAssignment.create({ inventory_id: metaCampaign.id, provider: 'meta_ads', customer_id: metaId,
      campaign_id: '4000', grupo_clinica_id: 6, clinica_id: 82, status: 'active' });
    const fullReception = process.env.CAMPAIGN_WORKSPACE_CHROMIUM_FULL_RECEPTION === '1';
    const googleSelection = fullReception
      ? [{ ...groupSelection[0], include_future: false, campaign_ids: ['3000', '3001'] }] : groupSelection;
    process.env.META_MARKETING_ADS_SYNC_ENABLED = 'true';
    process.env.META_MARKETING_LEADGEN_ENABLED = 'true';
    await ok(request('PUT', '/configuration', { expected_version: activeGroup.version,
      accounts: [...googleSelection, { ...meta, include_future: true, campaign_ids: [] }] }, groupScope));
    const draft = await ok(request('GET', '/configuration', undefined, groupScope));
    await ok(request('PUT', '/preferences', { expected_version: draft.configuration.version,
      preferences: { ...preferences, signals: { enabled: true, events: ['lead'] } } }, groupScope));
    const savedSetupJobs = await models.JobRequest.findAll({ where: { origin: SETUP_ORIGIN }, raw: true });
    const metaSetup = savedSetupJobs.find(job => job.payload.initial_meta);
    assert.equal(metaSetup.payload.account_id, metaId);
    assert.equal(metaSetup.payload.initial_meta, true);
    assert.equal(metaSetup.origin, SETUP_ORIGIN);
    assert.equal(metaSetup.requested_by, actor);
    delete process.env.META_MARKETING_ADS_SYNC_ENABLED;
    delete process.env.META_MARKETING_LEADGEN_ENABLED;
    report.checks.push('adding a Meta Ads account starts first destination discovery through the selected clinic without enabling any delivery');
    const googleSetup = savedSetupJobs.find(job => job.type === 'campaign_workspace_google_first_check');
    assert.equal(googleSetup.payload.account_id, groupAccount);
    assert.deepEqual(googleSetup.payload.clinic_ids, [81, 82]);
    assert.equal(googleSetup.requested_by, actor);
    assert.equal(scheduledChecks.at(-1), googleSetup.id);
    report.checks.push('saving conversion preferences queues the first Google conversion check without waiting for a browser or changing delivery');

    process.env.CAMPAIGN_WORKSPACE_META_CAPI_DESTINATION_CHECK_ENABLED = 'true';
    await metaCampaign.update({ destination_detection: { source: 'workspace_meta_graph', kind: 'lead_form',
      read_method: 'ads', status: 'checked', complete: true, checked_at: new Date().toISOString(), urls: [] } });
    await Promise.all([1, 2].map(() => ok(request('POST', '/preparation/reception-check', {}, groupScope))));
    const { JOB_TYPES: firstCheckJobs, firstCheckRequest, runFirstCheck } = require('../../services/campaignWorkspaceFirstCheck.service');
    const metaChecks = await models.JobRequest.findAll({ where: { type: firstCheckJobs.meta_ads, origin: SETUP_ORIGIN }, raw: true });
    assert.equal(metaChecks.length, 1);
    const [metaCheck] = metaChecks;
    assert.deepEqual(metaCheck.payload.clinic_ids, [81, 82]);
    assert.equal(metaCheck.requested_by, actor);
    assert.equal(scheduledChecks.filter(id => id === metaCheck.id).length, 1);
    const backgroundCheck = await runFirstCheck(metaCheck.payload, metaCheck, { models, hasAccess,
      checkMeta: async options => {
        assert.equal(options.background, true);
        assert.equal(options.input.account_id, metaId);
        assert.equal(options.input.automatic, true);
        assert.equal(await options.hasAccess({ userId: actor, clinicIds: [81, 82], access: 'write' }), true);
        return { success: true, capi_access: { targets: [{ clinic_id: 82, verified: true }] } };
      },
    });
    assert.deepEqual(backgroundCheck, { status: 'completed', checked: true });
    const checkTime = Date.now();
    const resumingTime = new Date(checkTime + 2 * 60 * 60 * 1000);
    const recheck = { models, hasAccess, now: () => new Date(checkTime),
      checkMeta: async () => ({ success: true, credential_recheck_at: resumingTime.toISOString(),
        capi_access: { targets: [{ clinic_id: 82, verified: false, setup_pending: true, check_issue: 'check_unavailable' }] } }) };
    assert.deepEqual(await runFirstCheck(metaCheck.payload, { ...metaCheck, attempts: 1 }, recheck),
      { status: 'waiting', nextAllowedAt: resumingTime, reason: 'workspace_meta_credential_pending' });
    assert.deepEqual(await runFirstCheck(metaCheck.payload, { ...metaCheck, attempts: metaCheck.max_attempts }, recheck),
      { status: 'completed', checked: true });
    assert.deepEqual((await models.CampaignWorkspaceSetting.findOne({ where: { scope_type: 'group', scope_id: 6 }, raw: true })).activation,
      { ...activeGroup.activation, signal_revision: activeGroup.version });

    const { checkBrokerPreparation, currentProof, projection, CHECK_LEASE_MS } = require('../../services/campaignWorkspaceCapiPreparation.service');
    const recoverySetting = await models.CampaignWorkspaceSetting.create({ id: randomUUID(), updated_by_user_id: actor,
      scope_type: 'group', scope_id: 90, version: 1, accounts: [], preferences: null, activation: null });
    const destinations = [
      { clinicId: 81, clinicName: 'Centro A', datasetId: '51', sourceKey: 'web-a', hasNative: true, webCampaigns: [] },
      { clinicId: 82, clinicName: 'Centro B', datasetId: '52', sourceKey: 'web-b', hasNative: true, webCampaigns: [] },
    ];
    let recoverAt = checkTime, approved = false, deliveryAllowed = false;
    const inspected = [];
    const loadCapiContext = async transaction => ({ accountId: metaId, catalogueOnly: true, capiFingerprint: 'qa-recovery-scope',
      events: ['schedule'], setting: await models.CampaignWorkspaceSetting.findByPk(recoverySetting.id,
        transaction ? { transaction, lock: transaction.LOCK.UPDATE } : {}) });
    const runCapi = async () => checkBrokerPreparation({ models, scope: { clinicIds: [81, 82], groupId: 90 }, actorId: actor,
      input: { automatic: true, expected_version: Number((await loadCapiContext()).setting.version) }, permitted: async () => {},
      loadContext: loadCapiContext, loadTargets: async () => destinations, now: () => new Date(recoverAt), background: true,
      broker: { async check(_, clinicId, datasetId) {
        inspected.push(clinicId);
        if (clinicId === 82 && !approved) throw Object.assign(new Error('approval pending in fixture'), { code: 'secret_unavailable' });
        return { clinicId, datasetId, datasetReadVerified: true, credentialVerified: true, deliveryVerified: false,
          destinationRevision: '1'.repeat(64), eligibleEvents: clinicId === 81 || deliveryAllowed ? ['Schedule'] : [], eligibleWebOrigins: [] };
      } },
    });
    const initialMeta = await runCapi();
    recoverAt = Date.parse(initialMeta.credentialRecheck);
    approved = true;
    const eventModel = models.CampaignWorkspaceEvent;
    eventModel.addHook('beforeCreate', 'qa-capi-recovery', event => {
      if (event.setting_id === recoverySetting.id && event.event_type === 'meta_capi_check_completed') throw Error('qa-capi-commit-interrupted');
    });
    try { await assert.rejects(runCapi(), /qa-capi-commit-interrupted/); }
    finally { eventModel.removeHook('beforeCreate', 'qa-capi-recovery'); }
    const interrupted = await loadCapiContext();
    const during = projection(currentProof(interrupted, destinations, new Date(recoverAt)), destinations, new Date(recoverAt), interrupted.events);
    assert.equal(during.status, 'checking');
    assert.deepEqual(during.targets.map(row => row.verified), [false, false]);
    assert.deepEqual(during.targets.map(row => row.previously_verified), [true, undefined]);
    await assert.rejects(runCapi(), { code: 'workspace_meta_check_busy' });
    recoverAt += CHECK_LEASE_MS;
    const recovered = await runCapi();
    assert(recovered.proof.targets.every(row => row.verified));
    assert.deepEqual(inspected, [81, 82, 82, 82]);
    assert.equal(recovered.proof.targets[1].delivery_setup_pending, true);
    assert.equal(recovered.proof.targets[0].delivery_setup_pending, undefined);
    assert.deepEqual((await runCapi()).proof, recovered.proof);
    assert.deepEqual(inspected, [81, 82, 82, 82]);
    recoverAt = Date.parse(recovered.credentialRecheck);
    deliveryAllowed = true;
    const ready = await runCapi();
    assert.deepEqual(inspected, [81, 82, 82, 82, 82]);
    assert.deepEqual(ready.proof.targets.map(row => row.eligible_events), [['schedule'], ['schedule']]);
    assert.equal(ready.credentialRecheck, undefined);
    assert.equal((await loadCapiContext()).setting.activation, null);
    report.checks.push('MySQL preserves verified Meta clinics across an interrupted commit and rechecks only the pending clinic after the lease expires');
    report.checks.push('MySQL retries a verified pixel with no delivery policy and picks up eligible events without rechecking the ready clinic or activating delivery');
    delete process.env.CAMPAIGN_WORKSPACE_META_CAPI_DESTINATION_CHECK_ENABLED;
    await metaCampaign.update({ destination_detection: null });
    report.checks.push('concurrent setup requests persist one first Meta pixel check; the worker reads the account in its current clinic scope without activating delivery');

    const renewingGroup = await models.CampaignWorkspaceSetting.findOne({ where: { scope_type: 'group', scope_id: 6 } });
    const originalSignalPreparation = renewingGroup.signal_preparation;
    const due = new Date(checkTime + 30000);
    await renewingGroup.update({ signal_preparation: { ...originalSignalPreparation,
      google_ads: { [groupAccount]: { status: 'checked', expires_at: due.toISOString() } } } });
    try {
      const observed = renewingGroup.get({ plain: true });
      const renewal = firstCheckRequest({ setting: observed, provider: 'google_ads', accountId: groupAccount,
        campaigns: [{ provider: 'google_ads', account_id: groupAccount, campaign_id: '3000',
          clinicId: 81, assigned: true, status: 'ENABLED' }],
        clinicIds: [81, 82], actorId: actor, now: new Date(checkTime), env: process.env, origin: SETUP_ORIGIN, scheduled: true });
      const { enqueueUniqueJobRequest } = require('../../services/jobRequests.service');
      const repository = { JobRequestModel: models.JobRequest, sequelizeInstance: sql };
      const stored = await enqueueUniqueJobRequest(renewal, repository);
      assert.equal(stored.created, true);
      assert.equal(stored.job.status, 'waiting');
      assert.equal(stored.job.next_run_at.toISOString(), due.toISOString());
      assert.equal((await enqueueUniqueJobRequest(renewal, repository)).created, false);
      let verified = 0;
      const execute = at => runFirstCheck(stored.job.payload, stored.job, { models, hasAccess, now: () => at, checkGoogle: async () => {
        verified++;
        return { success: true };
      } });
      assert.equal((await execute(new Date(+due - 1))).reason, 'already_checked');
      assert.deepEqual(await execute(due), { status: 'completed', checked: true });
      assert.equal(verified, 1);
      report.checks.push('scheduled Google preparation persists one waiting renewal in MySQL and rechecks exactly when the saved proof expires');
    } finally {
      await renewingGroup.update({ signal_preparation: originalSignalPreparation });
    }

    const routeChecks = [];
    const checkedAt = Date.now() - 1500;
    partialSignalEvidence = {
      loadEvidence: async options => {
        const evidence = await loadWebEvidence(options);
        if (!fullReception) {
          const unverifiedGoogle = options.campaigns.find(row => row.provider === 'google_ads' && row.campaign_id === '3001');
          assert.ok(unverifiedGoogle);
          const web = evidence.get(unverifiedGoogle.id);
          evidence.set(unverifiedGoogle.id, { ...web,
            webPages: web.webPages.map(page => ({ ...page, received: false })),
            reception: { checked: true, ready: false, detail: 'Aún no consta un contacto en este destino.' } });
        }
        for (const campaign of options.campaigns.filter(row => row.provider === 'meta_ads' && row.assigned)) {
          campaign.destination = 'native';
          evidence.set(campaign.id, { reception: { checked: true, ready: true, detail: 'Formulario ficticio comprobado.' } });
        }
        return evidence;
      },
      loadSignalReview: async () => ({
        review: { enabled: true, ready: false, accounts: [{ ...google, ready: true, status: 'ready', error: null,
          checked_at: new Date(checkedAt).toISOString(), expires_at: new Date(checkedAt + 86400000).toISOString(),
          events: [{ event: 'lead', ready: true, destination_id: '900', destination_name: 'Interesados de prueba' }] },
        { ...meta, ready: false, status: 'pending', error: 'workspace_signal_rollout_pending', events: [] }] },
        authorization: null, readyAuthorization: { schema_version: 1, clinic_ids: [81, 82],
          destinations: [{ ...google, events: [{ event: 'lead', destination_id: '900' }] }] },
      }),
      resolveRoute: options => resolveWorkspaceSignalRoute({ ...options, verify: async ({ clinicId, accountId, setting }) => {
        assert.equal(setting.scope_type, 'group');
        assert.equal(Number(setting.scope_id), 6);
        routeChecks.push([accountId, clinicId]);
        return { destinationId: '900', grant: { connection: { id: 2, accessToken: 'offline-fixture' }, grantFingerprint: 'fixture-grant' } };
      } }),
    };
    process.env.CAMPAIGN_WORKSPACE_ACTIVATION_ENABLED = 'false';
    process.env.CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES = 'group:29:google_ads:987';
    const closedOutsidePilot = await ok(request('GET', '/preparation', undefined, groupScope));
    assert.equal(closedOutsidePilot.activationAvailable, false);
    const closedAttempt = await request('PUT', '/activation', {
      ...activation(closedOutsidePilot), signals: { enabled: true, accounts: [google] },
    }, groupScope);
    assert.equal(closedAttempt.status, 409);
    assert.equal(closedAttempt.body.error, 'workspace_activation_deployment_pending');
    process.env.CAMPAIGN_WORKSPACE_GOOGLE_SELF_SERVICE_ENABLED = 'true';
    const mixed = await ok(request('GET', '/preparation', undefined, groupScope));
    assert.equal(mixed.activationAvailable, true);
    assert.equal(mixed.optimizationAvailable, false);
    assert.equal(mixed.receptionReady, fullReception);
    const expectedCampaigns = fullReception ? ['3000', '3001'] : ['3000'];
    const coverage = fullReception ? mixed.partialSignalCoverage : mixed.partialReception.signals;
    assert.deepEqual(coverage, { accounts: [google], wouldRemoveActiveCampaigns: false,
      campaignRefs: mixed.campaigns.filter(row => expectedCampaigns.includes(row.campaign.campaign_id)).map(row => row.campaign.id) });
    const authorizeSignals = { ...activation(mixed), signals: { enabled: true, accounts: [google] } };
    const wrongAccount = await request('PUT', '/activation', { ...authorizeSignals, signals: { enabled: true, accounts: [meta] } }, groupScope);
    assert.equal(wrongAccount.status, 409);
    assert.equal(wrongAccount.body.error, 'workspace_signal_preparation_required');
    const readJobs = () => models.JobRequest.findAll({ attributes: ['type', 'origin'], order: [['id', 'ASC']], raw: true });
    const jobsBeforeActivation = await readJobs();
    if (browserWidth) {
      await new Promise((resolve, reject) => {
        const run = execFile(process.execPath, [path.join(__dirname, 'fixtures', 'campaign_workspace_chromium.fixture.cjs')],
          { timeout: 90000, maxBuffer: 32768, env: { PATH: process.env.PATH } }, error => error ? reject(error) : resolve());
        run.stdin.on('error', () => {});
        run.stdin.end(JSON.stringify({ actor, token, apiPort: server.address().port, group: 6, clinics: [81, 82],
          expected: authorizeSignals, fullReception, width: browserWidth, artifacts: report.root,
          chromiumPort: Number(process.env.CAMPAIGN_WORKSPACE_CHROMIUM_PORT || 9228),
          origin: process.env.CAMPAIGN_WORKSPACE_CHROMIUM_ORIGIN || 'http://localhost:4203' }));
      });
      report.checks.push('published Angular confirms the authorized subset with the real HTTP controller, reloads it and opens the persisted health report');
    } else await ok(request('PUT', '/activation', authorizeSignals, groupScope));
    const mixedActive = await ok(request('GET', '/configuration', undefined, groupScope));
    assert.deepEqual(mixedActive.configuration.activation.signals.accounts, [google]);
    assert.deepEqual(routeChecks, fullReception ? [[groupAccount, 81], [groupAccount, 82]] : [[groupAccount, 81]]);
    const persisted = await models.CampaignWorkspaceSetting.findOne({ where: { scope_type: 'group', scope_id: 6 }, raw: true });
    assert.equal(persisted.accounts.length, 2);
    const decision = (account, campaignId) => workspaceSignalDecision({ setting: persisted, provider: account.provider,
      accountId: account.account_id, campaignId, eventName: 'lead' });
    assert.equal(decision(google, '3000').allowed, true);
    assert.equal(decision(google, '3001').allowed, fullReception);
    assert.equal(decision(meta, '4000').reason, 'workspace_signal_rollout_pending');
    const mixedReport = await ok(request('GET', '', undefined, groupScope));
    assert.equal(mixedReport.report.healthBlocks.length, 6);
    assert.ok(mixedReport.report.rows.some(row => row.campaign.provider === 'meta_ads' && row.campaign.campaign_id === '4000'));
    assert.notEqual(mixedReport.report.healthBlocks.find(block => block.id === 'signals').tone, 'good');
    const replay = await request('PUT', '/activation', authorizeSignals, groupScope);
    assert.equal(replay.status, 409);
    assert.equal(replay.body.error, 'workspace_version_conflict');
    assert.equal(await models.CampaignWorkspaceEvent.count({ where: { setting_id: persisted.id, event_type: 'measurement_activated' } }), 3);
    assert.deepEqual(await readJobs(), [...jobsBeforeActivation,
      { type: 'google_data_manager_diagnostics', origin: 'marketing:google_measurement_activated' }]);
    delete process.env.CAMPAIGN_WORKSPACE_GOOGLE_SELF_SERVICE_ENABLED;
    assert.equal(decision(google, '3000').reason, 'workspace_signal_rollout_pending');
    assert.equal((await ok(request('GET', '/preparation', undefined, groupScope))).activationAvailable, false);
    report.checks.push('Google self-service works through HTTP outside the pilot; Meta stays closed, the route and audit are checked, and disabling self-service stops delivery');
    delete process.env.CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES;
    process.env.CAMPAIGN_WORKSPACE_ACTIVATION_ENABLED = 'true';

    const phonePage = `https://${domain}/call-only?option=1`;
    const callCampaign = { id: 'g:fixture:phone', provider: 'google_ads', account_id: account, clinicId: clinic,
      campaign_id: campaign.campaign_id, assigned: true, destination: 'web', destinationComplete: true,
      destinationCheckedAt: new Date().toISOString(), urls: [phonePage] };
    const phoneSite = verifiedSite(clinic, domain, false, true);
    await site.update({ config: phoneSite.config, hmac_key: phoneSite.hmac_key });
    await observePage(clinic, phonePage);
    const phoneEvidence = async (campaign = callCampaign) => (await loadWebEvidence({ models, campaigns: [campaign],
      selectedClinics: [{ id_clinica: clinic, grupoClinicaId: group }], groups: [group],
      scope: { clinicIds: [clinic] }, now: new Date() })).get(campaign.id);
    const reception = async campaign => (await phoneEvidence(campaign)).webReception;
    const phoneContact = { clinic_id: clinic, page_url: phonePage + '&gclid=fictional',
      source: 'web', source_detail: 'tel_modal', event_name: 'Contact', event_id: 'qa-phone-contact',
      lead_data: { nombre: 'Contacto de prueba', telefono: '34600000004' }, consent: { contact: true, ad_user_data: 'denied' } };
    assert.equal((await reception()).state, 'pending_confirmation');
    assert.equal((await submit(phoneContact, 'wrong-fictitious-key')).status, 401);
    const wrongKind = await submit({ ...phoneContact, event_id: 'qa-click', event_name: 'CallInitiated',
      lead_data: { ...phoneContact.lead_data, telefono: '34600000005' } }, phoneSite.hmac_key);
    assert.equal(wrongKind.status, 201);
    const missingPhone = await submit({ ...phoneContact, event_id: 'qa-missing-phone',
      lead_data: { nombre: 'Contacto de prueba', email: 'no-phone@example.invalid' } }, phoneSite.hmac_key);
    assert.equal(missingPhone.status, 201);
    assert.equal((await reception()).ready, false);
    const received = await submit(phoneContact, phoneSite.hmac_key);
    assert.equal(received.status, 201, JSON.stringify(received.body));
    assert.equal((await reception()).state, 'verified');
    assert.equal((await phoneEvidence()).webPages[0].attributed, false);
    await models.LeadAttributionAudit.create({ lead_intake_id: received.body.id, attribution_steps: {
      web_ad_identity: { version: 1, verified_by: 'workspace_web_ad_inventory', provider: 'google_ads',
        clinic_id: clinic, account_id: account, campaign_id: callCampaign.campaign_id, ad_id: '31', adgroup_id: '32',
        intake_config_id: Number(site.id), web_fingerprint: 'a'.repeat(64), verified_at: new Date().toISOString() },
    } });
    assert.equal((await phoneEvidence()).webPages[0].attributed, true);
    assert.equal((await reception({ ...callCampaign, urls: [phonePage.replace('option=1', 'option=2')] })).ready, false);
    assert.equal(await models.FormSubmissionEvent.count({ where: { lead_intake_id: received.body.id } }), 0);
    assert.equal((await submit(phoneContact, phoneSite.hmac_key)).status, 409);
    assert.equal(await models.GoogleAdsConversionUploadAttempt.count(), 0);
    report.checks.push('a signed, saved phone modal contact verifies its destination with only phone capture on; invalid signature, missing phone, a call click and a different page cannot verify it');

    const secondPage = phonePage.replace('option=1', 'option=2');
    await observePage(clinic, secondPage);
    const repeat = { ...phoneContact, event_id: 'qa-phone-contact-return', page_url: secondPage };
    const repeatCampaign = { ...callCampaign, urls: [secondPage] };
    const leadCount = await models.LeadIntake.count();
    const receiptWhere = { lead_intake_id: received.body.id, 'attribution_steps.web_contact_receipt': 'tel_modal' };
    assert.equal((await reception(repeatCampaign)).ready, false);
    assert.equal((await submit({ ...repeat, domain, page_url: 'https://foreign.example.invalid/landing' }, phoneSite.hmac_key)).status, 409);
    assert.equal(await models.LeadAttributionAudit.count({ where: receiptWhere }), 1);
    const repeated = await Promise.all([submit(repeat, phoneSite.hmac_key), submit(repeat, phoneSite.hmac_key)]);
    for (const result of repeated) {
      assert.equal(result.status, 409);
      assert.equal(result.body.id, received.body.id);
    }
    assert.equal((await reception(repeatCampaign)).state, 'verified');
    assert.equal((await phoneEvidence(repeatCampaign)).webPages[0].attributed, false);
    report.checks.push('the SQL audit ties attribution to the original phone contact while a later submission only verifies reception');
    assert.equal(await models.LeadIntake.count(), leadCount);
    assert.equal(await models.LeadAttributionAudit.count({ where: receiptWhere }), 2);
    assert.equal((await models.LeadIntake.findByPk(received.body.id)).page_url, phoneContact.page_url);
    assert.equal(await models.GoogleAdsConversionUploadAttempt.count(), 0);
    assert.equal(await models.JobRequest.count({ where: { type: WEB_SIGNAL_JOB } }), 0);

    const foreignHost = 'second-clinic.example.invalid';
    const foreignPhoneSite = await models.IntakeConfig.create(verifiedSite(71, foreignHost, false, true));
    const foreignContact = await submit({ ...phoneContact, clinic_id: 71, page_url: `https://${foreignHost}/landing` }, foreignPhoneSite.hmac_key);
    assert.equal(foreignContact.status, 201);
    assert.notEqual(foreignContact.body.id, received.body.id);
    assert.equal((await models.LeadIntake.findByPk(foreignContact.body.id)).clinica_id, 71);
    report.checks.push('repeat phone contacts verify their own page once in the existing clinic lead; another clinic never reuses that lead or its origin');

    const metaWebAccount = '9912345678', metaWebCampaign = '99101';
    await models.ClinicMetaAsset.create({ clinicaId: clinic, assignmentScope: 'clinic', metaConnectionId: 9,
      assetType: 'ad_account', metaAssetId: `act_${metaWebAccount}`, isActive: true });
    await models.MetaConnectionAssignment.create({ scopeKey: `clinic:${clinic}`, assignmentScope: 'clinic', clinicaId: clinic,
      metaConnectionId: 9, status: 'active', connectedAt: new Date() });
    await models.ExternalCampaignInventory.create({ provider: 'meta_ads', customer_id: metaWebAccount, campaign_id: metaWebCampaign,
      campaign_name: 'Campaña web ficticia de Meta', status: 'ACTIVE', last_seen_at: new Date() });
    const landing = `https://${domain}/ads/cita-meta/`;
    await observePage(clinic, landing);
    const metaBooking = { ...submission, event_id: 'qa-meta-appointment', external_id: 'qa-meta-appointment',
      attribution: { cc_meta_account_id: metaWebAccount, cc_meta_campaign_id: metaWebCampaign, landing_url: landing },
      form_submission: { ...submission.form_submission, fields: { nombre: 'Solicitud ficticia Meta', email: 'booking-meta@example.invalid' } } };
    const result = await submit(metaBooking, phoneSite.hmac_key);
    assert.equal(result.status, 201, JSON.stringify(result.body));
    const savedMetaReceipt = { lead_intake_id: result.body.id };
    const { loadWebReceiptEvidence } = require('../../services/campaignWorkspaceReception.service');
    const metaDestination = { id: 'm:qa:appointment', clinicId: clinic, assigned: true, destination: 'web',
      destinationComplete: true, destinationCheckedAt: new Date().toISOString(),
      provider: 'meta_ads', account_id: metaWebAccount, campaign_id: metaWebCampaign, urls: [landing] };
    const readBooking = async (target = metaDestination) => (await loadWebReceiptEvidence({ models,
      campaigns: [target], captureByClinic: new Map() })).get(target.id);
    assert.equal((await readBooking()).ready, true);
    assert.equal((await readBooking({ ...metaDestination, campaign_id: '99102' })).ready, false);
    const metaEvidence = (await loadWebEvidence({ models, campaigns: [metaDestination],
      selectedClinics: [{ id_clinica: clinic, grupoClinicaId: group }], groups: [group],
      scope: { clinicIds: [clinic] }, now: new Date() })).get(metaDestination.id);
    assert.equal(metaEvidence.reception.state, 'verified');
    assert.deepEqual(metaEvidence.webPages, [{ received: true, attributed: true, status: 'verified', url: landing }]);
    for (const replay of await Promise.all([submit(metaBooking, phoneSite.hmac_key), submit(metaBooking, phoneSite.hmac_key)])) {
      assert.equal(replay.status, 409); assert.equal(replay.body.id, result.body.id);
    }
    assert.equal(await models.FormSubmissionEvent.count({ where: savedMetaReceipt }), 1);
    const foreignBookingPage = `https://${foreignHost}/pedir-cita/`;
    const foreignBooking = { ...metaBooking, clinic_id: 71, event_id: 'qa-meta-appointment-foreign', external_id: 'qa-meta-appointment-foreign',
      page_url: foreignBookingPage, attribution: { ...metaBooking.attribution, landing_url: `https://${foreignHost}/ads/cita-meta/` },
      form_submission: { ...metaBooking.form_submission, page_url: foreignBookingPage } };
    const foreignResult = await submit(foreignBooking, foreignPhoneSite.hmac_key);
    assert.equal(foreignResult.status, 201);
    assert.notEqual(foreignResult.body.id, result.body.id);
    assert.equal((await models.LeadIntake.findByPk(foreignResult.body.id)).clinica_id, 71);
    assert.equal((await readBooking({ ...metaDestination, clinicId: 71, urls: [foreignBooking.attribution.landing_url] })).ready, false);
    assert.equal(await models.JobRequest.count({ where: { type: WEB_SIGNAL_JOB } }), 0);
    report.checks.push('signed Meta appointment verifies its original ad and clinic; replay preserves one form receipt and the same contact in another clinic stays separate');

    const formLanding = `https://${domain}/ads/captacion/?oferta=ficticia`;
    const formPage = `https://${domain}/contacto/`;
    await observePage(clinic, formLanding);
    const formDestination = { ...metaDestination, id: 'm:qa:contact-form', urls: [formLanding] };
    const browserForm = { ...metaBooking, external_source: 'web', event_id: 'qa-cross-page-form',
      external_id: 'qa-cross-page-form', page_url: formPage, landing_url: formLanding,
      attribution: { ...metaBooking.attribution, landing_url: formLanding },
      form_submission: { ...metaBooking.form_submission, page_url: formPage,
        fields: { nombre: 'Formulario ficticio', email: 'contact-form@example.invalid' } } };
    assert.equal((await readBooking(formDestination)).ready, false);
    const receivedForm = await submit(browserForm, phoneSite.hmac_key);
    assert.equal(receivedForm.status, 201, JSON.stringify(receivedForm.body));
    assert.equal((await readBooking(formDestination)).ready, true);
    assert.equal((await readBooking({ ...formDestination, campaign_id: '99102' })).ready, false);
    assert.equal((await readBooking({ ...formDestination, urls: [formLanding.replace('ficticia', 'otra')] })).ready, false);
    assert.equal(await models.JobRequest.count({ where: { type: WEB_SIGNAL_JOB } }), 0);
    report.checks.push('an ordinary cross-page form verifies its original exact offer and assigned campaign without triggering an advertising job');

    const renderedSite = verifiedSite(clinic, domain, true, true, true);
    await site.update({ config: renderedSite.config, hmac_key: renderedSite.hmac_key });
    const renderUrl = `https://${domain}/ads/ficha/?oferta=ficticia`;
    const staticActions = { form: false, phone: true, whatsapp: false };
    await observePage(clinic, renderUrl, async () => ({ status: 'verified', contact_actions: staticActions }));
    const renderedCampaign = { ...metaDestination, urls: [renderUrl] };
    const renderEvidence = async () => (await loadWebEvidence({ models, campaigns: [renderedCampaign],
      selectedClinics: [{ id_clinica: clinic, grupoClinicaId: group }], groups: [group],
      scope: { clinicIds: [clinic] }, now: new Date() })).get(renderedCampaign.id);
    const renderedEvent = { clinic_id: clinic, domain, event_name: 'ViewContent', page_url: renderUrl,
      first_party_only: true, consent: { analytics_storage: 'granted' }, contact_action_inventory: {
        version: 1, page_url: renderUrl, actions: { phone: true, whatsapp: true, booking: true, form: true },
      } };
    const reportRendered = (body, signingKey = renderedSite.hmac_key) => request('POST', '', body,
      { intake: 'events', authenticated: false, signingKey });
    const acceptRendered = async body => {
      const response = await reportRendered(body);
      assert.equal(response.status, 200, JSON.stringify(response.body));
    };
    assert.equal((await reportRendered(renderedEvent, 'wrong-key')).status, 401);
    for (const body of [
      { ...renderedEvent, consent: { analytics_storage: 'denied' } },
      { ...renderedEvent, contact_action_inventory: { ...renderedEvent.contact_action_inventory, page_url: renderUrl.replace('ficticia', 'otra') } },
      { ...renderedEvent, contact_action_inventory: { ...renderedEvent.contact_action_inventory, actions: { form: true, name: 'Ficticio' } } },
    ]) await acceptRendered(body);
    assert.deepEqual((await renderEvidence()).webPages[0].contactActions, staticActions);
    const configurationDate = (await site.reload()).updated_at;
    await acceptRendered({ ...renderedEvent, page_url: `${renderUrl}&gclid=prueba-ficticia` });
    const storedEvidence = await renderEvidence();
    assert.deepEqual(storedEvidence.webPages, [{ url: renderUrl, status: 'verified', received: false, attributed: false,
      reception: 'awaiting_contact',
      contactActions: { form: true, phone: true, whatsapp: true, booking: 'unverified' } }]);
    assert.equal(storedEvidence.reception.state, 'pending_confirmation');
    assert.deepEqual((await site.reload()).updated_at, configurationDate);
    const storageBeforeReplay = JSON.stringify(site.config.campaign_landing_checks);
    await acceptRendered(renderedEvent);
    assert.equal(JSON.stringify((await site.reload()).config.campaign_landing_checks), storageBeforeReplay);
    assert.equal(await models.LeadIntake.count({ where: { page_url: renderUrl } }), 0);
    report.checks.push('a signed consented event adds rendered actions to the exact offer without confirming reception, duplicating storage or collecting field data');

    const bookingClick = { ...renderedEvent, event_name: 'BookingClick', first_party_only: false,
      google_ads_customer_id: account, google_ads_campaign_id: campaign.campaign_id,
      gclid: 'ficticio-ignorado', page_url: `${renderUrl}&email=discard@example.invalid`,
      event_data: { email: 'discard@example.invalid' } };
    const googleAttemptsBeforeClicks = await models.GoogleAdsConversionUploadAttempt.count();
    const metaDeliveriesBeforeClicks = await models.MetaSignalDelivery.count();
    const submitClick = (eventId, changes) => acceptRendered({ ...bookingClick, event_id: eventId, ...changes });
    await submitClick('booking-unknown-consent', { consent: null });
    await submitClick('booking-other-site', { page_url: 'https://other.example.invalid/ads/destination' });
    await submitClick('booking-analytics-only', { consent: { analytics_storage: 'granted' } });
    const allowMarketing = { analytics_storage: 'granted', marketing: true };
    await submitClick('booking-attributed', { consent: allowMarketing });
    await submitClick('booking-conflicting-source', { consent: allowMarketing,
      cc_meta_account_id: metaWebAccount, cc_meta_campaign_id: metaWebCampaign });
    const clicks = await models.WebEvent.findAll({ where: { event_type: 'booking_click' }, order: [['id', 'ASC']], raw: true });
    assert.deepEqual(clicks.map(row => row.event_id), ['booking-analytics-only', 'booking-attributed', 'booking-conflicting-source']);
    assert.deepEqual(clicks.map(row => row.google_ads_campaign_id), [null, campaign.campaign_id, null]);
    for (const click of clicks) {
      assert.equal(click.page_url, renderUrl);
      assert.equal(click.gclid, null);
      assert.equal(Boolean(click.consent_ad_user_data), false);
      assert.equal(click.metadata?.email, undefined);
    }
    assert.equal((await renderEvidence()).webPages[0].received, false);
    assert.equal((await renderEvidence()).webPages[0].attributed, false);
    assert.equal(await models.JobRequest.count({ where: { type: WEB_SIGNAL_JOB } }), 0);
    assert.equal(await models.GoogleAdsConversionUploadAttempt.count(), googleAttemptsBeforeClicks);
    assert.equal(await models.MetaSignalDelivery.count(), metaDeliveriesBeforeClicks);
    const clickDay = new Date().toISOString().slice(0, 10);
    await require('../../services/webEvents.service').aggregateWebEvents({ clinicId: clinic, start: clickDay, end: clickDay });
    const dailyClicks = await models.WebClickDaily.findOne({ where: { clinic_id: clinic, page_url: renderUrl, click_type: 'booking_click' } });
    assert.equal(Number(dailyClicks.clicks), 3);
    report.checks.push('booking clicks preserve only the consented account and campaign, stay on the signed site, and never confirm receipt or prepare advertising delivery');

    const assignmentGroup = 17, assignmentAccount = '1029384756';
    const assignmentScope = { scope: `group:${assignmentGroup}` };
    partialSignalEvidence = null;
    await models.GrupoClinica.create({ id_grupo: assignmentGroup, nombre_grupo: 'Revisión automática ficticia',
      ads_assignment_mode: 'automatic', ads_assignment_delimiter: '*' });
    for (const [clinicId, name] of [[801, 'Centro ficticio'], [802, 'Norte ficticio']]) {
      await models.Clinica.create({ id_clinica: clinicId, grupoClinicaId: assignmentGroup, nombre_clinica: name, estado_clinica: true });
      await models.UsuarioClinica.create({ id_usuario: actor, id_clinica: clinicId, rol_clinica: 'agencia', estado_invitacion: 'aceptada' });
    }
    await models.ClinicGoogleAdsAccount.create({ clinicaId: null, grupoClinicaId: assignmentGroup, assignmentScope: 'group',
      googleConnectionId: 7, customerId: assignmentAccount, descriptiveName: 'Cuenta ficticia de asignación', isActive: true });
    await models.GoogleConnectionAssignment.create({ scopeKey: assignmentScope.scope, grupoClinicaId: assignmentGroup,
      assignmentScope: 'group', googleConnectionId: 7, status: 'active' });
    await models.ExternalCampaignInventory.bulkCreate([
      ['1701', '*Norte ficticio* | Primera visita'], ['1702', '*Norte ficticio* y *Centro ficticio* | Marca'], ['1703', '*Centro ficticio* | Excluida'],
    ].map(([id, name]) => ({ provider: 'google_ads', customer_id: assignmentAccount, campaign_id: id,
      campaign_name: name, status: 'ENABLED', last_seen_at: new Date() })));
    const selected = [{ provider: 'google_ads', account_id: assignmentAccount, include_future: false, campaign_ids: ['1701', '1702'] }];
    await ok(request('PUT', '/configuration', { expected_version: 0, accounts: selected }, assignmentScope));
    process.env.CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED = 'false';
    await ok(request('PUT', '/preferences', { expected_version: 1, preferences }, assignmentScope));
    const beforeAssignment = await ok(request('GET', '/preparation', undefined, assignmentScope));
    assert.deepEqual(beforeAssignment.campaigns.map(item => [item.campaign.campaign_id, item.automaticReceptionCheck]), [['1701', true], ['1702', false]]);
    assert.deepEqual(await ok(request('POST', '/preparation/reception-check', {}, assignmentScope)), { success: true, pending: 1 });
    const assignmentJob = await models.JobRequest.findByPk(scheduledChecks.at(-1), { raw: true });
    assert.equal(assignmentJob.payload.landing_only, true);
    const forbiddenProvider = () => assert.fail('Local assignment cannot use Google Ads');
    assert.deepEqual(await runDestinationRefresh(assignmentJob.payload, assignmentJob,
      { models, hasAccess, googleContext: forbiddenProvider, refreshGoogle: forbiddenProvider }),
    { status: 'completed', checked: 0, pending_assignment: 1, automatically_assigned: 1 });
    const audited = await models.ExternalCampaignAssignment.findAll({ where: { customer_id: assignmentAccount }, raw: true });
    assert.deepEqual(audited.map(row => [row.campaign_id, row.clinica_id, row.match_kind]), [['1701', 802, 'exact']]);
    assert.equal(await models.ExternalCampaignAssignmentAudit.count({ where: { assignment_id: audited[0].id, actor_user_id: actor } }), 1);
    const afterAssignment = await ok(request('GET', '/preparation', undefined, assignmentScope));
    assert.deepEqual(afterAssignment.configuration.accounts, selected);
    assert.equal(afterAssignment.configuration.activation, null);
    assert.equal(afterAssignment.automaticReceptionCheck, false);
    assert.deepEqual(await ok(request('POST', '/preparation/reception-check', {}, assignmentScope)), { success: true, pending: 0 });
    report.checks.push('authenticated preparation assigns and audits exactly one fresh named campaign in MySQL with Google closed; ambiguous and excluded campaigns stay untouched');

    const plannedRefreshes = [];
    const dispatch = await enqueueDestinationRefreshes({}, { models,
      env: { CAMPAIGN_WORKSPACE_ACTIVATION_SCOPES: `group:${assignmentGroup}:google_ads:${assignmentAccount}` },
      enqueue: async request => { plannedRefreshes.push(request); return { created: true }; },
    });
    assert.deepEqual(dispatch, { status: 'completed', queued: 1, duplicates: 0, settings: 1, continued: false });
    assert.equal(plannedRefreshes[0].origin, ORIGIN);
    assert.equal(plannedRefreshes[0].payload.account_id, assignmentAccount);
    assert.equal(plannedRefreshes[0].payload.provider, 'google_ads');
    report.checks.push('the scheduled refresh reads only the authorized account setting from MySQL with global refresh closed');

    const metaReceptionRefreshes = [];
    const metaDispatch = await enqueueDestinationRefreshes({}, { models,
      env: { CAMPAIGN_WORKSPACE_META_RECEPTION_REFRESH_SCOPES: `group:6:meta_ads:${metaId}`,
        META_MARKETING_ADS_SYNC_ENABLED: 'true', META_MARKETING_LEADGEN_ENABLED: 'true' },
      enqueue: async request => { metaReceptionRefreshes.push(request); return { created: true }; },
    });
    assert.deepEqual(metaDispatch, { status: 'completed', queued: 1, duplicates: 0, settings: 1, continued: false });
    assert.equal(metaReceptionRefreshes[0].payload.account_id, metaId);
    assert.equal(metaReceptionRefreshes[0].payload.provider, 'meta_ads');
    assert.equal((await models.CampaignWorkspaceSetting.findByPk(metaReceptionRefreshes[0].payload.setting_id)).scope_id, 6);
    report.checks.push('the Meta reception scope selects only its configured group and account in real MySQL with global refresh closed');

    const autoCampaignId = '597401';
    const autoCampaign = await models.ExternalCampaignInventory.create({ provider: 'google_ads', customer_id: account,
      campaign_id: autoCampaignId, campaign_name: 'Campaña ficticia con etiquetado automático', status: 'ENABLED', last_seen_at: new Date() });
    await models.ExternalCampaignAssignment.create({ inventory_id: autoCampaign.id, provider: 'google_ads', customer_id: account,
      campaign_id: autoCampaignId, clinica_id: clinic, grupo_clinica_id: group, status: 'active' });
    const autoPage = `${renderUrl}&gad_campaignid=${autoCampaignId}`;
    const clickConsent = { version: 'consent_mode_v2', consent_provider: 'clinicaclick', analytics_storage: 'granted',
      marketing: true, ad_storage: 'granted', ad_user_data: 'denied', google_ads_user_data: 'denied',
      google_ads_click_measurement: 'granted' };
    const autoEvent = { ...renderedEvent, event_id: 'auto-google-site-event', page_url: autoPage, gclid: 'ficticio', consent: clickConsent };
    await acceptRendered(autoEvent);
    const event = await models.WebEvent.findOne({ where: { event_id: autoEvent.event_id } });
    assert.equal(event.google_ads_customer_id, account);
    assert.equal(event.google_ads_campaign_id, autoCampaignId);
    assert.equal(Boolean(event.consent_ad_user_data), false);

    const autoContact = { ...phoneContact, event_id: 'auto-google-contact', page_url: autoPage, gclid: 'ficticio',
      consent: clickConsent, lead_data: { nombre: 'Otro contacto ficticio', telefono: '34600000039' } };
    const savedContact = await submit(autoContact, renderedSite.hmac_key);
    assert.equal(savedContact.status, 201, JSON.stringify(savedContact.body));
    const autoLead = await models.LeadIntake.findByPk(savedContact.body.id);
    assert.equal(autoLead.google_ads_customer_id, account);
    assert.equal(autoLead.google_ads_campaign_id, autoCampaignId);

    const sendOrigin = (body, signingKey = renderedSite.hmac_key) => request('POST', '', body,
      { intake: 'whatsapp-origin', authenticated: false, signingKey });
    const origin = { ref: 'a5974010', clinic_id: clinic, domain, page_url: autoPage, gclid: 'ficticio', consent: clickConsent };
    assert.equal((await sendOrigin(origin, 'wrong-key')).status, 401);
    assert.equal((await sendOrigin(origin)).status, 200);
    assert.equal((await sendOrigin({ ...origin, ref: 'a5974011', consent: { analytics_storage: 'granted' } })).status, 200);
    const origins = await models.WhatsAppWebOrigin.findAll({ where: { ref: [origin.ref, 'a5974011'] }, order: [['ref', 'ASC']] });
    assert.deepEqual(origins.map(row => row.google_ads_customer_id), [account, null]);
    assert.equal(origins[0].google_ads_campaign_id, autoCampaignId);
    assert.equal(origins[0].metadata.campaign_web_origin.google_click_consent.google_ads_click_measurement, 'granted');
    assert.equal(origins[0].metadata.campaign_web_origin.google_click_consent.ad_user_data, 'denied');
    assert.equal(origins[1].metadata.campaign_web_origin.google_click_consent, undefined);
    assert.equal((await sendOrigin({ ...origin, consent: null })).body.created, false);
    assert.equal((await origins[0].reload()).google_ads_customer_id, account);
    assert.equal(await models.GoogleAdsConversionUploadAttempt.count(), googleAttemptsBeforeClicks);
    report.checks.push('signed web events, contacts and WhatsApp references recover the exact clinic campaign account with click consent; invalid signature, missing consent and replay cannot add or change ownership');

    const sharedDomain = 'shared-website.example.invalid';
    const sharedPage = `https://${sharedDomain}/ofertas/?gad_campaignid=1701`;
    const sharedSite = await models.IntakeConfig.create({ assignment_scope: 'group', group_id: assignmentGroup,
      hmac_key: randomBytes(32).toString('hex'), domains: [sharedDomain], config: {
        features: { consent_mode_enabled: true, consent_provider: 'clinicaclick' }, locations: [{ id: 801 }, { id: 802 }],
      } });
    const createReceptionLine = (clinicId, phoneNumber, providerId, extra = {}) => models.ClinicMetaAsset.create({
      clinicaId: clinicId, assignmentScope: 'clinic', assetType: 'whatsapp_phone_number', isActive: true,
      metaAssetId: providerId, phoneNumberId: providerId, additionalData: { displayPhoneNumber: phoneNumber }, ...extra,
    });
    await createReceptionLine(801, '34600000055', '7801');
    const intendedLine = await createReceptionLine(802, '34600000056', '7802');
    await createReceptionLine(802, '34600000057', '7803');
    const sharedOrigin = { ref: 'a5974020', group_id: assignmentGroup, domain: sharedDomain, page_url: sharedPage,
      gclid: 'ficticio', consent: clickConsent, metadata: { wa_phone: '34600000056', location_id: 802 } };
    const submitSharedOrigin = (payload, key = sharedSite.hmac_key) => sendOrigin(payload, key);
    assert.equal((await submitSharedOrigin(sharedOrigin, 'wrong-key')).status, 401);
    assert.equal((await submitSharedOrigin(sharedOrigin)).status, 200);
    const sharedSaved = await models.WhatsAppWebOrigin.findOne({ where: { ref: sharedOrigin.ref } });
    assert.equal(sharedSaved.clinic_id, 802);
    assert.equal(sharedSaved.group_id, assignmentGroup);
    assert.equal(sharedSaved.google_ads_customer_id, assignmentAccount);
    assert.equal(sharedSaved.metadata.campaign_web_origin.receiving_phone_id, '7802');
    assert.equal((await submitSharedOrigin(sharedOrigin)).body.created, false);
    assert.equal((await submitSharedOrigin({ ...sharedOrigin, metadata: { wa_phone: '34600000057' } })).status, 409);
    assert.equal((await sharedSaved.reload()).metadata.campaign_web_origin.receiving_phone_id, '7802');
    const { resolveWebWhatsappReception } = require('../../services/campaignWorkspaceWhatsappReception.service');
    const checkReception = (phoneId, clinicId = 802) => sql.transaction(transaction => resolveWebWhatsappReception({
      models, clinicId, occurredAt: Date.now(), transaction, message: { id: 18, direction: 'inbound',
        content: `Hola, quiero pedir cita [cc_ref:${sharedOrigin.ref}]`, metadata: { provider_type: 'text', phone_number_id: phoneId } },
      loadInventory: async () => ({ campaigns: [{ provider: 'google_ads', account_id: assignmentAccount, campaign_id: '1701',
        clinicId: 802, assigned: true, paused: false, destinationComplete: true, urls: [`https://${sharedDomain}/ofertas/`] }] }),
    }));
    assert.equal((await checkReception('7802')).fields.google_ads_campaign_id, '1701');
    assert.equal(await checkReception('7803'), null);
    assert.equal(await checkReception('7802', 801), null);
    const otherOrigin = (ref, phone = '34600000056') => ({ ...sharedOrigin, ref, metadata: { wa_phone: phone, location_id: 802 } });
    const duplicateLine = await createReceptionLine(801, '34600000056', '7804');
    assert.equal((await submitSharedOrigin(otherOrigin('a5974021'))).status, 200);
    const ambiguous = await models.WhatsAppWebOrigin.findOne({ where: { ref: 'a5974021' } });
    assert.equal(ambiguous.metadata.campaign_web_origin.receiving_phone_id, undefined);
    await duplicateLine.update({ isActive: false });
    await models.WhatsappChannelBinding.create({ asset_id: intendedLine.id, clinic_id: 801, role: 'secondary' });
    assert.equal((await submitSharedOrigin(otherOrigin('a5974022'))).status, 200);
    const reassigned = await models.WhatsAppWebOrigin.findOne({ where: { ref: 'a5974022' } });
    assert.equal(reassigned.metadata.campaign_web_origin.receiving_phone_id, undefined);
    assert.equal(await models.GoogleAdsConversionUploadAttempt.count(), googleAttemptsBeforeClicks);
    report.checks.push('shared WordPress website references use the exact linked receiving number, reject mismatched receipts and remain idempotent');

    const exclusiveCampaignId = '597402';
    await models.ExternalCampaignInventory.create({ provider: 'google_ads', customer_id: account,
      campaign_id: exclusiveCampaignId, campaign_name: 'Campaña ficticia de una clínica', status: 'ENABLED' });
    const exclusivePage = `${renderUrl}&gad_campaignid=${exclusiveCampaignId}`;
    const exclusiveContact = { ...autoContact, event_id: 'single-clinic-contact', page_url: exclusivePage,
      lead_data: { nombre: 'Otro contacto ficticio', telefono: '34600000041' } };
    const savedExclusive = await submit(exclusiveContact, renderedSite.hmac_key);
    assert.equal(savedExclusive.status, 201, JSON.stringify(savedExclusive.body));
    const exclusiveLead = await models.LeadIntake.findByPk(savedExclusive.body.id);
    assert.equal(exclusiveLead.google_ads_customer_id, account);
    assert.equal(exclusiveLead.google_ads_campaign_id, exclusiveCampaignId);
    assert.equal(await models.ExternalCampaignAssignment.count({ where: { campaign_id: exclusiveCampaignId } }), 0);

    for (const [eventId, campaignId, consent, providerFields, expected] of [
      ['booking-assigned-account', autoCampaignId, allowMarketing, {}, account],
      ['booking-exclusive-account', exclusiveCampaignId, allowMarketing, {}, account],
      ['booking-no-marketing-account', exclusiveCampaignId, { analytics_storage: 'granted' }, {}, null],
      ['booking-ambiguous-account', exclusiveCampaignId, allowMarketing,
        { cc_meta_account_id: metaWebAccount, cc_meta_campaign_id: metaWebCampaign }, null],
    ]) {
      await submitClick(eventId, { ...providerFields, consent, google_ads_customer_id: undefined, google_ads_campaign_id: campaignId });
      const observed = await models.WebEvent.findOne({ where: { event_id: eventId } });
      assert.equal(observed.google_ads_customer_id, expected);
      assert.equal(observed.google_ads_campaign_id, expected ? campaignId : null);
      assert.equal(observed.gclid, null);
      assert.equal(Boolean(observed.consent_ad_user_data), false);
      assert.equal(observed.metadata?.email, undefined);
    }
    assert.equal(await models.JobRequest.count({ where: { type: WEB_SIGNAL_JOB } }), 0);
    assert.equal(await models.GoogleAdsConversionUploadAttempt.count(), googleAttemptsBeforeClicks);
    assert.equal(await models.MetaSignalDelivery.count(), metaDeliveriesBeforeClicks);
    report.checks.push('a single-clinic account needs no manual review; signed booking clicks keep internal campaign context without an advertising identifier or dispatch');

    const whatsappSite = verifiedSite(clinic, domain, true, true, true);
    await site.update({ config: whatsappSite.config, hmac_key: whatsappSite.hmac_key });
    const whatsappUrl = `https://${domain}/ads/solo-whatsapp/`;
    const siblingFormUrl = `https://${domain}/ads/con-formulario/`;
    const whatsappNumber = '34600000070';
    const { destinationIdentifier } = require('../../services/campaignWorkspaceReception.service');
    await observePage(clinic, whatsappUrl, async () => ({ status: 'verified',
      contact_actions: { form: false, phone: false, whatsapp: true }, whatsapp_destination_keys: [destinationIdentifier(whatsappNumber)] }));
    await observePage(clinic, siblingFormUrl, async () => ({ status: 'verified',
      contact_actions: { form: true, phone: true, whatsapp: false } }));
    const whatsappCampaign = { ...renderedCampaign, destinationCheckedAt: new Date().toISOString(), urls: [whatsappUrl, siblingFormUrl] };
    const whatsappEvidence = async () => (await loadWebEvidence({ models, campaigns: [whatsappCampaign],
      selectedClinics: [{ id_clinica: clinic, grupoClinicaId: group }], groups: [group],
      scope: { clinicIds: [clinic] }, now: new Date() })).get(whatsappCampaign.id);
    const { assessCampaignPreparation } = require('../../services/campaignWorkspacePreparation.service');
    const withoutNumber = await whatsappEvidence();
    assert.equal(assessCampaignPreparation(whatsappCampaign, withoutNumber).action, 'web');
    assert.deepEqual(withoutNumber.webPages.map(page => page.reception), ['web_capture_required', 'awaiting_contact']);
    const whatsappAsset = await models.ClinicMetaAsset.create({ clinicaId: clinic, assignmentScope: 'clinic',
      metaConnectionId: 2, assetType: 'whatsapp_phone_number', isActive: true, metaAssetId: '7912',
      additionalData: { displayPhoneNumber: whatsappNumber, channel_role: 'secondary' } });
    const withNumber = await whatsappEvidence();
    const action = assessCampaignPreparation(whatsappCampaign, withNumber);
    assert.equal(action.action, 'whatsapp');
    assert.equal(action.ready, false);
    assert.deepEqual(withNumber.webPages.map(page => page.reception), ['whatsapp_capture_required', 'awaiting_contact']);
    assert(!JSON.stringify(action).includes(whatsappNumber));
    const { save: saveCapture } = require('../../services/inboundLeadCaptureConfig.service');
    const savedCapture = await saveCapture(models, clinic, 'whatsapp', actor, true);
    const waiting = await whatsappEvidence();
    assert.equal(waiting.webReception.state, 'pending_confirmation');
    assert.equal(waiting.webReception.ready, false);
    assert.deepEqual(waiting.webPages.map(page => page.reception), ['awaiting_contact', 'awaiting_contact']);
    const captureFlow = await models.AutomationFlowTemplateV2.findByPk(savedCapture.template_id);
    const trigger = captureFlow.trigger_config;
    await captureFlow.update({ trigger_config: null });
    assert.equal((await whatsappEvidence()).webReception.state, 'action_required');
    await captureFlow.update({ trigger_config: trigger });
    await whatsappAsset.update({ assignmentScope: 'group', clinicaId: null, grupoClinicaId: group });
    assert.equal((await whatsappEvidence()).webReception.state, 'action_required');
    await models.WhatsappChannelBinding.create({ asset_id: whatsappAsset.id, clinic_id: clinic, role: 'secondary' });
    assert.equal((await whatsappEvidence()).webReception.state, 'pending_confirmation');
    await models.WhatsappChannelBinding.create({ asset_id: whatsappAsset.id, clinic_id: 71, role: 'secondary' });
    assert.equal((await whatsappEvidence()).webReception.state, 'action_required');
    assert.equal(await models.GoogleAdsConversionUploadAttempt.count(), googleAttemptsBeforeClicks);
    assert.equal(await models.MetaSignalDelivery.count(), metaDeliveriesBeforeClicks);
    report.checks.push('a landing without a form or call needs an exact WhatsApp receiver even if another landing of its campaign is ready');

    // Both clinics can approve one shared campaign. The worker checks the same
    // installation and original signed receipt before handing anything to Google.
    const sharedCampaignId = '3002';
    const sites = await Promise.all(independentSites.map(installation => installation.reload()));
    const sharedUrls = sites.map(installation => `https://${installation.domains[0]}/campana-compartida/`);
    await models.ExternalCampaignInventory.update({ last_seen_at: new Date(), status: 'ENABLED', destination_detection: {
      workspace_google: { version: 1, source: 'workspace_google_ads', status: 'checked', complete: true, checked_at: new Date().toISOString(),
        kind: 'web', urls: sharedUrls, forms: [] },
    } }, { where: { provider: 'google_ads', customer_id: groupAccount, campaign_id: sharedCampaignId } });
    for (const [index, installation] of sites.entries()) {
      await observePage(installation.clinic_id, sharedUrls[index], async () => ({ status: 'verified', form_probe: 'verified',
        server_form: true, contact_actions: { form: true, phone: false, whatsapp: false } }));
    }
    const previousSettings = await ok(request('GET', '/configuration', undefined, groupScope));
    await ok(request('PUT', '/configuration', { expected_version: previousSettings.configuration.version,
      accounts: [{ ...google, include_future: false, campaign_ids: [sharedCampaignId] }] }, groupScope));
    const checkedAtTime = Date.now() - 1500;
    const grant = { connection: { id: 2, accessToken: 'offline-fixture' }, grantFingerprint: 'd'.repeat(64) };
    const verify = async () => ({ destinationId: '900', grant });
    const activationClinics = [];
    partialSignalEvidence = {
      loadEvidence: loadWebEvidence,
      loadSignalReview: async () => ({
        review: { enabled: true, ready: true, accounts: [{ ...google, ready: true, status: 'ready',
          checked_at: new Date(checkedAtTime).toISOString(), expires_at: new Date(checkedAtTime + 86400000).toISOString(),
          events: [{ event: 'lead', ready: true, destination_id: '900' }],
        }] },
        authorization: { schema_version: 1, clinic_ids: [81, 82],
          destinations: [{ ...google, grant_fingerprint: grant.grantFingerprint, connection_id: 2,
            events: [{ event: 'lead', destination_id: '900' }],
          }] },
      }),
      resolveRoute: options => {
        activationClinics.push(options.clinicId);
        return resolveWorkspaceSignalRoute({ ...options, verify });
      },
    };
    const beforeShared = await ok(request('GET', '/preparation', undefined, groupScope));
    const [preparedShared] = beforeShared.campaigns;
    assert.deepEqual(preparedShared.campaign.groupClinicIds, [81, 82]);
    assert.equal(preparedShared.googleFormTestVerified, true);
    assert.deepEqual(preparedShared.webPages.map(page => page.clinicId), [81, 82]);
    const afterShared = await ok(request('PUT', '/activation', {
      ...activation(beforeShared), signals: { enabled: true, accounts: [google] },
    }, groupScope));
    assert.deepEqual(activationClinics, [81, 82]);
    assert.deepEqual(afterShared.configuration.activation.signals.accounts,
      [{ ...google, shared_web_campaign_ids: [sharedCampaignId] }]);
    const { readGoogleCampaignAttribution } = require('../../services/googleAdsCampaignAttribution.service');
    const sharedAttribution = await readGoogleCampaignAttribution({ models, scope: { groupId: 6, clinicIds: [81, 82] },
      includeShared: true, listed: { clinicaclick_mapping: { lead: '900' }, actions: [{ id: '900',
        resource_name: `customers/${groupAccount}/conversionActions/900`, name: 'Lead - ClinicaClick',
        type: 'UPLOAD_CLICKS', category: 'SUBMIT_LEAD_FORM', counting_type: 'MANY_PER_CLICK', status: 'ENABLED', primary_for_goal: false }] },
      runtime: { deliveryMode: 'broker', customerId: groupAccount, broker: { read: async (_account, _context, family, payload) => {
        assert.equal(family, 'campaign_attribution');
        assert.ok(payload.campaignIds.includes(sharedCampaignId));
        return [{ customer: { id: groupAccount }, campaign: { id: sharedCampaignId },
          segments: { conversionAction: `customers/${groupAccount}/conversionActions/900` }, metrics: { allConversionsByConversionDate: 1 } }];
      } } },
    });
    assert.deepEqual(sharedAttribution.conversions, [{ campaign_id: sharedCampaignId, action_id: '900', event: 'lead', count: 1 }]);
    report.checks.push('provider attribution includes the verified shared campaign once and leaves the clinic unset');
    const { runWebSignalJob } = require('../../services/campaignWorkspaceWebSignalJob.service');
    const { resolveWorkspaceGoogleWebContext } = require('../../services/campaignWorkspaceGoogleConversion.service');
    const { loadSharedGoogleReceipt } = require('../../services/campaignWorkspaceSharedGoogleReceipt.service');
    for (const [index, installation] of sites.entries()) {
      const clinicId = installation.clinic_id;
      const pageUrl = sharedUrls[index];
      const contact = await submit({ clinic_id: clinicId, source: 'web', source_detail: 'web_form', channel: 'paid',
        event_id: `qa-google-shared-${clinicId}`, page_url: pageUrl,
        attribution: { google_ads_customer_id: groupAccount, google_ads_campaign_id: sharedCampaignId, gclid: `click-qa-${clinicId}` },
        consentimiento_canal: { marketing: true, ad_user_data: 'granted' },
        form_submission: { form_id: 'shared-form', page_url: pageUrl, fields: {
          nombre: 'Interesado ficticio del grupo', email: `campana-compartida-${clinicId}@example.invalid`,
        } },
      }, installation.hmac_key);
      assert.equal(contact.status, 201, JSON.stringify(contact.body));
      const originalLead = await models.LeadIntake.findByPk(contact.body.id, { raw: true });
      assert.ok(await loadSharedGoogleReceipt({ models, lead: originalLead, recordId: Number(installation.id) }));
      const jobs = await models.JobRequest.findAll({ where: { type: WEB_SIGNAL_JOB }, raw: true });
      const job = jobs.find(row => row.payload.lead_id === Number(contact.body.id));
      assert.ok(job);
      const sent = await runWebSignalJob(job.payload, job, { models,
        resolveGoogle: options => resolveWorkspaceGoogleWebContext({ ...options, verifyRoute: verify, readConnection: async () => ({
          accessToken: 'offline-fixture', expiresAt: new Date(Date.now() + 600000),
        }) }),
        sendGoogle: async input => {
          assert.equal(input.clinicId, clinicId);
          assert.equal(input.customData.campaign_id, sharedCampaignId);
          await input.dependencies.validateSource();
          return { accepted: true, audit_id: 1 };
        },
      });
      assert.equal(sent.status, 'completed', JSON.stringify(sent));
    }
    assert.equal(await models.GoogleAdsConversionUploadAttempt.count(), googleAttemptsBeforeClicks);
    report.checks.push('the same shared campaign can authorize two clinic websites and the real intake and worker check each original receipt before sending');

    const [campaignWebsite] = sites;
    const whatsappClinic = campaignWebsite.clinic_id;
    const campaignPhone = '34600000083';
    const providerPhone = '7881';
    await createReceptionLine(whatsappClinic, campaignPhone, providerPhone);
    const captureConfig = require('../../services/inboundLeadCaptureConfig.service');
    await captureConfig.save(models, whatsappClinic, 'whatsapp', actor, false);
    const capture = require('../../services/inboundLeadCapture.service').create({
      db: models, createExecution: values => models.FlowExecutionV2.create(values),
      enqueueJob: require('../../services/jobRequests.service').enqueueUniqueJobRequest,
      classify: async () => ({ kind: 'interest', privateRequested: false }),
    });
    const whatsappContactPage = `https://${campaignWebsite.domains[0]}/pedir-cita/`;
    const createReference = async (ref, campaignId = sharedCampaignId, senderPhone) => {
      const state = await sendOrigin({ ref, clinic_id: whatsappClinic, domain: campaignWebsite.domains[0],
        ...(senderPhone ? { sender_phone: senderPhone } : {}),
        page_url: whatsappContactPage, landing_url: `${sharedUrls[0]}?gad_campaignid=${campaignId}`, gclid: 'click-whatsapp-qa',
        cc_gads_customer_id: groupAccount, cc_gads_campaign_id: campaignId,
        consent: { ...clickConsent, google_ads_click_measurement: 'denied' }, metadata: { wa_phone: campaignPhone },
      }, campaignWebsite.hmac_key);
      assert.equal(state.status, 200, JSON.stringify(state.body));
      return models.WhatsAppWebOrigin.findOne({ where: { ref } });
    };
    async function whatsappMessage(sequence, ref, phone = providerPhone) {
      const conversation = await models.Conversation.create({ clinic_id: whatsappClinic, channel: 'whatsapp', contact_id: `3460000910${sequence}` });
      const sentAt = new Date();
      const messageId = `wamid.campaign-scope-${sequence}`;
      const message = await models.Message.create({ conversation_id: conversation.id, direction: 'inbound',
        message_type: 'text', content: `Hola, me gustaría recibir información.${ref ? ` [cc_ref:${ref}]` : ''}`,
        sent_at: sentAt, metadata: { wamid: messageId, phone_number_id: phone, provider_sent_at: sentAt.toISOString(), provider_type: 'text' } });
      const claim = await models.AutomationInboundMessageClaim.create({ claim_key: messageId, provider_message_id: messageId,
        message_id: message.id, conversation_id: conversation.id, clinic_id: whatsappClinic, channel: 'whatsapp' });
      return { conversation, message, claim };
    }
    assert.deepEqual(await capture.enqueue(await whatsappMessage(1)), { pending: false });
    const unrelated = await createReference('a5974081', '9999');
    assert.deepEqual(await capture.enqueue(await whatsappMessage(2, unrelated.ref)), { pending: false });
    const allowed = await createReference('a5974082');
    assert.equal(allowed.metadata.campaign_web_origin.receiving_phone_id, providerPhone);
    assert.equal(allowed.google_ads_customer_id, groupAccount);
    assert.equal(allowed.google_ads_campaign_id, sharedCampaignId);
    assert.deepEqual(await capture.enqueue(await whatsappMessage(3, allowed.ref, '7882')), { pending: false });
    const inbound = await whatsappMessage(4, allowed.ref);
    const observed = await resolveWebWhatsappReception({ models, message: inbound.message, clinicId: whatsappClinic,
      occurredAt: Number(inbound.message.sent_at) });
    assert.equal(observed?.campaign?.campaign_id, sharedCampaignId);
    const { destinationKey } = require('../../services/campaignWorkspaceReception.service');
    assert.equal(observed.landing, destinationKey(sharedUrls[0]));
    const { campaignWebWhatsappSelection } = require('../../services/campaignWorkspaceWhatsappReception.service');
    assert.ok(await campaignWebWhatsappSelection({ models, thread: inbound.conversation, receipt: observed }));
    const queued = await capture.enqueue(inbound);
    assert.equal(queued.pending, true, JSON.stringify(queued));
    const scopedExecution = await models.FlowExecutionV2.findByPk(queued.execution_id);
    const scopedReceipt = await capture.run(scopedExecution);
    assert.ok(scopedReceipt.leadId, JSON.stringify(scopedReceipt));
    const whatsappLead = await models.LeadIntake.findByPk(scopedReceipt.leadId);
    assert.equal(whatsappLead.google_ads_campaign_id, sharedCampaignId);
    assert.equal(whatsappLead.landing_url, destinationKey(sharedUrls[0]));
    assert.equal(whatsappLead.page_url, destinationKey(whatsappContactPage));
    assert.equal(whatsappLead.consentimiento_canal, null);
    assert.equal(scopedExecution.context.trigger.data.campaign_web, true);
    assert.equal((await allowed.reload()).used_message_id, inbound.message.id);
    assert.equal((await inbound.message.reload()).metadata.inboundLeadCapture.leadId, scopedReceipt.leadId);
    assert.equal((await capture.enqueue(inbound)).lead_id, scopedReceipt.leadId);
    assert.equal((await captureConfig.current(models, whatsappClinic, 'whatsapp')).is_active, false);

    const previousIntakeSecret = process.env.INTAKE_WEB_SECRET;
    process.env.INTAKE_WEB_SECRET = randomUUID();
    try {
      const noCodeOrigin = await createReference('a5974084', sharedCampaignId, '600 009 106');
      assert.equal(noCodeOrigin.phone_number_id, providerPhone);
      assert.match(noCodeOrigin.metadata.campaign_web_origin.sender_match, /^[a-f0-9]{64}$/);
      assert.doesNotMatch(JSON.stringify(noCodeOrigin.metadata), /600.?009.?106/);
      const firstMessage = await whatsappMessage(6);
      assert.deepEqual(await capture.enqueue({ ...firstMessage, message: { ...firstMessage.message.get({ plain: true }),
        metadata: { ...firstMessage.message.metadata, phone_number_id: '7882' } } }), { pending: false });
      const noCodeJob = await capture.enqueue(firstMessage);
      assert.equal(noCodeJob.pending, true, JSON.stringify(noCodeJob));
      const noCodeExecution = await models.FlowExecutionV2.findByPk(noCodeJob.execution_id);
      const matched = await capture.run(noCodeExecution);
      const recovered = await models.LeadIntake.findByPk(matched.leadId);
      assert.equal(recovered.google_ads_campaign_id, sharedCampaignId);
      assert.equal(recovered.consentimiento_canal, null);
      assert.equal((await noCodeOrigin.reload()).used_message_id, firstMessage.message.id);
      await firstMessage.message.reload();
      assert.equal((await capture.enqueue(firstMessage)).lead_id, recovered.id);
      assert.equal((await capture.run(noCodeExecution)).leadId, recovered.id);
      assert.equal(await models.LeadAttributionAudit.count({ where: { lead_intake_id: recovered.id,
        'attribution_steps.web_contact_receipt': 'whatsapp_web' } }), 1);
      assert.equal(await models.JobRequest.count({ where: { type: WEB_SIGNAL_JOB, 'payload.lead_id': recovered.id } }), 0);

      await createReference('a5974085', sharedCampaignId, '+34600009107');
      await createReference('a5974086', sharedCampaignId, '+34600009107');
      assert.deepEqual(await capture.enqueue(await whatsappMessage(7)), { pending: false });
      const declinedReference = 'a5974087';
      assert.equal((await sendOrigin({ ref: declinedReference, clinic_id: whatsappClinic, domain: campaignWebsite.domains[0],
        page_url: whatsappContactPage, sender_phone: '+34600009108', consent: { marketing: false, analytics: true },
        metadata: { wa_phone: campaignPhone } }, campaignWebsite.hmac_key)).status, 200);
      const declined = await models.WhatsAppWebOrigin.findOne({ where: { ref: declinedReference } });
      assert.equal(declined.metadata.campaign_web_origin.sender_match, undefined);
      assert.deepEqual(await capture.enqueue(await whatsappMessage(8)), { pending: false });
    } finally {
      if (previousIntakeSecret === undefined) delete process.env.INTAKE_WEB_SECRET;
      else process.env.INTAKE_WEB_SECRET = previousIntakeSecret;
    }
    report.checks.push('a first WhatsApp without its code matches one signed, consented opening by exact sender and line, once, without granting ad delivery; another line, ambiguous matches and absent permission do not attribute');

    const revoked = await createReference('a5974083');
    const queuedBeforeRemoval = await capture.enqueue(await whatsappMessage(5, revoked.ref));
    assert.equal(queuedBeforeRemoval.pending, true);
    await models.CampaignWorkspaceSetting.update({ accounts: [] }, { where: { scope_type: 'group', scope_id: 6 } });
    const revokedResult = await capture.run(await models.FlowExecutionV2.findByPk(queuedBeforeRemoval.execution_id));
    assert.equal(revokedResult.reason, 'capture_not_eligible');
    assert.equal((await revoked.reload()).used_at, null);
    assert.equal(await models.JobRequest.count({ where: { type: WEB_SIGNAL_JOB, 'payload.lead_id': whatsappLead.id } }), 0);
    report.checks.push('a selected campaign receives signed WhatsApp leads with the clinic-wide setting off and rejects wrong numbers, missing selections, and revoked receipts');

    const groupHost = 'group-campaign.example.invalid';
    const groupLanding = `https://${groupHost}/contacto/`;
    const commonInstallation = await models.IntakeConfig.create({ assignment_scope: 'group', group_id: 6,
      hmac_key: randomBytes(32).toString('hex'), domains: [groupHost], config: {
        features: { consent_mode_enabled: true, consent_provider: 'clinicaclick' },
        locations: [81, 82].map(id => ({ id, label: `Sede de prueba ${id}` })),
      } });
    await models.ExternalCampaignInventory.update({ destination_detection: { workspace_google: {
      version: 1, source: 'workspace_google_ads', status: 'checked', complete: true, checked_at: new Date().toISOString(),
      kind: 'web', urls: [groupLanding], forms: [],
    } } }, { where: { provider: 'google_ads', customer_id: groupAccount, campaign_id: sharedCampaignId } });
    const clinicRows = [81, 82].map(id_clinica => ({ id_clinica, grupoClinicaId: 6 }));
    const groupInstallations = await loadLandingInstallations({ models, selectedClinics: clinicRows, groups: [6] });
    assert.equal(groupInstallations.get(81).record.id, commonInstallation.id);
    assert.equal(groupInstallations.get(82).record.id, commonInstallation.id);
    assert.equal(await refreshLandingChecks({ models, installation: groupInstallations.get(81),
      campaign: { provider: 'google_ads', destination: 'web', destinationComplete: true, destinationCheckedAt: new Date().toISOString(), urls: [groupLanding] },
      inspect: async () => ({ status: 'verified', form_probe: 'verified', server_form: true, google_web_tags: [],
        contact_actions: { form: true, phone: false, whatsapp: false } }), authorize: async () => true,
    }), 1);
    const currentGroup = await ok(request('GET', '/configuration', undefined, groupScope));
    await ok(request('PUT', '/configuration', { expected_version: currentGroup.configuration.version,
      accounts: [{ ...google, include_future: false, campaign_ids: [sharedCampaignId] }] }, groupScope));
    const commonPreparation = await ok(request('GET', '/preparation', undefined, groupScope));
    assert.deepEqual(commonPreparation.campaigns[0].campaign.groupClinicIds, [81, 82]);
    assert.equal(commonPreparation.campaigns[0].googleFormTestVerified, true);
    assert.deepEqual(commonPreparation.campaigns[0].webPages.map(page => [page.url, page.groupWebsite]), [[groupLanding, true]]);
    await ok(request('PUT', '/activation', { ...activation(commonPreparation), signals: { enabled: true, accounts: [google] } }, groupScope));
    const groupSettingWhere = { scope_type: 'group', scope_id: 6 };
    const readSharedMandate = () => models.CampaignWorkspaceSetting.findOne({ where: groupSettingWhere, raw: true });
    const baseGroup = await readSharedMandate();
    // Simulate an existing activation and queue written before the conversion policy revision was stored.
    const { signal_revision, ...legacyActivation } = baseGroup.activation;
    assert.equal(signal_revision, baseGroup.version);
    await models.CampaignWorkspaceSetting.update({ activation: legacyActivation }, { where: groupSettingWhere });
    let queuedBeforeReview;
    for (const clinicId of [81, 82]) {
      const received = await submit({ group_id: 6, source: 'web', channel: 'paid', page_url: groupLanding,
        event_id: `qa-shared-site-${clinicId}`, attribution: { google_ads_customer_id: groupAccount,
          google_ads_campaign_id: sharedCampaignId, gclid: `qa-shared-site-click-${clinicId}` },
        consentimiento_canal: { marketing: true, ad_user_data: 'granted' },
        form_submission: { form_id: 'group-form', page_url: groupLanding, fields: {
          sede: `Sede de prueba ${clinicId}`, email: `grupo-qa-${clinicId}@example.invalid`,
        } },
      }, commonInstallation.hmac_key);
      assert.equal(received.status, 201, JSON.stringify(received.body));
      const lead = await models.LeadIntake.findByPk(received.body.id, { raw: true });
      assert.equal(Number(lead.clinica_id), clinicId);
      assert.ok(await loadSharedGoogleReceipt({ models, lead, recordId: Number(commonInstallation.id) }));
      const job = await models.JobRequest.findOne({ where: { type: WEB_SIGNAL_JOB, 'payload.lead_id': lead.id }, raw: true });
      assert.ok(job);
      if (clinicId === 81) {
        queuedBeforeReview = job;
        await ok(request('PUT', '/preferences', { expected_version: baseGroup.version, preferences: {
          mode: 'measurement', signals: { enabled: true, events: ['lead', 'schedule'] }, optimization: null,
        } }, groupScope));
        const draft = await readSharedMandate();
        assert.equal(draft.version, baseGroup.version + 1);
        assert.equal(draft.activation.signal_revision, baseGroup.version);
        assert.deepEqual(draft.activation.signals.events, ['lead']);
      }
      const result = await runWebSignalJob(job.payload, job, { models,
        resolveGoogle: options => resolveWorkspaceGoogleWebContext({ ...options, verifyRoute: verify, readConnection: async () => ({
          accessToken: 'offline-fixture', expiresAt: new Date(Date.now() + 600000),
        }) }),
        sendGoogle: async input => {
          assert.equal(input.clinicId, clinicId);
          assert.equal(input.customData.campaign_id, sharedCampaignId);
          await input.dependencies.validateSource();
          return { accepted: true, audit_id: 1 };
        },
      });
      assert.equal(result.status, 'completed', JSON.stringify(result));
    }
    assert.equal(await models.GoogleAdsConversionUploadAttempt.count(), googleAttemptsBeforeClicks);
    report.checks.push('one group landing presents a single page and signed leads from both recipients reach the isolated Google worker with the correct clinic');
    const withDraft = await readSharedMandate();
    const addedCampaign = await ok(request('PUT', '/configuration', { expected_version: withDraft.version, accounts: [
      { ...google, include_future: false, campaign_ids: [sharedCampaignId, '3000'] },
    ] }, groupScope));
    assert.equal((await readSharedMandate()).activation.signal_revision, baseGroup.version);
    const removed = await ok(request('PUT', '/configuration', { expected_version: addedCampaign.configuration.version, accounts: [] }, groupScope));
    assert.equal((await readSharedMandate()).activation.signal_revision, removed.configuration.version);
    await ok(request('PUT', '/configuration', { expected_version: removed.configuration.version, accounts: withDraft.accounts }, groupScope));
    const revokedQueue = await runWebSignalJob(queuedBeforeReview.payload, queuedBeforeReview, { models,
      sendGoogle: async () => assert.fail('A withdrawn authorization cannot revive a previous delivery'),
    });
    assert.equal(revokedQueue.error_message, 'workspace_web_signal_authorization_changed');
    report.checks.push('editing measurement preferences and adding a campaign preserve existing Google jobs while removing and restoring a campaign invalidates the old jobs');
  } finally {
    agent.destroy(); await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
}).catch(error => { console.error(error.stack); process.exitCode = 1; });

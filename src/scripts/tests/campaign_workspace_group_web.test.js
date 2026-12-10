'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { groupWebsiteRoutes, groupWebsiteParts, confirmsGroupWebsiteClinic, attachGroupWebsiteLeadRoutes } = require('../../services/campaignWorkspaceGroupWeb.service');
const { aggregateReport, reportPeriod } = require('../../services/campaignWorkspaceReport.service');
const { budgetCampaignAttribution } = require('../../services/campaignEconomicAttribution.service');
const { externalCampaignIdentityKey } = require('../../services/externalCampaignAssignmentTargets.service');
const { destinationIdentifier, destinationKey } = require('../../services/campaignWorkspaceReception.service');
const { signedIntakeGoogleReceipt, receivedWhatsappGoogleReceipt, loadSharedGoogleReceipt } =
  require('../../services/campaignWorkspaceSharedGoogleReceipt.service');
const { assertSharedGoogleCampaignClinic } = require('../../services/campaignWorkspaceGoogleConversion.service');
const { verifiedMeasurementPlan } = require('../../services/campaignWorkspacePreparation.service');

const account = '1234567890';
const identity = { provider: 'google_ads', account_id: account, campaign_id: '30' };
const now = new Date('2026-12-10T12:00:00Z');
const scope = { groupId: 5, clinicIds: [1, 2] };
const first = 'https://first.example/oferta/';
const second = 'https://second.example/oferta/';
const key = externalCampaignIdentityKey(identity);
function fixture() {
  const campaign = { ...identity, id: key, assigned: false, clinicId: null, currency: 'EUR' };
  const snapshot = { version: 1, source: 'workspace_google_ads', status: 'checked', complete: true, kind: 'web',
    checked_at: now.toISOString(), urls: [first, second] };
  const inventory = { authorizedGroups: [5], campaigns: [campaign],
    accounts: [{ provider: 'google_ads', id: account, shared: true, sharedOutsideScope: false }],
    google: [{ customerId: account, assignmentScope: 'group', grupoClinicaId: 5 }],
    selectedClinics: [1, 2].map(id_clinica => ({ id_clinica, grupoClinicaId: 5, estado_clinica: true })),
    inventory: [{ ...identity, destination_detection: { workspace_google: snapshot } }] };
  const settings = [{ scope_type: 'group', scope_id: 5, accounts: [{ provider: 'google_ads', account_id: account,
    include_future: false, campaign_ids: [] }] }];
  const installations = new Map([[1, { record: { assignment_scope: 'clinic', clinic_id: 1 }, domains: ['first.example'] }],
    [2, { record: { assignment_scope: 'clinic', clinic_id: 2 }, domains: ['second.example'] }]]);
  const routes = input => groupWebsiteRoutes({ scope, inventory, installations, settings, now, ...input });
  return { campaign, inventory, installations, snapshot, routes };
}

test('only a whole group with one owning account and uniquely connected destinations can report the campaign', () => {
  const f = fixture();
  assert.deepEqual(f.routes().get(key).clinicIds, [1, 2]);
  assert.equal(f.routes({ scope: { groupId: null, clinicIds: [1] } }).size, 0);
  assert.equal(f.routes({ scope: { ...scope, isAll: true } }).size, 0);
  assert.equal(f.routes({ settings: [] }).size, 0);
  f.inventory.authorizedGroups = [];
  assert.equal(f.routes().size, 0);
  f.inventory.authorizedGroups = [5];
  f.inventory.accounts[0].sharedOutsideScope = true;
  assert.equal(f.routes().size, 0);
  f.inventory.accounts[0].sharedOutsideScope = false;
  f.installations.get(2).domains.push('first.example');
  assert.equal(f.routes().size, 0);
  f.installations.get(2).domains.pop();
  f.snapshot.urls.push('https://unconnected.example/oferta/');
  assert.equal(f.routes().size, 0);
});

test('one group installation covers its configured recipients even with a clinic alias for the Google account', () => {
  const f = fixture();
  const record = { id: 21, assignment_scope: 'group', group_id: 5, config: { locations: [{ id: 1 }, { id: 2 }] } };
  f.inventory.google.push({ customerId: account, assignmentScope: 'clinic', clinicaId: 2 });
  const site = { record, domains: ['first.example'] };
  f.installations.set(1, site);
  f.installations.set(2, site);
  f.snapshot.urls = [first];
  const route = f.routes().get(key);
  const parts = groupWebsiteParts({ ...f.campaign, urls: [first] }, route);
  assert.deepEqual(parts.map(({ clinicId, urls }) => [clinicId, urls]), [[1, [first]], [2, [first]]]);

  f.inventory.google[1].clinicaId = 99;
  assert.equal(f.routes().size, 0);
  f.inventory.google[1].clinicaId = 2;
  f.inventory.selectedClinics[1].estado_clinica = false;
  assert.equal(f.routes().size, 0);
  f.inventory.selectedClinics[1].estado_clinica = true;
  f.installations.set(2, { ...site, record: { ...record, id: 22 } });
  assert.equal(f.routes().size, 0);
  f.installations.set(2, { ...site, record: { assignment_scope: 'clinic', clinic_id: 2 } });
  assert.equal(f.routes().size, 0);
});

test('a shared installation receipt is bound to the active recipient and the signed website', async () => {
  const f = fixture();
  Object.assign(f.campaign, { destinationComplete: true, destinationCheckedAt: now.toISOString() });
  const record = { id: 21, assignment_scope: 'group', group_id: 5, config: { locations: [{ id: 1 }, { clinic_id: 2 }] } };
  const site = { record, domains: ['first.example'] };
  f.installations.set(1, site);
  f.installations.set(2, site);
  f.snapshot.urls = [first];
  const lead = { id: 15, page_url: first, landing_url: first, clinica_id: 2, grupo_clinica_id: 5, event_id: 'signed:15',
    channel: 'paid', google_ads_customer_id: account, google_ads_campaign_id: '30', consentimiento_canal: { marketing: true } };
  const signedInput = { lead, config: record, authentication: 'intake_config_hmac', domain: 'first.example', form: { page_url: first } };
  const stored = signedIntakeGoogleReceipt(signedInput);
  assert.ok(stored.group_google_web_receipt);
  assert.deepEqual(signedIntakeGoogleReceipt({ ...signedInput, authentication: 'legacy' }), {});
  assert.deepEqual(signedIntakeGoogleReceipt({ ...signedInput, domain: 'second.example' }), {});
  assert.deepEqual(signedIntakeGoogleReceipt({ ...signedInput, lead: { ...lead, clinica_id: 3 } }), {});
  assert.deepEqual(signedIntakeGoogleReceipt({ ...signedInput, lead: { ...lead, grupo_clinica_id: 6 } }), {});

  const models = { Clinica: { findAll: async () => f.inventory.selectedClinics }, CampaignWorkspaceSetting: { findOne: async () => ({
    scope_type: 'group', scope_id: 5, accounts: [{ provider: 'google_ads', account_id: account }],
  }) }, LeadAttributionAudit: { findOne: async ({ where }) => where.lead_intake_id === lead.id
    && where['attribution_steps.group_google_web_receipt'] === stored.group_google_web_receipt ? { id: 30 } : null } };
  const verifyClinic = input => confirmsGroupWebsiteClinic({ ...input, loadInventory: async () => f.inventory, loadInstallations: async () => f.installations });
  const args = { models, clinic: f.inventory.selectedClinics[1], accountId: account, campaignId: '30', recordId: record.id, lead, now, verifyClinic };
  assert.equal(await assertSharedGoogleCampaignClinic(args), stored.group_google_web_receipt);
  await assert.rejects(assertSharedGoogleCampaignClinic({ ...args, lead: { ...lead, event_id: 'other' } }), { code: 'workspace_google_group_receipt_required' });
  record.config.locations.pop();
  await assert.rejects(assertSharedGoogleCampaignClinic(args), { code: 'workspace_google_group_destination_changed' });
});

test('a provider refresh preserves verified reporting while a newly verified native form changes eligibility', () => {
  const f = fixture();
  Object.assign(f.snapshot, { status: 'checking', complete: false,
    last_complete_web: { kind: 'web', urls: [first, second], checked_at: now.toISOString() } });
  assert.equal(f.routes().size, 1);
  Object.assign(f.snapshot, { status: 'failed', urls: [] });
  assert.equal(f.routes().size, 1);
  Object.assign(f.snapshot, { status: 'checked', complete: true, kind: 'mixed' });
  assert.equal(f.routes().size, 0);
});

test('a live contact requires the current group destinations and the same signed clinic installation', async () => {
  const f = fixture();
  f.campaign.destinationComplete = true;
  f.campaign.destinationCheckedAt = now.toISOString();
  f.installations.get(2).record.id = 22;
  const models = { Clinica: { findAll: async () => f.inventory.selectedClinics }, CampaignWorkspaceSetting: { findOne: async () => ({
    scope_type: 'group', scope_id: 5, accounts: [{ provider: 'google_ads', account_id: account }],
  }) } };
  const confirm = (page, recordId = 22) => confirmsGroupWebsiteClinic({ models, identity, clinic: f.inventory.selectedClinics[1],
    page: destinationKey(page), recordId, now, loadInventory: async () => f.inventory, loadInstallations: async () => f.installations });
  assert.equal(await confirm(second), true);
  assert.equal(await confirm(first), false);
  assert.equal(await confirm(second, 21), false);
  f.campaign.destinationComplete = false;
  assert.equal(await confirm(second), false);
});

test('one campaign authorizes both checked sites without spreading the authorization to another campaign', () => {
  const campaign = { ...fixture().campaign, groupClinicIds: [1, 2] };
  const clinicSites = [{ clinic_id: 1, record_id: 11 }, { clinic_id: 2, record_id: 22 }];
  const plan = verifiedMeasurementPlan({
    accounts: [{ provider: identity.provider, account_id: account, include_future: true, campaign_ids: [] }],
    checks: [
      { campaign, googleFormTestVerified: true, sharedSites: clinicSites },
      { campaign: { ...campaign, id: 'other', campaign_id: '31' }, ready: false },
    ],
    events: ['lead', 'schedule'],
    authorization: { destinations: [{ provider: identity.provider, account_id: account,
      events: [{ event: 'lead', destination_id: '201' }, { event: 'schedule', destination_id: '202' }] }] },
  });
  assert.deepEqual(plan.campaigns.map(row => row.campaign_id), ['30']);
  assert.deepEqual(plan.accounts[0].campaign_ids, ['30']);
  assert.deepEqual(plan.authorization.destinations[0].shared_web_campaigns, [{ campaign_id: '30', clinics: clinicSites }]);
});

test('adding a tested campaign preserves the unchanged Google grant only for campaigns already authorized', () => {
  const accountRow = { provider: identity.provider, account_id: account, include_future: false, campaign_ids: ['30', '31', '32'] };
  const destination = { provider: identity.provider, account_id: account, connection_id: 1, grant_fingerprint: 'a'.repeat(64),
    events: [{ event: 'lead', destination_id: '201' }] };
  const previous = { schema_version: 2, mode: 'measurement', status: 'active',
    account_authorizations: [{ ...accountRow, campaign_ids: ['30'] }],
    signals: { enabled: true, events: ['lead'], authorization: { destinations: [destination] } } };
  const checks = ['30', '31', '32'].map(campaign_id => ({
    campaign: { ...identity, campaign_id, id: campaign_id, assigned: true, clinicId: 1, status: 'ENABLED' },
    ready: campaign_id === '31',
  }));
  const plan = overrides => verifiedMeasurementPlan({ accounts: [accountRow], checks, events: ['lead'],
    authorization: { destinations: [destination] }, previous, ...overrides }).accounts[0].campaign_ids;
  assert.deepEqual(plan(), ['30', '31']);
  const changedAction = { ...destination, events: [{ event: 'lead', destination_id: '202' }] };
  assert.deepEqual(plan({ authorization: { destinations: [changedAction] } }), ['31']);
});

test('a shared conversion requires the original consented receipt, installation and live landing for the clinic', async () => {
  const lead = { id: 17, clinica_id: 2, grupo_clinica_id: 5, channel: 'paid', source: 'web',
    external_source: 'wordpress_appointment', source_detail: 'web_form', event_id: 'event-17',
    google_ads_customer_id: account, google_ads_campaign_id: '30', gclid: 'click-17',
    consentimiento_canal: { marketing: true, ad_user_data: 'granted' }, landing_url: second,
    page_url: 'https://second.example/pedir-cita/' };
  const config = { id: 22, assignment_scope: 'clinic', clinic_id: 2 };
  const capture = { lead, config, authentication: 'intake_config_hmac', domain: 'second.example', form: { page_url: lead.page_url } };
  const row = signedIntakeGoogleReceipt(capture);
  assert.match(row.group_google_web_receipt, /^[a-f0-9]{64}$/);
  assert.deepEqual(signedIntakeGoogleReceipt({ ...capture, authentication: 'server_hmac' }), {});
  assert.deepEqual(signedIntakeGoogleReceipt({ ...capture, form: { page_url: first } }), {});
  assert.deepEqual(signedIntakeGoogleReceipt({ ...capture, lead: { ...lead, consentimiento_canal: { ad_user_data: 'denied' } } }), {});
  const models = { LeadAttributionAudit: { findOne: async ({ where }) => where.lead_intake_id === lead.id
    && where['attribution_steps.group_google_web_receipt'] === row.group_google_web_receipt ? { id: 1 } : null } };
  assert.equal((await loadSharedGoogleReceipt({ models, lead, recordId: 22 })).landing, destinationKey(second));
  assert.equal(await loadSharedGoogleReceipt({ models, lead, recordId: 99 }), null);
  assert.equal(await loadSharedGoogleReceipt({ models, lead: { ...lead, gclid: 'other' }, recordId: 22 }), null);
  assert.equal(await loadSharedGoogleReceipt({ models, lead: { ...lead, id: 18 }, recordId: 22 }), null);
  const params = { models, clinic: { id_clinica: 2, grupoClinicaId: 5 }, lead, accountId: account, campaignId: '30',
    recordId: 22, now, verifyClinic: async input => input.page === destinationKey(second) };
  assert.equal(await assertSharedGoogleCampaignClinic(params), row.group_google_web_receipt);
  await assert.rejects(assertSharedGoogleCampaignClinic({ ...params, lead: null }), { code: 'workspace_google_group_receipt_required' });
  await assert.rejects(assertSharedGoogleCampaignClinic({ ...params, recordId: 1 }), { code: 'workspace_google_group_receipt_required' });
  await assert.rejects(assertSharedGoogleCampaignClinic({ ...params, verifyClinic: async () => false }), { code: 'workspace_google_group_destination_changed' });
  assert.deepEqual(receivedWhatsappGoogleReceipt(lead, { campaign: identity, recordId: 22, page: first }), {});
  const whatsapp = receivedWhatsappGoogleReceipt({ ...lead, source: 'google_ads', source_detail: 'whatsapp_dm' },
    { campaign: identity, recordId: 22, page: destinationKey(lead.page_url), landing: destinationKey(second) });
  assert.match(whatsapp.group_google_web_receipt, /^[a-f0-9]{64}$/);
});

test('group reporting uses the original clinic receipt, de-duplicates the investment and keeps individual clinic results separate', async () => {
  const f = fixture();
  const create = (id, clinica_id, landing_url, extra) => ({ id, clinica_id, landing_url, source: 'web', channel: 'paid',
    grupo_clinica_id: 5, google_ads_customer_id: account, google_ads_campaign_id: '30',
    event_id: `event-${id}`, created_at: new Date('2026-12-09T08:00:00Z'), ...extra });
  const leads = [create(1, 2, second, { external_source: 'wordpress_appointment' }),
    create(2, 1, first, { source_detail: 'tel_modal', page_url: first }),
    create(3, 1, second, { external_source: 'wordpress_appointment' }),
    create(4, 1, first, { external_source: 'wordpress_appointment' }),
    create(5, 1, 'https://first.example/otra/', { external_source: 'wordpress_appointment' }),
    create(6, 2, second, { source: 'google_ads', source_detail: 'whatsapp_dm', page_url: 'https://second.example/pedir-cita/' }),
    create(7, 2, second, { external_source: 'wordpress_appointment', channel: 'organic' })];
  const models = { FormSubmissionEvent: { findAll: async () => [
    { lead_intake_id: 1, clinic_id: 2, group_id: 5, page_url: 'https://second.example/pedir-cita/', event_id: 'event-1' },
    { lead_intake_id: 4, clinic_id: 1, group_id: 5, page_url: 'https://first.example/pedir-cita/', event_id: 'repeat-event' },
  ] }, LeadAttributionAudit: { findAll: async () => [
    { lead_intake_id: 2, channel: 'tel_modal', phone_event: destinationIdentifier('event-2'), phone_destination: destinationIdentifier(destinationKey(first)) },
    { lead_intake_id: 6, channel: 'whatsapp_web', whatsapp_destination: destinationIdentifier(destinationKey(second)), whatsapp_campaign: identity },
  ] } };
  await attachGroupWebsiteLeadRoutes({ models, leads, routes: f.routes() });
  assert.deepEqual(leads.filter(lead => lead.group_web_campaign_id).map(lead => lead.id), [1, 2, 6]);
  const fact = { ...identity, date: '2026-12-09', segment: ['main'], spend: 20.04, providerConversions: 0 };
  const report = aggregateReport({ campaigns: [{ ...f.campaign, groupClinicIds: [1, 2] }], leads: [...leads, leads[0]],
    facts: [fact, fact], appointments: [{ id_cita: 10, clinica_id: 2, lead_intake_id: 1, created_at: new Date('2026-12-09T09:00:00Z') },
      { id_cita: 11, clinica_id: 2, lead_intake_id: 2, created_at: new Date('2026-12-09T09:00:00Z') }], now, period: reportPeriod(30, now) });
  assert.equal(report.rows.length, 1);
  assert.equal(report.current.spend, 20.04);
  assert.equal(report.current.leads, 3);
  assert.equal(report.current.appointments, 1);
  assert.deepEqual(report.rows[0].clinicResults.map(row => row.current), [{ leads: 1, appointments: 0 }, { leads: 2, appointments: 1 }]);
  assert.equal(report.unattributedLeads, 3);
  const economic = budgetCampaignAttribution({ campaigns: [report.rows[0].campaign], leads,
    period: reportPeriod(30, now), budgets: [{ id: 8, clinic_id: 2, patient_id: 19, status: 'accepted', accepted_amount: 150,
      responded_at: new Date('2026-12-09T12:00:00Z') }],
    appointments: [{ id_cita: 10, clinica_id: 2, paciente_id: 19, lead_intake_id: 1, created_at: new Date('2026-12-09T09:00:00Z') }] });
  assert.deepEqual(economic.allocations.map(item => [item.campaignId, item.amountCents]), [[key, 15000]]);
});

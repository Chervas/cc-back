'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
require('./fixtures/campaign_offline_runtime.cjs');
const { workspaceWhatsappOriginMetadata, resolveWebWhatsappReception, receiptAttribution, selectedCampaignWebWhatsapp } =
  require('../../services/campaignWorkspaceWhatsappReception.service');
const { destinationIdentifier } = require('../../services/campaignWorkspaceReception.service');
const { externalCampaignIdentityKey } = require('../../services/externalCampaignAssignmentTargets.service');

const page = 'https://clinic.example/ads/ficha?oferta=primera';
const actualRef = 'abcdef123456';
const at = new Date('2026-12-05T16:00:00Z').getTime();
const transaction = { LOCK: { UPDATE: 'UPDATE' } };
const clickConsent = { version: 'consent_mode_v2', consent_provider: 'clinicaclick', marketing: true,
  ad_storage: 'granted', google_ads_click_measurement: 'granted', google_ads_user_data: 'denied',
  ad_user_data: 'denied', ad_personalization: 'denied' };

function fixture(provider = 'google_ads') {
  const isGoogle = provider === 'google_ads';
  const message = { id: 8, direction: 'inbound', content: `Hola\n[cc_ref:${actualRef}]`, metadata: { provider_type: 'text' } };
  const clinic = { id_clinica: 72, grupoClinicaId: 29, estado_clinica: true };
  const origin = { id: 1, ref: actualRef, clinic_id: 72, group_id: 29, page_url: page,
    createdAt: new Date(at - 10_000), expires_at: new Date(at + 10_000),
    ...(isGoogle ? { google_ads_customer_id: '5369171649', google_ads_campaign_id: '100', gclid: 'fictitious' } : {}),
    metadata: { campaign_web_origin: { version: 1, record_id: 3, meta: isGoogle ? null : { account_id: '22', campaign_id: '100' } } } };
  const campaign = { provider, account_id: isGoogle ? '5369171649' : '22', campaign_id: '100', clinicId: 72,
    assigned: true, paused: false, destinationComplete: true, urls: [page + '&utm_source=example'] };
  const models = { WhatsAppWebOrigin: { findOne: async options => {
    assert.deepEqual(options.where, { ref: actualRef, clinic_id: 72 });
    assert.equal(options.lock, 'UPDATE');
    return origin;
  } }, Clinica: { findByPk: async () => clinic } };
  const run = (overrides = {}) => resolveWebWhatsappReception({ models, clinicId: 72, message, occurredAt: at, transaction,
    loadInventory: async () => ({ campaigns: [campaign] }), resolveWeb: async ({ recordId }) => {
      assert.equal(recordId, 3);
      return { record: { domains: ['clinic.example'] }, records: {} };
    }, resolveMeta: async ({ attribution }) => ({ provider, ...attribution }), ...overrides });
  return { message, origin, campaign, clinic, models, run };
}

test('only the scoped server signature can record the installation and Meta identifiers', () => {
  const body = { metadata: { campaign_web_origin: { record_id: 99 }, mode: 'widget' }, cc_meta_campaign_id: '16', cc_meta_account_id: '17' };
  assert.deepEqual(workspaceWhatsappOriginMetadata({ body, config: { id: 3 }, authentication: 'server_hmac', pageUrl: page }), { mode: 'widget' });
  assert.deepEqual(workspaceWhatsappOriginMetadata({ body, config: { id: 3 }, authentication: 'intake_config_hmac', pageUrl: page }), {
    mode: 'widget', campaign_web_origin: { version: 1, record_id: 3, meta: { account_id: '17', campaign_id: '16' } },
  });
});

test('a consented Meta landing tag can follow a WhatsApp to its verified campaign and clinic', async () => {
  const f = fixture('meta_ads');
  const body = { utm_source: 'meta', utm_medium: 'paid_social', utm_campaign: f.campaign.campaign_id,
    consent: { marketing: true, ad_storage: 'granted' }, fbclid: 'sample' };
  const metadata = (payload, authentication = 'intake_config_hmac') => workspaceWhatsappOriginMetadata({
    body: payload, config: { id: 3 }, authentication, pageUrl: page, receivingPhoneId: '44',
  });
  f.origin.metadata = metadata(body);
  f.message.metadata.phone_number_id = '44';
  assert.equal(f.origin.metadata.campaign_web_origin.meta.account_id, null);
  const resolveMeta = async ({ attribution, clinicId }) => {
    assert.equal(clinicId, f.clinic.id_clinica);
    return { ...attribution, account_id: f.campaign.account_id, provider: 'meta_ads' };
  };
  const receipt = await f.run({ resolveMeta });
  assert.equal(receipt.fields.source, 'meta_ads');
  assert.equal(receipt.campaign.campaign_id, f.campaign.campaign_id);
  assert.equal(receipt.fields.consentimiento_canal, undefined);
  assert.equal(await f.run({ resolveMeta: async () => null }), null);
  assert.equal(await f.run({ resolveMeta, loadInventory: async () => ({ campaigns: [] }) }), null);
  for (const payload of [{ ...body, consent: { marketing: false } }, { ...body, consent: { marketing: true, ad_storage: 'denied' } },
    { ...body, gclid: 'competing-click' }, { ...body, utm_source: null }]) {
    assert.equal(metadata(payload).campaign_web_origin.meta, null);
  }
  assert.equal(metadata(body, 'server_hmac'), null);
});

test('a fresh provider text from the announced page can certify a Google or Meta acquisition', async () => {
  const google = await fixture().run();
  assert.equal(google.fields.page_url, page);
  assert.equal(google.fields.google_ads_customer_id, '5369171649');
  assert.equal(google.fields.google_ads_campaign_id, '100');
  assert.equal(google.fields.consentimiento_canal, undefined);
  const meta = await fixture('meta_ads').run();
  assert.equal(meta.fields.source, 'meta_ads');
  assert.equal(meta.identity.account_id, '22');
  assert.equal(meta.campaign.campaign_id, '100');
});

test('a contact on another page keeps the verified campaign landing and the actual contact page', async () => {
  const f = fixture();
  const contactPage = 'https://clinic.example/pedir-cita';
  f.origin.page_url = contactPage;
  const config = { id: 3, config: { features: { consent_mode_enabled: true, consent_provider: 'clinicaclick' } } };
  const metadata = (landing, consent = clickConsent) => workspaceWhatsappOriginMetadata({
    body: { landing_url: landing, consent, gclid: 'fictitious' }, config,
    authentication: 'intake_config_hmac', pageUrl: contactPage,
  });
  f.origin.metadata = metadata(page + '&gclid=discarded-from-page');
  const receipt = await f.run();
  assert.equal(receipt.fields.page_url, contactPage);
  assert.equal(receipt.fields.landing_url, page);
  assert.equal(receiptAttribution(receipt).web_whatsapp_destination, destinationIdentifier(page));
  for (const [landing, consent] of [['https://other.example/ads/ficha', clickConsent], [page, { marketing: false }]]) {
    f.origin.metadata = metadata(landing, consent);
    assert.equal(f.origin.metadata.campaign_web_origin.landing, undefined);
    assert.equal(await f.run(), null);
  }
});

test('automatic WhatsApp capture uses the selection that owns the campaign and honours individual clinic exclusions', () => {
  const { campaign } = fixture();
  const group = { scope_type: 'group', scope_id: 29, accounts: [
    { provider: 'google_ads', account_id: campaign.account_id, campaign_ids: [campaign.campaign_id] },
  ], updated_by_user_id: 7, preferences: { mode: 'measurement' } };
  const local = { ...group, scope_type: 'clinic', scope_id: 72 };
  assert.equal(selectedCampaignWebWhatsapp([group], 72, 29, campaign, true), group);
  assert.equal(selectedCampaignWebWhatsapp([local], 72, 29, campaign, true), null);
  assert.equal(selectedCampaignWebWhatsapp([local], 72, 29, campaign, false), local);
  assert.equal(selectedCampaignWebWhatsapp([{ ...local, accounts: [] }, group], 72, 29, campaign, true), null);
});

test('a received WhatsApp for a shared Google campaign stays with the clinic of its verified entry page', async () => {
  const f = fixture();
  const otherClinic = { id_clinica: 66, grupoClinicaId: 29, estado_clinica: true };
  const records = [{ id: 3, assignment_scope: 'clinic', clinic_id: 72, domains: ['clinic.example'], config: {} },
    { id: 4, assignment_scope: 'clinic', clinic_id: 66, domains: ['other.example'], config: {} }];
  const shared = { ...f.campaign, id: externalCampaignIdentityKey(f.campaign), clinicId: null, assigned: false,
    destinationCheckedAt: new Date(at - 1000).toISOString() };
  const check = { version: 1, source: 'workspace_google_ads', status: 'checked', complete: true, kind: 'web',
    checked_at: shared.destinationCheckedAt, urls: [page, 'https://other.example/ads/ficha'] };
  const selectedClinics = [f.clinic, otherClinic];
  f.models.Clinica.findAll = async () => selectedClinics;
  f.models.IntakeConfig = { findAll: async () => records };
  f.models.CampaignWorkspaceSetting = { findOne: async () => ({ scope_type: 'group', scope_id: 29,
    accounts: [{ provider: 'google_ads', account_id: shared.account_id }] }) };
  const run = () => f.run({ resolveWeb: async () => ({ record: records[0] }), loadInventory: async ({ scope }) => scope.groupId === 29
    ? { campaigns: [shared], authorizedGroups: [29], selectedClinics, groups: [29],
      accounts: [{ provider: 'google_ads', id: shared.account_id, shared: true, sharedOutsideScope: false }],
      google: [{ customerId: shared.account_id, assignmentScope: 'group', grupoClinicaId: 29 }],
      inventory: [{ ...shared, destination_detection: { workspace_google: check } }] } : { campaigns: [] } });
  const receipt = await run();
  assert.equal(receipt.fields.google_ads_campaign_id, shared.campaign_id);
  assert.equal(receipt.recordId, records[0].id);
  assert.equal(receipt.fields.consentimiento_canal, undefined);
  f.origin.page_url = 'https://other.example/ads/ficha';
  assert.equal(await run(), null);
  f.origin.page_url = page;
  check.urls[0] = 'https://clinic.example/otra-oferta';
  assert.equal(await run(), null);

  check.urls = [page];
  records.splice(0, records.length, { id: 3, assignment_scope: 'group', group_id: 29, domains: ['clinic.example'],
    config: { locations: [{ id: 72 }, { id: 66 }] } });
  assert.equal(await run(), null);
  f.origin.metadata.campaign_web_origin.receiving_phone_id = '855';
  f.message.metadata.phone_number_id = '856';
  assert.equal(await run(), null);
  f.message.metadata.phone_number_id = '855';
  const groupReceipt = await run();
  assert.equal(groupReceipt?.phoneId, '855');
  assert.equal(groupReceipt?.campaign.campaign_id, shared.campaign_id);
  assert.equal(groupReceipt?.sharedWebsite, true);
});

test('a group website reference bound to a receiving line requires that exact provider line', async () => {
  const f = fixture();
  f.origin.metadata = workspaceWhatsappOriginMetadata({ body: { metadata: { campaign_web_origin: { receiving_phone_id: '891' } } },
    config: { id: 3 }, authentication: 'intake_config_hmac', pageUrl: page, receivingPhoneId: '890' });
  assert.equal(f.origin.metadata.campaign_web_origin.receiving_phone_id, '890');
  assert.equal(await f.run(), null);
  f.message.metadata.phone_number_id = '891';
  assert.equal(await f.run(), null);
  f.message.metadata.phone_number_id = '890';
  assert.equal((await f.run()).fields.google_ads_campaign_id, '100');
});

test('only an explicitly consented website click can follow a new WhatsApp contact into Google measurement', async () => {
  const config = { id: 3, config: { features: { consent_mode_enabled: true, consent_provider: 'clinicaclick' } } };
  const metadata = (body, authentication = 'intake_config_hmac', intakeConfig = config) =>
    workspaceWhatsappOriginMetadata({ body, config: intakeConfig, authentication, pageUrl: page });
  const input = { gclid: 'fictitious', consent: { ...clickConsent, whatsapp: 'granted', email: 'fictitious@example.invalid' } };
  const allowed = fixture();
  allowed.origin.metadata = metadata(input);
  const receipt = await allowed.run();
  assert.equal(receipt.recordId, 3);
  assert.deepEqual(receipt.fields.consentimiento_canal, clickConsent);

  const enhanced = { ...input, consent: { ...clickConsent, google_ads_click_measurement: undefined,
    ad_user_data: 'granted', google_ads_user_data: 'granted', ad_personalization: 'granted' } };
  allowed.origin.metadata = metadata(enhanced);
  assert.deepEqual((await allowed.run()).fields.consentimiento_canal, clickConsent);

  const absent = [metadata({ consent: clickConsent }), metadata(input, 'server_hmac'),
    metadata(input, 'intake_config_hmac', { id: 3 }), metadata({ ...input, consent: { whatsapp: true, marketing: true } }),
    metadata({ ...input, consent: { ...clickConsent, ad_user_data: 'granted' } })];
  assert(absent.every(value => !value?.campaign_web_origin?.google_click_consent));
  allowed.origin.gclid = null;
  assert.equal((await allowed.run()).fields.consentimiento_canal, undefined);
  const meta = fixture('meta_ads');
  meta.origin.metadata.campaign_web_origin.google_click_consent = clickConsent;
  assert.equal((await meta.run()).fields.consentimiento_canal, undefined);
});

test('a signed WhatsApp reference with no identified campaign proves only the page received a contact', async () => {
  const org = fixture();
  delete org.origin.google_ads_customer_id;
  delete org.origin.google_ads_campaign_id;
  delete org.origin.gclid;
  const receipt = await org.run();
  assert.deepEqual(receipt, { originId: 1, page, fields: {} });
  assert.deepEqual(receiptAttribution(receipt), {
    web_contact_receipt: 'whatsapp_web', web_whatsapp_origin_kind: 'page', web_whatsapp_destination: destinationIdentifier(page),
  });
  org.origin.page_url = 'https://other.invalid/ads/ficha?oferta=primera';
  assert.equal(await org.run(), null);
});

test('a consented signed search origin classifies a received WhatsApp as organic', async () => {
  const capture = { consent: { analytics: true, marketing: false }, referrer: 'https://www.google.es/search?q=omit',
    metadata: { campaign_web_origin: { organic_search: true } } };
  const makeProof = (body, authentication = 'intake_config_hmac') =>
    workspaceWhatsappOriginMetadata({ body, config: { id: 3 }, authentication, pageUrl: page });
  const metadata = makeProof(capture);
  assert.deepEqual(metadata, { campaign_web_origin: { version: 1, record_id: 3, meta: null, organic_search: true } });
  const signed = fixture();
  for (const field of ['google_ads_customer_id', 'google_ads_campaign_id', 'gclid']) delete signed.origin[field];
  signed.origin.metadata = metadata;
  assert.deepEqual((await signed.run()).fields, { source: 'seo', channel: 'organic', page_url: page });
  signed.origin.fbclid = 'other-click';
  assert.deepEqual((await signed.run()).fields, {});
  const ineligible = [
    { ...capture, consent: { analytics: false, marketing: true } },
    { ...capture, consent: { analytics: true, analytics_storage: 'denied' } },
    { ...capture, referrer: 'https://www.google.es/maps' },
    { ...capture, referrer: 'https://www.google.es.fake.example/' },
    { ...capture, utm_medium: 'cpc' },
    { ...capture, cc_gads_campaign_id: '100' },
    { ...capture, fbclid: 'fictitious' },
  ];
  for (const body of ineligible) assert.equal(makeProof(body).campaign_web_origin.organic_search, undefined);
  assert.equal(makeProof(capture, 'server_hmac'), null);
  const fromPublishedIntake = { consent: { analytics: true }, utm_source: 'www.google.es', utm_medium: 'organic' };
  assert.equal(makeProof(fromPublishedIntake).campaign_web_origin.organic_search, true);
});

test('an expired or conflicting reference cannot label a lead or move it to another clinic', async () => {
  for (const change of [
    f => { f.origin.expires_at = new Date(at); },
    f => { f.origin.createdAt = new Date(at + 2000); },
    f => { f.origin.used_message_id = 9; },
    f => { f.origin.metadata.campaign_web_origin = undefined; },
    f => { f.origin.metadata.campaign_web_origin.meta = { account_id: '22', campaign_id: '23' }; },
    f => { f.origin.group_id = 8; },
    f => { f.campaign.clinicId = 66; },
    f => { f.campaign.paused = true; },
    f => { f.campaign.urls = [page.replace('primera', 'segunda')]; },
    f => { f.message.content += ' [cc_ref:deadbeef1234]'; },
    f => { f.message.direction = 'outbound'; },
  ]) {
    const f = fixture();
    change(f);
    assert.equal(await f.run(), null, change.toString());
  }
});

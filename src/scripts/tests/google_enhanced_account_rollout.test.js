'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildAccountRolloutPlan, readAccountRolloutRecords } = require('../../services/googleEnhancedConversionRollout.service');
const { resolveDocumentedEnhancedConversionAuthorization, resolveUserDataPolicy } = require('../../services/googleAdsConversionUpload.service');
const { forDestination } = require('../../../services/integrations-broker/src/google-enhanced-default');

const now = new Date('2026-12-09T12:00:00Z');
const authority = {
  scopeType: 'clinic', scopeId: 72, customerId: '5369171649', events: ['lead', 'schedule'],
  googleEvidenceRef: 'fixture-google-confirmation', advertiserAuthorizationRef: 'fixture-advertiser-authorization',
  googleGuidanceAt: '2026-12-08T10:00:00Z', advertiserAuthorizedAt: '2026-12-08T11:00:00Z',
  expiresAt: '2027-01-08T11:00:00Z',
};
const account = { customer_id: authority.customerId, mapped_to_scope: true,
  google_connection_healthy: true, google_ads_scope_granted: true, data_manager_scope_granted: true,
  conversion_tracking_settings_available: true, accepted_customer_data_terms: true, enhanced_conversions_for_leads_enabled: true,
  delivery_mode: 'broker', data_manager_quota_project_configured: true, data_manager_delivery_enabled: true };
const record = { assignment_scope: 'clinic', clinic_id: 72, group_id: 29, config: {
  features: { consent_mode_enabled: true, consent_provider: 'clinicaclick', form_intercept_enabled: true },
  google_ads: { phone_country_code: '34', events: { lead: { value: 15, conversion_action_id: '123' } } },
} };
const run = (overrides = {}) => buildAccountRolloutPlan({ scope: { assignment_scope: 'clinic', clinic_id: 72 },
  intakeRecord: record, authorities: [authority], accounts: [account], readiness: { ready: true }, now, ...overrides });

test('an authorized non-Propdental clinic activates just its account and preserves conversion destinations', () => {
  const result = run();
  assert.equal(result.status, 'activate');
  assert.equal(result.config.features.google_ads_user_data_runtime_enabled, true);
  assert.deepEqual(result.config.google_ads.events, record.config.google_ads.events);
  const target = { customer_id: authority.customerId, event_name: 'lead' };
  const authorized = resolveDocumentedEnhancedConversionAuthorization(result.config.google_ads, target, { now });
  assert.equal(authorized.valid, true);
  assert.equal(resolveDocumentedEnhancedConversionAuthorization(result.config.google_ads, { ...target, customer_id: '1100000000' }, { now }).valid, false);
  assert.equal(resolveDocumentedEnhancedConversionAuthorization(result.config.google_ads, { ...target, event_name: 'purchase' }, { now }).valid, false);
  assert.equal(resolveUserDataPolicy(result.config.google_ads, target, { now, adUserDataConsentStatus: 'DENIED' }).enabled, false);
  assert.equal(run({ intakeRecord: { ...record, config: result.config } }).status, 'already_active');
});

test('authorization and provider checks stay account and clinic scoped', () => {
  assert.throws(() => readAccountRolloutRecords(JSON.stringify([authority, authority])), /Duplicate/);
  assert.throws(() => readAccountRolloutRecords(JSON.stringify([{ ...authority, events: ['purchase'] }])), /Invalid/);
  for (const flag of ['accepted_customer_data_terms', 'enhanced_conversions_for_leads_enabled', 'mapped_to_scope',
    'data_manager_delivery_enabled', 'conversion_tracking_settings_available']) {
    assert.equal(run({ accounts: [{ ...account, [flag]: false }] }).status, 'blocked', flag);
  }
  assert.equal(run({ authorities: [{ ...authority, scopeType: 'group', scopeId: 29 }] }).status, 'blocked');
  assert.equal(run({ readiness: { ready: false, runtime_configuration_ready: true } }).status, 'blocked');
  const current = run();
  const reduced = run({ intakeRecord: { ...record, config: current.config },
    readiness: { ready: false, runtime_configuration_ready: true },
    authorities: [{ ...authority, events: ['contact', 'schedule'] }] });
  assert.deepEqual(reduced.config.google_ads.enhanced_conversions.allowlist.map(entry => entry.event_name), ['schedule']);
});

test('a pending account cannot block another, and withdrawing authorization disables enhanced upload', () => {
  const pending = { ...authority, customerId: '1100000000' };
  const started = run({ authorities: [authority, pending] });
  assert.deepEqual(started.pending, [pending.customerId]);
  assert.equal(started.status, 'activate');
  const removed = run({ intakeRecord: { ...record, config: started.config }, authorities: [] });
  assert.equal(removed.status, 'deactivate');
  assert.equal(removed.config.google_ads.user_data_enabled, false);
  assert.deepEqual(removed.config.google_ads.enhanced_conversions.allowlist, []);
});

test('an enrolled manager supplies the default for a newly connected CookieYes site', () => {
  const { scopeType, scopeId, customerId, ...evidence } = authority;
  const proof = { ...evidence, loginCustomerId: '2863224233', googleGuidanceAt: '2026-12-08T10:00:00.000Z',
    advertiserAuthorizedAt: '2026-12-08T11:00:00.000Z', expiresAt: '2027-01-08T11:00:00.000Z' };
  const intakeRecord = { ...record, config: { ...record.config, features: { ...record.config.features,
    consent_provider: 'external_cmp', external_cmp_provider: 'cookieyes' } } };
  const options = { intakeRecord, authorities: [], accounts: [{ ...account, enhanced_default: proof }] };
  const plan = run(options);
  assert.equal(plan.status, 'activate');
  const target = { customer_id: customerId, event_name: 'lead' };
  assert.equal(resolveDocumentedEnhancedConversionAuthorization(plan.config.google_ads, target, { now }).authorization.digest,
    forDestination(proof, customerId, 'lead').digest);
  assert.equal(run({ ...options, accounts: [account], intakeRecord: { ...intakeRecord, config: plan.config } }).status, 'deactivate');
  assert.equal(run({ ...options, intakeRecord: { ...intakeRecord, config: { ...intakeRecord.config,
    features: { ...intakeRecord.config.features, external_cmp_provider: 'complianz' } } } }).status, 'blocked');
  assert.equal(run({ ...options, accounts: [{ ...account, enhanced_default: proof, mapped_to_scope: false }] }).status, 'blocked');
});

test('a direct OAuth account gets the default through its own clinic mapping and Google permissions', () => {
  const direct = { ...account, customer_id: '9100000000', delivery_mode: 'legacy' };
  const options = { authorities: [], accounts: [direct], now: new Date('2026-12-10T00:00:00Z') };
  const plan = run(options);
  assert.equal(plan.status, 'activate');
  assert.deepEqual(plan.config.google_ads.enhanced_conversions.allowlist.map(entry => entry.customer_id), Array(4).fill(direct.customer_id));
  for (const constraint of ['mapped_to_scope', 'data_manager_scope_granted', 'data_manager_quota_project_configured', 'accepted_customer_data_terms', 'enhanced_conversions_for_leads_enabled']) {
    assert.equal(run({ ...options, accounts: [{ ...direct, [constraint]: false }] }).status, 'blocked', constraint);
  }
});

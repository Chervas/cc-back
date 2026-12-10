'use strict';
const assert = require('node:assert/strict'); const { randomBytes } = require('node:crypto');
const { DataTypes: D } = require('sequelize'); const { withIsolatedCampaignMysql } = require('./fixtures/isolated_campaign_mysql.fixture');
const { loadBusinessProfileJobs } = require('./fixtures/business_profile_jobs.fixture');
const { loadDiscoverySource } = require('./fixtures/business_profile_discovery.fixture');
withIsolatedCampaignMysql(async ({ sql, models, report }) => {
  const qi = sql.getQueryInterface();
  await require('../../../migrations/20260919200000-create-business-profile-mutation-journal').up(qi);
  await require('../../../migrations/20260919210000-create-business-profile-cache-coordination').up(qi);
  models.BusinessProfileCacheState = require('../../../models/businessprofilecachestate')(sql, D);
  for (const [name, key] of [['Clinicas', 'id_clinica'], ['GoogleConnections', 'id'], ['ClinicMetaAssets', 'id']]) {
    await qi.createTable(name, { [key]: { type: D.INTEGER, primaryKey: true } });
  }
  await sql.query('INSERT INTO Clinicas VALUES (71), (72)'); await sql.query('INSERT INTO GoogleConnections VALUES (81)');
  await require('../../../migrations/20250915103000-create-clinicbusinesslocations').up(qi, require('sequelize'));
  const migration = require('../../../migrations/20260913000000-add-business-profile-broker-read-binding');
  await migration.up(qi);
  await require('../../../migrations/20260913010000-create-business-profile-broker-revocations').up(qi, D);
  await require('../../../migrations/20261111150000-business-profile-managed-associations').up(qi, D);
  await require('../../../migrations/20261113160000-business-profile-binding-generations').up(qi, D);
  models.BusinessProfileBrokerRevocation = require('../../../models/businessprofilebrokerrevocation')(sql, D);
  models.BusinessProfileBrokerBinding = require('../../../models/businessprofilebrokerbinding')(sql, D);
  models.ClinicBusinessLocation = require('../../../models/clinicbusinesslocation')(sql, D);
  models.BusinessProfileDailyMetric = require('../../../models/businessprofiledailymetric')(sql, D);
  await require('../../../migrations/20250915103100-create-businessprofiledailymetrics').up(qi, require('sequelize'));
  await require('../../../migrations/20260715151000-dedupe-business-profile-daily-metrics').up(qi, require('sequelize'));
  for (const [name, file] of [['BusinessProfileReview', 'businessprofilereview'], ['BusinessProfilePost', 'businessprofilepost'], ['SyncLog', 'synclog']]) {
    models[name] = require('../../../models/' + file)(sql, D); await models[name].sync();
  }
  const location = await models.ClinicBusinessLocation.create({ id: 51, clinica_id: 71, google_connection_id: 81, location_id: 'locations/456', raw_payload: { keepExisting: 'FICTITIOUS_EXISTING' } });
  assert.equal(location.broker_read_connection_ref, null);
  await assert.rejects(location.update({ broker_read_connection_ref: 'connection:test' })); await location.reload();
  assert.equal(location.broker_read_connection_ref, null);
  await location.update({ broker_read_connection_ref: 'connection:test', broker_read_asset_ref: 'gbp:123:456' });
  await models.BusinessProfileBrokerBinding.create({ external_location_id: '456', connection_ref: 'connection:test', asset_ref: 'gbp:123:456', clinica_id: 71, google_connection_id: 81 });
  await assert.rejects(migration.down(qi), /Managed GBP bindings/);
  report.checks.push('Additive migration defaults to legacy, rejects half binding, blocks rollback with managed rows');
  let enabled = true; let providerCalls = 0; let tokenReads = 0; let legacyCalls = 0; let mode = 'complete'; const matching = []; const logs = [];
  const parent = 'accounts/123/locations/456';
  const contract = require('../../../services/integrations-broker/src/google-business-profile-contract');
  const { createGoogleBusinessProfileOperations } = require('../../../services/integrations-broker/src/google-business-profile');
  const { cursorCodec } = require('../../../services/integrations-broker/src/provider-cursor');
  const operations = createGoogleBusinessProfileOperations({ cursor: cursorCodec(randomBytes(32)), http: async request => {
    providerCalls++; assert.equal(request.token.toString(), 'FICTITIOUS_ACCESS_SENTINEL');
    const path = new URL('https://' + request.hostname + request.path);
    if (path.hostname === 'mybusinessaccountmanagement.googleapis.com') {
      assert.equal(path.pathname, '/v1/accounts/123'); return { name: 'accounts/123', accountName: 'FICTITIOUS_ACCOUNT', accountNumber: '001' };
    }
    if (path.pathname.includes('fetchMultiDailyMetrics')) return { multiDailyMetricTimeSeries: [{ dailyMetricTimeSeries: [{ dailyMetric: 'CALL_CLICKS', timeSeries: { datedValues: [
      { date: { year: 2026, month: 9, day: 1 }, value: '0' }, { date: { year: 2026, month: 9, day: 2 } }] } }] }] };
    if (path.pathname.endsWith('/reviews')) {
      const next = path.searchParams.has('pageToken'); if (mode === 'failed-page' && next) throw Error('FICTITIOUS_PROVIDER_FAILURE');
      const reviewId = next ? 'review-second' : 'review-first';
      return { reviews: [{ reviewId, reviewer: { displayName: 'FICTITIOUS_REVIEWER' }, starRating: 'FIVE', comment: 'FICTITIOUS_PUBLIC_REVIEW', updateTime: '2026-09-12T12:00:00.000Z' }], totalReviewCount: 2,
        nextPageToken: next ? undefined : 'FICTITIOUS_RAW_PAGE' };
    }
    if (path.pathname.endsWith('/localPosts')) return { localPosts: [{ name: parent + '/localPosts/post-one', summary: 'FICTITIOUS_POST', media: [{ googleUrl: 'https://example.invalid/photo.jpg' }] }] };
    if (path.pathname.endsWith('/media')) return { mediaItems: [{ name: parent + '/media/photo-one', googleUrl: 'https://example.invalid/photo.jpg' }] };
    if (path.pathname.endsWith('/VoiceOfMerchantState')) return { hasVoiceOfMerchant: true };
    assert.equal(path.pathname, '/v1/locations/456');
    if (mode === 'location-unavailable') {
      throw Object.assign(new Error('missing test profile'), { code: 'business_profile_location_unavailable' });
    }
    return { name: 'locations/456', title: 'FICTITIOUS_LOCATION', categories: { primaryCategory: { displayName: 'FICTITIOUS_CATEGORY' } }, metadata: { hasVoiceOfMerchant: true }, arbitrarySecret: 'FICTITIOUS_ACCESS_SENTINEL' };
  } });
  const api = require('../../services/businessProfileBroker.service');
  const service = api.createBusinessProfileBroker({ enabled: () => enabled, loadLocation: id => models.ClinicBusinessLocation.findByPk(id),
    loadManagedBinding: id => models.BusinessProfileBrokerBinding.findByPk(id), client: {
    async execute(command) {
      assert.equal(command.tenantRef, 'clinic:71'); assert.equal(command.assetRef, 'gbp:123:456'); assert.equal(command.connectionRef, 'connection:test');
      const operation = operations[command.operation]; operation.validate(command.payload);
      const data = await operation.execute({ ...command, principalId: 'qa-jobs', policyVersion: 'qa-v1', binding: { connectionRef: command.connectionRef }, secret: Buffer.from('FICTITIOUS_ACCESS_SENTINEL'), signal: new AbortController().signal });
      return { data: operation.project(data) };
    },
  } });
  const { metaSyncJobs: jobs } = loadBusinessProfileJobs({ models, broker: { ...service, binding: api.binding }, logs,
    legacyHttp: { get: async () => { legacyCalls++; throw Error('LEGACY_HTTP_FORBIDDEN'); } }, matching: async id => matching.push(id) });
  jobs._ensureGoogleAccessToken = async () => { tokenReads++; throw Error('LEGACY_TOKEN_FORBIDDEN'); };
  const metric = { clinica_id: 71, business_location_id: 51, metric_type: 'CALL_CLICKS', metric_subtype: '', date: '2026-09-02', value: 13 };
  await models.BusinessProfileDailyMetric.create(metric);
  await models.BusinessProfileReview.create({ clinica_id: 71, business_location_id: 51, review_name: 'stale-review', comment: 'FICTITIOUS_STALE' });
  const result = await jobs.executeBusinessProfileSync({ clinicId: 71, startDate: '2026-09-01', endDate: '2026-09-02' });
  assert.equal(result.status, 'completed', JSON.stringify(result.report)); assert.equal(result.report.reviews, 2); assert.equal(result.report.posts, 1); assert.equal(result.report.media, 1);
  assert.equal(tokenReads, 0); assert.equal(legacyCalls, 0); assert.equal(providerCalls, 7); assert.equal(matching.length, 2);
  await location.reload(); assert.equal(location.location_name, 'FICTITIOUS_LOCATION'); assert.equal(location.is_verified, true); assert.equal(location.raw_payload.keepExisting, 'FICTITIOUS_EXISTING');
  assert.equal(location.raw_payload.accountName, 'accounts/123'); assert.equal(location.raw_payload.arbitrarySecret, undefined);
  assert.equal(location.raw_payload.clinicaclick_media_items.length, 1); assert.equal(location.broker_read_connection_ref, 'connection:test');
  report.checks.push('Actual full job uses all six broker operations, opaque pagination, existing caches and internal matching contract without tokens');
  const discovery = loadDiscoverySource('services/businessProfileDiscovery.service.js', {
    sequelize: require('sequelize'), '../../models': models, './businessProfileBroker.service': service,
    './businessProfileBindingGeneration.service':require('../../services/businessProfileBindingGeneration.service'),
  }, { env: { GOOGLE_BUSINESS_PROFILE_BROKER_ENABLED: 'true' } });
  const discoveryRequest = { clinicIds: [71], connectionId: 81, revalidate: async () => {} };
  const inventory = await discovery.list(discoveryRequest);
  assert.equal(inventory[0].account.accountNumber, '001'); assert.equal(inventory[0].location.name, 'locations/456');
  await assert.rejects(discovery.assertLegacyAllowed(), { code: 'broker_legacy_discovery_blocked' });
  await assert.rejects(discovery.list({ ...discoveryRequest, clinicIds: [72] }), { code: 'broker_discovery_scope_unconfigured' });
  const pendingDiscovery = discovery.list({ ...discoveryRequest, revalidate: async () => {
    if (providerCalls > 9) await location.update({ is_active: false });
  } });
  await assert.rejects(pendingDiscovery); await location.update({ is_active: true });
  report.checks.push('Discovery default SQL queries return only exact registered scope, reject empty grants and discard concurrently deactivated mappings');

  // Actual resolver and Google model, with a credential sentinel in a wholly
  // fictional table. Every metadata resolution SELECT must exclude its columns.
  for (const [name, type] of Object.entries({ userId: D.INTEGER, googleUserId: D.STRING(128), userName: D.STRING(256), userEmail: D.STRING(256),
    accessToken: D.TEXT, refreshToken: D.TEXT, scopes: D.TEXT, expiresAt: D.DATE, created_at: D.DATE, updated_at: D.DATE })) {
    await qi.addColumn('GoogleConnections', name, { type, allowNull: true });
  }
  await sql.query("UPDATE GoogleConnections SET userId = 701, googleUserId = 'fictitious-subject', accessToken = 'FICTITIOUS_SQL_CREDENTIAL', refreshToken = 'FICTITIOUS_SQL_REFRESH'");
  models.GoogleConnection = require('../../../models/googleconnection')(sql, D);
  await qi.addColumn('Clinicas', 'grupoClinicaId', { type: D.INTEGER });
  models.Clinica = sql.define('DiscoveryClinic', { id_clinica: { type: D.INTEGER, primaryKey: true }, grupoClinicaId: D.INTEGER }, { tableName: 'Clinicas', timestamps: false });
  models.GoogleConnectionAssignment = sql.define('DiscoveryAssignment', { scopeKey: { type: D.STRING(128), primaryKey: true }, status: D.STRING(32), googleConnectionId: D.INTEGER }, { tableName: 'DiscoveryAssignments', timestamps: false });
  models.GoogleConnectionAssignment.belongsTo(models.GoogleConnection, { foreignKey: 'googleConnectionId', as: 'googleConnection' });
  await models.GoogleConnectionAssignment.sync();
  const emptyMappings = sql.define('DiscoveryEmptyMappings', { clinicaId: D.INTEGER, grupoClinicaId: D.INTEGER, assignmentScope: D.STRING(32), isActive: D.BOOLEAN, googleConnectionId: D.INTEGER }, { timestamps: false });
  await emptyMappings.sync();
  models.ClinicGoogleAdsAccount = models.ClinicWebAsset = models.ClinicAnalyticsProperty = emptyMappings;
  const resolver = loadDiscoverySource('services/scopeConnectionResolver.service.js', { '../../models': models, sequelize: require('sequelize') });
  await models.GoogleConnectionAssignment.create({ scopeKey: 'clinic:71', status: 'active', googleConnectionId: 81 });
  const statements = []; const originalLogging = sql.options.logging; sql.options.logging = statement => statements.push(statement);
  try {
    for (const path of ['assignment', 'mapping', 'user']) {
      if (path === 'mapping') await models.GoogleConnectionAssignment.destroy({ where: {} });
      const resolved = await resolver.resolveGoogleConnectionForScope({ userId: 701, clinicIdRaw: path === 'user' ? null : 71, metadataOnly: true });
      assert.equal(resolved.connection.id, 81); assert.deepEqual(Object.keys(resolved.connection.get()), ['id']);
    }
  } finally { sql.options.logging = originalLogging; }
  const selects = statements.filter(statement => /SELECT/.test(statement)); assert(selects.length > 3);
  for (const statement of selects) assert(!/accessToken|refreshToken|FICTITIOUS_SQL/.test(statement));
  report.checks.push('Actual assignment, mapped and user fallback resolver SELECTs load GoogleConnection.id only; fictional credential columns remain unread');
  const metrics = await models.BusinessProfileDailyMetric.findAll({ order: [['date', 'ASC']], raw: true });
  assert.equal(metrics.length, 2); assert.equal(metrics[0].value, 0); assert.equal(metrics[1].value, 13);
  assert((await models.BusinessProfileReview.findOne({ where: { review_name: 'stale-review' } })).google_missing_at);
  assert.equal(await models.BusinessProfileReview.count({ where: { review_name: 'review-first' } }), 1);
  report.checks.push('Missing metric does not overwrite consolidated value; complete reviews archive stale rows while preserving provider reviewId');
  await models.BusinessProfileReview.update({ google_missing_at: null }, { where: { review_name: 'stale-review' } });
  const context = await service.prepare(location, jobs._ensureGoogleAccessToken, new Map());
  mode = 'failed-page'; await assert.rejects(jobs._syncBusinessProfileReviews(location, context));
  assert.equal(await models.BusinessProfileReview.count({ where: { review_name: 'stale-review' } }), 1);
  mode = 'complete'; await jobs._syncBusinessProfileReviews(location, context, { maxPages: 1 });
  assert.equal(await models.BusinessProfileReview.count({ where: { review_name: 'stale-review' } }), 1);
  const incremental = await jobs.executeBusinessProfileReviewsSync({ clinicId: 71, maxPages: 5 });
  assert.equal(incremental.status, 'completed'); assert.equal(await models.BusinessProfileReview.count({ where: { review_name: 'stale-review' } }), 1);
  report.checks.push('Failed/truncated pagination and incremental job never delete stale review rows');

  const { profileUnavailable } = require('../../lib/businessProfileSyncAvailability');
  await location.reload();
  const lastGoodSync = +location.last_synced_at;
  const beforeUnavailable = providerCalls;
  mode = 'location-unavailable';
  const unavailable = await jobs.executeBusinessProfileSync({ clinicId: 71, startDate: '2026-09-01', endDate: '2026-09-02' });
  assert.equal(unavailable.status, 'failed');
  assert.equal(unavailable.retryable, false);
  assert.deepEqual(Array.from(unavailable.report.errors, error => [error.section, error.requiresConnection]), [['details', true]]);
  assert.equal(providerCalls, beforeUnavailable + 1);
  await location.reload();
  assert.equal(profileUnavailable(location), true);
  assert.equal(+location.last_synced_at, lastGoodSync);
  const deferredReviews = await jobs.executeBusinessProfileReviewsSync({ clinicId: 71 });
  assert.equal(deferredReviews.retryable, false);
  assert.equal(providerCalls, beforeUnavailable + 1);
  mode = 'complete';
  const recovered = await jobs.executeBusinessProfileSync({ clinicId: 71, startDate: '2026-09-01', endDate: '2026-09-02' });
  assert.equal(recovered.status, 'completed');
  await location.reload();
  assert.equal(profileUnavailable(location), false);
  assert.equal(location.raw_payload.clinicaclick_unavailable_profile_binding, null);
  report.checks.push('the business profile worker makes one provider call for a disconnected listing, keeps the last sync and resumes after access returns');

  enabled = false; const beforeDisabled = providerCalls;
  const disabled = await jobs.executeBusinessProfileReviewsSync({ clinicId: 71 }); assert.equal(disabled.status, 'failed');
  assert.equal(providerCalls, beforeDisabled); assert.equal(tokenReads, 0); assert.equal(legacyCalls, 0);
  enabled = true; await location.update({ clinica_id: 72 });
  await assert.rejects(service.read(location, context, 'details', {}), { code: 'broker_binding_invalid' }); assert.equal(providerCalls, beforeDisabled);
  report.checks.push('Persisted cohort fails closed when disabled or reassigned; no fallback or double provider execution');
  for (const row of await models.SyncLog.findAll({ raw: true })) assert(!JSON.stringify(row).includes('FICTITIOUS_ACCESS_SENTINEL'));
  assert(!JSON.stringify(logs).includes('FICTITIOUS_ACCESS_SENTINEL'));
  report.checks.push('Job logs and status rows contain no provider credential sentinel');
  const deletable = await models.ClinicBusinessLocation.create({ id: 52, clinica_id: 71, google_connection_id: 81, location_id: 'locations/999',
    broker_read_connection_ref: 'connection:test', broker_read_asset_ref: 'gbp:123:999' });
  await models.BusinessProfileBrokerBinding.create({ external_location_id: '999', connection_ref: 'connection:test', asset_ref: 'gbp:123:999', clinica_id: 71, google_connection_id: 81 });
  await deletable.destroy(); assert(await models.BusinessProfileBrokerBinding.findByPk('999'));
  const recreated = await models.ClinicBusinessLocation.create({ id: 53, clinica_id: 71, google_connection_id: 81, location_id: 'locations/999' });
  await assert.rejects(service.prepare(recreated, jobs._ensureGoogleAccessToken, new Map()), { code: 'broker_binding_invalid' });
  assert.equal(tokenReads, 0); await recreated.destroy();
  await assert.rejects(discovery.assertLegacyAllowed(), { code: 'broker_legacy_discovery_blocked' });
  report.checks.push('Independent registry survives mapping deletion and blocks a recreated legacy row before any token load');
  await location.update({ broker_read_connection_ref: null, broker_read_asset_ref: null });
  await assert.rejects(migration.down(qi), /Managed GBP bindings/);
  // Explicit rollback of exclusively fictitious registry records with all work drained.
  await models.BusinessProfileBrokerBinding.destroy({ where: {} });
  await migration.down(qi); await migration.up(qi); await location.reload();
  await discovery.assertLegacyAllowed(); assert.equal(await discovery.list(discoveryRequest), null);
  assert.equal(location.broker_read_connection_ref, null); assert.equal(location.location_name, 'FICTITIOUS_LOCATION');
  assert.equal(await models.BusinessProfileDailyMetric.count(), 2);
  report.checks.push('Fictitious drained rollback and reapply preserve domain rows and leave markers inactive');
}).catch(error => { console.error(error.message); process.exitCode = 1; });

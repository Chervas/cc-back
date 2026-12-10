'use strict';
require('./fixtures/scheduled_jobs.fixture.cjs');

const assert = require('assert/strict');
const { Op } = require('sequelize');
process.env.JOBS_AUTO_START = 'false';
process.env.RUNTIME_ROLE = 'gateway';
const db = require('../../../models');
const {
  MetaSyncJobs,
  metaSyncJobs,
  __test,
} = require('../../jobs/sync.jobs');
const jobExecutor = require('../../services/jobExecutor.service');
const { profileBinding, profileUnavailable } = require('../../lib/businessProfileSyncAvailability');

const NOW_MS = new Date('2026-07-15T12:00:00.000Z').getTime();
const GOOGLE_ENV = {
  GOOGLE_CLIENT_ID: 'client-id',
  GOOGLE_CLIENT_SECRET: 'client-secret',
};

// The credential boundary has dedicated SQL/HTTP/job tests. Keep this suite's
// existing provider-expiry contract isolated from any database access.
function ensureTestToken(connection, options = {}) {
  return __test.ensureGoogleConnectionAccessToken(connection, { ...options, credentials: {
    assert: async () => {}, request: async (_connection, send) => send(), saveRefresh: (row, values) => row.update(values),
  } });
}

function buildConnection(overrides = {}) {
  const updates = [];
  const connection = {
    accessToken: 'still-valid',
    refreshToken: 'refresh-token',
    expiresAt: new Date(NOW_MS + 60 * 60 * 1000),
    async update(patch) {
      updates.push(patch);
      Object.assign(this, patch);
    },
    ...overrides,
  };
  return { connection, updates };
}

function testBusinessProfileMetricMissingValueIsNotZero() {
  assert.equal(__test.googleBusinessMetricPointValue({ value: { value: '0' } }), 0);
  assert.equal(__test.googleBusinessMetricPointValue({ value: { value: '12' } }), 12);
  assert.equal(__test.googleBusinessMetricPointValue({ value: {} }), null);
  assert.equal(__test.googleBusinessMetricPointValue({}), null);
  assert.equal(__test.googleBusinessMetricPointValue({ value: 'invalid' }), null);
}

async function testAccessTokenRefreshContract() {
  {
    const { connection, updates } = buildConnection();
    let posts = 0;
    const token = await ensureTestToken(connection, {
      nowMs: NOW_MS,
      env: GOOGLE_ENV,
      httpClient: { post: async () => { posts += 1; } },
    });
    assert.equal(token, 'still-valid');
    assert.equal(posts, 0);
    assert.equal(updates.length, 0);
  }

  for (const [label, overrides] of [
    ['missing access token', { accessToken: null }],
    ['missing expiry', { expiresAt: null }],
    ['expired access token', { expiresAt: new Date(NOW_MS - 1000) }],
  ]) {
    const { connection, updates } = buildConnection(overrides);
    let request = null;
    const token = await ensureTestToken(connection, {
      nowMs: NOW_MS,
      env: GOOGLE_ENV,
      httpClient: {
        post: async (url, body, config) => {
          request = { url, body, config };
          return { data: { access_token: `renewed-${label}`, expires_in: 1800 } };
        },
      },
    });
    assert.equal(token, `renewed-${label}`);
    assert.match(request.url, /oauth2\.googleapis\.com\/token$/);
    assert.match(request.body, /grant_type=refresh_token/);
    assert.match(request.body, /refresh_token=refresh-token/);
    assert.equal(request.config.headers['Content-Type'], 'application/x-www-form-urlencoded');
    assert.equal(updates.length, 1);
    assert.equal(updates[0].accessToken, `renewed-${label}`);
    assert.equal(updates[0].expiresAt.toISOString(), new Date(NOW_MS + 1800 * 1000).toISOString());
  }

  await assert.rejects(
    () => ensureTestToken(
      buildConnection({ accessToken: null, refreshToken: null }).connection,
      { nowMs: NOW_MS, env: GOOGLE_ENV, httpClient: { post: async () => ({}) } }
    ),
    /no tiene refreshToken/
  );

  await assert.rejects(
    () => ensureTestToken(
      buildConnection({ expiresAt: new Date(NOW_MS - 1000) }).connection,
      {
        nowMs: NOW_MS,
        env: GOOGLE_ENV,
        httpClient: { post: async () => ({ data: { expires_in: 3600 } }) },
      }
    ),
    /no devolvió un access_token válido/
  );
}

function buildLocation(id) {
  const updates = [];
  return {
    id,
    location_id: `locations/${id}`,
    clinica_id: 66,
    google_connection_id: 9,
    updates,
    async update(patch) {
      updates.push(patch);
      Object.assign(this, patch);
    },
  };
}

async function withBusinessProfilePersistence(locations, callback) {
  const originalFindAll = db.ClinicBusinessLocation.findAll;
  const originalCreate = db.SyncLog.create;
  const originalBinding = db.BusinessProfileBrokerBinding.findByPk;
  const originalRevocation = db.BusinessProfileBrokerRevocation.findByPk;
  const originalConsole = {
    error: console.error,
    log: console.log,
    warn: console.warn,
  };
  const syncLogUpdates = [];
  db.ClinicBusinessLocation.findAll = async () => locations;
  db.BusinessProfileBrokerBinding.findByPk = async () => null;
  db.BusinessProfileBrokerRevocation.findByPk = async () => null;
  db.SyncLog.create = async () => ({
    id: 701,
    update: async (patch) => syncLogUpdates.push(patch),
  });
  console.error = () => {};
  console.log = () => {};
  console.warn = () => {};
  try {
    await callback(syncLogUpdates);
  } finally {
    db.ClinicBusinessLocation.findAll = originalFindAll;
    db.SyncLog.create = originalCreate;
    db.BusinessProfileBrokerBinding.findByPk = originalBinding;
    db.BusinessProfileBrokerRevocation.findByPk = originalRevocation;
    console.error = originalConsole.error;
    console.log = originalConsole.log;
    console.warn = originalConsole.warn;
  }
}

async function assertDurableJobFailure(jobType, result) {
  const method = jobType === 'business_profile_recent'
    ? 'executeBusinessProfileSync'
    : 'executeBusinessProfileReviewsSync';
  const original = metaSyncJobs[method];
  metaSyncJobs[method] = async () => result;
  try {
    const normalized = await jobExecutor.runJob({ id: 999, type: jobType, payload: {} });
    assert.equal(normalized.status, 'failed');
    assert.equal(normalized.retryable, true);
    assert.equal(normalized.syncLogId, 701);
    assert.equal(normalized.result.report.failedLocations, 1);
    assert.match(normalized.error.message, /1 de 2 ubicaciones/);
  } finally {
    metaSyncJobs[method] = original;
  }
}

async function testBusinessProfileSyncRetriesWhenOneLocationFails() {
  const locations = [buildLocation(1), buildLocation(2)];
  await withBusinessProfilePersistence(locations, async (syncLogUpdates) => {
    const jobs = new MetaSyncJobs();
    jobs.config.local.betweenLocationsSleepMs = 0;
    jobs._ensureGoogleAccessToken = async () => ({ accessToken: 'token' });
    jobs._syncBusinessProfileLocationDetails = async () => ({});
    jobs._syncBusinessProfileVoiceOfMerchantState = async () => ({ hasVoiceOfMerchant: true });
    jobs._syncBusinessProfileMetrics = async (location) => {
      if (location.id === 2) throw new Error('metrics provider unavailable');
      return 3;
    };
    jobs._syncBusinessProfileReviews = async () => 1;
    jobs._syncBusinessProfilePosts = async () => 2;
    jobs._syncBusinessProfileMedia = async () => 4;
    const locationMerges = [];
    jobs._mergeBusinessProfileLocation = async (location, rawPatch, columnPatch) => locationMerges.push({ location, rawPatch, columnPatch });

    const result = await jobs.executeBusinessProfileSync();
    assert.equal(result.status, 'failed');
    assert.equal(result.retryable, true);
    assert.equal(result.syncLogId, 701);
    assert.equal(result.processed, 1);
    assert.equal(result.report.failedLocations, 1);
    assert.equal(result.report.errors.length, 1);
    assert.match(result.error_message, /1 de 2 ubicaciones/);
    assert.equal(result.report.errors[0].section, 'metrics');
    const partial = locationMerges.find(row => row.location.id === 2);
    assert.equal(partial.columnPatch.sync_status, 'partial');
    assert.ok(partial.rawPatch.clinicaclick_reviews_synced_at);
    assert.ok(partial.rawPatch.clinicaclick_posts_synced_at);
    assert.equal(partial.rawPatch.clinicaclick_metrics_synced_at, undefined);
    assert.equal(syncLogUpdates.at(-1).status, 'failed');
    assert.equal(syncLogUpdates.at(-1).records_processed, 1);
    assert.deepEqual(syncLogUpdates.at(-1).status_report, result.report);
    assert.equal(syncLogUpdates.at(-1).error_message, result.error_message);
    await assertDurableJobFailure('business_profile_recent', result);
  });
}

async function testBusinessProfileSyncRetriesOnPartialLocation() {
  const locations = [buildLocation(1), buildLocation(2)];
  await withBusinessProfilePersistence(locations, async (syncLogUpdates) => {
    const jobs = new MetaSyncJobs();
    jobs.config.local.betweenLocationsSleepMs = 0;
    jobs._ensureGoogleAccessToken = async () => ({ accessToken: 'token' });
    jobs._syncBusinessProfileVoiceOfMerchantState = async () => ({ hasVoiceOfMerchant: true });
    jobs._syncBusinessProfileLocationDetails = async (location) => {
      if (location.id === 2) throw new Error('details provider unavailable');
      return {};
    };
    jobs._syncBusinessProfileMetrics = async () => 3;
    jobs._syncBusinessProfileReviews = async () => 1;
    jobs._syncBusinessProfilePosts = async () => 2;
    jobs._syncBusinessProfileMedia = async () => 4;
    jobs._mergeBusinessProfileLocation = async () => {};

    const result = await jobs.executeBusinessProfileSync();
    assert.equal(result.status, 'failed');
    assert.equal(result.processed, 2);
    assert.equal(result.report.failedLocations, 1);
    assert.equal(result.report.errors[0].section, 'details');
    assert.equal(syncLogUpdates.at(-1).status, 'failed');
  });
}

async function testUnavailableProfileStopsOnlyItsOwnSyncAndRetries() {
  const missing = buildLocation(1);
  const healthy = buildLocation(2);
  await withBusinessProfilePersistence([missing, healthy], async () => {
    const jobs = new MetaSyncJobs();
    jobs.config.local.betweenLocationsSleepMs = 0;
    jobs._ensureGoogleAccessToken = async () => ({ accessToken: 'token' });
    jobs._syncBusinessProfileLocationDetails = async (location) => {
      if (location.id === missing.id) {
        await location.update({ sync_status: 'error', raw_payload: { clinicaclick_unavailable_profile_binding: profileBinding(location) } });
        throw Object.assign(new Error('unavailable provider details'), { response: { status: 404, data: { error: { status: 'NOT_FOUND' } } } });
      }
      return {};
    };
    const seen = [];
    for (const [section, method] of [['verification', '_syncBusinessProfileVoiceOfMerchantState'], ['metrics', '_syncBusinessProfileMetrics'],
      ['reviews', '_syncBusinessProfileReviews'], ['posts', '_syncBusinessProfilePosts'], ['media', '_syncBusinessProfileMedia']]) {
      jobs[method] = async location => { seen.push([location.id, section]); return 0; };
    }
    jobs._mergeBusinessProfileLocation = async (location, rawPatch, columns) => location.update(columns || {});
    const result = await jobs.executeBusinessProfileSync();
    assert.equal(result.status, 'failed');
    assert.equal(result.retryable, false);
    assert.equal(result.processed, 1);
    assert.equal(healthy.sync_status, 'completed');
    assert.equal(profileUnavailable(missing), true);
    assert.equal(missing.last_synced_at, undefined);
    assert.deepEqual(result.report.errors.map(error => [error.locationId, error.section, error.requiresConnection]),
      [[missing.location_id, 'details', true]]);
    assert.deepEqual(seen, ['verification', 'metrics', 'reviews', 'posts', 'media'].map(section => [healthy.id, section]));

    seen.length = 0;
    const reviews = await jobs.executeBusinessProfileReviewsSync();
    assert.deepEqual(seen, [[healthy.id, 'reviews']]);
    assert.equal(reviews.retryable, false);
    assert.equal(reviews.processed, 1);
    assert.equal(reviews.report.errors[0].requiresConnection, true);
  });
}

async function testJobRetryRevisitsOnlyTransientProfileFailures() {
  const missing = { clinicaId: 65, locationId: 'locations/missing', requiresConnection: true };
  const delayed = { clinicaId: 66, locationId: 'locations/delayed', section: 'reviews' };
  const expected = [{ clinicId: 66, locationId: 'locations/delayed' }];
  const types = {
    business_profile_recent: 'executeBusinessProfileSync',
    business_profile_backfill: 'executeBusinessProfileBackfill',
    business_profile_reviews_recent: 'executeBusinessProfileReviewsSync',
    business_profile_backfill_locations: 'executeBusinessProfileBackfillForLocations',
  };
  for (const [type, method] of Object.entries(types)) {
    const original = metaSyncJobs[method];
    let received;
    metaSyncJobs[method] = async (...args) => { received = args; return { status: 'completed' }; };
    try {
      const request = { id: 1001, type, attempts: 2, payload: { mappings: [] },
        result_summary: { report: { errors: [missing, delayed] } } };
      await jobExecutor.runJob(request);
      assert.deepEqual(Array.isArray(received[0]) ? received[1] : received[0].retryMappings, expected);
      request.result_summary.report.errors = [missing];
      await jobExecutor.runJob(request);
      assert.deepEqual(Array.isArray(received[0]) ? received[1] : received[0].retryMappings, []);
      request.result_summary.report.errors.push({ scope: 'job' });
      await jobExecutor.runJob(request);
      assert.equal(Array.isArray(received[0]) ? received[1] : received[0].retryMappings ?? null, null);
    } finally { metaSyncJobs[method] = original; }
  }
}

async function testBusinessProfileReviewsSyncRetriesWhenOneLocationFails() {
  const locations = [buildLocation(1), buildLocation(2)];
  await withBusinessProfilePersistence(locations, async (syncLogUpdates) => {
    const jobs = new MetaSyncJobs();
    const locationMerges = [];
    jobs.config.local.betweenLocationsSleepMs = 0;
    jobs._ensureGoogleAccessToken = async () => ({ accessToken: 'token' });
    jobs._syncBusinessProfileReviews = async (location) => {
      if (location.id === 2) throw new Error('reviews provider unavailable');
      return 5;
    };
    jobs._mergeBusinessProfileLocation = async (location, rawPatch, columnPatch = {}) => {
      locationMerges.push({ locationId: location.id, rawPatch, columnPatch });
    };

    const result = await jobs.executeBusinessProfileReviewsSync();
    assert.equal(result.status, 'failed');
    assert.equal(result.retryable, true);
    assert.equal(result.syncLogId, 701);
    assert.equal(result.processed, 1);
    assert.equal(result.report.failedLocations, 1);
    assert.equal(result.report.errors.length, 1);
    assert.match(result.error_message, /1 de 2 ubicaciones/);
    assert.equal(syncLogUpdates.at(-1).status, 'failed');
    assert.deepEqual(syncLogUpdates.at(-1).status_report, result.report);
    assert.equal(locations[0].updates.length, 0);
    assert.equal(locations[1].updates.length, 0);
    assert.equal(locationMerges.length, 2);
    assert.equal(locationMerges[0].rawPatch.clinicaclick_reviews_sync_status, 'completed');
    assert.equal(locationMerges[1].rawPatch.clinicaclick_reviews_sync_status, 'error');
    assert.deepEqual(locationMerges[0].columnPatch, {});
    assert.deepEqual(locationMerges[1].columnPatch, {});
    await assertDurableJobFailure('business_profile_reviews_recent', result);
  });
}

async function testOldReviewsStopBeingNewWithoutProviderChanges() {
  const originalUpdate = db.BusinessProfileReview.update;
  let received = null;
  db.BusinessProfileReview.update = async (values, options) => {
    received = { values, options };
    return [3];
  };
  try {
    const jobs = new MetaSyncJobs();
    const now = new Date('2026-07-15T12:00:00.000Z');
    const affected = await jobs._expireOldBusinessProfileReviews({ id: 77 }, now);
    assert.equal(affected, 3);
    assert.deepEqual(received.values, { is_new: false });
    assert.equal(received.options.where.business_location_id, 77);
    assert.equal(received.options.where.is_new, true);
    assert.equal(
      received.options.where.create_time[Op.lt].toISOString(),
      new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString()
    );
  } finally {
    db.BusinessProfileReview.update = originalUpdate;
  }
}

async function testTargetedBackfillPropagatesEveryInternalFailure() {
  const jobs = new MetaSyncJobs();
  const calls = [];
  jobs.executeBusinessProfileBackfill = async ({ clinicId, locationIds }) => {
    calls.push({ clinicId: Number(clinicId), locationIds });
    if (Number(clinicId) === 65) {
      return {
        status: 'completed',
        processed: 1,
        syncLogId: 500,
        report: { locations: 1, processed: 1, errors: [] },
      };
    }
    if (Number(clinicId) === 66) {
      return {
        status: 'failed',
        retryable: true,
        processed: 1,
        syncLogId: 501,
        report: {
          locations: 2,
          processed: 1,
          metricRows: 3,
          errors: [{ clinicaId: 66, locationId: 'locations/b', message: 'provider error' }],
        },
      };
    }
    if (Number(clinicId) === 67) {
      return {
        status: 'completed',
        processed: 0,
        syncLogId: 502,
        report: {
          locations: 1,
          processed: 0,
          errors: [{ clinicaId: 67, locationId: 'locations/c', message: 'legacy partial' }],
        },
      };
    }
    return {
      status: 'completed',
      retryable: true,
      processed: 0,
      syncLogId: 503,
      report: { locations: 1, processed: 0, errors: [] },
    };
  };

  const mappings = [
    { clinicId: 65, locationId: 'locations/ok' },
    { clinicId: 66, locationId: 'locations/a' },
    { clinicId: 66, locationId: 'locations/b' },
    { clinicId: 67, locationId: 'locations/c' },
    { clinicId: 68, locationId: 'locations/d' },
  ];
  const result = await jobs.executeBusinessProfileBackfillForLocations(mappings);
  assert.equal(result.status, 'failed');
  assert.equal(result.retryable, true);
  assert.equal(result.syncLogId, 501);
  assert.equal(result.processed, 2);
  assert.match(result.error_message, /3 mappings terminaron con errores/);
  assert.deepEqual(result.report.syncLogIds, [500, 501, 502, 503]);
  assert.deepEqual(result.report.failedSyncLogIds, [501, 502, 503]);
  assert.deepEqual(result.report.failedMappings, [
    { clinicId: 66, locationId: 'locations/b' },
    { clinicId: 67, locationId: 'locations/c' },
    { clinicId: 68, locationId: 'locations/d' },
  ]);
  assert.deepEqual(calls, [
    { clinicId: 65, locationIds: ['locations/ok'] },
    { clinicId: 66, locationIds: ['locations/a', 'locations/b'] },
    { clinicId: 67, locationIds: ['locations/c'] },
    { clinicId: 68, locationIds: ['locations/d'] },
  ]);
  calls.length = 0;
  await jobs.executeBusinessProfileBackfillForLocations(mappings, [
    { clinicId: 66, locationId: 'locations/b' }, { clinicId: 66, locationId: 'locations/other' },
  ]);
  assert.deepEqual(calls, [{ clinicId: 66, locationIds: ['locations/b'] }]);

  const original = metaSyncJobs.executeBusinessProfileBackfillForLocations;
  metaSyncJobs.executeBusinessProfileBackfillForLocations = async () => result;
  try {
    const normalized = await jobExecutor.runJob({
      id: 1000,
      type: 'business_profile_backfill_locations',
      payload: { mappings },
    });
    assert.equal(normalized.status, 'failed');
    assert.equal(normalized.retryable, true);
    assert.equal(normalized.syncLogId, 501);
    assert.equal(normalized.result.report.failedMappings.length, 3);
  } finally {
    metaSyncJobs.executeBusinessProfileBackfillForLocations = original;
  }
}

async function run() {
  testBusinessProfileMetricMissingValueIsNotZero();
  await testAccessTokenRefreshContract();
  await testBusinessProfileSyncRetriesWhenOneLocationFails();
  await testBusinessProfileSyncRetriesOnPartialLocation();
  await testUnavailableProfileStopsOnlyItsOwnSyncAndRetries();
  await testJobRetryRevisitsOnlyTransientProfileFailures();
  await testBusinessProfileReviewsSyncRetriesWhenOneLocationFails();
  await testOldReviewsStopBeingNewWithoutProviderChanges();
  await testTargetedBackfillPropagatesEveryInternalFailure();
  console.log('business_profile_sync_retry.test.js: OK');
}

async function closeTestResources() {
  if (db.sequelize && typeof db.sequelize.close === 'function') {
    await db.sequelize.close();
  }
}

run()
  .then(async () => {
    await closeTestResources();
    process.exit(0);
  })
  .catch(async (error) => {
    console.error(error);
    try {
      await closeTestResources();
    } catch (closeError) {
      console.error(closeError);
    }
    process.exit(1);
  });

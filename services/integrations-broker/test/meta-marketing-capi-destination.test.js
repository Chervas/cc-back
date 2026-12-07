'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHmac, generateKeyPairSync } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { Broker } = require('../src/broker');
const { validateConfig } = require('../src/meta-marketing-oauth-main');
const { createMetaMarketingEnrollment } = require('../src/meta-marketing-enrollment');
const E = require('../src/meta-marketing-enrollment-contract');
const M = require('../src/meta-marketing-contract');
const Cap = require('../src/meta-marketing-capi-destination');
const CapiEvent = require('../src/meta-marketing-capi-event');
const { createCapiRotation } = require('../src/meta-marketing-capi-rotation');
const { createCapiSwitches } = require('../src/meta-marketing-capi-switches');
const { createMetaMarketingOAuthHttp } = require('../src/meta-marketing-oauth-http');
const { signRequest } = require('../src/auth');
const { fixture, TOKEN, APP } = require('./meta-marketing-oauth-fixture.cjs');

const payload = { clinicId: 72, datasetId: '611' };
const assetRef = 'meta-ad_account:301';
const capiToken = 'EAA_FICTITIOUS_CAPI_TOKEN_012345678901234567890';
const replacementToken = 'EAA_FICTITIOUS_CAPI_REPLACEMENT_12345678901234567890';
const day = 86400000;

function settings(f) {
  const secretArn = f.binding.secretArn.slice(0, f.binding.secretArn.lastIndexOf('/') + 1) + 'capi/qa-dataset-123456';
  return { cohort: Cap.COHORT, destinations: [{ ...payload, assetRef, scopeKey: 'group:9',
    appId: '101', subjectId: '722', secretArn, versionId: 'c'.repeat(32) }] };
}

async function ready(t, { enabled = true, delivery = false, appScopedSubjectId } = {}) {
  const f = fixture(t, { enrollment: true });
  const flow = await f.begin();
  const candidate = (await f.finish(flow)).data.candidate;
  const enrollmentId = randomUUID();
  const prepared = (await f.execute(E.OPERATIONS.prepare, { enrollmentId, flowId: flow.flowId,
    scopeDigest: flow.payload.scopeDigest, candidateDigest: candidate.digest, assetRefs: [assetRef] })).data;
  await f.execute(E.OPERATIONS.activate, { enrollmentId, scopeDigest: flow.payload.scopeDigest,
    selectionDigest: prepared.selectionDigest });
  const capiDestinations = settings(f);
  const entry = capiDestinations.destinations[0];
  if (appScopedSubjectId !== undefined) entry.appScopedSubjectId = appScopedSubjectId;
  const keys = generateKeyPairSync('ed25519');
  if (delivery) {
    entry.delivery = { policyRef: 'fictitious-eligibility-approval', events: ['Lead', 'QualifiedLead'], webOrigins: ['https://clinic.example'] };
    f.policy.principals.push({ id: CapiEvent.principal('staging'), keyId: 'qa-capi-sender', enabled: true, maxPerMinute: 20,
      publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }) });
  }
  const secret = { version: 1, kind: 'meta-marketing-capi', appId: entry.appId, subjectId: entry.subjectId,
    datasetId: entry.datasetId, token: capiToken };
  const secretValue = { stages: ['AWSCURRENT'], body: JSON.stringify(secret) };
  f.records.set(entry.secretArn, new Map([[entry.versionId, secretValue]]));

  const calls = [];
  const debug = { app_id: entry.appId, user_id: appScopedSubjectId ?? entry.subjectId, type: 'SYSTEM_USER', is_valid: true,
    scopes: ['ads_management'], expires_at: 0, data_access_expires_at: 0 };
  const posted = [];
  const provider = { debug, dataset: { id: entry.datasetId, ignored: capiToken },
    receipt: { events_received: 1, messages: ['Fictitious provider warning'], ignored: capiToken } };
  const request = (options, respond) => {
    const url = new URL('https://graph.facebook.com' + options.path);
    calls.push(url.pathname);
    const inspect = url.pathname.endsWith('/debug_token');
    const posting = url.pathname.endsWith('/events');
    const bearer = options.headers.authorization;
    const usesCandidate = inspect ? url.searchParams.get('input_token') === replacementToken : bearer === 'Bearer ' + replacementToken;
    if (usesCandidate) assert(provider.candidate);
    const expectedToken = usesCandidate ? replacementToken : capiToken;
    assert.equal(options.hostname, 'graph.facebook.com');
    assert.equal(options.method, posting ? 'POST' : 'GET');
    assert.equal(options.rejectUnauthorized, true);
    if (inspect) {
      assert.equal(url.searchParams.get('input_token'), expectedToken);
      assert.equal(options.headers.authorization, 'Bearer ' + entry.appId + '|' + APP);
    } else {
      assert.equal(url.pathname, '/v24.0/' + entry.datasetId + (posting ? '/events' : ''));
      assert.equal(url.searchParams.get('fields'), posting ? null : 'id');
      assert.equal(url.searchParams.get('appsecret_proof'), createHmac('sha256', APP).update(expectedToken).digest('hex'));
      assert.equal(options.headers.authorization, 'Bearer ' + expectedToken);
    }
    const req = new EventEmitter();
    let destroyed = false;
    req.destroy = () => { destroyed = true; };
    req.end = body => queueMicrotask(async () => {
      try {
        await provider.before?.(inspect);
        if (destroyed) return;
        if (posting) posted.push(JSON.parse(body.toString('utf8')));
        const res = new PassThrough();
        res.statusCode = 200;
        res.headers = { 'content-type': 'application/json' };
        respond(res);
        res.end(JSON.stringify(inspect ? { data: usesCandidate ? provider.candidate : provider.debug } : posting ? provider.receipt : provider.dataset));
      } catch (error) { req.emit('error', error); }
    });
    return req;
  };
  const store = f.current.store;
  let switches;
  const enrollment = createMetaMarketingEnrollment({ store, secrets: f.secrets, http: f.http, environment: 'staging', now: f.now,
    ...(enabled && { capiDestinations, capiTransport: Cap.createCapiTransport({ request, now: f.now }), capiSwitches: () => switches }) });
  t.after(() => enrollment.close());
  const broker = new Broker({ store, secrets: f.secrets, policy: f.policy, policyResolver: enrollment,
    operations: enrollment.operations, now: f.now });
  const check = (input = payload, overrides = {}, role = 'reader') =>
    f.execute(Cap.OPERATION, input, { assetRef, ...overrides }, role, { broker });
  const send = (input, overrides = {}, role = 'sender') => {
    const command = f.command(CapiEvent.SEND, input, { assetRef, requestId: CapiEvent.requestId(input), ...overrides });
    const signed = role === 'sender' ? signRequest(command, { keyId: 'qa-capi-sender', privateKey: keys.privateKey,
      audience: f.policy.audience, now: f.now() }) : f.signed(command, role);
    return broker.execute(signed.raw, signed.headers);
  };
  return { f, store, check, send, calls, posted, provider, request, entry, secret, secretValue, capiDestinations, enrollment,
    setSwitches: value => { switches = value; }, sender: keys.privateKey };
}

function rotation(r, { failExchange = false, autoActivate = false, failRevocation = false, revokeApplied = true } = {}) {
  const { f, entry, enrollment } = r;
  const reports = [];
  let exchanges = 0, revocations = 0;
  const http = createMetaMarketingOAuthHttp({ now: f.now, request(options, respond) {
    const url = new URL('https://graph.facebook.com' + options.path);
    assert.equal(options.hostname, 'graph.facebook.com');
    assert.equal(options.method, 'GET');
    assert.equal(options.rejectUnauthorized, true);
    const revoking = url.pathname.endsWith('/oauth/revoke');
    if (revoking) {
      assert.equal(url.searchParams.get('access_token'), replacementToken);
      assert.equal(url.searchParams.get('revoke_token'), capiToken);
      revocations++;
    } else {
      assert.equal(url.pathname, '/v24.0/oauth/access_token');
      assert.equal(url.searchParams.get('set_token_expires_in_60_days'), 'true');
      assert.equal(url.searchParams.get('grant_type'), 'fb_exchange_token');
      assert.equal(url.searchParams.get('fb_exchange_token'), capiToken);
      exchanges++;
    }
    assert.equal(url.searchParams.get('client_secret'), APP);
    assert.equal(url.searchParams.get('client_id'), entry.appId);
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => queueMicrotask(() => {
      if (revoking && revokeApplied) r.provider.debug.is_valid = false;
      if (revoking ? failRevocation : failExchange) return req.emit('error', Error('FICTITIOUS_UNKNOWN'));
      const res = new PassThrough();
      res.statusCode = 200;
      res.headers = { 'content-type': 'application/json' };
      respond(res);
      res.end(JSON.stringify(revoking ? { success: 'true' } : { access_token: replacementToken, token_type: 'bearer', expires_in: 60 * 86400 }));
    });
    return req;
  } });
  if (!r.store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='meta_marketing_capi_rotations'").get()) {
    assert.throws(() => createCapiRotation({ store: r.store, entries: [entry], http }), /no such table/);
    r.store.db.exec(readFileSync(resolve(__dirname, '../deploy/meta-marketing-capi-rotation.sql'), 'utf8'));
  }
  const deps = { store: r.store, authorize: value => enrollment.capiRotationAuthority(value, f.policy, () => f.binding),
    secrets: f.secrets, http, transport: Cap.createCapiTransport({ request: r.request, now: f.now }), now: f.now,
    report: result => reports.push(result) };
  let switches;
  if (autoActivate) {
    r.store.db.exec(readFileSync(resolve(__dirname, '../deploy/meta-marketing-capi-switches.sql'), 'utf8'));
    switches = createCapiSwitches({ ...deps, enabledArns: [entry.secretArn] });
    r.setSwitches(switches);
  }
  const worker = createCapiRotation({ ...deps, entries: [entry], switches });
  return { worker, reports, http, switches, count: () => exchanges, revocations: () => revocations };
}

test('Owner prepares one replacement near expiry, verifies permissions and leaves the pinned version active', async t => {
  const r = await ready(t, { delivery: true });
  const configured = { ...r.f.config, capiDestinations: r.capiDestinations, capiRenewalSecretArns: [r.entry.secretArn] };
  assert.doesNotThrow(() => validateConfig(configured));
  assert.throws(() => validateConfig({ ...configured, capiRenewalSecretArns: [r.f.binding.clientSecretArn] }), { code: 'invalid_request' });
  const { worker, reports, count } = rotation(r);
  t.after(() => worker.close());
  r.provider.debug.expires_at = Math.floor((r.f.now() + 14 * day + 60000) / 1000);
  await worker.tick();
  assert.equal(count(), 0);
  r.f.state.clock += 120000;
  r.provider.candidate = { ...r.provider.debug, expires_at: Math.floor((r.f.now() + 60 * day) / 1000) };
  await Promise.all([worker.tick(), worker.tick()]);
  assert.equal(count(), 1);
  assert.equal(reports[0]?.outcome, 'staged');
  const versions = r.f.records.get(r.entry.secretArn);
  assert.deepEqual(versions.get(r.entry.versionId).stages, ['AWSCURRENT']);
  const staged = versions.get(reports[0].versionId);
  assert.deepEqual(staged.stages, ['CC_CAPI_' + reports[0].versionId.replaceAll('-', '')]);
  assert.deepEqual(JSON.parse(staged.body), { ...r.secret, token: replacementToken });
  assert.equal((await r.check()).data.credentialVerified, true);
  assert(!JSON.stringify(reports).includes(replacementToken));
  const persisted = r.f.snapshot();
  assert.match(persisted, /meta_capi_renewal_requested/);
  assert.match(persisted, /meta_capi_renewal_staged/);
  assert(!persisted.includes(replacementToken));
  const restarted = rotation(r);
  await restarted.worker.tick();
  await restarted.worker.close();
  assert.equal(restarted.count(), 0);
  assert.equal(r.posted.length, 0);
});

test('Owner parks uncertain renewal and refuses a token with changed permissions', async t => {
  for (const [scenario, reason] of [['lost Meta response', 'provider_failed'],
    ['lost Secrets Manager acknowledgement', 'secret_unavailable'], ['different grant', 'scope_denied']]) {
    await t.test(scenario, async t => {
      const r = await ready(t, { delivery: true });
      r.provider.debug.expires_at = Math.floor((r.f.now() + 5 * day) / 1000);
      r.provider.candidate = { ...r.provider.debug, ...(scenario === 'different grant' ? { scopes: ['ads_management', 'pages_manage_posts'] } : {}),
        expires_at: Math.floor((r.f.now() + 60 * day) / 1000) };
      const lostPut = scenario === 'lost Secrets Manager acknowledgement';
      r.f.state.losePut = lostPut;
      const { worker, reports, count } = rotation(r, { failExchange: scenario === 'lost Meta response' });
      await worker.tick();
      await worker.tick();
      await worker.close();
      assert.equal(count(), 1);
      assert.equal(reports[0]?.reason, reason);
      const row = r.store.db.prepare('SELECT state, candidate_version_id FROM meta_marketing_capi_rotations').get();
      assert.equal(row.state, 'requested');
      const versions = r.f.records.get(r.entry.secretArn);
      assert.equal(versions.size, lostPut ? 2 : 1);
      assert.equal(versions.has(row.candidate_version_id), lostPut);
      assert.deepEqual(versions.get(r.entry.versionId).stages, ['AWSCURRENT']);
      assert.equal((await r.check()).data.credentialVerified, true);
    });
  }
});

test('Owner changes the exact version, keeps authorization stable and retires only after a new durable CAPI receipt', async t => {
  const r = await ready(t, { delivery: true });
  const configured = { ...r.f.config, capiDestinations: r.capiDestinations, capiRenewalSecretArns: [r.entry.secretArn] };
  assert.doesNotThrow(() => validateConfig({ ...configured, capiActivateSecretArns: [r.entry.secretArn] }));
  assert.throws(() => validateConfig({ ...configured, capiActivateSecretArns: [r.f.binding.clientSecretArn] }), { code: 'invalid_request' });
  r.provider.receipt = { events_received: 1 };
  const original = await sample(r);
  assert.equal((await r.send(original)).data.status, 'accepted');
  r.provider.debug.expires_at = Math.floor((r.f.now() + 5 * day) / 1000);
  r.provider.candidate = { ...r.provider.debug, expires_at: Math.floor((r.f.now() + 60 * day) / 1000) };
  r.f.state.loseCapiPromotion = true;
  const first = rotation(r, { autoActivate: true });
  await first.worker.tick();
  await first.worker.close();
  const current = () => r.store.db.prepare('SELECT * FROM meta_marketing_capi_switches').get();
  assert.equal(current()?.state, 'active');
  assert.equal(first.count(), 1);
  assert.equal(first.revocations(), 0);
  const allVersions = r.f.records.get(r.entry.secretArn);
  assert.deepEqual(allVersions.get(r.entry.versionId).stages, ['AWSPREVIOUS']);
  assert(allVersions.get(current().candidate_version_id).stages.includes('AWSCURRENT'));
  const restarted = rotation(r, { autoActivate: true });
  t.after(() => restarted.worker.close());
  assert.equal((await r.check()).data.destinationRevision, original.destinationRevision);
  assert.equal((await r.send(original)).replayed, true);
  r.provider.receipt = { events_received: 1, messages: ['Fictitious warning'] };
  assert.equal((await r.send({ ...original, event: webEvent(r.f) })).data.status, 'warning');
  await restarted.worker.tick({ reconcileOnly: true });
  assert.equal(current().state, 'active');
  assert.equal(restarted.revocations(), 0);
  r.provider.receipt = { events_received: 1 };
  const replacement = { ...original, event: webEvent(r.f) };
  assert.equal((await r.send(replacement)).data.status, 'accepted');
  assert.equal(current().state, 'confirmed');
  const receiptId = CapiEvent.requestId(replacement);
  assert.equal(current().receipt_request_id, receiptId);
  assert.equal(r.store.db.prepare('SELECT state FROM commands WHERE id = ?').get(receiptId).state, 'completed');
  await restarted.worker.tick({ reconcileOnly: true });
  await restarted.worker.tick({ reconcileOnly: true });
  assert.equal(current().state, 'retired');
  assert.equal(restarted.revocations(), 1);
  assert.equal(restarted.count(), 0);
  assert.equal(r.provider.debug.is_valid, false);
  assert.deepEqual(allVersions.get(current().candidate_version_id).stages, ['AWSCURRENT']);
  assert(!r.f.snapshot().includes(replacementToken));
  assert.equal((await r.send(replacement)).replayed, true);
  assert.equal(r.posted.length, 3);
});

test('A lost Meta revocation acknowledgement is resolved by inspection without another revocation', async t => {
  const r = await ready(t, { delivery: true });
  r.provider.debug.expires_at = Math.floor((r.f.now() + 5 * day) / 1000);
  r.provider.candidate = { ...r.provider.debug, expires_at: Math.floor((r.f.now() + 60 * day) / 1000) };
  const { worker, revocations } = rotation(r, { autoActivate: true, failRevocation: true });
  t.after(() => worker.close());
  await worker.tick();
  r.provider.receipt = { events_received: 1 };
  await r.send(await sample(r));
  const state = () => r.store.db.prepare('SELECT state FROM meta_marketing_capi_switches').get().state;
  await worker.tick({ reconcileOnly: true });
  assert.equal(state(), 'revoking');
  assert.equal(revocations(), 1);
  await worker.tick({ reconcileOnly: true });
  assert.equal(state(), 'retired');
  assert.equal(revocations(), 1);
});

test('A quiet account can reconcile natural expiration without an accepted event or a revocation call', async t => {
  const r = await ready(t, { delivery: true });
  r.provider.debug.expires_at = Math.floor((r.f.now() + 5 * day) / 1000);
  r.provider.candidate = { ...r.provider.debug, expires_at: Math.floor((r.f.now() + 60 * day) / 1000) };
  const { worker, revocations, count } = rotation(r, { autoActivate: true });
  t.after(() => worker.close());
  await worker.tick();
  const row = () => r.store.db.prepare('SELECT * FROM meta_marketing_capi_switches').get();
  assert.equal(row().state, 'active');
  await worker.tick();
  assert.equal(row().state, 'active');
  r.provider.debug.is_valid = false;
  await worker.tick();
  assert.equal(row().state, 'retired');
  assert.equal(row().receipt_request_id, null);
  assert.equal(revocations(), 0);
  assert.equal(count(), 1);
  assert.equal(r.posted.length, 0);
  assert.equal((await r.check()).data.credentialVerified, true);
});

test('Owner will not use an unrelated current version or revoke an earlier version during a rollback', async t => {
  const r = await ready(t, { delivery: true });
  r.provider.debug.expires_at = Math.floor((r.f.now() + 5 * day) / 1000);
  r.provider.candidate = { ...r.provider.debug, expires_at: Math.floor((r.f.now() + 60 * day) / 1000) };
  const stageOnly = rotation(r);
  await stageOnly.worker.tick();
  await stageOnly.worker.close();
  const { worker, revocations, reports } = rotation(r, { autoActivate: true });
  t.after(() => worker.close());
  const versions = r.f.records.get(r.entry.secretArn);
  const foreign = 'f'.repeat(32);
  versions.set(foreign, { stages: ['AWSCURRENT'], body: r.secretValue.body });
  r.secretValue.stages = ['AWSPREVIOUS'];
  await worker.tick({ reconcileOnly: true });
  assert.equal(reports.at(-1)?.reason, 'secret_version_changed');
  assert.equal(r.store.db.prepare('SELECT COUNT(*) AS n FROM meta_marketing_capi_switches').get().n, 0);
  await assert.rejects(r.check(), { code: 'secret_version_changed' });
  versions.delete(foreign);
  r.secretValue.stages = ['AWSCURRENT'];
  await worker.tick({ reconcileOnly: true });
  r.provider.receipt = { events_received: 1 };
  await r.send(await sample(r));
  const row = r.store.db.prepare('SELECT * FROM meta_marketing_capi_switches').get();
  const promoted = versions.get(row.candidate_version_id);
  r.secretValue.stages = ['AWSCURRENT'];
  promoted.stages = promoted.stages.filter(stage => stage !== 'AWSCURRENT').concat('AWSPREVIOUS');
  await worker.tick({ reconcileOnly: true });
  assert.equal(revocations(), 0);
  assert.equal(r.store.db.prepare('SELECT state FROM meta_marketing_capi_switches').get().state, 'confirmed');
});

test('Owner only accepts explicit exact destinations and a separate environment-specific secret', t => {
  const f = fixture(t, { enrollment: true });
  const base = settings(f);
  assert.doesNotThrow(() => validateConfig({ ...f.config, capiDestinations: base }));
  for (const fields of [{ appId: '999' }, { clinicId: 999 }, { secretArn: f.binding.clientSecretArn },
    { secretArn: base.destinations[0].secretArn.replace('staging/', 'dev/') }, { versionId: 'current' }, { appScopedSubjectId: null }]) {
    assert.throws(() => validateConfig({ ...f.config, capiDestinations: { ...base, destinations: [{ ...base.destinations[0], ...fields }] } }),
      { code: 'invalid_request' });
  }
});

test('Owner can pin the Meta app-specific system user ID while keeping the canonical identity in the secret', async t => {
  const r = await ready(t, { appScopedSubjectId: '819' });
  assert.doesNotThrow(() => validateConfig({ ...r.f.config, capiDestinations: r.capiDestinations }));
  assert.equal((await r.check()).data.credentialVerified, true);
  assert.equal(r.secret.subjectId, r.entry.subjectId);
  r.provider.debug.user_id = r.entry.subjectId;
  await assert.rejects(r.check(), { code: 'oauth_identity_mismatch' });
  r.provider.debug.user_id = r.entry.appScopedSubjectId;
  r.provider.debug.type = 'USER';
  await assert.rejects(r.check(), { code: 'oauth_identity_mismatch' });
  assert.deepEqual(r.calls, ['/v24.0/debug_token', '/v24.0/611', '/v24.0/debug_token', '/v24.0/debug_token']);
});

test('signed read checks the dedicated system credential and exact dataset, persists only safe command and audit', async t => {
  const r = await ready(t);
  const result = await r.check();
  assert.deepEqual(result.data, { ...payload, credentialExpiresAt: null, credentialVerified: true, datasetReadVerified: true,
    deliveryVerified: false, eligibleEvents: [], eligibleWebOrigins: [], verifiedAt: r.f.now(), destinationRevision: result.data.destinationRevision });
  assert.match(result.data.destinationRevision, /^[a-f0-9]{64}$/);
  assert.deepEqual(r.calls, ['/v24.0/debug_token', '/v24.0/611']);
  const state = r.f.snapshot();
  assert.match(state, /meta_enrollment_capi_destination_check_completed/);
  for (const sensitive of [TOKEN, APP, capiToken, r.entry.secretArn]) {
    assert(!state.includes(sensitive));
    assert(!JSON.stringify(result).includes(sensitive));
  }
});

test('a CAPI destination check expires at the earliest limit reported by Meta', async t => {
  const r = await ready(t);
  const seconds = Math.floor(r.f.now() / 1000);
  r.provider.debug.expires_at = seconds + 3600;
  assert.equal((await r.check()).data.credentialExpiresAt, (seconds + 3600) * 1000);
  r.provider.debug.data_access_expires_at = seconds + 1800;
  assert.equal((await r.check()).data.credentialExpiresAt, (seconds + 1800) * 1000);
  r.provider.debug.data_access_expires_at = seconds;
  await assert.rejects(r.check(), { code: 'credential_revoked' });
  assert.equal(r.calls.at(-1), '/v24.0/debug_token');
  assert.equal(r.posted.length, 0);
});

test('wrong clinic, asset, signer or extra inputs fail before Secrets Manager and Graph', async t => {
  const r = await ready(t);
  const before = r.f.state.awsCalls.length;
  await assert.rejects(r.check({ ...payload, clinicId: 71 }), { code: 'scope_denied' });
  await assert.rejects(r.check({ ...payload, datasetId: '612' }), { code: 'scope_denied' });
  await assert.rejects(r.check(payload, { assetRef: 'meta-ad_account:302' }), { code: 'scope_denied' });
  await assert.rejects(r.check(payload, {}, 'assetControl'), { code: 'scope_denied' });
  await assert.rejects(r.check({ ...payload, test_event_code: 'TEST' }), { code: 'invalid_request' });
  assert.equal(r.f.state.awsCalls.length, before);
  assert.equal(r.calls.length, 0);
});

test('automatic read selects only an unambiguous owner destination for that exact clinic and account', async t => {
  const r = await ready(t);
  const auto = { clinicId: payload.clinicId, datasetId: null };
  r.capiDestinations.destinations.push({ ...r.entry, clinicId: 71, datasetId: '613', secretArn: r.entry.secretArn + '-other-clinic' });
  const verified = await r.check(auto);
  assert.equal(verified.data.datasetId, '611');
  assert.equal(verified.data.deliveryVerified, false);
  assert.deepEqual(r.calls, ['/v24.0/debug_token', '/v24.0/611']);
  const before = r.f.state.awsCalls.length;
  r.capiDestinations.destinations.push({ ...r.entry, datasetId: '612', secretArn: r.entry.secretArn + '-alternate' });
  await assert.rejects(r.check(auto), { code: 'scope_denied' });
  await assert.rejects(r.check({ ...auto, clinicId: 999 }), { code: 'scope_denied' });
  assert.equal(r.f.state.awsCalls.length, before);
  assert.equal(r.calls.length, 2);
  assert.equal((await r.check()).data.datasetId, '611');
  assert.equal(r.posted.length, 0);
});

test('an active enrollment without CAPI opt-in cannot check a destination', async t => {
  const r = await ready(t, { enabled: false });
  await assert.rejects(r.check(), { code: 'scope_denied' });
  assert.equal(r.calls.length, 0);
});

test('a different system user, a user credential and an unexpected returned dataset fail closed', async t => {
  const r = await ready(t);
  r.provider.debug.user_id = '730';
  await assert.rejects(r.check(), { code: 'oauth_identity_mismatch' });
  r.provider.debug.user_id = r.entry.subjectId;
  r.provider.debug.type = 'USER';
  await assert.rejects(r.check(), { code: 'oauth_identity_mismatch' });
  assert(r.calls.every(path => path.endsWith('/debug_token')));
  r.provider.debug.type = 'SYSTEM_USER';
  r.provider.dataset.id = '612';
  await assert.rejects(r.check(), { code: 'scope_denied' });
});

test('version movement, a mismatched secret envelope and revoked enrollment invalidate the proof', async t => {
  const r = await ready(t);
  r.secretValue.body = JSON.stringify({ ...r.secret, datasetId: '612' });
  await assert.rejects(r.check(), { code: 'secret_unavailable' });
  assert.equal(r.calls.length, 0);
  r.secretValue.body = JSON.stringify(r.secret);
  r.provider.before = inspect => { if (!inspect) r.secretValue.stages = ['AWSPREVIOUS']; };
  await assert.rejects(r.check(), { code: 'secret_version_changed' });
  r.secretValue.stages = ['AWSCURRENT'];
  r.provider.before = inspect => inspect ? undefined : r.f.execute(M.REVOKE, {}, { assetRef }, 'assetControl');
  await assert.rejects(r.check(), { code: 'asset_revoked' });
  const count = r.calls.length;
  await assert.rejects(r.check(), { code: 'asset_revoked' });
  assert.equal(r.calls.length, count);
});

test('Owner serves CAPI over signed TLS with separate keys and withdraws access when opt-in ends', async t => {
  const r = await ready(t, { delivery: true });
  const { f, request, calls, capiDestinations } = r;
  const fs = require('node:fs');
  const path = require('node:path');
  const net = require('node:net');
  const { execFileSync } = require('node:child_process');
  const { allowPort, removePort } = require('./offline-guard.cjs');
  const { main } = require('../src/meta-marketing-oauth-main');
  const { createIntegrationsBrokerClient } = require('../../../src/lib/integrationsBrokerClient');
  const config = { ...f.config, stateFile: f.filename, capiDestinations,
    capiRenewalSecretArns: [r.entry.secretArn], capiActivateSecretArns: [r.entry.secretArn] };
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', config.tlsKeyFile,
    '-out', config.tlsCertFile, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  fs.chmodSync(config.tlsKeyFile, 0o600);
  fs.chmodSync(config.tlsCertFile, 0o600);
  const probe = net.createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  config.port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  allowPort(config.port);
  const file = path.join(f.dir, 'capi-config.json');
  const write = () => fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const renewal = rotation(r, { autoActivate: true });
  t.after(() => renewal.worker.close());
  r.provider.debug.expires_at = Math.floor((f.now() + 5 * day) / 1000);
  r.provider.candidate = { ...r.provider.debug, expires_at: Math.floor((f.now() + 60 * day) / 1000) };
  const options = { http: { ...f.http, withRefreshedCapiToken: renewal.http.withRefreshedCapiToken,
    revokePreviousCapiToken: renewal.http.revokePreviousCapiToken },
    capiRequest: request, adsNow: f.now, adsWait: async ms => { f.state.clock += ms; },
    awsFactory: async () => ({ secrets: f.aws, sink: { async write() { return { versionId: 'FICTITIOUS_AUDIT', digest: 'fictitious' }; } }, close() {} }) };
  let app;
  try {
    write();
    app = await main(file, options);
    const limit = Date.now() + 2000;
    while (app.store.db.prepare('SELECT state FROM meta_marketing_capi_switches').get()?.state !== 'active' && Date.now() < limit) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(app.store.db.prepare('SELECT state FROM meta_marketing_capi_switches').get()?.state, 'active');
    const client = createIntegrationsBrokerClient({ origin: 'https://127.0.0.1:' + config.port,
      audience: f.policy.audience, keyId: 'qa-reader', privateKey: f.reader.privateKey.export({ type: 'pkcs8', format: 'pem' }),
      ca: fs.readFileSync(config.tlsCertFile) });
    const sender = createIntegrationsBrokerClient({ origin: 'https://127.0.0.1:' + config.port,
      audience: f.policy.audience, keyId: 'qa-capi-sender', privateKey: r.sender.export({ type: 'pkcs8', format: 'pem' }),
      ca: fs.readFileSync(config.tlsCertFile) });
    const run = () => client.execute(f.command(Cap.OPERATION, payload, { assetRef }));
    const checked = (await run()).data;
    assert.equal(checked.deliveryVerified, false);
    const delivery = { ...payload, destinationRevision: checked.destinationRevision, event: webEvent(f) };
    delivery.event.event_time = Math.floor(Date.now() / 1000);
    const send = () => f.command(CapiEvent.SEND, delivery, { assetRef, requestId: CapiEvent.requestId(delivery) });
    await assert.rejects(client.execute(send()), { code: 'scope_denied' });
    assert.equal((await sender.execute(send())).data.eventsReceived, 1);
    await app.close();
    delete config.capiActivateSecretArns;
    write();
    app = await main(file, options);
    assert.equal((await run()).data.destinationRevision, checked.destinationRevision);
    assert.equal((await sender.execute(send())).replayed, true);
    await app.close();
    delete config.capiDestinations;
    delete config.capiRenewalSecretArns;
    config.policy.principals = config.policy.principals.filter(p => p.id !== CapiEvent.principal('staging'));
    write();
    app = await main(file, options);
    await assert.rejects(run(), { code: 'scope_denied' });
    assert.equal(calls.length, 16);
    assert.equal(renewal.count(), 1);
    assert.equal(r.posted.length, 1);
  } finally {
    await app?.close();
    removePort(config.port);
  }
});

async function sample(r) {
  const { destinationRevision, deliveryVerified, eligibleEvents, eligibleWebOrigins } = (await r.check()).data;
  assert.equal(deliveryVerified, false);
  assert.deepEqual(eligibleEvents, [...(r.entry.delivery?.events || [])].sort());
  assert.deepEqual(eligibleWebOrigins, [...(r.entry.delivery?.webOrigins || [])].sort());
  return { ...payload, destinationRevision, event: webEvent(r.f) };
}
function webEvent(f) {
  return { event_name: 'Lead', event_time: Math.floor(f.now() / 1000),
    event_id: randomUUID(), action_source: 'website', event_source_url: 'https://clinic.example/',
    user_data: { ph: ['a'.repeat(64)], client_user_agent: 'Fictitious browser' } };
}

test('approved sender uses an exact current destination and one durable POST per event', async t => {
  const r = await ready(t, { delivery: true });
  assert.doesNotThrow(() => validateConfig({ ...r.f.config, capiDestinations: r.capiDestinations }));
  const input = await sample(r);
  const before = r.f.state.awsCalls.length;
  await assert.rejects(r.send(input, {}, 'reader'), { code: 'scope_denied' });
  assert.equal(r.f.state.awsCalls.length, before);
  const result = await r.send(input);
  assert.deepEqual(result.data, { status: 'warning', warningCount: 1, eventsReceived: 1 });
  assert.deepEqual(r.posted, [{ data: [input.event] }]);
  assert.equal((await r.send(input)).replayed, true);
  assert.equal(r.posted.length, 1);
  await assert.rejects(r.send({ ...input, event: { ...input.event, user_data: { ...input.event.user_data, ph: ['b'.repeat(64)] } } }),
    { code: 'idempotency_conflict' });
  const stored = r.f.snapshot();
  for (const sensitive of [capiToken, input.event.user_data.ph[0], input.event.event_id, r.provider.receipt.messages[0]]) {
    assert(!stored.includes(sensitive));
    assert(!JSON.stringify(result).includes(sensitive));
  }
});

test('signed WordPress web submissions keep their original identifiers and replay their existing receipt', async t => {
  const r = await ready(t, { delivery: true });
  const input = await sample(r);
  const identifiers = ['ccw_' + '1'.repeat(64), 'ccw_evt_' + '2'.repeat(64), 'ccweb_' + '3'.repeat(32)];
  for (const event_id of identifiers) {
    const submission = { ...input, event: { ...input.event, event_id } };
    assert.equal((await r.send(submission)).data.eventsReceived, 1);
    assert.equal((await r.send(submission)).replayed, true);
  }
  assert.deepEqual(r.posted.map(payload => payload.data[0].event_id), identifiers);
  await assert.rejects(r.send({ ...input, event: { ...input.event, event_id: 'ccw_' + '1'.repeat(63) } }),
    { code: 'invalid_request' });
  assert.equal(r.posted.length, identifiers.length);
});

test('sender rejects other clinics, stale approvals, tracking paths, unapproved web origins and unsafe event data before AWS', async t => {
  const r = await ready(t, { delivery: true });
  const input = await sample(r);
  const before = r.f.state.awsCalls.length;
  const variants = [
    [{ ...input, clinicId: 71 }, 'scope_denied'],
    [{ ...input, destinationRevision: '0'.repeat(64) }, 'scope_denied'],
    [{ ...input, event: { ...input.event, event_source_url: 'https://wrong.example/' } }, 'scope_denied'],
    [{ ...input, event: { ...input.event, event_source_url: 'https://clinic.example/private' } }, 'invalid_request'],
    [{ ...input, event: { ...input.event, user_data: { ...input.event.user_data, email: 'someone@example.invalid' } } }, 'invalid_request'],
    [{ ...input, event: { ...input.event, custom_data: { treatment: 'fictitious' } } }, 'invalid_request'],
    [{ ...input, test_event_code: 'TEST' }, 'invalid_request'],
  ];
  for (const [command, code] of variants) await assert.rejects(r.send(command), { code });
  await assert.rejects(r.send(input, { requestId: randomUUID() }), { code: 'invalid_request' });
  assert.equal(r.f.state.awsCalls.length, before);
  assert.equal(r.posted.length, 0);
});

test('native CRM events accept verified Meta lead identifiers only, without clinical or matching details', async t => {
  const r = await ready(t, { delivery: true });
  const web = await sample(r);
  const input = { ...web, event: { event_name: 'QualifiedLead', event_id: 'b'.repeat(64), event_time: web.event.event_time,
    action_source: 'system_generated', user_data: { lead_id: '5000003' },
    custom_data: { event_source: 'crm', lead_event_source: 'ClinicaClick' } } };
  await assert.rejects(r.send({ ...input, event: { ...input.event, event_name: 'Schedule' } }), { code: 'scope_denied' });
  await assert.rejects(r.send({ ...input, event: { ...input.event, user_data: { lead_id: '5000003', em: ['c'.repeat(64)] } } }),
    { code: 'invalid_request' });
  await assert.rejects(r.send({ ...input, event: { ...input.event, event_id: 'ccw_' + '1'.repeat(64) } }),
    { code: 'invalid_request' });
  const result = await r.send(input);
  assert.equal(result.data.eventsReceived, 1);
  assert.deepEqual(r.posted, [{ data: [input.event] }]);
});

test('version movement blocks dispatch and an ambiguous Graph acknowledgement cannot trigger an automatic replay', async t => {
  const r = await ready(t, { delivery: true });
  const input = await sample(r);
  r.provider.before = inspect => { if (inspect) r.secretValue.stages = ['AWSPREVIOUS']; };
  await assert.rejects(r.send(input), { code: 'secret_version_changed' });
  assert.equal(r.posted.length, 0);
  r.secretValue.stages = ['AWSCURRENT'];
  r.provider.before = undefined;
  assert.equal((await r.send(input)).data.eventsReceived,1);
  const other = await sample(r);
  r.provider.receipt = { message: 'Ambiguous provider response' };
  await assert.rejects(r.send(other), { code: 'provider_failed' });
  assert.equal(r.posted.length, 2);
  await assert.rejects(r.send(other), { code: 'outcome_unknown' });
  assert.equal(r.posted.length, 2);
});

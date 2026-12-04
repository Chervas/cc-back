'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHmac } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { Broker } = require('../src/broker');
const { validateConfig } = require('../src/meta-marketing-oauth-main');
const { createMetaMarketingEnrollment } = require('../src/meta-marketing-enrollment');
const E = require('../src/meta-marketing-enrollment-contract');
const M = require('../src/meta-marketing-contract');
const Cap = require('../src/meta-marketing-capi-destination');
const { fixture, TOKEN, APP } = require('./meta-marketing-oauth-fixture.cjs');

const payload = { clinicId: 72, datasetId: '611' };
const assetRef = 'meta-ad_account:301';
const capiToken = 'EAA_FICTITIOUS_CAPI_TOKEN_012345678901234567890';

function settings(f) {
  const secretArn = f.binding.secretArn.slice(0, f.binding.secretArn.lastIndexOf('/') + 1) + 'capi/qa-dataset-123456';
  return { cohort: Cap.COHORT, destinations: [{ ...payload, assetRef, scopeKey: 'group:9',
    appId: '101', subjectId: '722', secretArn, versionId: 'c'.repeat(32) }] };
}

async function ready(t, { enabled = true } = {}) {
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
  const secret = { version: 1, kind: 'meta-marketing-capi', appId: entry.appId, subjectId: entry.subjectId,
    datasetId: entry.datasetId, token: capiToken };
  const secretValue = { stages: ['AWSCURRENT'], body: JSON.stringify(secret) };
  f.records.set(entry.secretArn, new Map([[entry.versionId, secretValue]]));

  const calls = [];
  const debug = { app_id: entry.appId, user_id: entry.subjectId, type: 'SYSTEM_USER', is_valid: true,
    scopes: ['ads_management'], expires_at: 0, data_access_expires_at: 0 };
  const provider = { debug, dataset: { id: entry.datasetId, ignored: capiToken } };
  const request = (options, respond) => {
    const url = new URL('https://graph.facebook.com' + options.path);
    calls.push(url.pathname);
    const inspect = url.pathname.endsWith('/debug_token');
    assert.equal(options.hostname, 'graph.facebook.com');
    assert.equal(options.method, 'GET');
    assert.equal(options.rejectUnauthorized, true);
    if (inspect) {
      assert.equal(url.searchParams.get('input_token'), capiToken);
      assert.equal(options.headers.authorization, 'Bearer ' + entry.appId + '|' + APP);
    } else {
      assert.equal(url.pathname, '/v24.0/' + entry.datasetId);
      assert.equal(url.searchParams.get('fields'), 'id');
      assert.equal(url.searchParams.get('appsecret_proof'), createHmac('sha256', APP).update(capiToken).digest('hex'));
      assert.equal(options.headers.authorization, 'Bearer ' + capiToken);
    }
    const req = new EventEmitter();
    let destroyed = false;
    req.destroy = () => { destroyed = true; };
    req.end = () => queueMicrotask(async () => {
      try {
        await provider.before?.(inspect);
        if (destroyed) return;
        const res = new PassThrough();
        res.statusCode = 200;
        res.headers = { 'content-type': 'application/json' };
        respond(res);
        res.end(JSON.stringify(inspect ? { data: provider.debug } : provider.dataset));
      } catch (error) { req.emit('error', error); }
    });
    return req;
  };
  const store = f.current.store;
  const enrollment = createMetaMarketingEnrollment({ store, secrets: f.secrets, http: f.http, environment: 'staging', now: f.now,
    ...(enabled && { capiDestinations, capiCheck: Cap.createCheck({ request, now: f.now }) }) });
  t.after(() => enrollment.close());
  const broker = new Broker({ store, secrets: f.secrets, policy: f.policy, policyResolver: enrollment,
    operations: enrollment.operations, now: f.now });
  const check = (input = payload, overrides = {}, role = 'reader') =>
    f.execute(Cap.OPERATION, input, { assetRef, ...overrides }, role, { broker });
  return { f, store, check, calls, provider, request, entry, secret, secretValue, capiDestinations };
}

test('Owner only accepts explicit exact destinations and a separate environment-specific secret', t => {
  const f = fixture(t, { enrollment: true });
  const base = settings(f);
  assert.doesNotThrow(() => validateConfig({ ...f.config, capiDestinations: base }));
  for (const fields of [{ appId: '999' }, { clinicId: 999 }, { secretArn: f.binding.clientSecretArn },
    { secretArn: base.destinations[0].secretArn.replace('staging/', 'dev/') }, { versionId: 'current' }]) {
    assert.throws(() => validateConfig({ ...f.config, capiDestinations: { ...base, destinations: [{ ...base.destinations[0], ...fields }] } }),
      { code: 'invalid_request' });
  }
});

test('signed read checks the dedicated system credential and exact dataset, persists only safe command and audit', async t => {
  const r = await ready(t);
  const result = await r.check();
  assert.deepEqual(result.data, { ...payload, credentialVerified: true, datasetReadVerified: true,
    deliveryVerified: false, verifiedAt: r.f.now(), destinationRevision: result.data.destinationRevision });
  assert.match(result.data.destinationRevision, /^[a-f0-9]{64}$/);
  assert.deepEqual(r.calls, ['/v24.0/debug_token', '/v24.0/611']);
  const state = r.f.snapshot();
  assert.match(state, /meta_enrollment_capi_destination_check_completed/);
  for (const sensitive of [TOKEN, APP, capiToken, r.entry.secretArn]) {
    assert(!state.includes(sensitive));
    assert(!JSON.stringify(result).includes(sensitive));
  }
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

test('Owner serves the operation over signed TLS only while the exact CAPI opt-in exists', async t => {
  const { f, request, calls, capiDestinations } = await ready(t);
  const fs = require('node:fs');
  const path = require('node:path');
  const net = require('node:net');
  const { execFileSync } = require('node:child_process');
  const { allowPort, removePort } = require('./offline-guard.cjs');
  const { main } = require('../src/meta-marketing-oauth-main');
  const { createIntegrationsBrokerClient } = require('../../../src/lib/integrationsBrokerClient');
  const config = { ...f.config, stateFile: f.filename, capiDestinations };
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
  const options = { http: f.http, capiRequest: request, adsNow: f.now, adsWait: async ms => { f.state.clock += ms; },
    awsFactory: async () => ({ secrets: f.aws, sink: { async write() { return { versionId: 'FICTITIOUS_AUDIT', digest: 'fictitious' }; } }, close() {} }) };
  let app;
  try {
    write();
    app = await main(file, options);
    const client = createIntegrationsBrokerClient({ origin: 'https://127.0.0.1:' + config.port,
      audience: f.policy.audience, keyId: 'qa-reader', privateKey: f.reader.privateKey.export({ type: 'pkcs8', format: 'pem' }),
      ca: fs.readFileSync(config.tlsCertFile) });
    const run = () => client.execute(f.command(Cap.OPERATION, payload, { assetRef }));
    assert.equal((await run()).data.deliveryVerified, false);
    await app.close();
    delete config.capiDestinations;
    write();
    app = await main(file, options);
    await assert.rejects(run(), { code: 'scope_denied' });
    assert.equal(calls.length, 2);
  } finally {
    await app?.close();
    removePort(config.port);
  }
});

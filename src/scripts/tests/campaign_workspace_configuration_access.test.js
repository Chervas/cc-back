'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createWorkspaceConfigurationHandlers } = require('../../controllers/campaignWorkspace.controller');

function harness(options = {}) {
  const calls = [];
  const models = { CampaignWorkspaceSetting: { findOne: async input => { calls.push(['settings', input]); return null; } } };
  const handlers = createWorkspaceConfigurationHandlers({ models,
    resolveScope: async () => ({ isValid: true, clinicIds: [1, 2], groupId: 5 }),
    hasAccess: async value => { calls.push(['access', value]); return true; },
    loadInventory: async () => { calls.push(['inventory']); return { campaigns: [], accounts: [] }; },
    save: async value => { calls.push(['save', value]); return { success: true }; }, ...options });
  const res = { statusCode: 200, headers: {}, status(value) { this.statusCode = value; return this; },
    set(key, value) { this.headers[key] = value; return this; }, json(value) { this.body = value; return this; } };
  return { calls, res, run: (method, input = {}) => handlers[method]({ userData: { userId: 7 }, query: { scope: 'group:5' }, body: { expected_version: 0, accounts: [] }, ...input }, res) };
}

test('configuration queries and commands require an authenticated session', async () => {
  for (const method of ['get', 'put', 'preparation', 'activate', 'assign', 'metaPreparation', 'refreshMeta', 'requestMetaPage', 'metaPageJob', 'preferences', 'googlePreparation', 'checkGoogle', 'googleDestinations', 'refreshGoogle', 'sharedAccount', 'assignSharedAccount', 'optimization', 'checkOptimization']) {
    const h = harness(); await h.run(method, { userData: null });
    assert.equal(h.res.statusCode, 401); assert.equal(h.calls.length, 0);
  }
});
test('optimization metadata checks keep read/write and single-scope guards without enabling activation', async () => {
  const forbidden = harness({ hasAccess: async input => input.access === 'read', checkOptimization: () => assert.fail('no write') });
  await forbidden.run('checkOptimization'); assert.equal(forbidden.res.statusCode, 403);
  const allowed = harness({ optimization: async input => {
    assert.equal(input.actorId, 7); assert.deepEqual(input.scope.clinicIds, [1, 2]);
    assert.equal(typeof input.hasAccess, 'function'); return { success: true, preparation: { authorized: false } };
  } });
  await allowed.run('optimization', { query: { scope: 'group:5', provider: 'google_ads', account_id: '20', campaign_id: '30' } });
  assert.equal(allowed.res.statusCode, 200); assert.equal(allowed.res.headers['Cache-Control'], 'private, no-store');
  for (const method of ['optimization', 'checkOptimization', 'pauseOptimization']) {
    const h = harness(); await h.run(method, { query: { scope: 'all' } }); assert.equal(h.res.statusCode, 400);
  }
});
test('pausing optimization requires write permission before loading a mandate', async () => {
  const h = harness({ hasAccess: async input => input.access === 'read', pauseOptimization: () => assert.fail('no pause') });
  await h.run('pauseOptimization'); assert.equal(h.res.statusCode, 403);
  const unauthenticated = harness(); await unauthenticated.run('pauseOptimization', { userData: null });
  assert.equal(unauthenticated.res.statusCode, 401);
});
test('closing optimization reviews requires single-scope write access and uses the authenticated actor', async () => {
  const denied = harness({ hasAccess: async input => input.access === 'read', resolveOptimization: () => assert.fail('no write') });
  await denied.run('resolveOptimization'); assert.equal(denied.res.statusCode, 403);
  const aggregate = harness(); await aggregate.run('resolveOptimization', { query: { scope: 'all' } }); assert.equal(aggregate.res.statusCode, 400);
  const anonymous = harness(); await anonymous.run('resolveOptimization', { userData: null }); assert.equal(anonymous.res.statusCode, 401);
  const allowed = harness({ resolveOptimization: async input => {
    assert.equal(input.actorId, 7); assert.equal(input.runId, 'run-1'); assert.deepEqual(input.scope.clinicIds, [1, 2]); return { success: true };
  } });
  await allowed.run('resolveOptimization', { params: { runId: 'run-1' }, body: { actorId: 99 } });
  assert.equal(allowed.res.statusCode, 200); assert.equal(allowed.res.headers['Cache-Control'], 'private, no-store');
});
test('shared-account routes retain scope guards and pass the session actor to the wider account check', async () => {
  const forbidden = harness({ hasAccess: async input => input.access === 'read', assignSharedAccount: () => assert.fail('no write') });
  await forbidden.run('assignSharedAccount'); assert.equal(forbidden.res.statusCode, 403);
  const allowed = harness({ sharedAccount: async input => {
    assert.equal(input.actorId, 7); assert.deepEqual(input.scope.clinicIds, [1, 2]); assert.equal(typeof input.hasAccess, 'function');
    return { success: true, campaigns: [] };
  } });
  await allowed.run('sharedAccount', { query: { scope: 'group:5', provider: 'google_ads', account_id: '20', actorId: 999 } });
  assert.equal(allowed.res.statusCode, 200); assert.equal(allowed.res.headers['Cache-Control'], 'private, no-store');
  for (const method of ['sharedAccount', 'assignSharedAccount']) {
    const h = harness(); await h.run(method, { query: { scope: 'all' } }); assert.equal(h.res.statusCode, 400);
  }
});
test('configuration returns the two assignment counts without changing the saved selection', async () => {
  const account = { provider: 'google_ads', id: '20' };
  const setting = { version: 3, accounts: [{ provider: 'google_ads', account_id: '20', campaign_ids: ['91'], include_future: false }] };
  const observation = new Date(Date.now() - 60000).toISOString();
  const campaigns = ['91', '92'].map(campaign_id => ({ provider: 'google_ads', account_id: '20', campaign_id,
    status: 'ENABLED', lastSeenAt: observation, assigned: false }));
  const h = harness({ models: { CampaignWorkspaceSetting: { findOne: async () => setting } },
    loadInventory: async () => ({ accounts: [account], campaigns }) });
  await h.run('get');
  assert.deepEqual(h.res.body.accounts, [{ ...account, pendingAssignmentCount: 1, pendingAssignmentCountOutsideSelection: 1 }]);
  assert.deepEqual(h.res.body.configuration.accounts, setting.accounts);
});
test('preparation exposes the local assignment action even when no destination data has been checked', async () => {
  const campaign = { provider: 'meta_ads', account_id: '20', campaign_id: '91', assigned: false, status: 'ACTIVE' };
  const h = harness({ prepare: async () => ({ success: true, campaigns: [
    { campaign, automaticAssignment: true }, { campaign: { ...campaign, campaign_id: '92' } },
  ] }) });
  await h.run('preparation');
  assert.equal(h.res.body.automaticReceptionCheck, true);
  assert.deepEqual(h.res.body.campaigns.map(item => item.automaticReceptionCheck), [true, false]);
});
test('Google destination check enforces write scope and cached reads expose no private grant', async () => {
  const forbidden = harness({ hasAccess: async input => input.access === 'read', refreshGoogle: () => assert.fail('forbidden check') });
  await forbidden.run('refreshGoogle'); assert.equal(forbidden.res.statusCode, 403);
  const cached = harness({ googleDestinations: async () => ({ campaign: { id: 'google_ads:20:30' }, revision: 'cached',
    account: { accessToken: 'private' }, detection: { status: 'checked', access_fingerprint: 'private', complete: true } }),
    googleReception: async () => new Map(),
  });
  await cached.run('googleDestinations', { query: { scope: 'group:5', account_id: '20', campaign_id: '30' } });
  assert.equal(cached.res.statusCode, 200); assert.equal(cached.res.body.revision, 'cached');
  assert.ok(!JSON.stringify(cached.res.body).includes('private'));
  assert.equal(cached.res.headers['Cache-Control'], 'private, no-store');
});
test('Google proof writes require full-scope write access and do not accept aggregate owners', async () => {
  const forbidden = harness({ hasAccess: async input => input.access === 'read', checkGoogle: () => assert.fail('cannot check') });
  await forbidden.run('checkGoogle'); assert.equal(forbidden.res.statusCode, 403);
  for (const scope of ['all', '1,2', 'group:0']) {
    const h = harness({ checkGoogle: () => assert.fail('cannot check an aggregate') });
    await h.run('checkGoogle', { query: { scope } }); assert.equal(h.res.statusCode, 400); assert.equal(h.calls.length, 0);
  }
});
test('preferences require full-scope write access and use the authenticated actor', async () => {
  const forbidden = harness({ hasAccess: async input => input.access === 'read', savePreferences: () => assert.fail('cannot save') });
  await forbidden.run('preferences'); assert.equal(forbidden.res.statusCode, 403);
  const allowed = harness({ savePreferences: async input => {
    assert.equal(input.actorId, 7); assert.deepEqual(input.scope.clinicIds, [1, 2]); return { success: true };
  } });
  await allowed.run('preferences', { body: { actorId: 99 } }); assert.equal(allowed.res.statusCode, 200);
});
test('page reception commands require full write scope, status only needs read scope', async () => {
  const forbidden = harness({ hasAccess: async input => input.access === 'read', requestMetaPage: () => assert.fail('forbidden command') });
  await forbidden.run('requestMetaPage'); assert.equal(forbidden.res.statusCode, 403);
  const allowed = harness({ requestMetaPage: async input => {
    assert.equal(input.actorId, 7); assert.deepEqual(input.scope.clinicIds, [1, 2]); return { success: true, job: { id: 1 } };
  } });
  await allowed.run('requestMetaPage'); assert.equal(allowed.res.statusCode, 202);
  const status = harness({ hasAccess: async input => input.access === 'read', metaPageJob: async input => {
    assert.equal(input.jobId, 1); assert.deepEqual(input.scope.clinicIds, [1, 2]); return { success: true };
  } });
  await status.run('metaPageJob', { query: { scope: 'group:5', account_id: '20', campaign_id: '30' }, params: { jobId: '1' } });
  assert.equal(status.res.statusCode, 200);
});
test('Meta checks require full-scope write access; opening the dialog only reads cached proof', async () => {
  const forbidden = harness({ hasAccess: async input => input.access === 'read', refreshMeta: () => assert.fail('forbidden check') });
  await forbidden.run('refreshMeta'); assert.equal(forbidden.res.statusCode, 403);
  const cached = harness({
    metaContext: async ({ reference }) => { assert.equal(reference.campaign_id, '30'); return { campaign: { id: 'meta_ads:20:30' }, revision: 'cached', connection: { accessToken: 'private' } }; },
    nativeEvidence: async () => new Map(),
  });
  await cached.run('metaPreparation', { query: { scope: 'group:5', account_id: '20', campaign_id: '30' } });
  assert.equal(cached.res.statusCode, 200); assert.equal(cached.res.body.revision, 'cached');
  assert.equal(JSON.stringify(cached.res.body).includes('private'), false);
  assert.equal(cached.res.headers['Cache-Control'], 'private, no-store');
});
test('Meta web reception shows the same cached evidence as preparation and checks write scope again before saving', async () => {
  const campaign = { id: 'meta_ads:20:30', destination: 'mixed' };
  const reception = { checked: true, ready: false, configured: false, state: 'unverified' };
  const webReception = { checked: true, ready: true, configured: true };
  let allowed = true;
  const h = harness({
    metaContext: async () => ({ campaign, revision: 'cached' }),
    nativeEvidence: async () => assert.fail('mixed reception must use both channels'),
    webEvidence: async input => {
      assert.deepEqual(input.campaigns, [campaign]);
      assert.deepEqual(input.scope.clinicIds, [1, 2]);
      return new Map([[campaign.id, { forms: [{ id: '50' }], reception, webReception }]]);
    },
    hasAccess: async () => allowed,
    refreshMeta: async ({ authorize }) => {
      await authorize();
      allowed = false;
      await authorize();
    },
  });
  await h.run('metaPreparation', { query: { scope: 'group:5', account_id: '20', campaign_id: '30' } });
  assert.deepEqual(h.res.body.forms, [{ id: '50' }]);
  assert.deepEqual(h.res.body.reception, reception);
  assert.deepEqual(h.res.body.webReception, webReception);
  await h.run('refreshMeta', { query: { scope: 'group:5' } });
  assert.equal(h.res.statusCode, 403);
  assert.equal(h.res.body.error, 'marketing_scope_forbidden');
});
test('ambiguous aggregates cannot become writable workspaces', async () => {
  for (const scope of ['all', '1,2', 'group:0', '1x', '']) {
    const h = harness(); await h.run('put', { query: { scope } });
    assert.equal(h.res.statusCode, 400); assert.equal(h.calls.length, 0);
  }
});
test('every member of a group needs write access before any command', async () => {
  const seen = [];
  const h = harness({ hasAccess: async input => { seen.push(input); return input.access !== 'write'; } });
  await h.run('put');
  assert.equal(h.res.statusCode, 403); assert.equal(h.calls.length, 0);
  assert.deepEqual(seen[0], { userId: 7, clinicIds: [1, 2], access: 'write' });
});
test('a read-only user can inspect settings, but receives no write capability', async () => {
  const h = harness({ hasAccess: async input => input.access === 'read' });
  await h.run('get');
  assert.equal(h.res.statusCode, 200); assert.equal(h.res.body.canWrite, false);
  assert.equal(h.res.body.configuration.version, 0);
  assert.deepEqual(h.res.body.scope, { clinicIds: [1, 2], groupId: 5 });
  assert.equal(h.res.headers['Cache-Control'], 'private, no-store');
});
test('version conflicts are a client error and never return a successful configuration', async () => {
  const h = harness({ save: async () => { throw Object.assign(new Error('workspace_version_conflict'), { status: 409 }); } });
  await h.run('put');
  assert.equal(h.res.statusCode, 409); assert.equal(h.res.body.success, false);
  assert.equal(h.res.body.error, 'workspace_version_conflict');
});
test('save uses the authenticated actor and resolved scope, never body-supplied ownership', async () => {
  const h = harness(); await h.run('put', { body: { actorId: 999, scope: '9' } });
  const command = h.calls.find(([type]) => type === 'save')[1];
  assert.equal(command.actorId, 7); assert.deepEqual(command.scope.clinicIds, [1, 2]);
});
test('preparation is read-only and protected by the full resolved scope', async () => {
  const reads = [];
  const h = harness({ prepare: async input => { reads.push(input); return { success: true, receptionReady: false }; } });
  await h.run('preparation'); assert.equal(h.res.statusCode, 200);
  assert.deepEqual(reads[0].scope.clinicIds, [1, 2]); assert.equal(h.res.headers['Cache-Control'], 'private, no-store');
});
test('activation requires every group member to be writable before invoking the command', async () => {
  const h = harness({ hasAccess: async input => input.access === 'read', activate: () => assert.fail('forbidden command') });
  await h.run('activate'); assert.equal(h.res.statusCode, 403);
});
test('campaign assignment requires full-group write access and authenticated ownership', async () => {
  const forbidden = harness({ hasAccess: async () => false, assign: () => assert.fail('forbidden command') });
  await forbidden.run('assign'); assert.equal(forbidden.res.statusCode, 403);
  const allowed = harness({ assign: async input => {
    assert.equal(input.actorId, 7); assert.deepEqual(input.scope.clinicIds, [1, 2]);
    throw Object.assign(new Error('changed'), { httpStatus: 409, code: 'workspace_assignment_already_reviewed' });
  } });
  await allowed.run('assign', { body: { actorId: 999, scope: '9' } });
  assert.equal(allowed.res.statusCode, 409); assert.equal(allowed.res.body.error, 'workspace_assignment_already_reviewed');
});
test('activation uses authenticated ownership and returns deployment/readiness conflicts as conflicts', async () => {
  const h = harness({ activate: async input => {
    assert.equal(input.actorId, 7); assert.deepEqual(input.scope.clinicIds, [1, 2]);
    throw Object.assign(new Error('pending'), { status: 409, code: 'workspace_reception_pending' });
  } });
  await h.run('activate', { body: { actorId: 999, scope: '9' } });
  assert.equal(h.res.statusCode, 409); assert.equal(h.res.body.error, 'workspace_reception_pending');
});

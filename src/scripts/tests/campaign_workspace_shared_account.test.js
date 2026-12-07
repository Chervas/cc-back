'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Op, cast, where, literal } = require('sequelize');
const { loadSharedAccountReview, assignSharedAccountCampaigns, reconcileAutomaticSharedAssignments, requestSharedAccountRefresh, loadSharedAccountRefresh } = require('../../services/campaignWorkspaceSharedAccount.service');

function fixture() {
  const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  const scope = { groupId: 10, clinicIds: [1, 2] };
  const state = { permitted: true, authorized: true, access: [], broadReads: 0, assignments: [], audits: [], rollback: false,
    clinics: [{ id_clinica: 1, grupoClinicaId: 10, nombre_clinica: 'Centro', estado_clinica: true },
      { id_clinica: 2, grupoClinicaId: 10, nombre_clinica: 'Norte', estado_clinica: true },
      { id_clinica: 3, grupoClinicaId: 20, nombre_clinica: 'Private other clinic', estado_clinica: true }],
    owners: [{ id: 1, assignmentScope: 'group', grupoClinicaId: 10, googleConnectionId: 7 },
      { id: 2, assignmentScope: 'clinic', clinicaId: 3, googleConnectionId: 8 }],
    campaigns: Array.from({ length: 12 }, (_, i) => ({ provider: 'google_ads', account_id: '20', campaign_id: String(i + 100), name: `Campaign ${String(i + 1).padStart(2, '0')}`,
      assigned: false, paused: false, urls: ['https://private.example/'], privateField: 'must-not-leak' })),
    setting: { id: 'setting', version: 1, accounts: [{ provider: 'google_ads', account_id: '20', include_future: true, campaign_ids: [] }] },
  };
  const models = {
    sequelize: { cast, where, literal, transaction: async callback => {
      const before = structuredClone({ assignments: state.assignments, audits: state.audits });
      try { return await callback(transaction); }
      catch (error) { state.assignments = before.assignments; state.audits = before.audits; state.rollback = true; throw error; }
    } },
    GrupoClinica: { findByPk: async id => ({ id_grupo: id, ads_assignment_mode: state.mode }),
      update: async values => { state.mode = values.ads_assignment_mode; } },
    JobRequest: { findByPk: async id => state.job?.id === id ? state.job : null,
      findOne: async options => { state.refreshQuery = options; return state.reusableRefresh || null; } },
    Clinica: { findByPk: async id => state.clinics.find(row => row.id_clinica === id), findAll: async options => {
      if (options.where.grupoClinicaId) return state.clinics.filter(row => row.grupoClinicaId === options.where.grupoClinicaId);
      if (options.where.id_clinica) return state.clinics.filter(row => row.id_clinica === options.where.id_clinica);
      return state.clinics.filter(row => options.where[Op.or].some(clause => clause.id_clinica?.[Op.in]?.includes(row.id_clinica)
        || clause.grupoClinicaId?.[Op.in]?.includes(row.grupoClinicaId)));
    } },
    ClinicGoogleAdsAccount: { findAll: async input => {
      assert.ok(input.attributes.includes('googleConnectionId'));
      assert.deepEqual(input.where.customerId[Op.in], ['20', 'act_20']);
      return state.owners;
    } },
    ClinicMetaAsset: { findAll: async input => {
      assert.ok(input.attributes.includes('metaConnectionId'));
      assert.equal(input.where.assetType, 'ad_account');
      assert.deepEqual(input.where.metaAssetId[Op.in], ['20', 'act_20']);
      return state.owners;
    } },
    CampaignWorkspaceSetting: { findOne: async () => state.setting },
    ExternalCampaignAssignment: {
      findAll: async options => state.assignments.filter(row => row.campaign_id === options.where.campaign_id
        && options.where.customer_id[Op.in].includes(row.customer_id)),
      findOne: async options => state.assignments.find(row => row.campaign_id === options.where.campaign_id),
      create: async (values, options) => { assert.equal(options.transaction, transaction); const row = { id: state.assignments.length + 1, ...values }; state.assignments.push(row); return row; },
    },
    ExternalCampaignAssignmentAudit: { create: async (values, options) => {
      assert.equal(options.transaction, transaction); if (state.failAudit) throw new Error('audit_failed'); state.audits.push(values); return values;
    } },
  };
  const options = { models, scope, actorId: 9, hasAccess: async input => { state.access.push(input); return state.permitted && !(state.revokeAfterRead && state.broadReads); },
    loadInventory: async input => {
      assert.deepEqual(input.accountReference, { provider: state.provider || 'google_ads', account_id: '20' });
      const broad = input.scope.clinicIds.includes(3); if (broad) state.broadReads++;
      return { accounts: state.unmapped ? [] : [{ provider: state.provider || 'google_ads', id: '20', name: 'Shared account' }],
        campaigns: broad || state.owners.length === 1 ? state.campaigns : [] };
    },
    accountScope: async () => state.authorized ? { account: { selectable: true } } : null,
    now: () => new Date('2026-09-11T12:00:00Z'),
  };
  const reference = () => ({ provider: state.provider || 'google_ads', account_id: '20' });
  return { state, options, read: extra => loadSharedAccountReview({ ...options, input: reference(), ...extra }),
    write: (review, patch = {}) => assignSharedAccountCampaigns({ ...options, input: { ...reference(), revision: review.revision,
      clinic_id: 1, campaigns: review.campaigns.slice(0, 2).map(row => ({ campaign_id: row.campaign_id, revision: row.revision })), confirmed: true, ...patch } }) };
}

test('account review is paginated and exposes only unassigned campaign labels and clinics in the requested scope', async () => {
  const f = fixture(); const result = await f.read();
  assert.equal(result.total, 12); assert.equal(result.campaigns.length, 10); assert.equal((await f.read({ page: 2 })).campaigns.length, 2);
  assert.equal((await f.read({ search: 'campaign 12' })).campaigns[0].campaign_id, '111');
  assert.deepEqual(result.clinics.map(row => row.id), [1, 2]);
  assert.doesNotMatch(JSON.stringify(result), /Private other clinic|privateField|must-not-leak|private.example|googleConnectionId/);
  assert.deepEqual(f.state.access[0].clinicIds, [1, 2, 3]); assert.equal(f.state.access[0].access, 'write');
});
test('a user missing permission on any owner never receives the expanded account inventory', async () => {
  const f = fixture(); f.state.permitted = false;
  await assert.rejects(f.read(), { code: 'workspace_shared_account_access_required', status: 403 });
  assert.equal(f.state.broadReads, 0);
});
test('every group-owner member, including inactive clinics, is checked before widening the review', async () => {
  const f = fixture(); f.state.owners[1] = { id: 2, assignmentScope: 'group', grupoClinicaId: 20, googleConnectionId: 8 };
  f.state.clinics.push({ id_clinica: 4, grupoClinicaId: 20, estado_clinica: false });
  await f.read(); assert.deepEqual(f.state.access[0].clinicIds, [1, 2, 3, 4]);
});
test('permission revocation during a read fails closed, even after loading the account metadata', async () => {
  const f = fixture(); f.state.revokeAfterRead = true;
  await assert.rejects(f.read(), { code: 'workspace_shared_account_access_required' });
});
test('assignment reuses audited records atomically, without creating a campaign, changing selection or enabling delivery', async () => {
  const f = fixture(); const result = await f.read(); const before = structuredClone(f.state.setting);
  assert.deepEqual(await f.write(result), { success: true, assigned: 2, included: 2 });
  assert.equal(f.state.assignments.length, 2); assert.equal(f.state.audits.length, 2);
  assert.ok(f.state.assignments.every(row => row.clinica_id === 1 && row.grupo_clinica_id === 10 && row.approved_by_user_id === 9));
  assert.deepEqual(f.state.setting, before);
});
test('account selection stays separate: assigning an excluded campaign does not include or activate it', async () => {
  const f = fixture(); f.state.setting.accounts[0].include_future = false;
  const result = await f.read(); assert.equal(result.campaigns[0].included, false);
  assert.equal((await f.write(result)).included, 0); assert.deepEqual(f.state.setting.accounts[0].campaign_ids, []);
});
test('changed ownership, scope membership, setting or selected campaign invalidates the reviewed command', async () => {
  for (const mutate of [f => { f.state.owners[1].googleConnectionId = 99; }, f => { f.state.setting.version++; },
    f => { f.state.campaigns[0].name = 'Renamed'; }, f => { f.state.clinics[1].grupoClinicaId = 20; }]) {
    const f = fixture(); const result = await f.read(); mutate(f);
    await assert.rejects(f.write(result), /workspace_shared_account_changed|workspace_assignment_scope_changed/);
    assert.equal(f.state.assignments.length, 0);
  }
});
test('new unrelated campaigns do not invalidate the campaign identities explicitly reviewed', async () => {
  const f = fixture(); const result = await f.read(); f.state.campaigns.push({ ...f.state.campaigns[0], campaign_id: '999', name: 'New campaign' });
  assert.equal((await f.write(result)).assigned, 2);
});
test('previous assignments and failures in the audit roll back the whole batch', async () => {
  for (const fail of ['prior', 'audit']) {
    const f = fixture(); const result = await f.read();
    if (fail === 'prior') f.state.assignments.push({ id: 99, campaign_id: result.campaigns[1].campaign_id, customer_id: 'act_20', clinica_id: 3 });
    else f.state.failAudit = true;
    const before = structuredClone(f.state.assignments); await assert.rejects(f.write(result));
    assert.deepEqual(f.state.assignments, before); assert.equal(f.state.audits.length, 0); assert.equal(f.state.rollback, true);
  }
});
test('single-clinic scopes use their own eligible target, and Meta uses the same workflow', async () => {
  const f = fixture(); f.options.scope = { clinicIds: [1] }; f.state.provider = 'meta_ads';
  f.state.owners.forEach(row => { row.metaConnectionId = row.googleConnectionId; delete row.googleConnectionId; });
  f.state.campaigns.forEach(row => { row.provider = 'meta_ads'; });
  const result = await f.read(); assert.deepEqual(result.clinics.map(row => row.id), [1]);
  f.state.owners[1].metaConnectionId = 99;
  await assert.rejects(f.write(result), { code: 'workspace_shared_account_changed' });
  assert.equal(f.state.assignments.length, 0);
  await f.write(await f.read()); assert.ok(f.state.assignments.every(row => row.provider === 'meta_ads' && row.clinica_id === 1));
});
test('unknown owners, missing account grants and unmapped account IDs cannot be reviewed', async () => {
  for (const mutate of [f => { f.state.owners[1].clinicaId = null; }, f => { f.state.owners[1].clinicaId = 999; },
    f => { f.state.authorized = false; }, f => { f.state.unmapped = true; }]) {
    const f = fixture(); mutate(f); await assert.rejects(f.read()); assert.equal(f.state.broadReads, 0);
  }
});
test('commands reject extra fields, foreign clinics, duplicate identities, and altered revisions', async () => {
  const f = fixture(); const result = await f.read();
  for (const patch of [{ token: 'forged' }, { confirmed: false }, { clinic_id: 3 }, { revision: 'a'.repeat(64) },
    { campaigns: [] }, { campaigns: [result.campaigns[0], result.campaigns[0]] }]) await assert.rejects(f.write(result, patch));
  for (const options of [{ input: { provider: 'other', account_id: '20' } }, { page: -1 }, { search: 'x'.repeat(101) }]) await assert.rejects(f.read(options));
  assert.equal(f.state.assignments.length, 0);
});

test('the editable list exposes only its clinics and treats stale active statuses as unconfirmed', async () => {
  const f = fixture();
  f.state.owners = f.state.owners.slice(0, 1);
  f.state.campaigns[0] = { ...f.state.campaigns[0], assigned: true, clinicId: 2, status: 'ENABLED', lastSeenAt: '2026-09-11T10:00:00Z' };
  f.state.campaigns[1] = { ...f.state.campaigns[1], name: '**Norte** | Campaign', status: 'ENABLED', lastSeenAt: '2026-09-11T10:00:00Z' };
  f.state.campaigns[2] = { ...f.state.campaigns[2], status: 'ENABLED', lastSeenAt: '2026-09-01T10:00:00Z' };
  const reviewed = await f.read({ view: 'assignments' });
  assert.equal(reviewed.pending, 1);
  assert.equal(reviewed.campaigns[0].automaticClinicId, 2);
  assert.equal(reviewed.campaigns.find(row => row.campaign_id === '100').clinicId, 2);
  assert.equal(reviewed.campaigns.find(row => row.campaign_id === '102').active, false);
  assert.deepEqual(reviewed.automatic, { enabled: false, delimiter: '**' });
});

test('active campaigns outside the objective are counted separately from included campaigns', async () => {
  const f = fixture();
  f.state.owners = f.state.owners.slice(0, 1);
  f.state.setting.accounts[0].include_future = false;
  f.state.setting.accounts[0].campaign_ids = ['100'];
  for (const row of f.state.campaigns.slice(0, 5)) {
    Object.assign(row, { status: 'ENABLED', lastSeenAt: '2026-09-11T10:00:00Z' });
  }
  f.state.campaigns[2].status = 'PAUSED';
  f.state.campaigns[3].lastSeenAt = '2026-09-01T10:00:00Z';
  Object.assign(f.state.campaigns[4], { assigned: true, clinicId: 2 });
  const state = await f.read({ view: 'assignments', search: 'campaign 01' });
  assert.equal(state.pending, 1);
  assert.equal(state.pendingOutsideSelection, 1);
  assert.equal(state.campaigns.length, 1);
  assert.equal(f.state.assignments.length, 0);
});

test('the editable Meta list shows a verified form clinic without assigning the campaign', async () => {
  const f = fixture();
  f.state.provider = 'meta_ads';
  f.state.owners = [{ id: 1, assignmentScope: 'group', grupoClinicaId: 10, metaConnectionId: 7 }];
  f.state.setting.accounts[0].provider = 'meta_ads';
  for (const row of f.state.campaigns) {
    Object.assign(row, { provider: 'meta_ads', status: 'ACTIVE', lastSeenAt: '2026-09-11T10:00:00Z' });
  }
  const models = f.options.models;
  models.LeadIntake = { findAll: async ({ where }) => {
    assert.deepEqual(where.clinica_id[Op.in], [1, 2]);
    return [{ id: 8, clinica_id: 2, source: 'meta_ads', channel: 'paid',
      external_source: 'meta_leadgen', external_id: '601', source_detail: 'leadgen_form:603' }];
  } };
  models.LeadAttributionAudit = { findAll: async () => [{
    lead_intake_id: 8, native_provider: 'meta_leadgen', native_lead_id: '601', native_page_id: '602', native_form_id: '603',
    identity: { version: 1, verified_by: 'meta_graph', provider: 'meta_ads', clinic_id: 2, account_id: '20',
      campaign_id: '100', adset_id: '120', ad_id: '130', page_id: '602', form_id: '603' },
  }] };
  const reviewed = await f.read({ view: 'assignments' });
  const campaign = reviewed.campaigns.find(row => row.campaign_id === '100');
  assert.equal(campaign.formClinicId, 2);
  assert.equal(campaign.clinicId, null);
  assert.equal(campaign.automaticClinicId, null);
  assert.equal(f.state.assignments.length, 0);
  assert.equal(f.state.audits.length, 0);
  assert.ok(!(await f.read()).campaigns.some(row => 'formClinicId' in row));
});

test('one reviewed save can enable the name rule and assign different clinics atomically', async () => {
  const f = fixture();
  f.state.owners = f.state.owners.slice(0, 1);
  f.state.campaigns[0].name = '**Norte** | Campaign';
  const review = await f.read({ view: 'assignments' });
  await f.write(review, { automatic_enabled: true, campaigns: [
    { campaign_id: review.campaigns[0].campaign_id, revision: review.campaigns[0].revision, use_automatic: true },
    { campaign_id: review.campaigns[1].campaign_id, revision: review.campaigns[1].revision, clinic_id: 1 },
  ] });
  assert.equal(f.state.mode, 'automatic');
  assert.deepEqual(f.state.assignments.map(row => [row.match_kind, row.clinica_id]), [['exact', 2], ['manual', 1]]);
  assert.equal(f.state.audits.length, 2);
});

test('automatic continuation covers fresh, unambiguous included campaigns and preserves reviewed ones', async () => {
  const f = fixture();
  f.state.mode = 'automatic';
  f.state.owners = f.state.owners.slice(0, 1);
  for (const [index, name] of [[0, '**Norte** | Campaign'], [1, '**Centro** | **Norte** | Ambiguous'], [2, '**Centro** | Campaign']]) {
    Object.assign(f.state.campaigns[index], { name, status: 'ENABLED', lastSeenAt: '2026-09-11T10:00:00Z' });
  }
  Object.assign(f.state.campaigns[2], { assigned: true, clinicId: 1 });
  const result = await reconcileAutomaticSharedAssignments({ ...f.options, reference: { provider: 'google_ads', account_id: '20' } });
  assert.equal(result, 1);
  assert.equal(f.state.assignments[0].campaign_id, '100');
  assert.equal(f.state.assignments[0].clinica_id, 2);
});

test('an automatic setup job rechecks the selection while holding the assignment locks', async () => {
  const f = fixture();
  f.state.mode = 'automatic';
  f.state.owners = f.state.owners.slice(0, 1);
  Object.assign(f.state.campaigns[0], { name: '**Norte** | Campaign', status: 'ENABLED', lastSeenAt: '2026-09-11T10:00:00Z' });
  const options = { ...f.options, reference: { provider: 'google_ads', account_id: '20' } };
  await assert.rejects(reconcileAutomaticSharedAssignments({ ...options, matchesSelection: setting => setting.version === 2 }),
    { code: 'workspace_destination_scope_changed' });
  assert.equal(f.state.assignments.length, 0);
  assert.equal(await reconcileAutomaticSharedAssignments({ ...options, matchesSelection: setting => setting.version === 1 }), 1);
  assert.equal(f.state.audits.length, 1);
});

test('a refresh queues a read for one account and status is tied to both account and scope', async () => {
  const f = fixture();
  let queued = 0;
  let triggered = 0;
  const input = { provider: 'google_ads', account_id: '20' };
  const namespace = 'campaign-test';
  const state = await requestSharedAccountRefresh({ ...f.options, input, namespace, enqueue: async (job, options) => {
    assert.ok(options.transaction);
    assert.deepEqual(job.payload, { customerIds: ['20'], groupIds: [10], windowDays: 1 });
    f.state.job = { id: 8, type: job.type, origin: job.origin, payload: { ...job.payload, __runtime_namespace: namespace }, status: 'pending' };
    queued++;
    return { job: f.state.job, created: true };
  }, schedule: () => { triggered++; } });
  assert.deepEqual(state, { success: true, jobId: 8, state: 'pending' });
  assert.equal(queued, 1);
  assert.equal(triggered, 1);
  f.state.job.status = 'completed';
  assert.equal((await loadSharedAccountRefresh({ ...f.options, input, namespace, jobId: 8 })).state, 'unavailable');
  f.state.job.result_summary = { processed: 1 };
  assert.equal((await loadSharedAccountRefresh({ ...f.options, input, namespace, jobId: 8 })).state, 'updated');
  await assert.rejects(loadSharedAccountRefresh({ ...f.options, input, namespace: 'another-runtime', jobId: 8 }),
    { code: 'workspace_account_refresh_not_found' });
  f.state.job.payload.groupIds = [20];
  await assert.rejects(loadSharedAccountRefresh({ ...f.options, input, namespace, jobId: 8 }), { code: 'workspace_account_refresh_not_found' });
});

test('a pending refresh is reused across cooldown boundaries, with a cooldown only for terminal jobs', async () => {
  const f = fixture();
  f.state.reusableRefresh = { id: 8, status: 'running' };
  const input = { provider: 'google_ads', account_id: '20' };
  const namespace = 'campaign-test';
  const skip = () => assert.fail('an existing refresh must be reused');
  const response = await requestSharedAccountRefresh({ ...f.options, input, namespace, enqueue: skip, schedule: skip });
  assert.deepEqual(response, { success: true, jobId: 8, state: 'pending' });
  const options = f.state.refreshQuery;
  assert.equal(options.lock, 'UPDATE');
  assert.deepEqual(options.where[Op.or][0], { status: { [Op.in]: ['pending', 'queued', 'running', 'waiting'] } });
  assert.equal(+options.where[Op.or][1].updated_at[Op.gt], +f.options.now() - 300000);
  assert.deepEqual(options.where[Op.and].map(filter => [filter.attribute.val.match(/'([^']+)'/)[1], JSON.parse(filter.logic.val)]),
    [['$.customerIds', ['20']], ['$.groupIds', [10]], ['$.windowDays', 1], ['$.__runtime_namespace', namespace]]);
});

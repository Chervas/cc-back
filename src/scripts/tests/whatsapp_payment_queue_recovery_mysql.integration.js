'use strict';

const assert = require('node:assert/strict');
const Sequelize = require('sequelize');
const { withIsolatedCampaignMysql } = require('./fixtures/isolated_campaign_mysql.fixture');
const { reason, reconcile } = require('../../services/whatsappPaymentQueueRecovery.service');

withIsolatedCampaignMysql(async ({ sql, report }) => {
  const { INTEGER, JSON, STRING } = Sequelize;
  const lists = sql.define('Queue', { id: { type: INTEGER, primaryKey: true }, status: STRING,
    objective_id: STRING, criteria: JSON }, { tableName: 'MarketingPatientLists', timestamps: false });
  const jobs = sql.define('Job', { id: { type: INTEGER, primaryKey: true }, type: STRING,
    status: STRING, payload: JSON, result_summary: JSON }, { tableName: 'JobRequests', timestamps: false });
  await sql.sync();

  const scope = { clinicIds: [9] };
  const assets = new Map([[14, { id: 14, phoneNumberId: '44', isActive: true, additionalData: {
    whatsappHealth: { can_send: true }, payment: { status: 'active', previous_missing_error_code: 131042,
      last_success_message_id: 8, last_success_wamid: 'fixture', last_success_status: 'delivered',
      last_success_at: '2026-03-03T11:00:00Z' } } }]]);
  const reasons = ['valid', 'manual', 'other namespace', 'stale receipt', 'other sender', 'mismatched job', 'unfinished job'];
  for (const [index, scenario] of reasons.entries()) {
    const id = 1 + index;
    const dispatch = { status: 'paused_config', paused_reason: reason, job_id: id + 10, sender_origin_id: 14,
      account_quality: { phone_number_id: '44' }, paused_at: '2026-03-02T11:00:00Z' };
    if (scenario === 'manual') dispatch.stop_action = 'pause';
    if (scenario === 'stale receipt') dispatch.paused_at = '2026-03-04T11:00:00Z';
    if (scenario === 'other sender') dispatch.payment_pause_phone_id = '999';
    await lists.create({ id, status: 'paused', objective_id: 'mass_sends', criteria: { dispatch } });
    await jobs.create({ id: id + 10, type: 'marketing_bulk_send_dispatch',
      status: scenario === 'unfinished job' ? 'waiting' : 'completed',
      payload: { scope, list_id: id, __runtime_namespace: scenario === 'other namespace' ? 'dev' : 'staging' },
      result_summary: { result: { list_id: scenario === 'mismatched job' ? 100 : id, reason, paused: true } } });
  }
  const input = {
    db: { sequelize: sql, Sequelize, ClinicMetaAsset: { findByPk: async id => assets.get(id) } },
    jobs: { matchesCurrentRuntimeNamespace: (payload, options) => {
      assert.equal(options.allowUnscoped, false);
      return payload.__runtime_namespace === 'staging';
    } },
    bulk: { resumeCampaignDispatch: async (target, id, request, actor, evidence) => {
      assert.deepEqual(target, scope);
      assert.equal(id, 1);
      assert.deepEqual(request, { channel: 'whatsapp' });
      assert.equal(actor, null);
      assert.deepEqual(evidence, { assetId: 14, phoneId: '44', jobId: 11 });
      await lists.update({ status: 'scheduled', criteria: { dispatch: { status: 'scheduled', job_id: 90 } } }, { where: { id } });
      return { already_running: false };
    } },
  };
  assert.deepEqual(await reconcile(input), { examined: 5, resumed: 1, blocked: [], errors: [] });
  assert.equal((await reconcile(input)).resumed, 0);
  report.checks.push('MySQL filters the completed matching job and exact runtime, sender, payment and manual pause; repeating creates no job');
}).catch(error => { console.error(error.stack); process.exitCode = 1; });

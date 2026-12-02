'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { withIsolatedCampaignMysql } = require('./fixtures/isolated_campaign_mysql.fixture');
const { createOwnedProgramResumeFixture } = require('./helpers/owned-program-resume-fixture');

test('owned SQL: a compatible single-resource reservation can be linked and then shifted without changing appointment times',
  { skip: process.env.PROGRAM_SESSION_ARRANGEMENT_MYSQL_TEST !== '1', timeout: 120000 }, async () => {
    await withIsolatedCampaignMysql(async ({ sql, models: db }) => {
      const fixture = await createOwnedProgramResumeFixture({ sql, models: db }, { simpleProfile: true });
      const { service, options } = fixture;
      await fixture.book({ request_key: 'arrangement-individual-reservation', sessions: [
        { key: 's0', start_at: '2030-03-18T09:00:00.000Z' },
        { key: 's1', start_at: '2030-03-25T09:00:00.000Z' },
      ] });
      const state = await service.arrangement.read(options);
      const old = state.sessions.slice(0, 2).map(row => row.appointment);
      const unlink = { action:'unlink', strategy:'following', session_key:'s0', expected_plan_revision:state.revision };
      const unlinkPreview = await service.arrangement.preview({ ...options, payload:unlink });
      await service.arrangement.apply({ ...options, payload:{ ...unlink, request_key:'unlink-future-reservation', preview_sha256:unlinkPreview.sha256 } });
      const current = await service.arrangement.read(options);
      const link = { action:'link', strategy:'following', session_key:'s0', appointment_id:old[0].id, expected_plan_revision:current.revision };
      const restored = await service.arrangement.preview({ ...options, payload:link });
      assert.deepEqual(restored.rows.slice(0, 2).map(row => row.after?.id),old.map(row => row.id));
      assert.deepEqual(restored.detached,[]);
      assert.equal(restored.reminders_changed,false);
      await service.arrangement.apply({ ...options, payload:{ ...link, request_key:'relink-future-reservation', preview_sha256:restored.sha256 } });
      for (const [index, original] of old.entries()) {
        const row = await fixture.appointment(`s${index}`);
        assert.equal(row.id_cita,original.id);
        assert.equal(row.inicio.toISOString(),original.start_at);
        assert.equal(row.fin.toISOString(),original.end_at);
      }
    });
  });

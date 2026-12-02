'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { withIsolatedCampaignMysql } = require('./fixtures/isolated_campaign_mysql.fixture');
const { createOwnedProgramResumeFixture } = require('./helpers/owned-program-resume-fixture');
const { hasCompletedAppointmentCare, allowsAppointmentAutomation } = require('../../lib/appointment-care');

test('owned SQL: revision, attendance, consumption, immutable times and idempotent session arrangement',
  { skip: process.env.PROGRAM_SESSION_ARRANGEMENT_MYSQL_TEST !== '1', timeout: 120000 }, async () => {
    await withIsolatedCampaignMysql(async ({ sql, models: db }) => {
      const fixture = await createOwnedProgramResumeFixture({ sql, models: db });
      const { service, options } = fixture;
      await fixture.book({ request_key: 'arrangement-original-reservations', sessions: [
        { key: 's0', start_at: '2030-03-18T09:00:00.000Z' },
        { key: 's1', start_at: '2030-03-25T09:00:00.000Z' },
        { key: 's2', start_at: '2030-04-01T08:00:00.000Z' },
      ] });
      const state = await service.arrangement.read(options);
      const old = state.sessions.slice(0, 3).map(row => row.appointment);
      const body = { action: 'unlink', strategy: 'following', session_key: 's0', expected_plan_revision: state.revision };
      const baseline = await fixture.databaseState();
      const preview = await service.arrangement.preview({ ...options, payload: body });
      assert.deepEqual(await fixture.databaseState(), baseline);
      assert.deepEqual(preview.rows.slice(0, 3).map(row => row.after?.id || null), [old[1].id, old[2].id, null]);
      assert.equal(preview.detached[0].id, old[0].id);
      await assert.rejects(service.arrangement.apply({ ...options,
        payload: { ...body, request_key: 'invalid-program-arrangement', preview_sha256: '1'.repeat(64) } }), { code: 'program_session_preview_changed' });
      assert.deepEqual(await fixture.databaseState(), baseline);
      const request = { ...body, request_key: 'first-program-arrangement', preview_sha256: preview.sha256 };
      await service.arrangement.apply({ ...options, payload: request });
      assert.equal((await service.arrangement.apply({ ...options, payload: request })).replayed, true);
      for (const appointment of old) {
        const current = await db.CitaPaciente.findByPk(appointment.id);
        assert.equal(current.inicio.toISOString(), appointment.start_at);
        assert.equal(current.fin.toISOString(), appointment.end_at);
      }
      assert.equal((await db.CitaPaciente.findByPk(old[0].id)).voucher_id, null);
      await assert.rejects(service.arrangement.preview({ ...options, payload: body }), { code: 'program_session_revision_changed' });
      const current = await service.arrangement.read(options);
      const care = { action: 'performed', strategy: 'following', attested: true, session_key: 's0', expected_plan_revision: current.revision,
        historical: { start:'2029-12-30T10:00', end:'2029-12-30T10:45', doctor_id: 1 } };
      const carePreview = await service.arrangement.preview({ ...options, payload: care });
      assert.equal(carePreview.consumed_units, 1);
      const careRequest = { ...care, request_key: 'attested-program-arrangement', preview_sha256: carePreview.sha256 };
      const result = await service.arrangement.apply({ ...options, payload: careRequest });
      assert.equal(result.consumed_units,1);
      assert.equal(result.reminders_changed,false);
      assert.equal((await service.arrangement.apply({ ...options, payload: careRequest })).replayed,true);
      const appointment = await fixture.appointment('s0');
      assert.equal(hasCompletedAppointmentCare(appointment),true);
      assert.equal(appointment.arrived_at,null);
      assert.equal(appointment.care_started_at,null);
      assert.equal(allowsAppointmentAutomation(appointment,'appointment_completed'),false);
      assert.equal(await db.PatientVoucherMovement.count({where:{movement_type:'consumption'}}),1);
      assert.equal(Number((await fixture.voucher.reload()).available_units),4);
      assert.equal(await db.ConsentDeliveryEvent.count(),0);
    });
  });

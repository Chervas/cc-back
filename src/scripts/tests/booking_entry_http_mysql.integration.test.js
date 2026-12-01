'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { withIsolatedCampaignMysql } = require('./fixtures/isolated_campaign_mysql.fixture');
const { createOwnedVisitAuthAclFixture } = require('./helpers/owned-visit-auth-acl-fixture');

test('reception can book the assessment first and the requested treatment after verified attendance',
  { skip: process.env.BOOKING_ENTRY_MYSQL_TEST !== '1', timeout: 180000 }, async () => {
    await withIsolatedCampaignMysql(async owned => {
      const fixture = await createOwnedVisitAuthAclFixture({ ...owned, nativeFinalHandler: true, includeAvailabilityRoutes: true });
      const { ids, db, request, fingerprint } = fixture;
      const auth = require('../../services/authEmailChallenge.contract');
      const login = async (id) => {
        const challenge = await request('POST', '/api/auth/sign-in', { email: 'owned-' + id + '@example.invalid', password: fixture.password });
        assert.equal(challenge.status, 202);
        const row = await db.AuthEmailChallenge.findOne({ where: { challenge_hash: auth.challengeHash(challenge.body.challengeToken) } });
        const verified = await request('POST', '/api/auth/email-code/verify', { challengeToken: challenge.body.challengeToken, code: fixture.codeFor(row.challenge_id) });
        assert.equal(verified.status, 200);
        return verified.body.token;
      };
      try {
        const reception = await login(ids.reception);
        const outsider = await login(ids.outsider);
        const assessmentId = ids.treatment + 10;
        const requested = await db.Tratamiento.findByPk(ids.treatment);
        const appointment = (id, time, minutes, patch = {}) => ({
          clinica_id: ids.clinic, tratamiento_id: id, doctor_id: ids.doctorOne,
          instalacion_id: ids.roomOne, inicio: time, fin: new Date(+new Date(time) + minutes * 60000).toISOString(),
          estado: 'pendiente', tipo_cita: 'primera_con_trat',
          paciente: { id_paciente: ids.patient }, same_day_choice: { mode: 'separate' }, ...patch,
        });
        const profile = minutes => ({ version: 1, phases: [{ key: 'main', label: 'Visita ficticia', duration_minutes: minutes,
          installation_ids: [ids.roomOne], professionals: { mode: 'any', ids: [ids.doctorOne], preferred_id: ids.doctorOne } }] });
        await db.Tratamiento.create({ id_tratamiento: assessmentId, clinica_id: ids.clinic,
          nombre: 'Consulta de entrada ficticia', disciplina: 'medicina', origen: 'clinica', activo: true, precio_base: 18, duracion_min: 25,
          clinical_config: { booking_entry: { kind: 'assessment' }, booking_profile: profile(25) } });
        await requested.update({ precio_base: 65, duracion_min: 45,
          clinical_config: { booking_entry: { kind: 'study', assessment_treatment_id: assessmentId }, booking_profile: profile(45) } });
        const Program = require('../../../models/treatmentprogram')(fixture.sql, db.Sequelize.DataTypes);
        db.TreatmentProgram = Program;
        await Program.sync();
        const plan = await Program.create({ public_id: 'qa-programa-valoracion-preliminar', clinic_id: ids.clinic,
          name: 'Programa clínico de ejemplo', kind: 'program', status: 'active', assessment_treatment_id: assessmentId,
          appointments: [{ key: 'first', treatment_ids: [ids.treatment] }] });
        const programLink = '/api/citas/booking-entry?clinica_id=' + ids.clinic + '&program_id=' + plan.public_id + '&patient_id=' + ids.patient;
        const link = '/api/citas/booking-entry?clinica_id=' + ids.clinic + '&treatment_id=' + ids.treatment + '&patient_id=' + ids.patient;
        const get = () => request('GET', link, undefined, reception);
        const denyWithoutWrites = async (method, path, body, token, status, code) => {
          const before = await fingerprint();
          const response = await request(method, path, body, token);
          assert.equal(response.status, status, JSON.stringify(response.body));
          if (code) assert.equal(response.body.code, code);
          assert.deepEqual(await fingerprint(), before);
          return response;
        };
        await denyWithoutWrites('GET', link, undefined, outsider, 403);
        const proposal = await get();
        assert.equal(proposal.status, 200, JSON.stringify(proposal.body));
        assert.deepEqual(proposal.body.assessment, { id: assessmentId, name: 'Consulta de entrada ficticia' });
        assert.equal(proposal.body.state, 'assessment_required');
        assert.equal(proposal.body.target.kind, 'study');
        const planProposal = await request('GET', programLink, undefined, reception);
        assert.deepEqual(planProposal.body.assessment, proposal.body.assessment);
        assert.equal(planProposal.body.target.kind, 'program');
        const requestedTime = '2030-01-08T11:00:00Z';
        const required = await denyWithoutWrites('POST', '/api/citas', appointment(ids.treatment, requestedTime, 45, { force: true, tipo_cita: 'continuacion' }),
          reception, 409, 'booking_assessment_required');
        assert.equal(required.body.can_force, false);

        const assessmentTime = '2030-01-08T09:00:00Z';
        const saved = await request('POST', '/api/citas', appointment(assessmentId, assessmentTime, 25), reception);
        assert.equal(saved.status, 201, JSON.stringify(saved.body));
        const first = await db.CitaPaciente.findByPk(saved.body.id_cita);
        assert.equal(first.tratamiento_id, assessmentId);
        assert.equal((new Date(first.fin) - new Date(first.inicio)) / 60000, 25);
        assert.equal(first.voucher_id, null);
        const pending = await get();
        assert.equal(pending.body.state, 'assessment_pending');
        assert.deepEqual(pending.body.appointment, { id: first.id_cita, start: assessmentTime.replace(/Z$/, '.000Z') });
        await first.update({ estado: 'no_asistio' });
        assert.equal((await get()).body.state, 'assessment_required');
        await first.update({ estado: 'completada', inicio: '2020-01-02T09:00:00Z', fin: '2020-01-02T09:25:00Z', care_completed_at: '2020-01-02T09:25:00Z' });
        assert.equal((await get()).body.state, 'direct');
        assert.equal((await request('GET', programLink, undefined, reception)).body.state, 'direct');

        const second = await request('POST', '/api/citas', appointment(ids.treatment, requestedTime, 45), reception);
        assert.equal(second.status, 201, JSON.stringify(second.body));
        const booked = await db.CitaPaciente.findByPk(second.body.id_cita);
        assert.equal(booked.tratamiento_id, ids.treatment);
        assert.equal((new Date(booked.fin) - new Date(booked.inicio)) / 60000, 45);
        assert.equal(fixture.externalFetchAttempts, 0);
        owned.report.observations = { firstAssessment: assessmentId, treatment: ids.treatment,
          authorization: 'native reception JWT and cross-clinic denial', states: ['required', 'pending', 'absent', 'completed', 'direct'],
          appointments: 2, skippedVoucherMovement: true };
      } finally { await fixture.close(); }
    });
  });

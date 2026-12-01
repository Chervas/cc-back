'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const S = require('sequelize');
const { withIsolatedCampaignMysql } = require('./fixtures/isolated_campaign_mysql.fixture');
const { createOwnedVisitAuthAclFixture } = require('./helpers/owned-visit-auth-acl-fixture');
const { addDays } = require('../../lib/personal-schedule-recurring');
const { formatDateLocal, localDateTimeToUtc } = require('../../lib/availability-calendar');

test('a live catalogue promotion reserves the right visit and freezes a purchased programme price and deadline', {
  skip: process.env.CATALOG_PROMOTIONS_MYSQL_TEST !== '1', timeout: 180000,
}, async () => withIsolatedCampaignMysql(async scope => {
  const { sql, models: db, report } = scope;
  for (const name of ['treatmentprogram', 'treatmentprogramrevision', 'patientprogrambookingrequest',
    'economicbudget', 'economicbudgetversion', 'economicbudgetevent', 'economicbudgetsignaturerequest',
    'economicpayment', 'patientwalletentry', 'cliniceconomictemplate', 'accountingfirmuser']) {
    const model = require('../../../models/' + name)(sql, S.DataTypes);
    db[model.name] = model;
  }
  const fixture = await createOwnedVisitAuthAclFixture({
    ...scope, includeProgramLedger: true, includePromotionRoutes: true, includeInstallationRoutes: true,
  });
  const { request, ids } = fixture;
  try {
    await require('../../../migrations/20261130235400-create-treatment-promotions').up(sql.getQueryInterface(), S);
    db.TreatmentPromotion = require('../../../models/treatmentpromotion')(sql, S.DataTypes);
    const auth = require('../../services/authEmailChallenge.contract');
    async function login(id) {
      const challenge = await request('POST', '/api/auth/sign-in', { email: 'owned-' + id + '@example.invalid', password: fixture.password });
      assert.equal(challenge.status, 202);
      const stored = await db.AuthEmailChallenge.findOne({ where: { challenge_hash: auth.challengeHash(challenge.body.challengeToken) } });
      const proof = await request('POST', '/api/auth/email-code/verify', {
        challengeToken: challenge.body.challengeToken, code: fixture.codeFor(stored.challenge_id),
      });
      assert.equal(proof.status, 200);
      return proof.body.token;
    }
    const owner = await login(ids.owner);
    const reception = await login(ids.reception);
    const assistant = await login(ids.assistant);
    const outsider = await login(ids.outsider);
    const clinic = await db.Clinica.findByPk(ids.clinic);
    const zone = require('../../lib/availability-calendar').resolveClinicTimezone(clinic);
    const today = formatDateLocal(new Date(), zone);
    const end = addDays(today, 5);
    const through = addDays(today, 15);
    const instant = (day, time = '10:00:00') => localDateTimeToUtc(day, time, zone).toISOString();
    const profile = duration_minutes => ({ version: 1, phases: [{ key: 'main', label: 'Consulta ficticia', duration_minutes,
      installation_ids: [ids.roomOne], professionals: { mode: 'any', ids: [ids.doctorOne], preferred_id: ids.doctorOne } }] });
    const assessmentId = ids.treatment + 10;
    await db.Tratamiento.create({ id_tratamiento: assessmentId, clinica_id: ids.clinic, origen: 'clinica', disciplina: 'medicina',
      nombre: 'Valoración corporal ficticia', precio_base: 18, activo: true, duracion_min: 25,
      clinical_config: { booking_entry: { kind: 'assessment' }, booking_profile: profile(25), appointment_type_prices: { primera_con_trat: 24 } } });
    await db.Tratamiento.update({ nombre: 'Estudio con informe ficticio', precio_base: 65, duracion_min: 45,
      clinical_config: { booking_entry: { kind: 'study', assessment_treatment_id: assessmentId }, booking_profile: profile(45) } }, {
      where: { id_tratamiento: ids.treatment },
    });
    const programs = require('../../services/treatmentPrograms.service');
    const { item: voucher } = await programs.create({ clinicId: ids.clinic, actorId: ids.owner, payload: {
      name: 'Bono ficticio de dos estudios', kind: 'voucher', status: 'active', assessment_treatment_id: assessmentId,
      total_price: 150, price_profile: { schema_version: 1, price_semantics: 'gross_tax_included', tax_percent: 21 },
      appointments: [0, 1].map(n => ({ key: 'study_' + n, treatment_ids: [ids.treatment] })),
    } });
    const draft = { name: 'Oferta ficticia de estudio', status: 'active', base_kind: 'voucher',
      base_id: voucher.id, benefit: 'both', price_mode: 'percent', amount: 10, starts_on: today, ends_on: end, redeem_until: through };
    const base = '/api/treatment-promotions';
    const url = path => base + path + '?clinic_id=' + ids.clinic;
    const call = (verb, path, body, token = owner) => request(verb, url(path), body, token);
    const counts = async () => ({
      appointments: await db.CitaPaciente.count(), messages: await db.Message.count(),
      jobs: await db.JobRequest.count(), executions: await db.FlowExecutionV2.count(),
    });
    const before = await counts();
    assert.equal((await call('POST', '', draft, assistant)).status, 403);
    assert.equal((await call('GET', '', undefined, outsider)).status, 403);
    const preview = await call('POST', '/preview', draft);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.deepEqual(preview.body.item.pricing, { regular_price: 150, price: 135, free_assessment: true, assessment_price: 0 });
    const created = await call('POST', '', { ...draft, request_key: 'owned-promotion-one' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const offer = created.body.item;
    const retried = await call('POST', '', { ...draft, request_key: 'owned-promotion-one' });
    assert.equal(retried.status, 200);
    assert.equal(retried.body.item.id, offer.id);
    const quote = await call('GET', '/' + offer.id + '/quote', undefined, reception);
    assert.equal(quote.status, 200, JSON.stringify(quote.body));
    assert.equal(quote.body.item.base.assessment_price, 24);
    const selection = { promotion_id: offer.id, promotion_version: offer.version };
    const bookingQuery = new URLSearchParams({ clinica_id: ids.clinic, patient_id: ids.patient, ...selection });
    const bookingEntryUrl = '/api/citas/booking-entry?' + bookingQuery;
    const entry = await request('GET', bookingEntryUrl, undefined, reception);
    assert.equal(entry.status, 200, JSON.stringify(entry.body));
    assert.equal(entry.body.state, 'assessment_required');
    assert.equal(entry.body.assessment.id, assessmentId);
    assert.equal(entry.body.promotion.assessment_price, 0);
    assert.deepEqual(await counts(), before);
    const visit = time => ({ clinica_id: ids.clinic, tratamiento_id: assessmentId, tipo_cita: 'primera_con_trat',
      inicio: time, fin: new Date(+new Date(time) + 25 * 60000).toISOString(), doctor_id: ids.doctorOne,
      instalacion_id: ids.roomOne, paciente: { id_paciente: ids.patient }, same_day_choice: { mode: 'separate' }, ...selection });
    const denied = await request('POST', '/api/citas', { ...visit(instant(addDays(through, 1))), force: true }, reception);
    assert.equal(denied.status, 409, JSON.stringify(denied.body));
    assert.equal(denied.body.code, 'promotion_outside_use_period');
    assert.deepEqual(await counts(), before);
    const saved = await request('POST', '/api/citas', visit(instant(addDays(today, 1))), reception);
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.equal(saved.body.precio_cita_resuelto, 0);
    const appointment = await db.CitaPaciente.findByPk(saved.body.id_cita);
    assert.equal(appointment.voucher_id, null);
    assert.equal(appointment.import_metadata.source_catalog_promotion.id, offer.id);
    assert.equal(appointment.import_metadata.source_catalog_promotion.appointment_price, 0);
    assert.equal((await request('GET', bookingEntryUrl, undefined, reception)).body.state, 'assessment_pending');
    report.checks.push('Actual owner/reception ACL, idempotent creation and review have no reservation/message effects. Reception books the independent 25-minute evaluation at zero; a forced date after the promotion fails.');

    const customer = '/api/economics/patients/' + ids.patient + '/budgets';
    const economics = require('../../services/patientEconomics.service');
    const direct = await economics.listCatalog({ clinicId: ids.clinic, patientIdentifier: ids.patient, query: selection });
    assert.equal(direct.items[0].base_price, 135);
    const catalog = await request('GET', '/api/economics/catalog?' + new URLSearchParams({ clinic_id: ids.clinic,
      patient_id: ids.patient, ...selection }), undefined, owner);
    assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
    assert.equal(catalog.body.items[0].base_price, 135);
    const budget = await request('POST', customer, { clinic_id: ids.clinic, source_reference: 'owned-promotion-budget',
      status: 'presented', lines: [{ key: 'special', ...selection, treatment_id: assessmentId, unit_price: 1, discount_percent: 99, quantity: 1 }],
    }, owner);
    assert.equal(budget.status, 201, JSON.stringify(budget.body));
    assert.equal(budget.body.current.totals.total, 135);
    assert.equal(budget.body.current.lines[0].promotion_snapshot.id, offer.id);
    assert.equal(budget.body.current.lines[0].program_snapshot.program_id, voucher.id);

    const edited = await call('PATCH', '/' + offer.id, { ...draft, expected_version: offer.version, amount: 30 });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    const old = await request('POST', customer, { clinic_id: ids.clinic, source_reference: 'owned-promotion-stale',
      lines: [{ key: 'special', ...selection, unit_price: 10, quantity: 1 }],
    }, owner);
    assert.equal(old.status, 409, JSON.stringify(old.body));
    assert.equal(old.body.error.code, 'promotion_version_changed');
    const accepted = await request('POST', '/api/economics/budgets/' + budget.body.id + '/transition',
      { action: 'accept', expected_version: 1 }, owner);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.accepted_amount, 135);
    const acquired = await db.PatientVoucher.findOne({ where: { clinic_id: ids.clinic, patient_id: ids.patient } });
    assert.equal(acquired.status, 'active');
    assert.equal(Number(acquired.sold_amount), 135);
    assert.equal(new Date(acquired.expires_at).toISOString(), instant(addDays(through, 1), '00:00:00'));
    assert.equal((await appointment.reload()).import_metadata.source_catalog_promotion.version, 1);
    assert.equal(await db.EconomicPayment.count(), 0);
    report.checks.push('Budget canonically overwrites a forged unit price and treatment, stores the offer version and honors the presented quote. Editing the offer blocks a stale new budget; the acquired voucher stays €135 with the fixed clinic-local redemption deadline.');

    // Test only-owned calendar data. The appointment belongs to this other
    // scenario and represents an assessment already performed in the past.
    await appointment.update({ estado: 'completada', inicio: instant(addDays(today, -2)),
      fin: instant(addDays(today, -2), '10:25:00'), care_completed_at: instant(addDays(today, -2), '10:25:00') });
    const booking = require('../../services/patientProgramBooking.service');
    const input = { clinicId: ids.clinic, publicId: acquired.public_id, actorId: ids.owner };
    const plan = await booking.read(input);
    assert.equal(plan.can_schedule, true);
    const originalCounts = await counts();
    await assert.rejects(booking.book({ ...input, payload: {
      request_key: 'owned-promoted-voucher-expired', snapshot_sha256: plan.snapshot_sha256,
      sessions: [{ key: 'study_0', start_at: instant(addDays(through, 1)) }],
    } }), { code: 'promotion_outside_use_period' });
    assert.deepEqual(await counts(), originalCounts);
    const planned = await booking.book({ ...input, payload: {
      request_key: 'owned-promoted-voucher-saved', snapshot_sha256: plan.snapshot_sha256,
      sessions: [{ key: 'study_0', start_at: instant(addDays(today, 2)) }],
    } });
    assert.equal(planned.sessions.length, 1);
    const session = await db.CitaPaciente.findByPk(planned.sessions[0].appointment_id);
    assert.equal(session.import_metadata.source_catalog_promotion.version, 1);
    assert.equal(Number(session.voucher_id), Number(acquired.id));
    const newRoom = await request('POST', '/api/instalaciones', {
      id_clinica: ids.clinic, nombre: 'Cabina ficticia con horario partido', tipo: 'box', activo: true, capacidad: 1,
      horarios: ['09:00', '16:00'].map((start, index) => ({ dia_semana: 1, activo: true, hora_inicio: start, hora_fin: index ? '20:00' : '14:00' })),
    }, owner);
    assert.equal(newRoom.status, 201, JSON.stringify(newRoom.body));
    assert.equal((await db.InstalacionHorario.findAll({ where: { instalacion_id: newRoom.body.id } })).length, 2);
    assert.equal(fixture.externalFetchAttempts, 0);
    report.checks.push('The purchased native planner rejects an expired date atomically and schedules a real session within the same frozen deadline and terms.');
  } finally { await fixture.close(); }
}));

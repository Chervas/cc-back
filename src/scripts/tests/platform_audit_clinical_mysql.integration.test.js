'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { withIsolatedCampaignMysql } = require('./fixtures/isolated_campaign_mysql.fixture');
const { createOwnedConsentConsistencyFixture } = require('./helpers/owned-consent-consistency-fixture');
const { auditPatientDeletion } = require('../../services/patientDeletionAudit.service');

test('clinical audit commits public/tablet signatures and appointment cascades atomically',
  { skip: process.env.PLATFORM_AUDIT_CLINICAL_MYSQL_TEST !== '1', timeout: 120000 }, async () => {
    await withIsolatedCampaignMysql(async context => {
      const { db, consents, appointment, signature, password } = await createOwnedConsentConsistencyFixture(context);
      const { sql } = context;
      const D = db.Sequelize.DataTypes;
      db.PlatformAuditEvent = require('../../../models/platformauditevent')(sql, D);
      await db.PlatformAuditEvent.sync();
      db.PacienteClinica = sql.define('PacienteClinica', {
        paciente_id: { type: D.INTEGER, primaryKey: true }, clinica_id: { type: D.INTEGER, primaryKey: true },
      }, { timestamps: false });
      await db.PacienteClinica.sync();
      const actor = { type: 'user', id: 7, sessionRef: randomUUID() };
      const records = async () => (await db.PlatformAuditEvent.findAll({ raw: true })).map(row => JSON.parse(row.body));
      const cita = await appointment();
      const [pkg] = await Promise.all([1, 2].map(() => consents.createPackageForAppointment(cita.id_cita, { createdBy: 7, auditActor: actor })));
      const doc = pkg.documents[0];
      const kiosk = await consents.loginTabletKiosk({ username: 'owned-tablet-a', password });
      const tablet = await consents.createTabletSessionForKiosk(pkg.id, kiosk.token);
      await consents.getPublicPackage(tablet.public_token);
      db.PlatformAuditEvent.addHook('beforeCreate', 'owned-failed-audit', row => {
        if (JSON.parse(row.body).action === 'consent.signed') throw Error('OWNED_AUDIT_SINK_SQL_FAILURE');
      });
      await assert.rejects(consents.signPublicPackage(tablet.public_token, signature('test'), {}), /OWNED_AUDIT_SINK_SQL_FAILURE/);
      assert.equal((await db.PatientConsentDocument.findByPk(doc.id)).signed_at, null);
      db.PlatformAuditEvent.removeHook('beforeCreate', 'owned-failed-audit');
      const attempts = await Promise.allSettled([1, 2].map(() => consents.signPublicPackage(tablet.public_token, signature('test'))));
      assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
      const signed = await db.PatientConsentDocument.findByPk(doc.id);
      await consents.signProfessionalConsentDocument(doc.id, { accepted_statement: true, expected_snapshot_hash: signed.snapshot_hash }, 7, { auditActor: actor });
      await consents.revokeConsentDocument(doc.id, {}, { auditActor: actor });
      const events = await records();
      const signing = events.filter(row => row.action === 'consent.signed');
      assert.equal(signing.length, 1);
      assert.deepEqual(signing[0].actor, { type: 'consent_tablet', id: null });
      assert.equal(signing[0].sessionRef, null);
      assert.equal(signing[0].resource.id, String(doc.id));
      assert.equal(signing[0].appointmentId, String(cita.id_cita));
      for (const action of ['consent.package_prepared', 'consent.tablet_session_created', 'consent.professional_signed', 'consent.revoked']) {
        assert.equal(events.filter(row => row.action === action).length, 1);
      }
      assert.equal(events.find(row => row.action === 'consent.revoked').actor.id, '7');
      assert(events.every(row => !JSON.stringify(row).includes('Paciente ficticio')));
      await assert.rejects(sql.transaction(async transaction => {
        const patient = await db.Paciente.findByPk(1, { transaction, lock: transaction.LOCK.UPDATE });
        await auditPatientDeletion({ db, transaction, patient, actor, authorizeClinic: async () => {} });
      }), { code: 'patient_consent_history_preserved' });
      assert.equal((await records()).length, events.length);
      context.report.checks.push('Real consent service, tablet token, concurrent signatures, professional signature and revocation commit outbox evidence without private signature material; audit write failure rolls consent back.');

      await db.Paciente.create({ id_paciente: 8, clinica_id: 100, nombre: 'Ficticio en cascada' });
      const own = await appointment(11, { paciente_id: 8 });
      const other = await appointment(11, { paciente_id: 8, clinica_id: 200 });
      const [relations] = await sql.query("SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE constraint_schema=DATABASE() AND table_name='CitasPacientes' AND referenced_table_name='Pacientes'");
      for (const relation of relations) await sql.getQueryInterface().removeConstraint('CitasPacientes', relation.CONSTRAINT_NAME);
      await sql.getQueryInterface().addConstraint('CitasPacientes', { fields: ['paciente_id'], type: 'foreign key',
        name: 'owned_appointment_patient_cascade', references: { table: 'Pacientes', field: 'id_paciente' }, onDelete: 'CASCADE' });
      const remove = authorizeClinic => sql.transaction(async transaction => {
        const patient = await db.Paciente.findByPk(8, { transaction, lock: transaction.LOCK.UPDATE });
        if (!patient) return false;
        await auditPatientDeletion({ db, transaction, patient, actor, authorizeClinic });
        await patient.destroy({ transaction });
        return true;
      });
      await assert.rejects(remove(async () => { throw Error('OWNED_OTHER_CLINIC_DENIED'); }), /OWNED_OTHER_CLINIC_DENIED/);
      assert(await db.Paciente.findByPk(8));
      assert(!(await records()).some(row => row.patientId === '8'));
      assert.deepEqual((await Promise.all([remove(async () => {}), remove(async () => {})])).sort(), [false, true]);
      assert.equal(await db.CitaPaciente.count({ where: { paciente_id: 8 } }), 0);
      const cascades = (await records()).filter(row => row.patientId === '8').sort((a, b) => a.sequence - b.sequence);
      assert.deepEqual(cascades.map(row => [row.action, row.scope.id, row.appointmentId]), [
        ['patient.deleted', '100', null], ['appointment.deleted_with_patient', '100', String(own.id_cita)],
        ['appointment.deleted_with_patient', '200', String(other.id_cita)],
      ]);
      assert.equal(new Set(cascades.map(row => row.correlationId)).size, 1);
      context.report.checks.push('Real SQL cascade grants checked by clinic; refused request rolls back all evidence; concurrent delete emits one parent and each child exactly once.');

      const { pack, keyFor } = require('../../../services/platform-audit/src/event');
      const available = new Map();
      const now = new Date();
      for (const event of [signing[0], ...cascades]) {
        const row = pack(event), receipt = { key: keyFor(row), digest: row.digest, versionId: 'owned-audit-version' };
        available.set(receipt.key, { status: 'verified', body: row.body, receipt });
        await db.PlatformAuditEvent.update({ state: 'delivered', receipt, delivered_at: now }, { where: { event_id: event.eventId } });
      }
      const view = require('../../services/platformAudit.view').createView({ model: db.PlatformAuditEvent,
        audit: require('../../services/platformAudit.repository').createRepository(db.PlatformAuditEvent),
        reader: { read: async ({ refs }) => ({ results: refs.map(ref => available.get(ref.key)) }) },
        codec: require('../../../services/platform-audit/src/view-contract').cursorCodec(Buffer.alloc(32, 61)),
        now: () => new Date(Math.max(Date.now(), +now + 5)) });
      const day = now.toISOString().slice(0, 10);
      const selected = await view.read({ actorId: 1, sessionRef: randomUUID(), query: {
        from: day, to: day, action: 'consent.signed', patientId: '1', consentId: String(doc.id), clinicId: '100',
      } });
      assert.equal(selected.events.length, 1);
      assert.equal(selected.events[0].verification, 's3_version_verified');
      assert.equal(selected.events[0].clinicalAction.resource.id, String(doc.id));
      const elsewhere = await view.read({ actorId: 1, sessionRef: randomUUID(), query: {
        from: day, to: day, action: 'consent.signed', patientId: '1', consentId: String(doc.id), clinicId: '200',
      } });
      assert.equal(elsewhere.events.length, 0);

      if (process.env.PLATFORM_AUDIT_CLINICAL_ACCESS_ENABLED === 'true') {
        await consents.getConsentDocument(doc.id, { clinicId: 100, actor });
        await assert.rejects(consents.getConsentDocument(doc.id, { clinicId: 200, actor }), { message: 'consent_document_clinic_changed' });
        const foreignKiosk = await db.ClinicTabletKiosk.findOne({ where: { clinic_id: 200 } });
        await consents.regenerateClinicKioskAccess(200, foreignKiosk.id, 7, actor);
        const extra = (await records()).filter(row => row.version === 35);
        assert.equal(extra.filter(row => row.action === 'consent.document_read').length, 1);
        assert.equal(extra.filter(row => row.action === 'consent.package_opened').length, 1);
        assert.equal(extra.filter(row => row.action === 'consent.tablet_logged_in').length, 1);
        const reset = extra.find(row => row.action === 'consent.tablet_password_reset');
        assert.equal(reset.patientId, null);
        assert.equal(reset.actor.id, '7');
        assert.equal(reset.resource.id, String(foreignKiosk.id));
        assert(!JSON.stringify(extra).includes('password_hash'));
        context.report.checks.push('Document access persists once in scope; tablet authentication and password reset record only device, clinic and actor, with no credential data.');
      }
    });
  });

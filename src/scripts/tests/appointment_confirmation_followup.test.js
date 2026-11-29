'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DataTypes: D } = require('sequelize');
const { withIsolatedCampaignMysql } = require('./fixtures/isolated_campaign_mysql.fixture');
const followup = require('../../lib/appointment-confirmation-followup');

test('the independent draft uses only native nodes and a clinic-local day-before slot', () => {
  const draft = followup.templateDraft(19);
  assert.equal(draft.is_active, false);
  assert.equal(followup.canSchedule(draft, 10), false);
  const copy = { ...draft, clinic_id: 10, is_system: false };
  assert.equal(followup.canSchedule(copy, 10), true);
  assert.equal(followup.canSchedule(copy, 11), false);
  assert.equal(followup.canSchedule({ ...copy, trigger_config: { ...copy.trigger_config, custom_time: '21:00' } }, 10), false);
  assert.deepEqual(draft.nodes.map(node => node.type), ['trigger/appointment_reminder_window',
    'condition/field_check', 'action/send_whatsapp', 'control/end']);
  assert.deepEqual(draft.nodes[1].outputs, { on_true: 'N3', on_false: 'N4' });
  assert.equal(followup.plannedSlot({ inicio: '2030-03-31T09:00:00Z' }, 'Europe/Madrid').slot,
    Date.parse('2030-03-30T17:00:00Z'));
  assert.equal(followup.plannedSlot({ inicio: '2030-04-01T09:00:00Z' }, 'Europe/Madrid').slot,
    Date.parse('2030-03-31T16:00:00Z'));
});

test('real SQL revalidates a delivered reminder, contact identity and intervening chat activity',
  { skip: process.env.CAMPAIGN_OPTIMIZATION_MYSQL_TEST !== '1', timeout: 120_000 }, async () => {
    await withIsolatedCampaignMysql(async ({ sql, models: db, report }) => {
      db.Sequelize = require('sequelize');
      for (const [name, file] of [['CitaPaciente', 'citapaciente'], ['FlowExecutionV2', 'flowexecutionv2'],
        ['Message', 'message'], ['AutomationFlowTemplateV2', 'automationflowtemplatev2'],
        ['WhatsappTemplate', 'whatsapptemplate'], ['WhatsappTemplateCatalog', 'whatsapptemplatecatalog'],
        ['WhatsappTemplateCatalogDiscipline', 'whatsapptemplatecatalogdiscipline'],
        ['AutomationFlowCatalog', 'automationflowcatalog'], ['AutomationFlowCatalogDiscipline', 'automationflowcatalogdiscipline'],
        ['AppointmentReminderSequence', 'appointmentremindersequence']]) db[name] = require('../../../models/' + file)(sql, D);
      db.WhatsappTemplate.associate(db);
      db.AutomationFlowCatalog.associate(db);
      db.Clinica = sql.define('Clinica', { id_clinica: { type: D.INTEGER, primaryKey: true }, grupoClinicaId: D.INTEGER,
        nombre_clinica: D.STRING, configuracion: D.JSON },
        { tableName: 'Clinicas', timestamps: false });
      db.Usuario = sql.define('Usuario', { id_usuario: { type: D.INTEGER, primaryKey: true } }, { tableName: 'Usuarios' });
      db.UsuarioClinica = sql.define('UsuarioClinica', { id_usuario: D.INTEGER, id_clinica: D.INTEGER, rol_clinica: D.STRING },
        { tableName: 'UsuarioClinicas' });
      db.JobRequest = sql.define('JobRequest', { payload: D.JSON, type: D.STRING }, { tableName: 'JobRequests' });
      db.Paciente = sql.define('Paciente', { id_paciente: { type: D.INTEGER, primaryKey: true }, telefono_movil: D.STRING },
        { tableName: 'Pacientes', timestamps: false });
      db.Conversation = sql.define('Conversation', { clinic_id: D.INTEGER, patient_id: D.INTEGER,
        contact_id: D.STRING, channel: D.STRING }, { tableName: 'Conversations' });
      db.PatientCustomField = sql.define('PatientCustomField', { paciente_id: D.INTEGER, source: D.STRING, value: D.TEXT },
        { tableName: 'PatientCustomFields' });
      await sql.sync();
      const clinicId = 10;
      const patientId = 30;
      const testPhone = '34600000001';
      await db.Clinica.create({ id_clinica: clinicId, configuracion: { timezone: 'Europe/Madrid' } });
      const patient = await db.Paciente.create({ id_paciente: patientId, telefono_movil: '+34 600 000 001' });
      const appointment = await db.CitaPaciente.create({ clinica_id: clinicId, paciente_id: patientId,
        estado: 'recordatorio_enviado', inicio: '2030-11-13T09:00:00Z', fin: '2030-11-13T09:30:00Z' });
      const catalog = await db.WhatsappTemplateCatalog.create({ ...followup.catalogDraft(), is_generic: false });
      const draft = followup.templateDraft(catalog.id);
      // The validator needs no scheduler. Avoid registering unrelated application jobs.
      const scheduler = require.resolve('../../services/jobScheduler.service');
      const savedScheduler = require.cache[scheduler];
      require.cache[scheduler] = { id: scheduler, filename: scheduler, loaded: true, exports: {} };
      try {
        const { validateFlowPayloadForInternalUse } = require('../../controllers/automationsV2.controller');
        const validation = await validateFlowPayloadForInternalUse(draft);
        assert.equal(validation.ok, true, JSON.stringify(validation.errors));
      } finally {
        if (savedScheduler) require.cache[scheduler] = savedScheduler;
        else delete require.cache[scheduler];
      }
      const before = '2030-11-11T18:00:00Z';
      const template = { ...draft, clinic_id: clinicId, is_system: false, is_active: true,
        published_at: before, updated_at: before };
      const originalTemplate = await db.AutomationFlowTemplateV2.create({ ...draft, clinic_id: clinicId,
        public_id: 'flw_original_test', template_key: 'test_original', created_by: 1,
        nodes: [{ id: 'N8', type: 'delay/wait_response', config: { listens_to_node_id: 'N2' } }] });
      const baseExecution = { trigger_type: draft.trigger_type, trigger_entity_type: 'appointment',
        trigger_entity_id: appointment.id_cita, clinic_id: clinicId, created_by: 1,
        context: { trigger: { schedule_moment: 'day_before' }, appointment: { paciente_id: patientId, inicio: appointment.inicio } } };
      const original = await db.FlowExecutionV2.create({ ...baseExecution, template_version_id: originalTemplate.id,
        idempotency_key: 'test-original', status: 'waiting', current_node_id: 'N8', wait_until: '2030-11-13T08:00:00Z',
        waiting_meta: { type: 'delay/wait_response', listens_to_node_id: 'N2' } });
      const chat = await db.Conversation.create({ clinic_id: clinicId, patient_id: patientId, contact_id: testPhone, channel: 'whatsapp' });
      const scope = { phoneNumberId: '500', wabaId: '600' };
      const firstAt = '2030-11-12T12:00:00.000Z';
      const firstMeta = { ...scope, execution_id: original.id, node_id: 'N2', wamid: 'wamid.ficticio', provider_acceptance_at: firstAt };
      const first = await db.Message.create({ conversation_id: chat.id, direction: 'outbound', message_type: 'template',
        status: 'delivered', sent_at: firstAt, createdAt: firstAt, metadata: firstMeta });
      await original.update({ context: { ...baseExecution.context, outputs: { N2: { message_id: first.id, conversation_id: chat.id } } } });
      const claims = { day_before: { execution_id: original.id, appointment_id: appointment.id_cita,
        message_id: first.id, claimed_at: '2030-11-12T08:00:00.000Z', attempted: true } };
      const sequence = await db.AppointmentReminderSequence.create({ id: 'test-day', clinic_id: clinicId,
        patient_id: patientId, local_date: '2030-11-13', time_zone: 'Europe/Madrid', anchor_appointment_id: appointment.id_cita,
        arrival_at: appointment.inicio, claims });
      const execution = { ...baseExecution, id: original.id + 1 };
      const options = { db, execution, template, now: Date.parse('2030-11-12T17:00:00Z'),
        checkReception: async (_db, conversation, scope) => conversation.id === chat.id && scope.phoneId === '500' && scope.wabaId === '600' };
      const assertReason = async (reason, patch) => assert.equal((await followup.inspect({ ...options, ...patch })).reason, reason);
      const visible = await followup.inspect(options);
      assert.equal(visible.allowed, true);
      assert.equal(visible.conversation.id, chat.id);
      assert.equal(visible.source_message_id, first.id);
      const { _processNode } = require('../../services/flowEngineV2.service');
      const context = { outputs: { N1: { followup_allowed: visible.allowed } } };
      assert.equal((await _processNode(draft.nodes[1], context)).next_node_id, 'N3');
      context.outputs.N1.followup_allowed = false;
      assert.equal((await _processNode(draft.nodes[1], context)).next_node_id, 'N4');
      await assertReason('followup_outside_18h_window', { now: options.now - 1 });
      await assertReason('followup_outside_18h_window', { now: options.now + 300_000 });
      await assertReason('followup_not_active', { template: draft });
      await assertReason('followup_before_activation', { template: { ...template, updated_at: '2030-11-12T12:01:00Z' } });
      await assertReason('followup_reception_not_ready', { checkReception: async () => false });
      await first.update({ metadata: { ...firstMeta, provider_acceptance_at: '2030-11-12T12:00:01Z' } });
      await assertReason('followup_five_hours_not_elapsed');
      await first.update({ status: 'sent', metadata: firstMeta });
      await assertReason('followup_first_delivery_unverified');
      await first.update({ status: 'read' });
      await original.update({ waiting_meta: { ...original.waiting_meta, last_inbound_message_id: 999 } });
      await assertReason('followup_first_wait_not_current');
      await original.update({ waiting_meta: { type: 'delay/wait_response', listens_to_node_id: 'N2' } });
      const activity = (direction, message_type, metadata = {}, cv = chat) => db.Message.create({ conversation_id: cv.id,
        direction, message_type, metadata, status: 'sent', createdAt: '2030-11-12T16:59:00Z' });
      await activity('inbound', 'text', { historical: true });
      await activity('outbound', 'event');
      const unrelated = await db.Conversation.create({ clinic_id: clinicId + 1, patient_id: patientId, contact_id: testPhone, channel: 'whatsapp' });
      await activity('inbound', 'text', {}, unrelated);
      assert.equal((await followup.inspect(options)).allowed, true);
      for (const [direction, type] of [['inbound', 'reaction'], ['inbound', 'text'], ['outbound', 'text']]) {
        const message = await activity(direction, type);
        await assertReason('followup_conversation_has_activity');
        await message.destroy();
      }
      const failedAttempt = await activity('outbound', 'text');
      await failedAttempt.update({ status: 'failed' });
      await assertReason('followup_conversation_has_activity');
      await failedAttempt.destroy();
      await patient.update({ telefono_movil: '+34 600 000 002' });
      await assertReason('followup_conversation_changed');
      await patient.update({ telefono_movil: '+' + testPhone });
      const outgoing = await activity('outbound', 'template', { ...scope, recipient: testPhone,
        template_usage: followup.USAGE, template_family_key: followup.TEMPLATE, appointment_timeout: true });
      await sequence.update({ claims: { ...claims, no_response: { ...claims.day_before, execution_id: execution.id, message_id: outgoing.id } } });
      assert.equal((await followup.inspect({ ...options, outgoing })).allowed, true);
      await assertReason('followup_already_claimed', { execution: { ...execution, id: execution.id + 1 } });
      await assertReason('followup_conversation_changed', { outgoing: { ...outgoing.get({ plain: true }), metadata: { ...outgoing.metadata, wabaId: '601' } } });
      const lateReply = await activity('inbound', 'reaction');
      await assertReason('followup_conversation_has_activity', { outgoing });
      await lateReply.destroy();
      await appointment.update({ estado: 'recordatorio_confirmado' });
      await assertReason('followup_appointment_ineligible', { outgoing });
      report.checks.push('exactly five hours, inactivity, historical isolation, queued revalidation, patient and sender scope, duplicate stage, cut and appointment state');

      await db.Usuario.create({ id_usuario: 1 });
      const { applyInactivePublication } = require('../appointment-confirmation-followup-catalog');
      const connection = await require('mysql2/promise').createConnection({
        socketPath: sql.options.dialectOptions.socketPath, user: 'root', database: sql.config.database, dateStrings: true, timezone: 'Z',
      });
      try {
        const initial = await applyInactivePublication(connection, { publish: true });
        assert.equal(initial.clinics, 1);
        assert.equal(initial.active + initial.jobs + initial.executions + initial.meta_instances, 0);
        await catalog.reload();
        assert.equal(catalog.is_generic, true);
        assert.equal(catalog.is_active, false);
        assert.equal(initial.inserted, 2);
        assert.equal((await applyInactivePublication(connection, { publish: true })).inserted, 0);
        assert.equal((await applyInactivePublication(connection)).catalogId, initial.catalogId);
        const registry = await db.AutomationFlowCatalog.findByPk(initial.catalogId);
        assert.equal(registry.is_active, false);
        await db.Clinica.create({ id_clinica: 20 });
        const { loadSource } = require('./fixtures/business_profile_flow_runtime.fixture');
        const defaults = loadSource('automationDefaults.service', { '../../models': db, './queue.service': {},
          './whatsappTemplates.service': {} });
        const scope = { clinicId: 20, catalogFlow: registry, actorUserId: 1 };
        const repeats = await Promise.all([defaults.ensureCatalogTemplateForClinic(scope), defaults.ensureCatalogTemplateForClinic(scope)]);
        assert.deepEqual(repeats.map(result => result.status).sort(), ['created', 'unchanged'], JSON.stringify(repeats));
        const observed = await applyInactivePublication(connection);
        assert.equal(observed.clinics, 2);
        assert.equal(observed.active + observed.jobs + observed.executions + observed.meta_instances, 0);
        const adminCatalog = loadSource('../controllers/automationCatalog.controller', { '../../models': db,
          '../services/automationDefaults.service': defaults }, { ADMIN_USER_IDS: '1' });
        const response = { status(code) { throw Error(`unexpected_http_${code}`); }, json(value) { return value; } };
        const item = await adminCatalog.getCatalogById({ params: { id: observed.catalogId }, userData: { userId: 1 } }, response);
        assert.equal(item.propagated, true);
        assert.equal(item.linked_template.is_active, false);
        assert(item.linked_template.published_at);
        await db.UsuarioClinica.create({ id_usuario: 22, id_clinica: 20, rol_clinica: 'propietario' });
        const copy = await db.AutomationFlowTemplateV2.findOne({ where: { clinic_id: 20 } });
        const readCopy = await require('../../controllers/automationsV2.controller').getTemplateVersion({
          params: { template_ref: copy.public_id, version: 1 }, userData: { userId: 22 },
        }, response);
        assert.equal(readCopy.data.is_active, false);
        assert.equal(readCopy.data.clinic_id, 20);
        assert.equal(readCopy.data.nodes.length, 4);
        report.checks.push('published inactive source and clinic versions open via catalogue and clinic controllers; atomic idempotent distribution and concurrent retries create no jobs or provider templates');
      } finally { await connection.end(); }
    });
  });

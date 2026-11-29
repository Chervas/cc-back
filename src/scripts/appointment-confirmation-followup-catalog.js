'use strict';

// Publish the catalogue metadata in one transaction. The initial release has
// no runnable version and never calls the scheduler or a WhatsApp provider.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const followup = require('../lib/appointment-confirmation-followup');
const { connectOperatorDatabase } = require('../lib/cliniccloud-import/operator-database');

const LOCK = 'cc_appointment_confirmation_followup_catalog';
const CLINIC_PREFIX = `${followup.FAMILY}__clinic_`;

async function applyInactivePublication(connection, { publish = false } = {}) {
  const read = async (statement, params) => (await connection.execute(statement, params))[0];
  const lockRows = publish ? ' FOR UPDATE' : '';
  if (publish) assert.equal((await read('SELECT GET_LOCK(?, 5) AS acquired', [LOCK]))[0].acquired, 1);
  try {
    if (!publish) await connection.query('SET TRANSACTION READ ONLY');
    await connection.beginTransaction();
    const clinics = await read(`SELECT id_clinica, grupoClinicaId FROM Clinicas ORDER BY id_clinica${lockRows}`);
    assert(clinics.length > 0, 'No clinic scopes were found');
    assert.equal((await read('SELECT COUNT(*) AS total FROM Usuarios WHERE id_usuario=1'))[0].total, 1);

    const candidate = followup.catalogDraft();
    const templates = await read(`SELECT id, family_key, locale, name, category, body_text, components, variables, is_generic, is_active
      FROM WhatsappTemplateCatalog WHERE name=? OR (family_key=? AND locale=?)${lockRows}`,
    [candidate.name, candidate.family_key, candidate.locale]);
    assert(templates.length <= 1, 'Conflicting WhatsApp catalogue family');
    const template = templates[0];
    let templateId = template?.id;
    if (template) {
      for (const field of ['family_key', 'locale', 'name', 'category', 'body_text', 'components', 'variables']) {
        assert.deepEqual(template[field], candidate[field], `Unexpected candidate ${field}`);
      }
      assert.equal(template.is_active, 0);
      if (template.is_generic !== Number(candidate.is_generic)) {
        assert(publish && candidate.is_generic && template.is_generic === 0, 'Unexpected WhatsApp template scope');
        const result = await read(`UPDATE WhatsappTemplateCatalog SET is_generic=1, updated_at=UTC_TIMESTAMP()
          WHERE id=? AND is_generic=0 AND is_active=0
            AND NOT EXISTS (SELECT 1 FROM WhatsappTemplateCatalogDisciplines WHERE template_catalog_id=?)
            AND NOT EXISTS (SELECT 1 FROM WhatsappTemplates WHERE catalog_template_id=?)`, [templateId, templateId, templateId]);
        assert.equal(result.affectedRows, 1, 'Only an unsubmitted template without assigned disciplines can be prepared');
      }
    } else if (publish) {
      const result = await read(`INSERT INTO WhatsappTemplateCatalog
        (name,family_key,locale,display_name,category,body_text,variables,components,is_generic,is_active,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,0,UTC_TIMESTAMP(),UTC_TIMESTAMP())`, [candidate.name, candidate.family_key, candidate.locale,
        candidate.display_name, candidate.category, candidate.body_text, JSON.stringify(candidate.variables), JSON.stringify(candidate.components),
        Number(candidate.is_generic)]);
      templateId = result.insertId;
    }
    assert(templateId > 0, 'Missing WhatsApp catalogue candidate');
    const draft = followup.templateDraft(templateId);
    const versions = await read(`SELECT id, template_key, public_id, version, name, description, trigger_type, trigger_config, nodes,
      entry_node_id, clinic_id, group_id, is_system, is_active, published_at FROM AutomationFlowTemplatesV2
      WHERE template_key=? OR public_id=? OR LEFT(template_key,?)=?`,
    [draft.template_key, draft.public_id, CLINIC_PREFIX.length, CLINIC_PREFIX]);
    const scopes = [{ key: draft.template_key, clinicId: null, groupId: null, system: 1 },
      ...clinics.map(clinic => ({ key: CLINIC_PREFIX + clinic.id_clinica, clinicId: clinic.id_clinica,
        groupId: clinic.grupoClinicaId ?? null, system: 0 }))];
    const rows = new Map(versions.map(row => [row.template_key, row]));
    assert.equal(rows.size, versions.length, 'Multiple versions require an explicit review');
    assert(versions.every(row => scopes.some(scope => scope.key === row.template_key)), 'Noncanonical scope collision');
    let inserted = 0;
    for (const scope of scopes) {
      const row = rows.get(scope.key);
      if (row) {
        assert.equal(row.version, 1);
        assert.equal(row.is_active, 0);
        assert.equal(row.is_system, scope.system);
        assert.equal(row.clinic_id, scope.clinicId);
        assert.equal(row.group_id, scope.groupId);
        if (scope.system) assert.equal(row.public_id, draft.public_id);
        for (const field of ['name', 'description', 'trigger_type', 'entry_node_id', 'trigger_config', 'nodes']) {
          assert.deepEqual(row[field], draft[field], `Existing ${scope.key} differs in ${field}`);
        }
        if (row.published_at) continue;
        assert(publish && scope.system, 'Unexpected unpublished clinic copy');
        const result = await read(`UPDATE AutomationFlowTemplatesV2 SET published_at=UTC_TIMESTAMP(), published_by=1, updated_at=UTC_TIMESTAMP()
          WHERE id=? AND is_active=0 AND published_at IS NULL`, [row.id]);
        assert.equal(result.affectedRows, 1);
      } else {
        assert(publish, `Missing flow for scope ${scope.key}`);
        const publicId = scope.system ? draft.public_id : `flw_${randomBytes(8).toString('hex')}`;
        await read(`INSERT INTO AutomationFlowTemplatesV2
          (public_id,template_key,version,engine_version,name,description,trigger_type,trigger_config,is_active,is_system,
           clinic_id,group_id,entry_node_id,nodes,created_by,published_by,published_at,created_at,updated_at)
          VALUES (?,?,1,'v2',?,?,?,?,0,?,?,?,?,?,1,1,UTC_TIMESTAMP(),UTC_TIMESTAMP(),UTC_TIMESTAMP())`,
        [publicId, scope.key, draft.name, draft.description, draft.trigger_type, JSON.stringify(draft.trigger_config),
          scope.system, scope.clinicId, scope.groupId, draft.entry_node_id, JSON.stringify(draft.nodes)]);
        inserted++;
      }
    }

    const [catalog] = await read(`SELECT id,template_key,template_version,is_generic,is_active,is_default_for_trigger,
      last_propagated_template_key,last_propagated_template_version,(last_propagated_at>=updated_at) AS propagated
      FROM AutomationFlowCatalog WHERE name=?${lockRows}`, [followup.FAMILY]);
    let catalogId = catalog?.id;
    if (catalog) {
      assert.equal(catalog.template_key, draft.template_key);
      assert.equal(catalog.template_version, 1);
      assert.equal(catalog.is_generic, 1);
      assert.equal(catalog.is_active, 0);
      assert.equal(catalog.is_default_for_trigger, 0);
      assert.equal(catalog.last_propagated_template_key, draft.template_key);
      assert.equal(catalog.last_propagated_template_version, 1);
      assert.equal(catalog.propagated, 1);
      if (inserted) await read('UPDATE AutomationFlowCatalog SET last_propagated_at=UTC_TIMESTAMP(),updated_at=UTC_TIMESTAMP() WHERE id=?', [catalogId]);
    } else {
      assert(publish, 'Missing automation catalogue entry');
      const steps = draft.nodes.map((node, index) => ({ id: node.id, type: node.type, name: node.id, config: {}, order: index + 1 }));
      const result = await read(`INSERT INTO AutomationFlowCatalog
        (name,display_name,description,trigger_type,steps,template_key,template_version,is_generic,is_active,is_default_for_trigger,
         last_propagated_template_key,last_propagated_template_version,last_propagated_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,1,1,0,0,?,1,UTC_TIMESTAMP(),UTC_TIMESTAMP(),UTC_TIMESTAMP())`,
      [followup.FAMILY, draft.name, draft.description, draft.trigger_type, JSON.stringify(steps), draft.template_key, draft.template_key]);
      catalogId = result.insertId;
    }
    const [effects] = await read(`SELECT
      (SELECT COUNT(*) FROM FlowExecutionsV2 e JOIN AutomationFlowTemplatesV2 t ON t.id=e.template_version_id
        WHERE t.template_key=? OR LEFT(t.template_key,?)=?) AS executions,
      (SELECT COUNT(*) FROM JobRequests j WHERE j.type='appointment_automation_schedule_fire'
        AND LEFT(JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.template_key')),?)=?) AS jobs,
      (SELECT COUNT(*) FROM WhatsappTemplates WHERE catalog_template_id=?) AS meta_instances`,
    [draft.template_key, CLINIC_PREFIX.length, CLINIC_PREFIX, followup.FAMILY.length, followup.FAMILY, templateId]);
    for (const count of Object.values(effects)) assert.equal(count, 0, 'Initial publication encountered operational activity');
    await connection.commit();
    return { catalogId, templateId, source: draft.public_id, clinics: clinics.length, active: 0, inserted, ...effects };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    if (publish) await read('SELECT RELEASE_LOCK(?)', [LOCK]);
  }
}

if (require.main === module) {
  const [mode, target, ...extra] = process.argv.slice(2);
  if (extra.length || !['publish', 'verify'].includes(mode) || !['dev', 'crm'].includes(target)) {
    console.error('Usage: node appointment-confirmation-followup-catalog.js publish|verify dev|crm');
    process.exitCode = 2;
  } else {
    (async () => {
      const connection = await connectOperatorDatabase(target);
      try { console.log(JSON.stringify(await applyInactivePublication(connection, { publish: mode === 'publish' }))); }
      finally { await connection.end(); }
    })().catch(error => { console.error(error.code || error.name, error.message); process.exitCode = 1; });
  }
}

module.exports = { applyInactivePublication };

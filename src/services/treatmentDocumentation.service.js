'use strict';
const { catalogState } = require('../lib/treatment-catalog-contract');
const fail = (status, code, message) => Object.assign(new Error(message), { status, statusCode: status, code });
const positive = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
const plain = row => row?.toJSON ? row.toJSON() : row;
function pagination(query) {
  const page = query.page == null ? 0 : Number(query.page);
  const size = query.page_size == null ? 25 : Number(query.page_size);
  if (!Number.isSafeInteger(page) || page < 0 || page > 10000 || !Number.isSafeInteger(size) || size < 1 || size > 50) throw fail(400, 'invalid_documentation_page', 'Página de documentos no válida.');
  return { page, size };
}
function sorting(query, kind) {
  const columns = kind === 'coverage' ? { name: 'nombre', discipline: 'disciplina' }
    : { title: 'title', version: 'version', status: 'status', updated_at: 'updated_at' };
  const key = query.sort_by || (kind === 'coverage' ? 'name' : 'title');
  const direction = String(query.sort_direction || 'asc').toLowerCase();
  if (!Object.hasOwn(columns, key) || !['asc', 'desc'].includes(direction)) throw fail(400, 'invalid_documentation_sort', 'Orden documental no válido.');
  return [[columns[key], direction.toUpperCase()], [kind === 'coverage' ? 'id_tratamiento' : 'id', 'ASC']];
}
function choice(value, allowed, code) {
  if (value == null || value === '' || value === 'all') return null;
  if (!allowed.includes(value)) throw fail(400, code, 'Filtro documental no válido.');
  return value;
}
const array = value => Array.isArray(value) ? value : [];
function treatmentFilter(query) {
  const value = query.treatment_status || 'active';
  if (!['active', 'draft', 'inactive', 'all'].includes(value)) throw fail(400, 'invalid_documentation_treatment_status', 'Estado de tratamiento no válido.');
  return value;
}
function treatmentAvailability(row) {
  const status = row.clinical_config?.catalog_status;
  return ['draft', 'obsolete'].includes(status) ? status : row.activo ? 'active' : 'inactive';
}
function applyTreatmentFilter(where, value, db) {
  // One server-side predicate before count/pagination. Never expose obsolete
  // treatments as candidates for a new association; no activation is implied.
  const state = db.Sequelize.literal("CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(`Tratamiento`.`clinical_config`, '$.catalog_status')) IN ('draft','obsolete') THEN JSON_UNQUOTE(JSON_EXTRACT(`Tratamiento`.`clinical_config`, '$.catalog_status')) WHEN `Tratamiento`.`activo` = 1 THEN 'active' ELSE 'inactive' END");
  where[db.Sequelize.Op.and].push(db.Sequelize.where(state, value === 'all' ? { [db.Sequelize.Op.ne]: 'obsolete' } : value));
}
function normalizeProtocol(payload, previous = null) {
  const title = String(payload.title ?? previous?.title ?? '').trim();
  const kind = payload.kind ?? previous?.kind ?? 'protocol';
  const status = payload.status ?? previous?.status ?? 'draft';
  const content = String(payload.content ?? previous?.content ?? '').trim();
  const source = String(payload.source ?? previous?.source ?? '').trim() || null;
  const rawIds = payload.treatment_ids ?? previous?.treatment_ids ?? [];
  if (!title || title.length > 200 || content.length > 100000 || (source?.length || 0) > 500) throw fail(400, 'invalid_protocol', 'Revisa título, texto y procedencia del documento.');
  if (!['protocol', 'aftercare'].includes(kind) || !['draft', 'approved', 'archived'].includes(status)) throw fail(400, 'invalid_protocol', 'Tipo o estado documental no válido.');
  if (!Array.isArray(rawIds) || rawIds.length > 500 || rawIds.some(id => !positive(id))) throw fail(400, 'invalid_treatment_ids', 'Tratamientos asociados no válidos.');
  if (status === 'approved' && (!content || !source)) throw fail(400, 'protocol_approval_incomplete', 'Para aprobar, indica contenido y procedencia/referencia clínica.');
  return { title, kind, status, content, source, treatment_ids: [...new Set(rawIds.map(Number))] };
}

function createTreatmentDocumentationService(db = require('../../models')) {
  const { Op } = db.Sequelize;
  const linkedTo = (column, ids) => ids.map(id =>
    db.Sequelize.where(db.Sequelize.fn('JSON_CONTAINS', db.Sequelize.col(column), JSON.stringify(Number(id))), 1));
  const liveAssociations = ids => ({
    [Op.or]: [
      { active_version: { [Op.ne]: null }, status: { [Op.ne]: 'archived' }, [Op.or]: linkedTo('active_treatment_ids', ids) },
      { active_version: null, status: 'approved', [Op.or]: linkedTo('treatment_ids', ids) },
    ],
  });
  const activeVersion = row => row.status === 'archived' ? null : row.active_version || (row.status === 'approved' ? row.version : null);
  const activeIds = row => activeVersion(row) ? row.active_treatment_ids || row.treatment_ids || [] : [];
  async function scope(clinicId, transaction = null) {
    if (!positive(clinicId)) throw fail(400, 'invalid_clinic', 'Selecciona una clínica válida.');
    const clinic = await db.Clinica.findByPk(clinicId, { attributes: ['id_clinica', 'grupoClinicaId'], raw: true, transaction });
    if (!clinic) throw fail(404, 'clinic_not_found', 'Clínica no encontrada.');
    const branches = [{ origen: 'clinica', clinica_id: clinicId }, { origen: 'sistema' }];
    if (clinic.grupoClinicaId) branches.push({ origen: 'grupo', grupo_clinica_id: clinic.grupoClinicaId });
    return { [Op.or]: branches, [Op.and]: [
      db.Sequelize.where(db.Sequelize.fn('JSON_CONTAINS', db.Sequelize.fn('COALESCE', db.Sequelize.col('eliminado_por_clinica'), '[]'), JSON.stringify(Number(clinicId))), 0),
      db.Sequelize.where(db.Sequelize.fn('JSON_CONTAINS', db.Sequelize.fn('COALESCE', db.Sequelize.col('eliminado_por_clinica'), '[]'), JSON.stringify(String(clinicId))), 0),
    ] };
  }
  async function requireSchema(transaction = null) {
    try { await db.TreatmentProtocol.findOne({ attributes: ['id'], raw: true, transaction }); }
    catch (error) {
      if (['ER_NO_SUCH_TABLE', '42P01'].includes(error.original?.code || error.parent?.code)) throw fail(503, 'documentation_schema_pending', 'La biblioteca está pendiente de habilitación técnica. Los consentimientos existentes siguen disponibles.');
      throw error;
    }
  }
  async function validateTreatments(clinicId, ids, transaction) {
    if (!ids.length) return;
    const rows = await db.Tratamiento.findAll({ where: { ...(await scope(clinicId)), id_tratamiento: { [Op.in]: ids } }, attributes: ['id_tratamiento', 'eliminado_por_clinica', 'clinical_config'], transaction, raw: true });
    const allowed = rows.filter(row => !(row.eliminado_por_clinica || []).map(Number).includes(clinicId) && row.clinical_config?.catalog_status !== 'obsolete');
    if (allowed.length !== ids.length) throw fail(403, 'treatment_scope_mismatch', 'Algún tratamiento está obsoleto, oculto o no pertenece al catálogo de esta clínica.');
  }
  async function hydrateProtocols(rows, clinicId) {
    const ids = [...new Set(rows.flatMap(row => plain(row).treatment_ids || []))];
    const treatments = ids.length ? await db.Tratamiento.findAll({ where: { ...(await scope(clinicId)), id_tratamiento: { [Op.in]: ids } }, attributes: ['id_tratamiento', 'nombre'], raw: true }) : [];
    const names = new Map(treatments.map(row => [Number(row.id_tratamiento), row.nombre]));
    return rows.map(row => { const item = plain(row); const treatments = array(item.treatment_ids).map(id => ({ id, name: names.get(Number(id)) || 'Tratamiento no disponible', available: names.has(Number(id)) }));
      return { ...item, treatments, treatment_count: treatments.length, treatments_preview: treatments.slice(0, 3), treatments_more_count: Math.max(0, treatments.length - 3) }; });
  }
  async function startedSnapshot(appointment, query) {
    if (!appointment.care_started_at) return null;
    const event = await db.PatientOperationalEvent.findOne({ where: { patient_id: appointment.paciente_id,
      clinic_id: appointment.clinica_id, event_type: 'appointment_care_changed', source: 'agenda',
      metadata: { appointment_id: Number(appointment.id_cita), action: 'start' } },
      order: [['id', 'DESC']], raw: true });
    if (!event?.metadata?.documentation_snapshot) return null; // Never backfill historical clinical starts.
    const care = await db.AppointmentCareEvent.findOne({ where: { id: event.metadata.care_event_id,
      appointment_id: appointment.id_cita, clinic_id: appointment.clinica_id, action: 'start' }, raw: true });
    const snapshots = require('../lib/appointment-documentation-snapshot');
    const frozen = snapshots.readSnapshot(event.metadata.documentation_snapshot, { appointment, careEvent: care, operationalEvent: event });
    const page = query.page == null ? 0 : Number(query.page), size = query.page_size == null ? 5 : Number(query.page_size);
    if (!Number.isSafeInteger(page) || page < 0 || page > 10000 || !Number.isSafeInteger(size) || size < 1 || size > 10) {
      throw fail(400, 'invalid_documentation_page', 'Página de documentos no válida.');
    }
    const refs = frozen.revisions.slice(page * size, (page + 1) * size);
    const revisions = refs.length ? await db.TreatmentProtocolRevision.findAll({ where: {
      [Op.or]: refs.map(ref => ({ protocol_id: ref.id, version: ref.version })) },
      attributes: ['protocol_id', 'version', 'snapshot'], raw: true }) : [];
    const items = refs.map(ref => snapshots.exactApprovedRevision(revisions.find(row => Number(row.protocol_id) === ref.id
      && Number(row.version) === ref.version), ref, frozen.clinic_id, frozen.treatment_ids)).filter(Boolean);
    return { appointment_id: frozen.appointment_id, clinic_id: frozen.clinic_id,
      treatment_id: frozen.treatment_id || null, treatment_name: frozen.treatment_name || null,
      context_source: 'appointment_start_snapshot', persisted_for_appointment: true,
      captured_at: frozen.started_at, snapshot_sha256: frozen.sha256,
      documentation_status: frozen.treatment_ids.length ? 'available' : 'no_treatment',
      items, draft_count: frozen.draft_count, unavailable_count: refs.length - items.length,
      total: frozen.revisions.length, page, page_size: size, has_more: (page + 1) * size < frozen.revisions.length };
  }
  return {
    // Internal start command only. Caller owns the appointment UPDATE lock and
    // transaction; HTTP input cannot supply a snapshot or an approval. Unlike
    // the contextual list, this captures ALL exact revisions, never five rows.
    async captureForStart({ appointment, transaction, now = new Date() }) {
      const a = plain(appointment), clinicId = positive(a?.clinica_id);
      if (!transaction || !clinicId || !positive(a?.id_cita) || !positive(a?.paciente_id)) {
        throw fail(409, 'appointment_documentation_start_context_required', 'Falta el contexto transaccional de inicio de la cita.');
      }
      const snapshots = require('../lib/appointment-documentation-snapshot');
      let clinicalAppointment = a;
      let clinicalReference = { clinical_context_source: 'appointment', clinical_appointment_id: Number(a.id_cita) };
      const components = require('../lib/appointment-clinical-components');
      if (components.metadata(a)[components.PARENT_KEY]) {
        const linked = await require('./appointmentClinicalComponents.service').getValidatedClinicalComponentParent({
          db, appointment: a, transaction });
        if (!linked || components.metadata(linked.parent)[components.PARENT_KEY]) {
          throw fail(409, 'appointment_documentation_component_unproven', 'Revisa la relación clínica entre esta reserva y su cita principal.');
        }
        clinicalAppointment = plain(linked.parent);
        const receipt = components.metadata(linked.component)[components.PARENT_KEY];
        clinicalReference = { clinical_context_source: 'validated_clinical_component_parent',
          clinical_appointment_id: Number(clinicalAppointment.id_cita),
          clinical_relation_audit_event_id: String(receipt.audit_event_id),
          clinical_relation_receipt_sha256: receipt.receipt_sha256 };
      }
      const base = { appointment_id: Number(a.id_cita), clinic_id: clinicId, patient_id: Number(a.paciente_id),
        schedule_start: snapshots.instant(a.inicio), started_at: snapshots.instant(now), treatment_ids: [],
        treatment_id: positive(clinicalAppointment.tratamiento_id), treatment_name: null, revisions: [], draft_count: 0,
        ...clinicalReference };
      if (!clinicalAppointment.tratamiento_id) return snapshots.sealSnapshot(base);
      let treatmentIds = [Number(clinicalAppointment.tratamiento_id)];
      const programs = require('../lib/program-appointment-context');
      if (programs.hasProgramAppointmentReference(clinicalAppointment)) {
        const purchased = await programs.programAppointmentContext(db, clinicalAppointment, transaction);
        treatmentIds = purchased.treatment_ids;
      }
      if((typeof clinicalAppointment.import_metadata==='string'?JSON.parse(clinicalAppointment.import_metadata):clinicalAppointment.import_metadata)?.dental_plan)treatmentIds=(await require('../lib/dental-appointment-context').dentalAppointmentContext(db,clinicalAppointment,transaction)).treatment_ids;
      if (!Array.isArray(treatmentIds) || !treatmentIds.length || treatmentIds.some(id => !positive(id))
        || new Set(treatmentIds.map(Number)).size !== treatmentIds.length) {
        throw fail(409, 'appointment_documentation_treatments_unproven', 'No se puede verificar la composición clínica de esta cita.');
      }
      treatmentIds = treatmentIds.map(Number).sort((a, b) => a - b);
      // Physical steps, machines and human-readable labels never add clinical
      // treatments. Purchased session IDs are checked by the canonical loader.
      const treatments = await db.Tratamiento.findAll({ where: { ...(await scope(clinicId, transaction)),
        id_tratamiento: { [Op.in]: [...new Set([...treatmentIds, Number(clinicalAppointment.tratamiento_id)])] } },
        attributes: ['id_tratamiento', 'nombre'], raw: true, transaction, lock: transaction.LOCK.SHARE,
        order: [['id_tratamiento', 'ASC']] });
      if (new Set(treatments.map(row => Number(row.id_tratamiento))).size !== new Set([...treatmentIds, Number(clinicalAppointment.tratamiento_id)]).size) {
        throw fail(409, 'appointment_documentation_treatment_unavailable', 'No se puede verificar el tratamiento de esta cita en su clínica.');
      }
      await requireSchema(transaction);
      const documentScope = { clinic_id: clinicId, kind: { [Op.in]: ['protocol', 'aftercare'] } };
      const protocols = await db.TreatmentProtocol.findAll({ where: { ...documentScope, ...liveAssociations(treatmentIds) },
        attributes: ['id', 'version', 'status', 'active_version'], order: [['id', 'ASC']], raw: true, transaction, lock: transaction.LOCK.SHARE });
      const approved = protocols.map(row => ({ id: row.id, version: activeVersion(row) }));
      const draftCount = await db.TreatmentProtocol.count({ where: { ...documentScope, status: 'draft',
        [Op.or]: linkedTo('treatment_ids', treatmentIds) }, transaction });
      const revisions = approved.length ? await db.TreatmentProtocolRevision.findAll({ where: {
        [Op.or]: approved.map(row => ({ protocol_id: row.id, version: row.version })) },
        attributes: ['protocol_id', 'version', 'snapshot'], order: [['protocol_id', 'ASC'], ['version', 'ASC']],
        raw: true, transaction, lock: transaction.LOCK.SHARE }) : [];
      const refs = approved.map(ref => {
        const revision = revisions.find(row => Number(row.protocol_id) === Number(ref.id) && Number(row.version) === Number(ref.version));
        if (!snapshots.exactApprovedRevision(revision, ref, clinicId, treatmentIds)) {
          throw fail(409, 'appointment_documentation_revision_unavailable', 'No se puede verificar una versión aprobada del protocolo. Revísala antes de iniciar la cita.');
        }
        return { id: Number(ref.id), version: Number(ref.version), snapshot_sha256: snapshots.digest(revision.snapshot) };
      });
      return snapshots.sealSnapshot({ ...base, treatment_ids: treatmentIds,
        treatment_name: treatments.find(row => Number(row.id_tratamiento) === Number(clinicalAppointment.tratamiento_id)).nombre,
        revisions: refs, draft_count: draftCount });
    },
    async forAppointment({ clinicId, appointmentId, query = {} }) {
      if (!/^[1-9]\d*$/.test(String(appointmentId)) || !positive(appointmentId) || !positive(clinicId)) throw fail(400, 'invalid_appointment_context', 'Selecciona una cita y clínica válidas.');
      clinicId = Number(clinicId);
      const appointment = await db.CitaPaciente.findOne({
        where: { id_cita: Number(appointmentId), clinica_id: clinicId },
        attributes: ['id_cita', 'clinica_id', 'paciente_id', 'tratamiento_id', 'voucher_id', 'source_system', 'import_metadata',
          'care_started_at', 'care_schedule_start', 'care_started_by'], raw: true,
      });
      if (!appointment) throw fail(404, 'appointment_not_found', 'Cita no encontrada en esta clínica.');
      const patient = await db.Paciente.findByPk(appointment.paciente_id, { attributes: ['id_paciente', 'clinica_id'], raw: true });
      const patientLinked = patient && (Number(patient.clinica_id) === clinicId || await db.PacienteClinica.findOne({
        where: { paciente_id: appointment.paciente_id, clinica_id: clinicId }, attributes: ['id'], raw: true,
      }));
      if (!patientLinked) throw fail(404, 'appointment_not_found', 'Cita no encontrada en esta clínica.');
      const frozen = await startedSnapshot(appointment, query);
      if (frozen) return frozen;
      const base = {
        appointment_id: Number(appointment.id_cita), clinic_id: clinicId,
        treatment_id: appointment.tratamiento_id ? Number(appointment.tratamiento_id) : null,
        treatment_name: null, context_source: 'current_approved_catalog', persisted_for_appointment: false,
        items: [], draft_count: 0, unavailable_count: 0, total: 0, page: 0, page_size: 5, has_more: false,
      };
      if (!appointment.tratamiento_id) return { ...base, documentation_status: 'no_treatment' };
      let treatmentIds = [Number(appointment.tratamiento_id)];
      if (require('../lib/program-appointment-context').hasProgramAppointmentReference(appointment)) {
        const frozen = await require('../lib/program-appointment-context').programAppointmentContext(db, appointment);
        treatmentIds = frozen.treatment_ids;
        const allowed = await db.Tratamiento.findAll({ where: { ...(await scope(clinicId)), id_tratamiento: { [Op.in]: treatmentIds } }, attributes: ['id_tratamiento'], raw: true });
        if (allowed.length !== treatmentIds.length) return { ...base, documentation_status: 'treatment_unavailable' };
      }
      if((typeof appointment.import_metadata==='string'?JSON.parse(appointment.import_metadata):appointment.import_metadata)?.dental_plan){
        treatmentIds=(await require('../lib/dental-appointment-context').dentalAppointmentContext(db,appointment)).treatment_ids;
        const allowed=await db.Tratamiento.findAll({where:{...(await scope(clinicId)),id_tratamiento:{[Op.in]:treatmentIds}},attributes:['id_tratamiento'],raw:true});
        if(allowed.length!==treatmentIds.length)return{...base,documentation_status:'treatment_unavailable'};
      }
      const treatment = await db.Tratamiento.findOne({
        where: { ...(await scope(clinicId)), id_tratamiento: appointment.tratamiento_id },
        attributes: ['id_tratamiento', 'nombre'], raw: true,
      });
      if (!treatment) return { ...base, documentation_status: 'treatment_unavailable' };
      await requireSchema();
      const page = query.page == null ? 0 : Number(query.page);
      const pageSize = query.page_size == null ? 5 : Number(query.page_size);
      if (!Number.isSafeInteger(page) || page < 0 || page > 10000 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 10) throw fail(400, 'invalid_documentation_page', 'Página de documentos no válida.');
      const where = { clinic_id: clinicId, kind: { [Op.in]: ['protocol', 'aftercare'] } };
      const [{ rows: current, count }, draftCount] = await Promise.all([
        db.TreatmentProtocol.findAndCountAll({ where: { ...where, ...liveAssociations(treatmentIds) },
          attributes: ['id', 'version', 'status', 'active_version'], order: [['id', 'ASC']], limit: pageSize, offset: page * pageSize, raw: true }),
        db.TreatmentProtocol.count({ where: { ...where, status: 'draft', [Op.or]: linkedTo('treatment_ids', treatmentIds) } }),
      ]);
      const rows = current.map(row => ({ id: row.id, version: activeVersion(row) }));
      const revisions = rows.length ? await db.TreatmentProtocolRevision.findAll({
        where: { [Op.or]: rows.map(row => ({ protocol_id: row.id, version: row.version })) }, attributes: ['protocol_id', 'version', 'snapshot'], raw: true,
      }) : [];
      const indexed = new Map(revisions.map(revision => [`${revision.protocol_id}:${revision.version}`, revision.snapshot]));
      let unavailable = 0;
      const items = rows.map(row => {
        const snapshot = indexed.get(`${row.id}:${row.version}`);
        // Do not fall back to mutable/current text or a draft when the exact approval snapshot is missing.
        if (!snapshot || Number(snapshot.id) !== Number(row.id) || Number(snapshot.clinic_id) !== clinicId
          || Number(snapshot.version) !== Number(row.version) || snapshot.status !== 'approved'
          || !Array.isArray(snapshot.treatment_ids) || !snapshot.treatment_ids.map(Number).some(id => treatmentIds.includes(id))
          || !['protocol', 'aftercare'].includes(snapshot.kind) || typeof snapshot.content !== 'string' || !snapshot.content.trim()
          || !snapshot.approved_by || !snapshot.approved_at) {
          unavailable++;
          return null;
        }
        return { id: Number(row.id), version: Number(row.version), kind: snapshot.kind, title: snapshot.title,
          content: snapshot.content, source: snapshot.source || null, approved_at: snapshot.approved_at, status: 'approved' };
      }).filter(Boolean);
      return { ...base, documentation_status: 'available', treatment_name: treatment.nombre, items,
        draft_count: Number(draftCount), unavailable_count: unavailable, total: Number(count), page, page_size: pageSize,
        has_more: (page + 1) * pageSize < Number(count) };
    },
    async options({ clinicId, query = {} }) {
      const filter = treatmentFilter(query);
      const where = { ...(await scope(clinicId)) };
      applyTreatmentFilter(where, filter, db);
      if (query.q) where.nombre = { [Op.like]: `%${String(query.q).slice(0, 120)}%` };
      const rows = await db.Tratamiento.findAll({ where, attributes: ['id_tratamiento', 'nombre', 'activo', 'clinical_config'], limit: 50, order: [['nombre', 'ASC'], ['id_tratamiento', 'ASC']], raw: true });
      return { items: rows.map(row => ({ id: row.id_tratamiento, name: row.nombre, availability: treatmentAvailability(row) })) };
    },
    async coverage({ clinicId, query = {} }) {
      const { page, size } = pagination(query);
      const order = sorting(query, 'coverage');
      const missing = choice(query.missing, ['clinical_consent', 'protocol', 'aftercare'], 'invalid_documentation_filter');
      const filter = treatmentFilter(query);
      const where = { ...(await scope(clinicId)) };
      applyTreatmentFilter(where, filter, db);
      if (query.q) where.nombre = { [Op.like]: `%${String(query.q).slice(0, 120)}%` };
      if (missing === 'clinical_consent') {
        // Both scope IDs are validated integers; every SQL identifier is static.
        // Filter BEFORE count/pagination, not only within the visible page.
        const id = Number(clinicId);
        where[Op.and].push(db.Sequelize.literal(`NOT EXISTS (SELECT 1 FROM TreatmentConsentRequirements r WHERE r.tratamiento_id = Tratamiento.id_tratamiento AND (r.clinica_id = ${id} OR r.clinica_id IS NULL) AND ((r.clinic_template_id IS NOT NULL AND EXISTS (SELECT 1 FROM ClinicConsentTemplates c WHERE c.id = r.clinic_template_id AND c.clinic_id = ${id} AND c.purpose = 'clinical' AND c.status = 'active')) OR (r.clinic_template_id IS NULL AND EXISTS (SELECT 1 FROM ConsentTemplateCatalogs c WHERE c.id = r.catalog_template_id AND c.purpose = 'clinical' AND c.status = 'active'))))`));
      } else if (missing) {
        await requireSchema();
        where[Op.and].push(db.Sequelize.literal(`NOT EXISTS (SELECT 1 FROM TreatmentProtocols p WHERE p.clinic_id = ${Number(clinicId)} AND p.kind = '${missing}' AND p.status <> 'archived' AND (JSON_CONTAINS(p.treatment_ids, JSON_ARRAY(Tratamiento.id_tratamiento)) OR JSON_CONTAINS(p.active_treatment_ids, JSON_ARRAY(Tratamiento.id_tratamiento))))`));
      }
      const { rows, count } = await db.Tratamiento.findAndCountAll({ where, attributes: ['id_tratamiento', 'nombre', 'disciplina', 'clinical_config', 'activo'], order, limit: size, offset: page * size, raw: true });
      const ids = rows.map(row => row.id_tratamiento);
      const requirements = ids.length ? await db.TreatmentConsentRequirement.findAll({ where: { tratamiento_id: { [Op.in]: ids }, [Op.or]: [{ clinica_id: clinicId }, { clinica_id: null }] }, order: [['sort_order', 'ASC']], raw: true }) : [];
      const clinicTemplateIds = [...new Set(requirements.map(r => r.clinic_template_id).filter(Boolean))];
      const catalogTemplateIds = [...new Set(requirements.filter(r => !r.clinic_template_id).map(r => r.catalog_template_id).filter(Boolean))];
      const [clinicTemplates, catalogTemplates] = await Promise.all([
        clinicTemplateIds.length ? db.ClinicConsentTemplate.findAll({ where: { id: { [Op.in]: clinicTemplateIds }, clinic_id: clinicId }, attributes: ['id', 'name', 'purpose', 'status'], raw: true }) : [],
        catalogTemplateIds.length ? db.ConsentTemplateCatalog.findAll({ where: { id: { [Op.in]: catalogTemplateIds } }, attributes: ['id', 'name', 'purpose', 'status'], raw: true }) : [],
      ]);
      const clinicConsentById = new Map(clinicTemplates.map(row => [Number(row.id), row]));
      const catalogConsentById = new Map(catalogTemplates.map(row => [Number(row.id), row]));
      let protocols = [], protocolsAvailable = true;
      try { protocols = ids.length ? await db.TreatmentProtocol.findAll({ where: { clinic_id: clinicId, status: { [Op.ne]: 'archived' },
        [Op.or]: [...linkedTo('treatment_ids', ids), ...linkedTo('active_treatment_ids', ids)],
      }, attributes: ['id', 'title', 'kind', 'status', 'version', 'treatment_ids', 'active_version', 'active_treatment_ids'], raw: true }) : []; }
      catch (error) { if (['ER_NO_SUCH_TABLE', '42P01'].includes(error.original?.code || error.parent?.code)) protocolsAvailable = false; else throw error; }
      const items = rows.map(row => {
        const consents = requirements.filter(req => Number(req.tratamiento_id) === Number(row.id_tratamiento)).map(req => {
          const template = req.clinic_template_id ? clinicConsentById.get(Number(req.clinic_template_id)) : catalogConsentById.get(Number(req.catalog_template_id));
          if (!template) return null;
          return { id: template.id, name: template.name, purpose: template.purpose, status: template.status, source: req.clinic_template_id ? 'clinic' : 'catalog', required: req.required, blocking_policy: req.blocking_policy };
        }).filter(Boolean);
        const linked = protocols.flatMap(doc => {
          const treatmentId = Number(row.id_tratamiento);
          const used = activeIds(doc).map(Number).includes(treatmentId);
          if (!used && !(doc.treatment_ids || []).map(Number).includes(treatmentId)) return [];
          const { treatment_ids, active_treatment_ids, ...metadata } = doc;
          return [{ ...metadata, active_version: used ? activeVersion(doc) : null }];
        });
        const protocolDocs = linked.filter(p => p.kind === 'protocol'), aftercare = linked.filter(p => p.kind === 'aftercare');
        return { id: row.id_tratamiento, name: row.nombre, discipline: row.disciplina, ...catalogState(row), availability: treatmentAvailability(row), consents,
          has_active_clinical_consent: consents.some(c => c.purpose === 'clinical' && c.status === 'active'),
          protocols: protocolDocs, aftercare, consents_preview: consents.slice(0, 3), consents_more_count: Math.max(0, consents.length - 3),
          protocols_preview: protocolDocs.slice(0, 3), protocols_more_count: Math.max(0, protocolDocs.length - 3),
          aftercare_preview: aftercare.slice(0, 3), aftercare_more_count: Math.max(0, aftercare.length - 3) };
      });
      return { items, page, page_size: size, total: count, protocols_available: protocolsAvailable, scope_note: 'Asociaciones explícitas al tratamiento; no acredita la firma del paciente ni sustituye la evaluación de requisitos al citar.' };
    },
    async list({ clinicId, query = {} }) {
      const { page, size } = pagination(query);
      const order = sorting(query, 'library');
      const status = choice(query.status, ['draft', 'approved', 'archived'], 'invalid_documentation_status');
      const assignment = choice(query.assignment, ['assigned', 'unassigned'], 'invalid_documentation_assignment');
      const kind = choice(query.kind, ['protocol', 'aftercare'], 'invalid_documentation_kind');
      await requireSchema();
      const where = { clinic_id: clinicId };
      if (kind) where.kind = kind;
      if (status) where.status = status;
      if (assignment) where[Op.and] = [db.Sequelize.where(db.Sequelize.fn('JSON_LENGTH', db.Sequelize.col('treatment_ids')), assignment === 'unassigned' ? 0 : { [Op.gt]: 0 })];
      if (query.q) where.title = { [Op.like]: `%${String(query.q).slice(0, 120)}%` };
      const { rows, count } = await db.TreatmentProtocol.findAndCountAll({ where, attributes: { exclude: ['content'] }, order, limit: size, offset: page * size });
      return { items: await hydrateProtocols(rows, clinicId), page, page_size: size, total: count };
    },
    async get({ clinicId, id, version }) {
      await requireSchema();
      const item = await db.TreatmentProtocol.findOne({ where: { id, clinic_id: clinicId } });
      if (!item) throw fail(404, 'protocol_not_found', 'Documento no encontrado.');
      if (version != null) {
        const revision = await db.TreatmentProtocolRevision.findOne({ where: { protocol_id: item.id, version: positive(version) || -1 } });
        if (!revision) throw fail(404, 'revision_not_found', 'Versión no encontrada.');
        return { item: (await hydrateProtocols([revision.snapshot], clinicId))[0] };
      }
      return { item: (await hydrateProtocols([item], clinicId))[0] };
    },
    async history({ clinicId, id, query }) {
      await requireSchema();
      const item = await db.TreatmentProtocol.findOne({ where: { id, clinic_id: clinicId },
        attributes: ['id', 'version', 'status', 'active_version'] });
      if (!item) throw fail(404, 'protocol_not_found', 'Documento no encontrado.');
      const { page, size } = pagination(query);
      const { rows, count } = await db.TreatmentProtocolRevision.findAndCountAll({
        where: { protocol_id: item.id },
        attributes: ['version', 'actor_id', 'created_at',
          [db.Sequelize.literal("JSON_UNQUOTE(JSON_EXTRACT(`snapshot`, '$.status'))"), 'status']],
        order: [['version', 'DESC']], limit: size, offset: page * size, raw: true,
      });
      return { active_version: activeVersion(item), version: item.version, items: rows, total: count, page, page_size: size };
    },
    async save({ clinicId, actorId, id = null, payload, transaction: externalTransaction = null, importedSource = null }) {
      if (actorId == null) {
        const validSystemImport = !id && positive(clinicId) && externalTransaction && importedSource?.actor_kind === 'system_import'
          && importedSource.source_system === 'cliniccloud' && /^[a-f0-9]{64}$/.test(importedSource.source_sha256 || '')
          && typeof payload?.source === 'string' && ['manual-corporal', 'manual-facial', 'manual-capilar', 'manual-obesidad'].some(kind =>
            payload.source.startsWith(`cliniccloud:${kind}:sha256:${importedSource.source_sha256};`))
          && payload?.kind === 'protocol' && payload?.status === 'draft'
          && Array.isArray(payload?.treatment_ids) && payload.treatment_ids.length === 0;
        if (!validSystemImport) throw fail(400, 'protocol_import_actor_required', 'La importación técnica necesita procedencia verificable y un borrador sin asociaciones.');
      }
      await requireSchema();
      const persist = async transaction => {
        const previous = id ? await db.TreatmentProtocol.findOne({ where: { id, clinic_id: clinicId }, transaction, lock: transaction.LOCK.UPDATE }) : null;
        if (id && !previous) throw fail(404, 'protocol_not_found', 'Documento no encontrado.');
        if (previous && Number(payload.expected_version) !== Number(previous.version)) throw fail(409, 'protocol_version_conflict', 'El documento ha cambiado. Recárgalo antes de guardar.');
        const normalized = normalizeProtocol(payload, previous);
        if (previous && normalized.kind !== previous.kind) throw fail(422, 'protocol_kind_immutable', 'Crea otro documento para cambiar su tipo.');
        await validateTreatments(clinicId, normalized.treatment_ids, transaction);
        // Any substantive edit of an approved document becomes a new draft, never silently approved.
        const changed = previous && ['title', 'kind', 'content', 'source'].some(key => normalized[key] !== previous[key]);
        if (changed && previous.status === 'approved' && normalized.status === 'approved') normalized.status = 'draft';
        const version = previous ? previous.version + 1 : 1;
        const active_version = normalized.status === 'approved' ? version : normalized.status === 'draft' && previous ? activeVersion(previous) : null;
        const active_treatment_ids = normalized.status === 'approved' ? normalized.treatment_ids : active_version ? activeIds(previous) : null;
        const values = { ...normalized, clinic_id: clinicId, version, active_version, active_treatment_ids, updated_by: actorId,
          approved_by: normalized.status === 'approved' ? actorId : null, approved_at: normalized.status === 'approved' ? new Date() : null };
        const item = previous ? await previous.update(values, { transaction }) : await db.TreatmentProtocol.create({ ...values, created_by: actorId }, { transaction });
        await db.TreatmentProtocolRevision.create({ protocol_id: item.id, version: item.version, snapshot: plain(item), actor_id: actorId }, { transaction });
        return { item: (await hydrateProtocols([item], clinicId))[0] };
      };
      // Internal commands may supply their existing transaction. HTTP routes pass
      // only the authenticated context/id/payload, never a client transaction.
      return externalTransaction ? persist(externalTransaction) : db.sequelize.transaction(persist);
    },
  };
}
module.exports = { createTreatmentDocumentationService, normalizeProtocol, pagination, sorting, fail };

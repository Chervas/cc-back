const asyncHandler = require('express-async-handler');
const { createHash } = require('node:crypto');
const db = require('../../models');
const { withCalendarMutation, sendCalendarMutationError } = require('../services/appointmentCalendarMutation.service');
const withInstallationCalendarMutation = (installationId, mutate) => withCalendarMutation({ db, installationId, mutate });
const { Op } = db.Sequelize;
const {
  assertUserCanAccessFeature,
  getAccessibleClinicIdsForFeature,
} = require('../lib/access-policy');
const ACTIVE_APPOINTMENT_WHERE = { estado: { [Op.ne]: 'cancelada' } };
const { normalizeInstallationProfessionals, installationAllowsStaff } = require('../lib/installation-professionals');
const { normalizeInstallationOverlap: overlapSettings } = require('../lib/installation-overlap');
const { normalizeInstallationIcon } = require('../lib/installation-icons');
const { agendaClinicIds, agendaInstallationAliases } = require('../lib/agenda-read-scope');
const { normalizeSharingRequest, createInstallationPhysicalSharingService, installationSharingListMetadata } = require('../services/installationPhysicalSharing.service');
const { filterPersonalBlocksForClinic } = require('../lib/personal-block-scope');
const { buildDoctorBloqueoRowsForDate, resolveClinicTimezone, formatDateLocal } = require('../lib/availability-calendar');
const { addDays } = require('../lib/personal-schedule-recurring');

async function personalDoctorBlockRows({ doctorId, clinicId, start, end, timeZone, link }) {
  const definitions = await db.DoctorBloqueo.findAll({ where: { doctor_id: doctorId, [Op.or]: [
    { recurrente: 'none', fecha_inicio: { [Op.lt]: end }, fecha_fin: { [Op.gt]: start } },
    { recurrente: null, fecha_inicio: { [Op.lt]: end }, fecha_fin: { [Op.gt]: start } },
    { recurrente: { [Op.in]: ['daily', 'weekly', 'monthly'] }, fecha_inicio: { [Op.lt]: end } },
  ] }, include: [{ model: db.DoctorBloqueoExcepcion, as: 'excepciones' }] });
  const scoped = await filterPersonalBlocksForClinic({ db, definitions, clinicId, links: link ? [link] : null });
  const rows = [], last = formatDateLocal(end, timeZone);
  for (let date = formatDateLocal(start, timeZone), count = 0; date <= last; date = addDays(date, 1)) {
    if (++count > 368) throw Object.assign(Error('Rango de disponibilidad inválido'), { statusCode: 400 });
    rows.push(...buildDoctorBloqueoRowsForDate(scoped, date, timeZone)
      .filter(row => new Date(row.fecha_inicio) < end && new Date(row.fecha_fin) > start));
  }
  return rows;
}

const physicalSharing = req => createInstallationPhysicalSharingService({ db,
  authorize: (feature, clinicId) => assertClinicFeature(req, feature, clinicId) });

function sendSharingError(error, res) {
  if (!/^installation_sharing_/.test(error?.code || '')) return false;
  res.status(error.statusCode || error.status || 409).json({ message: error.message, code: error.code,
    details: error.details || null, can_force: false });
  return true;
}

function validateSharingMainFields(body, clinicId) {
  if (!body.physical_sharing) return;
  const sharing = normalizeSharingRequest(body.physical_sharing);
  const member = sharing.memberships.find(row => row.clinic_id === Number(clinicId));
  if (body.activo === false || body.activo === 0) {
    const error = new Error('Para desactivar esta ficha usa su configuración individual; conserva la clínica principal al compartir.');
    error.status = 400; error.code = 'installation_sharing_invalid'; throw error;
  }
  if (body.profesionales_permitidos !== undefined && member) {
    const ids = normalizeInstallationProfessionals(body.profesionales_permitidos);
    const sharingIds = normalizeInstallationProfessionals(member.professional_ids);
    if (JSON.stringify(ids) !== JSON.stringify(member.professional_mode === 'all' ? [] : sharingIds)) {
      const error = new Error('La selección de profesionales de esta clínica debe coincidir con su configuración compartida.');
      error.status = 400; error.code = 'installation_sharing_invalid'; throw error;
    }
  }
}

async function validateProfessionals(value, clinicId, transaction) {
  const ids = normalizeInstallationProfessionals(value);
  if (ids.length) {
    const staff = await db.DoctorClinica.findAll({ where: { clinica_id: clinicId, activo: true,
      recibe_citas: true, doctor_id: { [Op.in]: ids } }, attributes: ['doctor_id'], transaction });
    if (new Set(staff.map(row => Number(row.doctor_id))).size !== ids.length) {
      const error = new Error('Solo puedes seleccionar profesionales activos que reciben citas en esta clínica.');
      error.status = 400; error.code = 'installation_professionals_invalid'; throw error;
    }
  }
  return ids;
}

function sendProfessionalError(error, res) {
  if (!['installation_professionals_invalid', 'installation_overlap_invalid', 'installation_icon_invalid'].includes(error.code)) return false;
  res.status(400).json({ message: error.message, code: error.code }); return true;
}

const parseBool = (v) => v === true || v === 'true' || v === '1';
const dayIndex = (date) => new Date(date).getDay();
const toTime = (d) => d.toTimeString().slice(0,5);
const toInt = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const overlap = (startA, endA, startB, endB) => {
  return startA < endB && startB < endA;
};

const HORARIO_KEYS = ['domingo','lunes','martes','miercoles','jueves','viernes','sabado'];
const INSTALLATION_TYPES = new Set(['box', 'quirofano', 'sala', 'consulta', 'laboratorio', 'sala_pruebas', 'sala_polivalente', 'otro']);

const normalizeInstallationType = (value, fallback = 'box') => {
  const raw = String(value ?? fallback).trim();
  return INSTALLATION_TYPES.has(raw) ? raw : null;
};

async function assertClinicFeature(req, featureKey, clinicId) {
  const actorId = Number(req.userData?.userId);
  const normalizedClinicId = Number(clinicId);
  if (!Number.isFinite(actorId)) {
    const error = new Error('auth_failed');
    error.status = 401;
    throw error;
  }
  if (!Number.isFinite(normalizedClinicId)) {
    const error = new Error('clinic_id_required');
    error.status = 400;
    throw error;
  }
  await assertUserCanAccessFeature({ actorId, featureKey, clinicId: normalizedClinicId });
}

async function accessibleClinicScope(req, featureKey, requestedClinicIds = null) {
  const actorId = Number(req.userData?.userId);
  if (!Number.isFinite(actorId)) {
    const error = new Error('auth_failed');
    error.status = 401;
    throw error;
  }
  const requested = requestedClinicIds === null
    ? null
    : Array.from(new Set((Array.isArray(requestedClinicIds) ? requestedClinicIds : [requestedClinicIds])
      .map((value) => Number.parseInt(String(value), 10))
      .filter((value) => Number.isInteger(value) && value > 0)));
  const allowed = await getAccessibleClinicIdsForFeature({
    actorId,
    featureKey,
    clinicIds: requested,
  });
  if ((requested && allowed.length !== requested.length) || !allowed.length) {
    const error = new Error('access_policy_forbidden');
    error.status = 403;
    error.details = { feature_key: featureKey, clinic_ids: requested || [] };
    throw error;
  }
  return allowed;
}

function sendInstallationAccessError(error, res) {
  if (error.status === 401 || error.message === 'auth_failed') {
    return res.status(401).json({ message: 'Auth failed!' });
  }
  if (error.status === 403 || error.message === 'access_policy_forbidden') {
    return res.status(403).json({
      message: 'No tienes permiso para gestionar instalaciones en esta clínica',
      details: error.details || null,
    });
  }
  if (error.status === 400 && error.message === 'clinic_id_required') {
    return res.status(400).json({ message: 'clinica_id requerido' });
  }
  return null;
}

async function installationOr404(req, res, id, featureKey) {
  const item = await db.Instalacion.findByPk(id);
  if (!item) {
    res.status(404).json({ message: 'Instalación no encontrada' });
    return null;
  }
  try {
    await assertClinicFeature(req, featureKey, item.clinica_id);
    return item;
  } catch (error) {
    const handled = sendInstallationAccessError(error, res);
    if (handled) return null;
    throw error;
  }
}

const buildHorarioRowsFromBody = (instalacionId, body) => {
  if (!body) return [];
  // Soportar `horarios` (array) o `horario` (objeto semanal)
  if (Array.isArray(body.horarios)) {
    return body.horarios
      .filter((h) => h && h.dia_semana !== undefined)
      .map((h) => ({
        instalacion_id: instalacionId,
        dia_semana: Number(h.dia_semana),
        activo: Boolean(h.activo),
        hora_inicio: h.hora_inicio || '09:00',
        hora_fin: h.hora_fin || '20:00',
      }));
  }
  if (body.horario && typeof body.horario === 'object') {
    const horario = body.horario;
    return HORARIO_KEYS.map((key, idx) => {
      const dia = horario[key] || {};
      return {
        instalacion_id: instalacionId,
        dia_semana: idx,
        activo: Boolean(dia.activo),
        hora_inicio: dia.inicio || '09:00',
        hora_fin: dia.fin || '20:00',
      };
    });
  }
  return [];
};

exports.list = asyncHandler(async (req, res) => {
  const { clinica_id, group_id, all, activa } = req.query;
  let requestedClinicIds;
  try { requestedClinicIds = agendaClinicIds(clinica_id); }
  catch { return res.status(400).json({ message: 'La clínica o el grupo indicado no es válido.', code: 'clinic_scope_invalid' }); }
  if (!requestedClinicIds && group_id) {
    const groupClinics = await db.Clinica.findAll({
      where: { grupoClinicaId: group_id },
      attributes: ['id_clinica'],
      raw: true,
    });
    requestedClinicIds = groupClinics.map((clinic) => clinic.id_clinica);
  }
  let allowedClinicIds;
  try {
    allowedClinicIds = await accessibleClinicScope(req, 'clinic.settings.view', requestedClinicIds);
  } catch (error) {
    const handled = sendInstallationAccessError(error, res);
    if (handled) return;
    throw error;
  }
  const where = {
    clinica_id: allowedClinicIds.length === 1 ? allowedClinicIds[0] : { [Op.in]: allowedClinicIds },
  };
  if (activa !== undefined) where.activo = parseBool(activa);
  const include = [];
  if (group_id) {
    include.push({ model: db.Clinica, as: 'clinica', where: { grupoClinicaId: group_id }, attributes: ['id_clinica','nombre_clinica','grupoClinicaId'] });
  } else {
    include.push({ model: db.Clinica, as: 'clinica', attributes: ['id_clinica','nombre_clinica','grupoClinicaId'] });
  }

  include.push({ model: db.InstalacionHorario, as: 'horarios' });
  include.push({ model: db.InstalacionBloqueo, as: 'bloqueos' });

  const items = await db.Instalacion.findAll({ where, include, order: [['orden_visualizacion','ASC'], ['id','ASC']] });
  // Stable display evidence, even when a calendar day has no appointments.
  // One batch; aliases cannot expose rooms outside this authorized response.
  const roomIds = items.map(item => Number(item.id));
  const aliasRows = db.InstallationPhysicalAlias && roomIds.length ? await db.InstallationPhysicalAlias.findAll({
    where: { [Op.or]: [{ installation_id: { [Op.in]: roomIds } }, { canonical_installation_id: { [Op.in]: roomIds } }] }, raw: true,
  }) : [];
  // Configuration lists include disabled members as part of the same physical
  // row. Calendar readers already request activa=true in the SQL scope.
  const aliases = agendaInstallationAliases(aliasRows, roomIds);
  // The configuration column can name peer clinics only after a separate
  // settings.view grant. Selecting one clinic does not grant group visibility.
  const sharingVisibleClinicIds = await accessibleClinicScope(req, 'clinic.settings.view');
  const sharingClinics = await installationSharingListMetadata({ db, items, aliases: aliasRows,
    accessibleClinicIds: sharingVisibleClinicIds });
  const physicalKey = id => {
    const link = aliasRows.find(row => Number(row.installation_id) === id || Number(row.canonical_installation_id) === id);
    // Opaque navigation anchor: identifies the same room across clinic scopes
    // without returning any foreign room/clinic IDs in a single-clinic reader.
    return link && Number(link.group_id) > 0 && Number(link.canonical_installation_id) > 0
      ? 'physical:' + createHash('sha256').update(`${link.group_id}:${link.canonical_installation_id}`).digest('hex').slice(0, 24)
      : `installation:${id}`;
  };
  res.json(items.map(item => ({ ...item.toJSON(), agenda_physical_alias_ids: aliases[item.id] || [Number(item.id)],
    agenda_physical_room_key: physicalKey(Number(item.id)), physical_sharing_clinics: sharingClinics[item.id] || [] })));
});

exports.getSharingContext = asyncHandler(async (req, res) => {
  try {
    const rawId = req.params.id || req.query.clinica_id;
    if (typeof rawId !== 'string' || !/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(Number(rawId))) {
      return res.status(400).json({ message: 'La clínica o la instalación indicada no es válida.', code: 'installation_sharing_invalid' });
    }
    const installationId = req.params.id ? Number(req.params.id) : null;
    const clinicId = req.params.id ? null : Number(req.query.clinica_id);
    const result = await physicalSharing(req).context({ installationId, clinicId });
    return res.json(result);
  } catch (error) {
    if (sendSharingError(error, res) || sendProfessionalError(error, res)) return;
    if (sendInstallationAccessError(error, res)) return;
    throw error;
  }
});

exports.getById = asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: 'id inválido' });
  if (!await installationOr404(req, res, id, 'clinic.settings.view')) return;
  const item = await db.Instalacion.findByPk(id, {
    include: [
      { model: db.Clinica, as: 'clinica', attributes: ['id_clinica','nombre_clinica','grupoClinicaId'] },
      { model: db.InstalacionHorario, as: 'horarios' },
      { model: db.InstalacionBloqueo, as: 'bloqueos' },
    ],
  });
  if (!item) return res.status(404).json({ message: 'Instalación no encontrada' });
  res.json(item);
});

exports.create = asyncHandler(async (req, res) => {
  const body = req.body || {};
  const clinicaId = toInt(body.clinica_id ?? body.id_clinica);
  if (!clinicaId) return res.status(400).json({ message: 'clinica_id requerido' });
  if (!body.nombre) return res.status(400).json({ message: 'nombre requerido' });
  const tipo = normalizeInstallationType(body.tipo);
  if (!tipo) return res.status(400).json({ message: 'tipo de instalación inválido' });
  try {
    await assertClinicFeature(req, 'clinic.settings.edit', clinicaId);
  } catch (error) {
    const handled = sendInstallationAccessError(error, res);
    if (handled) return;
    throw error;
  }

  try {
    validateSharingMainFields(body, clinicaId);
    const icono = normalizeInstallationIcon(body.icono);
    const createInTransaction = async t => {
      const created = await db.Instalacion.create({
      clinica_id: clinicaId,
      nombre: body.nombre,
      tipo,
      descripcion: body.descripcion || null,
      piso: body.piso || null,
      color: body.color || '#4CAF50',
      icono,
      capacidad: body.capacidad != null ? Number(body.capacidad) : 1,
      ...overlapSettings(body),
      activo: body.activo !== undefined ? Boolean(body.activo) : true,
      requiere_preparacion: Boolean(body.requiere_preparacion),
      tiempo_preparacion_minutos: body.tiempo_preparacion_minutos != null ? Number(body.tiempo_preparacion_minutos) : 0,
      es_exclusiva: Boolean(body.es_exclusiva),
      default_duracion_minutos: body.default_duracion_minutos != null ? Number(body.default_duracion_minutos) : 30,
      especialidades_permitidas: body.especialidades_permitidas ?? [],
      profesionales_permitidos: await validateProfessionals(body.profesionales_permitidos, clinicaId, t),
      tratamientos_exclusivos: body.tratamientos_exclusivos ?? [],
      equipamiento: body.equipamiento ?? [],
      orden_visualizacion: body.orden_visualizacion != null ? Number(body.orden_visualizacion) : null,
    }, { transaction: t });

      const rows = buildHorarioRowsFromBody(created.id, body);
      if (rows.length) await db.InstalacionHorario.bulkCreate(rows, { transaction: t });
      return created;
    };
    const created = body.physical_sharing
      ? await physicalSharing(req).save({ clinicId: clinicaId, sharing: body.physical_sharing, mutate: createInTransaction })
      : await db.sequelize.transaction(createInTransaction);

    const item = await db.Instalacion.findByPk(created.id, {
      include: [
        { model: db.Clinica, as: 'clinica', attributes: ['id_clinica','nombre_clinica','grupoClinicaId'] },
        { model: db.InstalacionHorario, as: 'horarios' },
        { model: db.InstalacionBloqueo, as: 'bloqueos' },
      ],
    });
    return res.status(201).json(item);
  } catch (e) {
    if (sendSharingError(e, res) || sendInstallationAccessError(e, res)) return;
    if (sendProfessionalError(e, res)) return;
    console.error('Error create instalacion', e);
    return res.status(500).json({ message: 'Error creando instalación' });
  }
});

exports.update = asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: 'id inválido' });
  const body = req.body || {};

  const item = await installationOr404(req, res, id, 'clinic.settings.edit');
  if (!item) return;
  const tipo = body.tipo !== undefined ? normalizeInstallationType(body.tipo) : item.tipo;
  if (!tipo) return res.status(400).json({ message: 'tipo de instalación inválido' });

  try {
    validateSharingMainFields(body, item.clinica_id);
    // Validate before entering a transaction or touching linked rooms.
    const iconFields = body.icono !== undefined ? { icono: normalizeInstallationIcon(body.icono) } : {};
    const mutate = async t => {
      await item.reload({ transaction: t, lock: t.LOCK.UPDATE });
      // Compare normalized stored values without validating the old tuple: an
      // explicitly valid replacement must still be able to repair legacy data.
      const currentOccupancyPolicy = { capacidad: Number(item.capacidad || 1),
        allow_overlap_confirmation: !!item.allow_overlap_confirmation,
        overlap_capacity_unlimited: !!item.overlap_capacity_unlimited };
      const nextOccupancyPolicy = overlapSettings(body, currentOccupancyPolicy);
      const sharedOccupancyChanged = Object.keys(currentOccupancyPolicy)
        .some(key => nextOccupancyPolicy[key] !== currentOccupancyPolicy[key]);
      // Update only the shared-occupancy fields on aliases, never their names,
      // clinical scopes, schedules or permitted professionals. Older/full-form
      // clients echo unchanged capacity: that is not a cross-clinic edit and
      // must not require foreign authority or touch the other clinical member.
      if (sharedOccupancyChanged) {
        const clinic = await db.Clinica.findByPk(item.clinica_id, { transaction: t });
        const mapping = await require('../services/appointmentBookingAvailability.service').resolveInstallationKeys({ db, clinic, installationIds: [id], transaction: t, enabled: true });
        const aliases = await db.Instalacion.findAll({ where: { id: { [Op.in]: mapping.physicalInstallationIds } }, transaction: t });
        for (const alias of aliases) {
          await assertClinicFeature(req, 'clinic.settings.edit', Number(alias.clinica_id));
          if (Number(alias.id) !== id) await alias.update(nextOccupancyPolicy, { transaction: t });
        }
      }
      await item.update({
      // No permitimos cambiar de clínica por ahora (evita movimientos inesperados)
      nombre: body.nombre ?? item.nombre,
      tipo,
      descripcion: body.descripcion ?? item.descripcion,
      piso: body.piso ?? item.piso,
      color: body.color ?? item.color,
      ...iconFields,
      ...nextOccupancyPolicy,
      activo: body.activo !== undefined ? Boolean(body.activo) : item.activo,
      requiere_preparacion: body.requiere_preparacion !== undefined ? Boolean(body.requiere_preparacion) : item.requiere_preparacion,
      tiempo_preparacion_minutos: body.tiempo_preparacion_minutos != null ? Number(body.tiempo_preparacion_minutos) : item.tiempo_preparacion_minutos,
      es_exclusiva: body.es_exclusiva !== undefined ? Boolean(body.es_exclusiva) : item.es_exclusiva,
      default_duracion_minutos: body.default_duracion_minutos != null ? Number(body.default_duracion_minutos) : item.default_duracion_minutos,
      especialidades_permitidas: body.especialidades_permitidas ?? item.especialidades_permitidas,
      ...(body.profesionales_permitidos !== undefined ? {
        profesionales_permitidos: await validateProfessionals(body.profesionales_permitidos, item.clinica_id, t),
      } : {}),
      tratamientos_exclusivos: body.tratamientos_exclusivos ?? item.tratamientos_exclusivos,
      equipamiento: body.equipamiento ?? item.equipamiento,
      orden_visualizacion: body.orden_visualizacion != null ? Number(body.orden_visualizacion) : item.orden_visualizacion,
    }, { transaction: t });

    if (body.horario || body.horarios) {
      const rows = buildHorarioRowsFromBody(id, body);
      await db.InstalacionHorario.destroy({ where: { instalacion_id: id }, transaction: t });
      if (rows.length) {
        await db.InstalacionHorario.bulkCreate(rows, { transaction: t });
      }
    }

    };
    if (body.physical_sharing) {
      await physicalSharing(req).save({ installationId: id, sharing: body.physical_sharing, mutate });
    } else await withInstallationCalendarMutation(id, mutate);

    const full = await db.Instalacion.findByPk(id, {
      include: [
        { model: db.Clinica, as: 'clinica', attributes: ['id_clinica','nombre_clinica','grupoClinicaId'] },
        { model: db.InstalacionHorario, as: 'horarios' },
        { model: db.InstalacionBloqueo, as: 'bloqueos' },
      ],
    });
    return res.json(full);
  } catch (e) {
    if (sendSharingError(e, res) || sendInstallationAccessError(e, res)) return;
    if (sendCalendarMutationError(e, res)) return;
    if (sendProfessionalError(e, res)) return;
    console.error('Error update instalacion', e);
    return res.status(500).json({ message: 'Error actualizando instalación' });
  }
});

exports.remove = asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: 'id inválido' });
  const item = await installationOr404(req, res, id, 'clinic.settings.edit');
  if (!item) return;
  await withInstallationCalendarMutation(id, transaction => item.update({ activo: false }, { transaction }));
  res.status(204).send();
});

exports.getHorarios = asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: 'id inválido' });
  if (!await installationOr404(req, res, id, 'clinic.settings.view')) return;
  const items = await db.InstalacionHorario.findAll({
    where: { instalacion_id: id },
    order: [['dia_semana','ASC']],
  });
  res.json(items);
});

exports.putHorarios = asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: 'id inválido' });
  const room = await installationOr404(req, res, id, 'clinic.settings.edit');
  if (!room) return;
  const horarios = Array.isArray(req.body) ? req.body : [];
  try {
    await withInstallationCalendarMutation(id, async t => {
    await db.InstalacionHorario.destroy({ where: { instalacion_id: id }, transaction: t });
    const rows = horarios
      .filter((h) => h && h.dia_semana !== undefined)
      .map((h) => ({
        instalacion_id: id,
        dia_semana: Number(h.dia_semana),
        activo: Boolean(h.activo),
        hora_inicio: h.hora_inicio || '09:00',
        hora_fin: h.hora_fin || '20:00',
      }));
    if (rows.length) await db.InstalacionHorario.bulkCreate(rows, { transaction: t });
    const audit = require('../services/platformAudit.clinicalActions');
    await audit.record({ db, transaction: t, actor: audit.requestActor(req),
      action: 'schedule.room_hours_changed', clinicId: room.clinica_id, resourceId: id });
    });
    const out = await db.InstalacionHorario.findAll({ where: { instalacion_id: id }, order: [['dia_semana','ASC']] });
    res.json(out);
  } catch (e) {
    if (sendCalendarMutationError(e, res)) return;
    console.error('Error putHorarios', e);
    res.status(500).json({ message: 'Error actualizando horarios' });
  }
});

exports.getBloqueos = asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: 'id inválido' });
  if (!await installationOr404(req, res, id, 'clinic.settings.view')) return;
  const items = await db.InstalacionBloqueo.findAll({
    where: { instalacion_id: id },
    order: [['fecha_inicio','ASC']],
  });
  res.json(items);
});

exports.createBloqueo = asyncHandler(async (req, res) => {
  const body = req.body || {};
  const instalacionId = toInt(body.instalacion_id);
  if (!instalacionId) return res.status(400).json({ message: 'instalacion_id requerido' });
  const room = await installationOr404(req, res, instalacionId, 'clinic.settings.edit');
  if (!room) return;
  if (!body.fecha_inicio || !body.fecha_fin) return res.status(400).json({ message: 'fecha_inicio y fecha_fin requeridos' });

  const start = new Date(body.fecha_inicio), end = new Date(body.fecha_fin);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end <= start) {
    return res.status(400).json({ message: 'El fin del bloqueo debe ser posterior al inicio.' });
  }
  const created = await withInstallationCalendarMutation(instalacionId, async transaction => {
    const block = await db.InstalacionBloqueo.create({
      instalacion_id: instalacionId, fecha_inicio: start, fecha_fin: end, motivo: body.motivo || null,
      recurrente: body.recurrente || 'none', creado_por: req.userData?.userId ? Number(req.userData.userId) : null,
    }, { transaction });
    const audit = require('../services/platformAudit.clinicalActions');
    await audit.record({ db, transaction, actor: audit.requestActor(req),
      action: 'schedule.room_block_added', clinicId: room.clinica_id, resourceId: block.id });
    return block;
  });
  res.status(201).json(created);
});

exports.deleteBloqueo = asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ message: 'id inválido' });
  const item = await db.InstalacionBloqueo.findByPk(id);
  if (!item) return res.status(404).json({ message: 'Bloqueo no encontrado' });
  const room = await installationOr404(req, res, item.instalacion_id, 'clinic.settings.edit');
  if (!room) return;
  const deleted = await withInstallationCalendarMutation(item.instalacion_id, async transaction => {
    const count = await db.InstalacionBloqueo.destroy({ where: { id, instalacion_id: item.instalacion_id }, transaction });
    if (count) {
      const audit = require('../services/platformAudit.clinicalActions');
      await audit.record({ db, transaction, actor: audit.requestActor(req),
        action: 'schedule.room_block_removed', clinicId: room.clinica_id, resourceId: id });
    }
    return count;
  });
  if (!deleted) return res.status(404).json({ message: 'Bloqueo no encontrado' });
  res.status(204).send();
});

const buildWindowsFromHorarios = (horarios, dow) => {
  if (!horarios || horarios.length === 0) return [];
  return horarios
    .filter(h => h.dia_semana === dow && h.activo)
    .map(h => ({ start: h.hora_inicio, end: h.hora_fin }));
};

const subtractIntervals = (windows, blocks) => {
  // windows: [{start: Date, end: Date}], blocks same
  let res = [...windows];
  blocks.forEach(b => {
    res = res.flatMap(w => {
      if (!overlap(w.start, w.end, b.start, b.end)) return [w];
      const out = [];
      if (w.start < b.start) out.push({ start: w.start, end: b.start });
      if (b.end < w.end) out.push({ start: b.end, end: w.end });
      return out;
    });
  });
  return res;
};

const timeStrToDate = (fecha, hhmm) => new Date(`${fecha}T${hhmm}:00Z`);

exports.disponibilidad = asyncHandler(async (req, res) => {
  const { clinica_id, group_id, fecha, inicio, fin, instalacion_id, doctor_id, duracion_min, force, slots } = req.query;
  let accessClinicId = toInt(clinica_id);
  if (accessClinicId) {
    try {
      await assertClinicFeature(req, 'appointments.view', accessClinicId);
    } catch (error) {
      const handled = sendInstallationAccessError(error, res);
      if (handled) return;
      throw error;
    }
  }
  const wantsSlots = parseBool(slots) || (!inicio && !fin && fecha);
  if (!fecha && !(inicio && fin)) {
    return res.status(400).json({ message: 'fecha o inicio/fin requeridos' });
  }
  const start = inicio ? new Date(inicio) : new Date(`${fecha}T00:00:00Z`);
  let durMinParam = duracion_min ? parseInt(duracion_min,10) : null;
  if (isNaN(start)) return res.status(400).json({ message: 'rango inválido' });
  let end = fin ? new Date(fin) : null;
  if (fin && isNaN(end)) return res.status(400).json({ message: 'rango inválido' });

  const conflicts = [];
  let instData = null;
  let docData = null;

  // Instalacion checks
  if (instalacion_id) {
    instData = await db.Instalacion.findByPk(instalacion_id, { include: [{ model: db.InstalacionHorario, as: 'horarios' }, { model: db.InstalacionBloqueo, as: 'bloqueos' }, { model: db.Clinica, as: 'clinica', attributes: ['id_clinica','nombre_clinica','grupoClinicaId','configuracion'] }] });
    if (!instData || !instData.activo) return res.status(404).json({ message: 'Instalación no encontrada' });
    const installationClinicId = Number(instData.clinica_id);
    try {
      // El clinica_id de la query no puede actuar como sustituto del scope real
      // del recurso: una instalación ajena debe comprobarse siempre contra su
      // propia clínica antes de consultar horarios, bloqueos o citas.
      await assertClinicFeature(req, 'appointments.view', installationClinicId);
    } catch (error) {
      const handled = sendInstallationAccessError(error, res);
      if (handled) return;
      throw error;
    }
    if (accessClinicId && installationClinicId !== accessClinicId) {
      return res.status(409).json({
        available: false,
        conflicts: [{ type: 'not_in_clinic', message: 'Instalación fuera de la clínica' }],
      });
    }
    accessClinicId = installationClinicId;
    if (group_id && instData.clinica?.grupoClinicaId && instData.clinica.grupoClinicaId !== parseInt(group_id,10)) conflicts.push({ type: 'not_in_group', message: 'Instalación fuera del grupo' });
    if (!durMinParam && instData.default_duracion_minutos) durMinParam = instData.default_duracion_minutos;
    if (!installationAllowsStaff(instData, doctor_id ? [Number(doctor_id)] : [])) {
      return res.status(wantsSlots ? 200 : 409).json({ available: false, can_force: false, slots: [],
        conflicts: [{ type: 'doctor_unavailable', message: 'Selecciona un profesional autorizado para esta instalación.' }] });
    }
  }

  // Doctor checks
  if (doctor_id) {
    if (!accessClinicId) {
      return res.status(400).json({ message: 'clinica_id requerido para consultar la disponibilidad del profesional' });
    }
    docData = await db.DoctorClinica.findOne({
      where: { doctor_id, clinica_id: accessClinicId },
      include: [{ model: db.DoctorHorario, as: 'horarios' }, { model: db.Clinica, as: 'clinica', attributes: ['id_clinica','configuracion'] }],
    });
    if (!docData || !docData.activo) conflicts.push({ type: 'doctor_unavailable', message: 'Doctor no asignado a la clínica' });
  }

  // If slots requested, compute windows first
  if (wantsSlots) {
    const durMin = durMinParam && durMinParam > 0 ? durMinParam : (instData?.default_duracion_minutos || 30);
    const dow = dayIndex(start);
    let windows = [{ start: timeStrToDate(fecha, '00:00'), end: timeStrToDate(fecha, '23:59') }];

    if (instData) {
      const instWins = buildWindowsFromHorarios(instData.horarios || [], dow).map(w => ({ start: timeStrToDate(fecha, w.start), end: timeStrToDate(fecha, w.end) }));
      windows = instWins.length ? instWins : [];
    }
    if (docData) {
      const docWins = buildWindowsFromHorarios(docData.horarios || [], dow).map(w => ({ start: timeStrToDate(fecha, w.start), end: timeStrToDate(fecha, w.end) }));
      windows = windows.length ? subtractIntervals(windows, []) : docWins; // start with docWins if no inst window
      if (windows.length && docWins.length) {
        // intersect windows with docWins
        windows = windows.flatMap(w => docWins.map(d => ({ start: new Date(Math.max(w.start, d.start)), end: new Date(Math.min(w.end, d.end)) })))
                         .filter(w => w.start < w.end);
      }
    }

    // Blocks
    const blockIntervals = [];
    if (instData) {
      (await require('../services/appointmentResourceCalendar.service').resourceInstallationBlocks({ db, clinic: instData.clinica,
        installationIds: [Number(instalacion_id)], start: timeStrToDate(fecha, '00:00'), end: timeStrToDate(fecha, '23:59') }))
        .forEach(b => blockIntervals.push({ start: new Date(b.fecha_inicio), end: new Date(b.fecha_fin) }));
      const citasInst = await require('../services/appointmentResourceCalendar.service').resourceAppointments({ db, clinic: instData.clinica, installationId: instalacion_id, start: timeStrToDate(fecha, '00:00'), end: timeStrToDate(fecha, '23:59') });
      citasInst.forEach(c => blockIntervals.push({ start: new Date(c.inicio), end: new Date(c.fin) }));
    }
    if (doctor_id) {
      const bloqueos = await personalDoctorBlockRows({ doctorId: doctor_id, clinicId: accessClinicId,
        start: timeStrToDate(fecha, '00:00'), end: timeStrToDate(fecha, '23:59'),
        timeZone: resolveClinicTimezone(docData?.clinica || instData?.clinica), link: docData });
      bloqueos.forEach(b => blockIntervals.push({ start: new Date(b.fecha_inicio), end: new Date(b.fecha_fin) }));
      const citasDoc = await require('../services/appointmentResourceCalendar.service').resourceAppointments({ db, doctorId: doctor_id, start: timeStrToDate(fecha, '00:00'), end: timeStrToDate(fecha, '23:59') });
      citasDoc.forEach(c => blockIntervals.push({ start: new Date(c.inicio), end: new Date(c.fin) }));
    }
    const windowsFree = subtractIntervals(windows, blockIntervals);
    const slotsResp = [];
    windowsFree.forEach(w => {
      let cursor = new Date(w.start);
      while (cursor.getTime() + durMin*60000 <= w.end.getTime()) {
        const s = new Date(cursor);
        const e = new Date(cursor.getTime() + durMin*60000);
        slotsResp.push({ start: s.toISOString(), end: e.toISOString() });
        cursor = new Date(cursor.getTime() + durMin*60000);
      }
    });
    return res.json({ available: true, conflicts, slots: slotsResp, duration_used: durMin });
  }

  // Rango puntual (validación)
  const effectiveEnd = end || new Date(start.getTime() + (durMinParam || instData?.default_duracion_minutos || 30)*60000);
  const dow = dayIndex(start);
  if (instData) {
    const h = (instData.horarios || []).find(h => h.dia_semana === dow);
    const inRange = h && h.activo && `${h.hora_inicio}` <= toTime(start) && `${h.hora_fin}` >= toTime(effectiveEnd);
    if (!inRange) conflicts.push({ type: 'out_of_hours', message: 'Instalación fuera de horario' });
    (await require('../services/appointmentResourceCalendar.service').resourceInstallationBlocks({ db, clinic: instData.clinica,
      installationIds: [Number(instalacion_id)], start, end: effectiveEnd })).forEach(b => {
      if (overlap(start, effectiveEnd, b.fecha_inicio, b.fecha_fin)) conflicts.push({ type: 'blocked', message: b.motivo || 'Bloqueo instalación' });
    });
    const citasInst = await require('../services/appointmentResourceCalendar.service').resourceAppointments({ db, clinic: instData.clinica, installationId: instalacion_id, start, end: effectiveEnd });
    if (citasInst.length) conflicts.push({ type: 'overlap', message: 'Instalación ocupada' });
  }

  if (doctor_id) {
    const h = docData && (docData.horarios || []).find(h => h.dia_semana === dow);
    const inRange = h && h.activo && `${h.hora_inicio}` <= toTime(start) && `${h.hora_fin}` >= toTime(end);
    if (!inRange) conflicts.push({ type: 'doctor_unavailable', message: 'Doctor fuera de horario' });
    const bloqueos = await personalDoctorBlockRows({ doctorId: doctor_id, clinicId: accessClinicId, start, end: effectiveEnd,
      timeZone: resolveClinicTimezone(docData?.clinica || instData?.clinica), link: docData });
    if (bloqueos.length) conflicts.push({ type: 'doctor_unavailable', message: 'Ausencia del profesional' });
    const citasDoc = await require('../services/appointmentResourceCalendar.service').resourceAppointments({ db, doctorId: doctor_id, start, end: effectiveEnd });
    if (citasDoc.length) conflicts.push({ type: 'overlap', message: 'Doctor ocupado' });
  }

  if (conflicts.length && !parseBool(force)) {
    return res.status(409).json({ available: false, conflicts, duration_used: durMinParam || instData?.default_duracion_minutos || 30 });
  }

  res.json({
    available: true,
    conflicts,
    duration_used: durMinParam || instData?.default_duracion_minutos || 30,
    clinica: instData?.clinica ? { id: instData.clinica.id_clinica, nombre: instData.clinica.nombre_clinica, grupo: instData.clinica.grupoClinicaId } : null
  });
});

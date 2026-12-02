'use strict';
const db = require('../../models');
const patientIncidents = require('../services/patientIncidents.service');
const {
  Paciente,
  Clinica,
  PacienteRelacion,
  PacienteClinica,
  PacienteConsentimiento,
  CitaPaciente,
  Usuario,
  Tratamiento,
  PatientCustomField,
  PatientNutritionReport,
  PatientNutritionMeasurement,
  PatientOperationalEvent,
  LeadIntake,
  EconomicBudget,
  EconomicBudgetSignatureRequest,
  sequelize,
} = db;
const { Op, literal, QueryTypes } = require('sequelize');
const crypto = require('crypto');
const patientReadAudit = require('../services/platformAudit.patientReads');
const clinicalAudit = require('../services/platformAudit.clinicalActions');
const { auditPatientDeletion } = require('../services/patientDeletionAudit.service');
const { normalizePhoneDigits } = require('../lib/phone');
const {
  GROUP_LINK_FEATURE,
  samePositivePatientGroup,
  hasMatchingPatientGroupContact,
  groupLinkCandidate,
  basicLinkedPatient,
} = require('../lib/patient-group-link');
const { validatePatientDeclaredOrigin } = require('../lib/patient-declared-origin');
const { normalizeHumanName } = require('../lib/name');
const { buildPatientNameSearch, escapeLike, normalizePatientSearchQuery } = require('../lib/patient-name-search');
const {
  normalizePatientLanguage,
  languageForNewPatient,
} = require('../lib/patient-language');
const {
  PATIENT_PROFILE_FIELD_NAMES,
  validatePatientProfileFields,
} = require('../lib/patient-profile-fields');
const {
  assertUserCanAccessFeature,
  canUserAccessFeature,
  getAccessibleClinicIdsForFeature,
} = require('../lib/access-policy');
const {
  findPatientContactTargets,
  normalizeOperationalSource,
  PATIENT_EVENT_TYPES,
  recordPatientOperationalEvent,
} = require('../services/patientContact.service');
const {
  APPOINTMENT_STATUS_EVENT_TYPE,
  APPOINTMENT_STAFF_EVENT_TYPE,
  APPOINTMENT_IMPORT_EVENT_TYPE,
  APPOINTMENT_PROGRAM_EVENT_TYPE,
  serializeAppointmentStatusActivity,
} = require('../services/appointmentActivity.service');
const {
  getActiveContactRestrictionsForPatient,
  resolveWhatsappNumberRestrictionAfterChange,
} = require('../services/marketingOptOut.service');
const {
  scopePatientCustomFields,
  buildClinicCloudPatientHistory,
} = require('../lib/cliniccloud-patient-history');
const { buildExternalPatientHistory, paginateExternalHistory, eurodentEnvelopes, redactImportedHistoryFinancials, buildImportedClinicalCatalog, validateImportedHistoryScope } = require('../lib/external-patient-history');

const normalizePhone = (phone) => {
  return normalizePhoneDigits(phone);
};

const normalizeEmail = (email) => {
  if (!email) return null;
  return email.toString().trim().toLowerCase();
};

const normalizeSearchTerm = (value) => String(value || '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/ñ/g, 'n')
  .replace(/Ñ/g, 'n')
  .trim()
  .toLowerCase();

const ACCENT_FOLD_REPLACEMENTS = [
  ['á', 'a'], ['à', 'a'], ['ä', 'a'], ['â', 'a'], ['ã', 'a'],
  ['é', 'e'], ['è', 'e'], ['ë', 'e'], ['ê', 'e'],
  ['í', 'i'], ['ì', 'i'], ['ï', 'i'], ['î', 'i'],
  ['ó', 'o'], ['ò', 'o'], ['ö', 'o'], ['ô', 'o'], ['õ', 'o'],
  ['ú', 'u'], ['ù', 'u'], ['ü', 'u'], ['û', 'u'],
  ['ñ', 'n'],
  ['ç', 'c'],
];

const accentFoldSql = (expression) => ACCENT_FOLD_REPLACEMENTS.reduce(
  (sql, [from, to]) => `REPLACE(${sql}, '${from}', '${to}')`,
  `LOWER(${expression})`
);

const generatePacientePublicId = () => `pac_${crypto.randomBytes(10).toString('hex')}`;

const isNumericPacienteIdentifier = (value) => /^\d+$/.test(String(value || '').trim());

async function assertPatientEditAccess(req, clinicId, { transaction = null } = {}) {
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

  await assertUserCanAccessFeature({
    actorId,
    featureKey: 'patients.edit',
    clinicId: normalizedClinicId,
    ...(transaction ? { transaction } : {}),
  });
}

function sendAccessPolicyError(error, res) {
  if (error.status === 401 || error.message === 'auth_failed') {
    return res.status(401).json({ message: 'Auth failed!' });
  }
  if (error.status === 403 || error.message === 'access_policy_forbidden') {
    const featureKey = error.details?.feature_key;
    return res.status(403).json({
      message: featureKey === 'patients.edit'
        ? 'No tienes permiso para editar pacientes'
        : featureKey === GROUP_LINK_FEATURE
          ? 'No tienes permiso para vincular pacientes del grupo en esta clínica'
          : 'No tienes permiso para ver pacientes en esta clínica',
      details: error.details || null,
    });
  }
  if (error.status === 400 && error.message === 'clinic_id_required') {
    return res.status(400).json({ message: 'clinica_id es obligatorio' });
  }
  return null;
}

const normalizeClinicIds = (values) => Array.from(new Set(
  (Array.isArray(values) ? values : [values])
    .map((value) => Number.parseInt(String(value), 10))
    .filter((value) => Number.isInteger(value) && value > 0)
));

const patientClinicIds = (paciente) => normalizeClinicIds([
  paciente?.clinica_id,
  ...((paciente?.clinicasVinculadas || []).map((link) => link?.clinica_id)),
]);

const patientListOrder = [
  [literal("CASE WHEN TRIM(COALESCE(`Paciente`.`nombre`, '')) REGEXP '^[A-Za-zÁÉÍÓÚÜÑáéíóúüñ]' THEN 0 ELSE 1 END"), 'ASC'],
  ['nombre', 'ASC'],
  ['apellidos', 'ASC'],
  ['id_paciente', 'ASC'],
];

async function accessibleClinicIds(req, featureKey, clinicIds, { requireAll = false } = {}) {
  const actorId = Number(req.userData?.userId);
  const requested = normalizeClinicIds(clinicIds);
  if (!Number.isFinite(actorId)) {
    const error = new Error('auth_failed');
    error.status = 401;
    throw error;
  }
  if (!requested.length) {
    const error = new Error('clinic_id_required');
    error.status = 400;
    throw error;
  }

  const allowed = await getAccessibleClinicIdsForFeature({
    actorId,
    featureKey,
    clinicIds: requested,
  });
  if (!allowed.length || (requireAll && allowed.length !== requested.length)) {
    const error = new Error('access_policy_forbidden');
    error.status = 403;
    error.details = { feature_key: featureKey, clinic_ids: requested };
    throw error;
  }
  return allowed;
}

async function allClinicsAccessibleToActor(req, featureKey) {
  const actorId = Number(req.userData?.userId);
  if (!Number.isFinite(actorId)) {
    const error = new Error('auth_failed');
    error.status = 401;
    throw error;
  }
  return getAccessibleClinicIdsForFeature({ actorId, featureKey });
}

function auditPatientResponse(req, { clinicIds = [], patients = [], resultCount = 0, includesSensitive = false, checks = [], requireAllMemberships = false, revalidate = null }) {
  patientReadAudit.track(req, () => ({ clinicIds, patientIds: patientReadAudit.patientIds(patients), resultCount, includesSensitive }), async () => {
    for (const check of checks) {
      if (check.clinicIds.length) await accessibleClinicIds(req, check.featureKey, check.clinicIds, { requireAll: true });
    }
    const ids = patientReadAudit.patientIds(patients, { excludeRedactedRelations: true }).map(Number);
    if (!ids.length) {
      if (revalidate) await revalidate();
      return;
    }
    const current = await Paciente.findAll({ where: { id_paciente: { [Op.in]: ids } }, attributes: ['id_paciente', 'clinica_id'],
      include: [{ model: PacienteClinica, as: 'clinicasVinculadas', required: false, attributes: ['clinica_id'] }] });
    if (current.length !== ids.length || current.some(row => {
      const linked = patientClinicIds(row);
      return !linked.some(id => clinicIds.includes(id)) || requireAllMemberships && linked.some(id => !clinicIds.includes(id));
    })) throw Object.assign(new Error('access_policy_forbidden'), { status: 403 });
    if (revalidate) await revalidate();
  });
}

async function canViewSensitivePatientData(req, clinicIds) {
  const actorId = Number(req.userData?.userId);
  const ids = normalizeClinicIds(clinicIds);
  if (!Number.isFinite(actorId) || !ids.length) return false;
  const decisions = await Promise.all(ids.map((clinicId) => canUserAccessFeature({
    actorId,
    featureKey: 'patients.sensitive.view',
    clinicId,
  }).catch(() => false)));
  return decisions.every(Boolean);
}

const patientPseudonym = (paciente) => crypto
  .createHash('sha256')
  .update(`patient:${paciente?.public_id || paciente?.id_paciente || 'unknown'}`)
  .digest('hex')
  .slice(0, 6)
  .toUpperCase();

function redactEmbeddedPatient(paciente) {
  if (!paciente) return paciente;
  const plain = typeof paciente.toJSON === 'function' ? paciente.toJSON() : { ...paciente };
  const suffix = patientPseudonym(plain);
  const sensitiveFields = [
    'dni', 'telefono_movil', 'email', 'telefono_secundario', 'foto',
    'fecha_nacimiento', 'edad', 'estatura', 'peso', 'sexo', 'profesion',
    'alergias', 'antecedentes', 'medicacion',
    'numero_historia', 'notas_paciente', 'historia_scope',
    'como_nos_conocio_codigo',
    ...PATIENT_PROFILE_FIELD_NAMES,
  ];
  const redacted = {
    ...plain,
    nombre: 'Paciente',
    apellidos: `#${suffix}`,
    privacy_redacted: true,
  };
  sensitiveFields.forEach((field) => { redacted[field] = null; });
  delete redacted.proxima_cita;
  delete redacted.ultima_cita;
  delete redacted.camposPersonalizados;
  delete redacted.historialClinicCloud;
  delete redacted.historialImportado;
  if (Array.isArray(redacted.relaciones)) {
    redacted.relaciones = redacted.relaciones.map((relation) => ({
      ...relation,
      relacionado: redactEmbeddedPatient(relation?.relacionado),
    }));
  }
  if (Array.isArray(redacted.tutorDe)) {
    redacted.tutorDe = redacted.tutorDe.map((relation) => ({
      ...relation,
      paciente: redactEmbeddedPatient(relation?.paciente),
    }));
  }
  return redacted;
}

const generateUniquePacientePublicId = async () => {
  for (let i = 0; i < 8; i++) {
    const publicId = generatePacientePublicId();
    const existing = await Paciente.findOne({ where: { public_id: publicId }, attributes: ['id_paciente'] });
    if (!existing) {
      return publicId;
    }
  }
  throw new Error('paciente_public_id_generation_failed');
};

const ensurePacientePublicId = async (paciente) => {
  if (!paciente || paciente.public_id) {
    return paciente;
  }
  paciente.public_id = await generateUniquePacientePublicId();
  await paciente.save({ fields: ['public_id'] });
  return paciente;
};

const findPacienteByIdentifier = async (identifier, options = {}) => {
  const value = String(identifier || '').trim();
  if (!value) {
    return null;
  }

  const { where, ...restOptions } = options || {};
  const publicIds = value.startsWith('pat_') ? [value, `pac_${value.slice(4)}`] : [value];
  const lookupWhere = isNumericPacienteIdentifier(value)
    ? { id_paciente: Number(value) }
    : { public_id: { [Op.in]: publicIds } };
  const finalWhere = where ? { [Op.and]: [lookupWhere, where] } : lookupWhere;
  return Paciente.findOne({ ...restOptions, where: finalWhere });
};

const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const formatDateEs = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat('es-ES', {
        timeZone: 'Europe/Madrid',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      }).format(date)
    : null;
};

const formatTimeEs = (value) => {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat('es-ES', {
        timeZone: 'Europe/Madrid',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(date)
    : null;
};

const buildActorLabel = (usuario) => {
  if (!usuario) return 'Sistema';
  const name = [usuario.nombre, usuario.apellidos].filter(Boolean).join(' ').trim();
  if (name && usuario.email_usuario) {
    return `${name} <${usuario.email_usuario}>`;
  }
  return name
    || usuario.email_usuario
    || `Usuario ${usuario.id_usuario}`;
};

const PATIENT_OPERATIONAL_SOURCE_LABELS = Object.freeze({
  agenda: 'Agenda',
  header_search: 'el buscador superior',
  lead_conversion: 'la conversión de lead',
  patient_list: 'el listado de pacientes',
  patient_modal: 'el formulario de alta',
  quick_chat: 'QuickChat',
  tutor_modal: 'el alta de tutor',
});

const patientOperationalSourceLabel = (source) => (
  PATIENT_OPERATIONAL_SOURCE_LABELS[String(source || '').trim().toLowerCase()]
  || 'Clinicaclick'
);

const formatAppointmentStateLabel = (estado) => {
  const normalized = (estado || '').toString().trim().toLowerCase();
  if (!normalized) return null;
  const labels = {
    pendiente: 'Pendiente',
    info_enviada: 'Datos de la cita enviados',
    info_confirmada: 'Cita confirmada',
    recordatorio_enviado: 'Recordatorio enviado',
    recordatorio_confirmado: 'Cita confirmada',
    cambio_solicitado: 'Cambio solicitado',
    ha_acudido: 'Ha acudido',
    en_atencion: 'Atención iniciada',
    completada: 'Atención finalizada',
    no_asistio: 'No asistió',
    cancelada: 'Cancelada',
    reprogramada: 'Reprogramada',
  };
  return labels[normalized] || normalized.replace(/_/g, ' ');
};

// "Reprogramada" sigue siendo una cita operativa cuando conserva una fecha futura:
// el hub del paciente debe poder mostrarla como próxima cita. Solo ocultamos
// estados realmente no atendibles.
const ACTIVE_APPOINTMENT_EXCLUDED_STATES = ['cancelada'];

const buildPacienteAppointmentInclude = () => [
  { model: Clinica, as: 'clinica', attributes: ['id_clinica', 'nombre_clinica'], required: false },
  { model: Tratamiento, as: 'tratamiento', attributes: ['id_tratamiento', 'nombre', 'disciplina'], required: false },
  Usuario ? { model: Usuario, as: 'doctor', attributes: ['id_usuario', 'nombre', 'apellidos', 'avatar'], required: false } : null,
].filter(Boolean);

const serializePacienteAppointmentSummary = (cita) => {
  if (!cita) return null;
  const plain = typeof cita.toJSON === 'function' ? cita.toJSON() : cita;
  const doctorName = [plain.doctor?.nombre, plain.doctor?.apellidos].filter(Boolean).join(' ').trim();
  return {
    id_cita: plain.id_cita,
    clinica_id: plain.clinica_id,
    paciente_id: plain.paciente_id,
    doctor_id: plain.doctor_id,
    tratamiento_id: plain.tratamiento_id,
    estado: plain.estado,
    estado_label: formatAppointmentStateLabel(plain.estado),
    inicio: plain.inicio,
    fin: plain.fin,
    titulo: plain.titulo || plain.motivo || null,
    nota: plain.nota || null,
    clinica: plain.clinica ? {
      id_clinica: plain.clinica.id_clinica,
      nombre_clinica: plain.clinica.nombre_clinica,
    } : null,
    tratamiento: plain.tratamiento ? {
      id_tratamiento: plain.tratamiento.id_tratamiento,
      nombre: plain.tratamiento.nombre,
      disciplina: plain.tratamiento.disciplina,
    } : null,
    doctor: plain.doctor ? {
      id_usuario: plain.doctor.id_usuario,
      nombre: plain.doctor.nombre,
      apellidos: plain.doctor.apellidos,
      nombre_completo: doctorName || null,
      avatar: plain.doctor.avatar || null,
    } : null,
  };
};

const getPacienteAppointmentBounds = async (pacienteId, clinicIds) => {
  const now = new Date();
  const readableClinicIds = normalizeClinicIds(clinicIds);
  const baseWhere = {
    paciente_id: pacienteId,
    clinica_id: { [Op.in]: readableClinicIds },
    estado: { [Op.notIn]: ACTIVE_APPOINTMENT_EXCLUDED_STATES },
  };
  const include = buildPacienteAppointmentInclude();
  const [proxima, ultima, pastCount] = await Promise.all([
    CitaPaciente.findOne({
      where: {
        ...baseWhere,
        [Op.or]: [
          { inicio: { [Op.gte]: now } },
          { fin: { [Op.gte]: now } },
        ],
      },
      include,
      order: [['inicio', 'ASC']],
    }),
    CitaPaciente.findOne({
      where: {
        ...baseWhere,
        inicio: { [Op.lt]: now },
      },
      include,
      order: [['inicio', 'DESC']],
    }),
    CitaPaciente.count({
      where: {
        ...baseWhere,
        inicio: { [Op.lt]: now },
      },
    }),
  ]);
  return {
    proxima_cita: serializePacienteAppointmentSummary(proxima),
    ultima_cita: serializePacienteAppointmentSummary(ultima),
    citas_pasadas_count: Number(pastCount || 0),
  };
};

const buildAppointmentActivityDescription = ({ telefono, inicio, tratamiento, estado }) => {
  const fields = [];
  if (telefono) fields.push({ label: 'Teléfono', value: telefono });
  const dateValue = formatDateEs(inicio);
  const timeValue = formatTimeEs(inicio);
  if (dateValue) fields.push({ label: 'Fecha', value: dateValue });
  if (timeValue) fields.push({ label: 'Hora', value: timeValue });
  if (tratamiento) fields.push({ label: 'Tratamiento', value: tratamiento });
  const stateValue = formatAppointmentStateLabel(estado);
  if (stateValue) fields.push({ label: 'Estado', value: stateValue });

  return {
    plain: fields.map(({ label, value }) => `${label}: ${value}`).join('\n') || 'Sin detalles',
    html: fields.map(({ label, value }) => `<div><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</div>`).join('') || '<div>Sin detalles</div>',
  };
};

const isImportedHistoricalAppointment = (cita) => {
  const tipoCita = String(cita?.tipo_cita || '').trim().toLowerCase();
  const sourceSystem = String(cita?.source_system || '').trim().toLowerCase();
  const motivo = String(cita?.motivo || '').trim().toLowerCase();
  const nota = String(cita?.nota || '').trim().toLowerCase();
  return tipoCita === 'historico_importado'
    || sourceSystem === 'cliniccloud'
    || motivo === 'importación de pacientes para reactivación'
    || nota.includes('cita histórica creada automáticamente desde una importación');
};

const buildReviewActivityDescription = ({ rating, reason, reviewerName, clinicName }) => {
  const fields = [];
  if (rating) fields.push({ label: 'Valoración', value: `${rating}/5` });
  if (reason) fields.push({ label: 'Motivo', value: reason });
  if (reviewerName) fields.push({ label: 'Google', value: reviewerName });
  if (clinicName) fields.push({ label: 'Sede', value: clinicName });

  return {
    plain: fields.map(({ label, value }) => `${label}: ${value}`).join('\n') || 'Sin detalles',
    html: fields.map(({ label, value }) => `<div><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</div>`).join('') || '<div>Sin detalles</div>',
  };
};

const formatMoneyEs = (value) => {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return null;
  return new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' }).format(amount);
};

const formatBudgetStatusLabel = (status) => {
  const labels = {
    draft: 'Borrador',
    presented: 'Pendiente de aceptación',
    accepted: 'Aceptado',
    partially_accepted: 'Aceptado parcialmente',
    rejected: 'Rechazado',
    expired: 'Caducado',
    superseded: 'Sustituido',
  };
  const key = String(status || '').trim().toLowerCase();
  return labels[key] || key.replace(/_/g, ' ');
};

const formatBudgetSignatureChannelLabel = (channel) => {
  const labels = {
    whatsapp: 'WhatsApp',
    email: 'Email',
    custom_email: 'Email',
    tablet: 'Tablet de clínica',
  };
  return labels[String(channel || '').trim().toLowerCase()] || channel || 'Canal no definido';
};

const formatBudgetSignatureStatusLabel = (status) => {
  const labels = {
    pending: 'Pendiente',
    sent: 'Enviado',
    viewed: 'Abierto',
    signed: 'Firmado',
    failed: 'Fallido',
    expired: 'Caducado',
    cancelled: 'Cancelado',
  };
  return labels[String(status || '').trim().toLowerCase()] || status || 'Pendiente';
};

const buildBudgetActivityDescription = ({ budget, request = null, status = null }) => {
  const fields = [];
  if (budget?.number) fields.push({ label: 'Presupuesto', value: budget.number });
  const total = formatMoneyEs(budget?.accepted_amount > 0 ? budget.accepted_amount : budget?.snapshotTotal);
  if (total) fields.push({ label: 'Importe', value: total });
  const state = status || budget?.status;
  if (state) fields.push({ label: 'Estado', value: formatBudgetStatusLabel(state) });
  if (request) {
    fields.push({ label: 'Canal', value: formatBudgetSignatureChannelLabel(request.channel) });
    if (request.recipient) fields.push({ label: 'Destino', value: request.recipient });
    fields.push({ label: 'Firma', value: formatBudgetSignatureStatusLabel(request.status) });
  }
  return {
    plain: fields.map(({ label, value }) => `${label}: ${value}`).join('\n') || 'Presupuesto',
    html: fields.map(({ label, value }) => `<div><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</div>`).join('') || '<div>Presupuesto</div>',
  };
};

const shortHash = (value) => {
  const hash = String(value || '').trim();
  if (!hash) return null;
  return hash.length > 16 ? `${hash.slice(0, 8)}...${hash.slice(-6)}` : hash;
};

const isMissingNutritionReportsTableError = (error) => {
  const message = String(error?.message || error?.parent?.message || '');
  return /PatientNutritionReports/i.test(message) && /doesn't exist|does not exist|no such table|unknown column/i.test(message);
};

const buildNutritionReportActivityDescription = ({ report, measurement, treatment }) => {
  const fields = [];
  if (report?.title) fields.push({ label: 'Informe', value: report.title });
  const measuredDate = formatDateEs(measurement?.measured_at);
  const measuredTime = formatTimeEs(measurement?.measured_at);
  if (measuredDate) fields.push({ label: 'Medición', value: measuredTime ? `${measuredDate} ${measuredTime}` : measuredDate });
  if (treatment?.nombre) fields.push({ label: 'Servicio', value: treatment.nombre });
  if (report?.formula_version) fields.push({ label: 'Fórmula', value: report.formula_version });
  const snapshot = shortHash(report?.snapshot_hash);
  if (snapshot) fields.push({ label: 'Snapshot', value: snapshot });

  return {
    plain: fields.map(({ label, value }) => `${label}: ${value}`).join('\n') || 'Informe nutricional final',
    html: fields.map(({ label, value }) => `<div><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</div>`).join('') || '<div>Informe nutricional final</div>',
  };
};

const collectPacienteClinics = (paciente) => {
  const clinics = new Map();

  const addClinic = (clinicLike) => {
    const clinicId = parseInt(clinicLike?.clinica_id ?? clinicLike?.id_clinica, 10);
    if (!clinicId) return;
    clinics.set(clinicId, {
      clinica_id: clinicId,
      nombre_clinica: clinicLike?.nombre_clinica || clinicLike?.clinica?.nombre_clinica || null,
      grupoClinicaId: clinicLike?.grupoClinicaId ?? clinicLike?.clinica?.grupoClinicaId ?? null
    });
  };

  addClinic({
    clinica_id: paciente?.clinica_id,
    nombre_clinica: paciente?.clinica?.nombre_clinica,
    grupoClinicaId: paciente?.clinica?.grupoClinicaId
  });

  for (const vinculo of (paciente?.clinicasVinculadas || [])) {
    addClinic({
      clinica_id: vinculo?.clinica_id,
      nombre_clinica: vinculo?.clinica?.nombre_clinica,
      grupoClinicaId: vinculo?.clinica?.grupoClinicaId
    });
  }

  return Array.from(clinics.values());
};

const restrictEmbeddedPatientClinicScope = (patientLike, readableClinicIds) => {
  if (!patientLike) return patientLike;
  const plain = typeof patientLike.toJSON === 'function' ? patientLike.toJSON() : { ...patientLike };
  const allowed = new Set(normalizeClinicIds(readableClinicIds));
  const scoped = { ...plain };
  const primaryClinicId = Number.parseInt(String(plain.clinica_id ?? plain.clinica?.id_clinica ?? ''), 10);
  if (primaryClinicId && !allowed.has(primaryClinicId)) {
    scoped.clinica_id = null;
    scoped.clinica = null;
    // Las relaciones y tutorías pueden apuntar a una ficha de otra sede. El
    // include no trae todos sus vínculos, así que no se puede inferir de forma
    // segura que el actor la vea por otra clínica: se conserva la relación,
    // pero nunca sus datos identificativos o clínicos.
    return redactEmbeddedPatient(scoped);
  }
  if (Array.isArray(plain.clinicasVinculadas)) {
    scoped.clinicasVinculadas = plain.clinicasVinculadas.filter((link) => (
      allowed.has(Number.parseInt(String(link?.clinica_id ?? ''), 10))
    ));
  }
  return scoped;
};

const restrictPacientePayloadToClinics = (paciente, readableClinicIds, { sensitiveClinicIds = [] } = {}) => {
  const plain = typeof paciente?.toJSON === 'function' ? paciente.toJSON() : { ...(paciente || {}) };
  const allowed = new Set(normalizeClinicIds(readableClinicIds));
  const originalClinicIds = patientClinicIds(plain);
  const scopedLinks = Array.isArray(plain.clinicasVinculadas)
    ? plain.clinicasVinculadas.filter((link) => (
        allowed.has(Number.parseInt(String(link?.clinica_id ?? ''), 10))
      ))
    : [];
  const primaryClinicId = Number.parseInt(String(plain.clinica_id ?? ''), 10);
  const primaryVisible = allowed.has(primaryClinicId);
  const fallbackLink = scopedLinks[0] || null;
  const scoped = {
    ...plain,
    clinica_id: primaryVisible
      ? primaryClinicId
      : (Number.parseInt(String(fallbackLink?.clinica_id ?? ''), 10) || null),
    clinica: primaryVisible ? (plain.clinica || null) : (fallbackLink?.clinica || null),
    clinicasVinculadas: scopedLinks,
    scope_limited: originalClinicIds.some((clinicId) => !allowed.has(clinicId)),
  };

  if (Array.isArray(plain.camposPersonalizados)) {
    scoped.camposPersonalizados = scopePatientCustomFields(plain.camposPersonalizados, {
      readableClinicIds,
      sensitiveClinicIds,
      linkedClinicIds: originalClinicIds,
    });
  }
  // A precomputed historical projection must not survive a narrower scope.
  delete scoped.historialClinicCloud;
  delete scoped.historialImportado;

  if (Array.isArray(plain.relaciones)) {
    scoped.relaciones = plain.relaciones.map((relation) => ({
      ...relation,
      relacionado: restrictEmbeddedPatientClinicScope(relation?.relacionado, readableClinicIds),
    }));
  }
  if (Array.isArray(plain.tutorDe)) {
    scoped.tutorDe = plain.tutorDe.map((relation) => ({
      ...relation,
      paciente: restrictEmbeddedPatientClinicScope(relation?.paciente, readableClinicIds),
    }));
  }
  return scoped;
};

const isPacienteLinkedToClinic = (paciente, clinicaId) => {
  const targetClinicaId = parseInt(clinicaId, 10);
  if (!targetClinicaId) return false;
  return collectPacienteClinics(paciente).some((clinic) => clinic.clinica_id === targetClinicaId);
};

const resolvePacienteClinicLabel = (paciente, clinicaId) => {
  const targetClinicaId = parseInt(clinicaId, 10);
  const clinics = collectPacienteClinics(paciente);
  const preferred = clinics.find((clinic) => clinic.clinica_id !== targetClinicaId && clinic.nombre_clinica);
  return preferred?.nombre_clinica || paciente?.clinica?.nombre_clinica || null;
};

const buildDuplicateContactOrClause = ({ telefono, email, normPhone, normEmail }) => {
  const orClause = [];

  if (normPhone) {
    orClause.push({ telefono_movil: normPhone });
    if (telefono && telefono !== normPhone) {
      orClause.push({ telefono_movil: telefono });
    }
  } else if (telefono) {
    orClause.push({ telefono_movil: telefono });
  }

  if (normEmail) {
    orClause.push({ email: normEmail });
    if (email && email !== normEmail) {
      orClause.push({ email });
    }
  } else if (email) {
    orClause.push({ email });
  }

  return orClause;
};

const resolveDuplicateContactLabel = ({ normPhone, normEmail }) => {
  if (normPhone && normEmail) return 'teléfono o email';
  if (normPhone) return 'teléfono';
  if (normEmail) return 'email';
  return 'contacto';
};

const findDuplicatePaciente = async ({
  telefono,
  email,
  clinicaId,
  scope = 'grupo',
  excludePacienteId = null
}) => {
  const normPhone = normalizePhone(telefono);
  const normEmail = normalizeEmail(email);
  const contactoOr = buildDuplicateContactOrClause({ telefono, email, normPhone, normEmail });

  if (!contactoOr.length || !clinicaId) {
    return null;
  }

  const clinicaIds = await getClinicaIdsForScope(clinicaId, scope);
  const clinicIdsList = clinicaIds.map(id => parseInt(id, 10)).filter(id => !isNaN(id));
  const clinicFilter = clinicIdsList.length === 1 ? clinicIdsList[0] : { [Op.in]: clinicIdsList };
  const clinicExists = clinicIdsList.length > 0
    ? literal(`EXISTS (SELECT 1 FROM PacienteClinicas pc WHERE pc.paciente_id = Paciente.id_paciente AND pc.clinica_id IN (${clinicIdsList.join(',')}))`)
    : literal('0=1');

  const where = {
    [Op.and]: [
      { [Op.or]: contactoOr },
      {
        [Op.or]: [
          { clinica_id: clinicFilter },
          clinicExists
        ]
      }
    ]
  };

  if (excludePacienteId) {
    where[Op.and].push({ id_paciente: { [Op.ne]: excludePacienteId } });
  }

  return Paciente.findOne({
    where,
    include: [
      { model: Clinica, as: 'clinica' },
      { model: PacienteClinica, as: 'clinicasVinculadas', required: false, include: [{ model: Clinica, as: 'clinica' }] }
    ],
    distinct: true
  });
};

const buildPacienteDuplicadoPayload = ({ paciente, clinicaId, normPhone, normEmail }) => {
  const sameClinic = isPacienteLinkedToClinic(paciente, clinicaId);
  const contactLabel = resolveDuplicateContactLabel({ normPhone, normEmail });
  const clinicaNombre = sameClinic ? null : resolvePacienteClinicLabel(paciente, clinicaId);

  return {
    error: 'PACIENTE_DUPLICADO',
    message: sameClinic
      ? `Ya existe un paciente con este ${contactLabel} en esta clínica`
      : `Ya existe un paciente con este ${contactLabel} en ${clinicaNombre || 'otra clínica del grupo'}`,
    paciente,
    sameClinic,
    clinicaNombre,
    reuseCandidate: !sameClinic,
    vinculos: collectPacienteClinics(paciente)
  };
};

async function getGroupLinkCandidateForRequest(req, { paciente, clinicaId, normPhone, normEmail }) {
  const actorId = Number(req.userData?.userId);
  if (!Number.isSafeInteger(actorId) || actorId <= 0) return null;
  const [mayEdit, mayLink] = await Promise.all([
    canUserAccessFeature({ actorId, featureKey: 'patients.edit', clinicId: clinicaId }),
    canUserAccessFeature({ actorId, featureKey: GROUP_LINK_FEATURE, clinicId: clinicaId }),
  ]);
  if (!mayEdit || !mayLink) return null;
  const [sourceClinic, targetClinic] = await Promise.all([
    Clinica.findByPk(paciente.clinica_id, { attributes: ['id_clinica', 'nombre_clinica', 'grupoClinicaId'] }),
    Clinica.findByPk(clinicaId, { attributes: ['id_clinica', 'nombre_clinica', 'grupoClinicaId'] }),
  ]);
  return groupLinkCandidate({ patient: paciente, sourceClinic, targetClinic,
    contact: { telefono: normPhone, email: normEmail }, permitted: mayEdit && mayLink,
    alreadyLinked: isPacienteLinkedToClinic(paciente, clinicaId) });
}

async function revalidateGroupLinkCandidates(req, candidates, { clinicaId, normPhone, normEmail }) {
  for (const candidate of candidates) {
    const paciente = await findPacienteByIdentifier(candidate.id_paciente, {
      attributes: ['id_paciente', 'public_id', 'nombre', 'apellidos', 'numero_historia', 'clinica_id', 'telefono_movil', 'email'],
      include: [{ model: PacienteClinica, as: 'clinicasVinculadas', required: false, attributes: ['clinica_id'] }],
    });
    const current = paciente && await getGroupLinkCandidateForRequest(req, { paciente, clinicaId, normPhone, normEmail });
    if (!current || JSON.stringify(current) !== JSON.stringify(candidate)) {
      throw Object.assign(new Error('access_policy_forbidden'), { status: 403 });
    }
  }
}

const buildPacienteDuplicadoPayloadForRequest = async (req, args) => {
  const { paciente, clinicaId, normPhone, normEmail, allowGroupLinkCandidate = false } = args;
  const base = buildPacienteDuplicadoPayload(args);
  const actorId = Number(req.userData?.userId);
  const linkedClinicIds = patientClinicIds(paciente);
  const allowedClinicIds = Number.isFinite(actorId) && linkedClinicIds.length
    ? await getAccessibleClinicIdsForFeature({
        actorId,
        featureKey: 'patients.sensitive.view',
        clinicIds: linkedClinicIds,
      }).catch(() => [])
    : [];

  if (!allowedClinicIds.length) {
    // Identifying group candidates are returned only by the audited duplicate
    // GET. A create/update 409 stays redacted and the client rechecks that GET.
    const candidate = allowGroupLinkCandidate === true ? await getGroupLinkCandidateForRequest(req, args) : null;
    return {
      ...base,
      message: `Ya existe un paciente con este ${resolveDuplicateContactLabel({ normPhone, normEmail })} en otra clínica del grupo`,
      paciente: null,
      clinicaNombre: candidate?.clinicaNombre || null,
      reuseCandidate: !!candidate,
      ...(candidate ? { group_link_candidate: candidate } : {}),
      vinculos: [],
      privacy_redacted: true,
    };
  }

  const scopedPatient = restrictPacientePayloadToClinics(paciente, allowedClinicIds);
  const scopedClinicName = base.sameClinic ? null : resolvePacienteClinicLabel(scopedPatient, clinicaId);
  return {
    ...base,
    message: base.sameClinic ? base.message
      : `Ya existe un paciente con este ${resolveDuplicateContactLabel({ normPhone, normEmail })} en ${scopedClinicName || 'otra clínica del grupo'}`,
    paciente: scopedPatient,
    clinicaNombre: scopedClinicName,
    vinculos: collectPacienteClinics(scopedPatient),
    privacy_redacted: false,
  };
};

const getClinicaIdsForScope = async (clinicaId, scope) => {
  if (!clinicaId) return [];
  if (scope !== 'grupo') return [parseInt(clinicaId, 10)];

  const clinica = await Clinica.findOne({ where: { id_clinica: clinicaId } });
  if (!clinica || !clinica.grupoClinicaId) {
    return [parseInt(clinicaId, 10)];
  }
  const clinicasGrupo = await Clinica.findAll({
    where: { grupoClinicaId: clinica.grupoClinicaId },
    attributes: ['id_clinica']
  });
  return clinicasGrupo.map(c => c.id_clinica);
};

async function patientSearchScope(req) {
  const filter = String(req.query.clinica_id || '').trim();
  if (filter === 'all') {
    const readable = await allClinicsAccessibleToActor(req, 'patients.view');
    return { selectedClinicId: null, readableClinicIds: readable.length
      ? await accessibleClinicIds(req, 'patients.sensitive.view', readable) : [] };
  }
  const parts = filter.split(',').map(part => part.trim());
  if (parts.some(part => !/^\d+$/.test(part) || !Number.isSafeInteger(Number(part)) || Number(part) <= 0)) {
    throw Object.assign(new Error('clinic_id_required'), { status: 400 });
  }
  const ids = normalizeClinicIds(parts);
  const selectedClinicId = ids.length === 1 ? ids[0] : null;
  // An explicit clinic must be readable before its group can be expanded.
  if (selectedClinicId) {
    await accessibleClinicIds(req, 'patients.view', ids, { requireAll: true });
    await accessibleClinicIds(req, 'patients.sensitive.view', ids, { requireAll: true });
  }
  const requested = selectedClinicId && req.query.scope === 'grupo'
    ? await getClinicaIdsForScope(selectedClinicId, 'grupo') : ids;
  const readable = await accessibleClinicIds(req, 'patients.view', requested);
  const readableClinicIds = await accessibleClinicIds(req, 'patients.sensitive.view', readable);
  if (selectedClinicId && !readableClinicIds.includes(selectedClinicId)) {
    throw Object.assign(new Error('access_policy_forbidden'), { status: 403 });
  }
  return { selectedClinicId, readableClinicIds };
}

exports.getAllPacientes = async (req, res) => {
  try {
    const requestedLimit = Number.parseInt(String(req.query.limit || ''), 10);
    const requestedPage = Number.parseInt(String(req.query.page || ''), 10);
    const requestedOffset = Number.parseInt(String(req.query.offset || ''), 10);
    const isPaginated = Number.isInteger(requestedLimit) || Number.isInteger(requestedOffset) || Number.isInteger(requestedPage);
    const limit = isPaginated
      ? Math.min(Math.max(Number.isInteger(requestedLimit) ? requestedLimit : 80, 1), 200)
      : null;
    const offset = isPaginated
      ? Math.max(
          Number.isInteger(requestedOffset)
            ? requestedOffset
            : ((Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage - 1 : 0) * limit),
          0
        )
      : 0;
    const requestedClinicIds = req.query.clinica_id
      ? normalizeClinicIds(String(req.query.clinica_id).split(','))
      : null;
    const readableClinicIds = requestedClinicIds
      ? await accessibleClinicIds(req, 'patients.view', requestedClinicIds, { requireAll: true })
      : await allClinicsAccessibleToActor(req, 'patients.view');
    if (!readableClinicIds.length) {
      auditPatientResponse(req, {});
      return res.json(isPaginated ? { items: [], total: 0, limit, offset, has_more: false } : []);
    }

    const include = [
      { model: Clinica, as: 'clinica' },
      {
        model: PacienteClinica,
        as: 'clinicasVinculadas',
        required: false,
        include: [{ model: Clinica, as: 'clinica' }]
      },
      {
        model: PacienteRelacion,
        as: 'relaciones',
        required: false,
        include: [
          { model: Paciente, as: 'relacionado', attributes: ['id_paciente', 'nombre', 'apellidos'], include: [{ model: Clinica, as: 'clinica', attributes: ['nombre_clinica'] }] }
        ]
      },
      {
        model: PacienteRelacion,
        as: 'tutorDe',
        required: false,
        include: [
          { model: Paciente, as: 'paciente', attributes: ['id_paciente', 'nombre', 'apellidos'], include: [{ model: Clinica, as: 'clinica', attributes: ['nombre_clinica'] }] }
        ]
      }
    ];
    const clinicFilter = readableClinicIds.length === 1 ? readableClinicIds[0] : { [Op.in]: readableClinicIds };
    const clinicExists = literal(`EXISTS (SELECT 1 FROM PacienteClinicas pc WHERE pc.paciente_id = Paciente.id_paciente AND pc.clinica_id IN (${readableClinicIds.join(',')}))`);
    const whereClause = {
      [Op.or]: [
        { clinica_id: clinicFilter },
        clinicExists
      ]
    };

    const incidence = await patientIncidents.patientFilter({ db, value: req.query.incident, clinicIds: readableClinicIds });
    if (incidence) {
      if (!await canViewSensitivePatientData(req, readableClinicIds)) {
        return res.status(403).json({ code: 'patient_detail_forbidden' });
      }
      whereClause[Op.and] = [literal(incidence)];
    }

    let pacientes;
    let total = null;
    if (isPaginated) {
      const page = await Paciente.findAndCountAll({
        where: whereClause,
        attributes: ['id_paciente'],
        distinct: true,
        col: 'id_paciente',
        order: patientListOrder,
        limit,
        offset,
      });
      total = Number(page.count) || 0;
      const ids = page.rows.map((row) => row.id_paciente).filter(Boolean);
      pacientes = ids.length
        ? await Paciente.findAll({
            where: { id_paciente: { [Op.in]: ids } },
            include,
            distinct: true,
            order: patientListOrder,
          })
        : [];
    } else {
      pacientes = await Paciente.findAll({
        where: whereClause,
        include,
        distinct: true,
        order: patientListOrder
      });
    }
    await Promise.all(pacientes.map((paciente) => ensurePacientePublicId(paciente)));
    const mayViewSensitive = await canViewSensitivePatientData(req, readableClinicIds);
    const scopedPatients = pacientes.map((paciente) => (
      restrictPacientePayloadToClinics(paciente, readableClinicIds)
    ));
    const items = mayViewSensitive ? scopedPatients : scopedPatients.map(redactEmbeddedPatient);
    auditPatientResponse(req, { clinicIds: readableClinicIds, patients: items, resultCount: items.length, includesSensitive: mayViewSensitive && items.length > 0,
      checks: [{ featureKey: 'patients.view', clinicIds: readableClinicIds }, ...(mayViewSensitive ? [{ featureKey: 'patients.sensitive.view', clinicIds: readableClinicIds }] : [])] });
    if (isPaginated) {
      return res.json({
        items,
        total,
        limit,
        offset,
        has_more: offset + items.length < total,
      });
    }
    res.json(items);
  } catch (error) {
    if (error.code === 'patient_incident_filter_invalid') return res.status(400).json({ code: error.code });
    const handled = sendAccessPolicyError(error, res);
    if (handled) return handled;
    res.status(500).json({ message: 'Error retrieving pacientes', error: 'patient_read_failed' });
  }
};

exports.searchPacientes = async (req, res) => {
  try {
    const query = normalizePatientSearchQuery(req.query.q || req.query.query);
    const normPhone = normalizePhone(req.query.telefono || '');
    const normEmail = normalizeEmail(req.query.email || '');

    // No permitir búsqueda vacía para evitar devolver todo
    if (!query && !normPhone && !normEmail) {
      auditPatientResponse(req, {});
      return res.json([]);
    }

    const fieldLike = (field, term) => literal(`\`Paciente\`.\`${field}\` LIKE ${Paciente.sequelize.escape(`%${escapeLike(term)}%`)} ESCAPE '!'`);
    const history = /^\d{1,32}$/.test(query) ? query.replace(/^0+(?=\d)/, '') : null;
    const name = query && !history && !query.includes('@') && !/^[+\d\s()./-]+$/.test(query)
      ? buildPatientNameSearch(query, Paciente.sequelize, { allowSubstring: true }) : null;
    const whereOr = [];
    if (query) {
      if (history) whereOr.push({ numero_historia: history });
      if (name) whereOr.push(name.where);
      whereOr.push(fieldLike('telefono_movil', query), fieldLike('email', query));
      if (/^[+\d\s()./-]+$/.test(query)) {
        const digits = normalizePhone(query);
        if (digits && digits !== query) whereOr.push(fieldLike('telefono_movil', digits));
      }
    }
    if (normPhone) whereOr.push(fieldLike('telefono_movil', normPhone));
    if (normEmail) whereOr.push(fieldLike('email', normEmail));
    const { readableClinicIds: clinicIdsList } = await patientSearchScope(req);
    if (!clinicIdsList.length) {
      auditPatientResponse(req, {});
      return res.json([]);
    }
    const clinicFilter = clinicIdsList.length === 1 ? clinicIdsList[0] : { [Op.in]: clinicIdsList };
    const clinicExists = clinicIdsList.length > 0
      ? literal(`EXISTS (SELECT 1 FROM PacienteClinicas pc WHERE pc.paciente_id = Paciente.id_paciente AND pc.clinica_id IN (${clinicIdsList.join(',')}))`)
      : literal('0=1');

    const whereClause = {
      [Op.and]: [
        { [Op.or]: whereOr },
        {
          [Op.or]: [
            { clinica_id: clinicFilter },
            clinicExists
          ]
        }
      ]
    };

    const incidence = await patientIncidents.patientFilter({ db, value: req.query.incident, clinicIds: clinicIdsList });
    if (incidence) whereClause[Op.and].push(literal(incidence));

    const pacientes = await Paciente.findAll({
      where: whereClause,
      include: [
        { model: Clinica, as: 'clinica' },
        {
          model: PacienteClinica,
          as: 'clinicasVinculadas',
          required: false,
          include: [{ model: Clinica, as: 'clinica' }]
        }
      ],
      order: [
        ...(history ? [[literal(`\`Paciente\`.\`numero_historia\` = ${Paciente.sequelize.escape(history)}`), 'DESC']] : []),
        ...(name ? [[name.rank, 'ASC']] : []),
        ['nombre', 'ASC'], ['apellidos', 'ASC'], ['id_paciente', 'ASC'],
      ],
      limit: 20,
      distinct: true
    });
    await Promise.all(pacientes.map((paciente) => ensurePacientePublicId(paciente)));
    auditPatientResponse(req, { clinicIds: clinicIdsList, patients: pacientes, resultCount: pacientes.length, includesSensitive: pacientes.length > 0,
      checks: ['patients.view', 'patients.sensitive.view'].map(featureKey => ({ featureKey, clinicIds: clinicIdsList })) });
    res.json(pacientes.map((paciente) => (
      restrictPacientePayloadToClinics(paciente, clinicIdsList)
    )));
  } catch (error) {
    if (error.code === 'patient_incident_filter_invalid') return res.status(400).json({ code: error.code });
    const handled = sendAccessPolicyError(error, res);
    if (handled) return handled;
    res.status(500).json({ message: 'Error al buscar pacientes', error: 'patient_read_failed' });
  }
};

exports.searchPatientContactTargets = async (req, res) => {
  try {
    const query = normalizePatientSearchQuery(req.query.q || req.query.query);
    const limit = Math.min(Math.max(Number.parseInt(String(req.query.limit || '8'), 10) || 8, 1), 12);
    if (!req.query.clinica_id) {
      return res.status(400).json({ message: 'clinica_id es obligatorio' });
    }
    if (query.length < 2 && !/^\d+$/.test(query)) {
      auditPatientResponse(req, {});
      return res.json({ query, query_type: 'name', normalized_phone: null, items: [] });
    }

    const { selectedClinicId, readableClinicIds } = await patientSearchScope(req);
    const result = await findPatientContactTargets({
      query,
      clinicIds: readableClinicIds,
      selectedClinicId,
      limit,
    });
    const scopedResult = { ...result, items: result.items.map(item => ({ ...item, patient: restrictPacientePayloadToClinics(item.patient, readableClinicIds) })) };
    auditPatientResponse(req, { clinicIds: readableClinicIds, patients: scopedResult.items.map(item => item.patient), resultCount: scopedResult.items.length,
      includesSensitive: scopedResult.items.length > 0,
      checks: ['patients.view', 'patients.sensitive.view'].map(featureKey => ({ featureKey, clinicIds: readableClinicIds })) });
    return res.json(scopedResult);
  } catch (error) {
    const handled = sendAccessPolicyError(error, res);
    if (handled) return handled;
    console.error('Error searchPatientContactTargets', { code: 'patient_read_failed' });
    return res.status(500).json({ message: 'Error al buscar contactos de paciente', error: 'patient_read_failed' });
  }
};

exports.checkDuplicates = async (req, res) => {
  try {
    const { telefono, email, nombre, apellidos, clinica_id, scope = 'grupo' } = req.query;
    const normPhone = normalizePhone(telefono);
    const normEmail = normalizeEmail(email);
    const fullName = normalizeSearchTerm([nombre, apellidos].filter(Boolean).join(' '));
    if (!normPhone && !normEmail && fullName.length < 4) {
      auditPatientResponse(req, {});
      return res.json({ exists: false });
    }
    if (!clinica_id) {
      return res.status(400).json({ message: 'clinica_id es obligatorio' });
    }
    await assertPatientEditAccess(req, clinica_id);

    const criteria = buildDuplicateContactOrClause({ telefono, email, normPhone, normEmail });
    if (fullName.length >= 4) criteria.push(literal(`${accentFoldSql("TRIM(CONCAT_WS(' ', `Paciente`.`nombre`, `Paciente`.`apellidos`))")} = ${Paciente.sequelize.escape(fullName)}`));
    const groupClinics = normalizeClinicIds(await getClinicaIdsForScope(clinica_id, scope));
    const candidates = await Paciente.findAll({ where: { [Op.and]: [{ [Op.or]: criteria }, { [Op.or]: [
      { clinica_id: { [Op.in]: groupClinics } },
      literal(`EXISTS (SELECT 1 FROM PacienteClinicas pc WHERE pc.paciente_id=Paciente.id_paciente AND pc.clinica_id IN (${groupClinics.join(',') || '0'}))`),
    ] }] }, include: [{ model: Clinica, as: 'clinica' },
      { model: PacienteClinica, as: 'clinicasVinculadas', required: false, include: [{ model: Clinica, as: 'clinica' }] }],
      limit: 10, order: [['id_paciente','ASC']], distinct: true });
    if (!candidates.length) {
      auditPatientResponse(req, { clinicIds: normalizeClinicIds([clinica_id]), checks: [{ featureKey: 'patients.edit', clinicIds: normalizeClinicIds([clinica_id]) }] });
      return res.json({ exists: false });
    }

    const matches = await Promise.all(candidates.map(async candidate => {
      const reasons = [];
      if (normPhone && normalizePhone(candidate.telefono_movil) === normPhone) reasons.push('Mismo teléfono');
      if (normEmail && normalizeEmail(candidate.email) === normEmail) reasons.push('Mismo correo');
      if (fullName && normalizeSearchTerm(`${candidate.nombre} ${candidate.apellidos}`) === fullName) reasons.push('Mismo nombre');
      const payload = await buildPacienteDuplicadoPayloadForRequest(req, { paciente: candidate,
        clinicaId: parseInt(clinica_id,10), normPhone, normEmail, allowGroupLinkCandidate: true });
      return { exists: true, ...payload, reasons, contactMatch: reasons.some(reason => reason !== 'Mismo nombre') };
    }));
    matches.sort((a, b) => Number(b.contactMatch) - Number(a.contactMatch));
    const duplicatePayload = matches[0];
    const sensitiveMatches = matches.filter(match => !match.privacy_redacted);
    const groupLinkCandidates = matches.map(match => match.group_link_candidate).filter(Boolean);
    const sensitiveClinicIds = normalizeClinicIds(sensitiveMatches.flatMap(match => patientClinicIds(match.paciente)));
    const duplicateClinicIds = groupLinkCandidates.length
      ? normalizeClinicIds([clinica_id, ...sensitiveClinicIds, ...groupLinkCandidates.map(candidate => candidate.clinica_id)])
      : sensitiveClinicIds.length ? sensitiveClinicIds : normalizeClinicIds([clinica_id]);
    auditPatientResponse(req, { clinicIds: duplicateClinicIds, patients: matches.map(match => match.paciente || match.group_link_candidate).filter(Boolean), resultCount: matches.length,
      includesSensitive: sensitiveMatches.length > 0 || groupLinkCandidates.length > 0,
      checks: [{ featureKey: 'patients.edit', clinicIds: normalizeClinicIds([clinica_id]) },
        ...(sensitiveMatches.length ? [{ featureKey: 'patients.sensitive.view', clinicIds: sensitiveClinicIds }] : []),
        ...(groupLinkCandidates.length ? [{ featureKey: GROUP_LINK_FEATURE, clinicIds: normalizeClinicIds([clinica_id]) }] : [])],
      revalidate: groupLinkCandidates.length ? () => revalidateGroupLinkCandidates(req, groupLinkCandidates,
        { clinicaId: Number(clinica_id), normPhone, normEmail }) : null });
    return res.json({ exists: true, ...duplicatePayload, reasons: matches[0].reasons,
      contactMatch: matches[0].contactMatch, matches });
  } catch (error) {
    const handled = sendAccessPolicyError(error, res);
    if (handled) return handled;
    res.status(500).json({ message: 'Error al verificar duplicados', error: 'patient_read_failed' });
  }
};

exports.getConsents = async (req, res) => {
  try {
    const pacienteId = req.params.id;
    const paciente = await findPacienteByIdentifier(pacienteId, {
      include: [{ model: PacienteClinica, as: 'clinicasVinculadas', required: false }],
    });
    if (!paciente) {
      return res.status(404).json({ message: 'Paciente no encontrado' });
    }
    // La tabla legacy no identifica la clínica que originó cada documento.
    // Si el paciente pertenece también a una clínica no visible, no es posible
    // filtrar el contenido sin arriesgar una fuga entre sedes.
    await accessibleClinicIds(req, 'consents.view', patientClinicIds(paciente), { requireAll: true });

    const consents = await PacienteConsentimiento.findAll({
      where: { paciente_id: paciente.id_paciente },
      order: [['createdAt', 'DESC']]
    });
    auditPatientResponse(req, { clinicIds: patientClinicIds(paciente), patients: [paciente], resultCount: consents.length, includesSensitive: consents.length > 0,
      checks: [{ featureKey: 'consents.view', clinicIds: patientClinicIds(paciente) }], requireAllMemberships: true });
    return res.status(200).json(consents);
  } catch (error) {
    const handled = sendAccessPolicyError(error, res);
    if (handled) return handled;
    return res.status(500).json({ message: 'Error obteniendo consentimientos', error: 'patient_read_failed' });
  }
};

exports.getPacienteById = async (req, res) => {
  try {
    const paciente = await findPacienteByIdentifier(req.params.id, {
      include: [
        { model: Clinica, as: 'clinica' },
        { model: PacienteClinica, as: 'clinicasVinculadas', required: false, include: [{ model: Clinica, as: 'clinica' }] },
        {
          model: PatientCustomField,
          as: 'camposPersonalizados',
          required: false,
          attributes: ['field_key', 'label', 'value', 'value_type', 'source', 'clinica_id', 'source_column', 'last_imported_at']
        },
        {
          model: PacienteRelacion,
          as: 'relaciones',
          include: [{ model: Paciente, as: 'relacionado', include: [{ model: Clinica, as: 'clinica' }] }]
        },
        {
          model: PacienteRelacion,
          as: 'tutorDe',
          include: [{ model: Paciente, as: 'paciente', include: [{ model: Clinica, as: 'clinica' }] }]
        }
      ]
    });
    if (!paciente) {
      return res.status(404).json({ message: 'Paciente not found' });
    }
    const readableClinicIds = await accessibleClinicIds(req, 'patients.view', patientClinicIds(paciente));
    const mayViewSensitive = await canViewSensitivePatientData(req, readableClinicIds);
    if (!mayViewSensitive) {
      return res.status(403).json({
        message: 'El detalle del paciente no está disponible para este rol',
        error: 'patient_detail_forbidden',
      });
    }
    await ensurePacientePublicId(paciente);
    // The `every` sensitive permission check above covers every readable
    // patient membership. A row from another (or unknown) clinic is still
    // excluded before either the raw value or its read-only view is returned.
    const scopedPatient = restrictPacientePayloadToClinics(paciente, readableClinicIds, { sensitiveClinicIds: readableClinicIds });
    const historyClinics = [
      { clinica_id: scopedPatient.clinica_id, nombre_clinica: scopedPatient.clinica?.nombre_clinica },
      ...(scopedPatient.clinicasVinculadas || []).map(link => ({ clinica_id: link.clinica_id, nombre_clinica: link.clinica?.nombre_clinica })),
    ];
    const payload = {
      ...scopedPatient,
      historialClinicCloud: buildClinicCloudPatientHistory(scopedPatient.camposPersonalizados, { clinics: historyClinics }),
      ...await getPacienteAppointmentBounds(paciente.id_paciente, readableClinicIds),
      incidents: await patientIncidents.summary({ db, patientId: paciente.id_paciente, clinicIds: readableClinicIds }),
      contact_restrictions: await getActiveContactRestrictionsForPatient({
        clinicIds: readableClinicIds,
        patientId: paciente.id_paciente,
        phone: paciente.telefono_movil,
      }),
    };
    auditPatientResponse(req, { clinicIds: readableClinicIds, patients: [payload], resultCount: 1, includesSensitive: true,
      checks: ['patients.view', 'patients.sensitive.view'].map(featureKey => ({ featureKey, clinicIds: readableClinicIds })) });
    res.json(payload);
  } catch (error) {
    const handled = sendAccessPolicyError(error, res);
    if (handled) return handled;
    res.status(500).json({ message: 'Error retrieving paciente', error: 'patient_read_failed' });
  }
};

// Imported clinical archives share the normal patient/clinic sensitive ACL.
// They never create an encounter and are not exposed as editable custom fields.
async function importedPatientContext(req,{requireFinancial=false}={}) {
  const clinicId = Number(req.query.clinic_id);
  if (!Number.isSafeInteger(clinicId) || clinicId <= 0) throw Object.assign(Error('imported_history_clinic_required'), { status: 400 });
  const paciente = await findPacienteByIdentifier(req.params.id, {
    include: [{ model: PacienteClinica, as: 'clinicasVinculadas', required: false }],
  });
  if (!paciente) throw Object.assign(Error('patient_not_found'), { status: 404 });
  if (!patientClinicIds(paciente).includes(clinicId)) throw Object.assign(Error('patient_clinic_forbidden'), { status: 403 });
  const readableClinicIds = await accessibleClinicIds(req, 'patients.view', [clinicId]);
  if (!readableClinicIds.includes(clinicId) || !await canViewSensitivePatientData(req, [clinicId])) {
    throw Object.assign(Error('patient_sensitive_data_forbidden'), { status: 403 });
  }
  const mayViewFinancial=await canUserAccessFeature({actorId:Number(req.userData?.userId),featureKey:'billing.reports.view',clinicId}).catch(()=>false);
  if(requireFinancial&&!mayViewFinancial)throw Object.assign(Error('imported_history_economy_forbidden'),{status:403,
    details:{feature_key:'billing.reports.view',clinic_ids:[clinicId]}});
  const fields = await PatientCustomField.findAll({
    where: { paciente_id: paciente.id_paciente, clinica_id: clinicId, source: { [Op.in]: ['cliniccloud','eurodent'] } },
    attributes: ['field_key','label','value','value_type','source','clinica_id','source_column','last_imported_at'],
    order: [['id','ASC']], raw: true,
  });
  const imported = await sequelize.query(`SELECT r.id,r.clinic_id,r.source_key,r.record_json,r.imported_at,
      i.source_system,i.source_instance,i.source_patient_id
    FROM PatientImportedSourceRecords r INNER JOIN PatientImportedIdentities i ON i.id=r.identity_id
      AND i.patient_id=r.patient_id AND i.clinic_id=r.clinic_id
    WHERE r.patient_id=:patientId AND r.clinic_id=:clinicId ORDER BY r.id`,
    {replacements:{patientId:paciente.id_paciente,clinicId},type:QueryTypes.SELECT});
  fields.push(...imported.map(row=>({clinica_id:row.clinic_id,source:row.source_system,
    archive_source_instance:row.source_instance,archive_source_patient_id:row.source_patient_id,archive_source_key:row.source_key,
    field_key:String(row.id),value:row.record_json,last_imported_at:row.imported_at})));
  return { paciente, clinicId, fields, mayViewFinancial };
}
exports.getImportedPatientHistory = async (req,res) => {
  try {
    const scope=validateImportedHistoryScope(req.query.scope);
    const {paciente,clinicId,fields,mayViewFinancial} = await importedPatientContext(req,{requireFinancial:scope==='economy'});
    const payload = paginateExternalHistory(redactImportedHistoryFinancials(buildExternalPatientHistory(fields),{mayViewFinancial}),req.query);
    auditPatientResponse(req,{clinicIds:[clinicId],patients:[paciente],resultCount:payload.entries.length,includesSensitive:true,
      checks:['patients.view','patients.sensitive.view',...(scope==='economy'?['billing.reports.view']:[])].map(featureKey=>({featureKey,clinicIds:[clinicId]}))});
    return res.json(payload);
  } catch (error) {
    const handled=sendAccessPolicyError(error,res);if(handled)return handled;
    const status=[400,403,404].includes(error.status)?error.status:500;
    return res.status(status).json({message:'No se ha podido consultar el histórico importado',error:status===500?'imported_history_read_failed':error.message});
  }
};
exports.getImportedPatientCatalog = async (req,res) => {
  try{
    const {paciente,clinicId}=await importedPatientContext(req);
    const catalogs=await sequelize.query(`SELECT DISTINCT c.* FROM ImportedClinicalCatalogs c
      INNER JOIN PatientImportedIdentities i ON i.catalog_id=c.id AND i.clinic_id=c.clinic_id
      WHERE i.patient_id=:patientId AND i.clinic_id=:clinicId ORDER BY c.id DESC`,
      {replacements:{patientId:paciente.id_paciente,clinicId},type:QueryTypes.SELECT});
    const payload=buildImportedClinicalCatalog(catalogs);
    auditPatientResponse(req,{clinicIds:[clinicId],patients:[paciente],resultCount:payload.items.length,includesSensitive:true,
      checks:['patients.view','patients.sensitive.view'].map(featureKey=>({featureKey,clinicIds:[clinicId]}))});
    return res.json(payload);
  }catch(error){
    const handled=sendAccessPolicyError(error,res);if(handled)return handled;
    const status=[400,403,404].includes(error.status)?error.status:500;
    return res.status(status).json({message:'No se ha podido consultar el catálogo importado',error:status===500?'imported_catalog_read_failed':error.message});
  }
};
exports.getImportedPatientOdontogram = async (req,res) => {
  try {
    const {paciente,clinicId,fields}=await importedPatientContext(req);
    const {projectEurodentOdontogram}=require('../lib/eurodent-odontogram');
    const at=req.query.at;
    if(at && (!/^\d{4}-\d{2}-\d{2}$/.test(at) || !require('../lib/cliniccloud-patient-history').dateOnly(at))) {
      throw Object.assign(Error('imported_odontogram_date_invalid'),{status:400});
    }
    const envelopes=eurodentEnvelopes(fields).map(item=>item.envelope).filter(row=>!at || !row.record.Fecha
      || (require('../lib/cliniccloud-patient-history').dateOnly(row.record.Fecha)||'')<=at);
    const payload=projectEurodentOdontogram(envelopes,{cutoff:at||null,source_instance:envelopes[0]?.source_instance||null});
    auditPatientResponse(req,{clinicIds:[clinicId],patients:[paciente],resultCount:envelopes.length,includesSensitive:true,
      checks:['patients.view','patients.sensitive.view'].map(featureKey=>({featureKey,clinicIds:[clinicId]}))});
    return res.json(payload);
  }catch(error){
    const handled=sendAccessPolicyError(error,res);if(handled)return handled;
    const status=[400,403,404].includes(error.status)?error.status:500;
    return res.status(status).json({message:'No se ha podido consultar el odontograma importado',error:status===500?'imported_odontogram_read_failed':error.message});
  }
};

exports.getPacienteActivity = async (req, res) => {
  try {
    const paciente = await findPacienteByIdentifier(req.params.id, {
      attributes: ['id_paciente', 'public_id', 'clinica_id', 'fecha_alta', 'createdAt'],
      include: [{ model: PacienteClinica, as: 'clinicasVinculadas', required: false, attributes: ['clinica_id'] }],
    });
    if (!paciente) {
      return res.status(400).json({ message: 'Paciente inválido' });
    }
    const readableClinicIds = await accessibleClinicIds(req, 'patients.view', patientClinicIds(paciente));
    if (!await canViewSensitivePatientData(req, readableClinicIds)) {
      return res.status(403).json({
        message: 'El registro clínico del paciente no está disponible para este rol',
        error: 'patient_sensitive_data_forbidden',
      });
    }
    const pacienteId = Number(paciente.id_paciente);

    const [citas, operationalEvents] = await Promise.all([
      CitaPaciente.findAll({
        where: {
          paciente_id: pacienteId,
          clinica_id: { [Op.in]: readableClinicIds },
        },
        attributes: [
          'id_cita',
          'paciente_id',
          'clinica_id',
          'lead_intake_id',
          'estado',
          'inicio',
          'tipo_cita',
          'motivo',
          'nota',
          'created_at',
          'updated_at',
          'created_by',
          'updated_by',
        ],
        include: [
          { model: Paciente, as: 'paciente', attributes: ['id_paciente', 'telefono_movil'], required: false },
          { model: Tratamiento, as: 'tratamiento', attributes: ['id_tratamiento', 'nombre'], required: false },
          { model: Clinica, as: 'clinica', attributes: ['id_clinica', 'configuracion'], required: false },
          {
            model: LeadIntake,
            as: 'lead',
            attributes: ['id', 'source', 'source_detail', 'page_url'],
            required: false,
          },
        ],
        order: [['inicio', 'DESC']],
      }),
      PatientOperationalEvent
        ? PatientOperationalEvent.findAll({
            where: {
              patient_id: pacienteId,
              clinic_id: { [Op.in]: readableClinicIds },
              event_type: { [Op.in]: [...Object.values(PATIENT_EVENT_TYPES), APPOINTMENT_STATUS_EVENT_TYPE, APPOINTMENT_STAFF_EVENT_TYPE, APPOINTMENT_IMPORT_EVENT_TYPE, APPOINTMENT_PROGRAM_EVENT_TYPE] },
            },
            attributes: [
              'id',
              'clinic_id',
              'actor_user_id',
              'event_type',
              'source',
              'channel',
              'metadata',
              'occurred_at',
            ],
            order: [['occurred_at', 'DESC'], ['id', 'DESC']],
            raw: true,
          })
        : Promise.resolve([]),
    ]);

    const actorIds = Array.from(new Set(
      [
        ...citas.flatMap((cita) => [Number(cita.created_by), Number(cita.updated_by)]),
        ...operationalEvents.map((event) => Number(event.actor_user_id)),
      ]
        .filter((id) => Number.isFinite(id) && id > 0)
    ));

    const usuarios = actorIds.length
      ? await Usuario.findAll({
          where: { id_usuario: { [Op.in]: actorIds } },
          attributes: ['id_usuario', 'nombre', 'apellidos', 'email_usuario'],
          raw: true,
        })
      : [];

    const usuariosById = new Map(usuarios.map((usuario) => [Number(usuario.id_usuario), usuario]));
    const appointmentsById = new Map(citas.map(cita => [Number(cita.id_cita), cita]));
    const items = [];
    const appointmentsWithStatusHistory = new Set(
      operationalEvents
        .filter((event) => event.event_type === APPOINTMENT_STATUS_EVENT_TYPE)
        .map((event) => Number(event?.metadata?.appointment_id))
        .filter((id) => Number.isFinite(id) && id > 0)
    );

    const operationalEventConfig = {
      [PATIENT_EVENT_TYPES.manualAppointmentNotice]: {
        tipo:'appointment_manual_notice_requested',titulo:'Reenvío manual de datos de cita',
        icono:'heroicons_outline:paper-airplane',color:'info',
        descripcion:()=> 'Se ha solicitado reenviar los datos actuales de la cita. La entrega se muestra en el mensaje de WhatsApp.',
      },
      [PATIENT_EVENT_TYPES.phoneChanged]: {
        tipo: 'patient_phone_changed', titulo: 'Teléfono del paciente actualizado',
        icono: 'heroicons_outline:arrows-right-left', color: 'info',
        descripcion: (_source, metadata) => `${metadata.previous_phone || 'Sin teléfono'} → ${metadata.current_phone || 'Sin teléfono'}. El historial del número anterior se conserva.`,
      },
      [PATIENT_EVENT_TYPES.created]: {
        tipo: 'patient_created',
        titulo: 'Alta del paciente',
        icono: 'heroicons_outline:user-plus',
        color: 'success',
        descripcion: (sourceLabel) => `Paciente creado desde ${sourceLabel}.`,
      },
      [PATIENT_EVENT_TYPES.clinicLinked]: {
        tipo: 'patient_clinic_linked', titulo: 'Paciente vinculado a esta clínica',
        icono: 'heroicons_outline:link', color: 'info',
        descripcion: () => 'Se ha vinculado su ficha a esta clínica, conservando su número de historia.',
      },
      [PATIENT_EVENT_TYPES.identityReconciled]: {
        tipo: 'patient_identity_reconciled', titulo: 'Ficha reconciliada',
        icono: 'heroicons_outline:arrows-right-left', color: 'info',
        descripcion: () => 'Se ha reconciliado una ficha duplicada, conservando la cita y el historial.',
      },
      [PATIENT_EVENT_TYPES.whatsappAuthorized]: {
        tipo: 'patient_whatsapp_contact_authorized',
        titulo: 'Contacto por WhatsApp autorizado',
        icono: 'heroicons_outline:shield-check',
        color: 'info',
        descripcion: (sourceLabel) => `Autorización registrada desde ${sourceLabel}.`,
      },
      [PATIENT_EVENT_TYPES.whatsappConversationStarted]: {
        tipo: 'patient_whatsapp_conversation_started',
        titulo: 'Conversación de WhatsApp iniciada',
        icono: 'heroicons_outline:chat-bubble-left-right',
        color: 'info',
        descripcion: (sourceLabel) => `Inicio registrado desde ${sourceLabel}.`,
      },
    };

    for (const event of operationalEvents) {
      if ([APPOINTMENT_STATUS_EVENT_TYPE, APPOINTMENT_STAFF_EVENT_TYPE, APPOINTMENT_IMPORT_EVENT_TYPE, APPOINTMENT_PROGRAM_EVENT_TYPE].includes(event.event_type)) {
        const actor = usuariosById.get(Number(event.actor_user_id));
        items.push(serializeAppointmentStatusActivity(event, {
          patientId: pacienteId,
          actorName: buildActorLabel(actor),
          appointment: appointmentsById.get(Number(event.metadata?.appointment_id)) || null,
          timezone: require('../lib/availability-calendar').resolveClinicTimezone(appointmentsById.get(Number(event.metadata?.appointment_id))?.clinica),
        }));
        continue;
      }
      const config = operationalEventConfig[event.event_type];
      if (!config) continue;
      const actor = usuariosById.get(Number(event.actor_user_id));
      const sourceLabel = patientOperationalSourceLabel(event.source);
      items.push({
        id: `patient-operation-${event.id}`,
        pacienteId: String(pacienteId),
        fecha: event.occurred_at,
        tipo: config.tipo,
        titulo: config.titulo,
        descripcion: config.descripcion(sourceLabel, event.metadata || {}),
        icono: config.icono,
        color: config.color,
        usuarioId: actor ? String(actor.id_usuario) : 'system',
        usuarioNombre: buildActorLabel(actor),
        detalles: {
          source: event.source,
          sourceLabel,
          channel: event.channel || null,
          ...(event.metadata && typeof event.metadata === 'object' ? event.metadata : {}),
        },
      });
    }

    if (!operationalEvents.some((event) => event.event_type === PATIENT_EVENT_TYPES.created)) {
      const patientCreatedAt = new Date(paciente.fecha_alta || paciente.createdAt);
      const leadCreationAppointment = citas
        .map((row) => (typeof row.get === 'function' ? row.get({ plain: true }) : row))
        .filter((cita) => {
          if (!cita?.lead_intake_id || !cita?.lead) return false;
          const appointmentCreatedAt = new Date(cita.created_at || cita.inicio);
          return Number.isFinite(patientCreatedAt.getTime())
            && Number.isFinite(appointmentCreatedAt.getTime())
            && Math.abs(appointmentCreatedAt.getTime() - patientCreatedAt.getTime()) <= 10 * 60 * 1000;
        })
        .sort((left, right) => new Date(left.created_at || left.inicio).getTime() - new Date(right.created_at || right.inicio).getTime())[0];

      if (leadCreationAppointment) {
        const actor = usuariosById.get(Number(leadCreationAppointment.created_by));
        const sourceDetail = String(leadCreationAppointment.lead?.source_detail || '').trim().toLowerCase();
        const sourceLabel = sourceDetail.includes('chatbot')
          ? 'el chatbot de la web'
          : 'un lead de la web';
        items.push({
          id: `patient-created-from-lead-${pacienteId}`,
          pacienteId: String(pacienteId),
          fecha: paciente.fecha_alta || paciente.createdAt,
          tipo: 'patient_created',
          titulo: 'Alta del paciente',
          descripcion: `Paciente creado al agendar una cita desde ${sourceLabel}.`,
          icono: 'heroicons_outline:user-plus',
          color: 'success',
          usuarioId: actor ? String(actor.id_usuario) : 'system',
          usuarioNombre: buildActorLabel(actor),
          detalles: {
            source: 'lead_appointment',
            sourceLabel,
            mode: 'appointment_from_lead',
            lead_id: leadCreationAppointment.lead_intake_id,
            appointment_id: leadCreationAppointment.id_cita,
            lead_source: leadCreationAppointment.lead?.source || null,
            lead_source_detail: leadCreationAppointment.lead?.source_detail || null,
          },
        });
      } else {
        items.push({
          id: `patient-created-legacy-${pacienteId}`,
          pacienteId: String(pacienteId),
          fecha: paciente.fecha_alta || paciente.createdAt,
          tipo: 'patient_created_legacy',
          titulo: 'Alta del paciente',
          descripcion: 'Registro anterior a la trazabilidad de altas; no consta el usuario ni el modo de creación.',
          icono: 'heroicons_outline:user-plus',
          color: 'info',
          usuarioId: 'legacy',
          usuarioNombre: null,
          detalles: {
            source: 'legacy',
            sourceLabel: 'No disponible',
          },
        });
      }
    }
    for (const citaRow of citas) {
      const cita = typeof citaRow.get === 'function' ? citaRow.get({ plain: true }) : citaRow;
      const createdByUser = usuariosById.get(Number(cita.created_by));
      const createdDescriptions = buildAppointmentActivityDescription({
        telefono: cita?.paciente?.telefono_movil || null,
        inicio: cita.inicio,
        tratamiento: cita?.tratamiento?.nombre || null,
      });
      const importedHistorical = isImportedHistoricalAppointment(cita);
      items.push({
        id: importedHistorical
          ? `historical-treatment-imported-${cita.id_cita}`
          : `appointment-created-${cita.id_cita}`,
        pacienteId: String(pacienteId),
        fecha: cita.created_at || cita.inicio,
        tipo: importedHistorical ? 'historical_treatment_imported' : 'appointment_created',
        titulo: importedHistorical ? 'Tratamiento histórico importado' : 'Cita agendada',
        descripcion: createdDescriptions.plain,
        descripcion_html: createdDescriptions.html,
        icono: importedHistorical ? 'heroicons_outline:archive-box' : 'heroicons_outline:calendar-days',
        color: 'info',
        citaId: String(cita.id_cita),
        usuarioId: createdByUser ? String(createdByUser.id_usuario) : 'system',
        usuarioNombre: buildActorLabel(createdByUser),
        detalles: {
          estado: cita.estado || null,
          importado: importedHistorical,
        },
      });

      if (importedHistorical) {
        continue;
      }

      if (appointmentsWithStatusHistory.has(Number(cita.id_cita))) {
        continue;
      }

      const updatedById = Number(cita.updated_by);
      const updatedAt = cita.updated_at ? new Date(cita.updated_at).getTime() : null;
      const createdAt = cita.created_at ? new Date(cita.created_at).getTime() : null;
      if (!updatedAt || !createdAt || updatedAt <= createdAt) {
        continue;
      }

      const eventTypeByStatus = {
        info_enviada: 'appointment_info_sent',
        info_confirmada: 'appointment_confirmed',
        recordatorio_enviado: 'appointment_reminder_sent',
        recordatorio_confirmado: 'appointment_confirmed',
        cambio_solicitado: 'appointment_change_requested',
        ha_acudido: 'appointment_arrived',
        en_atencion: 'appointment_care_started',
        completada: 'appointment_completed',
        cancelada: 'appointment_cancelled',
        no_asistio: 'appointment_no_show',
        reprogramada: 'appointment_rescheduled',
      };
      const titleByStatus = {
        info_enviada: 'Datos de la cita enviados',
        info_confirmada: 'Cita confirmada',
        recordatorio_enviado: 'Recordatorio enviado',
        recordatorio_confirmado: 'Cita confirmada por el paciente',
        cambio_solicitado: 'Cambio de cita solicitado',
        ha_acudido: 'Ha acudido',
        en_atencion: 'Atención iniciada',
        completada: 'Atención finalizada',
        cancelada: 'Cita cancelada',
        no_asistio: 'Paciente no acude',
        reprogramada: 'Cita reprogramada',
      };
      const iconByStatus = {
        info_enviada: 'heroicons_outline:paper-airplane',
        info_confirmada: 'heroicons_outline:check-badge',
        recordatorio_enviado: 'heroicons_outline:bell-alert',
        recordatorio_confirmado: 'heroicons_outline:hand-thumb-up',
        cambio_solicitado: 'heroicons_outline:arrow-path-rounded-square',
        ha_acudido: 'heroicons_outline:check',
        en_atencion: 'heroicons_outline:clipboard-document-list',
        completada: 'heroicons_outline:check-circle',
        cancelada: 'heroicons_outline:x-circle',
        no_asistio: 'heroicons_outline:hand-thumb-down',
        reprogramada: 'heroicons_outline:arrow-path-rounded-square',
      };
      const eventType = eventTypeByStatus[cita.estado];
      if (!eventType) {
        continue;
      }

      const updatedByUser = usuariosById.get(updatedById);
      const updatedDescriptions = buildAppointmentActivityDescription({
        telefono: cita?.paciente?.telefono_movil || null,
        inicio: cita.inicio,
        tratamiento: cita?.tratamiento?.nombre || null,
        estado: cita.estado,
      });
      items.push({
        id: `appointment-status-${cita.id_cita}-${cita.estado}`,
        pacienteId: String(pacienteId),
        fecha: cita.updated_at,
        tipo: eventType,
        titulo: titleByStatus[cita.estado] || 'Estado de cita actualizado',
        descripcion: updatedDescriptions.plain,
        descripcion_html: updatedDescriptions.html,
        icono: iconByStatus[cita.estado] || 'heroicons_outline:check-badge',
        color: ['cambio_solicitado', 'cancelada', 'no_asistio'].includes(cita.estado)
          ? 'warning'
          : (['info_enviada', 'recordatorio_enviado', 'reprogramada'].includes(cita.estado) ? 'info' : 'success'),
        citaId: String(cita.id_cita),
        usuarioId: updatedByUser ? String(updatedByUser.id_usuario) : 'system',
        usuarioNombre: buildActorLabel(updatedByUser),
        detalles: {
          estado: cita.estado,
          care_lifecycle_version: 2,
        },
      });
    }

    if (EconomicBudget && EconomicBudgetSignatureRequest) {
      const budgets = await EconomicBudget.findAll({
        where: {
          patient_id: pacienteId,
          clinic_id: { [Op.in]: readableClinicIds },
        },
        attributes: [
          'id',
          'public_id',
          'number',
          'status',
          'accepted_amount',
          'presented_at',
          'responded_at',
          'created_at',
          'updated_at',
          'created_by',
          'updated_by',
        ],
        order: [['updated_at', 'DESC'], ['id', 'DESC']],
        limit: 40,
      });
      const budgetPlainRows = budgets.map((budget) => (typeof budget.get === 'function' ? budget.get({ plain: true }) : budget));
      const budgetIds = budgetPlainRows.map((budget) => Number(budget.id)).filter((id) => Number.isFinite(id) && id > 0);
      const budgetById = new Map(budgetPlainRows.map((budget) => [Number(budget.id), budget]));
      const signatureRequests = budgetIds.length
        ? await EconomicBudgetSignatureRequest.findAll({
            where: { budget_id: { [Op.in]: budgetIds } },
            order: [['created_at', 'DESC'], ['id', 'DESC']],
            limit: 80,
          })
        : [];

      for (const budget of budgetPlainRows) {
        const status = String(budget.status || '').trim().toLowerCase();
        if (!['presented', 'accepted', 'partially_accepted'].includes(status)) {
          continue;
        }
        const at = status === 'presented'
          ? (budget.presented_at || budget.updated_at || budget.created_at)
          : (budget.responded_at || budget.updated_at || budget.created_at);
        const descriptions = buildBudgetActivityDescription({ budget, status });
        items.push({
          id: `economic-budget-${budget.public_id}-${status}`,
          pacienteId: String(pacienteId),
          fecha: at,
          tipo: status === 'presented' ? 'economic_budget_pending_acceptance' : 'economic_budget_accepted',
          titulo: status === 'presented'
            ? 'Presupuesto pendiente de aceptación'
            : (status === 'partially_accepted' ? 'Presupuesto aceptado parcialmente' : 'Presupuesto aceptado'),
          descripcion: descriptions.plain,
          descripcion_html: descriptions.html,
          icono: status === 'presented' ? 'heroicons_outline:document-text' : 'heroicons_outline:document-check',
          color: status === 'presented' ? 'warning' : 'success',
          usuarioId: budget.updated_by ? String(budget.updated_by) : (budget.created_by ? String(budget.created_by) : 'system'),
          usuarioNombre: 'Sistema',
          detalles: {
            budgetId: budget.public_id,
            budgetNumber: budget.number,
            status,
          },
        });
      }

      for (const requestRow of signatureRequests) {
        const request = typeof requestRow.get === 'function' ? requestRow.get({ plain: true }) : requestRow;
        const budget = budgetById.get(Number(request.budget_id)) || {};
        const descriptions = buildBudgetActivityDescription({ budget, request });
        const baseDetails = {
          budgetId: budget.public_id || null,
          budgetNumber: budget.number || null,
          signatureRequestId: request.public_id,
          channel: request.channel,
          recipient: request.recipient || null,
          status: request.status,
          publicUrl: request.public_url || null,
        };
        const sentAt = request.sent_at || request.created_at;
        if (sentAt) {
          items.push({
            id: `economic-budget-signature-sent-${request.public_id}`,
            pacienteId: String(pacienteId),
            fecha: sentAt,
            tipo: request.status === 'failed' ? 'economic_budget_signature_failed' : 'economic_budget_signature_sent',
            titulo: request.status === 'failed' ? 'Envío de presupuesto fallido' : 'Presupuesto enviado a firma',
            descripcion: descriptions.plain,
            descripcion_html: descriptions.html,
            icono: request.status === 'failed' ? 'heroicons_outline:exclamation-triangle' : 'heroicons_outline:paper-airplane',
            color: request.status === 'failed' ? 'warning' : 'info',
            usuarioId: request.created_by ? String(request.created_by) : 'system',
            usuarioNombre: 'Sistema',
            detalles: baseDetails,
          });
        }
        if (request.viewed_at) {
          items.push({
            id: `economic-budget-signature-viewed-${request.public_id}`,
            pacienteId: String(pacienteId),
            fecha: request.viewed_at,
            tipo: 'economic_budget_signature_viewed',
            titulo: 'Presupuesto abierto por el paciente',
            descripcion: descriptions.plain,
            descripcion_html: descriptions.html,
            icono: 'heroicons_outline:eye',
            color: 'info',
            usuarioId: 'system',
            usuarioNombre: 'Sistema',
            detalles: baseDetails,
          });
        }
        if (request.signed_at) {
          items.push({
            id: `economic-budget-signature-signed-${request.public_id}`,
            pacienteId: String(pacienteId),
            fecha: request.signed_at,
            tipo: 'economic_budget_signature_signed',
            titulo: 'Presupuesto firmado',
            descripcion: descriptions.plain,
            descripcion_html: descriptions.html,
            icono: 'heroicons_outline:document-check',
            color: 'success',
            usuarioId: 'system',
            usuarioNombre: 'Sistema',
            detalles: baseDetails,
          });
        }
      }
    }

    const reviewEvents = await sequelize.query(
      `
      SELECT
        e.id,
        e.event_type,
        e.channel,
        e.payload,
        e.occurred_at,
        l.name AS list_name,
        i.name AS item_name,
        i.clinica_id,
        cl.nombre_clinica AS clinic_name
      FROM MarketingPatientContactEvents e
      INNER JOIN MarketingPatientLists l ON l.id = e.list_id
      LEFT JOIN MarketingPatientListItems i ON i.id = e.item_id
      LEFT JOIN Clinicas cl ON cl.id_clinica = COALESCE(i.clinica_id, l.clinica_id)
      WHERE COALESCE(e.paciente_id, i.paciente_id) = :pacienteId
        AND COALESCE(i.clinica_id, l.clinica_id) IN (:readableClinicIds)
        AND e.event_type IN (
          'review_rating_received',
          'review_rating_followup_sent',
          'review_private_feedback_received',
          'google_review_matched'
        )
        AND NOT (
          e.event_type = 'review_private_feedback_received'
          AND EXISTS (
            SELECT 1
            FROM MarketingPatientContactEvents re
            WHERE re.list_id = e.list_id
              AND re.item_id = e.item_id
              AND re.event_type IN ('review_rating_received', 'review_request_rating')
              AND JSON_UNQUOTE(JSON_EXTRACT(re.payload, '$.inbound_message_id')) = JSON_UNQUOTE(JSON_EXTRACT(e.payload, '$.inbound_message_id'))
          )
        )
      ORDER BY e.occurred_at DESC
      LIMIT 60
      `,
      { replacements: { pacienteId, readableClinicIds }, type: QueryTypes.SELECT }
    );

    const reviewEventConfig = {
      review_rating_received: {
        tipo: 'review_rating_received',
        titulo: 'Valoración privada recibida',
        icono: 'heroicons_outline:star',
        color: 'success',
      },
      review_rating_followup_sent: {
        tipo: 'review_rating_followup_sent',
        titulo: 'Respuesta de reseña enviada',
        icono: 'heroicons_outline:paper-airplane',
        color: 'info',
      },
      review_private_feedback_received: {
        tipo: 'review_private_feedback_received',
        titulo: 'Motivo privado recibido',
        icono: 'heroicons_outline:chat-bubble-left-ellipsis',
        color: 'warning',
      },
      google_review_matched: {
        tipo: 'google_review_matched',
        titulo: 'Reseña de Google vinculada',
        icono: 'brand:google-business-profile',
        color: 'success',
      },
    };

    for (const event of reviewEvents) {
      const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
      const kind = String(payload.kind || '').trim();
      const rating = Number(payload.rating || payload.star_rating || 0) || null;
      const reason = event.event_type === 'review_private_feedback_received' || event.event_type === 'google_review_matched'
        ? String(payload.content || payload.content_preview || '').trim()
        : '';
      const config = reviewEventConfig[event.event_type] || reviewEventConfig.review_rating_received;
      const title = event.event_type === 'review_rating_followup_sent'
        ? (kind === 'review_google_link_followup' ? 'Enlace de Google enviado' : 'Motivo privado solicitado')
        : config.titulo;
      const descriptions = buildReviewActivityDescription({
        rating,
        reason,
        reviewerName: payload.reviewer_name || null,
        clinicName: event.clinic_name || null,
      });

      items.push({
        id: `review-${event.id}`,
        pacienteId: String(pacienteId),
        fecha: event.occurred_at,
        tipo: config.tipo,
        titulo: title,
        descripcion: descriptions.plain,
        descripcion_html: descriptions.html,
        icono: config.icono,
        color: config.color,
        usuarioId: 'system',
        usuarioNombre: 'Sistema',
        detalles: {
          channel: event.channel || null,
          listName: event.list_name || null,
          rating,
          kind: kind || null,
        },
      });
    }

    const nutritionClinicIds = PatientNutritionReport && PatientNutritionMeasurement
      ? await getAccessibleClinicIdsForFeature({
          actorId: Number(req.userData?.userId),
          featureKey: 'nutrition.workspace.view',
          clinicIds: readableClinicIds,
        }).catch(() => [])
      : [];

    if (nutritionClinicIds.length) {
      try {
        const nutritionReports = await PatientNutritionReport.findAll({
          where: {
            patient_id: pacienteId,
            clinic_id: { [Op.in]: nutritionClinicIds },
            status: 'final',
          },
          attributes: [
            'id',
            'public_id',
            'measurement_id',
            'appointment_id',
            'treatment_id',
            'report_type',
            'title',
            'status',
            'formula_version',
            'snapshot_hash',
            'storage_strategy',
            'finalized_by',
            'finalized_at',
          ],
          include: [
            PatientNutritionMeasurement
              ? {
                  model: PatientNutritionMeasurement,
                  as: 'measurement',
                  attributes: ['id', 'profile_code', 'measured_at'],
                  required: false,
                }
              : null,
            Tratamiento
              ? {
                  model: Tratamiento,
                  as: 'treatment',
                  attributes: ['id_tratamiento', 'nombre'],
                  required: false,
                }
              : null,
            Usuario
              ? {
                  model: Usuario,
                  as: 'finalizedBy',
                  attributes: ['id_usuario', 'nombre', 'apellidos', 'email_usuario'],
                  required: false,
                }
              : null,
          ].filter(Boolean),
          order: [['finalized_at', 'DESC'], ['id', 'DESC']],
          limit: 20,
        });

        for (const reportRow of nutritionReports) {
          const report = typeof reportRow.get === 'function' ? reportRow.get({ plain: true }) : reportRow;
          const descriptions = buildNutritionReportActivityDescription({
            report,
            measurement: report.measurement || null,
            treatment: report.treatment || null,
          });
          const finalizedByUser = report.finalizedBy || usuariosById.get(Number(report.finalized_by));
          items.push({
            id: `nutrition-report-final-${report.id}`,
            pacienteId: String(pacienteId),
            fecha: report.finalized_at,
            tipo: 'nutrition_report_finalized',
            titulo: 'Informe de Nutrición cerrado',
            descripcion: descriptions.plain,
            descripcion_html: descriptions.html,
            icono: 'heroicons_outline:document-chart-bar',
            color: 'success',
            citaId: report.appointment_id ? String(report.appointment_id) : undefined,
            usuarioId: finalizedByUser ? String(finalizedByUser.id_usuario) : 'system',
            usuarioNombre: buildActorLabel(finalizedByUser),
            detalles: {
              reportId: report.id,
              reportPublicId: report.public_id || null,
              measurementId: report.measurement_id || null,
              appointmentId: report.appointment_id || null,
              treatmentId: report.treatment_id || null,
              reportType: report.report_type || null,
              storageStrategy: report.storage_strategy || null,
              snapshotHash: report.snapshot_hash || null,
              profileCode: report.measurement?.profile_code || null,
              status: report.status,
            },
          });
        }
      } catch (error) {
        if (!isMissingNutritionReportsTableError(error)) {
          throw error;
        }
      }
    }

    auditPatientResponse(req, { clinicIds: readableClinicIds, patients: [paciente], resultCount: items.length, includesSensitive: items.length > 0,
      checks: [...['patients.view', 'patients.sensitive.view'].map(featureKey => ({ featureKey, clinicIds: readableClinicIds })),
        ...(nutritionClinicIds.length ? [{ featureKey: 'nutrition.workspace.view', clinicIds: nutritionClinicIds }] : [])] });
    return res.json(items.sort((a, b) => new Date(a.fecha).getTime() - new Date(b.fecha).getTime()));
  } catch (error) {
    const handled = sendAccessPolicyError(error, res);
    if (handled) return handled;
    return res.status(500).json({ message: 'Error retrieving paciente activity', error: 'patient_read_failed' });
  }
};

exports.createPaciente = async (req, res) => {
  let transaction = null;
  try {
    const { nombre, apellidos, dni, telefono_movil, email, telefono_secundario, foto, fecha_nacimiento, edad, estatura, peso, sexo, profesion, fecha_alta, fecha_baja, alergias, antecedentes, medicacion, idioma_preferido, paciente_conocido, como_nos_conocio, procedencia, clinica_id, tutor } = req.body;
    const normPhone = normalizePhone(telefono_movil);
    const normEmail = normalizeEmail(email);
    const normalizedNombre = normalizeHumanName(nombre);
    const normalizedApellidos = normalizeHumanName(apellidos || '');
    if (!normalizedNombre) {
      return res.status(400).json({ message: 'Faltan campos obligatorios (nombre)' });
    }
    // Permitimos sin teléfono/email solo si hay tutor
    if (!normPhone && !normEmail && !tutor?.id_paciente_relacionado) {
      return res.status(400).json({ message: 'Se requiere teléfono/email o un tutor como contacto principal' });
    }
    if (!clinica_id) {
      return res.status(400).json({ message: 'clinica_id es obligatorio' });
    }
    await assertPatientEditAccess(req, clinica_id);

    const patientProfileFields = { ...validatePatientProfileFields(req.body), ...validatePatientDeclaredOrigin(req.body) };

    let tutorPaciente = null;
    if (tutor?.id_paciente_relacionado) {
      tutorPaciente = await findPacienteByIdentifier(tutor.id_paciente_relacionado, {
        include: [{ model: PacienteClinica, as: 'clinicasVinculadas', required: false }],
      });
      const actorId = Number(req.userData?.userId);
      const tutorClinicIds = patientClinicIds(tutorPaciente);
      const visibleTutorClinics = tutorPaciente && Number.isFinite(actorId)
        ? await getAccessibleClinicIdsForFeature({
            actorId,
            featureKey: 'patients.sensitive.view',
            clinicIds: tutorClinicIds,
          }).catch(() => [])
        : [];
      if (!tutorPaciente || !visibleTutorClinics.length) {
        return res.status(404).json({ message: 'Tutor no encontrado' });
      }
    }

    if (normPhone || normEmail) {
      const existente = await findDuplicatePaciente({
        telefono: telefono_movil,
        email,
        clinicaId: clinica_id,
        scope: 'grupo'
      });
      if (existente) {
        return res.status(409).json(
          await buildPacienteDuplicadoPayloadForRequest(req, {
            paciente: existente,
            clinicaId: clinica_id,
            normPhone,
            normEmail
          })
        );
      }
    }

    transaction = await sequelize.transaction();
    const newPaciente = await Paciente.create({
      public_id: await generateUniquePacientePublicId(),
      nombre: normalizedNombre,
      apellidos: normalizedApellidos,
      dni,
      telefono_movil: normPhone,
      email: normEmail,
      telefono_secundario,
      foto,
      fecha_nacimiento,
      edad,
      estatura,
      peso,
      sexo,
      profesion,
      fecha_alta,
      fecha_baja,
      alergias,
      antecedentes,
      medicacion,
      idioma_preferido: languageForNewPatient(idioma_preferido),
      paciente_conocido,
      como_nos_conocio,
      procedencia,
      clinica_id,
      ...patientProfileFields,
    }, { transaction });

    // Crear relación con tutor si aplica
    if (tutorPaciente) {
      await PacienteRelacion.create({
        id_paciente: newPaciente.id_paciente,
        id_paciente_relacionado: tutorPaciente.id_paciente,
        tipo_relacion: tutor.tipo_relacion || 'tutor_legal',
        es_contacto_principal: tutor.es_contacto_principal === false ? false : true,
        fecha_inicio: tutor.fecha_inicio || new Date()
      }, { transaction });
    }
    // Vincular a la clínica actual como principal
    await PacienteClinica.create({
      paciente_id: newPaciente.id_paciente,
      clinica_id,
      es_principal: true
    }, { transaction });

    await require('../services/newPatientWhatsappConversation.service').link({
      db: require('../../models'), patient: newPaciente, clinicId: clinica_id, transaction,
    });

    await recordPatientOperationalEvent({
      patientId: newPaciente.id_paciente,
      clinicId: clinica_id,
      actorUserId: req.userData?.userId,
      eventType: PATIENT_EVENT_TYPES.created,
      source: normalizeOperationalSource(req.body?.creation_source),
      channel: req.body?.creation_source === 'quick_chat' ? 'whatsapp' : null,
      metadata: {
        lead_id: Number(req.body?.lead_id || 0) || null,
        minimal_record: false,
      },
      transaction,
    });

    await clinicalAudit.record({ db, transaction, actor: clinicalAudit.requestActor(req), action: 'patient.created',
      clinicId: newPaciente.clinica_id, resourceId: newPaciente.id_paciente, patientId: newPaciente.id_paciente });
    await transaction.commit();
    transaction = null;

    await require('../services/temporaryPatientDirection.service').observePatient(newPaciente, req.userData?.userId);

    res.status(201).json({
      message: 'Paciente creado exitosamente',
      paciente: newPaciente,
      reuseCandidate: false,
      vinculado: true
    });
  } catch (error) {
    if (transaction && !transaction.finished) {
      await transaction.rollback();
    }
    if (error.status === 400 && ['invalid_patient_profile_field', 'invalid_patient_declared_origin'].includes(error.message)) {
      return res.status(400).json({ message: 'Datos de la ficha del paciente inválidos', error: error.message, details: error.details });
    }
    if (error.status === 400 && error.message === 'unsupported_patient_language') {
      return res.status(400).json({
        message: 'idioma_preferido inválido',
        allowed: error.details?.allowed || ['es', 'ca', 'en'],
      });
    }
    const handled = sendAccessPolicyError(error, res);
    if (handled) return handled;
    res.status(500).json({ message: 'Error creating paciente', error: error.message });
  }
};

/**
 * Vincula un paciente existente a otra clínica del mismo grupo sin duplicar ficha.
 */
exports.vincularPacienteAClinica = async (req, res) => {
  try {
    const { id } = req.params;
    const { clinica_id, contacto = {} } = req.body || {};
    const targetClinicaId = ['number', 'string'].includes(typeof clinica_id) ? Number(clinica_id) : NaN;

    if (!Number.isSafeInteger(targetClinicaId) || targetClinicaId <= 0) {
      return res.status(400).json({ message: 'clinica_id es obligatorio' });
    }
    await assertPatientEditAccess(req, targetClinicaId);

    const result = await sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, async transaction => {
      // Serialize links of this existing identity; no patient creation or NHC
      // allocation is involved. Shared clinic locks keep group membership stable.
      const paciente = await findPacienteByIdentifier(id, { transaction, lock: transaction.LOCK.UPDATE });
      if (!paciente) throw Object.assign(new Error('Paciente no encontrado'), { status: 404 });
      const clinics = await Clinica.findAll({
        where: { id_clinica: { [Op.in]: normalizeClinicIds([paciente.clinica_id, targetClinicaId]) } },
        attributes: ['id_clinica', 'grupoClinicaId'], order: [['id_clinica', 'ASC']],
        transaction, lock: transaction.LOCK.SHARE,
      });
      const clinicaOrigen = clinics.find(clinic => Number(clinic.id_clinica) === Number(paciente.clinica_id));
      const clinicaDestino = clinics.find(clinic => Number(clinic.id_clinica) === targetClinicaId);
      if (!clinicaOrigen || !clinicaDestino) throw Object.assign(new Error('Clínica no encontrada'), { status: 404 });

      const actorId = Number(req.userData?.userId);
      const mayEditSource = await canUserAccessFeature({ actorId, featureKey: 'patients.edit', clinicId: paciente.clinica_id, transaction });
      if (mayEditSource) {
        // Preserve the existing authorized source+destination editing route.
        if (clinicaOrigen.grupoClinicaId && clinicaDestino.grupoClinicaId
          && Number(clinicaOrigen.grupoClinicaId) !== Number(clinicaDestino.grupoClinicaId)) {
          throw Object.assign(new Error('El paciente solo puede vincularse a clínicas del mismo grupo'), { status: 400 });
        }
      } else {
        await assertUserCanAccessFeature({ actorId, featureKey: GROUP_LINK_FEATURE, clinicId: targetClinicaId, transaction });
        if (!samePositivePatientGroup(clinicaOrigen, clinicaDestino)
          || !hasMatchingPatientGroupContact(paciente, contacto)) {
          throw Object.assign(new Error('access_policy_forbidden'), { status: 403,
            details: { feature_key: GROUP_LINK_FEATURE, clinic_ids: [targetClinicaId] } });
        }
      }
      await assertPatientEditAccess(req, targetClinicaId, { transaction });

      const existente = await PacienteClinica.findOne({
        where: { paciente_id: paciente.id_paciente, clinica_id: targetClinicaId }, transaction,
      });
      if (!existente) {
        await PacienteClinica.create({ paciente_id: paciente.id_paciente, clinica_id: targetClinicaId,
          es_principal: false }, { transaction });
        await recordPatientOperationalEvent({ patientId: paciente.id_paciente, clinicId: targetClinicaId,
          actorUserId: actorId, eventType: PATIENT_EVENT_TYPES.clinicLinked,
          source: normalizeOperationalSource(req.body?.creation_source),
          metadata: { source_clinic_id: Number(paciente.clinica_id), target_clinic_id: targetClinicaId }, transaction });
        await clinicalAudit.record({ db, transaction, actor: clinicalAudit.requestActor(req), action: 'patient.clinic_linked',
          clinicId: targetClinicaId, resourceId: paciente.id_paciente, patientId: paciente.id_paciente });
      }
      return { message: existente ? 'Paciente ya vinculado a la clínica' : 'Paciente vinculado correctamente',
        vinculado: true, paciente: basicLinkedPatient(paciente, targetClinicaId, contacto) };
    });
    return res.json(result);
  } catch (error) {
    const handled = sendAccessPolicyError(error, res);
    if (handled) return handled;
    if ([400, 404].includes(error.status)) return res.status(error.status).json({ message: error.message });
    res.status(500).json({ message: 'Error al vincular paciente', error: 'patient_link_failed' });
  }
};

exports.updatePaciente = async (req, res) => {
  try {
    const paciente = await findPacienteByIdentifier(req.params.id);
    if (!paciente) {
      return res.status(404).json({ message: 'Paciente not found' });
    }
    const nextClinicaId = req.body.clinica_id !== undefined ? req.body.clinica_id : paciente.clinica_id;
    const previousClinicaId = paciente.clinica_id;
    const previousTelefono = paciente.telefono_movil;
    await assertPatientEditAccess(req, paciente.clinica_id);
    if (Number(nextClinicaId) !== Number(paciente.clinica_id)) {
      await assertPatientEditAccess(req, nextClinicaId);
    }
    // Validate every new field before mutating the in-memory patient or saving
    // any part of a mixed PATCH. Invalid clinical/profile input is atomic.
    const patientProfileFields = { ...validatePatientProfileFields(req.body), ...validatePatientDeclaredOrigin(req.body) };
    const nextTelefono = req.body.telefono_movil !== undefined ? req.body.telefono_movil : paciente.telefono_movil;
    const nextEmail = req.body.email !== undefined ? req.body.email : paciente.email;
    const normPhone = normalizePhone(nextTelefono);
    const normEmail = normalizeEmail(nextEmail);

    if (normPhone || normEmail) {
      const duplicado = await findDuplicatePaciente({
        telefono: nextTelefono,
        email: nextEmail,
        clinicaId: nextClinicaId,
        scope: 'grupo',
        excludePacienteId: paciente.id_paciente
      });

      if (duplicado) {
        return res.status(409).json(
          await buildPacienteDuplicadoPayloadForRequest(req, {
            paciente: duplicado,
            clinicaId: nextClinicaId,
            normPhone,
            normEmail
          })
        );
      }
    }

    const fieldsToUpdate = ['nombre', 'apellidos', 'dni', 'telefono_movil', 'email', 'telefono_secundario', 'foto', 'fecha_nacimiento', 'edad', 'estatura', 'peso', 'sexo', 'profesion', 'fecha_alta', 'fecha_baja', 'alergias', 'antecedentes', 'medicacion', 'notas_paciente', 'idioma_preferido', 'paciente_conocido', 'como_nos_conocio', 'procedencia', 'clinica_id', ...Object.keys(patientProfileFields)];
    fieldsToUpdate.forEach(field => {
      if (req.body[field] !== undefined) {
        if (field === 'telefono_movil') {
          paciente[field] = normPhone;
          return;
        }
        if (field === 'email') {
          paciente[field] = normEmail;
          return;
        }
        if (field === 'nombre' || field === 'apellidos') {
          paciente[field] = normalizeHumanName(req.body[field]);
          return;
        }
        if (field === 'idioma_preferido') {
          paciente[field] = normalizePatientLanguage(req.body[field]);
          return;
        }
        paciente[field] = req.body[field];
      }
    });
    await require('../services/patientMobileVerification.service').withPatientMobileChange({
      db: require('../../models'), patientId: paciente.id_paciente, clinicId: previousClinicaId,
      nextClinicId: nextClinicaId, previousPhone: previousTelefono, nextPhone: paciente.telefono_movil,
      actorId: req.userData?.userId || null,
      authorizeCurrent: async currentPatient => {
        await assertPatientEditAccess(req, currentPatient.clinica_id);
        if (Number(nextClinicaId) !== Number(currentPatient.clinica_id)) await assertPatientEditAccess(req, nextClinicaId);
      },
    }, transaction => {
      if (!clinicalAudit.enabled() || !paciente.changed()) return paciente.save(transaction ? { transaction } : undefined);
      const save = async tx => {
        const locked = await Paciente.findByPk(paciente.id_paciente, { transaction: tx, lock: tx.LOCK.UPDATE });
        if (!locked || Number(locked.clinica_id) !== Number(previousClinicaId)) {
          throw Object.assign(Error('mobile_verification_changed'), { code: 'mobile_verification_changed' });
        }
        await assertPatientEditAccess(req, locked.clinica_id, { transaction: tx });
        await paciente.save({ transaction: tx });
        await clinicalAudit.record({ db, transaction: tx, actor: clinicalAudit.requestActor(req), action: 'patient.updated',
          clinicId: paciente.clinica_id, resourceId: paciente.id_paciente, patientId: paciente.id_paciente });
      };
      return transaction ? save(transaction) : sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, save);
    });
    if (req.body.telefono_movil !== undefined) {
      await resolveWhatsappNumberRestrictionAfterChange({
        patientId: paciente.id_paciente,
        previousPhone: previousTelefono,
        nextPhone: paciente.telefono_movil,
        actorUserId: req.userData?.userId || null,
      });
    }
    res.json({
      message: 'Paciente actualizado exitosamente',
      paciente
    });
  } catch (error) {
    if (error.code === 'mobile_verification_changed') {
      return res.status(409).json({ code: error.code, message: 'El móvil o la clínica de la ficha han cambiado. Vuelve a revisar los datos.' });
    }
    if (error.status === 400 && ['invalid_patient_profile_field', 'invalid_patient_declared_origin'].includes(error.message)) {
      return res.status(400).json({ message: 'Datos de la ficha del paciente inválidos', error: error.message, details: error.details });
    }
    if (error.status === 400 && error.message === 'unsupported_patient_language') {
      return res.status(400).json({
        message: 'idioma_preferido inválido',
        allowed: error.details?.allowed || ['es', 'ca', 'en'],
      });
    }
    const handled = sendAccessPolicyError(error, res);
    if (handled) return handled;
    res.status(500).json({ message: 'Error updating paciente', error: error.message });
  }
};

/**
 * Transferir contacto al propio paciente (al cumplir mayoría de edad, etc.)
 */
exports.transferirContacto = async (req, res) => {
  try {
    const { id } = req.params;
    const { telefono_movil, email } = req.body || {};
    const normPhone = normalizePhone(telefono_movil);
    const normEmail = normalizeEmail(email);
    if (!normPhone && !normEmail) {
      return res.status(400).json({ message: 'Se requiere teléfono o email para transferir el contacto' });
    }

    const paciente = await findPacienteByIdentifier(id, { include: [{ model: Clinica, as: 'clinica' }] });
    if (!paciente) {
      return res.status(404).json({ message: 'Paciente no encontrado' });
    }
    await assertPatientEditAccess(req, paciente.clinica_id);

    if (normPhone || normEmail) {
      const duplicado = await findDuplicatePaciente({
        telefono: telefono_movil,
        email,
        clinicaId: paciente.clinica_id,
        scope: 'grupo',
        excludePacienteId: paciente.id_paciente
      });
      if (duplicado) {
        return res.status(409).json(
          await buildPacienteDuplicadoPayloadForRequest(req, {
            paciente: duplicado,
            clinicaId: paciente.clinica_id,
            normPhone,
            normEmail
          })
        );
      }
    }

    // Actualizar paciente con sus datos de contacto
    const contactPatch = { telefono_movil: normPhone || paciente.telefono_movil, email: normEmail || paciente.email };
    await require('../services/patientMobileVerification.service').withPatientMobileChange({
      db: require('../../models'), patientId: paciente.id_paciente, clinicId: paciente.clinica_id,
      previousPhone: paciente.telefono_movil, nextPhone: contactPatch.telefono_movil,
      actorId: req.userData?.userId || null,
      authorizeCurrent: currentPatient => assertPatientEditAccess(req, currentPatient.clinica_id),
    }, transaction => {
      const transfer = async tx => {
        const locked = await Paciente.findByPk(paciente.id_paciente, { transaction: tx, lock: tx.LOCK.UPDATE });
        if (!locked || Number(locked.clinica_id) !== Number(paciente.clinica_id)
          || normalizePhone(locked.telefono_movil) !== normalizePhone(paciente.telefono_movil)
          || normalizeEmail(locked.email) !== normalizeEmail(paciente.email)) {
          throw Object.assign(Error('mobile_verification_changed'), { code: 'mobile_verification_changed' });
        }
        await assertPatientEditAccess(req, locked.clinica_id, { transaction: tx });
        await paciente.update(contactPatch, { transaction: tx });
        const [relations] = await PacienteRelacion.update({ es_contacto_principal: false, fecha_fin: new Date() },
          { where: { id_paciente: paciente.id_paciente, es_contacto_principal: true, fecha_fin: null }, transaction: tx });
        if (relations || locked.telefono_movil !== paciente.telefono_movil || locked.email !== paciente.email) {
          await clinicalAudit.record({ db, transaction: tx, actor: clinicalAudit.requestActor(req), action: 'patient.contact_transferred',
            clinicId: paciente.clinica_id, resourceId: paciente.id_paciente, patientId: paciente.id_paciente });
        }
      };
      return transaction ? transfer(transaction) : sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, transfer);
    });

    const updated = await Paciente.findByPk(paciente.id_paciente, {
      include: [{ model: Clinica, as: 'clinica' }, { model: PacienteRelacion, as: 'relaciones', include: [{ model: Paciente, as: 'relacionado' }] }]
    });

    res.json({ message: 'Contacto transferido al paciente', paciente: updated });
  } catch (error) {
    if (error.code === 'mobile_verification_changed') {
      return res.status(409).json({ code: error.code, message: 'El móvil o la clínica de la ficha han cambiado. Vuelve a revisar los datos.' });
    }
    const handled = sendAccessPolicyError(error, res);
    if (handled) return handled;
    res.status(500).json({ message: 'Error al transferir contacto', error: error.message });
  }
};

exports.deletePaciente = async (req, res) => {
  try {
    const deleted = await sequelize.transaction(async transaction => {
      const paciente = await findPacienteByIdentifier(req.params.id, { transaction, lock: transaction.LOCK.UPDATE });
      if (!paciente) return false;
      await assertPatientEditAccess(req, paciente.clinica_id, { transaction });
      await auditPatientDeletion({ db, transaction, patient: paciente, actor: clinicalAudit.requestActor(req),
        authorizeClinic: clinicId => assertPatientEditAccess(req, clinicId, { transaction }) });
      await paciente.destroy({ transaction });
      return true;
    });
    if (!deleted) return res.status(404).json({ message: 'Paciente not found' });
    res.json({ message: 'Paciente eliminado' });
  } catch (error) {
    const handled = sendAccessPolicyError(error, res);
    if (handled) return handled;
    if (error.code === 'patient_consent_history_preserved') return res.status(409).json({ code: error.code, message: error.message });
    res.status(500).json({ message: 'Error deleting paciente', error: error.message });
  }
};

for (const [name, action] of Object.entries({ getAllPacientes: 'patient.list', searchPacientes: 'patient.search', searchPatientContactTargets: 'patient.contact_targets',
  checkDuplicates: 'patient.duplicate_check', getConsents: 'patient.legacy_consents.read', getPacienteById: 'patient.detail.read', getImportedPatientHistory:'patient.detail.read', getImportedPatientOdontogram:'patient.detail.read', getImportedPatientCatalog:'patient.detail.read', getPacienteActivity: 'patient.activity.read' })) {
  exports[name] = patientReadAudit.wrap(action, exports[name]);
}

exports.__patientClinicScopeContract = Object.freeze({
  restrictPacientePayloadToClinics,
});

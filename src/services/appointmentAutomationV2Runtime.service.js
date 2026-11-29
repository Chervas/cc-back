'use strict';

const db = require('../../models');
const jobRequestsService = require('./jobRequests.service');
const jobScheduler = require('./jobScheduler.service');

const Tratamiento = db.Tratamiento;
const Clinica = db.Clinica;
const AutomationFlowCatalog = db.AutomationFlowCatalog;
const AutomationFlowTemplateV2 = db.AutomationFlowTemplateV2;
const FlowExecutionV2 = db.FlowExecutionV2;
const FlowExecutionLogV2 = db.FlowExecutionLogV2;
const JobRequest = db.JobRequest;
const { getIO } = require('./socket.service');
const { normalizeWhatsappLocale } = require('../lib/whatsapp-template-locale');
const { selectEffectiveAppointmentTemplates, templateFamilyKey,
  APPOINTMENT_CONFIRMATION_FOLLOWUP_FAMILY } = require('../lib/appointment-template-scope');
const {
  REVIEW_AUTOMATION_TRIGGER,
  REVIEW_AUTOMATION_ACTION,
  inspectExplicitReviewAutomation,
} = require('../lib/review-automation-config');
const { Op } = db.Sequelize;
const DEFAULT_TIMEZONE = 'Europe/Madrid';
const IMPORTED_HISTORICAL_APPOINTMENT_REASON = 'Importación de pacientes para reactivación';
const SCHEDULED_TRIGGER_FIRE_GRACE_MS = (() => {
  const configured = Number(process.env.APPOINTMENT_AUTOMATION_FIRE_GRACE_MS);
  return Number.isFinite(configured) && configured >= 0
    ? configured
    : 15 * 60 * 1000;
})();

const APPOINTMENT_TRIGGER_TYPES = new Set([
  'appointment_created',
  'appointment_reminder_window',
  'appointment_after',
  'appointment_confirmed',
  'appointment_no_show',
  'appointment_rescheduled',
  'appointment_cancelled',
  'appointment_completed',
  'consent_required',
]);
const APPOINTMENT_CREATED_SCOPE_VALUES = new Set([
  'all',
  'with_treatment',
  'without_treatment',
]);
const APPOINTMENT_CREATED_WITHOUT_TREATMENT_TYPES = new Set([
  'any',
  'primera_sin_trat',
  'urgencia',
  'revision',
]);
const SCHEDULED_APPOINTMENT_TRIGGER_TYPES = new Set([
  'appointment_reminder_window',
  'appointment_after',
]);
const BEFORE_APPOINTMENT_FALLBACK_TRIGGER_TYPES = new Set([
  'appointment_created',
  'appointment_reminder_window',
  'consent_required',
]);
const APPOINTMENT_BEFORE_MOMENT_VALUES = new Set([
  'same_day',
  'day_before',
  'week_before',
]);
const APPOINTMENT_BEFORE_TIME_MODE_VALUES = new Set([
  'custom',
  'one_hour_before',
]);
const APPOINTMENT_AFTER_MOMENT_VALUES = new Set([
  'same_day',
  'day_after',
  'week_after',
]);
const APPOINTMENT_AFTER_TIME_MODE_VALUES = new Set([
  'custom',
  'one_hour_after',
]);
const ACTIVE_APPOINTMENT_STATUSES = new Set([
  'pendiente',
  'info_enviada',
  'info_confirmada',
  'recordatorio_enviado',
  'recordatorio_confirmado',
  'reprogramada',
]);
const CONFIRMED_APPOINTMENT_STATUSES = new Set([
  'info_confirmada',
  'recordatorio_confirmado',
  'completada',
]);

function toIntOrNull(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function cleanString(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function isImportedHistoricalAppointment(cita) {
  if (require('../lib/appointment-synthetic-guard').isSyntheticData(cita)) return true;
  const operations = require('../lib/whatsappImportedAppointmentOperations');
  const sourceSystem = cleanString(cita?.source_system).toLowerCase();
  const reason = cleanString(cita?.motivo).toLowerCase();
  const title = cleanString(cita?.titulo).toLowerCase();
  const metadata = parsePlainObject(cita?.import_metadata);
  return operations.isHistorical(cita)
    || (sourceSystem === 'cliniccloud' && !operations.allowsAppointment(cita))
    || sourceSystem === 'lead_resolution_historical'
    || parseBool(metadata?.historical_registration, false) === true
    || cleanString(metadata?.kind).toLowerCase() === 'lead_resolution_historical'
    || reason === IMPORTED_HISTORICAL_APPOINTMENT_REASON.toLowerCase()
    || reason.startsWith('importación de pacientes')
    || title.startsWith('histórico:');
}

function importedTriggerHeld(cita, template) {
  if (require('../lib/appointment-synthetic-guard').isSyntheticData(cita)) return true;
  if (!isImportedHistoricalAppointment(cita)) return false;
  const config = template && getTemplateTriggerConfig(template);
  return !template || template.trigger_type !== 'appointment_reminder_window' || config?.schedule_moment !== 'day_before'
    || !require('../lib/whatsappImportedReminderRelease').permits(cita, { templateVersionId: Number(template.id) });
}

function parsePlainObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_error) {
    return {};
  }
}

function getAppointmentNotificationSuppression(cita) {
  const metadata = parsePlainObject(cita?.import_metadata);
  const raw = parsePlainObject(metadata.notification_suppression || metadata.notificationSuppression);
  // Keep the original import receipt intact; only the reviewed operational
  // policy can override import-time defaults, never a manual "do not send".
  if (require('../lib/whatsappImportedAppointmentOperations').allowsSuppressionOverride(cita)) {
    return { appointment_details: false, day_before: false,
      same_day: !require('../lib/whatsappImportedAppointmentOperations').allowsSameDayAppointment(cita) };
  }
  return {
    appointment_details: parseBool(raw.appointment_details ?? raw.appointmentDetails ?? raw.appointment_created, false),
    day_before: parseBool(raw.day_before ?? raw.dayBefore, false),
    same_day: parseBool(raw.same_day ?? raw.sameDay, false),
  };
}

function shouldSuppressAppointmentTrigger(cita, triggerType, triggerConfig = null) {
  const normalizedTriggerType = cleanString(triggerType).toLowerCase();
  const suppression = getAppointmentNotificationSuppression(cita);
  if (normalizedTriggerType === 'appointment_created' || normalizedTriggerType === 'appointment_rescheduled') {
    return suppression.appointment_details === true;
  }
  if (normalizedTriggerType !== 'appointment_reminder_window') {
    return false;
  }
  const config = triggerConfig || {};
  const scheduleMoment = cleanString(config.schedule_moment || 'day_before').toLowerCase() || 'day_before';
  if (scheduleMoment === 'same_day'
    && require('../lib/whatsappSameDayRecovery').allowsAppointment(cita)) return false;
  if (scheduleMoment === 'same_day'
    && require('../lib/whatsappImportedAppointmentOperations').allowsAppointment(cita)
    && !require('../lib/whatsappImportedAppointmentOperations').allowsSameDayAppointment(cita)) return true;
  if (scheduleMoment === 'same_day') return suppression.same_day === true;
  if (scheduleMoment === 'day_before') return suppression.day_before === true;
  return false;
}

function stripCatalogClinicScopeSuffixes(rawTemplateKey) {
  const normalized = cleanString(rawTemplateKey);
  if (!normalized) return '';
  return normalized.replace(/(?:__?clinic_\d+)+$/gi, '') || normalized;
}

async function loadCatalogBindingMapForTemplates(templates, options = {}) {
  const candidateKeys = Array.from(
    new Set(
      (Array.isArray(templates) ? templates : [])
        .flatMap((template) => {
          const item = template?.toJSON ? template.toJSON() : template;
          const rawKey = cleanString(item?.template_key);
          return [rawKey, stripCatalogClinicScopeSuffixes(rawKey)].filter(Boolean);
        })
    )
  );
  if (!candidateKeys.length) return new Map();

  const catalogRows = await AutomationFlowCatalog.findAll({
    transaction: options.transaction,
    attributes: ['id', 'template_key', 'trigger_type', 'is_active', 'is_default_for_trigger'],
    where: { template_key: { [Op.ne]: null } },
    raw: true,
  });
  if (!catalogRows.length) return new Map();

  const catalogRefs = Array.from(new Set(catalogRows.map((row) => cleanString(row.template_key)).filter(Boolean)));
  const sourceRows = catalogRefs.length
    ? await AutomationFlowTemplateV2.findAll({
        transaction: options.transaction,
        attributes: ['public_id', 'template_key'],
        where: {
          [Op.or]: [
            { public_id: { [Op.in]: catalogRefs } },
            { template_key: { [Op.in]: catalogRefs } },
          ],
        },
        order: [['version', 'DESC'], ['id', 'DESC']],
        raw: true,
      })
    : [];
  const sourceByPublicId = new Map();
  const sourceByTemplateKey = new Map();
  for (const row of sourceRows) {
    const publicId = cleanString(row.public_id);
    const templateKey = cleanString(row.template_key);
    if (publicId && !sourceByPublicId.has(publicId)) sourceByPublicId.set(publicId, row);
    if (templateKey && !sourceByTemplateKey.has(templateKey)) sourceByTemplateKey.set(templateKey, row);
  }

  const result = new Map();
  for (const catalogRow of catalogRows) {
    const rawKey = cleanString(catalogRow.template_key);
    if (!rawKey) continue;
    const sourceTemplate = sourceByPublicId.get(rawKey) || sourceByTemplateKey.get(rawKey) || null;
    const keys = Array.from(new Set([
      rawKey,
      stripCatalogClinicScopeSuffixes(rawKey),
      cleanString(sourceTemplate?.template_key),
      stripCatalogClinicScopeSuffixes(sourceTemplate?.template_key),
    ].filter(Boolean)));
    if (!keys.some((key) => candidateKeys.includes(key))) continue;

    const binding = {
      id: catalogRow.id,
      trigger_type: catalogRow.trigger_type,
      is_active: catalogRow.is_active !== false,
      is_default_for_trigger: catalogRow.is_default_for_trigger === true || catalogRow.is_default_for_trigger === 1,
    };
    for (const key of keys) {
      if (candidateKeys.includes(key)) result.set(key, binding);
    }
  }
  return result;
}

function getCatalogBindingForTemplate(template, catalogBindingMap) {
  if (!(catalogBindingMap instanceof Map)) return null;
  const key = cleanString(template?.template_key);
  return catalogBindingMap.get(key) || catalogBindingMap.get(stripCatalogClinicScopeSuffixes(key)) || null;
}

function templateHasNodeType(template, nodeType) {
  const normalizedNodeType = cleanString(nodeType).toLowerCase();
  if (!normalizedNodeType) return false;
  const plain = template?.toJSON ? template.toJSON() : template;
  const nodes = Array.isArray(plain?.nodes) ? plain.nodes : [];
  return nodes.some((node) => cleanString(node?.type).toLowerCase() === normalizedNodeType);
}

async function getClinicReviewAutomationOverrideState(clinicId, eventName) {
  const safeClinicId = toIntOrNull(clinicId);
  if (!safeClinicId || cleanString(eventName).toLowerCase() !== REVIEW_AUTOMATION_TRIGGER) {
    return { hasOverride: false, disabled: false };
  }

  const rows = await AutomationFlowTemplateV2.findAll({
    where: {
      clinic_id: safeClinicId,
      group_id: null,
      trigger_type: REVIEW_AUTOMATION_TRIGGER,
      published_at: { [Op.ne]: null },
    },
    order: [['version', 'DESC'], ['id', 'DESC']],
    limit: 10,
  });

  const latestReviewTemplate = (rows || []).find((template) => templateHasNodeType(template, REVIEW_AUTOMATION_ACTION));
  return {
    hasOverride: !!latestReviewTemplate,
    disabled: !!latestReviewTemplate && latestReviewTemplate.is_active !== true,
  };
}

function normalizeStringArray(value) {
  if (Array.isArray(value)) {
    return value.map((item) => cleanString(item)).filter(Boolean);
  }
  const normalized = cleanString(value);
  return normalized ? [normalized] : [];
}

function parseBool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'y', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'n', 'off'].includes(normalized)) return false;
  return fallback;
}

function parseClinicConfig(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (err) {
      return null;
    }
  }
  return null;
}

function isValidTimeZone(value) {
  if (!value || typeof value !== 'string') return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date());
    return true;
  } catch (err) {
    return false;
  }
}

function resolveClinicTimezone(clinica) {
  const cfg = parseClinicConfig(clinica && clinica.configuracion);
  const candidates = [
    cfg && (cfg.timezone || cfg.timeZone || cfg.tz),
    clinica && (clinica.timezone || clinica.time_zone || clinica.tz),
  ];

  for (const candidate of candidates) {
    if (isValidTimeZone(candidate)) return candidate;
  }
  return DEFAULT_TIMEZONE;
}

function formatPartsInTimeZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);

  const bag = {};
  parts.forEach((p) => {
    if (p.type !== 'literal') bag[p.type] = p.value;
  });

  return {
    year: Number(bag.year),
    month: Number(bag.month),
    day: Number(bag.day),
    hour: Number(bag.hour) === 24 ? 0 : Number(bag.hour),
    minute: Number(bag.minute),
    second: Number(bag.second),
  };
}

function offsetMinutesForTimeZone(date, timeZone) {
  const p = formatPartsInTimeZone(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - date.getTime()) / 60000);
}

function normalizeHms(value, fallback = '00:00:00') {
  const raw = String(value || fallback).trim();
  const match = raw.match(/^(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return null;
  return `${match[1]}:${match[2]}:${match[3] || '00'}`;
}

function localDateTimeToUtc(fechaLocal, timeValue, timeZone) {
  if (!fechaLocal || typeof fechaLocal !== 'string') return null;
  const d = fechaLocal.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!d) return null;

  const hms = normalizeHms(timeValue);
  if (!hms) return null;
  const t = hms.match(/^(\d{2}):(\d{2}):(\d{2})$/);
  if (!t) return null;

  const year = Number(d[1]);
  const month = Number(d[2]);
  const day = Number(d[3]);
  const hour = Number(t[1]);
  const minute = Number(t[2]);
  const second = Number(t[3]);

  const naiveUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let ts = naiveUtc;
  for (let i = 0; i < 2; i += 1) {
    const offsetMin = offsetMinutesForTimeZone(new Date(ts), timeZone);
    ts = naiveUtc - offsetMin * 60000;
  }
  return new Date(ts);
}

function formatDateLocal(date, timeZone) {
  const p = formatPartsInTimeZone(date, timeZone);
  const pad = (n) => String(n).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

function addDaysToLocalDate(fechaLocal, deltaDays) {
  const match = String(fechaLocal || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const utc = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  utc.setUTCDate(utc.getUTCDate() + Number(deltaDays || 0));
  const pad = (n) => String(n).padStart(2, '0');
  return `${utc.getUTCFullYear()}-${pad(utc.getUTCMonth() + 1)}-${pad(utc.getUTCDate())}`;
}

function normalizeScheduledDate(date) {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return null;
  const normalized = new Date(date.getTime());
  normalized.setMilliseconds(0);
  return normalized;
}

function normalizeEventName(eventName) {
  const normalized = cleanString(eventName).toLowerCase();
  return APPOINTMENT_TRIGGER_TYPES.has(normalized) ? normalized : null;
}

function mapEstadoToEvent(estado) {
  const normalized = cleanString(estado).toLowerCase();
  if (normalized === 'info_enviada') return 'appointment_created';
  if (normalized === 'info_confirmada') return 'appointment_confirmed';
  if (normalized === 'recordatorio_confirmado') return 'appointment_confirmed';
  if (normalized === 'reprogramada') return 'appointment_rescheduled';
  if (normalized === 'no_asistio') return 'appointment_no_show';
  if (normalized === 'cancelada') return 'appointment_cancelled';
  if (normalized === 'completada') return 'appointment_completed';
  return null;
}

function buildIdempotencyKey({ triggerType, citaId, templateVersionId, windowIdentifier }) {
  const parts = [
    cleanString(triggerType) || 'appointment_created',
    cleanString(citaId) || '0',
    cleanString(templateVersionId) || '0',
  ];
  const windowId = cleanString(windowIdentifier);
  if (windowId) parts.push(windowId);
  return parts.join(':');
}

function dateKey(value) {
  const raw = value instanceof Date ? value : (value ? new Date(value) : null);
  if (!raw || !Number.isFinite(raw.getTime())) return '';
  return raw.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function buildRescheduledWindowIdentifier(cita) {
  return [
    'rescheduled',
    dateKey(cita?.updated_at || cita?.updatedAt),
    dateKey(cita?.inicio),
    dateKey(cita?.fin),
    `doctor_${toIntOrNull(cita?.doctor_id) || 0}`,
    `instalacion_${toIntOrNull(cita?.instalacion_id) || 0}`,
  ].filter(Boolean).join(':');
}

function pickPreferredExecution(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const active = rows.find((row) => ['running', 'waiting', 'paused'].includes(cleanString(row.status)));
  return active || rows[0];
}

async function resolveTemplateForCitaEvent(cita, eventName) {
  if (await isTreatmentAutomationDisabledForEvent(cita, eventName)) {
    return null;
  }

  const boundTemplate = await resolveTemplateBoundToTratamiento(cita, eventName);
  if (boundTemplate && (
    eventName !== 'appointment_rescheduled'
    || isRescheduleTemplateEligible(boundTemplate, cita)
  )) {
    return boundTemplate;
  }

  return resolveClinicFallbackTemplate(cita, eventName);
}

function parseTreatmentAutomationBindings(value) {
  if (!value) return {};
  if (typeof value === 'object') return value || {};
  try {
    return JSON.parse(String(value)) || {};
  } catch {
    return {};
  }
}

function treatmentBindingKeyForAppointmentEvent(eventName) {
  switch (cleanString(eventName).toLowerCase()) {
    case 'appointment_completed':
      return 'appointment_after_completed';
    case 'appointment_no_show':
      return 'appointment_after_no_show';
    case 'appointment_after':
      return 'appointment_after_next_session';
    case 'appointment_rescheduled':
      return 'appointment_during_rescheduled';
    case 'appointment_cancelled':
      return 'appointment_during_cancelled';
    default:
      return null;
  }
}

function treatmentAutomationSlotKeyForEvent(eventName) {
  const normalized = cleanString(eventName).toLowerCase();
  if (BEFORE_APPOINTMENT_FALLBACK_TRIGGER_TYPES.has(normalized)) {
    return 'appointment_before';
  }
  return treatmentBindingKeyForAppointmentEvent(normalized);
}

async function isTreatmentAutomationDisabledForEvent(cita, eventName, options = {}) {
  const bindingKey = treatmentAutomationSlotKeyForEvent(eventName);
  if (!bindingKey) return false;

  const tratamientoId = toIntOrNull(cita?.tratamiento_id);
  if (!tratamientoId) return false;

  const tratamiento = await Tratamiento.findByPk(tratamientoId, {
    transaction: options.transaction,
    attributes: ['id_tratamiento', 'automation_template_bindings'],
    raw: true,
  });
  if (!tratamiento) return false;

  const bindings = parseTreatmentAutomationBindings(tratamiento.automation_template_bindings);
  return bindings?.[bindingKey]?.disabled === true;
}

async function resolveTemplateBoundToTratamiento(cita, eventName, options = {}) {
  const tratamientoId = toIntOrNull(cita?.tratamiento_id);
  if (!tratamientoId) return null;
  const normalizedEventName = cleanString(eventName).toLowerCase();

  const tratamiento = await Tratamiento.findByPk(tratamientoId, {
    transaction: options.transaction,
    attributes: [
      'id_tratamiento',
      'appointment_automation_template_key',
      'automation_template_bindings',
    ],
    raw: true,
  });
  if (!tratamiento) return null;

  let templateKey = '';
  if (normalizedEventName === 'appointment_created') {
    templateKey = cleanString(tratamiento.appointment_automation_template_key);
  } else {
    const bindingKey = treatmentBindingKeyForAppointmentEvent(normalizedEventName);
    const bindings = parseTreatmentAutomationBindings(tratamiento.automation_template_bindings);
    templateKey = bindingKey ? cleanString(bindings?.[bindingKey]?.template_key) : '';
  }

  if (!templateKey) return null;

  const { candidates } = await fetchClinicScopedTemplates(cita, normalizedEventName, options);
  const template = candidates.find(row => cleanString(row.template_key) === templateKey)
    || candidates.find(row => stripCatalogClinicScopeSuffixes(row.template_key) === templateKey);
  if (!template) return null;

  if (
    templateHasNodeType(template, REVIEW_AUTOMATION_ACTION)
    && !inspectExplicitReviewAutomation(template, {
      clinicId: cita?.clinica_id,
      requireActive: true,
    }).configured
  ) {
    return null;
  }

  if (normalizedEventName === 'appointment_created') {
    const triggerConfig = getTemplateTriggerConfig(template);
    const clinic = cita?.clinica_id
      ? await Clinica.findByPk(cita.clinica_id, { attributes: ['id_clinica', 'configuracion'], raw: true })
      : null;
    const timeZone = resolveClinicTimezone(clinic);
    if (triggerConfig?.appointment_scope === 'without_treatment') {
      return null;
    }
    if (!isAppointmentCreatedTemplateEligibleForCita(triggerConfig, cita, timeZone)) {
      return null;
    }
  }

  return template;
}

function isAppointmentCreatedTemplateEligibleForCita(triggerConfig, cita, timeZone = DEFAULT_TIMEZONE) {
  const config = triggerConfig && typeof triggerConfig === 'object' ? triggerConfig : {};
  const treatmentId = toIntOrNull(cita?.tratamiento_id);
  const scope = cleanString(config.appointment_scope || 'all').toLowerCase() || 'all';

  if (scope === 'with_treatment' && !treatmentId) return false;
  if (scope === 'without_treatment' && treatmentId) return false;
  if (scope === 'with_treatment' && cleanString(config.treatment_filter).toLowerCase() === 'specific') {
    const treatmentIds = Array.isArray(config.treatment_ids)
      ? config.treatment_ids.map(toIntOrNull).filter(Boolean)
      : [];
    if (!treatmentIds.includes(treatmentId)) return false;
  }

  return true;
}

function normalizeAppointmentCreatedTriggerConfig(rawConfig) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  const appointmentScope = cleanString(config.appointment_scope || 'all').toLowerCase() || 'all';
  const safeScope = APPOINTMENT_CREATED_SCOPE_VALUES.has(appointmentScope) ? appointmentScope : 'all';
  let appointmentTypeWithoutTreatment =
    cleanString(config.appointment_type_without_treatment || 'any').toLowerCase() || 'any';
  if (!APPOINTMENT_CREATED_WITHOUT_TREATMENT_TYPES.has(appointmentTypeWithoutTreatment)) {
    appointmentTypeWithoutTreatment = 'any';
  }
  if (safeScope !== 'without_treatment') {
    appointmentTypeWithoutTreatment = 'any';
  }
  const treatmentFilterRaw = cleanString(config.treatment_filter || 'all').toLowerCase() || 'all';
  const treatmentFilter = safeScope === 'with_treatment' && treatmentFilterRaw === 'specific'
    ? 'specific'
    : 'all';
  const treatmentIds = treatmentFilter === 'specific' && Array.isArray(config.treatment_ids)
    ? Array.from(new Set(config.treatment_ids.map(toIntOrNull).filter(Boolean)))
    : [];
  return {
    appointment_scope: safeScope,
    appointment_type_without_treatment: appointmentTypeWithoutTreatment,
    treatment_filter: treatmentFilter,
    treatment_ids: treatmentIds,
  };
}

function normalizeAppointmentBeforeTriggerConfig(rawConfig) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  const scheduleMoment = cleanString(config.schedule_moment || 'day_before').toLowerCase() || 'day_before';
  const safeMoment = APPOINTMENT_BEFORE_MOMENT_VALUES.has(scheduleMoment) ? scheduleMoment : 'day_before';
  const scheduleTimeMode = cleanString(config.schedule_time_mode || 'custom').toLowerCase() || 'custom';
  const safeTimeMode = APPOINTMENT_BEFORE_TIME_MODE_VALUES.has(scheduleTimeMode) ? scheduleTimeMode : 'custom';
  const customTime = safeTimeMode === 'custom' && /^\d{2}:\d{2}$/.test(cleanString(config.custom_time))
    ? cleanString(config.custom_time)
    : (safeTimeMode === 'custom' ? '09:00' : null);
  return {
    schedule_moment: safeMoment,
    schedule_time_mode: safeTimeMode,
    custom_time: customTime,
    exclude_if_booked_day_before: parseBool(config.exclude_if_booked_day_before, false) === true,
    exclude_if_booked_same_day: parseBool(config.exclude_if_booked_same_day, false) === true,
    exclude_if_not_confirmed: parseBool(config.exclude_if_not_confirmed, false) === true,
    only_if_not_confirmed: parseBool(config.only_if_not_confirmed, false) === true,
  };
}

function isAppointmentConfirmedForReminder(cita) {
  return CONFIRMED_APPOINTMENT_STATUSES.has(cleanString(cita?.estado).toLowerCase());
}

function resolveAppointmentBookingWindowForReminder(cita, timeZone) {
  const appointmentStartRaw = cita?.inicio || null;
  const appointmentCreatedRaw = cita?.created_at || cita?.createdAt || null;
  const appointmentStart = appointmentStartRaw ? new Date(appointmentStartRaw) : null;
  const appointmentCreatedAt = appointmentCreatedRaw ? new Date(appointmentCreatedRaw) : null;

  if (!(appointmentStart instanceof Date) || !Number.isFinite(appointmentStart.getTime())) {
    return null;
  }
  if (!(appointmentCreatedAt instanceof Date) || !Number.isFinite(appointmentCreatedAt.getTime())) {
    return null;
  }

  const appointmentDateLocal = formatDateLocal(appointmentStart, timeZone);
  const bookingDateLocal = formatDateLocal(appointmentCreatedAt, timeZone);
  if (!appointmentDateLocal || !bookingDateLocal) {
    return null;
  }

  if (bookingDateLocal === appointmentDateLocal) {
    return 'same_day';
  }
  if (bookingDateLocal === addDaysToLocalDate(appointmentDateLocal, -1)) {
    return 'day_before';
  }
  if (bookingDateLocal < addDaysToLocalDate(appointmentDateLocal, -1)) {
    return 'more_than_day_before';
  }
  return null;
}

function normalizeAppointmentAfterTriggerConfig(rawConfig) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  const scheduleMoment = cleanString(config.schedule_moment || 'day_after').toLowerCase() || 'day_after';
  const safeMoment = APPOINTMENT_AFTER_MOMENT_VALUES.has(scheduleMoment) ? scheduleMoment : 'day_after';
  const scheduleTimeMode = cleanString(config.schedule_time_mode || 'custom').toLowerCase() || 'custom';
  const safeTimeMode = APPOINTMENT_AFTER_TIME_MODE_VALUES.has(scheduleTimeMode) ? scheduleTimeMode : 'custom';
  const customTime = safeTimeMode === 'custom' && /^\d{2}:\d{2}$/.test(cleanString(config.custom_time))
    ? cleanString(config.custom_time)
    : (safeTimeMode === 'custom' ? '09:00' : null);
  return {
    schedule_moment: safeMoment,
    schedule_time_mode: safeTimeMode,
    custom_time: customTime,
  };
}

function getTemplateTriggerConfig(template) {
  const rawConfig =
    (template && typeof template.trigger_config === 'object' && template.trigger_config)
      ? template.trigger_config
      : null;
  const nodes = Array.isArray(template?.nodes) ? template.nodes : [];
  const entryNodeId = cleanString(template?.entry_node_id);
  const entryNode = nodes.find((node) => cleanString(node?.id) === entryNodeId);

  if (cleanString(template?.trigger_type) !== 'appointment_created') {
    const triggerType = cleanString(template?.trigger_type);
    if (triggerType === 'appointment_reminder_window') {
      return normalizeAppointmentBeforeTriggerConfig(rawConfig || entryNode?.config);
    }
    if (triggerType === 'appointment_after') {
      return normalizeAppointmentAfterTriggerConfig(rawConfig || entryNode?.config);
    }
    return null;
  }

  if (rawConfig) {
    return normalizeAppointmentCreatedTriggerConfig(rawConfig);
  }
  return normalizeAppointmentCreatedTriggerConfig(entryNode?.config);
}

function isRescheduleTemplateEligible(template, cita) {
  const reason = cleanString(cita?.reschedule_reason).toLowerCase() || 'clinic_schedule';
  const rawConfig = template && typeof template.trigger_config === 'object'
    ? template.trigger_config
    : {};
  const allowedReasons = normalizeStringArray(rawConfig?.reschedule_reasons)
    .map((value) => value.toLowerCase());

  if (!allowedReasons.length) {
    return reason === 'clinic_schedule';
  }
  return allowedReasons.includes(reason);
}

async function resolveClinicFallbackTemplate(cita, eventName) {
  const { clinicId, groupId, clinic, candidates } = await fetchClinicScopedTemplates(cita, eventName);
  if (!clinicId) return null;
  const timeZone = resolveClinicTimezone(clinic);

  if (!Array.isArray(candidates) || !candidates.length) {
    return null;
  }
  const catalogBindingMap = candidates.length > 1
    ? await loadCatalogBindingMapForTemplates(candidates)
    : new Map();
  const reviewOverrideState = await getClinicReviewAutomationOverrideState(clinicId, eventName);

  const citaHasTreatment = !!toIntOrNull(cita?.tratamiento_id);
  const citaTipo = cleanString(cita?.tipo_cita).toLowerCase() || 'continuacion';

  const scored = candidates
    .filter((template) => {
      if (templateHasNodeType(template, REVIEW_AUTOMATION_ACTION)) {
        return inspectExplicitReviewAutomation(template, {
          clinicId,
          requireActive: true,
        }).configured;
      }

      if (
        reviewOverrideState.disabled
        && templateHasNodeType(template, REVIEW_AUTOMATION_ACTION)
        && toIntOrNull(template?.clinic_id) !== clinicId
      ) {
        return false;
      }

      if (cleanString(template?.trigger_type) === 'appointment_rescheduled') {
        return isRescheduleTemplateEligible(template, cita);
      }

      if (cleanString(template?.trigger_type) !== 'appointment_created') {
        return true;
      }

      const triggerConfig = getTemplateTriggerConfig(template);
      if (!isAppointmentCreatedTemplateEligibleForCita(triggerConfig, cita, timeZone)) {
        return false;
      }
      const scope = triggerConfig?.appointment_scope || 'all';

      if (citaHasTreatment) {
        return scope === 'all' || scope === 'with_treatment';
      }

      if (scope === 'with_treatment') {
        return false;
      }
      if (scope === 'all') {
        return true;
      }
      const appointmentType = triggerConfig?.appointment_type_without_treatment || 'any';
      return appointmentType === 'any' || appointmentType === citaTipo;
    })
    .map((template) => {
      let score = 0;
      const templateClinicId = toIntOrNull(template?.clinic_id);
      const templateGroupId = toIntOrNull(template?.group_id);

      if (templateClinicId && templateClinicId === clinicId) score += 100;
      else if (templateGroupId && groupId && templateGroupId === groupId) score += 50;
      else if (template?.is_system) score += 10;

      const catalogBinding = getCatalogBindingForTemplate(template, catalogBindingMap);
      if (catalogBinding?.is_default_for_trigger && catalogBinding?.is_active !== false) {
        score += 25;
      }

      if (cleanString(template?.trigger_type) === 'appointment_created') {
        const triggerConfig = getTemplateTriggerConfig(template);
        const scope = triggerConfig?.appointment_scope || 'all';
        const appointmentType = triggerConfig?.appointment_type_without_treatment || 'any';
        if (citaHasTreatment) {
          if (scope === 'with_treatment') {
            score += 20;
            if (triggerConfig?.treatment_filter === 'specific') score += 15;
          }
          else if (scope === 'all') score += 5;
        } else {
          if (scope === 'without_treatment' && appointmentType === citaTipo) score += 30;
          else if (scope === 'without_treatment' && appointmentType === 'any') score += 20;
          else if (scope === 'all') score += 5;
        }
      }

      return { template, score };
    })
    .sort((a, b) => b.score - a.score);

  return scored[0]?.template || null;
}

async function fetchClinicScopedTemplates(cita, eventName, options = {}) {
  const clinicId = toIntOrNull(cita?.clinica_id);
  if (!clinicId) {
    return { clinicId: null, groupId: null, candidates: [] };
  }

  const clinic = await Clinica.findByPk(clinicId, {
    transaction: options.transaction,
    attributes: ['id_clinica', 'grupoClinicaId', 'configuracion'],
    raw: true,
  });
  const groupId = toIntOrNull(clinic?.grupoClinicaId);
  const candidates = await AutomationFlowTemplateV2.findAll({
    transaction: options.transaction,
    where: {
      trigger_type: eventName,
      published_at: { [Op.ne]: null },
      [Op.or]: [
        { clinic_id: clinicId },
        ...(groupId ? [{ clinic_id: null, group_id: groupId }] : []),
        { clinic_id: null, group_id: null, is_system: true },
      ],
    },
    order: [
      ['published_at', 'DESC'],
      ['version', 'DESC'],
      ['id', 'DESC'],
    ],
  });

  return { clinicId, groupId, clinic, candidates: selectEffectiveAppointmentTemplates(candidates, clinicId, groupId) };
}

function getScopeScoreForTemplate(template, clinicId, groupId) {
  const templateClinicId = toIntOrNull(template?.clinic_id);
  const templateGroupId = toIntOrNull(template?.group_id);

  if (templateClinicId && templateClinicId === clinicId) return 100;
  if (templateGroupId && groupId && templateGroupId === groupId) return 50;
  if (template?.is_system) return 10;
  return 0;
}

function buildScheduledSlotKey(triggerType, triggerConfig) {
  return [
    cleanString(triggerType).toLowerCase(),
    cleanString(triggerConfig?.schedule_moment || '').toLowerCase(),
    cleanString(triggerConfig?.schedule_time_mode || '').toLowerCase(),
    cleanString(triggerConfig?.custom_time || '').toLowerCase(),
  ].join('|');
}

function computeScheduledRunAt({
  cita,
  triggerType,
  triggerConfig,
  timeZone,
  pastWindowGraceMs = 0,
}) {
  const start = cita?.inicio ? new Date(cita.inicio) : null;
  const end = cita?.fin ? new Date(cita.fin) : start;
  if (!start || !Number.isFinite(start.getTime()) || !end || !Number.isFinite(end.getTime())) {
    return null;
  }
  const nowTs = Date.now();
  const allowedPastMs = Math.max(0, Number(pastWindowGraceMs) || 0);

  if (triggerType === 'appointment_reminder_window') {
    const bookingWindow = resolveAppointmentBookingWindowForReminder(cita, timeZone);
    if (triggerConfig?.exclude_if_booked_same_day && bookingWindow === 'same_day') {
      return null;
    }
    if (triggerConfig?.exclude_if_booked_day_before && bookingWindow === 'day_before') {
      return null;
    }

    // No se programan disparos retroactivos "antes de la cita" si la cita ya ha comenzado.
    if (start.getTime() <= nowTs) {
      return null;
    }
    if (triggerConfig?.schedule_time_mode === 'one_hour_before') {
      const runAt = new Date(start.getTime() - (60 * 60 * 1000));
      if (!runAt || runAt.getTime() <= nowTs - allowedPastMs) return null;
      if (runAt.getTime() >= start.getTime()) return null;
      return normalizeScheduledDate(runAt);
    }
    const baseDateLocal = formatDateLocal(start, timeZone);
    const targetDateLocal = triggerConfig?.schedule_moment === 'week_before'
      ? addDaysToLocalDate(baseDateLocal, -7)
      : triggerConfig?.schedule_moment === 'day_before'
        ? addDaysToLocalDate(baseDateLocal, -1)
        : baseDateLocal;
    if (!targetDateLocal) return null;
    const runAt = localDateTimeToUtc(targetDateLocal, `${triggerConfig?.custom_time || '09:00'}:00`, timeZone);
    // Si la ventana "antes de la cita" ya pasó cuando se crea o resincroniza la cita,
    // no la disparamos de forma retroactiva porque puede pisar el flujo de confirmación.
    if (!runAt || runAt.getTime() <= nowTs - allowedPastMs) return null;
    if (!runAt || runAt.getTime() >= start.getTime()) return null;
    return normalizeScheduledDate(runAt);
  }

  if (triggerType === 'appointment_after') {
    if (triggerConfig?.schedule_time_mode === 'one_hour_after') {
      return normalizeScheduledDate(new Date(end.getTime() + (60 * 60 * 1000)));
    }
    const baseDateLocal = formatDateLocal(end, timeZone);
    const targetDateLocal = triggerConfig?.schedule_moment === 'week_after'
      ? addDaysToLocalDate(baseDateLocal, 7)
      : triggerConfig?.schedule_moment === 'day_after'
        ? addDaysToLocalDate(baseDateLocal, 1)
        : baseDateLocal;
    if (!targetDateLocal) return null;
    const runAt = localDateTimeToUtc(targetDateLocal, `${triggerConfig?.custom_time || '09:00'}:00`, timeZone);
    if (!runAt || runAt.getTime() <= end.getTime()) return null;
    return normalizeScheduledDate(runAt);
  }

  return null;
}

function buildScheduledWindowIdentifier({ triggerType, triggerConfig, scheduledFor }) {
  return [
    'schedule',
    cleanString(triggerType).toLowerCase(),
    cleanString(triggerConfig?.schedule_moment || '').toLowerCase(),
    cleanString(triggerConfig?.schedule_time_mode || '').toLowerCase(),
    cleanString(triggerConfig?.custom_time || '').toLowerCase() || 'auto',
    scheduledFor instanceof Date && Number.isFinite(scheduledFor.getTime()) ? scheduledFor.toISOString() : '',
  ].join(':');
}

async function resolveScheduledTemplatesForCita(cita, eventName, options = {}) {
  if (!SCHEDULED_APPOINTMENT_TRIGGER_TYPES.has(cleanString(eventName))) {
    return [];
  }
  if (await isTreatmentAutomationDisabledForEvent(cita, eventName, options)) {
    return [];
  }

  const { clinicId, groupId, candidates } = await fetchClinicScopedTemplates(cita, eventName, options);
  const catalogBindingMap = Array.isArray(candidates) && candidates.length > 1
    ? await loadCatalogBindingMapForTemplates(candidates, options)
    : new Map();
  const byTemplateKey = new Map();
  for (const row of candidates || []) {
    const key = cleanString(row?.template_key);
    if (!key || byTemplateKey.has(key)) continue;
    byTemplateKey.set(key, row);
  }

  const boundTemplate = await resolveTemplateBoundToTratamiento(cita, eventName, options);
  if (boundTemplate) {
    byTemplateKey.set(cleanString(boundTemplate.template_key), boundTemplate);
  }

  const bestBySlot = new Map();
  Array.from(byTemplateKey.values()).forEach((template) => {
    const triggerConfig = getTemplateTriggerConfig(template);
    if (!triggerConfig) return;
    const isFollowup = templateFamilyKey(template) === APPOINTMENT_CONFIRMATION_FOLLOWUP_FAMILY;
    if (isFollowup && (!options.includeConfirmationFollowup
      || !require('../lib/appointment-confirmation-followup').canSchedule(template, clinicId))) return;
    const slot = buildScheduledSlotKey(eventName, triggerConfig);
    const slotKey = isFollowup ? `${slot}:${APPOINTMENT_CONFIRMATION_FOLLOWUP_FAMILY}` : slot;
    const candidate = {
      template,
      slotKey,
      score: template.id === boundTemplate?.id
        ? 1000
        : getScopeScoreForTemplate(template, clinicId, groupId)
          + (getCatalogBindingForTemplate(template, catalogBindingMap)?.is_default_for_trigger ? 25 : 0),
    };
    const current = bestBySlot.get(slotKey);
    if (!current || candidate.score > current.score || (candidate.score === current.score && Number(template.version || 0) > Number(current.template.version || 0))) {
      bestBySlot.set(slotKey, candidate);
    }
  });

  return Array.from(bestBySlot.values()).map((item) => item.template);
}

async function listExistingScheduledJobs(citaId) {
  const numericCitaId = toIntOrNull(citaId);
  if (!numericCitaId) return [];

  return JobRequest.findAll({
    where: {
      origin: 'appointment_automation_schedule',
      status: { [Op.in]: ['pending', 'waiting'] },
      [Op.and]: [
        db.Sequelize.literal(`CAST(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.appointment_id')) AS UNSIGNED) = ${numericCitaId}`),
      ],
    },
    order: [['id', 'DESC']],
  });
}

async function resolveClinicScope(cita) {
  const clinicId = toIntOrNull(cita?.clinica_id);
  if (!clinicId) {
    return { clinic_id: null, group_id: null };
  }

  const clinic = await Clinica.findByPk(clinicId, {
    attributes: ['id_clinica', 'grupoClinicaId'],
  });

  return {
    clinic_id: clinicId,
    group_id: toIntOrNull(clinic?.grupoClinicaId),
  };
}

function buildExecutionContext({ cita, eventName, userName = null, userEmail = null, triggerData = null, triggerConfig = null }) {
  const leadIntakeId = toIntOrNull(cita?.lead_intake_id);
  const appointmentOrigin = leadIntakeId ? 'lead' : 'manual';
  const createdAt = cita?.created_at || cita?.createdAt || null;
  const updatedAt = cita?.updated_at || cita?.updatedAt || null;
  const extraTriggerData = triggerData && typeof triggerData === 'object' ? triggerData : {};

  return {
    trigger: {
      type: eventName,
      ...(triggerConfig?.schedule_moment ? { schedule_moment: triggerConfig.schedule_moment } : {}),
      data: {
        cita_id: toIntOrNull(cita?.id_cita),
        appointment_id: toIntOrNull(cita?.id_cita),
        clinica_id: toIntOrNull(cita?.clinica_id),
        clinic_id: toIntOrNull(cita?.clinica_id),
        paciente_id: toIntOrNull(cita?.paciente_id),
        tratamiento_id: toIntOrNull(cita?.tratamiento_id),
        tipo_cita: cleanString(cita?.tipo_cita).toLowerCase() || null,
        lead_intake_id: leadIntakeId,
        lead_id: leadIntakeId,
        appointment_origin: appointmentOrigin,
        origin: appointmentOrigin,
        estado: cleanString(cita?.estado).toLowerCase() || null,
        reschedule_reason: cleanString(cita?.reschedule_reason).toLowerCase() || null,
        usuario_nombre: cleanString(userName),
        usuario_email: cleanString(userEmail),
        created_at: createdAt,
        appointment_created_at: createdAt,
        updated_at: updatedAt,
        inicio: cita?.inicio || null,
        fin: cita?.fin || null,
        ...extraTriggerData,
      },
    },
    appointment: {
      id_cita: toIntOrNull(cita?.id_cita),
      clinica_id: toIntOrNull(cita?.clinica_id),
      paciente_id: toIntOrNull(cita?.paciente_id),
      tratamiento_id: toIntOrNull(cita?.tratamiento_id),
      tipo_cita: cleanString(cita?.tipo_cita).toLowerCase() || null,
      lead_intake_id: leadIntakeId,
      origin: appointmentOrigin,
      estado: cleanString(cita?.estado).toLowerCase() || null,
      reschedule_reason: cleanString(cita?.reschedule_reason).toLowerCase() || null,
      usuario_nombre: cleanString(userName),
      usuario_email: cleanString(userEmail),
      created_at: createdAt,
      updated_at: updatedAt,
      inicio: cita?.inicio || null,
      fin: cita?.fin || null,
    },
    ...(leadIntakeId ? {
      lead: {
        id: leadIntakeId,
        lead_intake_id: leadIntakeId,
      },
    } : {}),
    outputs: {},
  };
}

async function resolveAppointmentCommunicationLanguage(cita) {
  const patientId = toIntOrNull(cita?.paciente_id);
  if (!patientId) return 'es';
  const patient = await db.Paciente.findByPk(patientId, {
    attributes: ['idioma_preferido'],
    raw: true,
  });
  return normalizeWhatsappLocale(patient?.idioma_preferido, { fallback: 'es' }) || 'es';
}

async function inspectReminderArrival(cita) {
  return require('./appointmentReminderSequence.service').current().inspectAppointment({ appointment: cita });
}

async function reminderOrLinkedFollower(cita, eventName) {
  if (eventName === 'appointment_reminder_window') {
    const daily = await inspectReminderArrival(cita);
    return daily.follower ? { skipped: true, reason: daily.reason || 'patient_day_uses_first_arrival' } : null;
  }
  return await require('./appointmentPatientLinks.service').follower(db, cita?.id_cita)
    ? { skipped: true, reason: 'linked_appointment_uses_first_notice' } : null;
}

async function enqueueExecutionForTemplate(cita, template, options = {}) {
  const followup = require('../lib/appointment-confirmation-followup');
  const isFollowup = followup.isFamily(template);
  if (isFollowup && !followup.canSchedule(template, cita?.clinica_id)) {
    return { success: true, skipped: true, reason: 'followup_clinic_scope_required' };
  }
  const eventName = normalizeEventName(options.event_name) || cleanString(template?.trigger_type) || mapEstadoToEvent(cita?.estado) || 'appointment_created';
  if (eventName === 'appointment_rescheduled' && require('../lib/appointment-reschedule-notice').suppressRescheduleNotice(cita)) {
    return { success: true, skipped: true, reason: 'reschedule_notice_declined_by_operator' };
  }
  if (!require('../lib/appointment-care').allowsAppointmentAutomation(cita, eventName)) {
    return { success: true, skipped: true, reason: 'appointment_care_stage_ineligible' };
  }
  const follower = await reminderOrLinkedFollower(cita, eventName);
  if (follower) return { success: true, ...follower };
  if (await require('./appointmentVisitManaged.service').current().managedVisit(cita)) {
    if (isFollowup) return { success: true, skipped: true, reason: 'followup_visit_requires_own_circuit' };
    return enqueueExecutionForCita(cita, options);
  }
  const citaId = toIntOrNull(cita?.id_cita);
  if (!citaId || !template) {
    return { success: false, skipped: true, reason: 'invalid_cita' };
  }
  if (importedTriggerHeld(cita, template)) {
    return { success: true, skipped: true, reason: 'imported_historical_appointment' };
  }

  if (templateHasNodeType(template, REVIEW_AUTOMATION_ACTION)) {
    const reviewConfiguration = inspectExplicitReviewAutomation(template, {
      clinicId: cita?.clinica_id,
      requireActive: true,
    });
    if (!reviewConfiguration.configured) {
      return {
        success: true,
        skipped: true,
        reason: 'review_automation_requires_explicit_configuration',
        configuration_errors: reviewConfiguration.errors,
      };
    }
  }

  if (!APPOINTMENT_TRIGGER_TYPES.has(cleanString(template.trigger_type))) {
    return { success: false, skipped: true, reason: 'no_template_for_event' };
  }
  const templateConfig = getTemplateTriggerConfig(template);
  if (shouldSuppressAppointmentTrigger(cita, eventName, templateConfig)
    && !(eventName === 'appointment_reminder_window' && templateConfig.schedule_moment === 'day_before'
      && require('../lib/whatsappImportedReminderRelease').permits(cita, { templateVersionId: Number(template.id) }))) {
    return { success: true, skipped: true, reason: 'appointment_notification_suppressed' };
  }

  const idempotencyKey = cleanString(options.idempotency_key) || buildIdempotencyKey({
    triggerType: eventName,
    citaId,
    templateVersionId: template.id,
    windowIdentifier: options.window_identifier,
  });

  let reminderSkipReason = null;
  const ensureExecutionDispatch = async (execution, requestedBy) => {
    if (!['running', 'waiting'].includes(cleanString(execution?.status).toLowerCase())) {
      return null;
    }
    if (eventName === 'appointment_reminder_window' && !isFollowup) {
      const claim = await require('./appointmentReminderSequence.service').current().claimExecution({
        appointment: cita, executionId: Number(execution.id), scheduleMoment: templateConfig.schedule_moment });
      if (!claim.allowed) {
        reminderSkipReason = claim.reason || 'patient_day_reminder_already_owned';
        await FlowExecutionV2.update({ status: 'cancelled', current_node_id: null, wait_until: null,
          waiting_meta: null, last_error: reminderSkipReason }, { where: { id: execution.id,
          status: { [Op.in]: ['running','waiting'] } } });
        return null;
      }
    }
    const { job } = await jobRequestsService.enqueueUniqueJobRequest({
      type: 'automations_v2_execute',
      priority: 'critical',
      origin: 'appointment_automation_v2',
      payload: { execution_id: execution.id },
      dedupeScope: `flow_execution:${execution.id}`,
      requestedBy,
      requestedByName: cleanString(options.user_name) || null,
      requestedByRole: cleanString(options.user_role) || 'system',
    });
    jobScheduler.triggerImmediate(job.id).catch(() => {});
    return job;
  };

  const existing = await FlowExecutionV2.findOne({ where: { idempotency_key: idempotencyKey } });
  if (existing) {
    const requestedBy = toIntOrNull(options.user_id) || toIntOrNull(template.created_by) || 1;
    const queueJob = await ensureExecutionDispatch(existing, requestedBy);
    return {
      success: true,
      deduplicated: true,
      execution: existing,
      template,
      queue_job_id: queueJob?.id || null,
      ...(reminderSkipReason ? { skipped: true, reason: reminderSkipReason } : {}),
    };
  }

  const scope = await resolveClinicScope(cita);
  const requestedBy = toIntOrNull(options.user_id) || toIntOrNull(template.created_by) || 1;
  const context = buildExecutionContext({
    cita,
    eventName,
    userName: options.user_name || null,
    userEmail: options.user_email || null,
    triggerData: options.trigger_data || null,
    triggerConfig: templateConfig,
  });
  context.communication_language = await resolveAppointmentCommunicationLanguage(cita);

  let createdExecution = null;
  let executionCreated = false;
  try {
    createdExecution = await require('../lib/automation-runtime-stop').createExecution({
      idempotency_key: idempotencyKey,
      template_version_id: template.id,
      engine_version: template.engine_version || 'v2',
      status: 'running',
      context,
      current_node_id: template.entry_node_id,
      trigger_type: eventName,
      trigger_entity_type: 'appointment',
      trigger_entity_id: citaId,
      clinic_id: scope.clinic_id,
      group_id: scope.group_id,
      created_by: requestedBy,
    }, { jobClaim: options.jobClaim });
    executionCreated = true;
  } catch (error) {
    if (require('../lib/automation-runtime-stop').isStop(error)) {
      return { success: true, skipped: true, reason: 'template_not_active' };
    }
    const uniqueConflict = error?.name === 'SequelizeUniqueConstraintError'
      || /idempotency/i.test(String(error?.message || ''));
    if (!uniqueConflict) throw error;
    createdExecution = await FlowExecutionV2.findOne({ where: { idempotency_key: idempotencyKey } });
    if (!createdExecution) throw error;
  }
  const io = getIO();
  if (io && executionCreated) {
    const clinicId = toIntOrNull(createdExecution.clinic_id);
    const payload = {
      execution_id: createdExecution.id,
      template_version_id: createdExecution.template_version_id,
      status: createdExecution.status,
      current_node_id: createdExecution.current_node_id,
      clinic_id: clinicId,
      group_id: createdExecution.group_id || null,
      trigger_type: createdExecution.trigger_type,
      trigger_entity_type: createdExecution.trigger_entity_type,
      trigger_entity_id: createdExecution.trigger_entity_id,
      created_at: createdExecution.created_at,
    };
    if (clinicId) io.to(`clinic:${clinicId}`).emit('flow_execution:created', payload);
    else io.emit('flow_execution:created', payload);
  }

  const queueJob = await ensureExecutionDispatch(createdExecution, requestedBy);

  return {
    success: true,
    deduplicated: !executionCreated,
    execution: createdExecution,
    template,
    queue_job_id: queueJob?.id || null,
    ...(reminderSkipReason ? { skipped: true, reason: reminderSkipReason } : {}),
  };
}

async function enqueueExecutionForCita(cita, options = {}) {
  const eventName = normalizeEventName(options.event_name) || mapEstadoToEvent(cita?.estado) || 'appointment_created';
  if (!require('../lib/appointment-care').allowsAppointmentAutomation(cita, eventName)) {
    return { success: true, skipped: true, reason: 'appointment_care_stage_ineligible' };
  }
  const follower = await reminderOrLinkedFollower(cita, eventName);
  if (follower) return { success: true, ...follower };
  const citaId = toIntOrNull(cita?.id_cita);
  if (!citaId) {
    return { success: false, skipped: true, reason: 'invalid_cita' };
  }
  const managed = await require('./appointmentVisitManaged.service').current().publishCita(cita, options, async (row, template, supplied) => {
    const context = buildExecutionContext({ cita: row, eventName: template.trigger_type, userName: supplied.user_name || null,
      userEmail: supplied.user_email || null, triggerData: supplied.trigger_data || null, triggerConfig: getTemplateTriggerConfig(template) });
    context.communication_language = await resolveAppointmentCommunicationLanguage(row);
    return context;
  });
  if (managed) return managed;
  if (isImportedHistoricalAppointment(cita)) {
    return { success: true, skipped: true, reason: 'imported_historical_appointment' };
  }

  if (shouldSuppressAppointmentTrigger(cita, eventName)) {
    return { success: true, skipped: true, reason: 'appointment_notification_suppressed' };
  }
  const template = await resolveTemplateForCitaEvent(cita, eventName);
  if (!template || !APPOINTMENT_TRIGGER_TYPES.has(cleanString(template.trigger_type))) {
    return { success: false, skipped: true, reason: 'no_template_for_event' };
  }

  return enqueueExecutionForTemplate(cita, template, {
    ...options,
    event_name: eventName,
    window_identifier: cleanString(options.window_identifier)
      || (eventName === 'appointment_rescheduled' ? buildRescheduledWindowIdentifier(cita) : null),
  });
}

async function cancelActiveExecutionsForCita(cita, options = {}) {
  const citaId = toIntOrNull(cita?.id_cita || cita);
  if (!Number.isSafeInteger(citaId) || citaId <= 0) {
    return { success: false, skipped: true, reason: 'invalid_cita' };
  }

  const excludeTriggerTypes = normalizeStringArray(options.exclude_trigger_types || options.excludeTriggerTypes);
  const excludeExecutionIds = normalizeStringArray(
    options.exclude_execution_ids || options.excludeExecutionIds
  ).map(toIntOrNull).filter(Boolean);
  const where = {
    trigger_entity_type: 'appointment',
    trigger_entity_id: citaId,
    status: { [Op.in]: ['running', 'waiting'] },
  };
  if (excludeTriggerTypes.length) {
    where.trigger_type = { [Op.notIn]: excludeTriggerTypes };
  }
  if (excludeExecutionIds.length) {
    where.id = { [Op.notIn]: excludeExecutionIds };
  }

  // A movement retry may arrive after the new purpose execution was already
  // published. Legacy cleanup must cancel obsolete revisions, not that current
  // execution. Repeat the native revision predicate in the UPDATE as well as
  // the discovery SELECT, so a concurrent canonical movement cannot turn a
  // stale JS projection into permission to cancel the new purpose. This guard
  // deliberately adds no family/execution -> appointment lock inversion.
  const managedVisit = options.preserve_current_visit_revision !== false
    && db.AppointmentVisitMember && db.AppointmentVisit
    ? await require('./appointmentVisitManaged.service').current().managedVisit(cita) : null;
  const currentRevisionGuard = managedVisit ? db.sequelize.literal(`NOT EXISTS (
    SELECT 1 FROM AppointmentVisitMembers AS avm
    INNER JOIN AppointmentVisits AS av ON av.id = avm.visit_id
    WHERE avm.appointment_id = ${citaId} AND av.owner_appointment_id = ${citaId}
      AND av.runtime_enrollment IS NOT NULL
      AND av.id = JSON_UNQUOTE(JSON_EXTRACT(context, '$.appointment_visit.visit_id'))
      AND av.communication_revision = CAST(JSON_UNQUOTE(JSON_EXTRACT(context, '$.appointment_visit.communication_revision')) AS UNSIGNED)
      AND av.runtime_enrollment_sha256 = JSON_UNQUOTE(JSON_EXTRACT(context, '$.appointment_visit.enrollment_sha256'))
  )`) : null;
  if (currentRevisionGuard) where[Op.and] = currentRevisionGuard;

  const executions = await FlowExecutionV2.findAll({
    where,
    attributes: ['id'],
    raw: true,
  });
  let executionIds = executions.map((row) => toIntOrNull(row.id)).filter(Boolean);
  if (!executionIds.length) {
    return {
      success: true,
      cancelled_executions: 0,
      cancelled_jobs: 0,
    };
  }

  const reason = cleanString(options.reason) || 'appointment_status_cancelled_active_flow';
  const [cancelled] = await FlowExecutionV2.update(
    {
      status: 'cancelled',
      current_node_id: null,
      wait_until: null,
      waiting_meta: null,
      last_error: reason,
      updated_at: new Date(),
    },
    {
      where: {
        id: { [Op.in]: executionIds },
        status: { [Op.in]: ['running', 'waiting'] },
        ...(currentRevisionGuard ? { [Op.and]: currentRevisionGuard } : {}),
      },
    }
  );

  if (currentRevisionGuard) {
    // Only cancel jobs of rows the guarded UPDATE actually left cancelled.
    // An execution protected between SELECT and UPDATE keeps its queued work.
    executionIds = (await FlowExecutionV2.findAll({ where: {
      id: { [Op.in]: executionIds }, status: 'cancelled', last_error: reason,
    }, attributes: ['id'], raw: true })).map(row => toIntOrNull(row.id)).filter(Boolean);
  }

  const jobsToCancel = [];
  for (const executionId of executionIds) {
    const jobs = await JobRequest.findAll({
      where: {
        type: 'automations_v2_execute',
        status: { [Op.in]: ['pending', 'queued', 'waiting'] },
        [Op.and]: db.sequelize.where(
          db.sequelize.literal("CAST(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.execution_id')) AS UNSIGNED)"),
          executionId
        ),
      },
      attributes: ['id'],
      raw: true,
    });
    jobsToCancel.push(...jobs.map((job) => toIntOrNull(job.id)).filter(Boolean));
  }

  const uniqueJobIds = Array.from(new Set(jobsToCancel));
  await Promise.all(uniqueJobIds.map((jobId) => jobRequestsService.markCancelled(jobId, {
    errorMessage: reason,
  })));

  return {
    success: true,
    cancelled_executions: cancelled,
    cancelled_jobs: uniqueJobIds.length,
  };
}

async function syncScheduledTriggersForCita(cita, options = {}) {
  const citaId = toIntOrNull(cita?.id_cita);
  if (!citaId) return { success: false, skipped: true, reason: 'invalid_cita' };
  const daily = await inspectReminderArrival(cita);
  const linkedFollower = await require('./appointmentPatientLinks.service').follower(db, citaId);
  const managedSchedule = !daily.follower && !linkedFollower
    ? await require('./appointmentVisitManaged.service').current().syncReminderIntents(cita) : null;
  if (managedSchedule) return managedSchedule;
  if (isImportedHistoricalAppointment(cita) && !require('../lib/whatsappImportedReminderRelease').permits(cita)) {
    const existingJobs = await listExistingScheduledJobs(citaId);
    await Promise.all(existingJobs.map((job) => jobRequestsService.markCancelled(job.id, {
      errorMessage: 'imported_historical_appointment_cancelled_schedule',
    })));
    return {
      success: true,
      cancelled_jobs: existingJobs.map((job) => job.id),
      scheduled_jobs: [],
      skipped: true,
      reason: 'imported_historical_appointment',
    };
  }

  const normalizedStatus = cleanString(cita?.estado).toLowerCase();
  const existingJobs = await listExistingScheduledJobs(citaId);

  if (normalizedStatus && !ACTIVE_APPOINTMENT_STATUSES.has(normalizedStatus)
    && !require('../lib/appointment-care').allowsAppointmentAutomation(cita, 'appointment_after')) {
    await Promise.all(existingJobs.map((job) => jobRequestsService.markCancelled(job.id, {
      errorMessage: `appointment_status_${normalizedStatus}_cancelled_schedule`,
    })));
    return {
      success: true,
      cancelled_jobs: existingJobs.map((job) => job.id),
      scheduled_jobs: [],
      skipped: true,
      reason: 'inactive_appointment_status',
    };
  }

  const clinic = cita?.clinica_id
    ? await Clinica.findByPk(cita.clinica_id, {
        attributes: ['id_clinica', 'configuracion'],
        raw: true,
      })
    : null;
  const timeZone = resolveClinicTimezone(clinic);

  const desiredJobs = [];
  for (const triggerType of Array.from(SCHEDULED_APPOINTMENT_TRIGGER_TYPES)) {
    if (triggerType === 'appointment_reminder_window' ? daily.follower : linkedFollower) continue;
    if (!require('../lib/appointment-care').allowsAppointmentAutomation(cita, triggerType)) continue;
    const templates = await resolveScheduledTemplatesForCita(cita, triggerType, { includeConfirmationFollowup: true });
    templates.forEach((template) => {
      if (importedTriggerHeld(cita, template)) return;
      const triggerConfig = getTemplateTriggerConfig(template);
      const released = triggerType === 'appointment_reminder_window' && triggerConfig.schedule_moment === 'day_before'
        && require('../lib/whatsappImportedReminderRelease').permits(cita, { templateVersionId: Number(template.id) });
      if (shouldSuppressAppointmentTrigger(cita, triggerType, triggerConfig) && !released) return;
      const scheduledFor = computeScheduledRunAt({
        cita,
        triggerType,
        triggerConfig,
        timeZone,
      });
      if (!scheduledFor || !Number.isFinite(scheduledFor.getTime())) return;
      if (options.future_only === true && scheduledFor.getTime() <= Date.now()) return;
      const operations = require('../lib/whatsappImportedAppointmentOperations');
      const operationalPolicy = operations.read();
      if (operations.allowsAppointment(cita, { policy: operationalPolicy })
        && scheduledFor.getTime() < Date.parse(operationalPolicy.approvedAt)) return;
      const windowIdentifier = buildScheduledWindowIdentifier({
        triggerType,
        triggerConfig,
        scheduledFor,
      });
      desiredJobs.push({
        triggerType,
        templateKey: cleanString(template.template_key),
        scheduledFor,
        windowIdentifier,
      });
    });
  }

  const desiredKeySet = new Set(
    desiredJobs.map((item) => `${item.triggerType}:${item.templateKey}:${item.windowIdentifier}`)
  );

  const cancelledJobIds = [];
  for (const job of existingJobs) {
    const payload = job?.payload && typeof job.payload === 'object' ? job.payload : {};
    const existingKey = [
      cleanString(payload.trigger_type),
      cleanString(payload.template_key),
      cleanString(payload.window_identifier),
    ].join(':');
    const belongsToCurrentRuntime = jobRequestsService.matchesCurrentRuntimeNamespace(payload, {
      allowUnscoped: false,
    });
    if (!desiredKeySet.has(existingKey) || !belongsToCurrentRuntime) {
      await jobRequestsService.markCancelled(job.id, {
        errorMessage: belongsToCurrentRuntime
          ? 'superseded_by_appointment_resync'
          : 'superseded_by_runtime_namespace_resync',
      });
      cancelledJobIds.push(job.id);
    }
  }

  const activeExistingJobs = await listExistingScheduledJobs(citaId);
  const existingKeySet = new Set(activeExistingJobs.map((job) => {
    const payload = job?.payload && typeof job.payload === 'object' ? job.payload : {};
    return [
      cleanString(payload.trigger_type),
      cleanString(payload.template_key),
      cleanString(payload.window_identifier),
    ].join(':');
  }));

  const scheduledJobIds = [];
  for (const item of desiredJobs) {
    const dedupeKey = `${item.triggerType}:${item.templateKey}:${item.windowIdentifier}`;
    if (existingKeySet.has(dedupeKey)) continue;

    const runNow = item.scheduledFor.getTime() <= Date.now();
    const job = await jobRequestsService.enqueueJobRequest({
      type: 'appointment_automation_schedule_fire',
      priority: 'high',
      status: 'waiting',
      origin: 'appointment_automation_schedule',
      payload: {
        appointment_id: citaId,
        trigger_type: item.triggerType,
        template_key: item.templateKey,
        window_identifier: item.windowIdentifier,
        scheduled_for: item.scheduledFor.toISOString(),
      },
      requestedBy: toIntOrNull(options.user_id) || null,
      requestedByName: cleanString(options.user_name) || null,
      requestedByRole: cleanString(options.user_role) || 'system',
      nextRunAt: runNow ? new Date() : item.scheduledFor,
    });
    scheduledJobIds.push(job.id);
    if (runNow) {
      jobScheduler.triggerImmediate(job.id).catch(() => {});
    }
  }

  return {
    success: true,
    scheduled_jobs: scheduledJobIds,
    cancelled_jobs: cancelledJobIds,
    desired_count: desiredJobs.length,
  };
}

async function resolveClinicIdsForTemplateScope(template) {
  const clinicId = toIntOrNull(template?.clinic_id);
  if (clinicId) return [clinicId];

  const groupId = toIntOrNull(template?.group_id);
  if (!groupId) return [];

  const clinics = await Clinica.findAll({
    where: { grupoClinicaId: groupId },
    attributes: ['id_clinica'],
    raw: true,
  });

  return clinics
    .map((clinic) => toIntOrNull(clinic.id_clinica))
    .filter(Boolean);
}

async function backfillScheduledTriggersForTemplate(template, options = {}) {
  const triggerType = cleanString(template?.trigger_type);
  if (!SCHEDULED_APPOINTMENT_TRIGGER_TYPES.has(triggerType)) {
    return {
      success: true,
      skipped: true,
      reason: 'not_scheduled_trigger',
      processed: 0,
      scheduled_jobs: 0,
    };
  }

  if (!template?.published_at || template?.is_active === false) {
    return {
      success: true,
      skipped: true,
      reason: 'template_not_active_or_published',
      processed: 0,
      scheduled_jobs: 0,
    };
  }

  const clinicIds = await resolveClinicIdsForTemplateScope(template);
  if (!clinicIds.length) {
    return {
      success: true,
      skipped: true,
      reason: 'template_without_clinic_scope',
      processed: 0,
      scheduled_jobs: 0,
    };
  }

  const limit = Math.max(1, Math.min(Number(options.limit) || 1000, 5000));
  const citas = await db.CitaPaciente.findAll({
    where: {
      clinica_id: { [Op.in]: clinicIds },
      inicio: { [Op.gt]: new Date() },
      estado: { [Op.in]: Array.from(ACTIVE_APPOINTMENT_STATUSES) },
    },
    order: [['inicio', 'ASC']],
    limit,
  });

  const summary = {
    success: true,
    skipped: false,
    processed: 0,
    scheduled_jobs: 0,
    cancelled_jobs: 0,
    errors: [],
  };

  for (const citaModel of citas) {
    const cita = citaModel?.toJSON ? citaModel.toJSON() : citaModel;
    try {
      const result = await syncScheduledTriggersForCita(cita, options);
      summary.processed += 1;
      summary.scheduled_jobs += Array.isArray(result?.scheduled_jobs) ? result.scheduled_jobs.length : 0;
      summary.cancelled_jobs += Array.isArray(result?.cancelled_jobs) ? result.cancelled_jobs.length : 0;
    } catch (err) {
      summary.errors.push({
        cita_id: toIntOrNull(cita?.id_cita),
        message: err?.message || String(err),
      });
    }
  }

  return summary;
}

async function getExecutionsByAppointmentId(citaId, limit = 25) {
  const numericCitaId = toIntOrNull(citaId);
  if (!numericCitaId) return [];

  const rows = await FlowExecutionV2.findAll({
    where: {
      trigger_entity_type: 'appointment',
      trigger_entity_id: numericCitaId,
    },
    include: [
      {
        model: AutomationFlowTemplateV2,
        as: 'templateVersion',
        attributes: ['id', 'template_key', 'version', 'name', 'trigger_type', 'nodes'],
        required: false,
      },
    ],
    order: [['updated_at', 'DESC']],
    limit: Math.max(1, Math.min(100, Number(limit) || 25)),
  });

  return rows;
}

async function getLatestExecutionByAppointmentId(citaId) {
  const rows = await getExecutionsByAppointmentId(citaId, 50);
  return pickPreferredExecution(rows);
}

async function getExecutionLogs(executionId, limit = 100) {
  const numericExecutionId = toIntOrNull(executionId);
  if (!numericExecutionId) return [];

  return FlowExecutionLogV2.findAll({
    where: { flow_execution_id: numericExecutionId },
    order: [['id', 'ASC']],
    limit: Math.max(1, Math.min(500, Number(limit) || 100)),
  });
}

async function fireScheduledTrigger(payload = {}, options = {}) {
  const citaId = toIntOrNull(payload.appointment_id);
  const triggerType = normalizeEventName(payload.trigger_type);
  const templateKey = cleanString(payload.template_key);
  const expectedWindowIdentifier = cleanString(payload.window_identifier);
  if (!citaId || !triggerType || !templateKey) {
    return { success: false, skipped: true, reason: 'invalid_payload' };
  }

  const citaModel = await db.CitaPaciente.findByPk(citaId);
  if (!citaModel) {
    return { success: false, skipped: true, reason: 'appointment_not_found' };
  }
  const cita = citaModel.toJSON ? citaModel.toJSON() : citaModel;
  const normalizedStatus = cleanString(cita?.estado).toLowerCase();
  if (!require('../lib/appointment-care').allowsAppointmentAutomation(cita, triggerType)) {
    return { success: true, skipped: true, reason: 'appointment_care_stage_ineligible' };
  }
  if (['cambio_solicitado', 'cancelada', 'no_asistio'].includes(normalizedStatus)) {
    return { success: true, skipped: true, reason: `appointment_${normalizedStatus}` };
  }

  const clinic = cita?.clinica_id
    ? await Clinica.findByPk(cita.clinica_id, {
        attributes: ['id_clinica', 'configuracion'],
        raw: true,
      })
    : null;
  const timeZone = resolveClinicTimezone(clinic);

  const effectiveTemplates = await resolveScheduledTemplatesForCita(cita, triggerType, { includeConfirmationFollowup: true });
  const template = effectiveTemplates.find(row => cleanString(row.template_key) === templateKey);
  if (!template) {
    return { success: true, skipped: true, reason: 'template_not_active' };
  }
  if (importedTriggerHeld(cita, template)) {
    return { success: true, skipped: true, reason: 'imported_historical_appointment' };
  }

  const triggerConfig = getTemplateTriggerConfig(template);
  const released = triggerType === 'appointment_reminder_window' && triggerConfig.schedule_moment === 'day_before'
    && require('../lib/whatsappImportedReminderRelease').permits(cita, { templateVersionId: Number(template.id) });
  const follower = await reminderOrLinkedFollower(cita, triggerType);
  if (follower) return { success: true, ...follower };
  const daily = triggerType === 'appointment_reminder_window' ? await inspectReminderArrival(cita) : null;
  const reminderConfirmed = daily ? daily.confirmedForReminder : isAppointmentConfirmedForReminder(cita);
  if (shouldSuppressAppointmentTrigger(cita, triggerType, triggerConfig) && !released) {
    return { success: true, skipped: true, reason: 'appointment_notification_suppressed' };
  }
  if (
    triggerType === 'appointment_reminder_window' &&
    triggerConfig?.exclude_if_not_confirmed === true &&
    !reminderConfirmed
  ) {
    return { success: true, skipped: true, reason: 'appointment_not_confirmed' };
  }
  if (
    triggerType === 'appointment_reminder_window' &&
    triggerConfig?.only_if_not_confirmed === true &&
    reminderConfirmed
  ) {
    return { success: true, skipped: true, reason: 'appointment_already_confirmed' };
  }

  const scheduledFor = computeScheduledRunAt({
    cita,
    triggerType,
    triggerConfig,
    timeZone,
    pastWindowGraceMs: SCHEDULED_TRIGGER_FIRE_GRACE_MS,
  });
  if (!scheduledFor || !Number.isFinite(scheduledFor.getTime())) {
    return { success: true, skipped: true, reason: 'invalid_schedule' };
  }
  const operations = require('../lib/whatsappImportedAppointmentOperations');
  const operationalPolicy = operations.read();
  if (operations.allowsAppointment(cita, { policy: operationalPolicy })
    && scheduledFor.getTime() < Date.parse(operationalPolicy.approvedAt)) {
    return { success: true, skipped: true, reason: 'imported_appointment_backlog_not_authorized' };
  }

  const effectiveWindowIdentifier = buildScheduledWindowIdentifier({
    triggerType,
    triggerConfig,
    scheduledFor,
  });
  if (expectedWindowIdentifier && effectiveWindowIdentifier !== expectedWindowIdentifier) {
    return {
      success: true,
      skipped: true,
      reason: 'stale_schedule_window',
      expected_window_identifier: effectiveWindowIdentifier,
    };
  }

  if (scheduledFor.getTime() > Date.now()) {
    return {
      success: true,
      waiting: true,
      scheduled_for: scheduledFor.toISOString(),
    };
  }

  return enqueueExecutionForTemplate(cita, template, {
    event_name: triggerType,
    window_identifier: effectiveWindowIdentifier,
    user_id: payload.user_id || null,
    user_name: payload.user_name || 'scheduler',
    user_role: payload.user_role || 'system',
    jobClaim: options.jobClaim,
  });
}

module.exports = {
  APPOINTMENT_TRIGGER_TYPES,
  SCHEDULED_APPOINTMENT_TRIGGER_TYPES,
  buildIdempotencyKey,
  buildRescheduledWindowIdentifier,
  resolveTemplateForCitaEvent,
  buildScheduledWindowIdentifier,
  computeScheduledRunAt,
  resolveScheduledTemplatesForCita,
  scheduledTriggerFireGraceMs: () => SCHEDULED_TRIGGER_FIRE_GRACE_MS,
  enqueueExecutionForCita,
  enqueueExecutionForTemplate,
  cancelActiveExecutionsForCita,
  syncScheduledTriggersForCita,
  backfillScheduledTriggersForTemplate,
  fireScheduledTrigger,
  getTemplateTriggerConfig,
  getExecutionsByAppointmentId,
  getLatestExecutionByAppointmentId,
  getExecutionLogs,
  isAppointmentConfirmedForReminder,
  isRescheduleTemplateEligible,
  catchUpEligible(cita, template) {
    const config = getTemplateTriggerConfig(template);
    if (!template?.clinic_id || template.trigger_type !== 'appointment_reminder_window' || config.schedule_moment !== 'same_day'
      || config.custom_time !== '08:00' || config.schedule_time_mode !== 'custom'
      || !template.published_at || !template.is_active || importedTriggerHeld(cita, template)
      || shouldSuppressAppointmentTrigger(cita, template.trigger_type, config)
      || !require('../lib/appointment-care').allowsAppointmentAutomation(cita, template.trigger_type)
      || ['cambio_solicitado', 'cancelada', 'no_asistio'].includes(cita.estado)
      || config.exclude_if_not_confirmed && !isAppointmentConfirmedForReminder(cita)
      || config.only_if_not_confirmed && isAppointmentConfirmedForReminder(cita)) return false;
    const start = new Date(cita.inicio);
    if (!Number.isFinite(start.getTime()) || formatDateLocal(start, 'Europe/Madrid') !== formatDateLocal(new Date(), 'Europe/Madrid')) return false;
    const due = computeScheduledRunAt({ cita, triggerType: template.trigger_type, triggerConfig: config,
      timeZone: 'Europe/Madrid', pastWindowGraceMs: 86400000 });
    return due && due.getTime() < Date.now() ? due : false;
  },
  resolveTemplateForCitaEvent,
};

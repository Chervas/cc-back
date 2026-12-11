'use strict';

const crypto = require('crypto');
const { Op, QueryTypes, Sequelize } = require('sequelize');
const db = require('../../models');
const { normalizePhoneDigits, getPhoneLookupCandidates } = require('../lib/phone');
const { readReviewRequestHistory, hasPriorReviewRequest } = require('../lib/review-request-history');
const whatsappService = require('./whatsapp.service');
const whatsappAccountHealthService = require('./whatsappAccountHealth.service');
const whatsappChannelBindingsService = require('./whatsappChannelBindings.service');
const whatsappPaymentStatusService = require('./whatsappPaymentStatus.service');
const whatsappConnectionStatusService = require('./whatsappConnectionStatus.service');
const whatsappDeliveryGovernanceService = require('./whatsappDeliveryGovernance.service');
const { buildWhatsappTemplateVariableContract } = require('../lib/whatsapp-template-contract');
const {
  formatMarketingDate,
  resolveLastAttendedAppointmentDate,
} = require('../lib/marketing-template-variables');
const { CARE_DATE_IMPORT_ALIASES, inferCareDateColumn, readImportedCareDate } = require('../lib/marketing-import-care-date');
const careSnapshots = require('../lib/review-care-snapshot');
const { matchesReviewTemplateMedia } = require('../lib/review-template-media');
const { usesExplicitDispatchWindow, normalizeWhatsappDispatchWindow } = require('../lib/marketing-dispatch-window');
const { normalizeReviewSenderName, requireReviewSenderName } = require('../lib/review-sender-policy');
const { resolveWhatsappChannelRole, resolveWhatsappRouting } = require('../lib/whatsapp-channel-role');
const { findCanonicalWhatsappConversation } = require('../lib/canonical-conversation');
const {
  REVIEW_AUTOMATION_TRIGGER,
  REVIEW_AUTOMATION_ACTION,
  REVIEW_AUTOMATION_MANAGED_FEATURE,
  REVIEW_AUTOMATION_CONFIGURATION_VERSION,
  normalizeReviewDelay,
  reviewDelayToHours,
  inspectExplicitReviewAutomation,
} = require('../lib/review-automation-config');
const marketingOptOutService = require('./marketingOptOut.service');
const patientIncidents = require('./patientIncidents.service');
const reviewResponseClassification = require('./reviewResponseClassification.service');
const reviewRecipientRegistrationService = require('./reviewRecipientRegistration.service');
const jobRequestsService = require('./jobRequests.service');
const { isGlobalAdmin } = require('../lib/role-helpers');
const { getIO } = require('./socket.service');
const {
  mergeClinicLinksIntoContext,
  resolveClinicGoogleLocalLinks,
  resolveClinicGoogleReviewLinks,
  resolveClinicGoogleReviewProfile,
} = require('./googleLocalLinks.service');
const publicMediaPersonalizationService = require('./publicMediaPersonalization.service');
const marketingEmailService = require('./marketingEmail.service');
const { hashEmail } = require('./emailDelivery.service');
const marketingEmailDispatchService = require('./marketingEmailDispatch.service');
const channelSchedules = require('../lib/marketing-channel-schedules');
const whatsappAudience = require('./marketingWhatsappAudience.service');

const {
  Clinica,
  GrupoClinica,
  ClinicaHorario,
  ClinicBusinessLocation,
  ClinicMetaAsset,
  Conversation,
  MarketingPatientContactEvent,
  MarketingPatientList,
  MarketingPatientListItem,
  MarketingBulkSendSetting,
  MarketingTrackedLink,
  MarketingTrackedLinkClick,
  AutomationFlowTemplateV2,
  Message,
  Paciente,
  PacienteConsentimiento,
  PatientCustomField,
  CitaPaciente,
  WhatsappTemplate,
  JobRequest,
} = db;

const OBJECTIVE_ID = 'mass_sends';
const { imageHeader, resolveCampaignImage } = require('../lib/whatsapp-campaign-image');

function campaignImageMissing() {
  return Object.assign(new Error('Añade una imagen de WhatsApp antes de preparar el envío.'), {
    status: 409, code: 'whatsapp_campaign_image_required',
  });
}

async function campaignImageForSelection(list, templateId, assetId, template = null) {
  const saved = list?.criteria?.whatsapp_header_image;
  const chosen = assetId === undefined
    ? (Number(saved?.template_id) === Number(templateId) ? saved.asset_id : null)
    : assetId;
  const resolvedId = chosen ?? imageHeader(template?.components)?.campaign_image?.asset_id;
  if (resolvedId == null) return null;
  const clinicIds = Array.isArray(list?.clinic_ids) ? list.clinic_ids : [];
  const image = await resolveCampaignImage(db.PublicMediaAsset, resolvedId, {
    clinicIds: [...clinicIds, list?.clinica_id].filter(Boolean), groupId: list?.grupo_clinica_id,
  });
  return { ...image, template_id: Number(templateId) };
}
const REQUIRED_SEND_GATES = ['frozen_audience', 'opt_out', 'capping', 'approved_template', 'audit', 'cancelable_queue'];
const CHANNELS = new Set(['whatsapp', 'email', 'managed_calls']);
const STANDARD_FIELDS = new Set(['name', 'first_name', 'last_name', 'phone', 'email']);
const COMMERCIAL_TEMPLATE_USAGES = new Set(['marketing', 'comercial', 'promocion', 'promocional', 'reactivacion_pacientes']);
const REVIEW_TEMPLATE_USAGES = new Set(['solicitud_resena', 'resena', 'review_request', 'reviews']);
const REVIEW_FOLLOWUP_AUTOMATION_ACTION = 'action/review_followup';
const REVIEW_NO_RESPONSE_AUTOMATION_ACTION = 'action/review_no_response';
const REVIEW_RATING_EVENT_TYPES = ['review_rating_received', 'review_request_rating'];
const REVIEW_TEMPLATE_NAME = 'clinicaclick_solicitar_resena';
const REVIEW_PHOTO_TEMPLATE_NAME = 'clinicaclick_solicitar_resena_foto';
const REVIEW_REMINDER_TEMPLATE_NAME = 'clinicaclick_recordatorio_resena_sin_respuesta';
const REVIEW_REMINDER_JOB_TYPE = 'marketing_review_request_reminder';
const REVIEW_NO_RESPONSE_JOB_TYPE = 'marketing_review_request_no_response';
const IMPORTED_HISTORICAL_APPOINTMENT_REASON = 'Importación de pacientes para reactivación';
const REVIEW_REQUEST_CANDIDATE_LIMIT = Math.min(
  50000,
  Math.max(2000, Number.parseInt(process.env.MARKETING_REVIEW_REQUEST_CANDIDATE_LIMIT || '10000', 10) || 10000)
);
const DISPATCH_JOB_TYPE = 'marketing_bulk_send_dispatch';
const DISPATCH_BATCH_SIZE = Math.max(1, Number.parseInt(process.env.MARKETING_BULK_SEND_BATCH_SIZE || '100', 10) || 100);
const DISPATCH_BATCH_DELAY_MS = Math.max(2 * 60 * 1000, Number.parseInt(process.env.MARKETING_BULK_SEND_BATCH_DELAY_MS || String(2 * 60 * 1000), 10) || 2 * 60 * 1000);
const DISPATCH_MIN_READ_RATE = Number(process.env.MARKETING_BULK_SEND_MIN_READ_RATE || '0.30') || 0.30;
const DISPATCH_MAX_OPT_OUT_RATE = Number(process.env.MARKETING_BULK_SEND_MAX_OPT_OUT_RATE || '0.03') || 0.03;
const DISPATCH_READ_RATE_GRACE_MS = Math.max(60 * 60 * 1000, Number.parseInt(process.env.MARKETING_BULK_SEND_READ_RATE_GRACE_MS || String(24 * 60 * 60 * 1000), 10) || 24 * 60 * 60 * 1000);
const TEST_SEND_COOLDOWN_MS = Math.max(1000, Number.parseInt(process.env.MARKETING_BULK_SEND_TEST_COOLDOWN_MS || '60000', 10) || 60000);
const STATS_RECONCILE_WINDOW_MS = Math.max(
  24 * 60 * 60 * 1000,
  Number.parseInt(process.env.MARKETING_BULK_SEND_STATS_RECONCILE_WINDOW_MS || String(30 * 24 * 60 * 60 * 1000), 10)
    || 30 * 24 * 60 * 60 * 1000
);
const DISPATCH_TIMEZONE = process.env.MARKETING_BULK_SEND_TIMEZONE || 'Europe/Madrid';
const DISPATCH_BUSINESS_START_HOUR = Math.max(8, Number.parseInt(process.env.MARKETING_BULK_SEND_START_HOUR || '9', 10) || 9);
const DISPATCH_BUSINESS_END_HOUR = 22;
const LINK_TRACKING_DEFAULT_DOMAIN = process.env.MARKETING_LINK_TRACKING_DEFAULT_DOMAIN || 'envios.clinicaclick.com';
const WHATSAPP_SESSION_WINDOW_MS = 23 * 60 * 60 * 1000 + 50 * 60 * 1000;
const REVIEW_REMINDER_DELAY_MS = 24 * 60 * 60 * 1000;
const REVIEW_NO_RESPONSE_DELAY_MS = 24 * 60 * 60 * 1000;
const testSendCooldowns = new Map();

async function guardReviewCare(scope, list, items = [], options = {}) {
  if (Number(list?.criteria?.review_care_version) === 1 || items.some(careSnapshots.hasCareSnapshot)) {
    return require('./reviewCareContext.service').current().guard({ list, items, scope, ...options });
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampInteger(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

function buildQuickChatMessagePayload(message) {
  return {
    id: String(message.id),
    conversation_id: String(message.conversation_id),
    content: message.content || '',
    direction: message.direction,
    message_type: message.message_type,
    status: message.status,
    sent_at: message.sent_at || message.createdAt || new Date(),
    sender_id: message.sender_id || null,
    metadata: message.metadata || undefined,
  };
}

function emitQuickChatMessageCreated(conversation, message) {
  const io = getIO();
  if (!io || !conversation?.id || !message?.id) return;
  const rooms = [];
  if (conversation.clinic_id) rooms.push(`clinic:${conversation.clinic_id}`);
  const payload = buildQuickChatMessagePayload(message);
  if (rooms.length) {
    rooms.forEach((room) => io.to(room).emit('message:created', payload));
  } else {
    io.emit('message:created', payload);
  }
}

function emitQuickChatMessageUpdated(conversation, message) {
  const io = getIO();
  if (!io || !message?.id || !message?.conversation_id) return;
  const payload = {
    id: String(message.id),
    conversation_id: String(message.conversation_id),
    status: message.status,
    content: message.content || '',
    message_type: message.message_type,
    sent_at: message.sent_at || message.updatedAt || new Date(),
    metadata: message.metadata || undefined,
  };
  const rooms = [];
  if (conversation?.clinic_id) rooms.push(`clinic:${conversation.clinic_id}`);
  if (rooms.length) {
    rooms.forEach((room) => io.to(room).emit('message:updated', payload));
  } else {
    io.emit('message:updated', payload);
  }
}

function repairMojibake(value) {
  const text = String(value || '');
  if (!/[ÃÂ]/.test(text)) return text;
  try {
    const repaired = Buffer.from(text, 'latin1').toString('utf8');
    return repaired && repaired !== text ? repaired : text;
  } catch (_) {
    return text;
  }
}

function normalizeText(value) {
  return repairMojibake(String(value ?? '')).trim();
}

function campaignEmailPreheader(body = {}, previous = null) {
  // An explicit empty string clears the campaign preheader. Missing input
  // retains the stored value; legacy null still permits the template fallback.
  const value = body.email_preheader !== undefined ? body.email_preheader : body.emailPreheader;
  if (value === undefined) return previous;
  return value === null ? null : normalizeText(value);
}

const CAMPAIGN_SENDER_VARIABLE_KEYS = new Set(['usuario_nombre', 'nombre_remitente', 'sender_name']);

function normalizeCampaignSenderName(value) {
  return normalizeText(value).replace(/\s+/g, ' ').slice(0, 80);
}

function resolveCampaignSenderName(list) {
  const criteria = asPlainObject(list?.criteria);
  return normalizeCampaignSenderName(
    criteria.sender_name
    || criteria.senderName
    || criteria.usuario_nombre
    || ''
  );
}

function asPlainObject(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) || {};
    } catch {
      return {};
    }
  }
  return typeof value === 'object' ? value : {};
}

function isWithinWhatsappSessionWindow(value, now = new Date()) {
  const date = value instanceof Date ? value : new Date(value || 0);
  const current = now instanceof Date ? now : new Date(now || Date.now());
  if (Number.isNaN(date.getTime()) || Number.isNaN(current.getTime())) return false;
  const ageMs = current.getTime() - date.getTime();
  return ageMs >= 0 && ageMs <= WHATSAPP_SESSION_WINDOW_MS;
}

function normalizeTrackingSubdomain(value) {
  return normalizeText(value)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

function normalizeTrackingDomain(value, mode = 'default') {
  const raw = normalizeText(value).toLowerCase();
  if (mode === 'custom') {
    const subdomain = normalizeTrackingSubdomain(raw.replace(/\.clinicaclick\.com$/i, ''));
    return subdomain ? `${subdomain}.clinicaclick.com` : LINK_TRACKING_DEFAULT_DOMAIN;
  }
  if (/^[a-z0-9-]+\.clinicaclick\.com$/i.test(raw)) {
    return raw;
  }
  return LINK_TRACKING_DEFAULT_DOMAIN;
}

function getActorUserId(actor) {
  if (actor && typeof actor === 'object') {
    return actor.userId || actor.id_usuario || actor.id || null;
  }
  return actor || null;
}

function isActorGlobalAdmin(actor) {
  return isGlobalAdmin(getActorUserId(actor));
}

function isBlockingQualityPause(dispatch = {}) {
  if (String(dispatch.status || '').toLowerCase() !== 'paused_quality') return false;
  if (String(dispatch.admin_resolution?.decision || '').toLowerCase() === 'authorized') return false;
  return String(dispatch.paused_reason || '').toLowerCase() !== 'read_rate_low';
}

function getDeliveryGateBlockedMessage(reason) {
  const messages = {
    template_disabled_by_meta: 'WhatsApp ha desactivado esta plantilla. Debe corregirse y aprobarse antes de reanudar la cola.',
    template_paused_by_meta: 'WhatsApp ha pausado esta plantilla por calidad. La cola seguirá detenida hasta que vuelva a estar activa.',
    template_quality_red: 'La plantilla tiene calidad baja en WhatsApp. Revisa su contenido y la audiencia antes de continuar.',
    template_quality_assessment: 'WhatsApp está evaluando la calidad de la plantilla. La cola continuará cuando Meta resuelva la retención.',
    portfolio_capacity_reached: 'La capacidad de conversaciones iniciadas del portfolio de WhatsApp está agotada temporalmente.',
  };
  return messages[String(reason || '').toLowerCase()]
    || 'WhatsApp no permite reanudar esta cola en su estado actual.';
}

function buildContactUniqExpression(alias = '') {
  const prefix = alias ? `${alias}.` : '';
  return `COALESCE(
    CASE WHEN ${prefix}paciente_id IS NOT NULL THEN CONCAT('p:', ${prefix}paciente_id) END,
    CASE WHEN NULLIF(TRIM(${prefix}phone), '') IS NOT NULL THEN CONCAT('ph:', TRIM(${prefix}phone)) END,
    CASE WHEN NULLIF(TRIM(${prefix}email), '') IS NOT NULL THEN CONCAT('em:', LOWER(TRIM(${prefix}email))) END,
    CASE WHEN NULLIF(TRIM(${prefix}name), '') IS NOT NULL THEN CONCAT('nm:', LOWER(TRIM(${prefix}name))) END
  )`;
}

function assertTestSendCooldown({ clinicId, targetPhone }) {
  const key = `${Number(clinicId || 0) || 'scope'}:${String(targetPhone || '').trim()}`;
  const now = Date.now();
  for (const [entryKey, until] of testSendCooldowns.entries()) {
    if (until <= now) testSendCooldowns.delete(entryKey);
  }
  const blockedUntil = testSendCooldowns.get(key) || 0;
  if (blockedUntil > now) {
    const retryAfterSeconds = Math.max(1, Math.ceil((blockedUntil - now) / 1000));
    const err = new Error(`Espera ${retryAfterSeconds}s antes de enviar otra prueba a este número.`);
    err.status = 429;
    err.details = {
      retry_after_seconds: retryAfterSeconds,
      cooldown_ms: TEST_SEND_COOLDOWN_MS,
    };
    throw err;
  }
  testSendCooldowns.set(key, now + TEST_SEND_COOLDOWN_MS);
}

function normalizeLinkTrackingConfig(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const enabled = source.enabled === true || source.link_tracking_enabled === true;
  const mode = source.domain_mode === 'custom' || source.mode === 'custom' ? 'custom' : 'default';
  const customSubdomain = normalizeTrackingSubdomain(source.custom_subdomain || source.customSubdomain || '');
  const domain = normalizeTrackingDomain(
    mode === 'custom'
      ? customSubdomain
      : (source.domain || source.tracking_domain || LINK_TRACKING_DEFAULT_DOMAIN),
    mode
  );
  return {
    enabled,
    domain_mode: mode,
    domain,
    custom_subdomain: mode === 'custom' ? customSubdomain : null,
  };
}

function buildLinkTrackingCriteria(body = {}, previousCriteria = {}) {
  const previous = normalizeLinkTrackingConfig(previousCriteria.link_tracking || previousCriteria);
  if (
    body.link_tracking === undefined &&
    body.link_tracking_enabled === undefined &&
    body.tracking_domain_mode === undefined &&
    body.tracking_custom_subdomain === undefined &&
    body.tracking_domain === undefined
  ) {
    return previous;
  }

  const raw = body.link_tracking && typeof body.link_tracking === 'object'
    ? body.link_tracking
    : {};
  return normalizeLinkTrackingConfig({
    ...previous,
    ...raw,
    ...(body.link_tracking_enabled !== undefined ? { enabled: body.link_tracking_enabled === true } : {}),
    ...(body.tracking_domain_mode !== undefined ? { domain_mode: body.tracking_domain_mode } : {}),
    ...(body.tracking_custom_subdomain !== undefined ? { custom_subdomain: body.tracking_custom_subdomain } : {}),
    ...(body.tracking_domain !== undefined ? { domain: body.tracking_domain } : {}),
  });
}

function getListLinkTrackingConfig(list) {
  return normalizeLinkTrackingConfig((list?.criteria || {}).link_tracking || {});
}

function isHttpUrl(value) {
  try {
    const parsed = new URL(String(value || '').trim());
    return ['http:', 'https:'].includes(parsed.protocol);
  } catch (_) {
    return false;
  }
}

function buildTrackingUrl(link) {
  const domain = normalizeTrackingDomain(link?.tracking_domain || LINK_TRACKING_DEFAULT_DOMAIN);
  return `https://${domain}/r/${encodeURIComponent(link.token)}`;
}

function generateTrackingToken() {
  return String(crypto.randomInt(1000000000, 10000000000));
}

async function createTrackedLinkForVariable({ list, item, variableKey, originalUrl, domain }) {
  if (!MarketingTrackedLink || !list?.id || !isHttpUrl(originalUrl)) {
    return null;
  }
  const listPlain = list?.get ? list.get({ plain: true }) : list;
  const itemPlain = item?.get ? item.get({ plain: true }) : item;
  const where = {
    list_id: listPlain.id,
    item_id: itemPlain?.id || null,
    variable_key: normalizeKey(variableKey) || null,
    original_url: String(originalUrl).trim(),
  };
  const existing = await MarketingTrackedLink.findOne({ where });
  if (existing) {
    if (existing.status !== 'active' || existing.tracking_domain !== domain) {
      await existing.update({ status: 'active', tracking_domain: domain });
    }
    return existing;
  }

  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      return await MarketingTrackedLink.create({
        ...where,
        token: generateTrackingToken(),
        clinica_id: itemPlain?.clinica_id || listPlain.clinica_id || null,
        grupo_clinica_id: listPlain.grupo_clinica_id || null,
        tracking_domain: domain,
        status: 'active',
        metadata: {
          source: 'marketing_bulk_sends',
          objective_id: OBJECTIVE_ID,
        },
      });
    } catch (error) {
      if (attempt >= 3) throw error;
    }
  }
  return null;
}

function normalizeKey(value) {
  return normalizeText(value)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function parseTemplateComponents(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function templateHasButtonComponents(template) {
  const plain = template?.get ? template.get({ plain: true }) : (template || {});
  return parseTemplateComponents(plain.components)
    .some((component) => String(component?.type || '').toUpperCase() === 'BUTTONS');
}

function templateHasImageHeader(template) {
  const plain = template?.get ? template.get({ plain: true }) : (template || {});
  return parseTemplateComponents(plain.components)
    .some((component) => (
      String(component?.type || '').toUpperCase() === 'HEADER'
      && String(component?.format || '').toUpperCase() === 'IMAGE'
    ));
}

function isStarTextReviewBody(value) {
  const text = normalizeText(value);
  const normalized = normalizeKey(text);
  return normalized.includes('numero')
    && normalized.includes('valoracion')
    && reviewTemplateBodyHasSender(value)
    && /1\s*[⭐★]/.test(text)
    && /2\s*[⭐★]{2}/.test(text)
    && /3\s*[⭐★]{3}/.test(text)
    && /4\s*[⭐★]{4}/.test(text)
    && /5\s*[⭐★]{5}/.test(text);
}

function isLegacyStarTextReviewBody(value) {
  const text = normalizeText(value);
  const normalized = normalizeKey(text);
  return normalized.includes('valoracion')
    && /1\s*[⭐★]/.test(text)
    && /2\s*[⭐★]{2}/.test(text)
    && /3\s*[⭐★]{3}/.test(text)
    && /4\s*[⭐★]{4}/.test(text)
    && /5\s*[⭐★]{5}/.test(text);
}

function reviewTemplateBodyHasSender(value) {
  const raw = String(value || '');
  const normalized = normalizeKey(raw);
  return /soy\s+\{\{\s*(2|3)\s*\}\}/i.test(raw)
    || normalized.includes('firma_resenas')
    || normalized.includes('remitente_resena')
    || normalized.includes('nombre_remitente_resenas')
    || normalized.includes('review_sender_name');
}

function normalizeTemplateUsage(value) {
  const usage = normalizeKey(value);
  return usage || 'promocion';
}

function isCommercialTemplateUsage(value) {
  return COMMERCIAL_TEMPLATE_USAGES.has(normalizeTemplateUsage(value));
}

function isReviewTemplateUsage(value) {
  return REVIEW_TEMPLATE_USAGES.has(normalizeTemplateUsage(value));
}

function getTemplateCategory(template) {
  const plain = template?.get ? template.get({ plain: true }) : (template || {});
  return normalizeText(plain.category || plain.catalog?.category).toUpperCase();
}

function resolveTemplateUsageFromMetaCategory(template, fallbackUsage = 'promocion') {
  const fallback = normalizeTemplateUsage(fallbackUsage);
  if (isReviewTemplateUsage(fallback)) {
    return fallback;
  }
  const category = getTemplateCategory(template);
  if (category === 'MARKETING') return 'promocion';
  if (category && category !== 'MARKETING') {
    return fallback && fallback !== 'promocion' ? fallback : 'notificacion';
  }
  return fallback;
}

function resolveTemplateCommercialFromMetaCategory(template, fallbackCommercial = false) {
  const category = getTemplateCategory(template);
  if (category === 'MARKETING') return true;
  if (category) return false;
  return fallbackCommercial === true;
}

function toTitleCaseName(value) {
  const particles = new Set(['de', 'del', 'la', 'las', 'los', 'y', 'e', 'da', 'das', 'do', 'dos']);
  return normalizeText(value)
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((part, index) => (index > 0 && particles.has(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ');
}

function normalizeNameFormat(value) {
  const format = normalizeKey(value);
  if (['first_last', 'last_comma_first', 'last_last_first', 'full', 'auto'].includes(format)) return format;
  return 'auto';
}

function splitNameParts(text, format) {
  const clean = normalizeText(text);
  if (!clean) return { firstName: 'Contacto', lastName: '', fullName: 'Contacto' };
  if ((format === 'auto' || format === 'last_comma_first') && clean.includes(',')) {
    const [lastNameRaw, ...firstNameRaw] = clean.split(',');
    const firstName = toTitleCaseName(firstNameRaw.join(',').trim() || lastNameRaw);
    const lastName = toTitleCaseName(firstNameRaw.length ? lastNameRaw : '');
    return {
      firstName: firstName || 'Contacto',
      lastName,
      fullName: [firstName, lastName].filter(Boolean).join(' ') || firstName || 'Contacto',
    };
  }
  const fullName = toTitleCaseName(clean);
  const parts = fullName.split(/\s+/).filter(Boolean);
  if (!parts.length) return { firstName: 'Contacto', lastName: '', fullName: 'Contacto' };
  if (parts.length === 1) return { firstName: parts[0], lastName: '', fullName: parts[0] };
  if (format === 'last_last_first' && parts.length >= 3) {
    const firstName = parts.slice(2).join(' ');
    const lastName = parts.slice(0, 2).join(' ');
    return {
      firstName: firstName || parts[parts.length - 1],
      lastName,
      fullName: [firstName, lastName].filter(Boolean).join(' ') || fullName,
    };
  }
  return {
    firstName: parts[0],
    lastName: parts.slice(1).join(' '),
    fullName,
  };
}

function splitFullName(value, format = 'auto') {
  const normalizedFormat = normalizeNameFormat(format);
  const parts = splitNameParts(value, normalizedFormat);
  const useFullName = normalizedFormat === 'full';
  return {
    name: useFullName ? parts.fullName : parts.firstName,
    firstName: parts.firstName,
    lastName: parts.lastName,
    fullName: parts.fullName,
  };
}

function scopeToWhere(scope) {
  const clauses = [];
  const clinicIds = Array.isArray(scope?.clinicIds) ? scope.clinicIds.filter(Number.isInteger) : [];
  if (scope?.scope === 'group' && Number.isInteger(scope.groupId)) clauses.push({ grupo_clinica_id: scope.groupId });
  if (clinicIds.length === 1) clauses.push({ clinica_id: clinicIds[0] });
  if (clinicIds.length > 1) clauses.push({ clinica_id: { [Op.in]: clinicIds } });
  return clauses.length === 1 ? clauses[0] : (clauses.length ? { [Op.or]: clauses } : { id: { [Op.eq]: -1 } });
}

function serializeScope(scope) {
  const clinicIds = Array.isArray(scope?.clinicIds) ? scope.clinicIds.filter(Number.isInteger) : [];
  const isGroup = scope?.scope === 'group' && Number.isInteger(scope.groupId);
  return {
    scope_type: isGroup ? 'group' : (clinicIds.length > 1 ? 'multi' : 'clinic'),
    clinica_id: !isGroup && clinicIds.length === 1 ? clinicIds[0] : null,
    grupo_clinica_id: isGroup ? scope.groupId : null,
    clinic_ids: clinicIds,
  };
}

function listInScope(list, scope) {
  const clinicIds = new Set((scope?.clinicIds || []).filter(Number.isInteger));
  if (scope?.scope === 'group' && list.grupo_clinica_id && Number(list.grupo_clinica_id) === Number(scope.groupId)) return true;
  if (list.clinica_id && clinicIds.has(Number(list.clinica_id))) return true;
  const listClinicIds = Array.isArray(list.clinic_ids) ? list.clinic_ids : [];
  return listClinicIds.some((id) => clinicIds.has(Number(id)));
}

function isLivePatientList(list) {
  return list?.source === 'existing_patients_condition'
    && list.criteria?.record_kind === 'recipient_list'
    && list.criteria?.current_patients_live === true;
}

async function findLivePatientList(scope, transaction) {
  const { clinica_id, grupo_clinica_id } = serializeScope(scope);
  const anchor = grupo_clinica_id ? GrupoClinica : Clinica;
  const id = grupo_clinica_id || clinica_id;
  if (!id || !await anchor.findByPk(id, { attributes: [anchor.primaryKeyAttribute], transaction, lock: transaction.LOCK.UPDATE })) {
    throw Object.assign(new Error('Selecciona una clínica o un grupo para guardar sus pacientes actuales.'), { status: 400 });
  }
  return MarketingPatientList.findOne({
    where: {
      objective_id: OBJECTIVE_ID,
      source: 'existing_patients_condition',
      status: { [Op.ne]: 'archived' },
      clinica_id,
      grupo_clinica_id,
      [Op.and]: [db.sequelize.where(
        db.sequelize.fn('JSON_UNQUOTE', db.sequelize.fn('JSON_EXTRACT', db.sequelize.col('criteria'), '$.current_patients_live')),
        'true',
      )],
    },
    order: [['id', 'ASC']],
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
}

function ensureScopeAccess(list, scope) {
  if (!list || list.objective_id !== OBJECTIVE_ID || !listInScope(list, scope)) {
    const err = new Error('Campaña de envíos masivos no encontrada en el scope actual');
    err.status = 404;
    throw err;
  }
}

function normalizeChannels(rawChannels) {
  const raw = Array.isArray(rawChannels) ? rawChannels : [rawChannels || 'whatsapp'];
  const channels = raw.map((value) => String(value || '').trim()).filter((value) => CHANNELS.has(value));
  return Array.from(new Set(channels.length ? channels : ['whatsapp']));
}

function campaignScheduleCriteria(criteria, body, channels, list = null) {
  if (channels.some(channel => channel === 'whatsapp' || channel === 'email')) {
    return channelSchedules.persistScheduleCriteria(criteria, body, channels, { list });
  }
  // Managed calls retain their existing mock/legacy scheduling contract.
  return {
    ...(body.schedule_mode !== undefined ? { schedule_mode: normalizeText(body.schedule_mode) || 'now' } : {}),
    ...(body.scheduled_at !== undefined ? { scheduled_at: body.scheduled_at || null } : {}),
  };
}

async function completedWhatsappCampaignStatus(list) {
  // Email may have advanced while a WhatsApp batch/provider callback was in
  // flight. Its persisted state, including a future job, owns the other channel.
  if (list.criteria?.channel_schedules && typeof list.reload === 'function') await list.reload();
  return channelSchedules.campaignStatus(list, { whatsapp: 'completed' }, 'completed');
}

async function refreshResumedCampaignStatus(list, overrides = {}, fallback = list.status) {
  await list.reload();
  await list.update({ status: channelSchedules.campaignStatus(list, overrides, fallback) });
}

function normalizeMassSendRecordKind(value, fallback = 'campaign') {
  const normalized = normalizeText(value).toLowerCase();
  if (normalized === 'recipient_list' || normalized === 'campaign') return normalized;
  return fallback === 'recipient_list' ? 'recipient_list' : 'campaign';
}

function ensureDispatchableCampaignRecord(list, { allowPaymentTest = false } = {}) {
  if ((list?.source === 'whatsapp_payment_recovery_test' || list?.criteria?.whatsapp_payment_recovery_test === true) && !allowPaymentTest) {
    throw Object.assign(new Error('payment_test_not_dispatchable'), { code: 'payment_test_not_dispatchable', status: 409 });
  }
  if (normalizeMassSendRecordKind(list?.criteria?.record_kind, 'campaign') !== 'campaign') {
    const err = new Error('Selecciona esta lista dentro de una campaña antes de preparar o enviar mensajes');
    err.status = 409;
    throw err;
  }
}

function computeCounters(items) {
  items = items.filter(item => item.status !== 'test_sample' && item.custom_fields?.test_sample !== true);
  const total = items.length;
  const readyTotal = items.filter((item) => item.status === 'ready').length;
  const selectedReady = items.filter((item) => item.status === 'ready' && item.selected !== false).length;
  const whatsappItems = items.filter(item => item.status === 'ready' && item.selected !== false && item.selected !== 0
    && item.dispatch_status !== 'skipped');
  const excluded = items.filter((item) => String(item.status || '').startsWith('excluded')).length;
  const sent = items.filter((item) => item.sent_at || ['sent', 'delivered', 'read', 'replied'].includes(String(item.dispatch_status || '').toLowerCase())).length;
  const delivered = items.filter((item) => item.delivered_at || item.read_at || ['delivered', 'read', 'replied'].includes(String(item.dispatch_status || '').toLowerCase())).length;
  const read = items.filter((item) => item.read_at || ['read', 'replied'].includes(String(item.dispatch_status || '').toLowerCase())).length;
  const replied = items.filter((item) => item.replied_at || String(item.dispatch_status || '').toLowerCase() === 'replied').length;
  const failed = items.filter((item) => item.failed_at || String(item.dispatch_status || '').toLowerCase() === 'failed').length;
  const optOut = items.filter((item) => item.opt_out_at || item.exclusion_reason === 'opt_out').length;
  const sentOptOut = items.filter((item) => (
    item.sent_at || ['sent', 'delivered', 'read', 'replied'].includes(String(item.dispatch_status || '').toLowerCase())
  ) && (item.opt_out_at || item.exclusion_reason === 'opt_out')).length;
  const exclusionReasons = {};
  for (const item of items) {
    if (!String(item.status || '').startsWith('excluded')) continue;
    const key = normalizeKey(item.exclusion_reason || item.status || 'otro') || 'otro';
    exclusionReasons[key] = (exclusionReasons[key] || 0) + 1;
  }
  return {
    total,
    whatsapp_pending: whatsappItems.filter(item => item.dispatch_status == null || item.dispatch_status === 'pending').length,
    whatsapp_to_send: whatsappItems.length,
    ready: selectedReady,
    ready_total: readyTotal,
    selected: selectedReady,
    excluded,
    exclusion_reasons: exclusionReasons,
    lead: 0,
    sent,
    delivered,
    read,
    replied,
    failed,
    opt_out: optOut,
    sent_opt_out: sentOptOut,
    appointments: 0,
    treatments: 0,
  };
}

function statusRank(status) {
  const normalized = normalizeWebhookStatus(status) || normalizeKey(status);
  return { pending: 0, sent: 1, delivered: 2, read: 3, replied: 4, failed: 5 }[normalized] ?? 0;
}

function shouldMaterializeStatus(item, mappedStatus) {
  if (!item || !mappedStatus) return false;
  if (mappedStatus === 'failed') return !item.failed_at && String(item.dispatch_status || '').toLowerCase() !== 'failed';
  if (mappedStatus === 'sent') return !item.sent_at && statusRank(item.dispatch_status) < statusRank('sent');
  if (mappedStatus === 'delivered') return !item.delivered_at && statusRank(item.dispatch_status) < statusRank('delivered');
  if (mappedStatus === 'read') return !item.read_at && statusRank(item.dispatch_status) < statusRank('read');
  return false;
}

function isManuallyStoppedWhatsapp(dispatch) {
  // The legacy “pause” action stops its worker with this specific cancellation reason.
  return dispatch.status === 'cancelled' && dispatch.paused_reason === 'cancelled_by_user';
}

function liveDispatchJobId(list) {
  const dispatch = getDispatchConfig(list);
  const jobId = Number(dispatch?.job_id || 0);
  const liveStatuses = new Set(['queued', 'sending', 'scheduled', 'waiting_next_batch', 'awaiting_delivery',
    'waiting_template_approval', 'paused', 'paused_quality', 'paused_limit', 'paused_template', 'paused_config']);
  const currentStatus = String(dispatch?.status || list?.status || '').toLowerCase();
  return jobId && liveStatuses.has(currentStatus) ? jobId : null;
}

function terminalDispatchProjection(list, job) {
  if (!job || !['failed', 'cancelled'].includes(job.status)) return null;
  const dispatch = getDispatchConfig(list);
  if (job.status === 'cancelled' && ['paused', 'pause_requested'].includes(dispatch.status) && dispatch.stop_action !== 'cancel') {
    return null;
  }
  const nextStatus = job.status;
  const completedAt = job.completed_at || job.updated_at || new Date();
  const terminalPatch = {
    status: nextStatus,
    job_status: job.status,
    failed_at: nextStatus === 'failed' ? new Date(completedAt).toISOString() : null,
    cancelled_at: nextStatus === 'cancelled' ? new Date(completedAt).toISOString() : null,
    last_error: normalizeText(job.error_message || '') || null,
    next_allowed_at: null,
  };
  const criteria = list.criteria || {};
  return {
    status: nextStatus,
    criteria: mergeCriteria(list, {
      dispatch: mergeDispatchConfigs(criteria.dispatch || {}, terminalPatch),
      dispatch_config: mergeDispatchConfigs(criteria.dispatch_config || {}, terminalPatch),
    }),
  };
}

async function reconcileDispatchJobState(list, dependencies = {}) {
  const JobRequestModel = dependencies.JobRequest || JobRequest;
  if (!list || !JobRequestModel) return { reconciled: false, reason: 'missing_context' };
  const jobId = liveDispatchJobId(list);
  if (!jobId) return { reconciled: false, reason: 'not_live' };
  const job = await JobRequestModel.findByPk(jobId, { attributes: ['id', 'status', 'error_message', 'completed_at', 'updated_at'] });
  const patch = terminalDispatchProjection(list, job);
  if (!patch) return { reconciled: false, reason: 'job_still_live' };
  if (dependencies.JobRequest) {
    await list.update(patch);
    return { reconciled: true, status: patch.status, job_id: jobId };
  }
  return db.sequelize.transaction(async transaction => {
    const current = await MarketingPatientList.findByPk(list.id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!current || liveDispatchJobId(current) !== jobId) return { reconciled: false, reason: 'queue_changed' };
    const terminal = terminalDispatchProjection(current, job);
    await current.update(terminal, { transaction });
    return { reconciled: true, status: terminal.status, job_id: jobId };
  });
}

async function projectManualStopCounters(lists) {
  // Older saved counters include permanently skipped contacts in “ready”. Read the
  // selected page's missing counts together, without updating a paused campaign.
  const missing = lists.filter(list => isManuallyStoppedWhatsapp(getDispatchConfig(list))
    && (list.counters?.whatsapp_pending == null || getDispatchItemFilter(getDispatchConfig(list))));
  if (!missing.length) return lists;
  const scopes = missing.map(list => {
    const filter = getDispatchItemFilter(getDispatchConfig(list));
    if (filter?.type !== 'import_batch') return { list_id: list.id };
    return { list_id: list.id, [Op.and]: Sequelize.where(
      Sequelize.literal("TRIM(JSON_UNQUOTE(JSON_EXTRACT(custom_fields, '$.lote_importacion')))"), filter.import_batch_id) };
  });
  const counts = await MarketingPatientListItem.findAll({
    where: { status: 'ready', selected: true, [Op.or]: scopes,
      [Op.and]: Sequelize.literal("COALESCE(JSON_EXTRACT(custom_fields, '$.test_sample') = CAST('true' AS JSON), 0) = 0") },
    attributes: ['list_id',
      [Sequelize.literal("SUM(CASE WHEN dispatch_status IS NULL OR dispatch_status = 'pending' THEN 1 ELSE 0 END)"), 'whatsapp_pending'],
      [Sequelize.literal("COUNT(*) - SUM(CASE WHEN dispatch_status = 'skipped' THEN 1 ELSE 0 END)"), 'whatsapp_to_send']],
    group: ['list_id'], raw: true,
  });
  const byId = new Map(missing.map(list => [Number(list.id), { whatsapp_pending: 0, whatsapp_to_send: 0 }]));
  for (const row of counts) byId.set(Number(row.list_id), { whatsapp_pending: Number(row.whatsapp_pending), whatsapp_to_send: Number(row.whatsapp_to_send) });
  return lists.map(list => byId.has(Number(list.id))
    ? { ...(list.get ? list.get({ plain: true }) : list), counters: { ...list.counters, ...byId.get(Number(list.id)) } } : list);
}

async function projectDispatchJobs(lists) {
  const ids = [...new Set(lists.map(liveDispatchJobId).filter(Boolean))];
  if (!ids.length) return projectManualStopCounters(lists);
  const jobs = await JobRequest.findAll({
    where: { id: { [Op.in]: ids }, status: { [Op.in]: ['failed', 'cancelled'] } },
    attributes: ['id', 'status', 'error_message', 'completed_at', 'updated_at'], raw: true,
  });
  const byId = new Map(jobs.map(job => [Number(job.id), job]));
  return projectManualStopCounters(lists.map(list => {
    const patch = terminalDispatchProjection(list, byId.get(liveDispatchJobId(list)));
    return patch ? { ...(list.get ? list.get({ plain: true }) : list), ...patch } : list;
  }));
}

async function reconcileListMessageState(list, scope = {}) {
  const jobState = await reconcileDispatchJobState(list);
  if (jobState.reconciled && list?.reload) {
    await list.reload();
  }
  const listId = Number(list?.id || list || 0);
  if (!listId || !Message || !MarketingPatientListItem) return { reconciled: false, reason: 'missing_context' };
  const dispatch = getDispatchConfig(list);
  const dispatchStatus = String(dispatch?.status || list?.status || '').toLowerCase();
  const liveStatuses = new Set(['queued', 'sending', 'scheduled', 'waiting_template_approval', 'paused', 'paused_quality', 'paused_limit', 'paused_template', 'paused_config', 'held_meta', 'paused_review', 'awaiting_delivery']);
  const referenceDate = parseDate(list?.last_sent_at) || parseDate(list?.prepared_at) || parseDate(list?.updated_at) || parseDate(list?.created_at);
  const isWithinReconcileWindow = !referenceDate || (Date.now() - referenceDate.getTime()) <= STATS_RECONCILE_WINDOW_MS;
  if (!liveStatuses.has(dispatchStatus) && !isWithinReconcileWindow) {
    const counters = list?.counters || await refreshListCounters(listId);
    return {
      reconciled: false,
      reason: 'outside_stats_reconcile_window',
      window_ms: STATS_RECONCILE_WINDOW_MS,
      counters,
    };
  }

  const items = await MarketingPatientListItem.findAll({ where: { list_id: listId } });
  if (!items.length) {
    await refreshListCounters(listId);
    return { reconciled: true, items: 0, messages: 0, inbound: 0 };
  }

  const appMessageIds = items
    .map((item) => Number(item.app_message_id || 0))
    .filter((id) => Number.isInteger(id) && id > 0);
  const uniqueAppMessageIds = Array.from(new Set(appMessageIds));
  const messages = uniqueAppMessageIds.length
    ? await Message.findAll({ where: { id: { [Op.in]: uniqueAppMessageIds } } })
    : [];
  const itemByMessageId = new Map(items.filter((item) => item.app_message_id).map((item) => [Number(item.app_message_id), item]));
  let statusUpdates = 0;

  for (const message of messages) {
    const item = itemByMessageId.get(Number(message.id));
    if (!item) continue;
    const latest = getLatestWhatsappStatusFromMessage(message);
    const mappedStatus = normalizeWebhookStatus(latest?.status || message.status);
    if (!mappedStatus || !shouldMaterializeStatus(item, mappedStatus)) continue;
    const result = await materializeMessageStatusFromWebhook({ message, status: latest || {}, mappedStatus });
    if (result?.applied) statusUpdates += 1;
  }

  const conversations = items
    .filter((item) => item.sent_at && item.conversation_id)
    .map((item) => Number(item.conversation_id))
    .filter((id) => Number.isInteger(id) && id > 0);
  const uniqueConversationIds = Array.from(new Set(conversations));
  let inboundUpdates = 0;

  if (uniqueConversationIds.length && Conversation) {
    const sentDates = items.map((item) => parseDate(item.sent_at)).filter(Boolean);
    const minSentAt = sentDates.length ? new Date(Math.min(...sentDates.map((date) => date.getTime()))) : null;
    const [conversationRows, inboundMessages] = await Promise.all([
      Conversation.findAll({ where: { id: { [Op.in]: uniqueConversationIds } } }),
      Message.findAll({
        where: {
          conversation_id: { [Op.in]: uniqueConversationIds },
          direction: 'inbound',
          ...(minSentAt ? { createdAt: { [Op.gte]: minSentAt } } : {}),
        },
        order: [['createdAt', 'ASC']],
      }),
    ]);
    const conversationById = new Map(conversationRows.map((conversation) => [Number(conversation.id), conversation]));
    for (const inboundMessage of inboundMessages) {
      const conversation = conversationById.get(Number(inboundMessage.conversation_id));
      if (!conversation) continue;
      try {
        await marketingOptOutService.applyInboundOptOutIfNeeded({
          clinicId: conversation.clinic_id || scope?.clinicIds?.[0] || null,
          conversation,
          inboundMessage,
          rawText: inboundMessage.content,
          patientId: conversation.patient_id || null,
        });
      } catch (error) {
        console.warn('[marketing-bulk-sends] No se pudo reconciliar baja inbound', {
          listId,
          inboundMessageId: inboundMessage.id,
          error: error?.message || error,
        });
      }
      const result = await materializeInboundReply({ conversation, inboundMessage });
      if (result?.applied) inboundUpdates += 1;
    }
  }

  const counters = await refreshListCounters(listId);
  return {
    reconciled: true,
    items: items.length,
    messages: messages.length,
    status_updates: statusUpdates,
    inbound_updates: inboundUpdates,
    job_state: jobState,
    counters,
  };
}

async function buildListReport(listId) {
  const id = Number(listId || 0);
  if (!id) return null;

  const [hourRows, clickRows, clickCountryRows, clickItemRows] = await Promise.all([
    db.sequelize.query(
    `
    SELECT HOUR(read_at) AS hour, COUNT(*) AS total
    FROM MarketingPatientListItems
    WHERE list_id = :listId AND read_at IS NOT NULL
    GROUP BY HOUR(read_at)
    ORDER BY hour ASC
    `,
      { replacements: { listId: id }, type: QueryTypes.SELECT }
    ),
    MarketingTrackedLinkClick && MarketingTrackedLink
      ? db.sequelize.query(
        `
        SELECT
          l.id,
          l.variable_key,
          l.original_url,
          COUNT(c.id) AS clicks,
          COUNT(DISTINCT CONCAT(COALESCE(c.item_id, 0), ':', COALESCE(c.ip_hash, ''), ':', COALESCE(c.user_agent_hash, ''))) AS unique_clicks
        FROM MarketingTrackedLinks l
        LEFT JOIN MarketingTrackedLinkClicks c ON c.tracked_link_id = l.id
        WHERE l.list_id = :listId
        GROUP BY l.id, l.variable_key, l.original_url
        ORDER BY clicks DESC, l.id ASC
        LIMIT 20
        `,
        { replacements: { listId: id }, type: QueryTypes.SELECT }
      )
      : Promise.resolve([]),
    MarketingTrackedLinkClick
      ? db.sequelize.query(
        `
        SELECT
          COALESCE(NULLIF(country_code, ''), 'unknown') AS country_code,
          COALESCE(NULLIF(country_name, ''), 'Sin dato') AS country_name,
          COUNT(*) AS clicks
        FROM MarketingTrackedLinkClicks
        WHERE list_id = :listId
        GROUP BY COALESCE(NULLIF(country_code, ''), 'unknown'), COALESCE(NULLIF(country_name, ''), 'Sin dato')
        ORDER BY clicks DESC
        LIMIT 20
        `,
        { replacements: { listId: id }, type: QueryTypes.SELECT }
      )
      : Promise.resolve([]),
    MarketingTrackedLinkClick
      ? db.sequelize.query(
        `
        SELECT item_id, COUNT(*) AS clicks
        FROM MarketingTrackedLinkClicks
        WHERE list_id = :listId AND item_id IS NOT NULL
        GROUP BY item_id
        `,
        { replacements: { listId: id }, type: QueryTypes.SELECT }
      )
      : Promise.resolve([]),
  ]);
  const [statusRows] = await db.sequelize.query(
    `
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN sent_at IS NOT NULL OR dispatch_status IN ('sent','delivered','read','replied') THEN 1 ELSE 0 END) AS sent,
      SUM(CASE WHEN delivered_at IS NOT NULL OR read_at IS NOT NULL OR dispatch_status IN ('delivered','read','replied') THEN 1 ELSE 0 END) AS delivered,
      SUM(CASE WHEN read_at IS NOT NULL OR dispatch_status IN ('read','replied') THEN 1 ELSE 0 END) AS read_count,
      SUM(CASE WHEN replied_at IS NOT NULL OR dispatch_status = 'replied' THEN 1 ELSE 0 END) AS replied,
      SUM(CASE WHEN opt_out_at IS NOT NULL OR exclusion_reason = 'opt_out' THEN 1 ELSE 0 END) AS opt_out,
      SUM(CASE
        WHEN (sent_at IS NOT NULL OR dispatch_status IN ('sent','delivered','read','replied'))
          AND (opt_out_at IS NOT NULL OR exclusion_reason = 'opt_out')
        THEN 1 ELSE 0
      END) AS sent_opt_out
    FROM MarketingPatientListItems
    WHERE list_id = :listId
    `,
    { replacements: { listId: id } }
  );
  const totals = statusRows?.[0] || {};
  const sent = Number(totals.sent || 0);
  const optOut = Number(totals.opt_out || 0);
  const sentOptOut = Number(totals.sent_opt_out || 0);
  const quality = getMarketingQualitySnapshot({ sent, optOut: sentOptOut, spamReports: 0 });
  return {
    opt_out_share: [
      { label: 'Bajas', value: sentOptOut },
      { label: 'Sin baja', value: Math.max(0, sent - sentOptOut) },
    ],
    read_hours: Array.from({ length: 24 }, (_value, hour) => {
      const row = (hourRows || []).find((entry) => Number(entry.hour) === hour);
      return { hour, label: `${String(hour).padStart(2, '0')}:00`, value: Number(row?.total || 0) };
    }),
    totals: {
      total: Number(totals.total || 0),
      sent,
      delivered: Number(totals.delivered || 0),
      read: Number(totals.read_count || 0),
      replied: Number(totals.replied || 0),
      opt_out: optOut,
      sent_opt_out: sentOptOut,
      link_clicks: clickRows.reduce((sum, row) => sum + Number(row.clicks || 0), 0),
      unique_link_clicks: clickRows.reduce((sum, row) => sum + Number(row.unique_clicks || 0), 0),
    },
    link_clicks: clickRows.map((row) => ({
      id: row.id,
      variable_key: row.variable_key,
      original_url: row.original_url,
      clicks: Number(row.clicks || 0),
      unique_clicks: Number(row.unique_clicks || 0),
    })),
    click_countries: clickCountryRows.map((row) => ({
      country_code: row.country_code,
      country_name: row.country_name,
      clicks: Number(row.clicks || 0),
    })),
    item_clicks: clickItemRows.map((row) => ({
      item_id: Number(row.item_id || 0),
      clicks: Number(row.clicks || 0),
    })).filter((row) => row.item_id > 0),
    quality,
    spam_reports_supported: false,
  };
}

function parseDate(value) {
  const parsed = value ? new Date(value) : null;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
}

function parseWhatsappTimestamp(value, fallback = new Date()) {
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) {
    const ms = numeric > 100000000000 ? numeric : numeric * 1000;
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return parseDate(value) || fallback;
}

function normalizeWebhookStatus(value) {
  const status = normalizeKey(value);
  if (status === 'sent') return 'sent';
  if (status === 'delivered') return 'delivered';
  if (status === 'read') return 'read';
  if (status === 'failed') return 'failed';
  return null;
}

function getLatestWhatsappStatusFromMessage(message) {
  const metadata = message?.metadata || {};
  const history = Array.isArray(metadata.wa_status_history) ? metadata.wa_status_history : [];
  const candidates = [
    metadata.wa_status,
    ...history,
    { status: message?.status, timestamp: message?.sent_at || message?.createdAt },
  ].filter(Boolean);
  const order = { sent: 1, delivered: 2, read: 3, failed: 4 };
  return candidates.reduce((best, candidate) => {
    const mapped = normalizeWebhookStatus(candidate?.status);
    if (!mapped) return best;
    if (!best) return candidate;
    const bestMapped = normalizeWebhookStatus(best.status);
    const currentRank = order[mapped] || 0;
    const bestRank = order[bestMapped] || 0;
    if (currentRank > bestRank) return candidate;
    if (currentRank < bestRank) return best;
    const currentTime = parseWhatsappTimestamp(candidate.timestamp, new Date(0)).getTime();
    const bestTime = parseWhatsappTimestamp(best.timestamp, new Date(0)).getTime();
    return currentTime > bestTime ? candidate : best;
  }, null);
}

function getMadridParts(date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: DISPATCH_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  const localDay = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day))).getUTCDay();
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    weekday: localDay === 0 ? 7 : localDay,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

function getTimezoneOffsetMs(date = new Date(), timeZone = DISPATCH_TIMEZONE) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second)
  );
  return asUtc - date.getTime();
}

function zonedDateToUtc({ year, month, day, hour, minute = 0, second = 0 }, timeZone = DISPATCH_TIMEZONE) {
  const utcGuess = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  const offsetMs = getTimezoneOffsetMs(utcGuess, timeZone);
  return new Date(utcGuess.getTime() - offsetMs);
}

function parseBusinessTimeToMinutes(value, fallbackMinutes) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const hour = Math.floor(value);
    return hour >= 0 && hour <= 23 ? hour * 60 : fallbackMinutes;
  }
  const match = String(value || '').trim().match(/^(\d{1,2})(?::(\d{2}))?/);
  if (!match) return fallbackMinutes;
  const hour = Number(match[1]);
  const minute = Number(match[2] || 0);
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return fallbackMinutes;
  }
  return hour * 60 + minute;
}

function formatBusinessTime(minutes) {
  const safe = Math.max(0, Math.min(23 * 60 + 59, Math.round(Number(minutes || 0))));
  const hour = Math.floor(safe / 60);
  const minute = safe % 60;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function normalizeBusinessIntervals(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return Object.entries(source).reduce((acc, [weekdayKey, rawIntervals]) => {
    const weekday = Number(weekdayKey);
    if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) return acc;
    const intervals = (Array.isArray(rawIntervals) ? rawIntervals : [rawIntervals])
      .map((interval) => {
        const sourceInterval = interval && typeof interval === 'object' ? interval : {};
        const startMinutes = parseBusinessTimeToMinutes(
          sourceInterval.start_time ?? sourceInterval.start,
          Number.NaN
        );
        const endMinutes = parseBusinessTimeToMinutes(
          sourceInterval.end_time ?? sourceInterval.end,
          Number.NaN
        );
        if (!Number.isFinite(startMinutes) || !Number.isFinite(endMinutes) || endMinutes <= startMinutes) {
          return null;
        }
        return {
          start: Math.floor(startMinutes / 60),
          end: Math.ceil(endMinutes / 60),
          start_time: formatBusinessTime(startMinutes),
          end_time: formatBusinessTime(endMinutes),
        };
      })
      .filter(Boolean)
      .sort((a, b) => (
        parseBusinessTimeToMinutes(a.start_time, 0) - parseBusinessTimeToMinutes(b.start_time, 0)
      ));
    if (intervals.length) acc[String(weekday)] = intervals;
    return acc;
  }, {});
}

function normalizeBusinessHours(input = {}) {
  const raw = input && typeof input === 'object' ? input : {};
  const defaultStart = DISPATCH_BUSINESS_START_HOUR * 60;
  const defaultEnd = DISPATCH_BUSINESS_END_HOUR * 60;
  let startMinutes = parseBusinessTimeToMinutes(raw.start_time ?? raw.start, defaultStart);
  let endMinutes = parseBusinessTimeToMinutes(raw.end_time ?? raw.end, defaultEnd);
  if (endMinutes <= startMinutes) {
    startMinutes = defaultStart;
    endMinutes = defaultEnd;
  }
  const intervalsByWeekday = normalizeBusinessIntervals(raw.intervals_by_weekday || raw.intervalsByWeekday);
  return {
    ...raw,
    start: Math.floor(startMinutes / 60),
    end: Math.ceil(endMinutes / 60),
    start_time: formatBusinessTime(startMinutes),
    end_time: formatBusinessTime(endMinutes),
    timezone: raw.timezone || DISPATCH_TIMEZONE,
    allowed_weekdays: normalizeAllowedWeekdays(raw.allowed_weekdays || raw.weekdays || raw.days),
    intervals_by_weekday: intervalsByWeekday,
  };
}

function normalizeAllowedWeekdays(value) {
  const raw = Array.isArray(value) ? value : [];
  const days = raw
    .map((day) => Number(day))
    .filter((day) => Number.isInteger(day) && day >= 1 && day <= 7);
  return [...new Set(days)].sort((a, b) => a - b);
}

function isAllowedBusinessWeekday(parts, allowedWeekdays = []) {
  return !allowedWeekdays.length || allowedWeekdays.includes(Number(parts.weekday || 0));
}

function getBusinessIntervalsForWeekday(window, weekday) {
  const keyedIntervals = window?.intervals_by_weekday?.[String(weekday)];
  if (Array.isArray(keyedIntervals) && keyedIntervals.length) {
    return keyedIntervals
      .map((interval) => ({
        startMinutes: parseBusinessTimeToMinutes(interval.start_time ?? interval.start, Number.NaN),
        endMinutes: parseBusinessTimeToMinutes(interval.end_time ?? interval.end, Number.NaN),
      }))
      .filter((interval) => (
        Number.isFinite(interval.startMinutes)
        && Number.isFinite(interval.endMinutes)
        && interval.endMinutes > interval.startMinutes
      ))
      .sort((a, b) => a.startMinutes - b.startMinutes);
  }
  const startMinutes = parseBusinessTimeToMinutes(window.start_time ?? window.start, DISPATCH_BUSINESS_START_HOUR * 60);
  const endMinutes = parseBusinessTimeToMinutes(window.end_time ?? window.end, DISPATCH_BUSINESS_END_HOUR * 60);
  return [{ startMinutes, endMinutes }];
}

function addLocalDays(parts, days) {
  const localNoon = zonedDateToUtc({ ...parts, hour: 12, minute: 0, second: 0 });
  return getMadridParts(new Date(localNoon.getTime() + days * 24 * 60 * 60 * 1000));
}

function getNextBusinessAllowedAt(reference = new Date(), businessHours = null) {
  const window = normalizeBusinessHours(businessHours || {});
  const parts = getMadridParts(reference);
  const currentMinutes = parts.hour * 60 + parts.minute;
  if (isAllowedBusinessWeekday(parts, window.allowed_weekdays)) {
    const todayIntervals = getBusinessIntervalsForWeekday(window, parts.weekday);
    for (const interval of todayIntervals) {
      if (currentMinutes >= interval.startMinutes && currentMinutes < interval.endMinutes) {
        return reference;
      }
      if (currentMinutes < interval.startMinutes) {
        return zonedDateToUtc({
          ...parts,
          hour: Math.floor(interval.startMinutes / 60),
          minute: interval.startMinutes % 60,
          second: 0,
        });
      }
    }
  }
  for (let offset = 1; offset <= 7; offset += 1) {
    const nextParts = addLocalDays(parts, offset);
    if (isAllowedBusinessWeekday(nextParts, window.allowed_weekdays)) {
      const nextIntervals = getBusinessIntervalsForWeekday(window, nextParts.weekday);
      const firstInterval = nextIntervals[0];
      if (firstInterval) {
        return zonedDateToUtc({
          ...nextParts,
          hour: Math.floor(firstInterval.startMinutes / 60),
          minute: firstInterval.startMinutes % 60,
          second: 0,
        });
      }
    }
  }
  const fallbackParts = addLocalDays(parts, 1);
  const fallbackStart = parseBusinessTimeToMinutes(window.start_time ?? window.start, DISPATCH_BUSINESS_START_HOUR * 60);
  return zonedDateToUtc({ ...fallbackParts, hour: Math.floor(fallbackStart / 60), minute: fallbackStart % 60, second: 0 });
}

function isWithinBusinessHours(date = new Date(), businessHours = null) {
  const window = normalizeBusinessHours(businessHours || {});
  const parts = getMadridParts(date);
  const currentMinutes = parts.hour * 60 + parts.minute;
  if (!isAllowedBusinessWeekday(parts, window.allowed_weekdays)) return false;
  return getBusinessIntervalsForWeekday(window, parts.weekday)
    .some((interval) => currentMinutes >= interval.startMinutes && currentMinutes < interval.endMinutes);
}

function parseMessagingLimit(value) {
  const raw = String(value || '').trim().toUpperCase();
  if (!raw) return null;
  if (raw.includes('UNLIMITED')) return null;
  const compact = raw.replace(/,/g, '');
  const match = compact.match(/(\d+(?:\.\d+)?)(K|M)?/);
  if (!match) return null;
  const amount = Number(match[1]);
  const multiplier = match[2] === 'M' ? 1000000 : (match[2] === 'K' ? 1000 : 1);
  return Number.isFinite(amount) ? Math.round(amount * multiplier) : null;
}

function getMinimumDispatchDelayMs(dispatch = {}) {
  const context = normalizeKey(dispatch.context || dispatch.dispatch_context || dispatch.dispatch_mode || '');
  return ['review_request', 'reviews', 'solicitud_resena', 'resenas'].includes(context)
    ? 60 * 1000
    : 2 * 60 * 1000;
}

function getDispatchConfig(list) {
  const criteria = list?.criteria || {};
  const rawDispatch = criteria.dispatch && typeof criteria.dispatch === 'object'
    ? criteria.dispatch
    : (criteria.dispatch_config && typeof criteria.dispatch_config === 'object' ? criteria.dispatch_config : {});
  const isReviewRequest = criteria.review_request === true
    || String(criteria.review_request || '').toLowerCase() === 'true'
    || isReviewTemplateUsage(criteria.template_usage);
  const dispatchContext = normalizeDispatchContext(rawDispatch.context || rawDispatch.dispatch_context || (isReviewRequest ? 'review_request' : null));
  const dispatch = dispatchContext ? { ...rawDispatch, context: dispatchContext } : rawDispatch;
  const businessHours = normalizeBusinessHours(dispatch.business_hours || {});
  const minDelayMs = getMinimumDispatchDelayMs(dispatch);
  const batchSize = Math.max(1, Math.min(1000, Number.parseInt(dispatch.batch_size || DISPATCH_BATCH_SIZE, 10) || DISPATCH_BATCH_SIZE));
  const requestedDelayMs = Number.parseInt(dispatch.delay_ms || DISPATCH_BATCH_DELAY_MS, 10) || DISPATCH_BATCH_DELAY_MS;
  const isDefaultReviewPacedDispatch = isReviewRequest
    && dispatchContext === 'review_request'
    && normalizeKey(dispatch.mode || '') === 'all_at_once'
    && batchSize === 1
    && requestedDelayMs === DISPATCH_BATCH_DELAY_MS;
  return {
    ...dispatch,
    batch_size: batchSize,
    delay_ms: Math.max(minDelayMs, isDefaultReviewPacedDispatch ? 60 * 1000 : requestedDelayMs),
    min_read_rate: Number(dispatch.min_read_rate || DISPATCH_MIN_READ_RATE) || DISPATCH_MIN_READ_RATE,
    read_rate_grace_ms: Number(dispatch.read_rate_grace_ms || DISPATCH_READ_RATE_GRACE_MS) || DISPATCH_READ_RATE_GRACE_MS,
    max_opt_out_rate: Number(dispatch.max_opt_out_rate || DISPATCH_MAX_OPT_OUT_RATE) || DISPATCH_MAX_OPT_OUT_RATE,
    timezone: dispatch.timezone || DISPATCH_TIMEZONE,
    business_hours: businessHours,
  };
}

function normalizeDispatchContext(value) {
  const key = normalizeKey(value || '');
  if (key === 'welcome' || key === 'bienvenida') return 'welcome';
  return key || null;
}

function getWelcomeDispatchLabel(channels = []) {
  const normalized = normalizeChannels(channels);
  if (normalized.includes('whatsapp') && normalized.includes('email')) return 'Bienvenida por WhatsApp y email';
  if (normalized.includes('email')) return 'Bienvenida por email';
  return 'Bienvenida por WhatsApp';
}

function buildDispatchFilterFromBody(body = {}, fallbackContext = null) {
  const importBatchId = normalizeText(body.import_batch_id || body.importBatchId || '');
  if (!importBatchId) return null;
  return {
    type: 'import_batch',
    import_batch_id: importBatchId,
    context: normalizeDispatchContext(body.dispatch_context || body.dispatch_mode || fallbackContext) || null,
  };
}

function whatsappLeadCapturePolicy(value) {
  if (value === undefined || value === null) return 'inherit';
  if (!['inherit', 'enabled', 'disabled'].includes(value)) throw Object.assign(new Error('Opción de captación de WhatsApp no válida.'), {status:400});
  return value;
}

function getDispatchItemFilter(dispatch = {}) {
  const filter = dispatch?.filter && typeof dispatch.filter === 'object' ? dispatch.filter : null;
  if (!filter || !normalizeText(filter.import_batch_id)) return null;
  return {
    type: filter.type || 'import_batch',
    import_batch_id: normalizeText(filter.import_batch_id),
    context: normalizeDispatchContext(filter.context || dispatch.context) || null,
  };
}

function itemMatchesDispatchFilter(item = {}, filter = null) {
  if (!filter) return true;
  const plain = item?.get ? item.get({ plain: true }) : item;
  if (filter.type === 'import_batch') {
    return normalizeText(plain.custom_fields?.lote_importacion) === normalizeText(filter.import_batch_id);
  }
  return true;
}

async function getDispatchScopedItems(listId, filter = null, transaction = null) {
  const items = await MarketingPatientListItem.findAll({
    where: { list_id: listId },
    transaction,
  });
  return items
    .map((item) => (item?.get ? item.get({ plain: true }) : item))
    .filter((item) => itemMatchesDispatchFilter(item, filter));
}

async function getDispatchScopedCounters(list, filter = null, transaction = null) {
  if (!filter) {
    return refreshListCounters(list.id, transaction);
  }
  const items = await getDispatchScopedItems(list.id, filter, transaction);
  return computeCounters(items);
}

async function getWhatsappQualityOptOuts(list, filter, counters) {
  const channels = normalizeChannels(list.criteria?.channels || list.action_mode || list.channel);
  if (!channels.includes('email') || !counters.sent_opt_out) return Number(counters.sent_opt_out || 0);
  const [counts] = await db.sequelize.query(`
    SELECT COUNT(*) AS opt_out FROM MarketingPatientListItems i
    WHERE i.list_id = :listId AND i.status <> 'test_sample'
      AND (i.sent_at IS NOT NULL OR i.dispatch_status IN ('sent','delivered','read','replied'))
      AND (i.opt_out_at IS NOT NULL OR i.exclusion_reason = 'opt_out')
      AND (
        EXISTS (SELECT 1 FROM MarketingPatientContactEvents e WHERE e.list_id = i.list_id
          AND e.item_id = i.id AND e.event_type = 'marketing_opt_out' AND e.channel = 'whatsapp')
        OR NOT EXISTS (SELECT 1 FROM MarketingEmailUnsubscribes u WHERE u.list_id = i.list_id
          AND u.item_id = i.id AND u.status = 'unsubscribed')
      )
      ${filter?.type === 'import_batch' ? "AND JSON_UNQUOTE(JSON_EXTRACT(i.custom_fields, '$.lote_importacion')) = :importBatchId" : ''}
  `, { replacements: { listId: list.id, importBatchId: filter?.import_batch_id || null }, type: QueryTypes.SELECT });
  return Number(counts?.opt_out || 0);
}

async function getReviewDispatchFollowUpCounters(list, filter = null) {
  const listId = Number(list?.id || list || 0);
  if (!listId || !JobRequest) {
    return { pending_replies: 0, pending_reminders: 0 };
  }

  const filterClause = filter?.type === 'import_batch' && normalizeText(filter.import_batch_id)
    ? "AND JSON_UNQUOTE(JSON_EXTRACT(i.custom_fields, '$.lote_importacion')) = :importBatchId"
    : '';
  const replacements = {
    listId,
    noResponseType: REVIEW_NO_RESPONSE_JOB_TYPE,
    importBatchId: filterClause ? normalizeText(filter.import_batch_id) : null,
  };
  const [rows] = await db.sequelize.query(
    `
    SELECT
      COUNT(DISTINCT CASE
        WHEN i.sent_at IS NOT NULL
          AND i.replied_at IS NULL
          AND COALESCE(i.dispatch_status, '') <> 'replied'
        THEN i.id
        ELSE NULL
      END) AS pending_replies,
      COUNT(DISTINCT CASE
        WHEN j.id IS NOT NULL
          AND i.replied_at IS NULL
          AND COALESCE(i.dispatch_status, '') <> 'replied'
        THEN i.id
        ELSE NULL
      END) AS pending_reminders
    FROM MarketingPatientListItems i
    LEFT JOIN JobRequests j
      ON j.type = :noResponseType
      AND j.status IN ('waiting', 'queued', 'pending', 'scheduled')
      AND CAST(JSON_UNQUOTE(JSON_EXTRACT(j.payload, '$.list_id')) AS UNSIGNED) = i.list_id
      AND CAST(JSON_UNQUOTE(JSON_EXTRACT(j.payload, '$.item_id')) AS UNSIGNED) = i.id
    WHERE i.list_id = :listId
      AND i.sent_at IS NOT NULL
      ${filterClause}
    `,
    { replacements, type: QueryTypes.SELECT }
  );

  return {
    pending_replies: Number(rows?.pending_replies || 0),
    pending_reminders: Number(rows?.pending_reminders || 0),
  };
}

function buildDispatchCompletedPatch(dispatch = {}, followUp = null, completedAt = new Date()) {
  const completedAtIso = completedAt.toISOString();
  return {
    ...dispatch,
    status: 'completed',
    completed_at: completedAtIso,
    completed_banner_expires_at: new Date(completedAt.getTime() + 72 * 60 * 60 * 1000).toISOString(),
    review_pending_replies: followUp ? Number(followUp.pending_replies || 0) : dispatch.review_pending_replies,
    review_pending_reminders: followUp ? Number(followUp.pending_reminders || 0) : dispatch.review_pending_reminders,
    next_allowed_at: null,
  };
}

function getDispatchCompletionExpiryIso(completedAt) {
  const parsed = new Date(completedAt || '');
  if (!Number.isFinite(parsed.getTime())) return null;
  return new Date(parsed.getTime() + 72 * 60 * 60 * 1000).toISOString();
}

async function countDispatchRemainingItems(listId, filter = null) {
  const where = {
    list_id: listId,
    status: 'ready',
    selected: true,
    [Op.or]: [{ dispatch_status: null }, { dispatch_status: 'pending' }],
  };
  if (!filter) {
    return MarketingPatientListItem.count({ where });
  }
  const items = await MarketingPatientListItem.findAll({ where, order: [['id', 'ASC']] });
  return items.filter((item) => itemMatchesDispatchFilter(item, filter)).length;
}

async function findDispatchCandidateBatch(listId, filter = null, limit = DISPATCH_BATCH_SIZE, recentCare = false) {
  const where = {
    list_id: listId,
    status: 'ready',
    selected: true,
    [Op.or]: [{ dispatch_status: null }, { dispatch_status: 'pending' }],
  };
  const items = await MarketingPatientListItem.findAll({
    where,
    order: recentCare ? [[Sequelize.literal(require('../lib/review-recency-order').reviewRecencySql()), 'DESC'], ['id','ASC']] : [['id', 'ASC']],
    ...(!filter ? { limit } : {}),
  });
  return (filter ? items.filter((item) => itemMatchesDispatchFilter(item, filter)) : items).slice(0, limit);
}

function normalizeBulkSendSettingsPayload(raw = {}) {
  const batchSize = Math.max(1, Math.min(1000, Number.parseInt(raw.batch_size || raw.batchSize || DISPATCH_BATCH_SIZE, 10) || DISPATCH_BATCH_SIZE));
  const delayMs = Math.max(2 * 60 * 1000, Number.parseInt(raw.delay_ms || raw.delayMs || DISPATCH_BATCH_DELAY_MS, 10) || DISPATCH_BATCH_DELAY_MS);
  const minReadRate = Math.min(1, Math.max(0, Number(raw.min_read_rate ?? raw.minReadRate ?? DISPATCH_MIN_READ_RATE) || DISPATCH_MIN_READ_RATE));
  const readRateGraceMs = Math.max(60 * 60 * 1000, Number.parseInt(raw.read_rate_grace_ms || raw.readRateGraceMs || DISPATCH_READ_RATE_GRACE_MS, 10) || DISPATCH_READ_RATE_GRACE_MS);
  const maxOptOutRate = Math.min(1, Math.max(0, Number(raw.max_opt_out_rate ?? raw.maxOptOutRate ?? DISPATCH_MAX_OPT_OUT_RATE) || DISPATCH_MAX_OPT_OUT_RATE));
  return {
    batch_size: batchSize,
    delay_ms: delayMs,
    min_read_rate: minReadRate,
    read_rate_grace_ms: readRateGraceMs,
    max_opt_out_rate: maxOptOutRate,
    business_hours: {
      start: DISPATCH_BUSINESS_START_HOUR,
      end: DISPATCH_BUSINESS_END_HOUR,
      timezone: DISPATCH_TIMEZONE,
      locked: true,
    },
  };
}

async function getAdminBulkSendSettings() {
  const defaults = normalizeBulkSendSettingsPayload({});
  if (!MarketingBulkSendSetting) {
    return { settings: defaults, blocked_users: [] };
  }
  const row = await MarketingBulkSendSetting.findOne({ where: { scope_key: 'global' } });
  return {
    settings: normalizeBulkSendSettingsPayload(row?.settings || defaults),
    blocked_users: Array.isArray(row?.blocked_users) ? row.blocked_users : [],
    updated_at: row?.updated_at || null,
    quality_policy:require('./whatsappQueueQuality.service').snapshot(row),
  };
}

async function upsertAdminBulkSendSettings(body = {}, userId = null) {
  if (body.quality_only === true) {
    await require('./whatsappQueueQuality.service').current().update({
      channel: body.quality_channel,
      rate: body.max_opt_out_rate,
      earlyWindow: body.early_window,
      earlyLimit: body.early_limit,
      revision: body.expected_revision,
      actorId: userId,
    });
    return getAdminBulkSendSettings();
  }
  const current=await getAdminBulkSendSettings();
  if(body.max_opt_out_rate!==undefined&&Number(body.max_opt_out_rate)!==current.settings.max_opt_out_rate)throw Object.assign(Error('El límite global de calidad se configura en Monitorización → WhatsApp → Cuentas.'),{status:409});
  const settings = normalizeBulkSendSettingsPayload({...current.settings,...body,max_opt_out_rate:current.settings.max_opt_out_rate});
  const blockedUsers = Array.isArray(body.blocked_users)
    ? body.blocked_users.map((item) => ({
      phone: normalizePhoneDigits(item?.phone || ''),
      email: normalizeText(item?.email || '').toLowerCase(),
      reason: normalizeText(item?.reason || 'Bloqueo manual por calidad'),
      blocked_at: item?.blocked_at || new Date().toISOString(),
    })).filter((item) => item.phone || item.email)
    : undefined;

  if (!MarketingBulkSendSetting) {
    return { settings, blocked_users: blockedUsers || [] };
  }

  const [row] = await MarketingBulkSendSetting.findOrCreate({
    where: { scope_key: 'global' },
    defaults: {
      scope_key: 'global',
      settings,
      blocked_users: blockedUsers || [],
      updated_by: userId || null,
    },
  });
  await db.sequelize.transaction(async transaction=>{
    const locked=await MarketingBulkSendSetting.findByPk(row.id,{transaction,lock:transaction.LOCK.UPDATE});
    await locked.update({settings:{...(locked.settings||{}),...settings,max_opt_out_rate:require('./whatsappQueueQuality.service').snapshot(locked).max_opt_out_rate},
      ...(blockedUsers!==undefined?{blocked_users:blockedUsers}:{}),updated_by:userId||null},{transaction});
  });
  return getAdminBulkSendSettings();
}

function mergeDispatchConfigs(...configs) {
  return configs.reduce((acc, config) => {
    if (!config || typeof config !== 'object') return acc;
    const nextBusinessHours = config.business_hours && typeof config.business_hours === 'object'
      ? {
          ...(acc.business_hours || {}),
          ...config.business_hours,
        }
      : acc.business_hours;
    return {
      ...acc,
      ...config,
      ...(nextBusinessHours ? { business_hours: nextBusinessHours } : {}),
    };
  }, {});
}

async function getDispatchConfigForList(list, override = null, whatsappCadence = undefined) {
  const admin = await getAdminBulkSendSettings().catch(() => null);
  const listCriteria = list?.criteria || {};
  const listDispatchConfig = listCriteria.dispatch_config && typeof listCriteria.dispatch_config === 'object'
    ? listCriteria.dispatch_config
    : {};
  const listDispatch = listCriteria.dispatch && typeof listCriteria.dispatch === 'object'
    ? listCriteria.dispatch
    : {};
  const criteria = {
    ...listCriteria,
    dispatch_config: mergeDispatchConfigs(admin?.settings || {}, listDispatchConfig, listDispatch, override || {}),
  };
  const config = getDispatchConfig({ ...list, criteria });
  if (whatsappCadence === undefined) return config;
  const defaults = normalizeBulkSendSettingsPayload(admin?.settings || {});
  return {
    ...config,
    batch_size: whatsappCadence?.batch_size ?? defaults.batch_size,
    delay_ms: whatsappCadence?.delay_ms ?? defaults.delay_ms,
  };
}

function mergeCriteria(list, patch) {
  return {
    ...(list.criteria || {}),
    ...patch,
  };
}

async function applyMarketingOptOutExclusions(itemPayloads, scope, transaction = null, { reviewRequest = false } = {}) {
  if (!Array.isArray(itemPayloads) || !itemPayloads.length) return itemPayloads;
  const optOutSets = await marketingOptOutService.getActiveOptOutSetsForScope(scope, transaction, { reviewRequest });
  return itemPayloads.map((item) => {
    if (String(item.status || '').startsWith('excluded')) return item;
    if (!marketingOptOutService.isContactOptedOut({
      patientId: item.paciente_id || null,
      phone: item.phone || null,
      optOutSets,
    })) {
      return item;
    }
    return {
      ...item,
      status: 'excluded_opt_out',
      reason: reviewRequest ? 'Restricción de contacto aplicable a solicitudes de reseña'
        : 'Baja comercial solicitada por WhatsApp en una campaña anterior',
      exclusion_reason: 'opt_out',
      selected: false,
    };
  });
}

const unwantedCampaignExclusion = {
  status: 'excluded_incident',
  reason: 'No deseado. Excluido del envío comercial.',
  exclusion_reason: 'incident',
  selected: false,
};

function isCommercialAudience(channels, templateCommercial, reviewRequest) {
  return channels.includes('email') || channels.includes('whatsapp') && (templateCommercial || reviewRequest);
}

function unwantedAudienceRows(items, channels, scope, transaction = null) {
  const recipients = items.filter(item => item.status === 'ready' && (!item.dispatch_status || item.dispatch_status === 'pending')
    && !item.sent_at && !item.app_message_id && !item.email_message_id);
  return patientIncidents.findUnwantedRecipients({ db, clinicIds: scope.clinicIds, recipients, channels, transaction });
}

async function applyUnwantedAudienceExclusions(items, channels, scope, transaction) {
  const excluded = await unwantedAudienceRows(items, channels, scope, transaction);
  return items.map(item => excluded.has(item) ? { ...item, ...unwantedCampaignExclusion } : item);
}

async function revalidateDispatchExclusions(list, items, scope, template, transaction = null, { preview = false } = {}) {
  if (!Array.isArray(items) || !items.length) return [];
  const careProtected = Number(list?.criteria?.review_care_version) === 1 || items.some(careSnapshots.hasCareSnapshot);
  let careHeld = new Set();
  if (careProtected) {
    const validate = rows => guardReviewCare(scope, list, rows, { background:true });
    if (preview) await validate(items);
    else items = await require('../lib/whatsapp-recipient-dispatch').validateBatch(items, validate);
    careHeld = await require('./reviewCareContext.service').current().heldPatientIds(items.map(item => Number(item.paciente_id)));
  }
  const reviewRequest = isReviewRequestList(list);
  const reviewPreference = reviewRequest && require('../lib/whatsapp-template-workflow').isReviewWorkflowWhatsappTemplate({
    name: template?.name,
    catalog_template_id: template?.catalog_template_id,
  }) && !reviewOffersGift(list);
  const marketing = reviewRequest
    || resolveTemplateCommercialFromMetaCategory(template, list.criteria?.template_commercial === true
      || isCommercialTemplateUsage(list.criteria?.template_usage));
  const optOutSets = marketing
    ? await marketingOptOutService.getActiveOptOutSetsForScope(scope, transaction, { reviewRequest: reviewPreference }) : null;
  const blockedWhatsapp = await marketingOptOutService.getBlockedWhatsappNumbersForScope(scope, transaction);
  const hasEmail = normalizeChannels(list.criteria?.channels || list.action_mode || list.channel || 'whatsapp').includes('email');
  const patientIds = items.map((item) => Number(item.paciente_id || 0)).filter((id) => Number.isInteger(id) && id > 0);
  const rejectedContactRows = patientIds.length && PacienteConsentimiento
    ? await PacienteConsentimiento.findAll({
      where: {
        paciente_id: { [Op.in]: patientIds },
        tipo: 'comunicaciones',
        estado: 'rechazado',
      },
      attributes: ['paciente_id'],
      raw: true,
      transaction,
    })
    : [];
  const rejectedContactPatientIds = new Set(rejectedContactRows.map((row) => Number(row.paciente_id)).filter(Boolean));
  const excluded = [];

  for (const item of items) {
    if (String(item.status || '') !== 'ready' || item.selected === false) {
      excluded.push(item);
      continue;
    }
    const hasMarketingOptOut = marketingOptOutService.isContactOptedOut({
      patientId: item.paciente_id || null,
      phone: item.phone || null,
      optOutSets,
    });
    const noContact = item.paciente_id && rejectedContactPatientIds.has(Number(item.paciente_id));
    const importHeld = careHeld.has(Number(item.paciente_id));
    const clinicId = item.clinica_id || list.clinica_id || getClinicIdForList(list, scope);
    const whatsappBlocked = blockedWhatsapp.has(`${clinicId}:${normalizePhoneDigits(item.phone)}`);
    if (!hasMarketingOptOut && !whatsappBlocked && !noContact && !importHeld) continue;
    const reasonCode = importHeld ? 'importacion_comunicaciones_retenidas' : whatsappBlocked
      ? 'whatsapp_channel_refused' : (hasMarketingOptOut ? 'opt_out' : 'no_contactar');
    const reason = importHeld ? 'Comunicaciones retenidas en la importación.' : whatsappBlocked
      ? 'La persona ha solicitado no recibir mensajes en este número de WhatsApp'
      : hasMarketingOptOut ? (reviewRequest ? 'Restricción de contacto aplicable a solicitudes de reseña'
        : 'Baja comercial solicitada antes del envío')
        : 'Paciente con comunicaciones rechazadas antes del envío';
    // Email uses the same audience row but has independent consent and delivery.
    // A WhatsApp refusal must never deselect the person for email.
    const whatsappOnlyRestriction = hasEmail && !importHeld && !noContact;
    if (preview) {
      excluded.push({ item, whatsappOnly: whatsappOnlyRestriction });
      continue;
    }
    await item.update(whatsappOnlyRestriction ? {
      dispatch_status: 'skipped',
      last_error_code: reasonCode,
      last_error_message: reason,
    } : {
      status: importHeld ? 'excluded_import_hold' : 'excluded_opt_out',
      exclusion_reason: reasonCode,
      selected: false,
      reason,
      dispatch_status: null,
      opt_out_at: hasMarketingOptOut || whatsappBlocked ? new Date() : item.opt_out_at,
    }, { transaction });
    excluded.push(item);
    await MarketingPatientContactEvent.create({
      list_id: list.id,
      item_id: item.id,
      paciente_id: item.paciente_id || null,
      event_type: 'mass_campaign_contact_excluded_before_send',
      channel: 'whatsapp',
      payload: {
        reason: reasonCode,
      },
      occurred_at: new Date(),
    }, { transaction });
  }

  if (excluded.length) {
    await refreshListCounters(list.id, transaction);
  }
  return excluded;
}

const IMPORT_ALIASES = {
  name: ['nombre', 'nombre_completo', 'nombre_y_apellidos', 'nombre_apellidos', 'name', 'paciente', 'contacto', 'full_name'],
  first_name: ['nombre', 'first_name', 'firstname'],
  last_name: ['apellido', 'apellidos', 'last_name', 'lastname'],
  phone: ['telefono', 'teléfono', 'movil', 'móvil', 'telefono_movil', 'phone', 'mobile', 'whatsapp'],
  email: ['email', 'correo', 'correo_electronico', 'mail'],
  clinic: ['clinica', 'clínica', 'sede', 'centro', 'clinic', 'location'],
  last_visit_at: CARE_DATE_IMPORT_ALIASES,
};

function findHeader(headers, aliases) {
  const byKey = new Map(headers.map((header) => [normalizeKey(header), header]));
  for (const alias of aliases) {
    const match = byKey.get(normalizeKey(alias));
    if (match) return match;
  }
  return null;
}

function inferColumnMapping(rows, explicit = {}) {
  const headers = Array.from(new Set(rows.flatMap((row) => Object.keys(row || {})).map(normalizeText).filter(Boolean)));
  const mapping = {};
  for (const [field, aliases] of Object.entries(IMPORT_ALIASES)) {
    mapping[field] = field === 'last_visit_at' ? inferCareDateColumn(headers, explicit)
      : (explicit[field] || findHeader(headers, aliases) || null);
  }
  return mapping;
}

function readImportValue(row, mapping, field) {
  const header = mapping?.[field];
  if (header && Object.prototype.hasOwnProperty.call(row, header)) return normalizeText(row[header]);
  const aliases = IMPORT_ALIASES[field] || [];
  for (const alias of aliases) {
    const match = Object.keys(row || {}).find((key) => normalizeKey(key) === normalizeKey(alias));
    if (match) return normalizeText(row[match]);
  }
  return '';
}

function normalizeCustomFieldSchemaEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const key = normalizeKey(entry.key || entry.name || entry.variable);
  const sourceColumn = normalizeText(entry.source_column || entry.sourceColumn || entry.column || entry.source);
  if (!key || !sourceColumn) return null;
  return {
    key,
    label: normalizeText(entry.label) || key.split('_').map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(' '),
    type: normalizeText(entry.type) || 'text',
    source: 'import',
    source_column: sourceColumn,
  };
}

function buildCustomFields(row, mapping, customFieldsSchema = []) {
  const explicit = Array.isArray(customFieldsSchema)
    ? customFieldsSchema.map(normalizeCustomFieldSchemaEntry).filter(Boolean)
    : [];
  if (explicit.length) {
    const custom = {};
    for (const field of explicit) {
      const value = normalizeText(row?.[field.source_column]);
      if (value && field.key !== careSnapshots.KEY) custom[field.key] = value;
    }
    return custom;
  }

  const mappedHeaders = new Set(Object.values(mapping || {}).filter(Boolean));
  const custom = {};
  for (const [header, value] of Object.entries(row || {})) {
    if (mappedHeaders.has(header)) continue;
    const key = normalizeKey(header);
    const cleanValue = normalizeText(value);
    if (!key || key === careSnapshots.KEY || !cleanValue || STANDARD_FIELDS.has(key)) continue;
    custom[key] = cleanValue;
  }
  return custom;
}

function buildCustomFieldSchema(rows, mapping, explicitSchema = []) {
  if (Array.isArray(explicitSchema) && explicitSchema.length) {
    return explicitSchema.map(normalizeCustomFieldSchemaEntry).filter(Boolean);
  }
  const fields = new Map();
  for (const row of rows) {
    const custom = buildCustomFields(row, mapping);
    for (const [key, value] of Object.entries(custom)) {
      if (fields.has(key)) continue;
      fields.set(key, {
        key,
        label: key.split('_').map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(' '),
        type: /^-?\d+([.,]\d+)?$/.test(String(value)) ? 'number' : 'text',
        source: 'import',
        source_column: Object.keys(row || {}).find(header => normalizeKey(header) === key) || key,
      });
    }
  }
  return Array.from(fields.values());
}

function buildPatientVariableFields(patient, patientCustomFields = []) {
  const firstName = toTitleCaseName(patient?.nombre || '');
  const lastName = toTitleCaseName(patient?.apellidos || '');
  const fields = {
    nombre: firstName,
    nombre_paciente: firstName,
    apellido: lastName,
    apellidos: lastName,
    apellido_paciente: lastName,
    nombre_completo: [firstName, lastName].filter(Boolean).join(' '),
    telefono: patient?.telefono_movil || patient?.telefono_secundario || '',
    email: patient?.email || '',
  };

  for (const customField of patientCustomFields || []) {
    const key = normalizeKey(customField.field_key);
    const value = normalizeText(customField.value);
    if (!key || !value) continue;
    if (key !== careSnapshots.KEY) fields[key] = value;
  }

  return fields;
}

function patientMatchesItem(patient, item) {
  const itemPhoneCandidates = new Set(getPhoneLookupCandidates(item.phone || ''));
  const patientPhoneCandidates = [
    ...getPhoneLookupCandidates(patient.telefono_movil || ''),
    ...getPhoneLookupCandidates(patient.telefono_secundario || ''),
  ];
  if (patientPhoneCandidates.some((candidate) => itemPhoneCandidates.has(candidate))) {
    return true;
  }

  const itemEmail = normalizeText(item.email).toLowerCase();
  const patientEmail = normalizeText(patient.email).toLowerCase();
  return !!itemEmail && !!patientEmail && itemEmail === patientEmail;
}

async function attachExistingPatientContext(itemPayloads, scope, transaction = null) {
  if (!Array.isArray(itemPayloads) || !itemPayloads.length || !Paciente) return itemPayloads;
  const clinicIds = Array.isArray(scope?.clinicIds) ? scope.clinicIds.filter(Number.isInteger) : [];
  if (!clinicIds.length) return itemPayloads;

  const phoneCandidates = new Set();
  const emails = new Set();
  for (const item of itemPayloads) {
    for (const candidate of getPhoneLookupCandidates(item.phone || '')) {
      phoneCandidates.add(candidate);
    }
    const email = normalizeText(item.email).toLowerCase();
    if (email) emails.add(email);
  }

  const contactClauses = [];
  const phoneList = Array.from(phoneCandidates).slice(0, 5000);
  const emailList = Array.from(emails).slice(0, 5000);
  if (phoneList.length) {
    contactClauses.push({ telefono_movil: { [Op.in]: phoneList } });
    contactClauses.push({ telefono_secundario: { [Op.in]: phoneList } });
  }
  if (emailList.length) {
    contactClauses.push({ email: { [Op.in]: emailList } });
  }
  if (!contactClauses.length) return itemPayloads;

  const patients = await Paciente.findAll({
    where: {
      clinica_id: { [Op.in]: clinicIds },
      fecha_baja: null,
      [Op.or]: contactClauses,
    },
    attributes: ['id_paciente', 'clinica_id', 'nombre', 'apellidos', 'telefono_movil', 'telefono_secundario', 'email'],
    order: [['id_paciente', 'DESC']],
    raw: true,
    transaction,
  });
  if (!patients.length) return itemPayloads;

  const patientIds = patients
    .map((patient) => Number(patient.id_paciente))
    .filter((id) => Number.isInteger(id) && id > 0);
  const customRows = PatientCustomField && patientIds.length
    ? await PatientCustomField.findAll({
      where: {
        paciente_id: { [Op.in]: patientIds },
        clinica_id: { [Op.in]: clinicIds },
      },
      attributes: ['paciente_id', 'field_key', 'value'],
      raw: true,
      transaction,
    })
    : [];
  const customByPatient = new Map();
  for (const row of customRows) {
    const id = Number(row.paciente_id);
    if (!customByPatient.has(id)) customByPatient.set(id, []);
    customByPatient.get(id).push(row);
  }

  return itemPayloads.map((item) => {
    const matched = patients.find((patient) => patientMatchesItem(patient, item));
    if (!matched) return item;
    const patientFields = buildPatientVariableFields(matched, customByPatient.get(Number(matched.id_paciente)) || []);
    return {
      ...item,
      paciente_id: Number(matched.id_paciente) || item.paciente_id || null,
      clinica_id: item.clinica_id || matched.clinica_id || null,
      phone: item.phone || matched.telefono_movil || matched.telefono_secundario || null,
      email: item.email || matched.email || null,
      custom_fields: {
        ...patientFields,
        ...(item.custom_fields || {}),
      },
      notes: [
        normalizeText(item.notes),
        'Contacto cruzado con paciente existente por teléfono/email.',
      ].filter(Boolean).join('\n') || null,
    };
  });
}

async function attachImportedClinicContext(itemPayloads, scope, transaction = null) {
  if (!Array.isArray(itemPayloads) || !itemPayloads.length || !Clinica) return itemPayloads;
  const clinicIds = Array.isArray(scope?.clinicIds) ? scope.clinicIds.filter(Number.isInteger) : [];
  if (!clinicIds.length) return itemPayloads;

  const clinics = await Clinica.findAll({
    where: { id_clinica: { [Op.in]: clinicIds } },
    attributes: ['id_clinica', 'nombre_clinica'],
    raw: true,
    transaction,
  });
  const byId = new Map();
  const byName = new Map();
  for (const clinic of clinics) {
    const id = Number(clinic.id_clinica);
    if (!id) continue;
    byId.set(id, id);
    const normalizedName = normalizeKey(clinic.nombre_clinica || '');
    if (normalizedName) byName.set(normalizedName, id);
  }

  return itemPayloads.map((item) => {
    if (item.clinica_id) return item;
    const importedClinic = normalizeText(
      item.custom_fields?.clinica_importada
      || item.custom_fields?.sede_importada
      || item.custom_fields?.clinic
      || item.custom_fields?.clinica
      || item.custom_fields?.sede
    );
    if (!importedClinic) return item;

    const numericId = Number(importedClinic);
    const clinicId = (Number.isInteger(numericId) && byId.has(numericId))
      ? numericId
      : (byName.get(normalizeKey(importedClinic)) || null);

    if (!clinicId) {
      return {
        ...item,
        notes: [
          normalizeText(item.notes),
          `Sede importada no reconocida dentro del grupo: ${importedClinic}.`,
        ].filter(Boolean).join('\n') || null,
      };
    }

    return {
      ...item,
      clinica_id: clinicId,
      notes: [
        normalizeText(item.notes),
        `Sede importada asignada: ${importedClinic}.`,
      ].filter(Boolean).join('\n') || null,
    };
  });
}

function missingRequiredFields({ channels, name, phoneDigits, email }) {
  const missing = [];
  if (!name) missing.push('nombre');
  const hasAlternativeDestination = channels.includes('whatsapp') && channels.includes('email') && !channels.includes('managed_calls');
  if ((channels.includes('whatsapp') || channels.includes('managed_calls')) && (!phoneDigits || phoneDigits.length < 8)
    && !(hasAlternativeDestination && email)) {
    missing.push('teléfono');
  }
  if (channels.includes('email') && !email && !(hasAlternativeDestination && phoneDigits?.length >= 8)) missing.push('email');
  return Array.from(new Set(missing));
}

function buildItemDedupeKeyForChannels({ channels, name, phoneDigits, email }) {
  const normalizedChannels = normalizeChannels(channels);
  const normalizedEmail = normalizeText(email).toLowerCase();
  const needsPhone = normalizedChannels.includes('whatsapp') || normalizedChannels.includes('managed_calls');
  if (!needsPhone && normalizedChannels.includes('email') && normalizedEmail) {
    return `email:${normalizedEmail}`;
  }
  if (phoneDigits) return `phone:${phoneDigits}`;
  if (normalizedEmail) return `email:${normalizedEmail}`;
  const normalizedName = normalizeKey(name);
  return normalizedName ? `name:${normalizedName}` : null;
}

function buildItemChannelEligibilityPatch(item, channels) {
  const plain = item?.get ? item.get({ plain: true }) : item;
  const status = normalizeText(plain?.status).toLowerCase();
  const dispatchStatus = normalizeText(plain?.dispatch_status).toLowerCase();
  if (!['ready', 'excluded_missing_required', 'excluded_missing_variables'].includes(status) || plain?.sent_at || dispatchStatus) {
    return null;
  }
  const missing = missingRequiredFields({
    channels: normalizeChannels(channels),
    name: normalizeText(plain?.name),
    phoneDigits: normalizePhoneDigits(plain?.phone),
    email: normalizeText(plain?.email),
  });
  if (missing.length) {
    return {
      status: 'excluded_missing_required',
      reason: `Faltan campos: ${missing.join(', ')}`,
      exclusion_reason: 'missing_required',
      selected: false,
    };
  }
  if (status === 'excluded_missing_required' || status === 'excluded_missing_variables') {
    return {
      status: 'ready',
      reason: 'Contacto listo para los destinos seleccionados',
      exclusion_reason: null,
      selected: true,
    };
  }
  return null;
}

function cloneRecipientItemForCampaign(item, channels) {
  const plain = item?.get ? item.get({ plain: true }) : (item || {});
  const cloned = {
    paciente_id: plain.paciente_id || null,
    clinica_id: plain.clinica_id || null,
    name: normalizeText(plain.name) || 'Contacto',
    phone: normalizeText(plain.phone) || null,
    email: normalizeText(plain.email) || null,
    treatment: plain.treatment || null,
    treatment_id: plain.treatment_id || null,
    last_visit_at: plain.last_visit_at || null,
    appointment_at: plain.appointment_at || null,
    treatment_completed: plain.treatment_completed === true,
    status: plain.status || 'ready',
    reason: plain.reason || null,
    exclusion_reason: plain.exclusion_reason || null,
    selected: plain.status === 'ready',
    custom_fields: careSnapshots.stripCareSnapshot(plain.custom_fields),
    missing_variables: [],
    notes: plain.notes || null,
  };
  const eligibilityPatch = buildItemChannelEligibilityPatch({
    ...plain,
    dispatch_status: null,
    sent_at: null,
  }, channels);
  return eligibilityPatch ? { ...cloned, ...eligibilityPatch } : cloned;
}

function shouldPreserveRecipientListOnArchive(list) {
  const criteria = asPlainObject(list?.criteria);
  if (normalizeMassSendRecordKind(criteria.record_kind, 'campaign') !== 'campaign') return false;
  return !Number(criteria.source_list_id || 0)
    && !Number(criteria.preserved_recipient_list_id || 0);
}

async function preserveRecipientListOnArchive(list, userId = null, transaction = null) {
  if (!shouldPreserveRecipientListOnArchive(list)) return null;
  const plain = list?.get ? list.get({ plain: true }) : (list || {});
  const criteria = asPlainObject(plain.criteria);
  const channels = normalizeChannels(criteria.channels || plain.action_mode || plain.channel || 'whatsapp');
  const sourceItems = await MarketingPatientListItem.findAll({
    where: { list_id: plain.id },
    order: [['id', 'ASC']],
    transaction,
  });
  const itemPayloads = sourceItems.map((item) => cloneRecipientItemForCampaign(item, channels));
  const counters = computeCounters(itemPayloads);
  const {
    dispatch: _dispatch,
    campaign_name: _campaignName,
    email_template_id: _emailTemplateId,
    email_sender_identity_id: _emailSenderIdentityId,
    whatsapp_template_id: _whatsappTemplateId,
    sender_origin_id: _senderOriginId,
    schedule_mode: _scheduleMode,
    scheduled_at: _scheduledAt,
    channel_schedules: _channelSchedules,
    auto_send_when_template_approved: _autoSend,
    source_list_id: _sourceListId,
    ...recipientCriteria
  } = criteria;
  const preservedList = await MarketingPatientList.create({
    name: normalizeText(criteria.list_name) || normalizeText(plain.name) || 'Lista de destinatarios',
    objective_id: OBJECTIVE_ID,
    source: 'saved_recipient_list',
    status: 'draft',
    scope_type: plain.scope_type,
    clinica_id: plain.clinica_id || null,
    grupo_clinica_id: plain.grupo_clinica_id || null,
    clinic_ids: plain.clinic_ids || [],
    treatment: plain.treatment || null,
    condition_summary: plain.condition_summary || 'Lista conservada al archivar una campaña anterior.',
    exclusion_summary: plain.exclusion_summary || 'Sin exclusiones detectadas.',
    criteria: {
      ...recipientCriteria,
      record_kind: 'recipient_list',
      source_list_id: null,
      source_campaign_id: plain.id,
      list_name: normalizeText(criteria.list_name) || normalizeText(plain.name) || 'Lista de destinatarios',
      channels,
    },
    action_mode: channels.join(','),
    channel: channels[0] || 'whatsapp',
    template_id: null,
    email_template_id: null,
    email_sender_identity_id: null,
    template_snapshot: null,
    counters,
    metrics: {},
    safety_gates: {},
    custom_fields_schema: plain.custom_fields_schema || [],
    created_by: userId || null,
  }, { transaction });
  if (itemPayloads.length) {
    await MarketingPatientListItem.bulkCreate(
      itemPayloads.map((item) => ({ ...item, list_id: preservedList.id })),
      { transaction }
    );
  }
  await MarketingPatientContactEvent.create({
    list_id: preservedList.id,
    event_type: 'mass_recipient_list_preserved',
    channel: preservedList.channel,
    payload: { source_campaign_id: plain.id, user_id: userId || null },
    occurred_at: new Date(),
  }, { transaction });
  return preservedList.id;
}

async function revalidateItemsForChannels(items, channels, transaction = null) {
  for (const item of items) {
    const patch = buildItemChannelEligibilityPatch(item, channels);
    if (patch && typeof item?.update === 'function') {
      await item.update(patch, { transaction });
    }
  }
  return items;
}

function buildItemsFromRows(rows, body, channels, { reusableAppend = false } = {}) {
  const columnMapping = inferColumnMapping(rows, body.column_mapping || {});
  const importMetadata = buildImportMetadata(body);
  const customFieldsSchema = withImportTrackingSchema(buildCustomFieldSchema(rows, columnMapping, body.custom_fields_schema || []));
  const nameFormat = normalizeNameFormat(body.name_format || body.nameFormat || 'auto');
  const seen = new Set();
  const items = [];

  for (const row of rows) {
    const fullName = readImportValue(row, columnMapping, 'name')
      || [readImportValue(row, columnMapping, 'first_name'), readImportValue(row, columnMapping, 'last_name')].filter(Boolean).join(' ');
    const nameInfo = splitFullName(fullName || 'Contacto importado', nameFormat);
    const importedPhone = normalizePhoneDigits(readImportValue(row, columnMapping, 'phone'));
    const phoneDigits = reusableAppend && !(importedPhone?.length >= 8) ? null : importedPhone;
    const phone = phoneDigits ? `+${phoneDigits}` : null;
    const importedEmail = readImportValue(row, columnMapping, 'email') || null;
    const email = reusableAppend && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(importedEmail || '') ? null : importedEmail;
    const importedClinic = readImportValue(row, columnMapping, 'clinic') || null;
    const customFields = buildCustomFields(row, columnMapping, customFieldsSchema);
    const importedCare = readImportedCareDate(row, columnMapping, body);
    const missing = reusableAppend
      ? (phoneDigits?.length >= 8 || email ? [] : ['teléfono o email'])
      : missingRequiredFields({ channels, name: nameInfo.name, phoneDigits, email });
    const dedupeKey = reusableAppend ? null : buildItemDedupeKeyForChannels({ channels, name: nameInfo.name, phoneDigits, email });
    let status = missing.length ? 'excluded_missing_required' : 'ready';
    let reason = missing.length ? `Faltan campos: ${missing.join(', ')}` : 'Contacto importado listo';
    let exclusionReason = missing.length ? 'missing_required' : null;
    if (!missing.length && dedupeKey && seen.has(dedupeKey)) {
      status = 'excluded_duplicate';
      reason = 'Duplicado dentro de la lista';
      exclusionReason = 'duplicado';
    }
    if (dedupeKey && status === 'ready') seen.add(dedupeKey);

    items.push({
      paciente_id: null,
      clinica_id: body.clinic_id || body.clinica_id || null,
      name: nameInfo.name,
      phone,
      email,
      treatment: null,
      treatment_id: null,
      last_visit_at: importedCare.status === 'valid' ? new Date(`${importedCare.date}T00:00:00.000Z`) : null,
      status,
      reason,
      exclusion_reason: exclusionReason,
      selected: status === 'ready',
      custom_fields: {
        nombre: nameInfo.firstName,
        apellido: nameInfo.lastName,
        apellidos: nameInfo.lastName,
        nombre_completo: nameInfo.fullName,
        ...customFields,
        import_care_date: {
          version: 1, status: importedCare.status,
          column: columnMapping.last_visit_at || null,
          raw: columnMapping.last_visit_at ? normalizeText(row[columnMapping.last_visit_at]).slice(0, 200) : null,
          format: body.import_date_format || 'dmy', excel_date_system: body.import_excel_date_system || '1900',
        },
        ...(importedCare.status === 'valid' ? { fecha_ultima_cita_asistida: importedCare.formatted } : {}),
        ...(importedClinic ? { clinica_importada: importedClinic, sede_importada: importedClinic } : {}),
        fecha_importacion: importMetadata.importedAtDate,
        fecha_importacion_texto: importMetadata.importedAtLabel,
        lote_importacion: importMetadata.importBatchId,
      },
      missing_variables: [],
      notes: null,
    });
  }

  return { items, columnMapping, customFieldsSchema, nameFormat, importMetadata };
}

function currentPatientsWhere(scope) {
  const clinicIds = Array.isArray(scope?.clinicIds) ? scope.clinicIds.filter(Number.isInteger) : [];
  if (!clinicIds.length) {
    throw Object.assign(new Error('Selecciona una clínica o grupo para consultar pacientes.'), { status: 400 });
  }
  return { clinica_id: { [Op.in]: clinicIds }, fecha_baja: null };
}

function currentPatientContact(patient) {
  const phoneDigits = normalizePhoneDigits(patient.telefono_movil);
  return {
    phone: phoneDigits?.length >= 8 ? patient.telefono_movil : null,
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeText(patient.email)) ? normalizeText(patient.email) : null,
  };
}

const WHATSAPP_AUDIENCE_COLUMNS = ['id', 'paciente_id', 'clinica_id', 'phone', 'email', 'name', 'status', 'selected',
  'dispatch_status', 'sent_at', 'provider_message_id', 'app_message_id', 'last_error_code', 'custom_fields', 'last_visit_at', 'treatment', 'channel_status'];

function usesCommercialWhatsappAudience(list, template = null) {
  return !isReviewRequestList(list) && resolveTemplateCommercialFromMetaCategory(template,
    list.criteria?.template_commercial === true || isCommercialTemplateUsage(list.criteria?.template_usage));
}

function assessCampaignWhatsapp(list, rows, scope, extra = {}) {
  return whatsappAudience.assess(db, rows, {
    clinicIds: list.clinic_ids?.length ? list.clinic_ids : scope.clinicIds,
    clinicId: getClinicIdForList(list, scope), externalConsent: list.criteria?.consent_acknowledged === true,
    ...extra,
  });
}

function whatsappCampaignStopped(list) {
  const dispatch = getDispatchConfig(list);
  return list.status === 'archived' || dispatch.cancel_requested === true
    || ['paused', 'pause_requested', 'cancel_requested', 'cancelled'].includes(dispatch.status);
}

async function assertStoredCampaignWhatsappAudience({ message, phone, clinicId }) {
  const metadata = message?.metadata;
  if (metadata?.source !== 'marketing_bulk_sends' || metadata.dispatch_context !== 'campaign' || metadata.test_send
    || metadata.kind !== 'mass_campaign_send') return false;
  const list = await MarketingPatientList.findByPk(metadata.list_id);
  const refuse = (code) => { throw Object.assign(new Error(whatsappAudience.labels[code] || 'La campaña de WhatsApp no puede enviar este mensaje.'),
    { code, statusCode: 409, retryable: false }); };
  if (!list || list.objective_id !== OBJECTIVE_ID || isReviewRequestList(list) || whatsappCampaignStopped(list)) {
    refuse('whatsapp_campaign_stopped');
  }
  const item = await MarketingPatientListItem.findOne({ where: { id: metadata.item_id, list_id: list.id }, raw: true,
    attributes: WHATSAPP_AUDIENCE_COLUMNS });
  const clinic = getClinicIdForList(list);
  if (!item || Number(item.clinica_id || clinic) !== Number(clinicId) || !item.selected || item.status !== 'ready'
    || whatsappAudience.mobile(item.phone) !== whatsappAudience.mobile(phone) || Number(item.app_message_id) !== Number(message.id)
    || item.provider_message_id || item.sent_at || item.dispatch_status !== 'queued') refuse('whatsapp_campaign_recipient_unverified');
  const audience = await assessCampaignWhatsapp(list, [item], { clinicIds: [clinicId] }, { clinicIds: [clinicId], inFlightId: Number(item.id) });
  if (audience.reasons.has(Number(item.id))) refuse(audience.reasons.get(Number(item.id)));
  return true;
}

async function previewCurrentPatientAudience(scope) {
  const where = currentPatientsWhere(scope);
  const rows = await Paciente.findAll({ where, attributes: ['id_paciente', 'clinica_id', 'telefono_movil', 'email'], raw: true });
  const counts = { total: rows.length, with_email: 0, with_phone: 0, with_contact: 0 };
  for (const row of rows) {
    const { email, phone } = currentPatientContact(row);
    if (email) counts.with_email++;
    if (phone) counts.with_phone++;
    if (email || phone) counts.with_contact++;
  }
  const contacts = rows.map(row => ({ id: row.id_paciente, paciente_id: row.id_paciente, clinica_id: row.clinica_id, phone: row.telefono_movil }));
  const { stats } = await assessCampaignWhatsapp({}, contacts, scope);
  return { ...counts, whatsapp: stats };
}

async function buildItemsFromCurrentPatients(scope, body, channels = normalizeChannels(body?.channels), transaction = null) {
  if (isReviewRequestBody(body)) {
    return buildItemsForReviewRequest(scope, body);
  }

  const where = currentPatientsWhere(scope);
  const filter = body.patient_contact_filter || 'all';
  if (!['all', 'email', 'phone'].includes(filter)) {
    throw Object.assign(new Error('La condición de contacto no es válida.'), { status: 400 });
  }
  const rows = await Paciente.findAll({
    where,
    attributes: ['id_paciente', 'clinica_id', 'nombre', 'apellidos', 'telefono_movil', 'email'],
    order: [['id_paciente', 'ASC']],
    raw: true,
    transaction,
    ...(body.limit != null ? { limit: Math.min(Math.max(Number(body.limit) || 500, 1), 2000) } : {}),
  });
  const isReusableList = normalizeMassSendRecordKind(body.record_kind || body.recordKind) === 'recipient_list';
  return rows.flatMap((patient) => {
    const { phone, email } = currentPatientContact(patient);
    if ((filter === 'phone' && !phone) || (filter === 'email' && !email)) return [];
    const name = [patient.nombre, patient.apellidos].filter(Boolean).join(' ').trim() || 'Paciente';
    const missing = isReusableList ? (phone || email ? [] : ['teléfono o email']) : missingRequiredFields({
      channels,
      name,
      phoneDigits: normalizePhoneDigits(phone),
      email: normalizeText(email),
    });
    return [{
      paciente_id: patient.id_paciente,
      clinica_id: patient.clinica_id || null,
      name,
      phone,
      email,
      treatment: null,
      treatment_id: null,
      last_visit_at: null,
      status: missing.length ? 'excluded_missing_required' : 'ready',
      reason: missing.length ? `Faltan campos: ${missing.join(', ')}` : 'Paciente actual incluido en la selección',
      exclusion_reason: missing.length ? 'missing_required' : null,
      selected: !missing.length,
      custom_fields: {},
      missing_variables: [],
    }];
  });
}

function isReviewRequestBody(body = {}) {
  const usage = normalizeTemplateUsage(body.template_usage || body.template_uso || body.uso || '');
  return body.review_request === true || usage === 'solicitud_resena';
}

function normalizeReviewRequestSource(value) {
  const normalized = normalizeText(value || '').toLowerCase();
  if (
    [
      'first_completed_or_completed_treatment',
      'automatic_after_care',
      'automatic_review_request',
      'primera_cita_o_tratamiento',
    ].includes(normalized)
  ) {
    return 'first_completed_or_completed_treatment';
  }
  if (['completed_treatment', 'completed_treatments', 'tratamiento_realizado', 'treatment_completed'].includes(normalized)) {
    return 'completed_treatment';
  }
  if (['first_completed_appointment', 'primera_cita_completada'].includes(normalized)) {
    return 'first_completed_appointment';
  }
  if (['manual_selection', 'manual', 'seleccion_manual'].includes(normalized)) {
    return 'manual_selection';
  }
  return 'completed_treatment';
}

function normalizeReviewThreshold(value) {
  const parsed = Number(value || 0);
  return [4, 5].includes(parsed) ? parsed : 5;
}

function parseReviewTreatmentIds(source = {}) {
  const raw = source.review_treatment_ids
    ?? source.reviewTreatmentIds
    ?? source.review_treatment_id
    ?? source.reviewTreatmentId
    ?? null;
  const values = Array.isArray(raw)
    ? raw
    : String(raw || '').split(',');
  return [...new Set(values
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value > 0))];
}

function parseReviewImportListId(source = {}) {
  const parsed = Number(source.review_import_list_id ?? source.reviewImportListId ?? 0);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseReviewClinicIds(source = {}) {
  const raw = source.review_group_clinic_ids
    ?? source.reviewGroupClinicIds
    ?? source.review_clinic_ids
    ?? source.reviewClinicIds
    ?? null;
  const values = Array.isArray(raw)
    ? raw
    : String(raw || '').split(',');
  return [...new Set(values
    .map((value) => Number(value))
      .filter((value) => Number.isInteger(value) && value > 0))];
}

function parseReviewExcludedPatientIds(source = {}) {
  const raw = source.excluded_review_patient_ids
    ?? source.excludedReviewPatientIds
    ?? source.review_excluded_patient_ids
    ?? source.reviewExcludedPatientIds
    ?? null;
  const values = Array.isArray(raw)
    ? raw
    : String(raw || '').split(',');
  return [...new Set(values
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value > 0))];
}

function parseReviewExclusionRules(source = {}) {
  let raw = source.review_exclusion_rules ?? source.reviewExclusionRules ?? {};
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch (_) {
      raw = {};
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    raw = {};
  }
  return {
    no_phone: raw.no_phone === true || String(raw.no_phone || '').toLowerCase() === 'true',
    no_treatment: raw.no_treatment === true || String(raw.no_treatment || '').toLowerCase() === 'true',
    no_visit_date: raw.no_visit_date === true || String(raw.no_visit_date || '').toLowerCase() === 'true',
    phone_prefixes: parseReviewExcludedPhonePrefixes(raw.phone_prefixes ?? raw.phonePrefixes ?? raw.review_excluded_phone_prefixes ?? raw.reviewExcludedPhonePrefixes),
  };
}

function parseReviewExcludedPhonePrefixes(raw) {
  const values = Array.isArray(raw) ? raw : String(raw || '').split(',');
  return [...new Set(values
    .map((value) => String(value || '').replace(/\D/g, ''))
    .map((value) => value.startsWith('00') ? value.slice(2) : value)
    .filter((value) => value.length >= 1 && value.length <= 4))];
}

function applyReviewClinicFilter(scope, source = {}) {
  const requestedClinicIds = parseReviewClinicIds(source);
  if (!requestedClinicIds.length || scope?.scope !== 'group') {
    return scope;
  }

  const allowedIds = new Set((scope?.clinicIds || []).filter(Number.isInteger));
  const selectedIds = requestedClinicIds.filter((clinicId) => allowedIds.has(clinicId));
  return {
    ...scope,
    clinicIds: selectedIds,
  };
}

function buildReviewRatingSummaryText(row = {}) {
  const rating = Number(row.rating || 0) || null;
  const privateReason = normalizeText(row.reason || '');
  const googleComment = normalizeText(row.google_review_comment || '');
  const googleMatched = row.google_review_matched === true || row.google_review_matched === 1;

  if (rating === 5) {
    if (googleComment) {
      return googleComment;
    }
    if (googleMatched) {
      return 'Valoración positiva sin comentario interno por ser 5/5. No han comentado en Google.';
    }
    return 'Valoración positiva sin comentario interno por ser 5/5. No han comentado en Google o no hemos podido relacionar su usuario con el de la reseña.';
  }

  return privateReason || 'Sin comentario interno.';
}

function buildReviewResponseHeatmaps(rows = []) {
  return require('../lib/review-response-heatmaps').buildReviewResponseHeatmaps(rows);
}

function buildGoogleRatingSummary(row = {}) {
  const totalReviews = Number(row.total_reviews || 0);
  const ratingSum = Number(row.rating_sum || 0);
  const averageRating = totalReviews > 0
    ? Number((ratingSum / totalReviews).toFixed(2))
    : 0;
  const fiveStarReviews = Number(row.five_star_reviews || 0);
  const targetAverage = 4.95; // Umbral para que una media con un decimal pueda mostrarse como 5,0.
  let neededFiveStarReviews = totalReviews > 0 ? 1 : 1;

  if (totalReviews > 0 && averageRating >= targetAverage) {
    neededFiveStarReviews = 0;
  } else if (totalReviews > 0) {
    neededFiveStarReviews = Math.max(1, Math.ceil(((targetAverage * totalReviews) - ratingSum) / (5 - targetAverage)));
  }

  return {
    total_reviews: totalReviews,
    five_star_reviews: fiveStarReviews,
    average_rating: averageRating,
    rating_sum: ratingSum,
    target_average: targetAverage,
    needed_five_star_reviews_for_5: neededFiveStarReviews,
    rating_targets: buildGoogleRatingTargets(totalReviews, ratingSum, averageRating),
  };
}

function calculateFiveStarReviewsNeeded(totalReviews, ratingSum, targetAverage) {
  if (!totalReviews || targetAverage <= 0 || targetAverage >= 5) return 0;
  if ((ratingSum / totalReviews) >= targetAverage) return 0;
  return Math.max(1, Math.ceil(((targetAverage * totalReviews) - ratingSum) / (5 - targetAverage)));
}

function buildGoogleRatingTargets(totalReviews, ratingSum, averageRating) {
  if (!totalReviews) return [];

  const targets = [];
  const currentRounded = Math.round(averageRating * 10) / 10;
  const firstVisibleTarget = Math.min(4.9, Math.max(0.1, (Math.floor(currentRounded * 10) + 1) / 10));
  const candidateVisibleTargets = [
    firstVisibleTarget,
    Math.min(4.9, firstVisibleTarget + 0.1),
    5,
  ];

  for (const visibleTarget of candidateVisibleTargets) {
    const roundedVisibleTarget = Number(visibleTarget.toFixed(1));
    if (targets.some((target) => target.visible_average === roundedVisibleTarget)) {
      continue;
    }
    const threshold = roundedVisibleTarget >= 5
      ? 4.95
      : Math.max(0, roundedVisibleTarget - 0.05);
    targets.push({
      visible_average: roundedVisibleTarget,
      target_average: Number(threshold.toFixed(2)),
      needed_five_star_reviews: calculateFiveStarReviewsNeeded(totalReviews, ratingSum, threshold),
    });
  }

  return targets;
}

function isReviewRequestList(list) {
  const criteria = asPlainObject(list?.criteria);
  const flag = criteria.review_request;
  return flag === true || flag === 1 || ['true', '1'].includes(String(flag || '').toLowerCase())
    || isReviewTemplateUsage(criteria.template_usage)
    || [criteria.dispatch, criteria.dispatch_config].some(value => {
      const dispatch = asPlainObject(value);
      return ['review_request', 'reviews', 'solicitud_resena', 'resenas'].includes(normalizeKey(dispatch.context || dispatch.dispatch_context));
    });
}

function reviewOffersGift(list) {
  return ['true', '1'].includes(String(list?.criteria?.review_gift_enabled || '').toLowerCase());
}

/** Reseñas are a non-operational clinic purpose, regardless of channel or patient origin.
 * Re-read persisted recipient/list scope: a group sender or caller clinic is not
 * authority to release another clinic's recipient. No patient or clinical DML. */
async function assertReviewRequestCommunicationAllowed({ list, item = null, conversation = null,
  forceReview = false, templateName = null, channel = null, deliveryClinicId = null, triggerMessage = null,
  whatsappTemplateId = null, whatsappRecipient = null, whatsappWabaId = null, whatsappOriginMessageId = null } = {}) {
  const eligibility = require('../lib/whatsappAppointmentEligibility');
  const storedList = list?.id ? await MarketingPatientList.findByPk(list.id, {
    attributes: ['id', 'criteria', 'template_snapshot', 'scope_type', 'clinica_id', 'clinic_ids', 'grupo_clinica_id', 'created_by'],
  }) : null;
  const review = forceReview || isReviewRequestList(storedList) || isReviewRequestList(list)
    || eligibility.nonOperationalClinicCommunication({ templateName }) === true;
  if (!review) return { review: false, clinicId: null };
  const deniedScope = () => { throw Object.assign(new Error('review_communication_scope_unverified'), {
    code: 'review_communication_scope_unverified', reason: 'review_communication_scope_unverified',
    retryable: false, statusCode: 403, status: 403,
  }); };
  if (!storedList) deniedScope();
  const bound = item?.id ? await MarketingPatientListItem.findOne({
    where: { id: item.id, list_id: storedList.id },
    attributes: ['id', 'list_id', 'clinica_id', 'paciente_id', 'phone', 'custom_fields', 'status', 'selected', 'dispatch_status',
      'opt_out_at', 'exclusion_reason'],
  }) : null;
  if (item?.id && !bound) deniedScope();
  require('../lib/review-attribution-hold').assertReviewAttributionClear(bound);
  const positive = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
  const listIds = [...new Set([storedList.clinica_id, ...(Array.isArray(storedList.clinic_ids) ? storedList.clinic_ids : [])]
    .map(positive).filter(Boolean))];
  let careItems = bound ? [bound] : [];
  if (bound?.status === 'test_sample' && Number(storedList.criteria?.review_care_version) === 1) {
    // The sample is deliberately not a patient and has no clinical snapshot.
    // Revalidate the original selected patient, using only persisted test bindings.
    // Never accept a caller-supplied sample/source as an alternative to clinical evidence.
    const fields = asPlainObject(bound.custom_fields);
    const readTestMessage = id => Message.findByPk(id, {
      attributes: ['id', 'conversation_id', 'direction', 'metadata'],
    });
    let testMessage = triggerMessage?.id ? await readTestMessage(triggerMessage.id) : null;
    const matchesSample = message => isBulkSendTestMessage(message) && message.direction === 'outbound'
      && Number(message.conversation_id) === Number(conversation?.id)
      && Number(message.metadata?.list_id) === Number(storedList.id)
      && Number(message.metadata?.item_id) === Number(bound.id);
    if (!matchesSample(testMessage) || !conversation?.id || bound.paciente_id != null
      || Number(bound.selected) !== 0 || bound.dispatch_status !== 'test_only' || fields.test_sample !== true) deniedScope();
    const recipient = whatsappService.normalizePhoneNumber(testMessage.metadata.recipient || '');
    if (testMessage.metadata.kind !== 'mass_campaign_test') {
      const initialId = positive(testMessage.metadata.trigger_message_id);
      testMessage = initialId ? await readTestMessage(initialId) : null;
    }
    if (!matchesSample(testMessage) || testMessage.metadata.kind !== 'mass_campaign_test' || !recipient
      || whatsappService.normalizePhoneNumber(testMessage.metadata.recipient || '') !== recipient
      || !/^[a-f0-9]{64}$/.test(fields.review_test_render_fingerprint || '')
      || testMessage.metadata.review_test_render_fingerprint !== fields.review_test_render_fingerprint) deniedScope();
    const sourceId = positive(fields.review_test_source_item_id);
    if (positive(testMessage.metadata.review_test_source_item_id) !== sourceId) deniedScope();
    if (fields.review_test_data_mode === 'selected_recipient' && sourceId) {
      const source = await MarketingPatientListItem.findOne({
        where: { id: sourceId, list_id: storedList.id },
        attributes: ['id', 'list_id', 'clinica_id', 'paciente_id', 'custom_fields', 'status'],
      });
      if (!source || !positive(source.paciente_id) || source.status === 'test_sample'
        || Number(source.clinica_id) !== Number(bound.clinica_id)) deniedScope();
      careItems = [source];
    } else if (fields.review_test_data_mode === 'explicit_example' && !sourceId) {
      // No patient data was selected. The guard still checks the campaign creator/clinic.
      careItems = [];
    } else deniedScope();
  }
  for (const careItem of careItems) require('../lib/review-attribution-hold').assertReviewAttributionClear(careItem);
  await guardReviewCare({ clinicIds: listIds }, storedList, careItems, { background: true, checkHold: true });
  const multi = ['group', 'multi'].includes(String(storedList.scope_type || '').toLowerCase()) || listIds.length > 1;
  const clinicId = positive(bound?.clinica_id) || (!multi && listIds.length === 1 ? listIds[0] : null);
  const assertClinic = id => eligibility.assertClinicNonOperationalAllowed(id, {
    metadata: { communication_purpose: 'review_request', channel },
  });
  // Check all certain actual bindings before rejecting an ambiguous scope.
  // Never choose the group's first clinic when the recipient has none.
  if (clinicId) assertClinic(clinicId);
  if (!multi && positive(storedList.clinica_id)) assertClinic(Number(storedList.clinica_id));
  if (!clinicId || multi && !positive(bound?.clinica_id)
    || listIds.length && !listIds.includes(clinicId)) deniedScope();
  if (deliveryClinicId != null) {
    assertClinic(Number(deliveryClinicId));
    if (positive(deliveryClinicId) !== clinicId) deniedScope();
  }
  const currentConversation = conversation?.id
    ? await Conversation.findByPk(conversation.id, { attributes: ['id', 'clinic_id', 'patient_id'] }) : null;
  if (conversation?.id) {
    if (!currentConversation) deniedScope();
    assertClinic(Number(currentConversation.clinic_id));
    if (Number(currentConversation.clinic_id) !== clinicId) deniedScope();
  }
  if (whatsappTemplateId == null && whatsappOriginMessageId == null) return { review: true, clinicId };
  const phone = normalizePhoneDigits(whatsappRecipient);
  const eligible = isReviewRequestList(storedList) && !!bound?.paciente_id
    && !!bound.selected && bound.status === 'ready' && !bound.opt_out_at && !bound.exclusion_reason
    && !!phone && phone === normalizePhoneDigits(bound.phone)
    && (!currentConversation || Number(currentConversation.patient_id) === Number(bound.paciente_id))
    && !reviewOffersGift(storedList);
  if (!eligible) return { review: true, clinicId, verifiedWhatsappReview: false };
  if (whatsappOriginMessageId != null) {
    const origin = await Message.findByPk(whatsappOriginMessageId, {
      attributes: ['conversation_id', 'direction', 'status', 'metadata'],
    });
    const metadata = asPlainObject(origin?.metadata);
    const accepted = ['sent', 'delivered', 'read'].includes(origin?.status)
      || (origin?.status === 'pending' && metadata.provider_acceptance_status === 'accepted');
    const sameReview = !!currentConversation && Number(origin?.conversation_id) === Number(currentConversation.id)
      && origin.direction === 'outbound' && accepted
      && metadata.source === 'marketing_bulk_sends' && !isBulkSendTestMessage(origin)
      && (isReviewRatingTriggerMessage(origin) || metadata.kind === 'review_private_feedback_request')
      && Number(metadata.list_id) === Number(storedList.id) && Number(metadata.item_id) === Number(bound.id)
      && phone === normalizePhoneDigits(metadata.recipient) && !!metadata.wamid;
    return { review: true, clinicId, verifiedWhatsappReview: sameReview };
  }
  const expectedTemplateId = getListWhatsappTemplateId(storedList);
  if (Number(whatsappTemplateId) === expectedTemplateId) return { review: true, clinicId, verifiedWhatsappReview: true };
  // Group sends can use the approved counterpart from the recipient's WABA.
  const expected = multi && whatsappWabaId && expectedTemplateId ? await WhatsappTemplate.findByPk(expectedTemplateId) : null;
  const counterpart = expected && await resolveWhatsappTemplateForClinic(expected, clinicId, { wabaId: whatsappWabaId });
  return { review: true, clinicId, verifiedWhatsappReview: Number(whatsappTemplateId) === Number(counterpart?.id) };
}

function getWhatsappRoutingPurposeForList(list) {
  return isReviewRequestList(list) ? 'review_requests' : 'bulk_campaigns';
}

function getRequestedWhatsappSenderOriginId(body = {}, list = null) {
  const criteria = asPlainObject(list?.criteria);
  const dispatch = asPlainObject(criteria.dispatch);
  const parsed = Number(
    body.sender_origin_id
    || body.whatsapp_sender_origin_id
    || body.senderOriginId
    || dispatch.sender_origin_id
    || criteria.sender_origin_id
    || 0
  );
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function buildWhatsappSenderSnapshot(config = null) {
  if (!config?.originId) return null;
  return {
    origin_id: Number(config.originId),
    phone_number_id: config.phoneNumberId || null,
    waba_id: config.wabaId || null,
    role: resolveWhatsappChannelRole(config) || null,
    label: config.originLabel || null,
  };
}

async function resolveWhatsappClinicConfigForList(list, clinicId, body = {}, { diagnostic = false } = {}) {
  const safeClinicId = Number(clinicId || 0);
  if (!safeClinicId) return null;
  const originId = getRequestedWhatsappSenderOriginId(body, list);
  if (!originId) {
    return whatsappService.getClinicConfig(safeClinicId, {
      purpose: getWhatsappRoutingPurposeForList(list),
    });
  }

  const [clinic, asset, bindings] = await Promise.all([
    Clinica.findByPk(safeClinicId, { attributes: ['id_clinica', 'grupoClinicaId'], raw: true }),
    ClinicMetaAsset.findOne({
      where: { id: originId, assetType: 'whatsapp_phone_number' },
      raw: true,
    }),
    whatsappChannelBindingsService.listClinicBindings(safeClinicId),
  ]);
  const belongsToClinic = asset?.assignmentScope === 'clinic' && Number(asset.clinicaId) === safeClinicId;
  const belongsToGroup = asset?.assignmentScope === 'group'
    && Number(asset.grupoClinicaId) === Number(clinic?.grupoClinicaId || 0);
  if (!clinic || !asset || (!belongsToClinic && !belongsToGroup)) {
    const error = new Error('El remitente de WhatsApp elegido no pertenece a esta clínica.');
    error.code = 'whatsapp_sender_outside_clinic_scope';
    error.status = 409;
    throw error;
  }

  const binding = bindings.find((item) => Number(item.asset_id) === originId) || null;
  const effectiveAsset = binding
    ? whatsappChannelBindingsService.applyBindingToAsset(asset, binding)
    : asset;
  const routing = resolveWhatsappRouting(effectiveAsset);
  const purpose = getWhatsappRoutingPurposeForList(list);
  if (!diagnostic && routing.role === 'secondary' && !routing.purposes.includes(purpose)) {
    const error = new Error('El WhatsApp secundario elegido no está habilitado para este tipo de envío.');
    error.code = 'whatsapp_sender_purpose_not_allowed';
    error.status = 409;
    throw error;
  }

  const config = await whatsappService.getConfigByAssetId(originId, { clinicId: safeClinicId });
  if (!config) {
    const error = new Error('El remitente de WhatsApp elegido no está disponible.');
    error.code = 'whatsapp_sender_unavailable';
    error.status = 409;
    throw error;
  }
  if (diagnostic && (!config.authorizedBroker?.sendEnabled || asset.additionalData?.routing_disabled
    || require('../lib/whatsappManualDisconnect').current(asset, config.authorizedBroker)
    || config.phoneNumberId !== list.criteria.phone_number_id || config.wabaId !== list.criteria.waba_id
    || (asset.whatsappAuthorizationId || null) !== list.criteria.authorization_id)) {
    throw Object.assign(new Error('payment_test_binding_changed'), { code: 'payment_test_binding_changed', status: 409 });
  }
  return {
    ...config,
    clinicId: safeClinicId,
    clinicaId: safeClinicId,
    whatsapp_channel_role: routing.role,
    routingPurpose: diagnostic ? null : purpose,
    originLabel: asset.waVerifiedName || asset.metaAssetName || config.originLabel || null,
  };
}

function isWhatsappRoutingConfigAvailable(config) {
  return require('../lib/whatsapp-channel-role').isWhatsappRoutingConfigAvailable(config);
}

function normalizeCampaignListContext(value) {
  const key = normalizeKey(value || '');
  if (['review', 'reviews', 'review_request', 'resena', 'resenas', 'solicitud_resena'].includes(key)) {
    return 'reviews';
  }
  if (['mass', 'mass_sends', 'bulk_sends', 'envios_masivos', 'envios'].includes(key)) {
    return 'mass_sends';
  }
  return 'all';
}

function buildReviewCampaignSqlCondition() {
  const jsonValue = (path) => `COALESCE(JSON_UNQUOTE(JSON_EXTRACT(criteria, '${path}')), '')`;
  return `(
    ${jsonValue('$.review_request')} IN ('true', '1')
    OR ${jsonValue('$.template_usage')} IN ('solicitud_resena', 'resena', 'review_request', 'reviews')
    OR ${jsonValue('$.dispatch.context')} IN ('review_request', 'reviews', 'solicitud_resena', 'resenas')
    OR ${jsonValue('$.dispatch.dispatch_context')} IN ('review_request', 'reviews', 'solicitud_resena', 'resenas')
    OR ${jsonValue('$.dispatch_config.context')} IN ('review_request', 'reviews', 'solicitud_resena', 'resenas')
    OR ${jsonValue('$.dispatch_config.dispatch_context')} IN ('review_request', 'reviews', 'solicitud_resena', 'resenas')
  )`;
}

function contextToCampaignWhere(context) {
  const normalized = normalizeCampaignListContext(context);
  if (normalized === 'all') return {};
  const reviewCondition = buildReviewCampaignSqlCondition();
  return normalized === 'reviews'
    ? { [Op.and]: [Sequelize.literal(reviewCondition)] }
    : { [Op.and]: [Sequelize.literal(`NOT ${reviewCondition}`)] };
}

function campaignCollectionPagination(options) {
  if (!['page', 'page_size', 'record_kind'].some(key => options[key] !== undefined)) return null;
  const invalid = () => Object.assign(new Error('Paginación inválida: usa context=mass_sends, record_kind=campaign|recipient_list, page positivo y page_size=10|25|50.'), {
    status: 400, code: 'bulk_send_pagination_invalid',
  });
  if (normalizeCampaignListContext(options.context) !== 'mass_sends'
    || !['campaign', 'recipient_list'].includes(options.record_kind)) throw invalid();
  const integer = (value, fallback) => {
    if (value === undefined) return fallback;
    if ((typeof value !== 'string' && typeof value !== 'number') || !/^[1-9]\d*$/.test(String(value))) throw invalid();
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) throw invalid();
    return parsed;
  };
  const page = integer(options.page, 1);
  const pageSize = integer(options.page_size, 10);
  const offset = (page - 1) * pageSize;
  if (![10, 25, 50].includes(pageSize) || !Number.isSafeInteger(offset) || offset > 2147483647) throw invalid();
  return { page, page_size: pageSize, offset, record_kind: options.record_kind };
}

function campaignCollectionWhere(recordKind) {
  // Older records have no kind and are intentionally shown in both collections.
  // JSON null must behave like a missing value, rather than the text "null".
  const kind = `LOWER(CASE WHEN JSON_TYPE(JSON_EXTRACT(criteria, '$.record_kind')) = 'NULL'
    THEN '' ELSE COALESCE(JSON_UNQUOTE(JSON_EXTRACT(criteria, '$.record_kind')), '') END)`;
  return Sequelize.literal(recordKind === 'recipient_list'
    ? `${kind} IN ('recipient_list', '')`
    : `${kind} <> 'recipient_list'`);
}

function cleanReviewInlineFeedbackReason(value) {
  return normalizeText(value || '')
    .replace(/^[\s.,;:!¡¿?\-–—]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function getReviewRatingCandidateTextsFromInboundMessage(message) {
  const metadata = asPlainObject(message?.metadata);
  return [
    message?.content,
    metadata?.button?.text,
    metadata?.text?.body,
    metadata?.button_reply?.title,
    metadata?.interactive?.button_reply?.title,
    metadata?.interactive?.list_reply?.title,
    metadata?.raw?.button?.text,
    metadata?.raw?.text?.body,
    metadata?.raw?.interactive?.button_reply?.title,
    metadata?.raw?.interactive?.list_reply?.title,
    metadata?.payload?.button?.text,
    metadata?.payload?.text?.body,
    metadata?.payload?.interactive?.button_reply?.title,
  ]
    .map((value) => normalizeText(value))
    .filter(Boolean);
}

function extractReviewRatingDetailsFromInboundMessage(message) {
  const candidates = getReviewRatingCandidateTextsFromInboundMessage(message);

  for (const candidate of candidates) {
    const starCount = (candidate.match(/[⭐★]/g) || []).length;
    if (starCount >= 1 && starCount <= 5 && !/[0-9]/.test(candidate)) {
      return { rating: starCount, reason: '', source_text: candidate, source: 'rule_stars' };
    }

    const explicitMatch = candidate.match(/(?:^|[^\d])([1-5])\s*(?:\/\s*5|de\s*5|estrellas?|stars?|⭐|★)(?:$|[^\d])/i);
    if (explicitMatch) {
      const rating = Number(explicitMatch[1]);
      if (rating >= 1 && rating <= 5) {
        return {
          rating,
          reason: cleanReviewInlineFeedbackReason(candidate.slice(explicitMatch.index + explicitMatch[0].length)),
          source_text: candidate,
          source: 'rule_explicit',
        };
      }
    }

    const contextualMatch = candidate.match(/(?:^|[^\d])(?:os\s+)?(?:doy|damos|pongo|ponemos|valoro|valoramos|puntuo|puntúo|califico|calificamos|mi\s+nota\s+es|nota|valoracion|valoración|experiencia)\s+(?:con\s+|un\s+|una\s+|de\s+)?([1-5])(?:$|[^\d])/i);
    if (contextualMatch) {
      const rating = Number(contextualMatch[1]);
      if (rating >= 1 && rating <= 5) {
        return {
          rating,
          reason: cleanReviewInlineFeedbackReason(candidate.slice(contextualMatch.index + contextualMatch[0].length)),
          source_text: candidate,
          source: 'rule_contextual',
        };
      }
    }

    if (candidate.length <= 40) {
      const compactMatch = candidate.match(/(?:^|[^\d])([1-5])(?:$|[^\d])/i);
      if (compactMatch) {
        const rating = Number(compactMatch[1]);
        if (rating >= 1 && rating <= 5) {
          return {
            rating,
            reason: cleanReviewInlineFeedbackReason(candidate.slice(compactMatch.index + compactMatch[0].length)),
            source_text: candidate,
            source: 'rule_compact',
          };
        }
      }
    }
  }

  return { rating: null, reason: '', source_text: '', source: 'rule_none' };
}

function extractReviewRatingFromInboundMessage(message) {
  return extractReviewRatingDetailsFromInboundMessage(message).rating || null;
}

function looksLikePotentialReviewRatingResponse(message) {
  const text = getReviewRatingCandidateTextsFromInboundMessage(message).join(' ').toLowerCase();
  if (!text) return false;
  if (/[⭐★]/.test(text)) return true;
  if (/(?:os\s+)?(?:doy|damos|pongo|ponemos|valoro|valoramos|puntuo|puntúo|califico|calificamos)\s+(?:con\s+|un\s+|una\s+|de\s+)?[1-5]/i.test(text)) return true;
  if (/(?:mi\s+nota\s+es|nota|valoraci[oó]n|experiencia)\s+(?:de\s+|un\s+|una\s+)?[1-5]/i.test(text)) return true;
  return false;
}

function buildReviewRatingInferencePayload(details = {}) {
  const source = normalizeText(details.source || '');
  const payload = source ? { inference_source: source } : {};
  if (details.confidence !== undefined && details.confidence !== null) {
    payload.inference_confidence = Number(details.confidence);
  }
  if (details.model) {
    payload.inference_model = normalizeText(details.model);
  }
  return payload;
}

async function findExistingReviewRatingEvent(listId, itemId, options = {}) {
  const events = await MarketingPatientContactEvent.findAll({
    where: {
      list_id: listId,
      item_id: itemId,
      event_type: { [Op.in]: REVIEW_RATING_EVENT_TYPES },
    },
    order: [['occurred_at', 'DESC']],
    limit: options.sameTriggerOnly ? 25 : 1,
  });

  if (options.sameTriggerOnly) {
    const triggerMessageId = Number(options.triggerMessageId || 0);
    return events.find((event) => Number(event.payload?.trigger_message_id || 0) === triggerMessageId) || null;
  }

  return events[0] || null;
}

function classifyReviewRatingChange(previousRating, nextRating) {
  const previous = Number(previousRating || 0);
  const next = Number(nextRating || 0);
  if (!previous || !next || previous === next) return { action: 'ignore', reason: 'same_or_invalid_rating' };
  if (previous < 5) return { action: 'ignore', reason: 'previous_low_rating_locked' };
  if (previous >= 5 && next < 5) return { action: 'downgrade_to_private_feedback', reason: 'positive_then_low_rating' };
  return { action: 'ignore', reason: 'rating_change_not_actionable' };
}

async function createIgnoredReviewRatingEvent({ list, item, inboundMessage, triggerMessage, previousRating, rating, reason, occurredAt }) {
  await MarketingPatientContactEvent.create({
    list_id: list.id,
    item_id: item.id,
    paciente_id: item.paciente_id || null,
    event_type: 'review_rating_ignored',
    channel: 'whatsapp',
    payload: {
      previous_rating: previousRating || null,
      rating,
      reason,
      inbound_message_id: inboundMessage?.id || null,
      trigger_message_id: triggerMessage?.id || null,
      content_preview: normalizeText(inboundMessage?.content).slice(0, 300),
    },
    occurred_at: occurredAt || new Date(),
  });
}

function isReviewRatingTriggerMessage(triggerMessage) {
  const metadata = asPlainObject(triggerMessage?.metadata);
  const kind = normalizeKey(metadata.kind);
  if (kind === 'review_google_link_followup' || kind === 'review_private_feedback_request') return false;
  if (kind === 'review_request_reminder') return true;
  if ((kind === 'mass_campaign_test' || kind === 'mass_campaign_send') && isReviewTemplateUsage(metadata.template_usage)) {
    return true;
  }
  return normalizeKey(metadata.dispatch_context) === 'review_request' && isReviewTemplateUsage(metadata.template_usage);
}

function isBulkSendTestMessage(message) {
  const metadata = asPlainObject(message?.metadata);
  return metadata.source === 'marketing_bulk_sends'
    && (normalizeKey(metadata.kind) === 'mass_campaign_test' || metadata.test_send === true);
}

function shouldScheduleReviewReminder({ message, list, mappedStatus }) {
  const metadata = asPlainObject(message?.metadata);
  return mappedStatus === 'sent'
    && !!list
    && isReviewRequestList(list)
    && isReviewRatingTriggerMessage(message)
    && !isBulkSendTestMessage(message)
    && normalizeDispatchContext(metadata.dispatch_context) !== 'review_reminder';
}

async function storeReviewPrivateFeedbackEvent({ list, item, inboundMessage, triggerMessage, occurredAt, rating, content, source = 'private_feedback_reply' }) {
  const normalizedContent = normalizeText(content);
  if (!isReviewRequestList(list) || !normalizedContent) return { applied: false, reason: 'not_review_feedback' };

  const inboundMessageId = Number(inboundMessage?.id || 0);
  const eventType = isBulkSendTestMessage(triggerMessage) ? 'review_test_private_feedback_received' : 'review_private_feedback_received';
  const recentFeedback = await MarketingPatientContactEvent.findAll({
    where: {
      list_id: list.id,
      item_id: item.id,
      event_type: eventType,
    },
    order: [['occurred_at', 'DESC']],
    limit: 25,
  });
  const alreadyStored = inboundMessageId
    ? recentFeedback.find((event) => Number(event.payload?.inbound_message_id || 0) === inboundMessageId)
    : null;
  if (alreadyStored) return { applied: false, reason: 'already_feedback_received' };

  await MarketingPatientContactEvent.create({
    list_id: list.id,
    item_id: item.id,
    paciente_id: isBulkSendTestMessage(triggerMessage) ? null : item.paciente_id || null,
    event_type: eventType,
    channel: 'whatsapp',
    payload: {
      inbound_message_id: inboundMessage?.id || null,
      trigger_message_id: triggerMessage?.id || null,
      rating: Number(rating || 0) || null,
      content: normalizedContent,
      source,
    },
    occurred_at: occurredAt,
  });
  return { applied: true };
}

async function materializeReviewPrivateFeedback({ list, item, inboundMessage, triggerMessage, occurredAt }) {
  const triggerMetadata = asPlainObject(triggerMessage?.metadata);
  if (!isReviewRequestList(list) || triggerMetadata.kind !== 'review_private_feedback_request') {
    return { applied: false };
  }
  const content = normalizeText(inboundMessage.content);
  if (!content) return { applied: false };
  const rating = Number(triggerMetadata.review_rating || 0) || null;
  const inboundMessageId = Number(inboundMessage.id || 0);
  if (inboundMessageId) {
    const recentRatings = await MarketingPatientContactEvent.findAll({
      where: {
        list_id: list.id,
        item_id: item.id,
        event_type: { [Op.in]: REVIEW_RATING_EVENT_TYPES },
      },
      order: [['occurred_at', 'DESC']],
      limit: 25,
    });
    const sameInboundRating = recentRatings.find((event) => Number(event.payload?.inbound_message_id || 0) === inboundMessageId);
    if (sameInboundRating) {
      return { applied: false, reason: 'inbound_already_registered_as_rating' };
    }
  }

  return storeReviewPrivateFeedbackEvent({
    list,
    item,
    inboundMessage,
    triggerMessage,
    occurredAt,
    rating,
    content,
  });
}

function buildReviewPrivateFeedbackAckText(item) {
  const firstName = normalizeText(item?.name).split(/\s+/).filter(Boolean)[0] || '';
  return firstName
    ? `Gracias por contárnoslo, ${firstName}. Lo revisaremos con el equipo para mejorar.`
    : 'Gracias por contárnoslo. Lo revisaremos con el equipo para mejorar.';
}

async function sendReviewPrivateFeedbackAcknowledgement({ list, item, conversation, inboundMessage, triggerMessage, occurredAt }) {
  const triggerMetadata = asPlainObject(triggerMessage?.metadata);
  if (!isReviewRequestList(list) || triggerMetadata.kind !== 'review_private_feedback_request') {
    return { sent: false, reason: 'not_private_feedback_reply' };
  }
  const allowedScope = await assertReviewRequestCommunicationAllowed({ list, item, conversation, triggerMessage, forceReview: true, channel: 'whatsapp' });

  const isTestSend = isBulkSendTestMessage(triggerMessage);
  const ackEventType = isTestSend ? 'review_test_private_feedback_ack_sent' : 'review_private_feedback_ack_sent';
  const recentAck = await MarketingPatientContactEvent.findAll({
    where: {
      list_id: list.id,
      item_id: item.id,
      event_type: { [Op.in]: [ackEventType, ackEventType.replace(/_sent$/, '_pending')] },
    },
    order: [['occurred_at', 'DESC']],
    limit: 25,
  });
  const alreadySent = recentAck.find((event) => Number(event.payload?.inbound_message_id || 0) === Number(inboundMessage.id || 0));
  if (alreadySent) return { sent: false, reason: 'already_sent' };

  const recipient = whatsappService.normalizePhoneNumber(triggerMetadata.recipient || item.phone || '');
  if (!recipient) return { sent: false, reason: 'missing_recipient' };

  const clinicId = allowedScope.clinicId;
  const body = buildReviewPrivateFeedbackAckText(item);
  if (!isWithinWhatsappSessionWindow(occurredAt)) {
    await MarketingPatientContactEvent.create({
      list_id: list.id,
      item_id: item.id,
      paciente_id: isTestSend ? null : item.paciente_id || null,
      event_type: isTestSend ? 'review_test_private_feedback_ack_skipped' : 'review_private_feedback_ack_skipped',
      channel: 'whatsapp',
      payload: {
        status: 'skipped',
        reason: 'whatsapp_session_window_expired',
        inbound_message_id: inboundMessage.id,
        trigger_message_id: triggerMessage?.id || null,
        recipient,
        test_send: isTestSend,
      },
      occurred_at: new Date(),
    });
    return { sent: false, status: 'skipped', reason: 'whatsapp_session_window_expired' };
  }
  let appMessage = null;
  let providerMessageId = null;
  let status = 'sent';
  let errorPayload = null;
  let clinicConfig = null;

  try {
    await assertReviewRequestCommunicationAllowed({ list, item, conversation, triggerMessage, forceReview: true, channel: 'whatsapp' });
    clinicConfig = await whatsappService.getClinicConfig(clinicId, {
      purpose: getWhatsappRoutingPurposeForList(list),
    });
    if (!isWhatsappRoutingConfigAvailable(clinicConfig)) {
      throw new Error('whatsapp_config_missing_for_review_private_feedback_ack');
    }

    appMessage = await Message.create({
      conversation_id: conversation.id,
      sender_id: null,
      direction: 'outbound',
      content: body,
      message_type: 'text',
      status: 'pending',
      metadata: {
        kind: 'review_private_feedback_ack',
        source: 'marketing_bulk_sends',
        dispatch_context: 'review_request',
        list_id: list.id,
        item_id: item.id,
        objective_id: OBJECTIVE_ID,
        inbound_message_id: inboundMessage.id,
        trigger_message_id: triggerMessage?.id || null,
        recipient,
        test_send: isTestSend,
      },
      sent_at: new Date(),
    });
    emitQuickChatMessageCreated(conversation, appMessage);

    const response = await whatsappService.sendMessage({
      to: recipient,
      body,
      previewUrl: false,
      useTemplate: false,
      clinicConfig: { ...clinicConfig, clinicId },
      healthContext: { source: 'marketing_bulk_sends', messageId: appMessage.id },
    });
    providerMessageId = response?.messages?.[0]?.id || null;
    await appMessage.update({
      status: 'sent',
      metadata: {
        ...(appMessage.metadata || {}),
        wa_response: response || null,
        wamid: providerMessageId,
      },
      sent_at: new Date(),
    });
    emitQuickChatMessageUpdated(conversation, appMessage);
    await whatsappConnectionStatusService.clearDisconnectedAfterSuccess({
      clinicId,
      phoneId: clinicConfig.phoneNumberId || null,
      wabaId: clinicConfig.wabaId || null,
      messageId: appMessage.id,
      source: 'review_private_feedback_ack',
    }).catch(() => null);
  } catch (error) {
    if (require('../lib/whatsapp-dispatch-wait').deferred(error) && appMessage) {
      await MarketingPatientContactEvent.create({ list_id: list.id, item_id: item.id,
        paciente_id: isTestSend ? null : item.paciente_id || null,
        event_type: ackEventType.replace(/_sent$/, '_pending'), channel: 'whatsapp',
        payload: { status: 'waiting_transport', inbound_message_id: inboundMessage.id,
          app_message_id: appMessage.id, test_send: isTestSend }, occurred_at: new Date() });
      return { sent: false, deferred: true, status: 'waiting_transport', app_message_id: appMessage.id };
    }
    status = 'failed';
    errorPayload = extractProviderError(error);
    if (appMessage) {
      await appMessage.update({
        status: 'failed',
        metadata: {
          ...(appMessage.metadata || {}),
          error: errorPayload.raw || errorPayload.message,
        },
      }).catch(() => null);
      emitQuickChatMessageUpdated(conversation, appMessage);
    }
    await whatsappConnectionStatusService.markDisconnectedAfterProviderError({
      error: errorPayload?.raw || errorPayload,
      clinicId,
      phoneId: clinicConfig?.phoneNumberId || null,
      wabaId: clinicConfig?.wabaId || null,
      messageId: appMessage?.id || null,
      recipient,
      source: 'review_private_feedback_ack',
    }).catch(() => null);
  }

  await MarketingPatientContactEvent.create({
    list_id: list.id,
    item_id: item.id,
    paciente_id: isTestSend ? null : item.paciente_id || null,
    event_type: ackEventType,
    channel: 'whatsapp',
    payload: {
      status,
      inbound_message_id: inboundMessage.id,
      trigger_message_id: triggerMessage?.id || null,
      app_message_id: appMessage?.id || null,
      provider_message_id: providerMessageId,
      recipient,
      test_send: isTestSend,
      error: errorPayload || null,
    },
    occurred_at: occurredAt,
  });

  return { sent: status === 'sent', status };
}

function buildReviewTeamMentionFollowUpLine(teamMembersText) {
  const clean = normalizeText(teamMembersText || '').replace(/\s+/g, ' ');
  return clean
    ? `*Si mencionas a alguien del equipo en la reseña,* como a ${clean}, se lo haremos saber ¡Gracias!`
    : '*Si mencionas a alguien del equipo en la reseña* se lo haremos saber ¡Gracias!';
}

async function sendReviewRatingFollowUpOrStoreInlineFeedback({ list, item, conversation, rating, clinicId, triggerMessage, inboundMessage, occurredAt, inlineFeedbackReason }) {
  const reason = cleanReviewInlineFeedbackReason(inlineFeedbackReason);
  if (Number(rating || 0) > 0 && Number(rating || 0) < 5 && reason) {
    const feedback = await storeReviewPrivateFeedbackEvent({
      list,
      item,
      inboundMessage,
      triggerMessage,
      occurredAt,
      rating,
      content: reason,
      source: 'inline_rating_comment',
    });
    await MarketingPatientContactEvent.create({
      list_id: list.id,
      item_id: item.id,
      paciente_id: item.paciente_id || null,
      event_type: 'review_rating_followup_skipped',
      channel: 'whatsapp',
      payload: {
        status: 'skipped',
        reason: 'inline_private_feedback_received',
        kind: 'review_private_feedback_request',
        rating,
        trigger_message_id: triggerMessage?.id || null,
        inbound_message_id: inboundMessage?.id || null,
        feedback_stored: feedback.applied === true,
      },
      occurred_at: occurredAt,
    });
    return {
      sent: false,
      status: 'skipped',
      kind: 'review_private_feedback_request',
      reason: 'inline_private_feedback_received',
      feedback,
    };
  }

  return sendReviewRatingFollowUp({
    list,
    item,
    conversation,
    rating,
    clinicId,
    triggerMessage,
    occurredAt,
  });
}

async function sendReviewRatingFollowUp({ list, item, conversation, rating, clinicId, triggerMessage, occurredAt }) {
  if (!isReviewRequestList(list) || !rating) return { sent: false, reason: 'not_review_rating' };
  const allowedScope = await assertReviewRequestCommunicationAllowed({ list, item, conversation, triggerMessage, forceReview: true, channel: 'whatsapp' });
  clinicId = allowedScope.clinicId;

  const triggerMetadata = asPlainObject(triggerMessage?.metadata);
  const isTestSend = isBulkSendTestMessage(triggerMessage);
  const followUpEventType = isTestSend ? 'review_test_rating_followup_sent' : 'review_rating_followup_sent';
  const followUpRecipient = whatsappService.normalizePhoneNumber(
    isTestSend
      ? (triggerMetadata.recipient || item.phone || '')
      : (item.phone || triggerMetadata.recipient || '')
  );
  if (!followUpRecipient) return { sent: false, reason: 'missing_recipient' };

  const threshold = 5;
  const isPositive = rating >= threshold;
  const followUpKind = isPositive ? 'review_google_link_followup' : 'review_private_feedback_request';

  const existingFollowUp = await MarketingPatientContactEvent.findOne({
    where: {
      list_id: list.id,
      item_id: item.id,
      event_type: followUpEventType,
    },
    order: [['occurred_at', 'DESC']],
  });
  if (existingFollowUp) {
    const payload = existingFollowUp.payload || {};
    const existingKind = String(payload.kind || '').toLowerCase();
    let existingTriggerMessageId = Number(payload.trigger_message_id || 0);
    let existingRecipient = whatsappService.normalizePhoneNumber(payload.recipient || payload.to || payload.target_phone || '');

    if ((!existingRecipient || !existingTriggerMessageId) && payload.app_message_id) {
      const existingMessage = await Message.findByPk(payload.app_message_id).catch(() => null);
      const existingMetadata = asPlainObject(existingMessage?.metadata);
      existingTriggerMessageId = existingTriggerMessageId || Number(existingMetadata.trigger_message_id || 0);
      existingRecipient = whatsappService.normalizePhoneNumber(
        existingMetadata.recipient
          || existingMetadata.wa_response?.contacts?.[0]?.input
          || existingMetadata.wa_response?.contacts?.[0]?.wa_id
          || ''
      );
    }

    const currentTriggerMessageId = Number(triggerMessage?.id || 0);
    const sameRequestCycle = currentTriggerMessageId > 0 && existingTriggerMessageId === currentTriggerMessageId;
    const legacySameRecipientWithoutCycle = !currentTriggerMessageId && existingRecipient === followUpRecipient && !existingTriggerMessageId;
    if (existingKind === followUpKind && (sameRequestCycle || legacySameRecipientWithoutCycle)) {
      return { sent: false, reason: 'already_sent' };
    }
  }

  if (isTestSend && triggerMessage?.id) {
    // A process may stop after persisting/sending the message but before its
    // contact event. Its transport owns that message; never send a second one.
    const recordedMessage = await Message.findOne({
      where: {
        conversation_id: conversation.id, direction: 'outbound',
        'metadata.source': 'marketing_bulk_sends', 'metadata.kind': followUpKind,
        'metadata.list_id': Number(list.id), 'metadata.item_id': Number(item.id),
        'metadata.trigger_message_id': Number(triggerMessage.id), 'metadata.test_send': true,
      },
      order: [['id', 'DESC']],
    });
    if (recordedMessage) return { sent: false, reason: 'already_recorded', status: recordedMessage.status,
      app_message_id: recordedMessage.id };
  }

  const clinic = await loadClinicForTemplateVariables(clinicId);
  const criteria = asPlainObject(list.criteria);
  const googleReviewUrl = normalizeText(clinic?.url_dejar_resena || criteria?.link_tracking?.google_review_url || '');
  const rewardEnabled = criteria.review_gift_enabled === true || String(criteria.review_gift_enabled || '').toLowerCase() === 'true';
  const rewardDescription = normalizeText(criteria.review_gift_description || '');
  const reviewTeamMembersText = normalizeText(
    criteria.review_team_members_text
    || triggerMetadata.review_team_members_text
    || ''
  );
  const body = isPositive
    ? (googleReviewUrl
      ? (rewardEnabled
        ? `😊 Queremos obsequiarte con "${rewardDescription || 'un detalle'}" si la compartes en Google. Pincha aquí y se publicará, esto nos ayudará muchísimo porque todo el mundo podrá verla 👉 ${googleReviewUrl}. Tras hacerlo, escríbenos para que te indiquemos cómo tramitar tu regalo.\n\n${buildReviewTeamMentionFollowUpLine(reviewTeamMembersText)}`
        : require('../lib/review-google-link-copy').buildReviewGoogleLinkCopy({ url: googleReviewUrl,
          team: reviewTeamMembersText, locale: triggerMetadata.patient_language || triggerMetadata.selected_language || triggerMetadata.template_language || 'es' }))
      : 'Gracias por tu valoración. Hemos registrado tu opinión.')
    : 'Gracias por responder. ¿Nos ayudarías contándonos el motivo de esta valoración? Puedes escribirlo aquí mismo y lo revisaremos con el equipo.';
  if (!isWithinWhatsappSessionWindow(occurredAt)) {
    await MarketingPatientContactEvent.create({
      list_id: list.id,
      item_id: item.id,
      paciente_id: isTestSend ? null : item.paciente_id || null,
      event_type: isTestSend ? 'review_test_rating_followup_skipped' : 'review_rating_followup_skipped',
      channel: 'whatsapp',
      payload: {
        status: 'skipped',
        reason: 'whatsapp_session_window_expired',
        kind: followUpKind,
        rating,
        threshold,
        trigger_message_id: triggerMessage?.id || null,
        recipient: followUpRecipient,
        test_send: isTestSend,
        google_review_url_available: isPositive && !!googleReviewUrl,
      },
      occurred_at: new Date(),
    });
    return { sent: false, status: 'skipped', kind: followUpKind, reason: 'whatsapp_session_window_expired' };
  }
  let appMessage = null;
  let providerMessageId = null;
  let status = 'sent';
  let errorPayload = null;
  let reminderSender = null;

  try {
    await assertReviewRequestCommunicationAllowed({ list, item, conversation, triggerMessage, forceReview: true, channel: 'whatsapp' });
    const clinicConfig = await whatsappService.getClinicConfig(clinicId, {
      purpose: getWhatsappRoutingPurposeForList(list),
    });
    if (!isWhatsappRoutingConfigAvailable(clinicConfig)) {
      throw new Error('whatsapp_config_missing_for_review_followup');
    }
    reminderSender = { sender_origin_id: clinicConfig.originId, phoneNumberId: clinicConfig.phoneNumberId, wabaId: clinicConfig.wabaId };

    appMessage = await Message.create({
      conversation_id: conversation.id,
      sender_id: null,
      direction: 'outbound',
      content: body,
      message_type: 'text',
      status: 'pending',
      metadata: {
        kind: followUpKind,
        source: 'marketing_bulk_sends',
        dispatch_context: 'review_request',
        list_id: list.id,
        item_id: item.id,
        objective_id: OBJECTIVE_ID,
        review_rating: rating,
        review_threshold: threshold,
        review_gift_enabled: rewardEnabled,
        review_gift_description: rewardEnabled ? rewardDescription : null,
        review_team_members_text: reviewTeamMembersText || null,
        google_review_link_mode: isPositive && googleReviewUrl ? 'text_url' : null,
        ...(isPositive && googleReviewUrl && !isTestSend ? {
          google_publication_reminder_enabled: true, google_review_url: googleReviewUrl,
          recipient_patient_id: item.paciente_id || null, ...reminderSender,
        } : {}),
        trigger_message_id: triggerMessage?.id || null,
        recipient: followUpRecipient,
        test_send: isTestSend,
      },
      sent_at: new Date(),
    });
    emitQuickChatMessageCreated(conversation, appMessage);

    const response = await whatsappService.sendMessage({
      to: followUpRecipient,
      body,
      previewUrl: isPositive,
      useTemplate: false,
      clinicConfig: { ...clinicConfig, clinicId },
      healthContext: { source: 'marketing_bulk_sends', messageId: appMessage.id },
    });
    providerMessageId = response?.messages?.[0]?.id || null;
    await appMessage.update({
      status: 'sent',
      metadata: {
        ...(appMessage.metadata || {}),
        wa_response: response || null,
        wamid: providerMessageId,
      },
      sent_at: new Date(),
    });
    emitQuickChatMessageUpdated(conversation, appMessage);
  } catch (error) {
    if (require('../lib/whatsapp-dispatch-wait').deferred(error) && appMessage) {
      return { sent: false, deferred: true, status: 'waiting_transport', app_message_id: appMessage.id };
    }
    status = 'failed';
    errorPayload = extractProviderError(error);
    if (appMessage) {
      await appMessage.update({
        status: 'failed',
        metadata: {
          ...(appMessage.metadata || {}),
          error: errorPayload.raw || errorPayload.message,
        },
      }).catch(() => null);
      emitQuickChatMessageUpdated(conversation, appMessage);
    }
  }

  const followUpEvent = await MarketingPatientContactEvent.create({
    list_id: list.id,
    item_id: item.id,
    paciente_id: isTestSend ? null : item.paciente_id || null,
    event_type: followUpEventType,
    channel: 'whatsapp',
    payload: {
      status,
      kind: followUpKind,
      rating,
      threshold,
      trigger_message_id: triggerMessage?.id || null,
      recipient: followUpRecipient,
      test_send: isTestSend,
      google_review_url_sent: isPositive && !!googleReviewUrl,
      app_message_id: appMessage?.id || null,
      provider_message_id: providerMessageId,
      error: errorPayload || null,
      ...(status === 'sent' && isPositive && googleReviewUrl && !isTestSend ? {
        google_publication_reminder_enabled: true,
        google_link_sent_at: appMessage.sent_at.toISOString(),
        google_review_url: googleReviewUrl,
        clinic_id: clinicId,
        conversation_id: conversation.id,
        ...reminderSender,
      } : {}),
    },
    occurred_at: occurredAt,
  });

  if (followUpEvent?.payload?.google_publication_reminder_enabled) {
    try { await require('./googleReviewReminder.service').current().schedule(followUpEvent); }
    catch (error) {
      // The link was already accepted. Scheduling failure must not replay it.
      console.warn('[review reminder] Future follow-up not scheduled', { eventId: followUpEvent.id, code: error.code || error.name });
      await jobRequestsService.enqueueUniqueJobRequest({ type: 'whatsapp_authorized_dispatch_retry',
        payload: { message_id: appMessage.id, clinicId }, priority: 'normal', status: 'waiting',
        origin: 'review_google_reminder_registration', nextRunAt: new Date(Date.now() + 60000),
        maxAttempts: 4096, dedupeScope: `whatsapp-message:${appMessage.id}`,
      }).catch(() => console.warn('[review reminder] Registration recovery requires inspection', { eventId: followUpEvent.id }));
    }
  }

  return { sent: status === 'sent', status, kind: followUpKind };
}

function formatReviewDate(value) {
  return formatMarketingDate(value);
}

function parseReviewCandidateDate(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  const raw = normalizeText(value);
  if (!raw) return null;
  const spanish = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (spanish) {
    const year = Number(spanish[3].length === 2 ? `20${spanish[3]}` : spanish[3]);
    const month = Number(spanish[2]);
    const day = Number(spanish[1]);
    const hour = Number(spanish[4] || 0);
    const minute = Number(spanish[5] || 0);
    const parsed = new Date(year, month - 1, day, hour, minute, 0, 0);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return parseDate(raw);
}

function getReviewCandidateSortTimestamp(item) {
  if (careSnapshots.hasCareSnapshot(item)) {
    return Date.parse(`${careSnapshots.validateCareSnapshot(item).date}T00:00:00.000Z`);
  }
  const custom = asPlainObject(item?.custom_fields);
  const candidates = [
    item?.last_visit_at,
    item?.appointment_at,
    custom.fecha_fin_tratamiento,
    custom.fecha_fin_realizacion,
    custom.fecha_ultimo_tratamiento,
    custom.fecha_ultima_cita,
    custom.fecha_ultima_cita_asistida,
    custom.fecha_tratamiento,
    custom.fecha_cita,
    custom.fecha,
  ];
  for (const candidate of candidates) {
    const parsed = parseReviewCandidateDate(candidate);
    if (parsed) return parsed.getTime();
  }
  return 0;
}

function sortReviewRequestItemsByRecentCare(items = []) {
  return [...(Array.isArray(items) ? items : [])]
    .map((item, index) => ({ item, index, time: getReviewCandidateSortTimestamp(item) }))
    .sort((left, right) => (right.time - left.time) || (left.index - right.index))
    .map((entry) => entry.item);
}

function buildPatientDisplayName(patient) {
  return [patient?.nombre, patient?.apellidos].filter(Boolean).join(' ').trim() || 'Paciente';
}

async function resolveReviewBusinessLocationIdsForClinics(clinicIds = [], { withOwners = false } = {}) {
  const ids = new Set();
  const locationOwners = {}, clinicNames = {};
  await Promise.all((Array.isArray(clinicIds) ? clinicIds : []).map(async (clinicId) => {
    const safeClinicId = Number(clinicId || 0);
    if (!Number.isInteger(safeClinicId) || safeClinicId <= 0) return;
    try {
      const profile = await resolveClinicGoogleReviewProfile(safeClinicId);
      clinicNames[safeClinicId] = profile?.clinic?.nombre_clinica || `Clínica ${safeClinicId}`;
      const businessLocationId = Number(profile?.location?.id || profile?.links?.business_location_id || 0);
      if (Number.isInteger(businessLocationId) && businessLocationId > 0) {
        ids.add(businessLocationId);
        locationOwners[businessLocationId] = [...(locationOwners[businessLocationId] || []), safeClinicId];
      }
    } catch (error) {
      console.warn('[marketing-bulk-sends] No se pudo resolver la ficha Google de reseñas', {
        clinic_id: safeClinicId,
        error: error?.message || error,
      });
    }
  }));
  return withOwners ? { locationIds: Array.from(ids), locationOwners, clinicNames } : Array.from(ids);
}

function resolveReviewTreatmentLabel(appointment, source = 'manual_selection') {
  const rawCandidates = [
    appointment?.tratamiento?.nombre,
    appointment?.tratamiento_nombre,
    appointment?.treatment_name,
    appointment?.titulo,
    appointment?.motivo,
  ];
  for (const candidate of rawCandidates) {
    let value = normalizeText(candidate);
    if (!value) continue;
    value = value.replace(/^Hist[oó]rico:\s*/i, '').trim();
    if (!value || /^(visita|cita|atenci[oó]n recibida|importaci[oó]n de pacientes)/i.test(value)) {
      continue;
    }
    return value;
  }
  return source === 'completed_treatment' ? 'tratamiento realizado' : 'atención recibida';
}

async function getReviewRequestedPatientIds(scope) {
  return (await getReviewRequestHistory(scope)).patientIds;
}

async function getReviewRequestHistory(scope) {
  return readReviewRequestHistory({ clinicIds: scope?.clinicIds || [],
    query: (sql, replacements) => db.sequelize.query(sql, { replacements, type: QueryTypes.SELECT }) });
}

function excludePreviouslyRequestedReviews(items, history) {
  return items.map(item => hasPriorReviewRequest(history, item) ? {
    ...item, status: 'excluded_review_already_requested', selected: false, exclusion_reason: 'solicitud_previa',
    reason: 'Este contacto ya recibió o tiene preparada una solicitud de reseña.',
  } : item);
}

function mapReviewPatientItem({ patient, appointment = null, source = 'manual_selection' }) {
  const name = buildPatientDisplayName(patient);
  const appointmentDate = appointment?.inicio || appointment?.appointment_at || null;
  const formattedAppointmentDate = formatReviewDate(appointmentDate);
  const attendedAppointmentDate = require('../lib/status-catalog').hasAttendedAppointment(appointment)
    ? formattedAppointmentDate
    : '';
  const visitReference = formattedAppointmentDate
    ? `el pasado ${formattedAppointmentDate}`
    : 'en tu última atención';
  const treatment = resolveReviewTreatmentLabel(appointment, source);
  const clinicName = normalizeText(appointment?.clinica?.nombre_clinica || '');

  return {
    paciente_id: patient.id_paciente,
    clinica_id: appointment?.clinica_id || patient.clinica_id || null,
    name,
    phone: patient.telefono_movil || null,
    email: patient.email || null,
    treatment,
    treatment_id: appointment?.tratamiento_id || null,
    last_visit_at: attendedAppointmentDate ? appointmentDate : null,
    appointment_at: appointmentDate,
    treatment_completed: source === 'completed_treatment',
    status: 'ready',
    reason: source === 'manual_selection'
      ? 'Paciente disponible para solicitud manual de valoración.'
      : 'Paciente elegible: no tiene solicitud de valoración previa.',
    exclusion_reason: null,
    selected: true,
    custom_fields: {
      nombre: patient.nombre || name,
      apellido: patient.apellidos || '',
      apellidos: patient.apellidos || '',
      nombre_completo: name,
      tratamiento: treatment,
      fecha: formattedAppointmentDate,
      fecha_cita: formattedAppointmentDate,
      fecha_ultima_cita_asistida: attendedAppointmentDate,
      referencia_visita: visitReference,
      clinica: clinicName,
      nombre_clinica: clinicName,
    },
    missing_variables: [],
  };
}

function isImportedHistoricalAppointment(appointment) {
  const sourceSystem = normalizeText(appointment?.source_system || appointment?.sourceSystem || '').toLowerCase();
  const reason = normalizeText(appointment?.motivo || appointment?.reason || '');
  const title = normalizeText(appointment?.titulo || appointment?.title || '');
  return sourceSystem === 'cliniccloud'
    || reason === IMPORTED_HISTORICAL_APPOINTMENT_REASON
    || reason.startsWith('Importación de pacientes')
    || title.startsWith('Histórico:');
}

function getReviewRuleExclusionReason(item, rules = {}) {
  if (rules.no_phone && !normalizeText(item?.phone)) {
    return 'Sin teléfono móvil';
  }
  const phoneDigits = normalizePhoneDigits(item?.phone || '');
  const phonePrefixes = Array.isArray(rules.phone_prefixes) ? rules.phone_prefixes : [];
  const matchedPhonePrefix = phoneDigits
    ? phonePrefixes.find((prefix) => phoneDigits.startsWith(prefix))
    : null;
  if (matchedPhonePrefix) {
    return `Prefijo telefónico +${matchedPhonePrefix}`;
  }
  const treatment = normalizeText(item?.treatment || '').toLowerCase();
  if (
    rules.no_treatment
    && (!treatment || treatment === 'sin tratamiento asignado' || treatment === 'atención recibida' || treatment === 'atencion recibida')
  ) {
    return 'Sin tratamiento asociado';
  }
  if (rules.no_visit_date && !resolveLastAttendedAppointmentDate(item)) {
    return 'Sin fecha de atención';
  }
  return null;
}

function applyReviewRequestExclusions(items = [], source = {}) {
  const excludedPatientIds = new Set(parseReviewExcludedPatientIds(source));
  const rules = parseReviewExclusionRules(source);
  if (!excludedPatientIds.size && !rules.no_phone && !rules.no_treatment && !rules.no_visit_date && !rules.phone_prefixes?.length) {
    return items;
  }
  return (items || []).map((item) => {
    if (String(item?.status || '').startsWith('excluded')) {
      return item;
    }
    const patientId = Number(item?.paciente_id || item?.patient_id || 0);
    const manualExcluded = patientId && excludedPatientIds.has(patientId);
    const ruleReason = getReviewRuleExclusionReason(item, rules);
    if (!manualExcluded && !ruleReason) {
      return item;
    }
    return {
      ...item,
      status: 'excluded_manual',
      reason: manualExcluded ? 'Excluido manualmente de esta solicitud de reseña.' : ruleReason,
      exclusion_reason: manualExcluded
        ? 'manual'
        : (String(ruleReason || '').toLowerCase().startsWith('prefijo telefónico') ? 'phone_prefix' : 'manual'),
      selected: false,
    };
  });
}

async function buildReviewRequestCandidateForAppointment(scope, body = {}) {
  const appointmentId = Number(body.review_appointment_id || body.appointment_id || body.cita_id || 0);
  const clinicIds = Array.isArray(scope?.clinicIds) ? scope.clinicIds.filter(Number.isInteger) : [];
  if (!appointmentId || !clinicIds.length || !CitaPaciente) {
    return { item: null, reason: 'appointment_not_found' };
  }

  const source = normalizeReviewRequestSource(body.review_source || body.reviewRequestSource);
  const appointment = await CitaPaciente.findOne({
    where: {
      id_cita: appointmentId,
      clinica_id: { [Op.in]: clinicIds },
    },
    include: [
      { model: Paciente, as: 'paciente', required: true, attributes: ['id_paciente', 'clinica_id', 'nombre', 'apellidos', 'telefono_movil', 'email'] },
      { model: Clinica, as: 'clinica', required: false, attributes: ['id_clinica', 'nombre_clinica'] },
      db.Tratamiento ? { model: db.Tratamiento, as: 'tratamiento', required: false, attributes: ['id_tratamiento', 'nombre'] } : null,
    ].filter(Boolean),
  });
  if (!appointment) return { item: null, reason: 'appointment_not_found' };

  const plain = appointment.get ? appointment.get({ plain: true }) : appointment;
  if (!require('../lib/appointment-care').hasCompletedAppointmentCare(plain)) {
    return { item: null, reason: 'appointment_not_completed' };
  }
  if (isImportedHistoricalAppointment(plain)) {
    return { item: null, reason: 'imported_historical_appointment' };
  }

  const patient = plain.paciente;
  const patientId = Number(patient?.id_paciente || plain.paciente_id || 0);
  if (!patientId) return { item: null, reason: 'patient_not_found' };

  const history = await getReviewRequestHistory(scope);
  if (hasPriorReviewRequest(history, { paciente_id: patientId, phone: patient.telefono_movil })) {
    return { item: null, reason: 'patient_already_requested' };
  }

  let isFirstCompletedAppointment = true;
  if (source === 'first_completed_appointment' || source === 'first_completed_or_completed_treatment') {
    const firstCompleted = await CitaPaciente.findOne({
      where: {
        clinica_id: plain.clinica_id,
        paciente_id: patientId,
        estado: 'completada',
      },
      attributes: ['id_cita', 'inicio'],
      order: [['inicio', 'ASC'], ['id_cita', 'ASC']],
      raw: true,
    });
    isFirstCompletedAppointment = Number(firstCompleted?.id_cita || 0) === appointmentId;
    if (source === 'first_completed_appointment' && !isFirstCompletedAppointment) {
      return { item: null, reason: 'not_first_completed_appointment' };
    }
  }

  const isCompletedTreatment = !!plain.tratamiento_id || plain.tipo_cita === 'primera_con_trat';
  if (source === 'completed_treatment' && !isCompletedTreatment) {
    return { item: null, reason: 'appointment_without_completed_treatment' };
  }
  if (source === 'first_completed_or_completed_treatment' && !isFirstCompletedAppointment && !isCompletedTreatment) {
    return { item: null, reason: 'not_first_completed_or_completed_treatment' };
  }

  return {
    item: mapReviewPatientItem({ patient, appointment: plain, source }),
    reason: null,
  };
}

function mapReviewItemsFromImportedListBase(rows, importedList, alreadyRequested) {
  return (rows || []).map((row) => {
    const plain = row?.get ? row.get({ plain: true }) : row;
    const attendedDate = resolveLastAttendedAppointmentDate(plain);
    const patientId = Number(plain?.paciente_id || 0) || null;
    const sourceStatus = normalizeKey(plain?.status || '');
    const sourceExcluded = sourceStatus.startsWith('excluded_')
      && sourceStatus !== 'excluded_future_appointment';
    const requestedBefore = !!patientId && alreadyRequested.has(patientId);
    const status = requestedBefore
      ? 'excluded_review_already_requested'
      : (sourceExcluded ? sourceStatus : 'ready');

    return {
      paciente_id: patientId,
      clinica_id: Number(plain?.clinica_id || importedList.clinica_id || 0) || null,
      name: normalizeText(plain?.name) || 'Paciente',
      phone: plain?.phone || null,
      email: plain?.email || null,
      treatment: plain?.treatment || plain?.custom_fields?.tratamiento || null,
      treatment_id: Number(plain?.treatment_id || 0) || null,
      last_visit_at: plain?.last_visit_at || null,
      appointment_at: plain?.appointment_at || plain?.last_visit_at || null,
      treatment_completed: !!plain?.treatment_completed,
      status,
      reason: requestedBefore
        ? 'Este paciente ya recibió o tiene preparada una solicitud de reseña.'
        : (sourceExcluded ? plain?.reason : 'Paciente incluido en el listado importado.'),
      exclusion_reason: requestedBefore
        ? 'solicitud_previa'
        : (sourceExcluded ? plain?.exclusion_reason : null),
      selected: status === 'ready',
      custom_fields: {
        ...(plain?.custom_fields || {}),
        ...(attendedDate ? { fecha_ultima_cita_asistida: attendedDate } : {}),
      },
      missing_variables: plain?.missing_variables || [],
      notes: plain?.notes || null,
    };
  });
}

function mapReviewItemsFromImportedList(rows, importedList, alreadyRequested, body = {}) {
  return applyReviewRequestExclusions(
    mapReviewItemsFromImportedListBase(rows, importedList, alreadyRequested),
    body
  );
}

async function attachLatestAttendedAppointmentDate(items = [], scope = {}) {
  const clinicIds = Array.isArray(scope?.clinicIds) ? scope.clinicIds.filter(Number.isInteger) : [];
  const patientIds = Array.from(new Set((items || [])
    .filter((item) => !resolveLastAttendedAppointmentDate(item))
    .map((item) => Number(item?.paciente_id || 0))
    .filter((id) => Number.isInteger(id) && id > 0)));
  if (!patientIds.length || !clinicIds.length || !CitaPaciente) return items;

  const rows = await CitaPaciente.findAll({
    where: {
      paciente_id: { [Op.in]: patientIds },
      clinica_id: { [Op.in]: clinicIds },
      estado: { [Op.in]: require('../lib/status-catalog').CITA_ATTENDED_STATUSES },
    },
    attributes: [
      'paciente_id',
      'clinica_id',
      [Sequelize.fn('MAX', Sequelize.col('inicio')), 'ultima_cita_asistida'],
    ],
    group: ['paciente_id', 'clinica_id'],
    raw: true,
  });
  const latestByPatient = new Map();
  for (const row of rows) {
    const patientId = Number(row.paciente_id || 0), clinicId = Number(row.clinica_id || 0);
    if (patientId && clinicId) latestByPatient.set(`${patientId}:${clinicId}`, row.ultima_cita_asistida);
  }

  return (items || []).map((item) => {
    if (resolveLastAttendedAppointmentDate(item)) return item;
    const appointmentAt = latestByPatient.get(`${Number(item?.paciente_id || 0)}:${Number(item?.clinica_id || 0)}`);
    const formatted = formatReviewDate(appointmentAt);
    if (!formatted) return item;
    return {
      ...item,
      last_visit_at: item.last_visit_at || appointmentAt,
      appointment_at: item.appointment_at || appointmentAt,
      custom_fields: {
        ...(item.custom_fields || {}),
        fecha_ultima_cita_asistida: formatted,
      },
    };
  });
}

async function prepareReviewItemsForExclusions(items = [], scope = {}, body = {}) {
  const datedItems = await attachLatestAttendedAppointmentDate(items, scope);
  const enriched = scope.reviewCareAuthority
    ? await require('./reviewCareContext.service').current().enrich(datedItems, scope) : datedItems;
  return applyReviewRequestExclusions(enriched, body);
}

function isReviewImportedListEligible(list) {
  if (!list || list.status === 'archived') return false;
  if (list.objective_id === 'reactivate_patients') return list.source === 'imported_file';
  const criteria = asPlainObject(list.criteria);
  return list.objective_id === OBJECTIVE_ID && !isReviewRequestList(list)
    && (!criteria.record_kind || criteria.record_kind === 'recipient_list')
    && (list.source === 'imported_file'
      || list.source === 'saved_recipient_list' && !!normalizeText(criteria.import_file_name));
}

async function listReviewImportedLists(scope) {
  const lists = await MarketingPatientList.findAll({
    where: {
      ...scopeToWhere(scope),
      objective_id: { [Op.in]: ['reactivate_patients', OBJECTIVE_ID] },
      source: { [Op.in]: ['imported_file', 'saved_recipient_list'] },
      status: { [Op.ne]: 'archived' },
    },
    attributes: ['id', 'name', 'objective_id', 'source', 'status', 'criteria', 'counters'],
    order: [['updated_at', 'DESC'], ['id', 'DESC']],
    raw: true,
  });
  return { success: true, items: lists.filter(isReviewImportedListEligible).map(list => ({
    id: Number(list.id), name: list.name,
    total: Math.max(0, Number(list.counters?.total || 0)),
  })) };
}

async function buildReviewItemsFromImportedList(scope, body = {}) {
  const importedListId = parseReviewImportListId(body);
  if (!importedListId) return null;

  const importedList = await MarketingPatientList.findOne({
    where: {
      id: importedListId,
      ...scopeToWhere(scope),
    },
  });
  if (
    !isReviewImportedListEligible(importedList)
  ) {
    const err = new Error('El listado importado no existe o no pertenece a esta clínica.');
    err.status = 404;
    err.details = { reason: 'review_import_list_not_available' };
    throw err;
  }

  const [rows, history] = await Promise.all([
    MarketingPatientListItem.findAll({
      where: { list_id: importedListId, [Op.or]: [
        { clinica_id: { [Op.in]: scope.clinicIds || [] } },
        { clinica_id: null },
      ] },
      order: [['id', 'ASC']],
    }),
    getReviewRequestHistory(scope),
  ]);

  const unsafeLinks = importedList.objective_id === OBJECTIVE_ID
    ? await reviewRecipientRegistrationService.unsafeLinkedItems({ db,clinicId:Number(importedList.clinica_id),listId:importedListId }) : new Set();
  const items = excludePreviouslyRequestedReviews(mapReviewItemsFromImportedListBase(rows, importedList, history.patientIds), history).map((item,index) => {
    if (!String(item.status).startsWith('excluded') && unsafeLinks.has(Number(rows[index]?.id))) {
      return { ...item,status:'excluded_registration_review',selected:false,exclusion_reason:'vinculacion_por_revisar',reason:'La vinculación del contacto necesita revisión antes de solicitar una reseña.' };
    }
    if (importedList.objective_id !== OBJECTIVE_ID || item.paciente_id || String(item.status).startsWith('excluded')) return item;
    return { ...item, status: 'excluded_no_patient', selected: false, exclusion_reason: 'sin_ficha_paciente',
      reason: 'El contacto importado no está vinculado a una ficha de paciente de la clínica.' };
  });
  return sortReviewRequestItemsByRecentCare(
    await applyMarketingOptOutExclusions(await prepareReviewItemsForExclusions(items, scope, body), scope, null, { reviewRequest: true })
  );
}

async function buildItemsForReviewRequest(scope, body = {}) {
  const clinicIds = Array.isArray(scope?.clinicIds) ? scope.clinicIds.filter(Number.isInteger) : [];
  if (!clinicIds.length) return [];

  if (body.review_appointment_id || body.appointment_id || body.cita_id) {
    const candidate = await buildReviewRequestCandidateForAppointment(scope, body);
    if (scope.reviewCareAuthority && candidate.item) {
      return (await prepareReviewItemsForExclusions([candidate.item], scope, body))
        .filter(item => !String(item.status || '').startsWith('excluded'));
    }
    return candidate.item
      ? applyReviewRequestExclusions([candidate.item], body).filter((item) => !String(item.status || '').startsWith('excluded'))
      : [];
  }

  const importedItems = await buildReviewItemsFromImportedList(scope, body);
  if (importedItems) return importedItems;

  const source = normalizeReviewRequestSource(body.review_source || body.reviewRequestSource);
  const limit = clampInteger(body.limit, REVIEW_REQUEST_CANDIDATE_LIMIT, 1, REVIEW_REQUEST_CANDIDATE_LIMIT);
  const history = await getReviewRequestHistory(scope);
  const alreadyRequested = history.patientIds;

  if (source === 'manual_selection' || !CitaPaciente) {
    const requestedIds = Array.from(alreadyRequested).filter(Number.isInteger);
    const requestedClause = requestedIds.length ? 'AND p.id_paciente NOT IN (:requestedIds)' : '';
    const patients = await db.sequelize.query(
      `
      SELECT DISTINCT
        p.id_paciente,
        p.clinica_id,
        p.nombre,
        p.apellidos,
        p.telefono_movil,
        p.email,
        COALESCE(pc.clinica_id, p.clinica_id) AS review_clinica_id,
        c.nombre_clinica AS review_clinica_nombre
      FROM Pacientes p
      LEFT JOIN PacienteClinicas pc
        ON pc.paciente_id = p.id_paciente
       AND pc.clinica_id IN (:clinicIds)
      LEFT JOIN Clinicas c
        ON c.id_clinica = COALESCE(pc.clinica_id, p.clinica_id)
      WHERE p.fecha_baja IS NULL
        AND (p.clinica_id IN (:clinicIds) OR pc.clinica_id IS NOT NULL)
        ${requestedClause}
      ORDER BY p.id_paciente DESC
      LIMIT :limit
      `,
      {
        replacements: {
          clinicIds,
          requestedIds,
          limit,
        },
        type: QueryTypes.SELECT,
      }
    );
    const patientIds = patients
      .map((patient) => Number(patient.id_paciente))
      .filter((id) => Number.isInteger(id) && id > 0);
    const customRows = PatientCustomField && patientIds.length
      ? await PatientCustomField.findAll({
        where: {
          paciente_id: { [Op.in]: patientIds },
          clinica_id: { [Op.in]: clinicIds },
        },
        attributes: ['paciente_id', 'clinica_id', 'field_key', 'value'],
        raw: true,
      })
      : [];
    const customByPatient = new Map();
    for (const row of customRows) {
      const key = `${Number(row.paciente_id)}:${Number(row.clinica_id)}`;
      if (!customByPatient.has(key)) customByPatient.set(key, []);
      customByPatient.get(key).push(row);
    }
    const latestAppointmentRows = CitaPaciente && patientIds.length
      ? await db.sequelize.query(
        `
        SELECT
          c.id_cita,
          c.paciente_id,
          c.clinica_id,
          c.tratamiento_id,
          c.inicio,
          c.titulo,
          c.motivo,
          cl.nombre_clinica AS clinica_nombre,
          t.nombre AS tratamiento_nombre
        FROM CitasPacientes c
        LEFT JOIN Clinicas cl ON cl.id_clinica = c.clinica_id
        LEFT JOIN Tratamientos t ON t.id_tratamiento = c.tratamiento_id
        WHERE c.paciente_id IN (:patientIds)
          AND c.clinica_id IN (:clinicIds)
          AND c.estado IN ('ha_acudido', 'en_atencion', 'completada')
        ORDER BY c.paciente_id ASC, c.inicio DESC, c.id_cita DESC
        `,
        {
          replacements: {
            clinicIds,
            patientIds,
          },
          type: QueryTypes.SELECT,
        }
      )
      : [];
    const latestAppointmentByPatient = new Map();
    for (const row of latestAppointmentRows) {
      const patientId = Number(row.paciente_id), clinicId = Number(row.clinica_id);
      const key = `${patientId}:${clinicId}`;
      if (!patientId || !clinicId || latestAppointmentByPatient.has(key)) continue;
      latestAppointmentByPatient.set(key, row);
    }

    const items = patients.map((patient) => {
      const patientClinicKey = `${Number(patient.id_paciente)}:${Number(patient.review_clinica_id || patient.clinica_id)}`;
      const latestAppointment = latestAppointmentByPatient.get(patientClinicKey);
      const item = mapReviewPatientItem({
        patient,
        appointment: latestAppointment
          ? {
            clinica_id: Number(latestAppointment.clinica_id || patient.review_clinica_id || patient.clinica_id || 0) || null,
            tratamiento_id: Number(latestAppointment.tratamiento_id || 0) || null,
            estado: 'completada',
            inicio: latestAppointment.inicio || null,
            titulo: latestAppointment.titulo || '',
            motivo: latestAppointment.motivo || '',
            clinica: { nombre_clinica: latestAppointment.clinica_nombre || patient.review_clinica_nombre || '' },
            tratamiento: latestAppointment.tratamiento_nombre
              ? { nombre: latestAppointment.tratamiento_nombre }
              : null,
          }
          : {
            clinica_id: Number(patient.review_clinica_id || patient.clinica_id || 0) || null,
            clinica: { nombre_clinica: patient.review_clinica_nombre || '' },
          },
        source,
      });
      const patientFields = buildPatientVariableFields(patient, customByPatient.get(patientClinicKey) || []);
      const storedAttendedDate = formatMarketingDate(patientFields.fecha_ultima_cita_asistida);
      const generatedAttendedDate = normalizeText(item.custom_fields?.fecha_ultima_cita_asistida);
      return {
        ...item,
        custom_fields: {
          ...patientFields,
          ...(item.custom_fields || {}),
          // No attended appointment produces an empty generated value. Keep a
          // valid scoped custom date; a real attended appointment still wins.
          ...(!generatedAttendedDate && storedAttendedDate
            ? { fecha_ultima_cita_asistida: storedAttendedDate } : {}),
        },
      };
    });
    return sortReviewRequestItemsByRecentCare(
      await prepareReviewItemsForExclusions(excludePreviouslyRequestedReviews(items, history), scope, body)
    );
  }

  const appointmentWhere = {
    clinica_id: { [Op.in]: clinicIds },
  };
  const treatmentIds = parseReviewTreatmentIds(body);
  const treatmentMoment = normalizeText(body.review_treatment_moment || body.reviewTreatmentMoment || 'completed').toLowerCase();
  if (treatmentMoment === 'started_or_completed' || treatmentMoment === 'started') {
    appointmentWhere.estado = { [Op.ne]: 'cancelada' };
  } else {
    // Manual selection keeps previously performed history. It never emits an
    // appointment_completed event or authorizes an automatic review request.
    appointmentWhere[Op.and] = [{ [Op.or]: [
      { estado: 'completada' }, { estado: 'ha_acudido', care_legacy_attendance: true },
    ] }];
  }
  if (source === 'completed_treatment') {
    appointmentWhere[Op.or] = [
      { tratamiento_id: { [Op.ne]: null } },
      { tipo_cita: 'primera_con_trat' },
    ];
  }
  if (treatmentIds.length) {
    appointmentWhere.tratamiento_id = { [Op.in]: treatmentIds };
    delete appointmentWhere[Op.or];
  }

  const appointments = await CitaPaciente.findAll({
    where: appointmentWhere,
    include: [
      { model: Paciente, as: 'paciente', required: true, attributes: ['id_paciente', 'clinica_id', 'nombre', 'apellidos', 'telefono_movil', 'email'] },
      { model: Clinica, as: 'clinica', required: false, attributes: ['id_clinica', 'nombre_clinica'] },
      db.Tratamiento ? { model: db.Tratamiento, as: 'tratamiento', required: false, attributes: ['id_tratamiento', 'nombre'] } : null,
    ].filter(Boolean),
    order: [['inicio', 'DESC'], ['id_cita', 'DESC']],
    limit: Math.min(limit * 5, REVIEW_REQUEST_CANDIDATE_LIMIT * 5),
  });

  const selected = new Map();
  for (const appointment of appointments) {
    const plain = appointment?.get ? appointment.get({ plain: true }) : appointment;
    const patient = plain?.paciente;
    const patientId = Number(patient?.id_paciente || plain?.paciente_id);
    if (!patientId || alreadyRequested.has(patientId) || selected.has(patientId)) continue;
    selected.set(patientId, mapReviewPatientItem({ patient, appointment: plain, source }));
    if (selected.size >= limit) break;
  }

  const items = applyReviewRequestExclusions(excludePreviouslyRequestedReviews(Array.from(selected.values()), history), body);
  return sortReviewRequestItemsByRecentCare(
    scope.reviewCareAuthority ? await prepareReviewItemsForExclusions(items, scope, body)
      : await attachLatestAttendedAppointmentDate(items, scope)
  );
}

async function buildReviewTreatmentOptions(scope) {
  const clinicIds = Array.isArray(scope?.clinicIds) ? scope.clinicIds.filter(Number.isInteger) : [];
  if (!clinicIds.length || !CitaPaciente || !db.Tratamiento) return [];

  const alreadyRequested = await getReviewRequestedPatientIds(scope);
  const requestedIds = Array.from(alreadyRequested).filter(Number.isInteger);
  const requestedClause = requestedIds.length
    ? 'AND c.paciente_id NOT IN (:requestedIds)'
    : '';

  const rows = await db.sequelize.query(
    `
    SELECT
      c.tratamiento_id AS treatment_id,
      COALESCE(t.nombre, c.titulo, c.motivo, 'Tratamiento') AS treatment_name,
      COUNT(DISTINCT c.paciente_id) AS eligible_count
    FROM CitasPacientes c
    INNER JOIN Pacientes p ON p.id_paciente = c.paciente_id
    LEFT JOIN Tratamientos t ON t.id_tratamiento = c.tratamiento_id
    WHERE c.clinica_id IN (:clinicIds)
      AND (c.estado = 'completada' OR (c.estado = 'ha_acudido' AND c.care_legacy_attendance = 1))
      AND c.tratamiento_id IS NOT NULL
      AND p.fecha_baja IS NULL
      ${requestedClause}
    GROUP BY c.tratamiento_id, COALESCE(t.nombre, c.titulo, c.motivo, 'Tratamiento')
    HAVING eligible_count > 0
    ORDER BY eligible_count DESC, treatment_name ASC
    LIMIT 200
    `,
    {
      replacements: {
        clinicIds,
        requestedIds,
      },
      type: QueryTypes.SELECT,
    }
  );

  return rows.map((row) => ({
    id: Number(row.treatment_id),
    name: normalizeText(row.treatment_name) || 'Tratamiento',
    eligible_count: Number(row.eligible_count || 0),
  })).filter((row) => row.id && row.eligible_count > 0);
}

function buildReviewAutomationScopeWhere(scope = {}, { includeInactive = false } = {}) {
  const clinicIds = Array.isArray(scope?.clinicIds) ? scope.clinicIds.filter(Number.isInteger) : [];
  const clauses = [];
  if (clinicIds.length === 1) {
    clauses.push({ clinic_id: clinicIds[0], group_id: null });
  } else if (clinicIds.length > 1) {
    clauses.push({ clinic_id: { [Op.in]: clinicIds }, group_id: null });
  }
  if (!clauses.length) clauses.push({ id: { [Op.eq]: -1 } });
  return {
    trigger_type: REVIEW_AUTOMATION_TRIGGER,
    published_at: { [Op.ne]: null },
    ...(includeInactive ? {} : { is_active: true }),
    [Op.or]: clauses,
  };
}

function templateHasReviewRequestAction(template) {
  const nodes = Array.isArray(template?.nodes) ? template.nodes : [];
  return nodes.some((node) => normalizeText(node?.type) === REVIEW_AUTOMATION_ACTION);
}

function serializeReviewAutomationTemplate(template) {
  if (!template) return null;
  const plain = template.get ? template.get({ plain: true }) : template;
  const actionNode = (Array.isArray(plain.nodes) ? plain.nodes : [])
    .find((node) => normalizeText(node?.type) === REVIEW_AUTOMATION_ACTION);
  const config = actionNode?.config && typeof actionNode.config === 'object' ? actionNode.config : {};
  const inspection = inspectExplicitReviewAutomation(plain, {
    clinicId: plain.clinic_id,
    requireActive: false,
  });
  return {
    id: plain.id,
    public_id: plain.public_id || null,
    template_key: plain.template_key,
    version: plain.version,
    name: plain.name,
    is_active: (plain.is_active === true || plain.is_active === 1) && inspection.configured,
    configured: inspection.configured,
    configuration_errors: inspection.errors,
    review_source: normalizeReviewRequestSource(config.review_source),
    review_delay: inspection.review_delay,
    initial_delay_hours: inspection.initial_delay_hours,
    review_threshold: normalizeReviewThreshold(config.review_threshold),
    whatsapp_template_id: Number(config.whatsapp_template_id || 0) || null,
    template_name: normalizeText(config.template_name) || REVIEW_TEMPLATE_NAME,
    review_gift_enabled: config.review_gift_enabled === true || String(config.review_gift_enabled || '').toLowerCase() === 'true',
    review_gift_description: normalizeText(config.review_gift_description || '') || null,
    review_display_clinic_name: normalizeText(config.review_display_clinic_name || '') || null,
    review_sender_name: normalizeText(config.review_sender_name || '') || null,
    review_team_photo_url: normalizeText(config.review_team_photo_url || '') || null,
    review_team_photo_overlay_color: publicMediaPersonalizationService.normalizeHexColor(
      config.review_team_photo_overlay_color || publicMediaPersonalizationService.DEFAULT_OVERLAY_COLOR
    ),
    review_team_members_text: normalizeText(config.review_team_members_text || '') || null,
  };
}

function serializeReviewRequestTemplateFromList(list) {
  if (!list) return null;
  const plain = list.get ? list.get({ plain: true }) : list;
  const criteria = asPlainObject(plain.criteria);
  if (!isReviewTemplateUsage(criteria.template_usage) && criteria.review_request !== true && String(criteria.review_request || '').toLowerCase() !== 'true') {
    return null;
  }
  return {
    id: plain.id,
    public_id: null,
    template_key: `review_request_list_${plain.id}`,
    version: 1,
    name: normalizeText(plain.name || plain.list_name || '') || 'Solicitud de reseñas',
    is_active: ['queued', 'sending', 'sent', 'prepared'].includes(normalizeKey(plain.status)),
    review_source: normalizeReviewRequestSource(criteria.review_source),
    review_threshold: normalizeReviewThreshold(criteria.review_threshold),
    whatsapp_template_id: Number(criteria.whatsapp_template_id || plain.template_id || plain.template_snapshot?.id || 0) || null,
    template_name: normalizeText(criteria.template_name || plain.template_snapshot?.name || '') || REVIEW_TEMPLATE_NAME,
    review_gift_enabled: criteria.review_gift_enabled === true || String(criteria.review_gift_enabled || '').toLowerCase() === 'true',
    review_gift_description: normalizeText(criteria.review_gift_description || '') || null,
    review_display_clinic_name: normalizeText(criteria.review_display_clinic_name || '') || null,
    review_sender_name: normalizeText(criteria.review_sender_name || '') || null,
    review_team_photo_url: normalizeText(criteria.review_team_photo_url || '') || null,
    review_team_photo_overlay_color: publicMediaPersonalizationService.normalizeHexColor(
      criteria.review_team_photo_overlay_color || publicMediaPersonalizationService.DEFAULT_OVERLAY_COLOR
    ),
    review_team_members_text: normalizeText(criteria.review_team_members_text || '') || null,
  };
}

async function getLastReviewRequestTemplateForScope(scope) {
  const rows = await MarketingPatientList.findAll({
    where: {
      objective_id: OBJECTIVE_ID,
      status: { [Op.ne]: 'archived' },
    },
    order: [
      ['updated_at', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: 75,
  });

  let merged = null;
  const mergeTextField = (target, source, field) => {
    if (normalizeText(target[field] || '')) return;
    const value = normalizeText(source[field] || '');
    if (value) target[field] = value;
  };

  for (const row of rows) {
    if (!listInScope(row, scope)) continue;
    const serialized = serializeReviewRequestTemplateFromList(row);
    if (!serialized) continue;

    if (!merged) {
      merged = { ...serialized };
    } else {
      mergeTextField(merged, serialized, 'review_display_clinic_name');
      mergeTextField(merged, serialized, 'review_sender_name');
      mergeTextField(merged, serialized, 'review_team_photo_url');
      mergeTextField(merged, serialized, 'review_team_members_text');
      mergeTextField(merged, serialized, 'review_gift_description');
      if (!merged.review_gift_enabled && serialized.review_gift_enabled) {
        merged.review_gift_enabled = true;
      }
    }

    if (!normalizeText(merged.review_team_photo_overlay_color || '') && serialized.review_team_photo_overlay_color) {
      merged.review_team_photo_overlay_color = serialized.review_team_photo_overlay_color;
    }
  }

  const hasMessageConfig = !!(
    normalizeText(merged?.review_display_clinic_name || '')
    || normalizeText(merged?.review_sender_name || '')
    || normalizeText(merged?.review_team_photo_url || '')
    || normalizeText(merged?.review_team_members_text || '')
    || merged?.review_gift_enabled
    || normalizeText(merged?.review_gift_description || '')
  );
  return hasMessageConfig ? merged : null;
}

async function getReviewAutomationTemplate(scope, { includeInactive = false } = {}) {
  if (!AutomationFlowTemplateV2) return null;
  const rows = await AutomationFlowTemplateV2.findAll({
    where: buildReviewAutomationScopeWhere(scope, { includeInactive }),
    order: [
      ['clinic_id', 'DESC'],
      ['group_id', 'DESC'],
      ['version', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: 20,
  });
  return rows.find(templateHasReviewRequestAction) || null;
}

async function loadExplicitReviewAutomationForClinic(templateId, clinicId, { requireActive = true } = {}) {
  const safeTemplateId = Number(templateId || 0);
  const safeClinicId = Number(clinicId || 0);
  if (!safeTemplateId || !safeClinicId) {
    return {
      template: null,
      inspection: {
        configured: false,
        errors: ['explicit_review_automation_missing'],
      },
    };
  }

  const template = await AutomationFlowTemplateV2.findByPk(safeTemplateId);
  const inspection = inspectExplicitReviewAutomation(template, {
    clinicId: safeClinicId,
    requireActive,
  });
  return { template, inspection };
}

async function getReviewRequestAutomationStatus(scope, dependencies = {}) {
  const clinicIds = Array.isArray(scope?.clinicIds)
    ? scope.clinicIds.map(Number).filter(Number.isInteger)
    : [];
  if (scope?.scope !== 'clinic' || clinicIds.length !== 1) {
    const error = new Error('Selecciona una clínica concreta para consultar la campaña de reseñas.');
    error.code = 'REVIEW_AUTOMATION_SINGLE_CLINIC_REQUIRED';
    error.status = 400;
    throw error;
  }

  const loadTemplate = dependencies.getReviewAutomationTemplate || getReviewAutomationTemplate;
  const template = await loadTemplate(scope, { includeInactive: true });
  const serializedTemplate = template ? serializeReviewAutomationTemplate(template) : null;
  return {
    success: true,
    clinic_id: clinicIds[0],
    automation_enabled: serializedTemplate?.is_active === true,
    automation_configured: serializedTemplate?.configured === true,
    configuration_errors: serializedTemplate?.configuration_errors || [],
    automation_template: serializedTemplate,
  };
}

function isReviewWhatsappTemplateCandidate(template) {
  const plain = template?.get ? template.get({ plain: true }) : (template || {});
  const text = normalizeKey([
    plain.name,
    plain.display_name,
    plain.category,
    plain.catalog?.name,
    plain.catalog?.display_name,
    plain.catalog?.body_text,
    JSON.stringify(plain.variables || ''),
    JSON.stringify(plain.components || ''),
  ].filter(Boolean).join(' '));
  return REVIEW_TEMPLATE_USAGES.has(normalizeTemplateUsage(plain.variables?.template_usage))
    || text.includes('solicitud_resena')
    || text.includes('resena')
    || text.includes('review')
    || text.includes('valoracion')
    || text.includes('opinion');
}

function isReviewReminderWhatsappTemplateCandidate(template) {
  const plain = template?.get ? template.get({ plain: true }) : (template || {});
  const text = normalizeKey([
    plain.name,
    plain.display_name,
    plain.catalog?.name,
    plain.catalog?.display_name,
    plain.catalog?.body_text,
    JSON.stringify(plain.variables || ''),
    JSON.stringify(plain.components || ''),
  ].filter(Boolean).join(' '));
  return text.includes('recordatorio_resena_sin_respuesta')
    || text.includes('recordatorio_de_valoracion_sin_respuesta')
    || (text.includes('recordatorio') && text.includes('resena'))
    || (text.includes('recordatorio') && text.includes('valoracion'));
}

function isPrimaryReviewRequestWhatsappTemplateCandidate(template) {
  if (!isReviewWhatsappTemplateCandidate(template)) return false;
  if (isReviewReminderWhatsappTemplateCandidate(template)) return false;
  if (templateHasButtonComponents(template)) return false;
  const plain = template?.get ? template.get({ plain: true }) : (template || {});
  const currentCatalogBody = normalizeText(plain.catalog?.body_text);
  if (currentCatalogBody) {
    const templateBody = normalizeText(extractBodyText(plain.components));
    if (templateBody !== currentCatalogBody && !isStarTextReviewBody(templateBody)) return false;
  }
  const text = normalizeKey([
    plain.name,
    plain.display_name,
    plain.catalog?.name,
    plain.catalog?.display_name,
    JSON.stringify(plain.variables || ''),
  ].filter(Boolean).join(' '));
  return text.includes(REVIEW_TEMPLATE_NAME)
    || text.includes(REVIEW_PHOTO_TEMPLATE_NAME)
    || text.includes('solicitar_resena')
    || text.includes('solicitud_resena')
    || text.includes('solicitud_de_valoracion')
    || text.includes('solicitud_de_opinion')
    || text.includes('opinion_tras_visita')
    || REVIEW_TEMPLATE_USAGES.has(normalizeTemplateUsage(plain.variables?.template_usage));
}

function isLegacyReviewRequestWhatsappTemplateCandidate(template) {
  if (!isReviewWhatsappTemplateCandidate(template)) return false;
  if (isReviewReminderWhatsappTemplateCandidate(template)) return false;
  if (templateHasButtonComponents(template)) return false;
  const plain = template?.get ? template.get({ plain: true }) : (template || {});
  const catalogTemplateId = Number(plain.catalog_template_id || plain.catalog?.id || 0);
  const identity = normalizeKey([
    plain.name,
    plain.display_name,
    plain.catalog?.name,
    plain.catalog?.display_name,
    JSON.stringify(plain.variables || ''),
  ].filter(Boolean).join(' '));
  const isDefaultReviewTemplate = catalogTemplateId === 9
    || identity.includes('clinicaclick_solicitar_resena')
    || identity.includes('solicitar_resena');
  return isDefaultReviewTemplate
    && getTemplateCategory(plain) === 'MARKETING'
    && isLegacyStarTextReviewBody(extractBodyText(plain.components));
}

function isDefaultReviewRequestWhatsappTemplateIdentity(template) {
  const plain = template?.get ? template.get({ plain: true }) : (template || {});
  const catalogTemplateId = Number(plain.catalog_template_id || plain.catalog?.id || 0);
  const identity = normalizeKey([
    plain.name,
    plain.display_name,
    plain.catalog?.name,
    plain.catalog?.display_name,
    JSON.stringify(plain.variables || ''),
  ].filter(Boolean).join(' '));
  return catalogTemplateId === 9
    || identity.includes(REVIEW_TEMPLATE_NAME)
    || identity.includes('solicitar_resena');
}

function reviewTemplateMatchesCurrentCatalogBody(template) {
  const plain = template?.get ? template.get({ plain: true }) : (template || {});
  const currentCatalogBody = normalizeText(plain.catalog?.body_text);
  if (!currentCatalogBody) return false;
  const templateBody = normalizeText(extractBodyText(plain.components));
  return templateBody === currentCatalogBody && reviewTemplateBodyHasSender(templateBody);
}

function isAdminCustomReviewTemplate(template) {
  const plain = template?.get ? template.get({ plain: true }) : (template || {});
  if (String(plain.origin || '').toLowerCase() !== 'custom'
    || !isGlobalAdmin(plain.created_by_user_id)) return false;
  const body = extractBodyText(plain.components);
  if (isStarTextReviewBody(body)) return true;

  // A global administrator may use another approved wording (e.g. "Somos").
  // Bind the sender by its declared variable contract, not a literal phrase.
  const declaredUsage = Array.isArray(plain.variables)
    ? plain.variables.some(variable => isReviewTemplateUsage(variable?.template_usage || variable?.usage))
    : isReviewTemplateUsage(plain.variables?.template_usage);
  if (!declaredUsage || templateHasButtonComponents(plain)) return false;
  const sender = buildWhatsappTemplateVariableContract(plain)
    .find(variable => variable.name === 'firma_resenas');
  if (!sender || !new RegExp(`\\{\\{\\s*${Number(sender.index || sender.position)}\\s*\\}\\}`).test(body)) return false;
  const positions = [5, 4, 3, 2, 1].map(rating => body.search(new RegExp(`${rating}\\s*[⭐★]{${rating}}`)));
  return positions.every((position, index) => position >= 0 && (index === 0 || position > positions[index - 1]));
}

function isApprovedExternalReviewRequestTemplate(template) {
  const plain = template?.get ? template.get({ plain: true }) : (template || {});
  const origin = String(plain.origin || '').toLowerCase();
  if (!['external', 'custom'].includes(origin)) return false;
  if (getTemplateCategory(plain) !== 'MARKETING') return false;

  const identity = normalizeKey([
    plain.name,
    plain.display_name,
    JSON.stringify(plain.variables || ''),
  ].filter(Boolean).join(' '));
  const body = extractBodyText(plain.components);
  const normalizedBody = normalizeKey(body);
  const looksLikeReviewRequest =
    identity.includes('solicitud_de_opinion')
    || identity.includes('opinion_tras_visita')
    || identity.includes('solicitud_resena')
    || identity.includes('solicitar_resena')
    || identity.includes('solicitud_de_valoracion')
    || REVIEW_TEMPLATE_USAGES.has(normalizeTemplateUsage(plain.variables?.template_usage));

  return looksLikeReviewRequest
    && reviewTemplateBodyHasSender(body)
    && (
      isStarTextReviewBody(body)
      || (
        normalizedBody.includes('opinion')
        && normalizedBody.includes('valorar')
        && normalizedBody.includes('experiencia')
        && /5\s*[⭐★]{5}/.test(body)
        && /1\s*[⭐★]/.test(body)
      )
    );
}

function isAllowedReviewRequestTemplateCopy(template) {
  return reviewTemplateMatchesCurrentCatalogBody(template)
    || isAdminCustomReviewTemplate(template)
    || isApprovedExternalReviewRequestTemplate(template);
}

function templateMatchesCurrentCatalogBody(template) {
  const plain = template?.get ? template.get({ plain: true }) : (template || {});
  const currentCatalogBody = normalizeText(plain.catalog?.body_text);
  if (!currentCatalogBody) return false;
  const templateBody = normalizeText(extractBodyText(plain.components));
  return templateBody === currentCatalogBody;
}

function scoreReviewTemplateFreshness(template) {
  return reviewTemplateMatchesCurrentCatalogBody(template) ? 1 : 0;
}

function scoreReviewTemplatePreference(template, options = {}) {
  const plain = template?.get ? template.get({ plain: true }) : (template || {});
  const category = getTemplateCategory(plain);
  const identity = normalizeKey([
    plain.name,
    plain.display_name,
    plain.catalog?.name,
    plain.catalog?.display_name,
    JSON.stringify(plain.variables || ''),
  ].filter(Boolean).join(' '));
  const preferPhoto = options.preferPhoto === true;
  const hasImageHeader = templateHasImageHeader(plain);
  let score = 0;

  if (category === 'MARKETING') score += 50;
  if (category && category !== 'MARKETING') score -= 30;
  if (isApprovedExternalReviewRequestTemplate(plain)) score += 30;
  if (isAdminCustomReviewTemplate(plain)) score += 20;
  if (identity.includes('solicitud_de_opinion') || identity.includes('opinion_tras_visita')) score += 20;
  if (reviewTemplateMatchesCurrentCatalogBody(plain)) score += 10;
  if (isDefaultReviewRequestWhatsappTemplateIdentity(plain)) score -= 15;
  if (isLegacyReviewRequestWhatsappTemplateCandidate(plain)) score -= 10;
  if (hasImageHeader) score += preferPhoto ? 8 : -25;

  return score;
}

function selectApprovedReviewTemplateCandidate(candidates, options = {}) {
  const clinicIds = Array.isArray(options.clinicIds)
    ? options.clinicIds.filter(Number.isInteger)
    : [];
  const targetWabaId = normalizeText(options.targetWabaId || '');
  const preferPhoto = options.preferPhoto === true;

  return (Array.isArray(candidates) ? candidates : [])
    .filter(isPrimaryReviewRequestWhatsappTemplateCandidate)
    .filter(isAllowedReviewRequestTemplateCopy)
    .filter((template) => (preferPhoto ? templateHasImageHeader(template) : !templateHasImageHeader(template)))
    .filter((template) => scoreWhatsappTemplateForScope(template, clinicIds, targetWabaId) > 0)
    .sort((a, b) => {
      const aScore = scoreWhatsappTemplateForScope(a, clinicIds, targetWabaId);
      const bScore = scoreWhatsappTemplateForScope(b, clinicIds, targetWabaId);
      if (aScore !== bScore) return bScore - aScore;
      const aPreference = scoreReviewTemplatePreference(a, { preferPhoto });
      const bPreference = scoreReviewTemplatePreference(b, { preferPhoto });
      if (aPreference !== bPreference) return bPreference - aPreference;
      const aFresh = scoreReviewTemplateFreshness(a);
      const bFresh = scoreReviewTemplateFreshness(b);
      if (aFresh !== bFresh) return bFresh - aFresh;
      return Number(b.id || 0) - Number(a.id || 0);
    })[0] || null;
}

async function findApprovedReviewReminderWhatsappTemplate(scope) {
  const clinicIds = Array.isArray(scope?.clinicIds) ? scope.clinicIds.filter(Number.isInteger) : [];
  if (!WhatsappTemplate || !clinicIds.length) return null;
  const targetWabaId = await getReviewWabaIdForScope(scope);
  const candidates = await WhatsappTemplate.findAll({
    where: {
      is_active: true,
      status: 'APPROVED',
      [Op.and]: [
        {
          [Op.or]: [
            { clinic_id: { [Op.in]: clinicIds } },
            { clinic_id: null },
          ],
        },
        {
          [Op.or]: [
            { name: { [Op.like]: `${REVIEW_REMINDER_TEMPLATE_NAME}%` } },
            { name: { [Op.like]: '%recordatorio_resena%' } },
            { name: { [Op.like]: '%recordatorio_de_valoracion%' } },
            ...(targetWabaId ? [{ waba_id: targetWabaId }] : []),
          ],
        },
      ],
    },
    include: [{ model: db.WhatsappTemplateCatalog, as: 'catalog', attributes: ['id', 'name', 'display_name', 'body_text', 'variables'], required: false }],
    order: [['updatedAt', 'DESC'], ['id', 'DESC']],
  });
  return candidates
    .filter(isReviewReminderWhatsappTemplateCandidate)
    .filter(templateMatchesCurrentCatalogBody)
    .filter((template) => scoreWhatsappTemplateForScope(template, clinicIds, targetWabaId) > 0)
    .sort((a, b) => {
      const aScore = scoreWhatsappTemplateForScope(a, clinicIds, targetWabaId);
      const bScore = scoreWhatsappTemplateForScope(b, clinicIds, targetWabaId);
      if (aScore !== bScore) return bScore - aScore;
      return Number(b.id || 0) - Number(a.id || 0);
    })[0] || null;
}

async function findApprovedReviewWhatsappTemplate(scope, explicitTemplateId = null, options = {}) {
  const clinicIds = Array.isArray(scope?.clinicIds) ? scope.clinicIds.filter(Number.isInteger) : [];
  if (!WhatsappTemplate || !clinicIds.length) return null;
  const targetWabaId = await getReviewWabaIdForScope(scope);
  const preferPhoto = options.preferPhoto === true;

  if (explicitTemplateId) {
    const explicit = await resolveWhatsappTemplate(explicitTemplateId, scope);
    const explicitIsReviewCandidate = explicit
      && isPrimaryReviewRequestWhatsappTemplateCandidate(explicit);
    if (explicit && explicit.is_active !== false && String(explicit.status || '').toUpperCase() === 'APPROVED' && explicitIsReviewCandidate) {
      const plainExplicit = explicit.get ? explicit.get({ plain: true }) : explicit;
      const explicitMatchesWaba = !targetWabaId || !getTemplateWabaId(explicit) || getTemplateWabaId(explicit) === targetWabaId;
      const explicitHasImageHeader = templateHasImageHeader(explicit);
      const explicitMatchesMedia = matchesReviewTemplateMedia({
        hasImageHeader: explicitHasImageHeader,
        hasPhoto: preferPhoto,
      });
      const explicitIsDefault = isDefaultReviewRequestWhatsappTemplateIdentity(explicit);
      const explicitHasAllowedCopy = explicitIsDefault
        ? reviewTemplateMatchesCurrentCatalogBody(explicit)
        : isAllowedReviewRequestTemplateCopy(explicit);
      if (options.strictExplicitSelection === true) {
        // A new human selection is a choice of copy and media, not permission
        // to choose another review template. Cross-WABA resolution may only
        // return the same exact approved contract for the target sender.
        if (!explicitMatchesMedia || !explicitHasAllowedCopy) return null;
        const exact = await resolveWhatsappTemplateForClinic(explicit, clinicIds[0], { wabaId: targetWabaId });
        return exact && isPrimaryReviewRequestWhatsappTemplateCandidate(exact)
          && isAllowedReviewRequestTemplateCopy(exact)
          && matchesReviewTemplateMedia({ hasImageHeader: templateHasImageHeader(exact), hasPhoto: preferPhoto })
          ? exact : null;
      }
      if (explicitMatchesWaba && explicitMatchesMedia && explicitHasAllowedCopy) {
        return explicit;
      }
      if (explicitIsDefault && plainExplicit.catalog_template_id) {
        const exactReplacement = await WhatsappTemplate.findOne({
          where: {
            is_active: true,
            status: 'APPROVED',
            catalog_template_id: plainExplicit.catalog_template_id,
            ...(targetWabaId ? { waba_id: targetWabaId } : {}),
          },
          include: [{ model: db.WhatsappTemplateCatalog, as: 'catalog', attributes: ['id', 'name', 'display_name', 'body_text', 'variables'], required: false }],
          order: [['updatedAt', 'DESC'], ['id', 'DESC']],
        });
        if (
          exactReplacement
          && isPrimaryReviewRequestWhatsappTemplateCandidate(exactReplacement)
          && reviewTemplateMatchesCurrentCatalogBody(exactReplacement)
          && matchesReviewTemplateMedia({
            hasImageHeader: templateHasImageHeader(exactReplacement),
            hasPhoto: preferPhoto,
          })
        ) {
          return exactReplacement;
        }
      }
      if (explicitIsDefault && !explicitMatchesWaba) {
        const replacement = await WhatsappTemplate.findOne({
          where: {
            is_active: true,
            status: 'APPROVED',
            catalog_template_id: plainExplicit.catalog_template_id || null,
            waba_id: targetWabaId,
          },
          include: [{ model: db.WhatsappTemplateCatalog, as: 'catalog', attributes: ['id', 'name', 'display_name', 'body_text', 'variables'], required: false }],
          order: [['updatedAt', 'DESC'], ['id', 'DESC']],
        });
        if (
          replacement
          && isPrimaryReviewRequestWhatsappTemplateCandidate(replacement)
          && reviewTemplateMatchesCurrentCatalogBody(replacement)
          && matchesReviewTemplateMedia({
            hasImageHeader: templateHasImageHeader(replacement),
            hasPhoto: preferPhoto,
          })
        ) {
          return replacement;
        }
      }
      if (!explicitIsDefault) {
        return null;
      }
    }
    if (options.strictExplicitSelection === true) return null;
    if (explicit && isDefaultReviewRequestWhatsappTemplateIdentity(explicit)) {
      const fallback = await findApprovedReviewWhatsappTemplate(scope, null, options);
      if (fallback) return fallback;
    }
    return null;
  }

  if (options.strictExplicitSelection === true) return null;

  const candidates = await WhatsappTemplate.findAll({
    where: {
      is_active: true,
      status: 'APPROVED',
      [Op.and]: [
        {
          [Op.or]: [
            { clinic_id: { [Op.in]: clinicIds } },
            { clinic_id: null },
          ],
        },
        {
          [Op.or]: [
            { name: { [Op.like]: `%${REVIEW_TEMPLATE_NAME}%` } },
            { name: { [Op.like]: `%${REVIEW_PHOTO_TEMPLATE_NAME}%` } },
            { name: { [Op.like]: '%solicitar_resena%' } },
            { name: { [Op.like]: '%solicitud_resena%' } },
            { name: { [Op.like]: '%solicitud_de_valoracion%' } },
            { name: { [Op.like]: '%solicitud_de_opinion%' } },
            { name: { [Op.like]: '%opinion_tras_visita%' } },
            { display_name: { [Op.like]: '%reseña%' } },
            { display_name: { [Op.like]: '%resena%' } },
            { display_name: { [Op.like]: '%opinión%' } },
            { display_name: { [Op.like]: '%opinion%' } },
            ...(targetWabaId ? [{ waba_id: targetWabaId }] : []),
          ],
        },
      ],
    },
    include: [{ model: db.WhatsappTemplateCatalog, as: 'catalog', attributes: ['id', 'name', 'display_name', 'body_text', 'variables'], required: false }],
    order: [['updatedAt', 'DESC'], ['id', 'DESC']],
  });
  return selectApprovedReviewTemplateCandidate(candidates, {
    clinicIds,
    targetWabaId,
    preferPhoto,
  });
}

function explicitReviewTemplateSelectionError(templateId) {
  const error = new Error('La plantilla de reseñas elegida no está disponible con la imagen y el número emisor actuales. Revisa la imagen y selecciona una plantilla aprobada para ese número.');
  error.code = 'review_whatsapp_template_ineligible';
  error.status = 409;
  error.details = { template_id: Number(templateId) || null };
  return error;
}

function resolveReviewTeamPhotoSelection(body = {}, previous = null, fallback = null) {
  if (body.whatsapp_template_id || body.template_id) {
    // Choosing a text template may explicitly remove the previous image. An
    // empty own field is a deliberate choice; an omitted field retains the
    // existing historical fallback behavior.
    for (const key of ['review_team_photo_url', 'reviewTeamPhotoUrl']) {
      if (Object.prototype.hasOwnProperty.call(body, key)) return normalizeText(body[key] || '') || null;
    }
  }
  return normalizeText(body.review_team_photo_url || body.reviewTeamPhotoUrl || previous || fallback || '') || null;
}

async function waitForReviewRequestDispatchAnchor(campaignId, timeoutMs = 6000) {
  const safeCampaignId = Number(campaignId || 0);
  if (!safeCampaignId) return null;

  const deadline = Date.now() + Math.max(0, Number(timeoutMs || 0));
  do {
    const item = await MarketingPatientListItem.findOne({
      where: {
        list_id: safeCampaignId,
        app_message_id: { [Op.ne]: null },
        conversation_id: { [Op.ne]: null },
      },
      order: [['sent_at', 'DESC'], ['updated_at', 'DESC'], ['id', 'ASC']],
    });
    if (item) {
      const plain = item.get ? item.get({ plain: true }) : item;
      return {
        item_id: plain.id,
        patient_id: plain.paciente_id || null,
        message_id: plain.app_message_id || null,
        app_message_id: plain.app_message_id || null,
        conversation_id: plain.conversation_id || null,
        provider_message_id: plain.provider_message_id || null,
        sent_at: plain.sent_at || null,
        dispatch_status: plain.dispatch_status || null,
      };
    }

    if (Date.now() >= deadline) break;
    await sleep(250);
  } while (true);

  return null;
}

async function hasGoogleReviewUrlForScope(scope) {
  const clinicIds = Array.isArray(scope?.clinicIds) ? scope.clinicIds.filter(Number.isInteger) : [];
  if (!clinicIds.length) return false;
  const checks = await Promise.all(clinicIds.map(async (clinicId) => {
    const clinic = await loadClinicForTemplateVariables(clinicId);
    return !!normalizeText(clinic?.url_dejar_resena);
  }));
  return checks.every(Boolean);
}

async function hasWhatsappConfigForClinic(clinicId) {
  const safeClinicId = Number(clinicId || 0);
  if (!safeClinicId) return false;
  try {
    const config = await whatsappService.getClinicConfig(safeClinicId, {
      purpose: 'review_requests',
    });
    return isWhatsappRoutingConfigAvailable(config);
  } catch (_) {
    return false;
  }
}

async function hasWhatsappConfigForScope(scope) {
  const clinicIds = Array.isArray(scope?.clinicIds) ? scope.clinicIds.filter(Number.isInteger) : [];
  if (!clinicIds.length) return false;
  const checks = await Promise.all(clinicIds.map((clinicId) => hasWhatsappConfigForClinic(clinicId)));
  return checks.every(Boolean);
}

async function buildReviewClinicStatuses(scope, options = {}) {
  const clinicIds = Array.isArray(scope?.clinicIds) ? scope.clinicIds.filter(Number.isInteger) : [];
  if (!clinicIds.length || !Clinica) return [];

  const reviewSource = normalizeReviewRequestSource(options.review_source || options.reviewSource);
  const treatmentIds = parseReviewTreatmentIds(options);
  const clinics = await Clinica.findAll({
    where: { id_clinica: { [Op.in]: clinicIds } },
    attributes: ['id_clinica', 'nombre_clinica'],
    order: [['nombre_clinica', 'ASC']],
    raw: true,
  });

  return Promise.all(clinics.map(async (clinic) => {
    const clinicId = Number(clinic.id_clinica);
    const clinicScope = {
      ...scope,
      scope: 'clinic',
      clinicIds: [clinicId],
      groupId: null,
      isAll: false,
      isValid: true,
    };
    const [candidateItems, approvedTemplate, approvedReminderTemplate, approvedPhotoTemplate, googleReviewUrlAvailable, whatsappAvailable, clinicAutomationTemplate] = await Promise.all([
      options.summary_mode === 'overview' ? Promise.resolve([]) : buildItemsForReviewRequest(clinicScope, {
        review_request: true,
        review_source: reviewSource,
        review_treatment_ids: treatmentIds,
        review_treatment_moment: options.review_treatment_moment || options.reviewTreatmentMoment || null,
        excluded_review_patient_ids: options.excluded_review_patient_ids || options.excludedReviewPatientIds || null,
        review_exclusion_rules: options.review_exclusion_rules || options.reviewExclusionRules || null,
        limit: REVIEW_REQUEST_CANDIDATE_LIMIT,
      }),
      findApprovedReviewWhatsappTemplate(clinicScope),
      findApprovedReviewReminderWhatsappTemplate(clinicScope),
      findApprovedReviewWhatsappTemplate(clinicScope, null, { preferPhoto: true }),
      hasGoogleReviewUrlForScope(clinicScope),
      hasWhatsappConfigForScope(clinicScope),
      getReviewAutomationTemplate(clinicScope, { includeInactive: true }),
    ]);
    const configuredPhotoUrl = normalizeText(
      clinicAutomationTemplate?.review_team_photo_url
      || options.review_team_photo_url
      || options.reviewTeamPhotoUrl
      || ''
    );
    const approvedEffectiveTemplate = configuredPhotoUrl
      ? approvedPhotoTemplate
      : approvedTemplate;
    const templatesReady = !!approvedEffectiveTemplate;
    const ready = !!googleReviewUrlAvailable && !!whatsappAvailable && templatesReady;
    const serializedAutomation = serializeReviewAutomationTemplate(clinicAutomationTemplate);
    const automationEnabled = serializedAutomation?.is_active === true;
    const automationExcludedByOverride = !!clinicAutomationTemplate && !automationEnabled;
    const missing = [
      !googleReviewUrlAvailable ? 'google_review_url' : null,
      !whatsappAvailable ? 'whatsapp_connection' : null,
      !approvedEffectiveTemplate ? 'approved_whatsapp_template' : null,
    ].filter(Boolean);
    const googleLabel = googleReviewUrlAvailable ? 'Ficha lista' : 'Falta Perfil Google';
    const whatsappLabel = whatsappAvailable ? 'WhatsApp conectado' : 'Falta WhatsApp';
    const templateLabel = templatesReady ? 'Plantilla aprobada' : 'Plantilla del sistema pendiente';
    const statusLabel = ready ? 'Lista para enviar' : 'No enviará todavía';
    const statusHint = ready
      ? 'Esta sede tiene Perfil Google, WhatsApp y plantilla aprobada. Puede recibir solicitudes de valoración.'
      : [
          !googleReviewUrlAvailable ? 'Conecta su Perfil Google para generar el enlace correcto de reseña.' : null,
          !whatsappAvailable ? 'Conecta WhatsApp para poder enviar la solicitud.' : null,
          !approvedEffectiveTemplate ? 'ClinicaClick debe tener una plantilla de reseñas aprobada por WhatsApp para esta sede.' : null,
        ].filter(Boolean).join(' ');
    const automationLabel = automationEnabled
      ? (ready ? 'Activa' : 'Configurada, sin enviar')
      : (ready ? 'Lista para activar' : 'Pendiente');
    const automationHint = automationEnabled
      ? (ready
        ? 'La sede pedirá valoraciones automáticamente cuando se cumplan las reglas.'
        : 'La automatización está guardada, pero no enviará reseñas hasta resolver los requisitos pendientes.')
      : (ready
        ? 'Puede activarse desde el interruptor general del grupo.'
        : 'No se ejecutará hasta resolver los requisitos pendientes.');
    const possiblePatients = options.summary_mode === 'overview'
      ? null : candidateItems.filter((item) => !String(item.status || '').startsWith('excluded')).length;

    return {
      clinic_id: clinicId,
      clinic_name: normalizeText(clinic.nombre_clinica) || `Clínica ${clinicId}`,
      possible_patients: possiblePatients,
      google_review_url_available: !!googleReviewUrlAvailable,
      google_status_label: googleLabel,
      whatsapp_available: !!whatsappAvailable,
      whatsapp_status_label: whatsappLabel,
      approved_template_available: templatesReady,
      approved_template_id: approvedEffectiveTemplate?.id || null,
      approved_reminder_template_available: !!approvedReminderTemplate,
      approved_reminder_template_id: approvedReminderTemplate?.id || null,
      approved_photo_template_available: !!approvedPhotoTemplate && templateHasImageHeader(approvedPhotoTemplate),
      approved_photo_template_id: templateHasImageHeader(approvedPhotoTemplate) ? (approvedPhotoTemplate?.id || null) : null,
      template_status_label: templateLabel,
      clinic_automation_enabled: automationEnabled,
      clinic_automation_has_override: !!clinicAutomationTemplate,
      clinic_automation_excluded_by_override: automationExcludedByOverride,
      clinic_automation_template: serializedAutomation,
      status_label: statusLabel,
      status_hint: statusHint,
      automation_label: automationLabel,
      automation_hint: automationHint,
      ready,
      missing,
    };
  }));
}

function buildReviewReadinessExclusion(item, readinessByClinic = new Map()) {
  if (!item || String(item.status || '').startsWith('excluded')) return null;

  const clinicId = Number(item.clinica_id || item.clinic_id || 0) || null;
  if (!clinicId) {
    return {
      status: 'excluded_review_clinic_unassigned',
      exclusion_reason: 'clinica_no_identificada',
      selected: false,
      reason: 'No se ha podido asociar este contacto a una clínica del grupo. Revisa teléfono/email o asigna sede antes de enviar.',
    };
  }

  const clinicStatus = readinessByClinic.get(clinicId);
  if (!clinicStatus) {
    return {
      status: 'excluded_review_clinic_unavailable',
      exclusion_reason: 'clinica_fuera_de_grupo',
      selected: false,
      reason: 'La clínica asociada no está disponible en el grupo seleccionado.',
    };
  }

  if (clinicStatus.ready) return null;

  const missing = Array.isArray(clinicStatus.missing) ? clinicStatus.missing : [];
  const missingLabels = missing.map((key) => {
    if (key === 'google_review_url') return 'ficha Google de reseñas';
    if (key === 'whatsapp_connection') return 'WhatsApp conectado';
    if (key === 'approved_whatsapp_template') return 'plantilla WhatsApp aprobada';
    if (key === 'approved_review_reminder_template') return 'plantilla de recordatorio aprobada';
    return key;
  });
  return {
    status: 'excluded_review_clinic_not_ready',
    exclusion_reason: 'clinica_no_preparada_resenas',
    selected: false,
    reason: `La clínica ${clinicStatus.clinic_name || clinicStatus.clinicName || clinicId} todavía no puede pedir reseñas${missingLabels.length ? `: falta ${missingLabels.join(' y ')}` : '.'}.`,
  };
}

function applyReviewClinicReadinessExclusions(itemPayloads = [], clinicStatuses = []) {
  const readinessByClinic = new Map(
    (clinicStatuses || [])
      .map((status) => [Number(status.clinic_id || status.clinicId || 0), status])
      .filter(([clinicId]) => clinicId)
  );
  if (!readinessByClinic.size) return itemPayloads;

  return itemPayloads.map((item) => {
    const exclusionPatch = buildReviewReadinessExclusion(item, readinessByClinic);
    return exclusionPatch ? { ...item, ...exclusionPatch } : item;
  });
}

async function getMissingGoogleReviews(scope, options = {}) {
  const effectiveScope = applyReviewClinicFilter(scope, options);
  const clinicIds = (effectiveScope?.clinicIds || []).filter(Number.isInteger);
  const locationIds = await resolveReviewBusinessLocationIdsForClinics(clinicIds);
  return { success: true, ...await require('./googleReviewHistory.service').listMissingReviews(db, {
    clinicIds, locationIds, limit: options.limit, offset: options.offset, attribution: options.attribution,
    sort_by: options.sort_by, sort_direction: options.sort_direction,
    period: options.period,
  }) };
}

async function getReviewActivityReport(scope, options = {}) {
  const effectiveScope = applyReviewClinicFilter(scope, options);
  const clinicIds = Array.isArray(effectiveScope?.clinicIds) ? effectiveScope.clinicIds.filter(Number.isInteger) : [];
  const ownership = await resolveReviewBusinessLocationIdsForClinics(clinicIds, { withOwners: true });
  return require('./reviewActivityReport.service').readReport(db, { clinicIds, ...ownership, period: options.period,userId:options.userId,
    resolveEffectiveMappingIds:()=>resolveReviewBusinessLocationIdsForClinics(clinicIds),
    resolveEffectiveMappingIdsForClinic:clinicId=>resolveReviewBusinessLocationIdsForClinics([clinicId]) });
}

async function getAttributedGoogleReviews(scope, options = {}) {
  const effectiveScope = applyReviewClinicFilter(scope, options);
  const clinicIds = (effectiveScope?.clinicIds || []).filter(Number.isInteger);
  return { success: true, ...await require('./googleReviewHistory.service').listAttributedReviews(db, { ...options, clinicIds }) };
}

async function getGoogleReviewPublicationState({ clinicId, listId, itemId }) {
  const clinic = Number(clinicId);
  if (!Number.isInteger(clinic) || clinic <= 0) return { state: 'unknown', reason: 'invalid_clinic' };
  const locationIds = await resolveReviewBusinessLocationIdsForClinics([clinic]);
  return require('./googleReviewPublication.service').checkStoredPublication(db,
    { clinicId: clinic, listId, itemId, locationIds }, require('./googleReviewMatch.service').scoreNameMatch);
}

async function getReviewRequestSummary(scope, options = {}) {
  const overviewOnly = options.summary_mode === 'overview';
  const reviewSource = normalizeReviewRequestSource(options.review_source || options.reviewSource);
  const treatmentIds = parseReviewTreatmentIds(options);
  const importedListId = parseReviewImportListId(options);
  const effectiveScope = applyReviewClinicFilter(scope, options);
  const previewLimit = clampInteger(options.preview_limit || options.previewLimit, 8, 1, 1000);
  const [candidates, treatmentOptions] = await Promise.all([
    overviewOnly ? Promise.resolve([]) : buildItemsForReviewRequest(effectiveScope, {
      review_request: true,
      review_source: reviewSource,
      review_treatment_ids: treatmentIds,
      review_treatment_moment: options.review_treatment_moment || options.reviewTreatmentMoment || null,
      excluded_review_patient_ids: options.excluded_review_patient_ids || options.excludedReviewPatientIds || null,
      review_exclusion_rules: options.review_exclusion_rules || options.reviewExclusionRules || null,
      review_import_list_id: importedListId,
      limit: REVIEW_REQUEST_CANDIDATE_LIMIT,
    }),
    (overviewOnly || importedListId) ? Promise.resolve([]) : buildReviewTreatmentOptions(effectiveScope),
  ]);
  const clinicIds = Array.isArray(effectiveScope?.clinicIds) ? effectiveScope.clinicIds.filter(Number.isInteger) : [];
  if (!clinicIds.length) {
    return {
      success: true,
      summary: {
        audience_evaluated: !overviewOnly,
        possible_patients: overviewOnly ? null : 0,
        candidates_preview: [],
        candidates_preview_total: 0,
        review_exclusions_total: 0,
        review_exclusion_breakdown: [],
        requests_sent: 0,
        active_queue_recipients: 0,
        marketing_opt_outs: 0,
        ratings_1_to_4: 0,
        ratings_5: 0,
        treatment_options: [],
        automation_enabled: false,
        automation_template: null,
        last_request_template: null,
        approved_template_available: false,
        approved_reminder_template_available: false,
        google_review_url_available: false,
        whatsapp_available: false,
      },
    };
  }
  const reviewBusinessLocationIds = await resolveReviewBusinessLocationIdsForClinics(clinicIds);
  const googleReviewScopePredicate = reviewBusinessLocationIds.length
    ? 'r.business_location_id IN (:reviewBusinessLocationIds)'
    : 'r.clinica_id IN (:clinicIds)';
  // Disjoint indexed branches preserve COALESCE's item-over-list precedence
  // without scanning other clinics' recipients for each dashboard metric.
  const reviewItemScopeCte = `WITH review_scope_items AS (
    SELECT id FROM MarketingPatientListItems WHERE clinica_id IN (:clinicIds)
    UNION ALL
    SELECT i.id FROM MarketingPatientLists l
    INNER JOIN MarketingPatientListItems i ON i.list_id = l.id
    WHERE l.clinica_id IN (:clinicIds) AND i.clinica_id IS NULL
  )`;

  const [sentRow] = await db.sequelize.query(
    `
    ${reviewItemScopeCte}
    SELECT COUNT(DISTINCT i.id) AS total
    FROM review_scope_items si
    INNER JOIN MarketingPatientListItems i ON i.id = si.id
    INNER JOIN MarketingPatientLists l ON l.id = i.list_id
    WHERE COALESCE(i.clinica_id, l.clinica_id) IN (:clinicIds)
      AND l.objective_id = :objectiveId
      AND (
        JSON_UNQUOTE(JSON_EXTRACT(l.criteria, '$.review_request')) IN ('true', '1')
        OR JSON_UNQUOTE(JSON_EXTRACT(l.criteria, '$.template_usage')) = 'solicitud_resena'
      )
      AND (
        i.sent_at IS NOT NULL
        OR i.dispatch_status IN ('queued','sending','sent','delivered','read','replied')
      )
      AND NOT EXISTS (
        SELECT 1
        FROM MarketingPatientContactEvents te
        WHERE te.list_id = i.list_id
          AND te.item_id = i.id
          AND te.event_type IN ('mass_campaign_test_sent', 'mass_campaign_test_failed')
      )
    `,
    { replacements: { clinicIds, objectiveId: OBJECTIVE_ID }, type: QueryTypes.SELECT }
  );

  const [activeQueueRow] = await db.sequelize.query(
    `
    ${reviewItemScopeCte}
    SELECT COUNT(DISTINCT CASE
      WHEN i.paciente_id IS NOT NULL THEN CONCAT('patient:', i.paciente_id)
      WHEN REGEXP_REPLACE(COALESCE(i.phone, ''), '[^0-9]', '') <> ''
        THEN CONCAT('phone:', REGEXP_REPLACE(i.phone, '[^0-9]', ''))
      WHEN TRIM(COALESCE(i.email, '')) <> ''
        THEN CONCAT('email:', LOWER(TRIM(i.email)))
      ELSE CONCAT('item:', i.id)
    END) AS total
    FROM review_scope_items si
    INNER JOIN MarketingPatientListItems i ON i.id = si.id
    INNER JOIN MarketingPatientLists l ON l.id = i.list_id
    WHERE COALESCE(i.clinica_id, l.clinica_id) IN (:clinicIds)
      AND l.objective_id = :objectiveId
      AND l.status IN ('scheduled','sending','paused')
      AND (
        JSON_UNQUOTE(JSON_EXTRACT(l.criteria, '$.review_request')) IN ('true', '1')
        OR JSON_UNQUOTE(JSON_EXTRACT(l.criteria, '$.template_usage')) = 'solicitud_resena'
      )
      AND i.selected = TRUE
      AND i.status = 'ready'
      AND i.sent_at IS NULL
      AND (
        i.dispatch_status IS NULL
        OR i.dispatch_status IN ('pending','queued','sending')
      )
      AND NOT EXISTS (
        SELECT 1
        FROM MarketingPatientContactEvents te
        WHERE te.list_id = i.list_id
          AND te.item_id = i.id
          AND te.event_type IN ('mass_campaign_test_sent', 'mass_campaign_test_failed')
      )
    `,
    { replacements: { clinicIds, objectiveId: OBJECTIVE_ID }, type: QueryTypes.SELECT }
  );

  const [reviewOptOutRow] = await db.sequelize.query(
    `
    ${reviewItemScopeCte}
    SELECT COUNT(DISTINCT COALESCE(
      CASE WHEN i.paciente_id IS NOT NULL THEN CONCAT('p:', i.paciente_id) END,
      CASE WHEN NULLIF(TRIM(i.phone), '') IS NOT NULL THEN CONCAT('ph:', TRIM(REPLACE(REPLACE(REPLACE(REPLACE(i.phone, '+', ''), ' ', ''), '-', ''), '.', ''))) END,
      CONCAT('i:', i.id)
    )) AS total
    FROM review_scope_items si
    INNER JOIN MarketingPatientListItems i ON i.id = si.id
    INNER JOIN MarketingPatientLists l ON l.id = i.list_id
    WHERE COALESCE(i.clinica_id, l.clinica_id) IN (:clinicIds)
      AND l.objective_id = :objectiveId
      AND (
        JSON_UNQUOTE(JSON_EXTRACT(l.criteria, '$.review_request')) IN ('true', '1')
        OR JSON_UNQUOTE(JSON_EXTRACT(l.criteria, '$.template_usage')) = 'solicitud_resena'
      )
      AND (i.opt_out_at IS NOT NULL OR i.exclusion_reason = 'opt_out' OR i.status = 'excluded_opt_out')
    `,
    { replacements: { clinicIds, objectiveId: OBJECTIVE_ID }, type: QueryTypes.SELECT }
  );

  const reviewRatingsCte = `
    WITH review_ratings AS (
      SELECT
        e.id,
        e.list_id,
        e.item_id,
        e.paciente_id AS event_paciente_id,
        e.payload,
        e.occurred_at,
        i.paciente_id AS item_paciente_id,
        i.name AS item_name,
        i.phone AS item_phone,
        i.email AS item_email,
        i.conversation_id AS conversation_id,
        i.sent_at AS sent_at,
        COALESCE(i.clinica_id, l.clinica_id) AS clinic_id,
        cl.nombre_clinica AS clinic_name,
        p.nombre AS paciente_nombre,
        p.apellidos AS paciente_apellidos,
        ROW_NUMBER() OVER (
          PARTITION BY COALESCE(
            CASE WHEN COALESCE(e.paciente_id, i.paciente_id) IS NOT NULL THEN CONCAT('p:', COALESCE(e.paciente_id, i.paciente_id)) END,
            CASE WHEN NULLIF(TRIM(i.phone), '') IS NOT NULL THEN CONCAT('ph:', TRIM(REPLACE(REPLACE(REPLACE(REPLACE(i.phone, '+', ''), ' ', ''), '-', ''), '.', ''))) END,
            CASE WHEN NULLIF(TRIM(i.email), '') IS NOT NULL THEN CONCAT('em:', LOWER(TRIM(i.email))) END,
            CASE WHEN NULLIF(TRIM(i.name), '') IS NOT NULL THEN CONCAT('nm:', LOWER(TRIM(i.name))) END,
            CONCAT('event:', e.id)
          )
          ORDER BY e.occurred_at DESC, e.id DESC
        ) AS contact_rank
      FROM MarketingPatientContactEvents e
      INNER JOIN MarketingPatientLists l ON l.id = e.list_id
      INNER JOIN MarketingPatientListItems i ON i.id = e.item_id
      LEFT JOIN Pacientes p ON p.id_paciente = COALESCE(e.paciente_id, i.paciente_id)
      LEFT JOIN Clinicas cl ON cl.id_clinica = COALESCE(i.clinica_id, l.clinica_id)
      WHERE l.objective_id = :objectiveId
        AND COALESCE(i.clinica_id, l.clinica_id) IN (:clinicIds)
        AND (
          JSON_UNQUOTE(JSON_EXTRACT(l.criteria, '$.review_request')) IN ('true', '1')
          OR JSON_UNQUOTE(JSON_EXTRACT(l.criteria, '$.template_usage')) = 'solicitud_resena'
        )
        AND (
          i.sent_at IS NOT NULL
          OR i.dispatch_status IN ('queued','sending','sent','delivered','read','replied')
        )
        AND NOT EXISTS (
          SELECT 1
          FROM MarketingPatientContactEvents te
          WHERE te.list_id = i.list_id
            AND te.item_id = i.id
            AND te.event_type IN ('mass_campaign_test_sent', 'mass_campaign_test_failed')
        )
        AND e.event_type IN ('review_rating_received', 'review_request_rating')
        AND CAST(JSON_UNQUOTE(JSON_EXTRACT(e.payload, '$.rating')) AS UNSIGNED) BETWEEN 1 AND 5
    )
  `;

  const [ratingsRow] = await db.sequelize.query(
    `
    ${reviewRatingsCte}
    SELECT
      SUM(CASE WHEN CAST(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.rating')) AS UNSIGNED) BETWEEN 1 AND 4 THEN 1 ELSE 0 END) AS ratings_1_to_4,
      SUM(CASE WHEN CAST(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.rating')) AS UNSIGNED) = 5 THEN 1 ELSE 0 END) AS ratings_5
    FROM review_ratings
    WHERE contact_rank = 1
    `,
    { replacements: { clinicIds, objectiveId: OBJECTIVE_ID }, type: QueryTypes.SELECT }
  );

  const reviewHistory = require('./googleReviewHistory.service');
  const historicalMatches = await reviewHistory.countHistoricalMatches(db, clinicIds);
  const missingReviews = await reviewHistory.listMissingReviews(db, { clinicIds, locationIds: reviewBusinessLocationIds });

  const recentPrivateRatings = await db.sequelize.query(
    `
    ${reviewRatingsCte}
    SELECT
      COALESCE(rr.item_name, CONCAT_WS(' ', rr.paciente_nombre, rr.paciente_apellidos), 'Paciente') AS patient_name,
      COALESCE(rr.event_paciente_id, rr.item_paciente_id) AS patient_id,
      rr.conversation_id AS conversation_id,
      rr.clinic_id AS clinic_id,
      rr.clinic_name AS clinic_name,
      CAST(JSON_UNQUOTE(JSON_EXTRACT(rr.payload, '$.rating')) AS UNSIGNED) AS rating,
      (
        SELECT JSON_UNQUOTE(JSON_EXTRACT(f.payload, '$.content'))
        FROM MarketingPatientContactEvents f
        WHERE f.list_id = rr.list_id
          AND f.item_id = rr.item_id
          AND f.event_type = 'review_private_feedback_received'
          AND JSON_UNQUOTE(JSON_EXTRACT(f.payload, '$.content')) IS NOT NULL
          AND NOT EXISTS (
            SELECT 1
            FROM MarketingPatientContactEvents re
            WHERE re.list_id = f.list_id
              AND re.item_id = f.item_id
              AND re.event_type IN ('review_rating_received', 'review_request_rating')
              AND JSON_UNQUOTE(JSON_EXTRACT(re.payload, '$.inbound_message_id')) = JSON_UNQUOTE(JSON_EXTRACT(f.payload, '$.inbound_message_id'))
          )
        ORDER BY f.occurred_at DESC
        LIMIT 1
      ) AS reason,
      (
        SELECT r.comment
        FROM MarketingPatientContactEvents gm
        INNER JOIN BusinessProfileReviews r ON r.matched_contact_event_id = gm.id
        WHERE gm.list_id = rr.list_id
          AND gm.item_id = rr.item_id
          AND gm.event_type = 'google_review_matched'
        ORDER BY r.create_time DESC
        LIMIT 1
      ) AS google_review_comment,
      (
        SELECT r.reviewer_name
        FROM MarketingPatientContactEvents gm
        INNER JOIN BusinessProfileReviews r ON r.matched_contact_event_id = gm.id
        WHERE gm.list_id = rr.list_id
          AND gm.item_id = rr.item_id
          AND gm.event_type = 'google_review_matched'
        ORDER BY r.create_time DESC
        LIMIT 1
      ) AS google_reviewer_name,
      EXISTS (
        SELECT 1
        FROM MarketingPatientContactEvents gm
        WHERE gm.list_id = rr.list_id
          AND gm.item_id = rr.item_id
          AND gm.event_type = 'google_review_matched'
      ) AS google_review_matched,
      rr.occurred_at
    FROM review_ratings rr
    WHERE rr.contact_rank = 1
    ORDER BY rr.occurred_at DESC
    LIMIT 50
    `,
    { replacements: { clinicIds, objectiveId: OBJECTIVE_ID }, type: QueryTypes.SELECT }
  );

  const reviewResponseHeatmapRows = await db.sequelize.query(
    `
    ${reviewRatingsCte}
    SELECT
      CASE
        WHEN MONTH(COALESCE(sent_at, occurred_at)) IN (12, 1, 2) THEN 'winter'
        WHEN MONTH(COALESCE(sent_at, occurred_at)) IN (6, 7, 8) THEN 'summer'
        ELSE 'other'
      END AS season,
      WEEKDAY(occurred_at) AS weekday,
      HOUR(occurred_at) AS hour,
      COUNT(*) AS total
    FROM review_ratings
    WHERE contact_rank = 1
    GROUP BY season, WEEKDAY(occurred_at), HOUR(occurred_at)
    ORDER BY season, weekday, hour
    `,
    { replacements: { clinicIds, objectiveId: OBJECTIVE_ID }, type: QueryTypes.SELECT }
  );

  const [googleRatingRow] = await db.sequelize.query(
    `
    SELECT
      COUNT(*) AS total_reviews,
      SUM(CAST(star_rating AS UNSIGNED)) AS rating_sum,
      AVG(CAST(star_rating AS UNSIGNED)) AS average_rating,
      SUM(CASE WHEN CAST(star_rating AS UNSIGNED) = 5 THEN 1 ELSE 0 END) AS five_star_reviews
    FROM BusinessProfileReviews r
    WHERE ${googleReviewScopePredicate}
      AND r.google_missing_at IS NULL
      AND CAST(star_rating AS UNSIGNED) BETWEEN 1 AND 5
    `,
    { replacements: { clinicIds, reviewBusinessLocationIds }, type: QueryTypes.SELECT }
  );

  const [automationTemplate, lastRequestTemplate, approvedReviewTemplate, approvedReminderTemplate, approvedPhotoReviewTemplate, googleReviewUrlAvailable, clinicStatuses] = await Promise.all([
    getReviewAutomationTemplate(scope, { includeInactive: true }),
    getLastReviewRequestTemplateForScope(effectiveScope),
    findApprovedReviewWhatsappTemplate(effectiveScope),
    findApprovedReviewReminderWhatsappTemplate(effectiveScope),
    findApprovedReviewWhatsappTemplate(effectiveScope, null, { preferPhoto: true }),
    hasGoogleReviewUrlForScope(effectiveScope),
    scope?.scope === 'group' ? buildReviewClinicStatuses(scope, options) : Promise.resolve([]),
  ]);
  const groupReadyClinics = clinicStatuses.filter((clinic) => clinic.ready);
  const whatsappAvailable = scope?.scope === 'group'
    ? groupReadyClinics.length > 0
    : await hasWhatsappConfigForScope(effectiveScope);
  const candidatePool = sortReviewRequestItemsByRecentCare(scope?.scope === 'group'
    ? applyReviewClinicReadinessExclusions(candidates, clinicStatuses)
    : candidates);
  const summaryCandidates = candidatePool.filter((item) => !String(item.status || '').startsWith('excluded'));
  const excludedCandidates = candidatePool.filter((item) => String(item.status || '').startsWith('excluded'));
  const reviewExclusionBreakdown = Array.from(excludedCandidates.reduce((counts, item) => {
    const label = normalizeText(item?.reason)
      || (item?.exclusion_reason === 'manual' ? 'Excluido manualmente' : 'Exclusión automática');
    counts.set(label, (counts.get(label) || 0) + 1);
    return counts;
  }, new Map()).entries())
    .map(([label, count]) => ({ label, count }))
    .sort((left, right) => right.count - left.count || left.label.localeCompare(right.label, 'es'));
  const groupApprovedTemplate = groupReadyClinics.find((clinic) => clinic.approved_template_id)
    || clinicStatuses.find((clinic) => clinic.approved_template_id)
    || null;
  const serializedAutomationTemplate = serializeReviewAutomationTemplate(automationTemplate);
  const configuredReviewPhotoUrl = normalizeText(
    serializedAutomationTemplate?.review_team_photo_url
    || lastRequestTemplate?.review_team_photo_url
    || options.review_team_photo_url
    || options.reviewTeamPhotoUrl
    || ''
  );
  const effectiveApprovedReviewTemplate = configuredReviewPhotoUrl
    ? approvedPhotoReviewTemplate
    : approvedReviewTemplate;
  const effectiveApprovedTemplateId = effectiveApprovedReviewTemplate?.id
    || groupApprovedTemplate?.approved_template_id
    || null;
  const groupApprovedReminderTemplate = groupReadyClinics.find((clinic) => clinic.approved_reminder_template_id)
    || clinicStatuses.find((clinic) => clinic.approved_reminder_template_id)
    || null;
  const effectiveApprovedReminderTemplateId = approvedReminderTemplate?.id || groupApprovedReminderTemplate?.approved_reminder_template_id || null;
  const groupApprovedPhotoTemplate = groupReadyClinics.find((clinic) => clinic.approved_photo_template_id)
    || clinicStatuses.find((clinic) => clinic.approved_photo_template_id)
    || null;
  const approvedPhotoTemplateHasImage = !!approvedPhotoReviewTemplate && templateHasImageHeader(approvedPhotoReviewTemplate);
  const effectiveApprovedPhotoTemplateId = approvedPhotoTemplateHasImage
    ? (approvedPhotoReviewTemplate?.id || null)
    : (groupApprovedPhotoTemplate?.approved_photo_template_id || null);
  const groupAutomationTemplates = clinicStatuses
    .filter((clinic) => clinic.clinic_automation_enabled && clinic.clinic_automation_template)
    .map((clinic) => clinic.clinic_automation_template);
  const effectiveAutomationTemplate = scope?.scope === 'group'
    ? (groupAutomationTemplates[0] || null)
    : serializedAutomationTemplate;
  const automationEnabled = scope?.scope === 'group'
    ? groupReadyClinics.length > 0 && groupReadyClinics.every((clinic) => clinic.clinic_automation_enabled === true)
    : serializedAutomationTemplate?.is_active === true;
  const googleRatingSummary = buildGoogleRatingSummary(googleRatingRow || {});

  if (!overviewOnly && effectiveScope.reviewCareAuthority) {
    await guardReviewCare(effectiveScope, { criteria: { review_care_version: 1 } }, candidates);
  }

  return {
    success: true,
    summary: {
      audience_evaluated: !overviewOnly,
      possible_patients: overviewOnly ? null : summaryCandidates.length,
      candidates_preview: candidatePool.slice(0, previewLimit).map(item => serializeItem(item, { allowReviewCare: !!effectiveScope.reviewCareAuthority })),
      care_dates_available: candidates.filter(item => !!resolveLastAttendedAppointmentDate(item)).length,
      candidates_preview_total: candidatePool.length,
      candidates_preview_limit: previewLimit,
      review_send_order: 'recent_care_desc',
      review_send_order_label: 'Se enviará primero a los pacientes con fecha de tratamiento o visita más reciente.',
      review_exclusions_total: excludedCandidates.length,
      review_exclusion_breakdown: reviewExclusionBreakdown,
      treatment_options: treatmentOptions,
      requests_sent: Number(sentRow?.total || 0),
      active_queue_recipients: Number(activeQueueRow?.total || 0),
      marketing_opt_outs: Number(reviewOptOutRow?.total || 0),
      ratings_1_to_4: Number(ratingsRow?.ratings_1_to_4 || 0),
      ratings_5: Number(ratingsRow?.ratings_5 || 0),
      google_reviews_matched: historicalMatches,
      google_review_history: missingReviews,
      google_reviews_attributed: historicalMatches,
      low_rating_reasons: (recentPrivateRatings || [])
        .map((row) => ({
          patient_name: normalizeText(row.patient_name) || 'Paciente',
          patient_id: Number(row.patient_id || 0) || null,
          conversation_id: Number(row.conversation_id || 0) || null,
          clinic_id: Number(row.clinic_id || 0) || null,
          clinic_name: normalizeText(row.clinic_name) || null,
          rating: Number(row.rating || 0) || null,
          reason: buildReviewRatingSummaryText(row).slice(0, 700),
          google_review_comment: normalizeText(row.google_review_comment || '') || null,
          google_reviewer_name: normalizeText(row.google_reviewer_name || '') || null,
          google_review_matched: row.google_review_matched === true || row.google_review_matched === 1,
          occurred_at: row.occurred_at || null,
        }))
        .filter((row) => row.rating),
      review_response_heatmaps: buildReviewResponseHeatmaps(reviewResponseHeatmapRows || []),
      google_rating_summary: googleRatingSummary,
      automation_enabled: automationEnabled,
      automation_template: effectiveAutomationTemplate,
      last_request_template: lastRequestTemplate,
      approved_template_available: !!effectiveApprovedTemplateId,
      approved_template_id: effectiveApprovedTemplateId,
      approved_template_snapshot: effectiveApprovedReviewTemplate
        ? buildTemplateSnapshot(effectiveApprovedReviewTemplate)
        : null,
      approved_reminder_template_available: !!effectiveApprovedReminderTemplateId,
      approved_reminder_template_id: effectiveApprovedReminderTemplateId,
      approved_photo_template_available: !!effectiveApprovedPhotoTemplateId,
      approved_photo_template_id: effectiveApprovedPhotoTemplateId,
      approved_photo_template_snapshot: approvedPhotoTemplateHasImage ? buildTemplateSnapshot(approvedPhotoReviewTemplate) : null,
      google_review_url_available: googleReviewUrlAvailable,
      whatsapp_available: whatsappAvailable,
      clinic_statuses: clinicStatuses,
      group_total_clinics: clinicStatuses.length || null,
      group_ready_clinics: groupReadyClinics.length,
      group_blocked_clinics: clinicStatuses.length ? clinicStatuses.length - groupReadyClinics.length : null,
    },
  };
}

function buildReviewAutomationTemplateIdentity(scope) {
  const clinicIds = Array.isArray(scope?.clinicIds) ? scope.clinicIds.filter(Number.isInteger) : [];
  if (clinicIds.length === 1) {
    return {
      template_key: `review_request_after_completed__clinic_${clinicIds[0]}`,
      public_id: `flw_review_req_clinic_${clinicIds[0]}`,
      clinic_id: clinicIds[0],
      group_id: null,
    };
  }
  const err = new Error('Activa la automatización de reseñas para una clínica o un grupo concreto.');
  err.status = 400;
  throw err;
}

async function buildReviewAutomationDisplayName(scope) {
  const clinicIds = Array.isArray(scope?.clinicIds) ? scope.clinicIds.filter(Number.isInteger) : [];
  if (clinicIds.length === 1) {
    const clinic = await Clinica.findByPk(clinicIds[0], {
      attributes: ['id_clinica', 'nombre_clinica'],
      raw: true,
    });
    const clinicName = normalizeText(clinic?.nombre_clinica || '');
    return `Reseñas automáticas · Clínica: ${clinicName || `Clínica ${clinicIds[0]}`}`;
  }
  return 'Reseñas automáticas · Clínica';
}

function buildClinicReviewScopeFromGroup(scope, clinicId) {
  return {
    ...scope,
    scope: 'clinic',
    clinicIds: [clinicId],
    groupId: null,
    isAll: false,
    isValid: true,
  };
}

function buildReviewAutomationNodes({
  reviewSource,
  reviewDelay,
  reviewThreshold,
  whatsappTemplateId = null,
  reviewGiftEnabled = false,
  reviewGiftDescription = '',
  reviewDisplayClinicName = '',
  reviewSenderName = '',
  reviewTeamPhotoUrl = '',
  reviewTeamPhotoOverlayColor = publicMediaPersonalizationService.DEFAULT_OVERLAY_COLOR,
  reviewTeamMembersText = '',
}) {
  const threshold = normalizeReviewThreshold(reviewThreshold);
  const initialDelayHours = reviewDelayToHours(reviewDelay, null);
  if (initialDelayHours === null) {
    throw new Error('review_delay_required');
  }
  const giftEnabled = reviewGiftEnabled === true || String(reviewGiftEnabled || '').toLowerCase() === 'true';
  return [
    {
      id: 'N1',
      type: 'trigger/appointment_completed',
      config: {
        event_name: REVIEW_AUTOMATION_TRIGGER,
      },
      outputs: { on_success: 'N2' },
      position: { x: 120, y: 120 },
    },
    {
      id: 'N2',
      type: 'delay/fixed',
      config: {
        duration: initialDelayHours,
        unit: 'hours',
      },
      outputs: { on_complete: 'N3' },
      position: { x: 120, y: 280 },
    },
    {
      id: 'N3',
      type: REVIEW_AUTOMATION_ACTION,
      config: {
        review_source: normalizeReviewRequestSource(reviewSource),
        review_threshold: threshold,
        whatsapp_template_id: Number(whatsappTemplateId || 0) || null,
        template_name: REVIEW_TEMPLATE_NAME,
        review_gift_enabled: giftEnabled,
        review_gift_description: giftEnabled ? normalizeText(reviewGiftDescription || '') : null,
        review_display_clinic_name: normalizeText(reviewDisplayClinicName || '') || null,
        review_sender_name: normalizeText(reviewSenderName || '') || null,
        review_team_photo_url: normalizeText(reviewTeamPhotoUrl || '') || null,
        review_team_photo_overlay_color: publicMediaPersonalizationService.normalizeHexColor(reviewTeamPhotoOverlayColor),
        review_team_members_text: normalizeText(reviewTeamMembersText || '') || null,
        require_message_anchor_for_wait: true,
        wait_for_message_ms: 6000,
      },
      outputs: { on_success: 'N4', on_fail: null },
      position: { x: 120, y: 440 },
    },
    {
      id: 'N4',
      type: 'delay/wait_response',
      config: {
        timeout_duration: 24,
        timeout_unit: 'hours',
        listens_to_node_id: 'N3',
        response_buffer_enabled: true,
      },
      outputs: { on_response: 'N5', on_timeout: 'N9' },
      position: { x: 120, y: 600 },
    },
    {
      id: 'N5',
      type: 'condition/field_check',
      config: {
        mode: 'simple',
        left_ref: {
          source: 'context',
          path: 'last_response_context.response_rating',
          value_type: 'number',
          label: 'Valoración del paciente',
        },
        operator: 'exists',
        right_value: null,
      },
      outputs: { on_true: 'N8', on_false: 'N13' },
      position: { x: 430, y: 600 },
    },
    {
      id: 'N8',
      type: 'condition/field_check',
      config: {
        mode: 'simple',
        left_ref: {
          source: 'context',
          path: 'last_response_context.response_rating',
          value_type: 'number',
          label: 'Valoración del paciente',
        },
        operator: 'greater_than_or_equals',
        right_value: threshold,
      },
      outputs: { on_true: 'N6', on_false: 'N7' },
      position: { x: 610, y: 500 },
    },
    {
      id: 'N6',
      type: REVIEW_FOLLOWUP_AUTOMATION_ACTION,
      config: {
        followup_kind: 'google_review',
        review_threshold: threshold,
      },
      outputs: { on_success: null },
      position: { x: 720, y: 500 },
    },
    {
      id: 'N7',
      type: REVIEW_FOLLOWUP_AUTOMATION_ACTION,
      config: {
        followup_kind: 'private_feedback',
        review_threshold: threshold,
      },
      outputs: { on_success: null },
      position: { x: 720, y: 700 },
    },
    {
      id: 'N13',
      type: 'condition/ai_analysis',
      config: {
        preset_key: 'review_response_classifier',
        instruction: 'Clasifica la intención de la respuesta del paciente a la solicitud de reseña.',
        context_sources: [
          { key: 'respuesta', path: '{{last_response_context.response_text}}' },
        ],
        output_fields: [
          { name: 'response_intent', type: 'string', description: 'rating, marketing_opt_out, wrong_recipient, review_refusal o ambiguous' },
          { name: 'response_rating', type: 'number', description: 'Valoración de 1 a 5 o 0 si no existe' },
          { name: 'confidence', type: 'number', description: 'Confianza entre 0 y 1' },
          { name: 'reason', type: 'string', description: 'Motivo breve de la clasificación' },
        ],
        mode: 'quick_qa',
        max_tokens: 180,
      },
      outputs: { on_success: 'N14', on_fail: 'N14' },
      position: { x: 610, y: 800 },
    },
    {
      id: 'N14',
      type: 'action/process_review_response_classification',
      config: { source_node_id: 'N13' },
      outputs: { on_success: 'N15' },
      position: { x: 850, y: 800 },
    },
    {
      id: 'N15',
      type: 'condition/field_check',
      config: {
        mode: 'simple',
        left_ref: {
          source: 'context',
          path: 'outputs.N14.response_intent',
          value_type: 'string',
          label: 'Intención clasificada',
        },
        operator: 'equals',
        right_value: 'rating',
      },
      outputs: { on_true: 'N16', on_false: null },
      position: { x: 1080, y: 800 },
    },
    {
      id: 'N16',
      type: 'condition/field_check',
      config: {
        mode: 'simple',
        left_ref: {
          source: 'context',
          path: 'outputs.N14.response_rating',
          value_type: 'number',
          label: 'Valoración clasificada',
        },
        operator: 'greater_than_or_equals',
        right_value: threshold,
      },
      outputs: { on_true: 'N6', on_false: 'N7' },
      position: { x: 1280, y: 800 },
    },
    {
      id: 'N9',
      type: 'action/request_review_reminder',
      config: {
        list_id: '{{outputs.N3.list_id}}',
        item_id: '{{outputs.N3.item_id}}',
        previous_message_id: '{{outputs.N3.message_id}}',
        template_name: REVIEW_REMINDER_TEMPLATE_NAME,
        reminder_policy: 'after_24h',
      },
      outputs: { on_success: 'N10', on_fail: 'N12' },
      position: { x: 120, y: 760 },
    },
    {
      id: 'N10',
      type: 'delay/wait_response',
      config: {
        timeout_duration: 24,
        timeout_unit: 'hours',
        listens_to_node_id: 'N9',
        response_buffer_enabled: true,
      },
      outputs: { on_response: 'N5', on_timeout: 'N12' },
      position: { x: 120, y: 920 },
    },
    {
      id: 'N12',
      type: REVIEW_NO_RESPONSE_AUTOMATION_ACTION,
      config: {
        list_id: '{{outputs.N3.list_id}}',
        item_id: '{{outputs.N3.item_id}}',
        reason: 'sin_respuesta_tras_recordatorio',
      },
      outputs: { on_success: null },
      position: { x: 120, y: 1080 },
    },
  ];
}

async function upsertReviewRequestAutomationForClinic(scope, body = {}, userId = null) {
  if (!AutomationFlowTemplateV2) {
    const err = new Error('El motor de automatizaciones V2 no está disponible.');
    err.status = 503;
    throw err;
  }

  const enabled = body.enabled === true || body.active === true || body.is_active === true;
  const saveConfiguration = body.save_configuration === true || body.saveConfiguration === true;
  const identity = buildReviewAutomationTemplateIdentity(scope);
  const existing = await AutomationFlowTemplateV2.findOne({
    where: { template_key: identity.template_key },
    order: [['version', 'DESC'], ['id', 'DESC']],
  });
  if (!enabled && existing && !saveConfiguration) {
    const row = await existing.update({ is_active: false });
    const serializedTemplate = serializeReviewAutomationTemplate(row);
    return {
      success: true,
      automation_enabled: false,
      automation_configured: serializedTemplate.configured === true,
      configuration_errors: serializedTemplate.configuration_errors || [],
      automation_template: serializedTemplate,
      warnings: serializedTemplate.configured === true
        ? []
        : ['review_automation_configuration_missing'],
    };
  }
  const existingConfiguration = existing
    ? inspectExplicitReviewAutomation(existing, {
      clinicId: scope?.clinicIds?.[0],
      requireActive: false,
    })
    : null;
  const requestedReviewSource = normalizeText(body.review_source || body.reviewSource || '');
  const reviewSource = requestedReviewSource
    ? normalizeReviewRequestSource(requestedReviewSource)
    : existingConfiguration?.review_source || null;
  const reviewDelay = normalizeReviewDelay(
    body.review_delay || body.reviewDelay,
    existingConfiguration?.review_delay || null
  );
  const reviewThreshold = 5;
  const whatsappTemplateId = Number(body.whatsapp_template_id || body.template_id || 0) || null;
  const reviewGiftEnabled = body.review_gift_enabled === true
    || body.reviewGiftEnabled === true
    || String(body.review_gift_enabled ?? body.reviewGiftEnabled ?? '').toLowerCase() === 'true';
  const reviewGiftDescription = normalizeText(body.review_gift_description || body.reviewGiftDescription || '');
  const reviewDisplayClinicName = normalizeText(body.review_display_clinic_name || body.reviewDisplayClinicName || '');
  const reviewSenderName = normalizeText(body.review_sender_name || body.reviewSenderName || '');
  const reviewTeamPhotoUrl = resolveReviewTeamPhotoSelection(body);
  const reviewTeamPhotoOverlayColor = publicMediaPersonalizationService.normalizeHexColor(
    body.review_team_photo_overlay_color || body.reviewTeamPhotoOverlayColor
  );
  const reviewTeamMembersText = normalizeText(body.review_team_members_text || body.reviewTeamMembersText || '');
  const reviewTemplateSelectionOptions = {
    preferPhoto: isHttpsUrl(reviewTeamPhotoUrl),
    strictExplicitSelection: !!(body.whatsapp_template_id || body.template_id),
  };

  let approvedTemplate = null;
  if (whatsappTemplateId || reviewTemplateSelectionOptions.strictExplicitSelection) {
    approvedTemplate = await findApprovedReviewWhatsappTemplate(
      scope,
      whatsappTemplateId,
      reviewTemplateSelectionOptions
    );
    if (!approvedTemplate) {
      if (reviewTemplateSelectionOptions.strictExplicitSelection) throw explicitReviewTemplateSelectionError(whatsappTemplateId);
      const err = reviewTemplateSelectionOptions.preferPhoto
        ? new Error('La foto está configurada, pero la plantilla de reseñas con imagen todavía no está aprobada por Meta.')
        : new Error('Selecciona una plantilla de reseñas aprobada por Meta.');
      err.status = 409;
      err.details = {
        reason: reviewTemplateSelectionOptions.preferPhoto
          ? 'review_photo_template_not_approved'
          : 'review_template_not_approved',
      };
      throw err;
    }
  }

  if (!enabled && !existing && !saveConfiguration) {
    const [approvedReviewTemplate, approvedReminderTemplate, googleReviewUrlAvailable, whatsappAvailable] = await Promise.all([
      findApprovedReviewWhatsappTemplate(scope, whatsappTemplateId || null, reviewTemplateSelectionOptions),
      findApprovedReviewReminderWhatsappTemplate(scope),
      hasGoogleReviewUrlForScope(scope),
      hasWhatsappConfigForScope(scope),
    ]);
    const templatesReady = !!approvedReviewTemplate;
    return {
      success: true,
      automation_enabled: false,
      automation_template: null,
      approved_template_available: templatesReady,
      approved_template_id: approvedReviewTemplate?.id || null,
      approved_reminder_template_available: !!approvedReminderTemplate,
      approved_reminder_template_id: approvedReminderTemplate?.id || null,
      google_review_url_available: googleReviewUrlAvailable,
      whatsapp_available: whatsappAvailable,
      warnings: [
        !approvedReviewTemplate ? 'template_not_approved' : null,
        !googleReviewUrlAvailable ? 'google_review_url_missing' : null,
        !whatsappAvailable ? 'whatsapp_missing' : null,
      ].filter(Boolean),
    };
  }

  const [readyApprovedTemplate, readyGoogleReviewUrlAvailable, readyWhatsappAvailable] = await Promise.all([
    findApprovedReviewWhatsappTemplate(scope, whatsappTemplateId || null, reviewTemplateSelectionOptions),
    hasGoogleReviewUrlForScope(scope),
    hasWhatsappConfigForScope(scope),
  ]);
  if ((enabled || saveConfiguration) && (!reviewSource || !reviewDelay)) {
    const err = new Error('Configura cuándo se solicita la reseña y cuánto debe esperar el sistema antes de activar la automatización.');
    err.status = 409;
    err.details = {
      reason: 'review_automation_configuration_missing',
      warnings: [
        !reviewSource ? 'review_source_missing' : null,
        !reviewDelay ? 'review_delay_missing' : null,
      ].filter(Boolean),
    };
    throw err;
  }
  if ((enabled || saveConfiguration) && !reviewSenderName) {
    const err = new Error('Indica el remitente que firma la solicitud de reseña antes de activar la automatización.');
    err.status = 409;
    err.details = { reason: 'review_automation_requirements_missing', warnings: ['sender_name_missing'] };
    throw err;
  }
  if ((enabled || saveConfiguration) && !readyApprovedTemplate) {
    const err = new Error('Selecciona una plantilla de reseñas aprobada por Meta antes de guardar esta automatización.');
    err.status = 409;
    err.details = { reason: 'review_automation_configuration_missing', warnings: ['template_not_approved'] };
    throw err;
  }
  if (enabled && (!readyGoogleReviewUrlAvailable || !readyWhatsappAvailable)) {
    const warnings = [
      !readyApprovedTemplate ? 'template_not_approved' : null,
      !readyGoogleReviewUrlAvailable ? 'google_review_url_missing' : null,
      !readyWhatsappAvailable ? 'whatsapp_missing' : null,
    ].filter(Boolean);
    const err = new Error('No se puede activar la automatización hasta conectar Perfil Google, WhatsApp y tener aprobada la plantilla de reseñas.');
    err.status = 409;
    err.details = { reason: 'review_automation_requirements_missing', warnings };
    throw err;
  }
  const now = new Date();
  const nodes = buildReviewAutomationNodes({
    reviewSource,
    reviewDelay,
    reviewThreshold,
    whatsappTemplateId: whatsappTemplateId || approvedTemplate?.id || readyApprovedTemplate?.id || null,
    reviewGiftEnabled,
    reviewGiftDescription,
    reviewDisplayClinicName,
    reviewSenderName,
    reviewTeamPhotoUrl,
    reviewTeamPhotoOverlayColor,
    reviewTeamMembersText,
  });
  const displayName = await buildReviewAutomationDisplayName(scope);
  const payload = {
    ...identity,
    version: existing ? Number(existing.version || 0) + 1 : 2,
    engine_version: 'v2',
    name: displayName,
    description: `Espera ${reviewDelayToHours(reviewDelay, 0)}h tras el evento configurado, pide al paciente una valoración con escala 5 a 1 y deriva a Google solo si responde 5/5.`,
    trigger_type: REVIEW_AUTOMATION_TRIGGER,
    trigger_config: {
      event_name: REVIEW_AUTOMATION_TRIGGER,
      managed_feature: REVIEW_AUTOMATION_MANAGED_FEATURE,
      configured: true,
      configuration_version: REVIEW_AUTOMATION_CONFIGURATION_VERSION,
      review_source: reviewSource,
      review_delay: reviewDelay,
      initial_delay_hours: reviewDelayToHours(reviewDelay, 0),
    },
    is_active: enabled,
    is_system: false,
    entry_node_id: 'N1',
    nodes,
    published_at: now,
    published_by: userId || 1,
    created_by: existing?.created_by || userId || 1,
  };

  const row = await db.sequelize.transaction(async (transaction) => {
    if (existing) {
      await existing.update({ is_active: false }, { transaction });
    }
    return AutomationFlowTemplateV2.create(payload, { transaction });
  });
  const serializedTemplate = serializeReviewAutomationTemplate(row);
  const [approvedReviewTemplate, approvedReminderTemplate, googleReviewUrlAvailable, whatsappAvailable] = await Promise.all([
    findApprovedReviewWhatsappTemplate(scope, whatsappTemplateId || null, reviewTemplateSelectionOptions),
    findApprovedReviewReminderWhatsappTemplate(scope),
    hasGoogleReviewUrlForScope(scope),
    hasWhatsappConfigForScope(scope),
  ]);
  const templatesReady = !!approvedReviewTemplate;
  return {
    success: true,
    automation_enabled: row.is_active === true || row.is_active === 1,
    automation_configured: serializedTemplate.configured === true,
    configuration_errors: serializedTemplate.configuration_errors || [],
    automation_template: serializedTemplate,
    approved_template_available: templatesReady,
    approved_template_id: approvedReviewTemplate?.id || null,
    approved_reminder_template_available: !!approvedReminderTemplate,
    approved_reminder_template_id: approvedReminderTemplate?.id || null,
    google_review_url_available: googleReviewUrlAvailable,
    whatsapp_available: whatsappAvailable,
    warnings: [
      !approvedReviewTemplate ? 'template_not_approved' : null,
      !googleReviewUrlAvailable ? 'google_review_url_missing' : null,
      !whatsappAvailable ? 'whatsapp_missing' : null,
    ].filter(Boolean),
  };
}

async function setReviewRequestAutomation(scope, body = {}, userId = null) {
  const clinicIds = Array.isArray(scope?.clinicIds) ? scope.clinicIds.filter(Number.isInteger) : [];
  if (scope?.scope !== 'group' || clinicIds.length <= 1) {
    return upsertReviewRequestAutomationForClinic(scope, body, userId);
  }

  const results = [];
  for (const clinicId of clinicIds) {
    const clinicScope = buildClinicReviewScopeFromGroup(scope, clinicId);
    try {
      const result = await upsertReviewRequestAutomationForClinic(clinicScope, body, userId);
      results.push({ clinic_id: clinicId, ...result });
    } catch (error) {
      results.push({
        clinic_id: clinicId,
        success: false,
        automation_enabled: false,
        error: error?.message || 'No se pudo actualizar la automatización de esta clínica.',
        reason: error?.details?.reason || null,
      });
    }
  }

  const successful = results.filter((result) => result.success !== false);
  const active = successful.filter((result) => result.automation_enabled === true);
  const firstTemplate = active.find((result) => result.automation_template)?.automation_template
    || successful.find((result) => result.automation_template)?.automation_template
    || null;
  const approvedTemplateAvailable = successful.some((result) => result.approved_template_available === true);
  const approvedReminderTemplateAvailable = successful.some((result) => result.approved_reminder_template_available === true);
  const googleReviewUrlAvailable = successful.some((result) => result.google_review_url_available === true);
  const whatsappAvailable = successful.some((result) => result.whatsapp_available === true);
  return {
    success: true,
    automation_enabled: active.length > 0 && active.length === successful.length && successful.length > 0,
    automation_template: firstTemplate,
    approved_template_available: approvedTemplateAvailable,
    approved_template_id: successful.find((result) => result.approved_template_id)?.approved_template_id || null,
    approved_reminder_template_available: approvedReminderTemplateAvailable,
    approved_reminder_template_id: successful.find((result) => result.approved_reminder_template_id)?.approved_reminder_template_id || null,
    google_review_url_available: googleReviewUrlAvailable,
    whatsapp_available: whatsappAvailable,
    group_result: {
      requested_clinics: clinicIds.length,
      updated_clinics: successful.length,
      active_clinics: active.length,
      failed_clinics: results.filter((result) => result.success === false).length,
      results,
    },
    warnings: [
      !approvedTemplateAvailable ? 'template_not_approved' : null,
      !googleReviewUrlAvailable ? 'google_review_url_missing' : null,
      !whatsappAvailable ? 'whatsapp_missing' : null,
      results.some((result) => result.success === false) ? 'some_clinics_failed' : null,
    ].filter(Boolean),
  };
}

async function createAndStartReviewRequestForAppointment(options = {}) {
  const appointmentId = Number(options.appointmentId || options.appointment_id || options.cita_id || 0);
  const clinicId = Number(options.clinicId || options.clinic_id || 0);
  if (!appointmentId || !clinicId) {
    return { success: true, sent: false, skipped: true, reason: 'appointment_or_clinic_missing' };
  }
  const actualAppointment = await CitaPaciente.findByPk(appointmentId, { attributes: ['id_cita', 'clinica_id'] });
  if (!actualAppointment) return { success: true, sent: false, skipped: true, reason: 'appointment_not_found' };
  require('../lib/whatsappAppointmentEligibility').assertClinicNonOperationalAllowed(Number(actualAppointment.clinica_id), {
    metadata: { communication_purpose: 'review_request' },
  });
  if (Number(actualAppointment.clinica_id) !== clinicId) {
    return { success: true, sent: false, skipped: true, reason: 'appointment_clinic_mismatch' };
  }

  const scope = {
    scope: 'clinic',
    clinicIds: [clinicId],
    groupId: null,
    isAll: false,
    isValid: true,
  };
  const automationTemplateId = Number(
    options.automationTemplateId
    || options.automation_template_id
    || options.flowTemplateId
    || options.flow_template_id
    || 0
  );
  const { inspection: automationConfiguration } = await loadExplicitReviewAutomationForClinic(
    automationTemplateId,
    clinicId,
    { requireActive: true }
  );
  if (!automationConfiguration.configured) {
    return {
      success: true,
      sent: false,
      skipped: true,
      reason: 'review_automation_requires_explicit_configuration',
      configuration_errors: automationConfiguration.errors,
    };
  }

  const reviewSource = automationConfiguration.review_source;
  const reviewThreshold = 5;
  const reviewGiftEnabled = options.reviewGiftEnabled === true
    || options.review_gift_enabled === true
    || String(options.reviewGiftEnabled ?? options.review_gift_enabled ?? '').toLowerCase() === 'true';
  const reviewGiftDescription = normalizeText(options.reviewGiftDescription || options.review_gift_description || '');
  const reviewDisplayClinicName = normalizeText(options.reviewDisplayClinicName || options.review_display_clinic_name || '');
  const reviewSenderName = automationConfiguration.review_sender_name;
  const reviewTeamPhotoUrl = normalizeText(options.reviewTeamPhotoUrl || options.review_team_photo_url || '');
  const reviewTeamPhotoOverlayColor = publicMediaPersonalizationService.normalizeHexColor(
    options.reviewTeamPhotoOverlayColor || options.review_team_photo_overlay_color
  );
  const reviewTeamMembersText = normalizeText(options.reviewTeamMembersText || options.review_team_members_text || '');
  const candidate = await buildReviewRequestCandidateForAppointment(scope, {
    review_appointment_id: appointmentId,
    review_source: reviewSource,
  });
  if (!candidate.item) {
    return { success: true, sent: false, skipped: true, reason: candidate.reason || 'no_review_candidate' };
  }

  const clinic = await loadClinicForTemplateVariables(clinicId);
  const googleReviewUrl = normalizeText(clinic?.url_dejar_resena);
  if (!googleReviewUrl) {
    return { success: true, sent: false, skipped: true, reason: 'google_review_url_missing' };
  }

  const whatsappAvailable = await hasWhatsappConfigForScope(scope);
  if (!whatsappAvailable) {
    return { success: true, sent: false, skipped: true, reason: 'whatsapp_connection_missing' };
  }

  const template = await findApprovedReviewWhatsappTemplate(
    scope,
    automationConfiguration.whatsapp_template_id,
    { preferPhoto: isHttpsUrl(reviewTeamPhotoUrl) }
  );
  if (!template) {
    return { success: true, sent: false, skipped: true, reason: 'approved_review_template_missing' };
  }

  try {
    const body = {
      name: `Solicitud de reseña · cita #${appointmentId}`,
      campaign_name: `Solicitud de reseña · cita #${appointmentId}`,
      list_source: 'current_patients',
      channels: ['whatsapp'],
      template_usage: 'solicitud_resena',
      template_commercial: false,
      consent_acknowledged: true,
      review_request: true,
      review_source: reviewSource,
      review_threshold: reviewThreshold,
      review_appointment_id: appointmentId,
      review_automation_template_id: automationTemplateId,
      review_gift_enabled: reviewGiftEnabled,
      review_gift_description: reviewGiftEnabled ? reviewGiftDescription : null,
      review_display_clinic_name: reviewDisplayClinicName || resolveReviewDisplayClinicName({ criteria: {} }, clinic),
      review_sender_name: reviewSenderName,
      review_team_photo_url: reviewTeamPhotoUrl || null,
      review_team_photo_overlay_color: reviewTeamPhotoOverlayColor,
      review_team_members_text: reviewTeamMembersText || null,
      whatsapp_template_id: template.id,
      link_tracking: {
        enabled: true,
        google_review_url: googleReviewUrl,
      },
    };
    const created = await createCampaign(scope, body, options.userId || null);
    const campaignId = created?.campaign?.id || created?.list?.id;
    if (!campaignId) {
      return { success: true, sent: false, skipped: true, reason: 'campaign_not_created' };
    }
    await prepareCampaign(scope, campaignId, body, options.userId || null);
    const dispatched = await startCampaignDispatch(scope, campaignId, body, options.userId || null);
    const anchor = await waitForReviewRequestDispatchAnchor(
      campaignId,
      options.waitForMessageMs ?? options.wait_for_message_ms ?? 6000
    );
    return {
      success: true,
      sent: true,
      skipped: false,
      campaign_id: campaignId,
      list_id: campaignId,
      item_id: anchor?.item_id || null,
      patient_id: anchor?.patient_id || null,
      message_id: anchor?.message_id || null,
      app_message_id: anchor?.app_message_id || null,
      conversation_id: anchor?.conversation_id || null,
      provider_message_id: anchor?.provider_message_id || null,
      dispatch_status: anchor?.dispatch_status || null,
      sent_at: anchor?.sent_at || null,
      template_id: template.id,
      dispatch: dispatched?.dispatch || null,
    };
  } catch (error) {
    console.warn('[marketing-bulk-sends] No se pudo lanzar solicitud automática de reseña', {
      appointmentId,
      clinicId,
      error: error?.message || error,
    });
    return {
      success: true,
      sent: false,
      skipped: true,
      reason: 'dispatch_failed',
      error: error?.message || String(error),
    };
  }
}

async function sendReviewRequestReminder(options = {}) {
  const listId = Number(options.listId || options.list_id || 0);
  const itemId = Number(options.itemId || options.item_id || 0);
  if (!listId || !itemId) {
    return { success: true, sent: false, skipped: true, reason: 'list_or_item_missing' };
  }

  const [list, item] = await Promise.all([
    MarketingPatientList.findByPk(listId),
    MarketingPatientListItem.findOne({ where: { id: itemId, list_id: listId } }),
  ]);
  if (!list || !item) {
    return { success: true, sent: false, skipped: true, reason: 'review_request_not_found' };
  }
  await assertReviewRequestCommunicationAllowed({ list, item, forceReview: true, channel: 'whatsapp' });
  if (item.replied_at || String(item.dispatch_status || '').toLowerCase() === 'replied') {
    return { success: true, sent: false, skipped: true, reason: 'already_replied', list_id: listId, item_id: itemId };
  }
  if (!item.phone) {
    return { success: true, sent: false, skipped: true, reason: 'phone_missing', list_id: listId, item_id: itemId };
  }

  const clinicId = Number(item.clinica_id || getClinicIdForList(list) || 0);
  if (!clinicId) {
    return { success: true, sent: false, skipped: true, reason: 'clinic_missing', list_id: listId, item_id: itemId };
  }
  const scope = {
    scope: 'clinic',
    clinicIds: [clinicId],
    groupId: null,
    isAll: false,
    isValid: true,
  };
  const listCriteria = asPlainObject(list.criteria);
  const automatedReviewAppointmentId = Number(listCriteria.review_appointment_id || 0);
  if (automatedReviewAppointmentId) {
    const automationTemplateId = Number(
      options.automationTemplateId
      || options.automation_template_id
      || listCriteria.review_automation_template_id
      || 0
    );
    const { inspection } = await loadExplicitReviewAutomationForClinic(
      automationTemplateId,
      clinicId,
      { requireActive: true }
    );
    if (!inspection.configured) {
      return {
        success: true,
        sent: false,
        skipped: true,
        reason: 'review_automation_requires_explicit_configuration',
        configuration_errors: inspection.errors,
        list_id: listId,
        item_id: itemId,
      };
    }
  }
  const [clinic, clinicConfig, template] = await Promise.all([
    loadClinicForTemplateVariables(clinicId),
    whatsappService.getClinicConfig(clinicId, { purpose: 'review_requests' }).catch(() => null),
    findApprovedReviewReminderWhatsappTemplate(scope),
  ]);
  if (!isWhatsappRoutingConfigAvailable(clinicConfig)) {
    const reason = clinicConfig?.routingUnavailable === true
      ? 'whatsapp_secondary_unavailable'
      : 'whatsapp_connection_missing';
    return { success: true, sent: false, skipped: true, reason, list_id: listId, item_id: itemId };
  }
  clinicConfig.clinicId = clinicId;
  if (!template) {
    return { success: true, sent: false, skipped: true, reason: 'approved_review_reminder_template_missing', list_id: listId, item_id: itemId };
  }

  const missingVariables = buildMissingVariablesSummary({ template, items: [item.get ? item.get({ plain: true }) : item], list, clinic });
  if (missingVariables.length) {
    return {
      success: true,
      sent: false,
      skipped: true,
      reason: 'missing_variables',
      missing_variables: missingVariables,
      list_id: listId,
      item_id: itemId,
    };
  }

  const batchIndex = Number(item.send_batch_index || 0) + 1;
  const result = await sendDispatchItem({
    list,
    item,
    template,
    clinic,
    clinicConfig,
    batchIndex,
    messageKind: 'review_request_reminder',
    dispatchContextOverride: 'review_reminder',
    eventType: 'review_request_reminder_sent',
    connectionSource: 'review_request_reminder',
  });
  if (!result.sent) {
    return {
      success: true,
      sent: false,
      skipped: true,
      reason: 'reminder_send_failed',
      error: result.error?.message || result.error || null,
      list_id: listId,
      item_id: itemId,
    };
  }
  return {
    success: true,
    sent: true,
    skipped: false,
    list_id: listId,
    item_id: itemId,
    patient_id: item.paciente_id || null,
    message_id: result.message_id || result.app_message_id || null,
    app_message_id: result.app_message_id || result.message_id || null,
    conversation_id: result.conversation_id || null,
    provider_message_id: result.provider_message_id || null,
    dispatch_status: 'sent',
    sent_at: result.sent_at || new Date(),
    template_id: result.template_id || template.id,
    template_name: result.template_name || template.name,
  };
}

function buildJsonPayloadNumberWhere(key, value) {
  return db.sequelize.where(
    db.sequelize.literal(`CAST(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.${key}')) AS UNSIGNED)`),
    Number(value)
  );
}

async function findReviewFollowupJob(type, listId, itemId) {
  if (!JobRequest) return null;
  return JobRequest.findOne({
    where: {
      type,
      [Op.and]: [
        buildJsonPayloadNumberWhere('list_id', listId),
        buildJsonPayloadNumberWhere('item_id', itemId),
      ],
    },
    order: [['created_at', 'DESC']],
  });
}

async function hasReviewEvent(listId, itemId, eventTypes) {
  const event = await MarketingPatientContactEvent.findOne({
    where: {
      list_id: listId,
      item_id: itemId,
      event_type: { [Op.in]: Array.isArray(eventTypes) ? eventTypes : [eventTypes] },
    },
    order: [['occurred_at', 'DESC']],
  });
  return !!event;
}

async function enqueueReviewNoResponseJob({ list, item, nextRunAt = null, triggerMessageId = null }) {
  const listId = Number(list?.id || 0);
  const itemId = Number(item?.id || 0);
  if (!listId || !itemId) return null;
  const existing = await findReviewFollowupJob(REVIEW_NO_RESPONSE_JOB_TYPE, listId, itemId);
  if (existing && !['failed', 'cancelled'].includes(String(existing.status || '').toLowerCase())) {
    return existing;
  }
  return jobRequestsService.enqueueJobRequest({
    type: REVIEW_NO_RESPONSE_JOB_TYPE,
    payload: {
      list_id: listId,
      item_id: itemId,
      trigger_message_id: triggerMessageId || null,
    },
    priority: 'normal',
    status: 'waiting',
    origin: 'marketing_review_request',
    maxAttempts: 1,
    nextRunAt: nextRunAt || new Date(Date.now() + REVIEW_NO_RESPONSE_DELAY_MS),
  });
}

async function enqueueReviewReminderJob({ list, item, sentAt = null, triggerMessageId = null }) {
  const listId = Number(list?.id || 0);
  const itemId = Number(item?.id || 0);
  if (!listId || !itemId || !isReviewRequestList(list)) return null;
  const existing = await findReviewFollowupJob(REVIEW_REMINDER_JOB_TYPE, listId, itemId);
  if (existing && !['failed', 'cancelled'].includes(String(existing.status || '').toLowerCase())) {
    return existing;
  }
  const base = sentAt ? new Date(sentAt) : new Date();
  const rawNextRunAt = new Date((Number.isNaN(base.getTime()) ? Date.now() : base.getTime()) + REVIEW_REMINDER_DELAY_MS);
  const clinicId = Number(item?.clinica_id || getClinicIdForList(list) || 0) || null;
  const dispatchBusinessHours = await resolveDispatchBusinessHoursForList(
    list,
    clinicId ? { scope: 'clinic', clinicIds: [clinicId] } : {},
    getDispatchConfig(list)
  );
  const nextRunAt = getNextBusinessAllowedAt(rawNextRunAt, dispatchBusinessHours);
  return jobRequestsService.enqueueJobRequest({
    type: REVIEW_REMINDER_JOB_TYPE,
    payload: {
      list_id: listId,
      item_id: itemId,
      trigger_message_id: triggerMessageId || null,
    },
    priority: 'normal',
    status: 'waiting',
    origin: 'marketing_review_request',
    maxAttempts: 1,
    nextRunAt,
  });
}

async function runReviewRequestReminderJob(payload = {}) {
  const listId = Number(payload.list_id || payload.listId || 0);
  const itemId = Number(payload.item_id || payload.itemId || 0);
  if (!listId || !itemId) {
    return { status: 'completed', result: { skipped: true, reason: 'missing_list_or_item' } };
  }

  const [list, item] = await Promise.all([
    MarketingPatientList.findByPk(listId),
    MarketingPatientListItem.findOne({ where: { id: itemId, list_id: listId } }),
  ]);
  if (!list || !item || String(list.status || '').toLowerCase() === 'archived') {
    return { status: 'completed', result: { skipped: true, reason: 'list_or_item_not_available', list_id: listId, item_id: itemId } };
  }
  if (!isReviewRequestList(list)) {
    return { status: 'completed', result: { skipped: true, reason: 'not_review_request', list_id: listId, item_id: itemId } };
  }
  if (item.replied_at || String(item.dispatch_status || '').toLowerCase() === 'replied') {
    return { status: 'completed', result: { skipped: true, reason: 'already_replied', list_id: listId, item_id: itemId } };
  }
  const reminderAlreadySent = await hasReviewEvent(listId, itemId, ['review_request_reminder_sent']);
  if (reminderAlreadySent) {
    return { status: 'completed', result: { skipped: true, reason: 'reminder_already_sent', list_id: listId, item_id: itemId } };
  }

  const clinicId = Number(item?.clinica_id || getClinicIdForList(list) || 0) || null;
  const dispatchBusinessHours = await resolveDispatchBusinessHoursForList(
    list,
    clinicId ? { scope: 'clinic', clinicIds: [clinicId] } : {},
    getDispatchConfig(list)
  );
  if (!isWithinBusinessHours(new Date(), dispatchBusinessHours)) {
    const nextAllowed = getNextBusinessAllowedAt(new Date(), dispatchBusinessHours);
    return {
      status: 'waiting',
      nextRunAt: nextAllowed,
      nextAllowedAt: nextAllowed,
      result: {
        waiting: true,
        reason: 'outside_business_hours',
        list_id: listId,
        item_id: itemId,
      },
    };
  }

  const result = await sendReviewRequestReminder({ listId, itemId });
  if (result?.sent) {
    await enqueueReviewNoResponseJob({
      list,
      item,
      triggerMessageId: result.message_id || result.app_message_id || null,
      nextRunAt: new Date(Date.now() + REVIEW_NO_RESPONSE_DELAY_MS),
    });
  }
  return { status: 'completed', result };
}

async function runReviewNoResponseJob(payload = {}) {
  const listId = Number(payload.list_id || payload.listId || 0);
  const itemId = Number(payload.item_id || payload.itemId || 0);
  if (!listId || !itemId) {
    return { status: 'completed', result: { skipped: true, reason: 'missing_list_or_item' } };
  }
  const [list, item] = await Promise.all([
    MarketingPatientList.findByPk(listId),
    MarketingPatientListItem.findOne({ where: { id: itemId, list_id: listId } }),
  ]);
  if (!list || !item || String(list.status || '').toLowerCase() === 'archived') {
    return { status: 'completed', result: { skipped: true, reason: 'list_or_item_not_available', list_id: listId, item_id: itemId } };
  }
  if (item.replied_at || String(item.dispatch_status || '').toLowerCase() === 'replied') {
    return { status: 'completed', result: { skipped: true, reason: 'already_replied', list_id: listId, item_id: itemId } };
  }
  const closedAlready = await hasReviewEvent(listId, itemId, ['review_request_no_response_closed']);
  if (closedAlready) {
    return { status: 'completed', result: { skipped: true, reason: 'already_closed', list_id: listId, item_id: itemId } };
  }
  await MarketingPatientContactEvent.create({
    list_id: listId,
    item_id: itemId,
    paciente_id: item.paciente_id || null,
    event_type: 'review_request_no_response_closed',
    channel: 'whatsapp',
    payload: {
      reason: 'sin_respuesta_tras_recordatorio',
      trigger_message_id: payload.trigger_message_id || null,
    },
    occurred_at: new Date(),
  });
  return { status: 'completed', result: { closed: true, list_id: listId, item_id: itemId } };
}

function serializeItem(item, { allowReviewCare = false } = {}) {
  const plain = item?.get ? item.get({ plain: true }) : item;
  const fields = careSnapshots.stripCareSnapshot(plain.custom_fields);
  const careDate = allowReviewCare && careSnapshots.hasCareSnapshot(plain) ? careSnapshots.careDateForTemplate(plain) : '';
  return {
    id: plain.id,
    patient_id: plain.paciente_id,
    clinic_id: plain.clinica_id,
    name: plain.name,
    phone: plain.phone,
    email: plain.email,
    treatment: plain.treatment || plain.custom_fields?.tratamiento || null,
    treatment_id: plain.treatment_id || null,
    last_visit_at: plain.last_visit_at || null,
    appointment_at: plain.appointment_at || null,
    treatment_completed: plain.treatment_completed === true,
    status: plain.status,
    reason: plain.reason,
    exclusion_reason: plain.exclusion_reason,
    selected: plain.selected,
    custom_fields: { ...fields, ...(careDate ? { fecha_ultima_cita_asistida: careDate, fecha_ultima_atencion_realizada: careDate } : {}) },
    missing_variables: plain.missing_variables || [],
    dispatch_status: plain.dispatch_status || null,
    channel_status: plain.channel_status || {},
    email_message_id: plain.email_message_id || null,
    provider_message_id: plain.provider_message_id || null,
    app_message_id: plain.app_message_id || null,
    conversation_id: plain.conversation_id || null,
    send_batch_index: plain.send_batch_index || null,
    sent_at: plain.sent_at || null,
    delivered_at: plain.delivered_at || null,
    read_at: plain.read_at || null,
    replied_at: plain.replied_at || null,
    failed_at: plain.failed_at || null,
    opt_out_at: plain.opt_out_at || null,
    last_error_code: plain.last_error_code || null,
    last_error_message: plain.last_error_message || null,
    notes: plain.notes || null,
  };
}

function getBlockedGates(gates) {
  return REQUIRED_SEND_GATES.filter((key) => gates?.[key] !== true);
}

function serializeCampaign(list, { itemsPreview = [], allowReviewCare = false, emailQueue = null, emailTemplateName = null } = {}) {
  const plain = list?.get ? list.get({ plain: true }) : list;
  return {
    id: plain.id,
    name: plain.name,
    objective_id: plain.objective_id,
    source: plain.source,
    status: plain.status,
    scope_type: plain.scope_type,
    clinic_id: plain.clinica_id,
    group_id: plain.grupo_clinica_id,
    clinic_ids: plain.clinic_ids || [],
    condition_summary: plain.condition_summary,
    criteria: plain.criteria || {},
    action_mode: plain.action_mode,
    channel: plain.channel,
    template_id: plain.template_id,
    email_template_id: plain.email_template_id || plain.criteria?.email_template_id || null,
    email_template_name: emailTemplateName,
    email_sender_identity_id: plain.email_sender_identity_id || plain.criteria?.email_sender_identity_id || null,
    template_snapshot: plain.template_snapshot || null,
    counters: plain.counters || {},
    metrics: plain.metrics || {},
    safety_gates: plain.safety_gates || {},
    blocked_gates: getBlockedGates(plain.safety_gates || {}),
    dispatch: getDispatchProgress(plain, plain.counters || null),
    email_dispatch: emailQueue ? { ...plain.email_dispatch, ...emailQueue } : plain.email_dispatch || null,
    custom_fields_schema: plain.custom_fields_schema || [],
    prepared_at: plain.prepared_at,
    last_sent_at: plain.last_sent_at,
    created_at: plain.created_at,
    updated_at: plain.updated_at,
    items_preview: itemsPreview.map(item => serializeItem(item, { allowReviewCare })),
  };
}

function getListWhatsappTemplateId(list) {
  const plain = list?.get ? list.get({ plain: true }) : (list || {});
  return Number(plain.criteria?.whatsapp_template_id || plain.template_snapshot?.id || 0) || null;
}

async function hydrateListTemplateSnapshots(lists) {
  const rows = (Array.isArray(lists) ? lists : [lists]).filter(Boolean);
  if (!rows.length || !WhatsappTemplate) return;

  const templateIds = Array.from(new Set(rows.map(getListWhatsappTemplateId).filter(Boolean)));
  if (!templateIds.length) return;

  const templates = await WhatsappTemplate.findAll({
    where: { id: { [Op.in]: templateIds }, is_active: true },
    include: [{ model: db.WhatsappTemplateCatalog, as: 'catalog', attributes: ['id', 'name', 'display_name', 'category', 'body_text', 'variables'], required: false }],
  });
  const templatesById = new Map(templates.map((template) => [Number(template.id), template]));

  for (const list of rows) {
    const template = templatesById.get(getListWhatsappTemplateId(list));
    if (!template) continue;

    const snapshot = buildTemplateSnapshot(template);
    const currentCriteria = list.get ? list.get('criteria') || {} : list.criteria || {};
    const templateUsage = resolveTemplateUsageFromMetaCategory(template, currentCriteria.template_usage || 'promocion');
    const templateCommercial = resolveTemplateCommercialFromMetaCategory(
      template,
      currentCriteria.template_commercial === true || isCommercialTemplateUsage(templateUsage)
    );
    const criteria = {
      ...currentCriteria,
      whatsapp_template_id: Number(template.id),
      template_usage: templateUsage,
      template_commercial: templateCommercial,
      template_category: getTemplateCategory(template) || null,
    };

    if (list.set) {
      list.set('template_snapshot', snapshot);
      list.set('criteria', criteria);
    } else {
      list.template_snapshot = snapshot;
      list.criteria = criteria;
    }
  }
}

async function listCampaigns(scope, options = {}) {
  const pagination = campaignCollectionPagination(options);
  if (pagination) {
    const { count, rows: lists } = await MarketingPatientList.findAndCountAll({
      where: { [Op.and]: [
        { objective_id: OBJECTIVE_ID, status: { [Op.ne]: 'archived' } },
        scopeToWhere(scope),
        contextToCampaignWhere(options.context),
        campaignCollectionWhere(pagination.record_kind),
      ] },
      order: [['updated_at', 'DESC'], ['id', 'DESC']],
      limit: pagination.page_size,
      offset: pagination.offset,
    });
    const protectedList = lists.find(list => Number(list.criteria?.review_care_version) === 1);
    if (protectedList) await guardReviewCare(scope, protectedList);
    await hydrateListTemplateSnapshots(lists);
    const emailTemplateIds = [...new Set(lists.map(list => Number(list.email_template_id || list.criteria?.email_template_id)).filter(Boolean))];
    const [projectedLists, emailQueues, emailTemplates] = await Promise.all([
      projectDispatchJobs(lists),
      pagination.record_kind === 'campaign' ? marketingEmailDispatchService.getEmailQueueProgress(lists) : new Map(),
      emailTemplateIds.length ? db.MarketingEmailTemplate.findAll({ where: { id: { [Op.in]: emailTemplateIds } },
        attributes: ['id', 'name', 'scope_key'], raw: true }) : [],
    ]);
    const templateNames = new Map(emailTemplates.map(row => [`${row.scope_key}:${row.id}`, row.name]));
    // Pages reuse stored counters. Contact DISTINCT aggregates and recipient
    // previews belong to the unchanged legacy statistics response below.
    return {
      success: true,
      items: projectedLists.map(list => serializeCampaign(list, { emailQueue: emailQueues.get(Number(list.id)),
        emailTemplateName: templateNames.get(`${list.grupo_clinica_id ? `group:${list.grupo_clinica_id}` : `clinic:${list.clinica_id}`}:${list.email_template_id || list.criteria?.email_template_id}`) })),
      pagination: { page: pagination.page, page_size: pagination.page_size, total: Number(count) },
    };
  }
  const lists = await MarketingPatientList.findAll({
    where: {
      objective_id: OBJECTIVE_ID,
      status: { [Op.ne]: 'archived' },
      ...scopeToWhere(scope),
      ...contextToCampaignWhere(options.context),
    },
    order: [['updated_at', 'DESC']],
    limit: 100,
  });
  const protectedList = lists.find(list => Number(list.criteria?.review_care_version) === 1);
  if (protectedList) await guardReviewCare(scope, protectedList);
  const ids = lists.map((list) => list.id);
  const [uniqueContactsRow] = ids.length
    ? await db.sequelize.query(
      `
      SELECT
        COUNT(DISTINCT ${buildContactUniqExpression()}) AS unique_contacts,
        COUNT(DISTINCT CASE WHEN status = 'ready' THEN ${buildContactUniqExpression()} END) AS unique_ready_contacts,
        COUNT(DISTINCT CASE
          WHEN sent_at IS NOT NULL OR dispatch_status IN ('sent','delivered','read','replied')
          THEN ${buildContactUniqExpression()}
        END) AS unique_sent_contacts
      FROM MarketingPatientListItems
      WHERE list_id IN (:ids)
      `,
      { replacements: { ids }, type: QueryTypes.SELECT }
    )
    : [{ unique_contacts: 0 }];
  const previewRows = ids.length
    ? await MarketingPatientListItem.findAll({
      where: { list_id: { [Op.in]: ids } },
      order: [['id', 'ASC']],
      limit: ids.length * 5,
    })
    : [];
  const previewByList = new Map();
  for (const row of previewRows) {
    if (!previewByList.has(row.list_id)) previewByList.set(row.list_id, []);
    const bucket = previewByList.get(row.list_id);
    if (bucket.length < 5) bucket.push(row);
  }
  await hydrateListTemplateSnapshots(lists);
  const items = (await projectDispatchJobs(lists)).map((list) => serializeCampaign(list, { itemsPreview: previewByList.get(list.id) || [] }));
  const aggregate = items.reduce((acc, item) => {
    const counters = item.counters || {};
    acc.total_lists += 1;
    acc.total_patients += Number(counters.total || 0);
    acc.ready += Number(counters.ready || 0);
    acc.excluded += Number(counters.excluded || 0);
    acc.sent += Number(counters.sent || 0);
    acc.delivered += Number(counters.delivered || 0);
    acc.read += Number(counters.read || 0);
    acc.replied += Number(counters.replied || 0);
    return acc;
  }, { total_lists: 0, total_patients: 0, unique_contacts: 0, ready: 0, excluded: 0, sent: 0, delivered: 0, read: 0, replied: 0, appointments: 0, treatments: 0, estimated_revenue: 0 });
  aggregate.unique_contacts = Number(uniqueContactsRow?.unique_contacts || 0);
  aggregate.unique_ready_contacts = Number(uniqueContactsRow?.unique_ready_contacts || 0);
  aggregate.unique_sent_contacts = Number(uniqueContactsRow?.unique_sent_contacts || 0);
  return {
    success: true, items, aggregate, daily_series: [],
    ...(normalizeCampaignListContext(options.context) === 'mass_sends' ? { supports_collection_pagination: true } : {}),
  };
}

async function createCampaign(scope, body = {}, userId = null) {
  const rows = Array.isArray(body.import_rows) ? body.import_rows.filter((row) => row && typeof row === 'object') : [];
  const channels = normalizeChannels(body.channels || body.destinations || body.channel);
  const scheduleCriteria = campaignScheduleCriteria({}, body, channels);
  const listSource = normalizeText(body.list_source || body.source || 'import');
  const sourceListId = Number(body.source_list_id || body.sourceListId || 0) || null;
  const recordKind = normalizeMassSendRecordKind(body.record_kind || body.recordKind, 'campaign');
  const source = sourceListId
    ? 'saved_recipient_list'
    : (listSource === 'current_patients' ? 'existing_patients_condition' : (listSource === 'manual' ? 'manual_list' : 'imported_file'));
  const requestedTemplateUsage = normalizeTemplateUsage(body.template_usage || body.template_uso || body.uso || 'promocion');
  const livePatientList = !sourceListId && listSource === 'current_patients'
    && recordKind === 'recipient_list' && !isReviewRequestBody(body);
  const listName = livePatientList ? 'Pacientes actuales' : normalizeText(body.name) || 'Lista de envíos masivos';
  const campaignName = normalizeText(body.campaign_name || body.campaignName) || listName;
  const linkTracking = buildLinkTrackingCriteria(body, {});
  const isReviewRequest = isReviewRequestBody(body);
  const whatsappCadence = recordKind === 'campaign' && channels.includes('whatsapp') && !isReviewRequest
    ? require('../lib/marketing-whatsapp-cadence').draftCadence(body) : undefined;
  const reviewSource = normalizeReviewRequestSource(body.review_source || body.reviewRequestSource);
  const reviewTreatmentIds = parseReviewTreatmentIds(body);
  const reviewImportListId = parseReviewImportListId(body);
  const reviewThreshold = 5;
  const effectiveScope = isReviewRequest ? applyReviewClinicFilter(scope, body) : scope;
  const campaignTemplateId = Number(body.whatsapp_template_id || body.template_id || 0) || null;
  const template = recordKind === 'campaign' && !isReviewRequest && channels.includes('whatsapp') && campaignTemplateId
    ? await resolveWhatsappTemplate(campaignTemplateId, effectiveScope) : null;
  const templateUsage = resolveTemplateUsageFromMetaCategory(template, requestedTemplateUsage);
  const templateCommercial = resolveTemplateCommercialFromMetaCategory(template,
    body.template_commercial === true || isCommercialTemplateUsage(requestedTemplateUsage));
  const campaignImage = recordKind === 'campaign' && !isReviewRequest && channels.includes('whatsapp') && campaignTemplateId
    ? await campaignImageForSelection(serializeScope(effectiveScope), campaignTemplateId, body.whatsapp_header_image_asset_id, template)
    : null;
  const reviewSenderName = isReviewRequest
    ? requireReviewSenderName(body.review_sender_name || body.reviewSenderName)
    : null;
  const campaignSenderName = normalizeCampaignSenderName(
    body.sender_name || body.senderName || body.usuario_nombre || ''
  );

  return db.sequelize.transaction(async (transaction) => {
    const previousLiveList = livePatientList ? await findLivePatientList(effectiveScope, transaction) : null;
    let itemPayloads = [];
    let columnMapping = body.column_mapping || {};
    let customFieldsSchema = Array.isArray(body.custom_fields_schema) ? body.custom_fields_schema : [];
    let importSummary = null;
    let importMetadata = null;
    let sourceList = null;
    let sourceCriteria = {};

    if (sourceListId) {
      if (recordKind !== 'campaign') {
        const err = new Error('Una lista de destinatarios no puede copiar otra lista como campaña');
        err.status = 400;
        throw err;
      }
      sourceList = await MarketingPatientList.findByPk(sourceListId, { transaction });
      ensureScopeAccess(sourceList, effectiveScope);
      if (String(sourceList.status || '').toLowerCase() === 'archived') {
        const err = new Error('La lista de destinatarios seleccionada está archivada');
        err.status = 409;
        throw err;
      }
      sourceCriteria = asPlainObject(sourceList.criteria);
      if (isLivePatientList(sourceList) && !isReviewRequest) {
        const sameGroup = Number(sourceList.grupo_clinica_id) > 0 && Number(sourceList.grupo_clinica_id) === effectiveScope.groupId;
        const sourceClinicIds = sourceList.clinica_id ? [sourceList.clinica_id] : sourceList.clinic_ids || [];
        const patientScope = sameGroup ? effectiveScope : {
          ...effectiveScope, clinicIds: effectiveScope.clinicIds.filter(id => sourceClinicIds.includes(id)),
        };
        itemPayloads = await buildItemsFromCurrentPatients(patientScope, {
          record_kind: 'campaign', patient_contact_filter: body.patient_contact_filter,
        }, channels, transaction);
      } else {
        let sourceItems = await MarketingPatientListItem.findAll({
          where: { list_id: sourceList.id },
          order: [['id', 'ASC']],
          transaction,
        });
        const welcomeImportBatchId = normalizeText(body.import_batch_id || body.importBatchId || '');
        if (welcomeImportBatchId) {
          sourceItems = sourceItems.filter((item) => itemMatchesDispatchFilter(item, {
            type: 'import_batch',
            import_batch_id: welcomeImportBatchId,
          }));
        }
        itemPayloads = sourceItems.map((item) => cloneRecipientItemForCampaign(item, channels));
      }
      columnMapping = sourceCriteria.column_mapping || {};
      customFieldsSchema = Array.isArray(sourceList.custom_fields_schema) ? sourceList.custom_fields_schema : [];
    } else if (source === 'existing_patients_condition') {
      itemPayloads = await buildItemsFromCurrentPatients(effectiveScope,
        livePatientList ? { record_kind: 'recipient_list', patient_contact_filter: 'all' } : body, channels, transaction);
      if (recordKind === 'recipient_list' && !isReviewRequest && !itemPayloads.length) {
        throw Object.assign(new Error('Ya no hay pacientes con esta selección. Actualiza el recuento antes de guardar.'), { status: 409 });
      }
    } else {
      const importResult = buildItemsFromRows(rows, body, channels);
      itemPayloads = importResult.items;
      columnMapping = importResult.columnMapping;
      customFieldsSchema = importResult.customFieldsSchema;
      itemPayloads = await attachExistingPatientContext(itemPayloads, effectiveScope, transaction);
      itemPayloads = await attachImportedClinicContext(itemPayloads, effectiveScope, transaction);
      importMetadata = importResult.importMetadata;
      importSummary = buildImportSummary(itemPayloads, importMetadata);
    }

    if (isReviewRequest && source !== 'existing_patients_condition' && effectiveScope.reviewCareAuthority) {
      itemPayloads = await prepareReviewItemsForExclusions(itemPayloads, effectiveScope, body);
    }
    if (isReviewRequest || (recordKind === 'campaign' && templateCommercial
      && channels.includes('whatsapp') && !channels.includes('email'))) {
      itemPayloads = await applyMarketingOptOutExclusions(itemPayloads, effectiveScope, transaction, { reviewRequest: isReviewRequest });
    }
    if (recordKind === 'campaign' && isCommercialAudience(channels, templateCommercial, isReviewRequest)) {
      itemPayloads = await applyUnwantedAudienceExclusions(itemPayloads, channels, effectiveScope, transaction);
    }
    if (isReviewRequest && effectiveScope?.scope === 'group') {
      const clinicStatuses = await buildReviewClinicStatuses(effectiveScope, {
        review_source: reviewSource,
        review_treatment_ids: reviewTreatmentIds,
        review_treatment_moment: body.review_treatment_moment || body.reviewTreatmentMoment || null,
      });
      itemPayloads = applyReviewClinicReadinessExclusions(itemPayloads, clinicStatuses);
    }
    if (importMetadata) {
      importSummary = buildImportSummary(itemPayloads, importMetadata);
    }
    if (isReviewRequest) {
      itemPayloads = sortReviewRequestItemsByRecentCare(itemPayloads);
    }
    const counters = computeCounters(itemPayloads);
    const list = previousLiveList || await MarketingPatientList.create({
      name: listName,
      objective_id: OBJECTIVE_ID,
      source,
      status: 'draft',
      ...serializeScope(effectiveScope),
      treatment: null,
      condition_summary: source === 'existing_patients_condition'
        ? (isReviewRequest
          ? 'Pacientes elegibles para solicitar valoración, excluyendo quienes ya recibieron una solicitud.'
          : 'Pacientes actuales que cumplen la condición seleccionada.')
        : (source === 'saved_recipient_list'
          ? `Copia estable de la lista de destinatarios «${sourceList?.name || listName}».`
          : 'Lista externa importada para campaña puntual.'),
      exclusion_summary: counters.excluded ? `${counters.excluded} contactos excluidos de la selección.` : 'Sin exclusiones detectadas.',
      criteria: {
        review_care_version: isReviewRequest && !!effectiveScope.reviewCareAuthority ? 1 : null,
        review_care_actor_id: isReviewRequest && !!effectiveScope.reviewCareAuthority ? userId : null,
        record_kind: recordKind,
        ...(livePatientList ? { current_patients_live: true } : {}),
        source_list_id: sourceListId,
        campaign_name: campaignName,
        list_name: listName,
        channels,
        ...scheduleCriteria,
        ...(whatsappCadence !== undefined ? { whatsapp_cadence: whatsappCadence } : {}),
        ...(recordKind === 'campaign' && !isReviewRequest && channels.includes('whatsapp') && body.whatsapp_dispatch_window !== undefined
          ? { whatsapp_dispatch_window: normalizeWhatsappDispatchWindow(body.whatsapp_dispatch_window) } : {}),
        template_usage: templateUsage,
        template_commercial: templateCommercial,
        whatsapp_lead_capture_policy: whatsappLeadCapturePolicy(body.whatsapp_lead_capture_policy),
        capture_whatsapp_info_leads: recordKind === 'campaign' && !isReviewRequest && templateCommercial
          && channels.includes('whatsapp') && body.capture_whatsapp_info_leads === true,
        sender_name: campaignSenderName || null,
        whatsapp_template_id: campaignTemplateId,
        whatsapp_header_image: campaignImage,
        sender_origin_id: getRequestedWhatsappSenderOriginId(body),
        email_template_id: Number(body.email_template_id || 0) || null,
        email_sender_identity_id: Number(body.email_sender_identity_id || 0) || null,
        email_subject: normalizeText(body.email_subject || body.emailSubject) || null,
        email_preheader: campaignEmailPreheader(body),
        opt_out_text: templateCommercial ? normalizeText(body.opt_out_text) : null,
        consent_acknowledged: !!body.consent_acknowledged,
        list_source: source,
        ...((source === 'existing_patients_condition' || isLivePatientList(sourceList)) && !isReviewRequest
          ? { patient_contact_filter: livePatientList ? 'all' : body.patient_contact_filter || 'all' } : {}),
        review_request: isReviewRequest,
        review_source: isReviewRequest ? reviewSource : null,
        review_import_list_id: isReviewRequest ? reviewImportListId : null,
        review_send_order: isReviewRequest ? 'recent_care_desc' : null,
        review_send_order_label: isReviewRequest ? 'Se enviará primero a los pacientes con fecha de tratamiento o visita más reciente.' : null,
        review_group_clinic_ids: isReviewRequest ? parseReviewClinicIds(body) : [],
        review_treatment_id: isReviewRequest ? (reviewTreatmentIds[0] || null) : null,
        review_treatment_ids: isReviewRequest ? reviewTreatmentIds : [],
        review_treatment_moment: isReviewRequest ? normalizeText(body.review_treatment_moment || body.reviewTreatmentMoment || '') || null : null,
        excluded_review_patient_ids: isReviewRequest ? parseReviewExcludedPatientIds(body) : [],
        review_exclusion_rules: isReviewRequest ? parseReviewExclusionRules(body) : null,
        review_delay: isReviewRequest ? normalizeText(body.review_delay || body.reviewDelay || '24h') : null,
        review_threshold: isReviewRequest ? reviewThreshold : null,
        review_gift_enabled: isReviewRequest ? (body.review_gift_enabled === true || String(body.review_gift_enabled || '').toLowerCase() === 'true') : false,
        review_gift_description: isReviewRequest ? normalizeText(body.review_gift_description || body.reviewGiftDescription || '') || null : null,
        review_display_clinic_name: isReviewRequest ? normalizeText(body.review_display_clinic_name || body.reviewDisplayClinicName || '') || null : null,
        review_sender_name: reviewSenderName,
        review_team_photo_url: isReviewRequest ? resolveReviewTeamPhotoSelection(body) : null,
        review_team_photo_overlay_color: isReviewRequest
          ? publicMediaPersonalizationService.normalizeHexColor(body.review_team_photo_overlay_color || body.reviewTeamPhotoOverlayColor)
          : null,
        review_team_members_text: isReviewRequest ? normalizeText(body.review_team_members_text || body.reviewTeamMembersText || '') || null : null,
        review_automation_enabled: false,
        import_file_name: body.import_file_name || null,
        column_mapping: columnMapping,
        import_date_format: body.import_date_format || sourceCriteria.import_date_format || 'dmy',
        import_excel_date_system: body.import_excel_date_system || sourceCriteria.import_excel_date_system || '1900',
        name_format: normalizeNameFormat(body.name_format || body.nameFormat || (source === 'imported_file' ? 'auto' : null)),
        import_history: importSummary ? [importSummary] : (Array.isArray(sourceCriteria.import_history) ? sourceCriteria.import_history : []),
        segments: Array.isArray(sourceCriteria.segments) ? sourceCriteria.segments : [],
        active_segment_id: normalizeText(body.active_segment_id || body.segment_id) || null,
        welcome_message: body.welcome_message && typeof body.welcome_message === 'object' ? body.welcome_message : null,
        link_tracking: linkTracking,
        required_policy: {
          whatsapp: ['name', 'phone'],
          email: ['name', 'email'],
          managed_calls: ['name', 'phone'],
        },
      },
      action_mode: channels.join(','),
      channel: channels[0] || 'whatsapp',
      email_template_id: Number(body.email_template_id || 0) || null,
      email_sender_identity_id: Number(body.email_sender_identity_id || 0) || null,
      counters,
      metrics: { total_cost: 0, estimated_revenue: 0 },
      safety_gates: {
        frozen_audience: counters.ready > 0,
        opt_out: !!body.consent_acknowledged,
        capping: false,
        approved_template: false,
        audit: true,
        cancelable_queue: false,
      },
      custom_fields_schema: customFieldsSchema,
      created_by: userId || null,
    }, { transaction });

    itemPayloads = itemPayloads.map(item => careSnapshots.bindCareSnapshot(item, list.id));
    let rowsToInsert = itemPayloads;
    if (previousLiveList) {
      const currentItems = new Map(rowsToInsert.map(item => [item.paciente_id, item]));
      const existing = await MarketingPatientListItem.findAll({ where: { list_id: list.id }, transaction });
      for (const row of existing) {
        const next = currentItems.get(row.paciente_id);
        currentItems.delete(row.paciente_id);
        if (!next) {
          if (row.status !== 'excluded_outside_selection') {
            await row.update({
              status: 'excluded_outside_selection', exclusion_reason: 'outside_selection',
              reason: 'El paciente ya no pertenece a esta selección.', selected: false,
            }, { transaction });
          }
          continue;
        }
        const details = { name: next.name, phone: next.phone, email: next.email, clinica_id: next.clinica_id };
        const exclusion = row.opt_out_at ? {} : {
          status: next.status, exclusion_reason: next.exclusion_reason, reason: next.reason, selected: next.selected,
        };
        row.set({ ...details, ...exclusion });
        if (row.changed()) await row.save({ transaction });
      }
      rowsToInsert = [...currentItems.values()];
      await list.update(serializeScope(effectiveScope), { transaction });
    }

    if (rowsToInsert.length) {
      for (let start = 0; start < rowsToInsert.length; start += 1000) {
        const batch = rowsToInsert.slice(start, start + 1000);
        await MarketingPatientListItem.bulkCreate(batch.map((item) => ({ ...item, list_id: list.id })), { transaction });
      }
    }
    if (previousLiveList) list.counters = await refreshListCounters(list.id, transaction);

    if (sourceListId && normalizeText(body.active_segment_id || body.segment_id)) {
      const campaignItems = await MarketingPatientListItem.findAll({ where: { list_id: list.id }, transaction });
      await applyActiveSegmentSelection(list, campaignItems, body.active_segment_id || body.segment_id, transaction);
      list.counters = await refreshListCounters(list.id, transaction);
      await list.save({ transaction });
    }

    await MarketingPatientContactEvent.create({
      list_id: list.id,
      event_type: previousLiveList ? 'mass_recipient_list_refreshed'
        : recordKind === 'recipient_list' ? 'mass_recipient_list_created' : 'mass_campaign_created',
      channel: list.channel,
      payload: {
        channels,
        counters: list.counters || counters,
        source,
        record_kind: recordKind,
        source_list_id: sourceListId,
      },
      occurred_at: new Date(),
    }, { transaction });

    const created = await MarketingPatientList.findByPk(list.id, { transaction });
    const preview = itemPayloads.slice(0, 5).map((item, index) => ({ ...item, id: index + 1 }));
    const responseImportSummary = importSummary
      ? {
        ...importSummary,
        imported_items: itemPayloads
          .filter((item) => item.status === 'ready')
          .map(serializeImportResultItem),
        discarded_items: itemPayloads
          .filter((item) => String(item.status || '').startsWith('excluded'))
          .map(serializeImportResultItem),
      }
      : null;
    await guardReviewCare(effectiveScope, created, preview);
    return {
      success: true,
      campaign: serializeCampaign(created, { itemsPreview: preview, allowReviewCare: !!effectiveScope.reviewCareAuthority }),
      list: serializeCampaign(created, { itemsPreview: preview, allowReviewCare: !!effectiveScope.reviewCareAuthority }),
      import_result: responseImportSummary,
    };
  });
}

// Preview the configured audience without preparing, changing or starting it.
async function estimateCampaign(scope, campaignId, options = {}) {
  const list = await MarketingPatientList.findByPk(campaignId);
  ensureScopeAccess(list, scope);
  const allowedClinics = new Set(scope.clinicIds.map(Number));
  const ownedClinics = (list.clinic_ids || []).map(Number);
  if ((list.grupo_clinica_id && Number(list.grupo_clinica_id) !== Number(scope.groupId))
    || ownedClinics.some(id => !allowedClinics.has(id))) {
    throw Object.assign(new Error('Campaña de envíos masivos no encontrada en el ámbito actual.'), { status: 404 });
  }
  if (isReviewRequestList(list) || list.status === 'archived') {
    throw Object.assign(new Error('La estimación solo está disponible para campañas de envíos masivos.'), { status: 409 });
  }
  await guardReviewCare(scope, list);
  const channels = normalizeChannels(options.channels
    ? String(options.channels).split(',')
    : (list.criteria?.channels || [list.channel])).filter(channel => channel !== 'managed_calls');
  const useEmail = channels.includes('email');
  const useWhatsapp = channels.includes('whatsapp');
  const body = list.get({ plain: true });
  body.criteria = { ...body.criteria, channels };
  if (options.whatsapp_category) {
    body.criteria.template_commercial = options.whatsapp_category === 'marketing';
    body.criteria.template_usage = options.whatsapp_category === 'marketing' ? 'promocion' : 'informativa';
  }
  const segmentId = options.segment_id ?? list.criteria?.active_segment_id;
  const segment = segmentId ? findListSegment(list.criteria || {}, segmentId) : null;
  if (segmentId && !segment) throw Object.assign(new Error('El segmento ya no está disponible.'), { status: 409 });
  const rows = isLivePatientList(list)
    ? (await buildItemsFromCurrentPatients(scope, { record_kind: 'recipient_list' }, channels))
      .map(item => ({ ...item, id: item.paciente_id }))
    : await MarketingPatientListItem.findAll({
      where: { list_id: list.id },
      attributes: WHATSAPP_AUDIENCE_COLUMNS, order: [['id', 'ASC']], raw: true,
    });
  await guardReviewCare(scope, list, rows);
  const audience = segment ? rows.filter(item => itemMatchesSegment(item, segment)) : rows;
  const frozen = !!list.prepared_at || !!list.email_dispatch?.status || !!getDispatchConfig(list).job_id;
  const candidates = frozen ? audience : audience.map(item => ({ ...item, ...buildItemChannelEligibilityPatch(item, channels) }));
  const eligible = candidates.filter(item => item.status === 'ready' && !item.dispatch_status && !item.sent_at && item.selected);
  const commercial = useWhatsapp && usesCommercialWhatsappAudience(body);
  const whatsappStats = commercial ? (await assessCampaignWhatsapp(body, candidates, scope)).stats : null;
  const restrictions = useWhatsapp && !commercial
    ? await revalidateDispatchExclusions(body, eligible, scope, null, null, { preview: true }) : [];
  const denied = new Set(restrictions.map(({ item }) => item.id));
  const emailCandidates = [];
  let whatsapp = whatsappStats?.recipients || 0;
  let nonSpanishWhatsapp = whatsappStats?.unpriced || 0;
  if (useWhatsapp && !commercial) for (const item of eligible) {
    if (denied.has(item.id) || !whatsappAudience.mobile(item.phone)) continue;
    whatsapp++;
    if (!isSpanishWhatsappNumber(normalizePhoneDigits(item.phone))) nonSpanishWhatsapp++;
  }
  const emailPolicy = useEmail && list.email_dispatch?.status !== 'completed'
    ? await marketingEmailDispatchService.estimateCommercialEmailRestrictions(candidates, scope.clinicIds) : new Set();
  if (useEmail && list.email_dispatch?.status !== 'completed') for (const item of candidates) {
    if (!item.selected || item.status !== 'ready' || !marketingEmailDispatchService.isMarketingEmailAddress(item.email)
      || (list.scope_type === 'group' && !item.clinica_id)) continue;
    const hash = hashEmail(item.email);
    const clinicId = item.clinica_id || list.clinica_id;
    emailCandidates.push({ hash, scope: clinicId ? `clinic:${clinicId}` : null, blocked: emailPolicy.has(Number(item.paciente_id)) });
  }
  const groupScope = list.grupo_clinica_id ? `group:${list.grupo_clinica_id}` : null;
  const hashes = [...new Set(emailCandidates.map(entry => entry.hash))];
  const scopes = ['global', ...(groupScope ? [groupScope] : []),
    ...new Set(emailCandidates.map(entry => entry.scope).filter(Boolean))];
  const suppressed = new Set();
  for (let offset = 0; offset < hashes.length; offset += 500) {
    const matches = await db.EmailSuppression.findAll({
      where: { email_hash: { [Op.in]: hashes.slice(offset, offset + 500) }, status: 'active',
        stream: { [Op.in]: ['all', 'marketing'] }, scope: { [Op.in]: scopes } },
      attributes: ['email_hash', 'scope'], raw: true,
    });
    for (const match of matches) suppressed.add(`${match.scope}:${match.email_hash}`);
  }
  const uniqueEmail = new Set(emailCandidates.map(item => item.hash));
  const email = new Set(emailCandidates.filter(({ hash, scope: clinicScope, blocked }) =>
    !blocked && ![clinicScope, groupScope, 'global'].some(key => key && suppressed.has(`${key}:${hash}`))).map(item => item.hash)).size;
  const cadence = useWhatsapp ? normalizeBulkSendSettingsPayload((await getAdminBulkSendSettings().catch(() => null))?.settings) : null;
  return {
    success: true,
    audience: audience.length,
    ...(cadence ? { whatsapp_cadence: { batch_size: cadence.batch_size, delay_ms: cadence.delay_ms } } : {}),
    ...(useWhatsapp ? { whatsapp: { recipients: whatsapp, excluded: eligible.length - whatsapp, ...whatsappStats,
      unpriced: nonSpanishWhatsapp,
      cost: marketingEmailService.whatsappProviderCostEstimate(whatsapp - nonSpanishWhatsapp, options.whatsapp_category) } } : {}),
    ...(useEmail ? { email: { recipients: email, excluded: uniqueEmail.size - email, unique_addresses: uniqueEmail.size,
      cost: marketingEmailService.providerCostEstimate(email) } } : {}),
  };
}

// The Spanish rate applies only to national mobiles or explicit +34/0034 numbers.
function isSpanishWhatsappNumber(phone) {
  return /^(?:(?:00)?34)?[67]\d{8}$/.test(phone || '');
}

async function getCampaign(scope, campaignId) {
  const list = await MarketingPatientList.findByPk(campaignId);
  ensureScopeAccess(list, scope);
  await guardReviewCare(scope, list);
  await reconcileListMessageState(list, scope);
  const reloaded = await MarketingPatientList.findByPk(list.id);
  await hydrateListTemplateSnapshots(reloaded);
  const items = await MarketingPatientListItem.findAll({
    where: { list_id: list.id },
    order: [['id', 'ASC']],
    limit: 1000,
  });
  if (Number(list.criteria?.review_care_version) === 1 || items.some(careSnapshots.hasCareSnapshot)) {
    await require('./reviewCareContext.service').current().guard({ list, items, scope });
  }
  const report = await buildListReport(list.id);
  return {
    success: true,
    campaign: serializeCampaign(reloaded, { itemsPreview: items.slice(0, 5), allowReviewCare: !!scope.reviewCareAuthority }),
    list: serializeCampaign(reloaded, { itemsPreview: items.slice(0, 5), allowReviewCare: !!scope.reviewCareAuthority }),
    items: items.map(item => serializeItem(item, { allowReviewCare: !!scope.reviewCareAuthority })),
    report,
  };
}

function getListItemDedupeKey(item) {
  const phoneDigits = normalizePhoneDigits(item?.phone || '');
  if (phoneDigits) return `phone:${phoneDigits}`;
  const email = normalizeText(item?.email).toLowerCase();
  if (email) return `email:${email}`;
  const patientId = Number(item?.paciente_id || item?.patient_id || 0);
  if (Number.isInteger(patientId) && patientId > 0) return `patient:${patientId}`;
  const name = normalizeKey(item?.name || '');
  return name ? `name:${name}` : null;
}

const appendImportMetadata = new Set([
  'fecha_importacion', 'fecha_importacion_texto', 'lote_importacion', 'import_care_date',
  'nombre', 'apellido', 'apellidos', 'nombre_completo',
]);

function missingImportValue(value) {
  return value == null || (typeof value === 'string' && !value.trim());
}

function appendContactIndex(items, field, normalize) {
  const index = new Map();
  const add = item => {
    const value = normalize(item[field]);
    if (!value) return;
    const matches = index.get(value) || new Set();
    matches.add(item);
    index.set(value, matches);
  };
  for (const item of items) add(item);
  return { index, add };
}

async function mergeRecipientListImport(incoming, existing, transaction) {
  const normalizeEmail = value => normalizeText(value).toLowerCase();
  const contacts = existing.map(row => ({ ...row.get({ plain: true }), row }));
  const byEmail = appendContactIndex(contacts, 'email', normalizeEmail);
  const byPhone = appendContactIndex(contacts, 'phone', normalizePhoneDigits);
  const newItems = [];
  const rejected = [];
  const enriched = new Set();
  const plans = new Map();

  for (const item of incoming) {
    if (String(item.status || '').startsWith('excluded')) {
      rejected.push(item);
      continue;
    }
    const email = normalizeEmail(item.email);
    const phone = normalizePhoneDigits(item.phone);
    const emailMatches = byEmail.index.get(email);
    const phoneMatches = [...(byPhone.index.get(phone) || [])]
      .filter(match => !email || !normalizeEmail(match.email));
    const matches = emailMatches?.size ? [...emailMatches] : phoneMatches;
    if (!matches.length) {
      byEmail.add(item);
      byPhone.add(item);
      newItems.push(item);
      continue;
    }
    const [match] = matches;
    const originalEmail = normalizeEmail(match.email);
    const compatible = matches.length === 1 && (!email || !originalEmail || email === originalEmail);
    if (compatible) {
      const patch = {};
      for (const field of ['phone', 'email']) {
        if (missingImportValue(match[field]) && !missingImportValue(item[field])) patch[field] = item[field];
      }
      const customFields = { ...(match.custom_fields || {}) };
      for (const [field, value] of Object.entries(careSnapshots.stripCareSnapshot(item.custom_fields) || {})) {
        if (!appendImportMetadata.has(field) && missingImportValue(customFields[field]) && !missingImportValue(value)) {
          customFields[field] = value;
          patch.custom_fields = customFields;
        }
      }
      if (Object.keys(patch).length) {
        if (match.row) {
          plans.set(match.row, { ...plans.get(match.row), ...patch });
          enriched.add(match.id);
        }
        Object.assign(match, patch);
        byEmail.add(match);
        byPhone.add(match);
        continue;
      }
    }
    rejected.push({
      ...item,
      status: 'excluded_duplicate',
      reason: compatible ? 'El contacto ya existe en la lista' : 'La coincidencia no identifica a un solo contacto',
      exclusion_reason: 'duplicado',
      selected: false,
    });
  }
  for (const [item, patch] of plans) await item.update(patch, { transaction });
  return { newItems, rejected, enriched: enriched.size };
}

function mergeCustomFieldSchemas(existingSchema = [], incomingSchema = [], { preserveExisting = false } = {}) {
  const fields = new Map();
  for (const field of [...(Array.isArray(existingSchema) ? existingSchema : []), ...(Array.isArray(incomingSchema) ? incomingSchema : [])]) {
    if (!field || typeof field !== 'object') continue;
    const key = normalizeKey(field.key || field.name || field.variable);
    if (!key || (preserveExisting && fields.has(key))) continue;
    fields.set(key, {
      key,
      label: normalizeText(field.label) || key.split('_').map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(' '),
      type: normalizeText(field.type) || 'text',
      source: normalizeText(field.source) || 'import',
      ...(field.source_column || field.sourceColumn ? { source_column: normalizeText(field.source_column || field.sourceColumn) } : {}),
    });
  }
  return Array.from(fields.values());
}

function buildImportMetadata(body = {}) {
  const importedAt = new Date();
  const importBatchId = normalizeText(body.import_batch_id || body.importBatchId)
    || crypto.randomBytes(8).toString('hex');
  return {
    importBatchId,
    importedAt,
    importedAtIso: importedAt.toISOString(),
    importedAtDate: importedAt.toISOString().slice(0, 10),
    importedAtLabel: importedAt.toLocaleString('es-ES', {
      timeZone: 'Europe/Madrid',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }),
  };
}

function withImportTrackingSchema(schema = []) {
  return mergeCustomFieldSchemas(schema, [
    {
      key: 'fecha_importacion',
      label: 'Fecha importación',
      type: 'date',
      source: 'system',
      source_column: 'Fecha importación',
    },
    {
      key: 'lote_importacion',
      label: 'Lote importación',
      type: 'text',
      source: 'system',
      source_column: 'Lote importación',
    },
  ]);
}

function buildImportSummary(itemPayloads = [], metadata = {}) {
  const reasons = {};
  for (const item of itemPayloads) {
    if (!String(item.status || '').startsWith('excluded')) continue;
    const key = normalizeKey(item.exclusion_reason || item.status || 'otro') || 'otro';
    reasons[key] = (reasons[key] || 0) + 1;
  }
  return {
    import_batch_id: metadata.importBatchId || null,
    imported_at: metadata.importedAtIso || null,
    total: itemPayloads.length,
    imported: itemPayloads.filter((item) => item.status === 'ready').length,
    discarded: itemPayloads.filter((item) => String(item.status || '').startsWith('excluded')).length,
    reasons,
  };
}

function serializeImportResultItem(item) {
  return {
    name: item?.name || null,
    phone: item?.phone || null,
    email: item?.email || null,
    status: item?.status || null,
    reason: item?.reason || null,
    exclusion_reason: item?.exclusion_reason || null,
    custom_fields: item?.custom_fields || {},
  };
}

function normalizeListSegment(segment = {}) {
  if (!segment || typeof segment !== 'object') return null;
  const field = normalizeKey(segment.field || segment.key || '');
  const value = normalizeText(segment.value);
  if (!field) return null;
  const allowedOperators = new Set(['equals', 'contains', 'not_empty']);
  const operator = allowedOperators.has(normalizeKey(segment.operator || 'equals'))
    ? normalizeKey(segment.operator || 'equals')
    : 'equals';
  if (operator !== 'not_empty' && !value) return null;
  return {
    id: normalizeText(segment.id) || crypto.randomBytes(6).toString('hex'),
    name: normalizeText(segment.name) || `Segmento ${field}`,
    field,
    operator,
    value,
    created_at: new Date().toISOString(),
  };
}

function getListSegments(criteria = {}) {
  return Array.isArray(criteria?.segments) ? criteria.segments : [];
}

function findListSegment(criteria = {}, segmentId = '') {
  const id = normalizeText(segmentId);
  if (!id) return null;
  return getListSegments(criteria).find((segment) => String(segment?.id || '') === id) || null;
}

function getSegmentItemValue(item = {}, field = '') {
  const key = normalizeKey(field);
  if (key === 'name' || key === 'nombre') return normalizeText(item.name);
  if (key === 'phone' || key === 'telefono') return normalizeText(item.phone);
  if (key === 'email') return normalizeText(item.email);
  if (key === 'status' || key === 'estado') return normalizeText(item.status);
  const custom = item.custom_fields || {};
  if (custom[key] !== undefined && custom[key] !== null) return normalizeText(custom[key]);
  const matched = Object.entries(custom).find(([rawKey]) => normalizeKey(rawKey) === key);
  return matched ? normalizeText(matched[1]) : '';
}

function itemMatchesSegment(item = {}, segment = {}) {
  const field = normalizeKey(segment.field || segment.key || '');
  const operator = normalizeKey(segment.operator || 'equals');
  const expected = normalizeText(segment.value).toLowerCase();
  const value = getSegmentItemValue(item, field).toLowerCase();
  if (!field) return false;
  if (operator === 'not_empty') return !!value;
  if (operator === 'contains') return !!expected && value.includes(expected);
  return !!expected && value === expected;
}

function annotateSegmentCounts(criteria = {}, items = []) {
  const plainItems = items.map((item) => (item?.get ? item.get({ plain: true }) : item));
  const segmentCounts = {};
  const segments = getListSegments(criteria).map((segment) => {
    const id = normalizeText(segment?.id);
    const count = plainItems.filter((item) => itemMatchesSegment(item, segment)).length;
    if (id) segmentCounts[id] = count;
    return { ...segment, count };
  });
  return {
    ...criteria,
    segments,
    segment_counts: segmentCounts,
  };
}

async function applyActiveSegmentSelection(list, items = [], activeSegmentId = null, transaction = null) {
  const activeId = normalizeText(activeSegmentId);
  const plainItems = items.map((item) => (item?.get ? item.get({ plain: true }) : item));
  if (!activeId) {
    const readyIds = plainItems
      .filter((item) => item.status === 'ready' && item.selected === false)
      .map((item) => item.id)
      .filter(Boolean);
    if (readyIds.length) {
      await MarketingPatientListItem.update(
        { selected: true },
        { where: { id: { [Op.in]: readyIds }, list_id: list.id }, transaction }
      );
    }
    return plainItems.map((item) => item.status === 'ready' ? { ...item, selected: true } : item);
  }
  const segment = findListSegment(list.criteria || {}, activeId);
  if (!segment) {
    return plainItems;
  }
  const selectedIds = new Set(
    plainItems
      .filter((item) => item.status === 'ready' && itemMatchesSegment(item, segment))
      .map((item) => item.id)
      .filter(Boolean)
  );
  await MarketingPatientListItem.update(
    { selected: false },
    { where: { list_id: list.id, status: 'ready' }, transaction }
  );
  if (selectedIds.size) {
    await MarketingPatientListItem.update(
      { selected: true },
      { where: { id: { [Op.in]: Array.from(selectedIds) }, list_id: list.id }, transaction }
    );
  }
  return plainItems.map((item) => item.status === 'ready'
    ? { ...item, selected: selectedIds.has(item.id) }
    : item);
}

async function updateCampaign(scope, campaignId, body = {}, userId = null) {
  const list = await MarketingPatientList.findByPk(campaignId);
  ensureScopeAccess(list, scope);
  await guardReviewCare(scope, list);
  if (String(list.status || '') === 'archived') {
    const err = new Error('No se puede editar una lista archivada');
    err.status = 409;
    throw err;
  }

  const listName = normalizeText(body.name || body.list_name);
  const campaignName = normalizeText(body.campaign_name || body.campaignName);
  const requestedStatus = normalizeText(body.status || body.state);
  const incomingChannels = body.channels || body.destinations || null;
  const channels = incomingChannels ? normalizeChannels(incomingChannels) : null;
  const appendRows = Array.isArray(body.append_rows)
    ? body.append_rows.filter((row) => row && typeof row === 'object')
    : [];

  const nextCriteria = {
    ...(list.criteria || {}),
  };
  if (listName) nextCriteria.list_name = listName;
  if (campaignName) nextCriteria.campaign_name = campaignName;
  if (channels) nextCriteria.channels = channels;
  const whatsappDraftEditable = ['draft', 'prepared'].includes(list.status) && !getDispatchConfig(list).job_id;
  const draftWhatsapp = normalizeChannels(nextCriteria.channels || list.action_mode || list.channel).includes('whatsapp');
  if (whatsappDraftEditable && normalizeMassSendRecordKind(nextCriteria.record_kind, 'campaign') === 'campaign'
    && !isReviewRequestList(list)) {
    if (body.whatsapp_lead_capture_policy !== undefined) nextCriteria.whatsapp_lead_capture_policy = whatsappLeadCapturePolicy(body.whatsapp_lead_capture_policy);
    if (body.capture_whatsapp_info_leads !== undefined || !draftWhatsapp) {
      nextCriteria.capture_whatsapp_info_leads = draftWhatsapp && body.capture_whatsapp_info_leads === true;
    }
    const nextTemplateId = body.whatsapp_template_id ?? body.template_id ?? nextCriteria.whatsapp_template_id;
    if (Number(nextTemplateId) !== Number(nextCriteria.whatsapp_header_image?.template_id)) {
      nextCriteria.whatsapp_header_image = null;
    }
    if (body.whatsapp_header_image_asset_id !== undefined) {
      nextCriteria.whatsapp_header_image = draftWhatsapp && nextTemplateId
        ? await campaignImageForSelection(list, nextTemplateId, body.whatsapp_header_image_asset_id) : null;
    }
  }
  if (body.whatsapp_template_id !== undefined || body.template_id !== undefined) {
    nextCriteria.whatsapp_template_id = Number(body.whatsapp_template_id || body.template_id || 0) || null;
    if ((body.whatsapp_template_id || body.template_id)
      && (Object.prototype.hasOwnProperty.call(body, 'review_team_photo_url')
        || Object.prototype.hasOwnProperty.call(body, 'reviewTeamPhotoUrl'))) {
      nextCriteria.review_team_photo_url = resolveReviewTeamPhotoSelection(body, nextCriteria.review_team_photo_url);
    }
  }
  if (body.email_template_id !== undefined) {
    nextCriteria.email_template_id = Number(body.email_template_id || 0) || null;
  }
  if (body.email_sender_identity_id !== undefined) {
    nextCriteria.email_sender_identity_id = Number(body.email_sender_identity_id || 0) || null;
  }
  if (body.email_subject !== undefined || body.emailSubject !== undefined) {
    nextCriteria.email_subject = normalizeText(body.email_subject || body.emailSubject) || null;
  }
  if (body.email_preheader !== undefined || body.emailPreheader !== undefined) {
    nextCriteria.email_preheader = campaignEmailPreheader(body);
  }
  if (
    body.sender_origin_id !== undefined
    || body.whatsapp_sender_origin_id !== undefined
    || body.senderOriginId !== undefined
  ) {
    nextCriteria.sender_origin_id = getRequestedWhatsappSenderOriginId(body);
  }
  if (body.template_usage !== undefined) nextCriteria.template_usage = normalizeTemplateUsage(body.template_usage);
  if (body.template_commercial !== undefined) nextCriteria.template_commercial = body.template_commercial === true;
  if (body.sender_name !== undefined || body.senderName !== undefined || body.usuario_nombre !== undefined) {
    nextCriteria.sender_name = normalizeCampaignSenderName(
      body.sender_name ?? body.senderName ?? body.usuario_nombre
    ) || null;
  }
  if (body.opt_out_text !== undefined) nextCriteria.opt_out_text = normalizeText(body.opt_out_text) || null;
  if (body.consent_acknowledged !== undefined) nextCriteria.consent_acknowledged = body.consent_acknowledged === true;
  Object.assign(nextCriteria, campaignScheduleCriteria(list.criteria || {}, body,
    channels || normalizeChannels(nextCriteria.channels || list.action_mode || list.channel), list));
  if (body.whatsapp_cadence !== undefined) {
    ensureDispatchableCampaignRecord(list);
    if (!['draft', 'prepared'].includes(list.status) || getDispatchConfig(list).job_id || isReviewRequestList(list)
      || !normalizeChannels(nextCriteria.channels || list.action_mode || list.channel).includes('whatsapp')) {
      throw Object.assign(new Error('Modifica el ritmo de una cola activa desde el estado del envío.'), { status: 409 });
    }
    nextCriteria.whatsapp_cadence = require('../lib/marketing-whatsapp-cadence').draftCadence(body);
  }
  if (body.whatsapp_dispatch_window !== undefined) {
    ensureDispatchableCampaignRecord(list);
    if (!whatsappDraftEditable || isReviewRequestList(list) || !draftWhatsapp) {
      throw Object.assign(new Error('El horario de WhatsApp solo se puede cambiar antes de iniciar el envío.'), { status: 409 });
    }
    nextCriteria.whatsapp_dispatch_window = normalizeWhatsappDispatchWindow(body.whatsapp_dispatch_window);
  }
  if (
    body.link_tracking !== undefined ||
    body.link_tracking_enabled !== undefined ||
    body.tracking_domain_mode !== undefined ||
    body.tracking_custom_subdomain !== undefined ||
    body.tracking_domain !== undefined
  ) {
    nextCriteria.link_tracking = buildLinkTrackingCriteria(body, nextCriteria);
  }
  const incomingSegment = normalizeListSegment(body.segment);
  if (incomingSegment) {
    const previousSegments = Array.isArray(nextCriteria.segments) ? nextCriteria.segments : [];
    nextCriteria.segments = [
      incomingSegment,
      ...previousSegments.filter((segment) => String(segment?.id || '') !== incomingSegment.id),
    ];
  }
  if (body.active_segment_id !== undefined || body.segment_id !== undefined) {
    nextCriteria.active_segment_id = normalizeText(body.active_segment_id || body.segment_id) || null;
  }
  if (body.auto_send_when_template_approved !== undefined || body.auto_send_when_approved !== undefined) {
    nextCriteria.auto_send_when_template_approved = body.auto_send_when_template_approved === true || body.auto_send_when_approved === true;
  }
  if (body.welcome_message !== undefined) {
    nextCriteria.welcome_message = body.welcome_message && typeof body.welcome_message === 'object'
      ? body.welcome_message
      : null;
  }

  const updatePayload = { criteria: nextCriteria };
  if (body.email_template_id !== undefined) updatePayload.email_template_id = nextCriteria.email_template_id;
  if (body.email_sender_identity_id !== undefined) updatePayload.email_sender_identity_id = nextCriteria.email_sender_identity_id;
  if (requestedStatus === 'archived') {
    updatePayload.status = 'archived';
  }
  if (body.whatsapp_template_id !== undefined || body.template_id !== undefined) {
    if (nextCriteria.whatsapp_template_id) {
      const template = await resolveWhatsappTemplate(nextCriteria.whatsapp_template_id, scope);
      updatePayload.template_id = null;
      updatePayload.template_snapshot = buildTemplateSnapshot(template);
    } else {
      updatePayload.template_snapshot = null;
    }
  }
  if (listName) updatePayload.name = listName;
  if (channels) {
    updatePayload.action_mode = channels.join(',');
    updatePayload.channel = channels[0] || list.channel || 'whatsapp';
  }

  let appendedCount = 0;
  let appendedReady = 0;
  let appendedExcluded = 0;
  let appendedEnriched = 0;
  let appendImportSummary = null;

  await db.sequelize.transaction(async (transaction) => {
    let lockedList = list;
    if (appendRows.length) {
      lockedList = await MarketingPatientList.findByPk(list.id, { transaction, lock: transaction.LOCK.UPDATE });
      ensureScopeAccess(lockedList, scope);
      if (lockedList.status === 'archived') {
        throw Object.assign(new Error('La lista de destinatarios está archivada'), { status: 409 });
      }
      const lastUpdate = row => new Date(row.updatedAt || row.updated_at || 0).getTime();
      if (lastUpdate(lockedList) !== lastUpdate(list)) {
        throw Object.assign(new Error('La lista cambió durante la importación. Vuelve a cargarla e inténtalo de nuevo.'), { status: 409 });
      }
    }
    if (requestedStatus === 'archived') {
      const preservedRecipientListId = await preserveRecipientListOnArchive(list, userId, transaction);
      if (preservedRecipientListId) {
        nextCriteria.preserved_recipient_list_id = preservedRecipientListId;
        updatePayload.criteria = nextCriteria;
      }
    }
    if (appendRows.length) {
      const effectiveChannels = channels || normalizeChannels(nextCriteria.channels || list.action_mode || list.channel || 'whatsapp');
      const importBody = {
        ...nextCriteria,
        ...body,
        clinic_id: list.clinica_id || body.clinic_id || body.clinica_id || null,
        column_mapping: body.column_mapping || nextCriteria.column_mapping || {},
        custom_fields_schema: body.custom_fields_schema || list.custom_fields_schema || nextCriteria.custom_fields_schema || [],
        name_format: body.name_format || nextCriteria.name_format || 'auto',
      };
      const enrichRecipientList = nextCriteria.record_kind === 'recipient_list' && !isReviewRequestList(list);
      const importResult = buildItemsFromRows(appendRows, importBody, effectiveChannels, { reusableAppend: enrichRecipientList });
      let itemPayloads = importResult.items;
      itemPayloads = await attachExistingPatientContext(itemPayloads, scope, transaction);
      if (Number(list.criteria?.review_care_version) === 1) {
        itemPayloads = await prepareReviewItemsForExclusions(itemPayloads, scope, importBody);
        itemPayloads = itemPayloads.map(item => careSnapshots.bindCareSnapshot(item, list.id));
      }
      if (isReviewRequestList(list) || (nextCriteria.record_kind === 'campaign' && nextCriteria.template_commercial === true
        && effectiveChannels.includes('whatsapp') && !effectiveChannels.includes('email'))) {
        itemPayloads = await applyMarketingOptOutExclusions(itemPayloads, scope, transaction, { reviewRequest: isReviewRequestList(list) });
      }
      if (!enrichRecipientList && isCommercialAudience(effectiveChannels,
        nextCriteria.template_commercial === true || isCommercialTemplateUsage(nextCriteria.template_usage), isReviewRequestList(list))) {
        itemPayloads = await applyUnwantedAudienceExclusions(itemPayloads, effectiveChannels, scope, transaction);
      }

      const existingRows = await MarketingPatientListItem.findAll({
        where: { list_id: list.id },
        attributes: ['id', 'paciente_id', 'name', 'phone', 'email', 'custom_fields'],
        order: [['id', 'ASC']],
        raw: !enrichRecipientList,
        transaction,
      });
      let readyItemPayloads;
      let rejectedItemPayloads;
      if (enrichRecipientList) {
        const merged = await mergeRecipientListImport(itemPayloads, existingRows, transaction);
        readyItemPayloads = merged.newItems;
        rejectedItemPayloads = merged.rejected;
        appendedEnriched = merged.enriched;
      } else {
        const existingKeys = new Set(existingRows.map(getListItemDedupeKey).filter(Boolean));
        itemPayloads = itemPayloads.map((item) => {
          if (String(item.status || '').startsWith('excluded')) return item;
          const key = getListItemDedupeKey(item);
          if (key && existingKeys.has(key)) {
            return {
              ...item,
              status: 'excluded_duplicate',
              reason: 'Duplicado con un contacto ya existente en la lista',
              exclusion_reason: 'duplicado',
              selected: false,
            };
          }
          if (key) existingKeys.add(key);
          return item;
        });
        readyItemPayloads = itemPayloads.filter((item) => item.status === 'ready');
        rejectedItemPayloads = itemPayloads.filter((item) => String(item.status || '').startsWith('excluded'));
      }
      appendedCount = itemPayloads.length;
      appendedReady = readyItemPayloads.length;
      appendedExcluded = rejectedItemPayloads.length;
      appendImportSummary = {
        ...buildImportSummary([...readyItemPayloads, ...rejectedItemPayloads], importResult.importMetadata),
        total: appendedCount,
        updated_existing: appendedEnriched,
        imported_items: readyItemPayloads.map(serializeImportResultItem),
        discarded_items: rejectedItemPayloads.map(serializeImportResultItem),
      };

      if (readyItemPayloads.length) {
        await MarketingPatientListItem.bulkCreate(
          readyItemPayloads.map((item) => ({ ...item, list_id: list.id })),
          { transaction }
        );
      }

      if (readyItemPayloads.length || appendedEnriched) {
        nextCriteria.column_mapping = importResult.columnMapping;
        nextCriteria.import_date_format = importBody.import_date_format || 'dmy';
        nextCriteria.import_excel_date_system = importBody.import_excel_date_system || '1900';
        nextCriteria.name_format = importResult.nameFormat;
        updatePayload.custom_fields_schema = mergeCustomFieldSchemas(lockedList.custom_fields_schema || [], importResult.customFieldsSchema || [],
          { preserveExisting: enrichRecipientList });
        if (!enrichRecipientList) updatePayload.condition_summary = 'Lista externa importada para campaña puntual, con contactos añadidos posteriormente.';
      }
      updatePayload.exclusion_summary = list.exclusion_summary || 'Sin exclusiones detectadas.';
    }

    let segmentItems = await MarketingPatientListItem.findAll({ where: { list_id: list.id }, transaction });
    if (channels) {
      await revalidateItemsForChannels(segmentItems, channels, transaction);
      segmentItems = await MarketingPatientListItem.findAll({ where: { list_id: list.id }, transaction });
    }
    updatePayload.criteria = annotateSegmentCounts(updatePayload.criteria || nextCriteria, segmentItems);
    await list.update(updatePayload, { transaction });
    const counters = await refreshListCounters(list.id, transaction);
    await MarketingPatientContactEvent.create({
      list_id: list.id,
      event_type: appendRows.length ? 'mass_campaign_contacts_appended' : 'mass_campaign_updated',
      channel: updatePayload.channel || list.channel,
      payload: {
        user_id: userId || null,
        changed: Object.keys(updatePayload),
        appended_count: appendedCount,
        appended_ready: appendedReady,
        appended_excluded: appendedExcluded,
        appended_enriched: appendedEnriched,
        counters,
      },
      occurred_at: new Date(),
    }, { transaction });
  });

  const reloaded = await MarketingPatientList.findByPk(list.id);
  await hydrateListTemplateSnapshots(reloaded);
  const items = await MarketingPatientListItem.findAll({
    where: { list_id: list.id },
    order: [['id', 'ASC']],
    limit: 5,
  });
  await guardReviewCare(scope, list, items);
  return {
    success: true,
    campaign: serializeCampaign(reloaded, { itemsPreview: items, allowReviewCare: !!scope.reviewCareAuthority }),
    list: serializeCampaign(reloaded, { itemsPreview: items, allowReviewCare: !!scope.reviewCareAuthority }),
    import_result: appendImportSummary,
  };
}

async function resolveWhatsappTemplate(templateId, scope) {
  const safeId = Number(templateId || 0);
  if (!safeId || !WhatsappTemplate) return null;
  const template = await WhatsappTemplate.findByPk(safeId, {
    include: [{ model: db.WhatsappTemplateCatalog, as: 'catalog', attributes: ['id', 'name', 'display_name', 'body_text', 'variables'], required: false }],
  });
  if (!template) {
    const err = new Error('Plantilla WhatsApp no encontrada');
    err.status = 404;
    throw err;
  }
  const clinicIds = new Set((scope?.clinicIds || []).map(Number));
  if (template.clinic_id && clinicIds.size && !clinicIds.has(Number(template.clinic_id))) {
    const err = new Error('La plantilla no pertenece a la clínica seleccionada');
    err.status = 403;
    throw err;
  }
  return template;
}

function extractBodyText(components) {
  const body = parseTemplateComponents(components)
    .find((component) => String(component?.type || '').toUpperCase() === 'BODY');
  return body?.text || '';
}

function buildTemplateSnapshot(template) {
  if (!template) return null;
  const plain = template.get ? template.get({ plain: true }) : template;
  return {
    id: plain.id,
    name: plain.name,
    display_name: plain.catalog?.display_name || plain.display_name || plain.name,
    category: plain.category || plain.catalog?.category || null,
    status: plain.status,
    rejection_reason: plain.rejection_reason || null,
    language: plain.language || 'es',
    body: extractBodyText(plain.components),
    has_image_header: templateHasImageHeader(plain),
    variables: buildWhatsappTemplateVariableContract(plain),
    captured_at: new Date().toISOString(),
  };
}

function getTemplateWabaId(template) {
  const plain = template?.get ? template.get({ plain: true }) : (template || {});
  return normalizeText(plain.waba_id || plain.wabaId || '');
}

async function getReviewWabaIdForScope(scope) {
  const clinicIds = Array.isArray(scope?.clinicIds)
    ? scope.clinicIds.filter(Number.isInteger)
    : [];
  if (!clinicIds.length) return '';
  const clinicConfig = await whatsappService.getClinicConfig(clinicIds[0], {
    purpose: 'review_requests',
  }).catch(() => null);
  return normalizeText(clinicConfig?.wabaId || '');
}

function scoreWhatsappTemplateForScope(template, clinicIds, targetWabaId = '') {
  const plain = template?.get ? template.get({ plain: true }) : (template || {});
  const clinicId = Number(plain.clinic_id || 0);
  const wabaId = getTemplateWabaId(plain);
  if (!targetWabaId || wabaId !== targetWabaId) return 0;
  if (clinicId && !clinicIds.includes(clinicId)) return 0;
  if (clinicId && clinicIds.includes(clinicId)) return 3;
  if (wabaId === targetWabaId) return 2;
  return 0;
}

async function resolveWhatsappTemplateForClinic(template, clinicId, clinicConfig = null) {
  const safeClinicId = Number(clinicId || 0);
  if (!template || !safeClinicId) return null;
  const config = clinicConfig || await whatsappService.getClinicConfig(safeClinicId);
  return require('./whatsappTemplateScope.service').resolveTemplateInWaba({
    template, clinicId: safeClinicId, wabaId: config?.wabaId,
  });
}

function resolveReviewDisplayClinicName(list, clinic) {
  const criteria = asPlainObject(list?.criteria);
  const explicit = normalizeText(criteria.review_display_clinic_name || criteria.reviewDisplayClinicName || '');
  if (explicit) return explicit;
  const shouldPreferGoogleName = isReviewRequestList(list)
    || criteria.review_request === true
    || String(criteria.review_request || '').toLowerCase() === 'true'
    || isReviewTemplateUsage(criteria.template_usage);
  return normalizeText(
    (shouldPreferGoogleName
      ? (clinic?.perfil_google_location_name || clinic?.location_name || clinic?.google_location_name)
      : '')
    || clinic?.nombre_clinica
    || clinic?.nombre
    || 'tu clínica'
  );
}

function resolveReviewSenderName(list) {
  const criteria = asPlainObject(list?.criteria);
  return normalizeReviewSenderName(
    criteria.review_sender_name
    || criteria.reviewSenderName
    || criteria.firma_resenas
    || ''
  );
}

function firstTokenFromName(value) {
  const clean = toTitleCaseName(value).replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const commaParts = clean.split(',').map((part) => part.trim()).filter(Boolean);
  if (commaParts.length > 1) {
    return commaParts[1].split(' ')[0] || commaParts[0].split(' ')[0] || '';
  }
  return clean.split(' ')[0] || '';
}

function resolvePatientFirstNameForTemplate(item = {}, { fallback = 'Paciente' } = {}) {
  const custom = asPlainObject(item.custom_fields);
  return firstTokenFromName(
    custom.nombre
    || custom.nombre_paciente
    || custom.first_name
    || custom.firstname
    || item.first_name
    || item.firstname
    || item.name
    || ''
  ) || fallback;
}

function resolveVariableValue(variableName, item, list, clinic) {
  const key = normalizeKey(variableName);
  const custom = item.custom_fields || {};
  const displayClinicName = resolveReviewDisplayClinicName(list, clinic);
  const reviewSenderName = resolveReviewSenderName(list);
  const campaignSenderName = resolveCampaignSenderName(list);
  const patientFirstName = resolvePatientFirstNameForTemplate(item || {});
  const patientFullName = normalizeText(custom.nombre_completo || item.name || patientFirstName);
  const values = {
    nombre: patientFirstName,
    nombre_paciente: patientFirstName,
    nombrepaciente: patientFirstName,
    apellido: custom.apellido || custom.apellidos || custom.apellido_paciente || '',
    apellidos: custom.apellidos || custom.apellido || custom.apellido_paciente || '',
    apellido_paciente: custom.apellido_paciente || custom.apellido || custom.apellidos || '',
    nombre_completo: patientFullName,
    telefono: item.phone,
    email: item.email,
    clinica: displayClinicName,
    nombre_clinica: displayClinicName,
    nombreclinica: displayClinicName,
    nombre_clinica_visible: displayClinicName,
    firma_resenas: reviewSenderName,
    nombre_remitente_resenas: reviewSenderName,
    remitente_resena: reviewSenderName,
    review_sender_name: reviewSenderName,
    usuario_nombre: campaignSenderName,
    nombre_remitente: campaignSenderName,
    sender_name: campaignSenderName,
    telefono_clinica: clinic?.telefono || clinic?.telefono_clinica || '',
    direccion_clinica: clinic?.direccion || '',
    url_web_clinica: clinic?.url_web || '',
    url_ficha_local_clinica: clinic?.url_ficha_local || '',
    clinic_local_profile_url: clinic?.url_ficha_local || '',
    url_perfil_google_clinica: clinic?.url_perfil_google || clinic?.url_ficha_local || '',
    google_profile_url: clinic?.url_perfil_google || clinic?.url_ficha_local || '',
    clinic_google_profile_url: clinic?.url_perfil_google || clinic?.url_ficha_local || '',
    url_como_llegar_clinica: clinic?.url_como_llegar || clinic?.url_perfil_google || clinic?.url_ficha_local || '',
    url_como_llegar: clinic?.url_como_llegar || clinic?.url_perfil_google || clinic?.url_ficha_local || '',
    url_dejar_resena_clinica: clinic?.url_dejar_resena || '',
    url_dejar_resena: clinic?.url_dejar_resena || '',
    enlace_resena: clinic?.url_dejar_resena || '',
    tratamiento: item.treatment || '',
    fecha: custom.fecha || custom.fecha_cita || '',
    fecha_cita: custom.fecha_cita || custom.fecha || '',
    fecha_ultima_cita_asistida: resolveLastAttendedAppointmentDate(item),
    referencia_visita: custom.referencia_visita || (custom.fecha_cita || custom.fecha ? `el pasado ${custom.fecha_cita || custom.fecha}` : 'en tu última atención'),
    referencia_cita: custom.referencia_visita || (custom.fecha_cita || custom.fecha ? `el pasado ${custom.fecha_cita || custom.fecha}` : 'en tu última atención'),
  };
  if (isReviewRequestList(list)) {
    const criteria = asPlainObject(list?.criteria);
    // These are campaign choices, not patient attributes. A frozen audience
    // must not override a later explicit choice of clinic name or review team.
    if (['clinica', 'nombre_clinica', 'nombreclinica', 'nombre_clinica_visible'].includes(key)
      && normalizeText(criteria.review_display_clinic_name || criteria.reviewDisplayClinicName || '')) {
      return displayClinicName;
    }
    if (['firma_resenas', 'nombre_remitente_resenas', 'remitente_resena', 'review_sender_name'].includes(key)
      && normalizeText(criteria.review_sender_name || criteria.reviewSenderName || criteria.firma_resenas || '')) {
      return reviewSenderName;
    }
  }
  if (CAMPAIGN_SENDER_VARIABLE_KEYS.has(key)) {
    return campaignSenderName;
  }
  return normalizeText(custom[key] || values[key] || '');
}

function getTemplateVariableContract(template) {
  const plain = template?.get ? template.get({ plain: true }) : template;
  return buildWhatsappTemplateVariableContract(plain)
    .map((variable) => ({
      ...variable,
      name: normalizeKey(variable.name || `var_${variable.index || variable.position || ''}`),
    }))
    .filter((variable) => variable.name);
}

function getClinicIdForList(list, fallbackScope = {}) {
  const fromList = Number(list?.clinica_id || 0);
  if (Number.isInteger(fromList) && fromList > 0) return fromList;
  const listClinicIds = Array.isArray(list?.clinic_ids) ? list.clinic_ids : [];
  const fromListArray = Number(listClinicIds[0] || 0);
  if (Number.isInteger(fromListArray) && fromListArray > 0) return fromListArray;
  const scopeClinicIds = Array.isArray(fallbackScope?.clinicIds) ? fallbackScope.clinicIds : [];
  const fromScope = Number(scopeClinicIds[0] || 0);
  return Number.isInteger(fromScope) && fromScope > 0 ? fromScope : null;
}

async function getOrCreateReviewTestSampleItem(list, clinicId, listCriteria = {}, {
  sourceItem = null, template = null, clinic = null, explicitDummy = false, allowReviewCare = false,
} = {}) {
  if (!list?.id || !MarketingPatientListItem) return null;
  const safeClinicId = Number(clinicId || 0) || null;
  const source = sourceItem?.get ? sourceItem.get({ plain: true }) : sourceItem;
  if (!source && !explicitDummy || source && (explicitDummy || Number(source.list_id) !== Number(list.id)
    || Number(source.clinica_id) !== safeClinicId || source.status === 'test_sample' || !normalizeText(source.name)
    || !Number.isSafeInteger(Number(source.paciente_id)) || Number(source.paciente_id) <= 0)) {
    throw Object.assign(new Error('Selecciona un paciente válido de esta lista o la muestra de ejemplo.'), {
      code: 'review_test_source_invalid', status: 400,
    });
  }
  // This projection follows the current clinical guard. A test row has another
  // identity: materialize permitted values, never copy its clinical snapshot.
  const publicItem = source ? serializeItem(source, { allowReviewCare }) : null;
  const careDate = source ? resolveLastAttendedAppointmentDate(source) : formatReviewDate(new Date());
  if (source && !careDate) {
    throw Object.assign(new Error('El paciente seleccionado necesita una fecha real de atención para esta prueba.'), {
      code: 'review_test_source_date_required', status: 409,
    });
  }
  const resolved = source ? Object.fromEntries(getTemplateVariableContract(template)
    .filter(variable => variable.name !== careSnapshots.KEY)
    .map(variable => [variable.name, resolveVariableValue(variable.name, source, list, clinic)])) : {};
  const displayClinicName = normalizeText(listCriteria.review_display_clinic_name || listCriteria.reviewDisplayClinicName || '')
    || 'tu clínica';
  const senderName = normalizeReviewSenderName(
    listCriteria.review_sender_name || listCriteria.reviewSenderName || ''
  );
  const fields = source ? { ...publicItem.custom_fields, ...resolved,
    fecha_ultima_cita_asistida: careDate, fecha_ultima_atencion_realizada: careDate,
  } : {
    nombre: 'Paciente de ejemplo', nombre_paciente: 'Paciente de ejemplo', nombre_completo: 'Paciente de ejemplo',
    clinica: displayClinicName, nombre_clinica: displayClinicName, firma_resenas: senderName,
    tratamiento: 'Tratamiento de ejemplo', fecha: new Date().toISOString().slice(0, 10),
    fecha_ultima_cita_asistida: careDate,
  };
  delete fields[careSnapshots.KEY];
  // A retained parsing warning cannot mask the date just resolved through the
  // authorized snapshot; the source record itself remains untouched.
  if (source && careDate) delete fields.import_care_date;
  const renderFingerprint = crypto.createHash('sha256').update(JSON.stringify({
    listId: Number(list.id), clinicId: safeClinicId, sourceItemId: source ? Number(source.id) : null,
    mode: source ? 'selected_recipient' : 'explicit_example', name: source ? publicItem.name : 'Paciente de ejemplo',
    treatment: publicItem?.treatment || null, fields,
    template: { id: template?.id || null, name: template?.name || null, language: template?.language || 'es' },
    context: listCriteria,
  })).digest('hex');
  // Every attempt owns an isolated row. Reusing a prior sample could change the
  // patient/date associated with an already sent test or its subsequent reply.
  return MarketingPatientListItem.create({
    list_id: list.id,
    paciente_id: null,
    clinica_id: safeClinicId,
    name: source ? publicItem.name : 'Paciente de ejemplo',
    phone: null,
    email: null,
    treatment: source ? publicItem.treatment : 'Tratamiento de ejemplo',
    last_visit_at: source ? publicItem.last_visit_at : new Date(),
    appointment_at: source ? publicItem.appointment_at : null,
    treatment_completed: source ? publicItem.treatment_completed : true,
    status: 'test_sample',
    selected: false,
    reason: 'Contacto sintético para prueba interna; nunca entra en la cola real.',
    exclusion_reason: null,
    custom_fields: { ...fields, test_sample: true,
      review_test_source_item_id: source ? Number(source.id) : null,
      review_test_render_fingerprint: renderFingerprint,
      review_test_data_mode: source ? 'selected_recipient' : 'explicit_example' },
    missing_variables: [],
    dispatch_status: 'test_only',
    notes: 'Contacto sintético generado para enviar una prueba al teléfono del usuario.',
  });
}

function getSingleClinicIdForDispatchCalendar(list, fallbackScope = {}) {
  const fromList = Number(list?.clinica_id || 0);
  if (Number.isInteger(fromList) && fromList > 0) return fromList;
  const listClinicIds = Array.isArray(list?.clinic_ids)
    ? list.clinic_ids.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)
    : [];
  if (listClinicIds.length === 1) return listClinicIds[0];
  const scopeClinicIds = Array.isArray(fallbackScope?.clinicIds)
    ? fallbackScope.clinicIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)
    : [];
  return scopeClinicIds.length === 1 ? scopeClinicIds[0] : null;
}

async function loadDispatchCalendarRowsForClinic(clinicId) {
  const safeClinicId = Number(clinicId || 0);
  if (!safeClinicId || !ClinicaHorario) return [];
  return ClinicaHorario.findAll({
    attributes: ['dia_semana', 'hora_inicio', 'hora_fin'],
    where: {
      clinica_id: safeClinicId,
      activo: true,
    },
    order: [['dia_semana', 'ASC'], ['hora_inicio', 'ASC']],
    raw: true,
  }).catch(() => []);
}

function googleBusinessDayToIsoWeekday(value) {
  const normalized = normalizeText(value).toUpperCase();
  const map = {
    MONDAY: 1,
    TUESDAY: 2,
    WEDNESDAY: 3,
    THURSDAY: 4,
    FRIDAY: 5,
    SATURDAY: 6,
    SUNDAY: 7,
  };
  return Object.prototype.hasOwnProperty.call(map, normalized) ? map[normalized] : null;
}

function googleBusinessTimeToMinutes(value) {
  if (typeof value === 'string') {
    const parsed = parseBusinessTimeToMinutes(value, Number.NaN);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const source = value && typeof value === 'object' ? value : {};
  const hour = Number(source.hours ?? source.hour ?? 0);
  const minute = Number(source.minutes ?? source.minute ?? 0);
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || hour < 0 || hour > 24 || minute < 0 || minute > 59) {
    return null;
  }
  if (hour === 24 && minute > 0) return null;
  return Math.min(24 * 60, Math.round(hour) * 60 + Math.round(minute));
}

function normalizeGoogleBusinessPeriods(periods = []) {
  const byDay = new Map();
  const push = (weekday, startMin, endMin) => {
    if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) return;
    if (!Number.isFinite(startMin) || !Number.isFinite(endMin) || endMin <= startMin) return;
    const list = byDay.get(weekday) || [];
    list.push({ startMin, endMin });
    byDay.set(weekday, list);
  };

  for (const period of Array.isArray(periods) ? periods : []) {
    const openDay = googleBusinessDayToIsoWeekday(period?.openDay || period?.open_day || period?.day);
    const closeDay = googleBusinessDayToIsoWeekday(period?.closeDay || period?.close_day || period?.openDay || period?.open_day || period?.day);
    const startMin = googleBusinessTimeToMinutes(period?.openTime || period?.open_time);
    const endMin = googleBusinessTimeToMinutes(period?.closeTime || period?.close_time);
    if (openDay === null || closeDay === null || startMin === null || endMin === null) continue;
    if (openDay === closeDay) {
      push(openDay, startMin, endMin);
    } else {
      push(openDay, startMin, 24 * 60);
      push(closeDay, 0, endMin);
    }
  }

  const rows = [];
  for (const [weekday, intervals] of byDay.entries()) {
    const sorted = intervals.sort((left, right) => left.startMin - right.startMin || left.endMin - right.endMin);
    const merged = [];
    for (const interval of sorted) {
      const last = merged[merged.length - 1];
      if (last && interval.startMin <= last.endMin) {
        last.endMin = Math.max(last.endMin, interval.endMin);
      } else {
        merged.push({ ...interval });
      }
    }
    for (const interval of merged) {
      rows.push({
        dia_semana: weekday,
        activo: true,
        hora_inicio: formatBusinessTime(interval.startMin),
        hora_fin: formatBusinessTime(Math.min(interval.endMin, (24 * 60) - 1)),
      });
    }
  }
  return rows.sort((left, right) => left.dia_semana - right.dia_semana || left.hora_inicio.localeCompare(right.hora_inicio));
}

async function loadBusinessProfileCalendarRowsForClinic(clinicId) {
  const safeClinicId = Number(clinicId || 0);
  if (!safeClinicId || !ClinicBusinessLocation) return [];
  const location = await ClinicBusinessLocation.findOne({
    where: { clinica_id: safeClinicId, is_active: true },
    order: [['last_synced_at', 'DESC'], ['id', 'DESC']],
  }).catch(() => null);
  const plain = location?.get ? location.get({ plain: true }) : location;
  const raw = asPlainObject(plain?.raw_payload);
  const periods = raw.regularHours?.periods
    || raw.regular_hours?.periods
    || raw.openingHours?.periods
    || raw.opening_hours?.periods
    || [];
  return normalizeGoogleBusinessPeriods(periods);
}

function buildBusinessHoursFromCalendarRows(rows = [], base = {}) {
  const intervalsByWeekday = {};
  let minStart = Number.POSITIVE_INFINITY;
  let maxEnd = 0;
  for (const row of rows) {
    const weekday = Number(row?.dia_semana);
    if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) continue;
    const startMinutes = parseBusinessTimeToMinutes(row.hora_inicio, Number.NaN);
    const endMinutes = parseBusinessTimeToMinutes(row.hora_fin, Number.NaN);
    if (!Number.isFinite(startMinutes) || !Number.isFinite(endMinutes) || endMinutes <= startMinutes) continue;
    const key = String(weekday);
    if (!intervalsByWeekday[key]) intervalsByWeekday[key] = [];
    intervalsByWeekday[key].push({
      start: Math.floor(startMinutes / 60),
      end: Math.ceil(endMinutes / 60),
      start_time: formatBusinessTime(startMinutes),
      end_time: formatBusinessTime(endMinutes),
    });
    minStart = Math.min(minStart, startMinutes);
    maxEnd = Math.max(maxEnd, endMinutes);
  }
  const allowedWeekdays = normalizeAllowedWeekdays(Object.keys(intervalsByWeekday));
  if (!allowedWeekdays.length) return null;
  for (const key of Object.keys(intervalsByWeekday)) {
    intervalsByWeekday[key].sort((a, b) => (
      parseBusinessTimeToMinutes(a.start_time, 0) - parseBusinessTimeToMinutes(b.start_time, 0)
    ));
  }
  return normalizeBusinessHours({
    ...base,
    start_time: formatBusinessTime(minStart),
    end_time: formatBusinessTime(maxEnd),
    allowed_weekdays: allowedWeekdays,
    intervals_by_weekday: intervalsByWeekday,
    label: base.label || `${formatBusinessTime(minStart)}-${formatBusinessTime(maxEnd)} (horario de clínica)`,
    source: base.source || 'clinic_hours',
  });
}

async function resolveReviewAliasClinicIdForDispatchCalendar(clinicId) {
  const safeClinicId = Number(clinicId || 0);
  if (!safeClinicId || !Clinica) return null;
  const clinic = await Clinica.findByPk(safeClinicId, {
    attributes: ['configuracion'],
    raw: true,
  }).catch(() => null);
  const config = asPlainObject(clinic?.configuracion);
  const aliasClinicId = Number(config?.reviews?.google_business_profile_alias_clinic_id || 0);
  return Number.isInteger(aliasClinicId) && aliasClinicId > 0 && aliasClinicId !== safeClinicId
    ? aliasClinicId
    : null;
}

async function hydrateDispatchBusinessHoursForList(list, scope = {}, businessHours = null) {
  const normalized = normalizeBusinessHours(businessHours || {});
  const clinicId = getSingleClinicIdForDispatchCalendar(list, scope);
  if (!clinicId) return normalized;
  let rows = await loadDispatchCalendarRowsForClinic(clinicId);
  let sourceClinicId = clinicId;
  let source = rows.length ? 'clinic_hours' : '';
  if (!rows.length) {
    rows = await loadBusinessProfileCalendarRowsForClinic(clinicId);
    if (rows.length) {
      source = 'business_profile_hours';
    }
  }
  if (!rows.length && isReviewRequestList(list)) {
    const aliasClinicId = await resolveReviewAliasClinicIdForDispatchCalendar(clinicId);
    if (aliasClinicId) {
      const aliasRows = await loadDispatchCalendarRowsForClinic(aliasClinicId);
      if (aliasRows.length) {
        rows = aliasRows;
        sourceClinicId = aliasClinicId;
        source = 'review_alias_clinic_hours';
      } else {
        const aliasProfileRows = await loadBusinessProfileCalendarRowsForClinic(aliasClinicId);
        if (aliasProfileRows.length) {
          rows = aliasProfileRows;
          sourceClinicId = aliasClinicId;
          source = 'review_alias_business_profile_hours';
        }
      }
    }
  }
  const calendarBusinessHours = buildBusinessHoursFromCalendarRows(rows, {
    ...normalized,
    timezone: normalized.timezone || DISPATCH_TIMEZONE,
    source_clinic_id: sourceClinicId,
    source,
  });
  return calendarBusinessHours || normalized;
}

async function resolveDispatchBusinessHoursForList(list, scope = {}, dispatch = {}) {
  const normalized = normalizeBusinessHours(dispatch.business_hours || {});
  const window = !isReviewRequestList(list) && normalizeDispatchContext(dispatch.context) !== 'welcome'
    ? list?.criteria?.whatsapp_dispatch_window : null;
  if (window?.mode === 'custom') {
    return normalizeBusinessHours({
      start_time: window.start_time, end_time: window.end_time, timezone: channelSchedules.TIMEZONE,
      allowed_weekdays: window.include_weekends ? [1, 2, 3, 4, 5, 6, 7] : [1, 2, 3, 4, 5], source: 'custom',
    });
  }
  if (!window && usesExplicitDispatchWindow(dispatch)) {
    return normalized;
  }
  return hydrateDispatchBusinessHoursForList(list, scope, normalized);
}

async function deferredDispatchAllowedAt(list) {
  const dispatch = getDispatchConfig(list);
  const businessHours = await resolveDispatchBusinessHoursForList(list, {}, dispatch);
  return isWithinBusinessHours(new Date(), businessHours) ? null : getNextBusinessAllowedAt(new Date(), businessHours);
}

async function reviewReminderAllowedAt(list, reference) {
  const dispatch = getDispatchConfig(list);
  const hours = await resolveDispatchBusinessHoursForList(list, {}, dispatch);
  if (!usesExplicitDispatchWindow(dispatch) && ![
    'clinic_hours', 'business_profile_hours', 'review_alias_clinic_hours', 'review_alias_business_profile_hours',
  ].includes(hours.source)) return { reason: 'clinic_schedule_unavailable' };
  return { at: isWithinBusinessHours(reference, hours) ? reference : getNextBusinessAllowedAt(reference, hours) };
}

async function loadClinicForTemplateVariables(clinicId) {
  const safeClinicId = Number(clinicId || 0);
  if (!safeClinicId || !Clinica) return null;
  const clinic = await Clinica.findByPk(safeClinicId, { raw: true });
  if (!clinic) return null;
  const links = await resolveClinicGoogleLocalLinks(clinic);
  const merged = mergeClinicLinksIntoContext(clinic, links);
  const reviewLinks = await resolveClinicGoogleReviewLinks(clinic);
  if (reviewLinks?.url_dejar_resena) {
    merged.url_dejar_resena = reviewLinks.url_dejar_resena;
    merged.review_profile_alias = reviewLinks.review_profile_alias === true;
    merged.review_profile_alias_clinic_id = reviewLinks.review_profile_alias_clinic_id || null;
    merged.review_profile_alias_location_id = reviewLinks.review_profile_alias_location_id || null;
    merged.review_profile_alias_location_name = reviewLinks.review_profile_alias_location_name || null;
  }
  return merged;
}

async function getWhatsappAccountQualityForList(list, scope = {}) {
  const clinicId = getClinicIdForList(list, scope);
  if (!clinicId || !ClinicMetaAsset) {
    return {
      clinic_id: clinicId,
      quality_rating: null,
      messaging_limit: null,
      messaging_limit_count: null,
      can_send_api: null,
    };
  }

  let clinicConfig = null;
  try {
    clinicConfig = await resolveWhatsappClinicConfigForList(list, clinicId);
  } catch (_) {
    clinicConfig = null;
  }

  const where = {
    assetType: 'whatsapp_phone_number',
    isActive: true,
    [Op.or]: [
      { clinicaId: clinicId },
      ...(clinicConfig?.phoneNumberId ? [{ phoneNumberId: clinicConfig.phoneNumberId }] : []),
      ...(clinicConfig?.wabaId ? [{ wabaId: clinicConfig.wabaId }] : []),
    ],
  };
  const asset = await ClinicMetaAsset.findOne({ where, order: [['updatedAt', 'DESC']] });
  const payment = whatsappPaymentStatusService.derivePaymentSnapshot(asset?.additionalData || {});
  return {
    clinic_id: clinicId,
    phone_number_id: clinicConfig?.phoneNumberId || asset?.phoneNumberId || null,
    waba_id: clinicConfig?.wabaId || asset?.wabaId || null,
    quality_rating: asset?.quality_rating || null,
    messaging_limit: asset?.messaging_limit || null,
    messaging_limit_count: parseMessagingLimit(asset?.messaging_limit),
    can_send_api: asset?.can_send_api ?? asset?.additionalData?.coexistence?.can_send_api ?? null,
    payment_status: payment.status,
    payment_missing: payment.missing,
    payment_last_success_at: payment.last_success_at,
  };
}

async function refreshListCounters(listId, transaction = null) {
  const items = await MarketingPatientListItem.findAll({
    where: { list_id: listId },
    transaction,
  });
  const counters = computeCounters(items.map((item) => item.get({ plain: true })));
  await MarketingPatientList.update(
    { counters },
    { where: { id: listId }, transaction }
  );
  return counters;
}

function getMarketingQualitySnapshot({ sent = 0, optOut = 0, spamReports = 0 } = {}) {
  const safeSent = Number(sent || 0);
  const optOutRate = safeSent > 0 ? Number(optOut || 0) / safeSent : 0;
  const spamRate = safeSent > 0 ? Number(spamReports || 0) / safeSent : 0;
  let label = 'sin_datos';
  let severity = 'muted';
  if (safeSent > 0) {
    if (spamRate > 0.01) {
      label = 'spam';
      severity = 'danger';
    } else if (optOutRate > 0.03) {
      label = 'mala';
      severity = 'danger';
    } else if (optOutRate > 0.01) {
      label = 'normal';
      severity = 'warning';
    } else {
      label = 'buena';
      severity = 'success';
    }
  }
  return {
    label,
    severity,
    opt_out_rate: optOutRate,
    spam_rate: spamRate,
    spam_reports: Number(spamReports || 0),
    spam_reports_supported: false,
  };
}

function getDispatchProgress(list, counters = null, accountQuality = null) {
  const config = getDispatchConfig(list);
  const currentCounters = counters || list?.counters || {};
  const sent = Number(currentCounters.sent || 0);
  const ready = Number(currentCounters.ready || currentCounters.selected || 0);
  const stoppedCounts = isManuallyStoppedWhatsapp(config) && currentCounters.whatsapp_pending != null;
  const totalToSend = stoppedCounts ? Number(currentCounters.whatsapp_to_send) : Math.max(sent, ready);
  const read = Number(currentCounters.read || 0);
  const optOut = Number(currentCounters.opt_out || currentCounters.exclusion_reasons?.opt_out || 0);
  const readRate = sent > 0 ? read / sent : null;
  const optOutRate = sent > 0 ? optOut / sent : null;
  const quality = getMarketingQualitySnapshot({ sent, optOut, spamReports: Number(config.spam_reports || 0) });
  const status = config.status || list?.status || 'draft';
  const replied = Number(currentCounters.replied || 0);
  const pendingRepliesFallback = Math.max(0, sent - replied);
  const completedAt = normalizeText(config.completed_at || '');
  const completedBannerExpiresAt = normalizeText(config.completed_banner_expires_at || '')
    || (String(status).toLowerCase() === 'completed' ? getDispatchCompletionExpiryIso(completedAt) : null);
  const reviewPendingReplies = Number.isFinite(Number(config.review_pending_replies))
    ? Number(config.review_pending_replies)
    : pendingRepliesFallback;
  const reviewPendingReminders = Number.isFinite(Number(config.review_pending_reminders))
    ? Number(config.review_pending_reminders)
    : reviewPendingReplies;
  return {
    ...config,
    status,
    can_resume_identity_conflict: canResumeIdentityConflict(config),
    ...(stoppedCounts ? { pending_send: Number(currentCounters.whatsapp_pending) } : {}),
    job_id: config.job_id || null,
    sent,
    delivered: Number(currentCounters.delivered || 0),
    read,
    replied,
    failed: Number(currentCounters.failed || 0),
    opt_out: optOut,
    ready,
    total_to_send: totalToSend,
    progress_percent: totalToSend > 0 ? Math.min(100, Math.round((sent / totalToSend) * 100)) : 0,
    read_rate: readRate,
    opt_out_rate: optOutRate,
    spam_rate: quality.spam_rate,
    quality_label: quality.label,
    quality_severity: quality.severity,
    spam_reports_supported: false,
    paused_reason: config.paused_reason || null,
    quality_warning: config.quality_warning || null,
    cancel_requested: config.cancel_requested === true,
    next_allowed_at: config.next_allowed_at || null,
    completed_at: completedAt || null,
    completed_banner_expires_at: completedBannerExpiresAt,
    review_pending_replies: reviewPendingReplies,
    review_pending_reminders: reviewPendingReminders,
    account: accountQuality || null,
    limits_warning: accountQuality?.messaging_limit_count && ready > accountQuality.messaging_limit_count
      ? `WhatsApp, por la calidad de tu cuenta de momento solo te deja enviar ${accountQuality.messaging_limit_count} mensajes en 24h. Este límite puede aumentar si mantienes buena puntuación.`
      : null,
  };
}

function buildMissingVariablesSummary({ template, items, list, clinic }) {
  const contract = getTemplateVariableContract(template);
  if (!contract.length) return [];
  const readyItems = (items || [])
    .map((item) => (item?.get ? item.get({ plain: true }) : item))
    .filter((item) => item.status === 'ready' && item.selected !== false);
  if (!readyItems.length) return [];

  return contract
    .map((variable) => {
      const missingItems = readyItems.filter((item) => !resolveVariableValue(variable.name, item, list, clinic));
      return {
        variable: variable.name,
        token: `{{${variable.name}}}`,
        missing_count: missingItems.length,
        total_ready: readyItems.length,
        sample_item_ids: missingItems.slice(0, 5).map((item) => item.id).filter(Boolean),
      };
    })
    .filter((item) => item.missing_count > 0);
}

function partitionItemsByTemplateVariableAvailability({ template, items, list, clinic }) {
  const eligibleItems = [];
  const excludedItems = [];

  for (const item of items || []) {
    const plain = item?.get ? item.get({ plain: true }) : item;
    const missingVariables = buildMissingVariablesSummary({
      template,
      items: [plain],
      list,
      clinic,
    });
    if (missingVariables.length) {
      excludedItems.push({ item, missingVariables });
    } else {
      eligibleItems.push(item);
    }
  }

  return { eligibleItems, excludedItems };
}

async function persistMissingVariableExclusion({ item, missingVariables, listId }) {
  const patch = {
    status: 'excluded_missing_variables',
    exclusion_reason: 'variables_faltantes',
    selected: false,
    reason: formatMissingVariablesMessage(missingVariables),
    missing_variables: missingVariables,
  };
  if (typeof item?.update === 'function') {
    await item.update(patch);
    return patch;
  }

  const itemId = Number(item?.id || 0);
  if (itemId && Number(listId || 0)) {
    await MarketingPatientListItem.update(patch, {
      where: { id: itemId, list_id: Number(listId) },
    });
  }
  return patch;
}

function formatMissingVariablesMessage(summary) {
  const first = summary?.[0];
  if (!first) return 'La plantilla usa variables que no existen para todos los contactos.';
  const suffix = summary.length > 1
    ? ` Hay ${summary.length - 1} variable(s) más con datos incompletos.`
    : '';
  return `${first.missing_count} contactos no tienen la variable ${first.token}. No puedes enviar esta plantilla. Edita tu lista o elimina la variable de la plantilla y espera hasta que se apruebe.${suffix}`;
}

async function resolveTemplateParamValue({ variable, item, list, clinic }) {
  const rawValue = resolveVariableValue(variable.name, item, list, clinic) || variable.example || ' ';
  const tracking = getListLinkTrackingConfig(list);
  if (!tracking.enabled || !isHttpUrl(rawValue)) {
    return rawValue;
  }
  const link = await createTrackedLinkForVariable({
    list,
    item,
    variableKey: variable.name,
    originalUrl: rawValue,
    domain: tracking.domain,
  });
  return link ? buildTrackingUrl(link) : rawValue;
}

async function buildTemplateParams({ template, item, list, clinic }) {
  const contract = getTemplateVariableContract(template);
  if (!contract.length) return [];
  const params = [];
  for (const variable of contract) {
    params.push(await resolveTemplateParamValue({ variable, item, list, clinic }));
  }
  return params;
}

function isHttpsUrl(value) {
  try {
    const parsed = new URL(String(value || '').trim());
    return parsed.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

function resolveReviewTeamPhotoUrl(list, overrideValue = null) {
  const criteria = asPlainObject(list?.criteria);
  return normalizeText(
    overrideValue
    || criteria.review_team_photo_url
    || criteria.reviewTeamPhotoUrl
    || ''
  );
}

function resolveReviewTeamPhotoOverlayColor(list, overrideValue = null) {
  const criteria = asPlainObject(list?.criteria);
  return publicMediaPersonalizationService.normalizeHexColor(
    overrideValue
    || criteria.review_team_photo_overlay_color
    || criteria.reviewTeamPhotoOverlayColor
    || publicMediaPersonalizationService.DEFAULT_OVERLAY_COLOR
  );
}

function resolveReviewTeamPhotoPatientName(item, list, clinic) {
  const raw = resolveVariableValue('nombre_paciente', item || {}, list, clinic)
    || resolveVariableValue('nombre', item || {}, list, clinic)
    || item?.name
    || '';
  const cleaned = toTitleCaseName(raw).replace(/\s+/g, ' ').trim();
  return publicMediaPersonalizationService.normalizePatientDisplayName(
    cleaned.split(' ').filter(Boolean).slice(0, 1).join(' ') || 'Paciente'
  );
}

async function resolveReviewHeaderPhotoUrl({
  list = null,
  item = null,
  clinic = null,
  clinicId = null,
  groupId = null,
  reviewTeamPhotoUrl = null,
  reviewTeamPhotoOverlayColor = null,
  ownerType = 'review_request',
  ownerId = null,
  userId = null,
} = {}) {
  const photoUrl = resolveReviewTeamPhotoUrl(list, reviewTeamPhotoUrl);
  if (!isHttpsUrl(photoUrl)) {
    const error = new Error('review_team_photo_https_url_required');
    error.status = 409;
    throw error;
  }

  try {
    const personalized = await publicMediaPersonalizationService.buildPersonalizedReviewTeamPhoto({
      sourceUrl: photoUrl,
      patientName: resolveReviewTeamPhotoPatientName(item, list, clinic),
      overlayColor: resolveReviewTeamPhotoOverlayColor(list, reviewTeamPhotoOverlayColor),
      clinicId,
      groupId,
      ownerType,
      ownerId,
      userId,
    });
    return personalized.url || photoUrl;
  } catch (error) {
    if (
      ['review_team_photo_must_be_public_media', 'review_team_photo_url_invalid', 'review_team_photo_too_large', 'review_team_photo_output_too_large'].includes(error?.message)
      || Number(error?.status || 0) === 413
    ) {
      throw error;
    }
    console.warn('[marketing-bulk-sends] No se pudo personalizar foto de reseñas; se bloqueará el envío para evitar foto sin nombre', {
      list_id: list?.id || null,
      item_id: item?.id || null,
      error: error?.message || error,
    });
    const wrapped = new Error('review_team_photo_personalization_failed');
    wrapped.status = Number(error?.status || 0) || 502;
    wrapped.cause = error;
    throw wrapped;
  }
}

async function buildTemplateComponentsForSend({
  template,
  params = [],
  list = null,
  item = null,
  clinic = null,
  clinicId = null,
  groupId = null,
  reviewTeamPhotoUrl = null,
  reviewTeamPhotoOverlayColor = null,
  ownerType = 'review_request',
  ownerId = null,
  userId = null,
  bulkOptOutMode = null,
  reviewImage = isReviewRequestList(list),
  campaignImage = list?.criteria?.whatsapp_header_image,
}) {
  const components = [];
  const bodyParams = Array.isArray(params) ? params : [];
  const hasImageHeader = templateHasImageHeader(template);
  if (!reviewImage && campaignImage && !hasImageHeader) {
    throw Object.assign(new Error('La plantilla del emisor debe conservar la cabecera de imagen preparada.'), { status: 409 });
  }
  if (hasImageHeader) {
    const photoUrl = reviewImage ? await resolveReviewHeaderPhotoUrl({
      list,
      item,
      clinic,
      clinicId,
      groupId,
      reviewTeamPhotoUrl,
      reviewTeamPhotoOverlayColor,
      ownerType,
      ownerId,
      userId,
    }) : campaignImage?.url;
    if (!photoUrl) throw campaignImageMissing();
    components.push({
      type: 'header',
      parameters: [
        {
          type: 'image',
          image: { link: photoUrl },
        },
      ],
    });
  }
  if (bodyParams.length) {
    components.push({
      type: 'body',
      parameters: bodyParams.map((value) => ({ type: 'text', text: String(value ?? '') })),
    });
  }
  if (bulkOptOutMode) {
    const button = require('../lib/whatsapp-bulk-opt-out').sendComponent(template, { test: bulkOptOutMode === 'test' });
    if (button) components.push(button);
  }
  return components.length ? components : null;
}

async function renderTemplatePreview({ template, item, list, clinic }) {
  const plain = template?.get ? template.get({ plain: true }) : template;
  const body = extractBodyText(plain?.components);
  if (!body) return `Plantilla WhatsApp: ${plain?.name || 'sin nombre'}`;

  const contract = getTemplateVariableContract(template);
  const byIndex = new Map();
  for (const variable of contract) {
    byIndex.set(Number(variable.index), await resolveTemplateParamValue({ variable, item, list, clinic }));
  }

  return body.replace(/{{\s*(\d+)\s*}}/g, (_match, rawIndex) => {
    const value = byIndex.get(Number(rawIndex));
    return value || '...';
  });
}

async function prepareCampaign(scope, campaignId, body = {}, userId = null) {
  const list = await MarketingPatientList.findByPk(campaignId);
  ensureScopeAccess(list, scope);
  await guardReviewCare(scope, list);
  ensureDispatchableCampaignRecord(list);
  const dispatchContext = normalizeDispatchContext(body.dispatch_context || body.dispatch_mode);
  const isWelcomeDispatch = dispatchContext === 'welcome' || body.welcome === true;
  const dispatchFilter = buildDispatchFilterFromBody(body, isWelcomeDispatch ? 'welcome' : null);
  const welcomeMessage = list.criteria?.welcome_message && typeof list.criteria.welcome_message === 'object'
    ? list.criteria.welcome_message
    : {};
  const channels = normalizeChannels(
    body.channels
    || body.destinations
    || (Array.isArray(list.criteria?.channels) ? list.criteria.channels : (list.action_mode || list.channel))
  );
  const scheduleCriteria = campaignScheduleCriteria(list.criteria || {}, body, channels, list);
  const needsWhatsappTemplate = channels.includes('whatsapp');
  const needsEmailTemplate = channels.includes('email');
  const emailTemplateId = Number(body.email_template_id || list.email_template_id || list.criteria?.email_template_id || 0) || null;
  const emailSenderIdentityId = Number(body.email_sender_identity_id || list.email_sender_identity_id || list.criteria?.email_sender_identity_id || 0) || null;
  let emailAssetsReady = !needsEmailTemplate;
  if (needsEmailTemplate) {
    const descriptor = marketingEmailService.scopeDescriptor(scope);
    const [emailTemplate, emailSender] = await Promise.all([
      db.MarketingEmailTemplate.findOne({ where: { id: emailTemplateId || 0, scope_key: descriptor.scope_key, status: 'ready' } }),
      db.EmailSenderIdentity.findOne({
        where: { id: emailSenderIdentityId || 0, scope_key: descriptor.scope_key, status: 'active', verification_status: 'verified' },
        include: [{ model: db.EmailSendingDomain, as: 'domain' }],
      }),
    ]);
    if (!emailTemplate) {
      const err = new Error('Selecciona una plantilla de email válida antes de preparar la campaña.');
      err.status = 409;
      throw err;
    }
    if (!emailSender || emailSender.domain?.verification_status !== 'verified' || emailSender.domain?.dkim_status !== 'verified') {
      const err = new Error('Elige un remitente con dominio y DKIM verificados antes de preparar la campaña.');
      err.status = 409;
      throw err;
    }
    emailAssetsReady = true;
  }
  const selectedTemplateId = isWelcomeDispatch
    ? (body.whatsapp_template_id || body.template_id || welcomeMessage.template_id)
    : (body.whatsapp_template_id
      || body.template_id
      || list.criteria?.whatsapp_template_id
      || list.template_snapshot?.id
      || list.template_id);
  const requestedTemplateUsage = normalizeTemplateUsage(body.template_usage || list.criteria?.template_usage || 'promocion');
  const reviewTeamPhotoUrlForSelection = resolveReviewTeamPhotoSelection(body, list.criteria?.review_team_photo_url);
  let template = null;
  if (isReviewTemplateUsage(requestedTemplateUsage)) {
    template = await findApprovedReviewWhatsappTemplate(scope, selectedTemplateId || null, {
      preferPhoto: isHttpsUrl(reviewTeamPhotoUrlForSelection),
      strictExplicitSelection: !!(body.whatsapp_template_id || body.template_id),
    });
    if (needsWhatsappTemplate && selectedTemplateId && !template) {
      throw explicitReviewTemplateSelectionError(selectedTemplateId);
    }
  } else {
    template = selectedTemplateId
      ? await resolveWhatsappTemplate(selectedTemplateId, scope)
      : null;
  }
  const senderOriginId = getRequestedWhatsappSenderOriginId(body, list);
  const senderClinicId = getClinicIdForList(list, scope);
  const senderConfig = needsWhatsappTemplate && senderOriginId
    ? await resolveWhatsappClinicConfigForList(list, senderClinicId, body)
    : null;
  if (template && senderConfig) {
    template = await resolveWhatsappTemplateForClinic(template, senderClinicId, senderConfig);
    if (!template) {
      const err = new Error('La plantilla elegida no está disponible en el número de WhatsApp seleccionado.');
      err.code = 'whatsapp_template_not_available_for_sender';
      err.status = 409;
      throw err;
    }
  }
  const snapshot = buildTemplateSnapshot(template);
  const requestedTemplateCommercial = body.template_commercial === true
    || (body.template_commercial !== false && (list.criteria?.template_commercial === true || isCommercialTemplateUsage(requestedTemplateUsage)));
  const templateUsage = resolveTemplateUsageFromMetaCategory(template, requestedTemplateUsage);
  const templateCommercial = resolveTemplateCommercialFromMetaCategory(template, requestedTemplateCommercial);
  const isReviewRequest = isReviewRequestList(list) || isReviewRequestBody(body) || isReviewTemplateUsage(templateUsage);
  if (!isReviewRequest && !isWelcomeDispatch && getDispatchConfig(list).job_id
    && (body.whatsapp_header_image_asset_id !== undefined || body.capture_whatsapp_info_leads !== undefined || body.whatsapp_lead_capture_policy !== undefined)) {
    throw Object.assign(new Error('La imagen y la recepción de leads quedan fijadas al iniciar el envío.'), { status: 409 });
  }
  const campaignImage = !isReviewRequest && !isWelcomeDispatch && needsWhatsappTemplate && templateHasImageHeader(template)
    ? await campaignImageForSelection(list, template.id, body.whatsapp_header_image_asset_id === undefined
      && Number(list.criteria?.whatsapp_header_image?.template_id) === Number(selectedTemplateId)
      ? list.criteria.whatsapp_header_image.asset_id : body.whatsapp_header_image_asset_id, template)
    : null;
  if (!isReviewRequest && !isWelcomeDispatch && needsWhatsappTemplate && templateHasImageHeader(template) && !campaignImage) {
    throw campaignImageMissing();
  }
  if (body.whatsapp_cadence !== undefined && (!['draft', 'prepared'].includes(list.status) || getDispatchConfig(list).job_id)) {
    throw Object.assign(new Error('Modifica el ritmo de una cola activa desde el estado del envío.'), { status: 409 });
  }
  const whatsappCadence = channels.includes('whatsapp') && !isReviewRequest && !isWelcomeDispatch
    ? require('../lib/marketing-whatsapp-cadence').draftCadence(body, list.criteria) : undefined;
  let whatsappWindow;
  if (body.whatsapp_dispatch_window !== undefined) {
    if (!channels.includes('whatsapp') || isReviewRequest || isWelcomeDispatch
      || !['draft', 'prepared'].includes(list.status) || getDispatchConfig(list).job_id) {
      throw Object.assign(new Error('El horario de WhatsApp solo se puede cambiar antes de iniciar el envío.'), { status: 409 });
    }
    whatsappWindow = normalizeWhatsappDispatchWindow(body.whatsapp_dispatch_window);
  }
  const hasExplicitReviewSender = body.review_sender_name !== undefined || body.reviewSenderName !== undefined;
  if (isReviewRequest && hasExplicitReviewSender) {
    requireReviewSenderName(body.review_sender_name ?? body.reviewSenderName);
  }
  const reviewSenderName = isReviewRequest
    ? requireReviewSenderName(
      body.review_sender_name
      || body.reviewSenderName
      || list.criteria?.review_sender_name
      || list.criteria?.reviewSenderName
    )
    : null;
  const campaignSenderName = normalizeCampaignSenderName(
    body.sender_name
    ?? body.senderName
    ?? body.usuario_nombre
    ?? list.criteria?.sender_name
    ?? list.criteria?.senderName
    ?? list.criteria?.usuario_nombre
    ?? ''
  );
  const reviewSource = normalizeReviewRequestSource(body.review_source || body.reviewRequestSource || list.criteria?.review_source);
  const reviewTreatmentIds = parseReviewTreatmentIds({
    review_treatment_ids: body.review_treatment_ids || body.reviewTreatmentIds || list.criteria?.review_treatment_ids,
    review_treatment_id: body.review_treatment_id || body.reviewTreatmentId || list.criteria?.review_treatment_id,
  });
  const reviewImportListId = parseReviewImportListId({
    review_import_list_id: body.review_import_list_id
      || body.reviewImportListId
      || list.criteria?.review_import_list_id,
  });
  const effectiveScope = isReviewRequest
    ? applyReviewClinicFilter(scope, {
        review_group_clinic_ids: body.review_group_clinic_ids || body.reviewGroupClinicIds || list.criteria?.review_group_clinic_ids,
      })
    : scope;
  const reviewThreshold = 5;
  const autoSendWhenApproved = body.auto_send_when_template_approved === true || body.auto_send_when_approved === true;
  const approved = needsWhatsappTemplate
    ? !!template && String(template.status || '').toUpperCase() === 'APPROVED'
    : true;
  let items = await MarketingPatientListItem.findAll({ where: { list_id: list.id } });
  await guardReviewCare(scope, list, items);
  if (Number(list.criteria?.review_care_version) === 1 || items.some(careSnapshots.hasCareSnapshot)) {
    const held = await require('./reviewCareContext.service').current().heldPatientIds(items.map(item => Number(item.paciente_id)));
    for (const item of items) if (held.has(Number(item.paciente_id)) && String(item.status) === 'ready') {
      await item.update({ status: 'excluded_import_hold', selected: false, exclusion_reason: 'importacion_comunicaciones_retenidas',
        reason: 'Comunicaciones retenidas en la importación.', dispatch_status: null });
    }
  }
  await revalidateItemsForChannels(items, channels);
  items = await MarketingPatientListItem.findAll({ where: { list_id: list.id } });
  if (isCommercialAudience(channels, templateCommercial, isReviewRequest)) {
    const excluded = await unwantedAudienceRows(items, channels, effectiveScope);
    if (excluded.size) {
      await MarketingPatientListItem.update(unwantedCampaignExclusion, {
        where: {
          list_id: list.id, id: { [Op.in]: [...excluded].map(item => item.id) }, status: 'ready',
          sent_at: null, app_message_id: null, email_message_id: null,
          [Op.or]: [{ dispatch_status: null }, { dispatch_status: 'pending' }],
        },
      });
      items = await MarketingPatientListItem.findAll({ where: { list_id: list.id } });
    }
  }
  const listCounters = computeCounters(items.map((item) => (item?.get ? item.get({ plain: true }) : item)));
  const dispatchItems = dispatchFilter
    ? items.filter((item) => itemMatchesDispatchFilter(item, dispatchFilter))
    : items;
  const activeSegmentId = body.active_segment_id !== undefined || body.segment_id !== undefined
    ? normalizeText(body.active_segment_id || body.segment_id) || null
    : (isWelcomeDispatch ? null : (normalizeText(list.criteria?.active_segment_id) || null));
  let selectedItems = await applyActiveSegmentSelection(list, dispatchItems, activeSegmentId);
  if (isReviewRequest && effectiveScope?.scope === 'group') {
    const clinicStatuses = await buildReviewClinicStatuses(effectiveScope, {
      review_source: reviewSource,
      review_treatment_ids: reviewTreatmentIds,
      review_treatment_moment: body.review_treatment_moment || body.reviewTreatmentMoment || list.criteria?.review_treatment_moment || null,
    });
    const readinessByClinic = new Map(
      clinicStatuses
        .map((status) => [Number(status.clinic_id || status.clinicId || 0), status])
        .filter(([clinicId]) => clinicId)
    );
    const readyItems = [];
    for (const item of selectedItems) {
      const plain = item?.get ? item.get({ plain: true }) : item;
      const exclusionPatch = buildReviewReadinessExclusion(plain, readinessByClinic);
      if (exclusionPatch && item?.update) {
        await item.update(exclusionPatch);
      } else if (!exclusionPatch) {
        readyItems.push(item);
      }
    }
    selectedItems = readyItems;
  }
  const nextCriteriaBase = annotateSegmentCounts({
    ...(list.criteria || {}),
    ...(Number(list.criteria?.review_care_version) === 1 ? { review_care_actor_id: userId } : {}),
    active_segment_id: activeSegmentId,
  }, selectedItems);
  const clinicId = senderClinicId;
  const clinic = await loadClinicForTemplateVariables(clinicId);
  if (needsWhatsappTemplate && template) {
    const variableList = {
      ...(list?.get ? list.get({ plain: true }) : list),
      criteria: {
        ...asPlainObject(list.criteria),
        sender_name: campaignSenderName || null,
      },
    };
    const missingVariables = buildMissingVariablesSummary({ template, items: selectedItems, list: variableList, clinic });
    if (missingVariables.length) {
      if (!isReviewRequest) {
        const err = new Error(formatMissingVariablesMessage(missingVariables));
        err.status = 409;
        err.details = { missing_variables: missingVariables };
        throw err;
      }

      const partition = partitionItemsByTemplateVariableAvailability({
        template,
        items: selectedItems,
        list: variableList,
        clinic,
      });
      await Promise.all(partition.excludedItems.map(async ({ item, missingVariables: itemMissingVariables }) => {
        await persistMissingVariableExclusion({
          item,
          missingVariables: itemMissingVariables,
          listId: list.id,
        });
      }));
      selectedItems = partition.eligibleItems;
    }
  }
  const counters = computeCounters(selectedItems);
  const nextGates = {
    ...(list.safety_gates || {}),
    frozen_audience: counters.ready > 0,
    opt_out: !!(body.consent_acknowledged ?? list.criteria?.consent_acknowledged),
    approved_template: approved && emailAssetsReady,
    audit: true,
    capping: true,
    cancelable_queue: true,
  };
  const dispatchConfig = await getDispatchConfigForList(list, body.dispatch_config || body.dispatchConfig || null, whatsappCadence);
  const effectiveDispatchContext = isWelcomeDispatch
    ? 'welcome'
    : (isReviewRequest ? 'review_request' : normalizeDispatchContext(body.dispatch_context || body.dispatch_mode || dispatchConfig.context));
  const dispatchLabel = isWelcomeDispatch
    ? getWelcomeDispatchLabel(channels)
    : (isReviewRequest ? (dispatchConfig.label || 'Solicitud de reseñas') : (dispatchConfig.label || null));

  const dispatchSnapshot = buildTemplateSnapshot(template);
  const listPatch = {
    status: 'prepared',
    // `template_id` points to legacy MessageTemplates. WABA templates live in
    // WhatsappTemplates, so keep the approved WABA reference in criteria/snapshot.
    template_id: null,
    email_template_id: emailTemplateId,
    email_sender_identity_id: emailSenderIdentityId,
    action_mode: channels.join(','),
    channel: channels[0] || list.channel || 'whatsapp',
    counters: isWelcomeDispatch ? listCounters : counters,
    safety_gates: nextGates,
    prepared_at: new Date(),
    criteria: {
      ...nextCriteriaBase,
      campaign_name: normalizeText(body.campaign_name || list.criteria?.campaign_name || list.name),
      list_name: normalizeText(body.list_name || list.criteria?.list_name || list.name),
      channels,
      whatsapp_template_id: isWelcomeDispatch ? (list.criteria?.whatsapp_template_id || null) : (template?.id || null),
      sender_origin_id: senderOriginId,
      sender_snapshot: buildWhatsappSenderSnapshot(senderConfig),
      email_template_id: emailTemplateId,
      email_sender_identity_id: emailSenderIdentityId,
      email_subject: normalizeText(body.email_subject || body.emailSubject || list.criteria?.email_subject) || null,
      email_preheader: campaignEmailPreheader(body, list.criteria?.email_preheader ?? null),
      template_usage: templateUsage,
      template_commercial: templateCommercial,
      ...(!isWelcomeDispatch ? {
        whatsapp_header_image: campaignImage,
        whatsapp_lead_capture_policy: whatsappLeadCapturePolicy(body.whatsapp_lead_capture_policy ?? list.criteria?.whatsapp_lead_capture_policy),
        capture_whatsapp_info_leads: !isReviewRequest && needsWhatsappTemplate && templateCommercial
          && (body.capture_whatsapp_info_leads ?? list.criteria?.capture_whatsapp_info_leads) === true,
      } : {}),
      sender_name: campaignSenderName || null,
      opt_out_text: templateCommercial ? normalizeText(body.opt_out_text || list.criteria?.opt_out_text) : null,
      consent_acknowledged: !!(body.consent_acknowledged ?? list.criteria?.consent_acknowledged),
      review_request: isReviewRequest,
      review_source: isReviewRequest ? reviewSource : null,
      review_import_list_id: isReviewRequest ? reviewImportListId : null,
      review_send_order: isReviewRequest ? 'recent_care_desc' : null,
      review_send_order_label: isReviewRequest ? 'Se enviará primero a los pacientes con fecha de tratamiento o visita más reciente.' : null,
      review_treatment_id: isReviewRequest ? (reviewTreatmentIds[0] || null) : null,
      review_treatment_ids: isReviewRequest ? reviewTreatmentIds : [],
      review_treatment_moment: isReviewRequest ? normalizeText(body.review_treatment_moment || body.reviewTreatmentMoment || list.criteria?.review_treatment_moment || '') || null : null,
      excluded_review_patient_ids: isReviewRequest
        ? parseReviewExcludedPatientIds({
          excluded_review_patient_ids: body.excluded_review_patient_ids
            || body.excludedReviewPatientIds
            || list.criteria?.excluded_review_patient_ids,
        })
        : [],
      review_exclusion_rules: isReviewRequest
        ? parseReviewExclusionRules(body.review_exclusion_rules !== undefined || body.reviewExclusionRules !== undefined
          ? body
          : { review_exclusion_rules: list.criteria?.review_exclusion_rules })
        : null,
      review_delay: isReviewRequest ? normalizeText(body.review_delay || body.reviewDelay || list.criteria?.review_delay || '24h') : null,
      review_threshold: isReviewRequest ? reviewThreshold : null,
      review_gift_enabled: isReviewRequest
        ? (body.review_gift_enabled === true
          || String(body.review_gift_enabled ?? list.criteria?.review_gift_enabled ?? '').toLowerCase() === 'true')
        : false,
      review_gift_description: isReviewRequest
        ? normalizeText(body.review_gift_description || body.reviewGiftDescription || list.criteria?.review_gift_description || '') || null
        : null,
      review_display_clinic_name: isReviewRequest
        ? normalizeText(body.review_display_clinic_name || body.reviewDisplayClinicName || list.criteria?.review_display_clinic_name || '') || null
        : null,
      review_sender_name: reviewSenderName,
      review_team_photo_url: isReviewRequest
        ? reviewTeamPhotoUrlForSelection
        : null,
      review_team_photo_overlay_color: isReviewRequest
        ? publicMediaPersonalizationService.normalizeHexColor(
          body.review_team_photo_overlay_color
          || body.reviewTeamPhotoOverlayColor
          || list.criteria?.review_team_photo_overlay_color
        )
        : null,
      review_team_members_text: isReviewRequest
        ? normalizeText(body.review_team_members_text || body.reviewTeamMembersText || list.criteria?.review_team_members_text || '') || null
        : null,
      review_automation_enabled: false,
      link_tracking: buildLinkTrackingCriteria(body, list.criteria || {}),
      schedule_mode: list.criteria?.schedule_mode || 'now',
      scheduled_at: list.criteria?.scheduled_at || null,
      ...scheduleCriteria,
      ...(whatsappCadence !== undefined ? { whatsapp_cadence: whatsappCadence } : {}),
      ...(whatsappWindow ? { whatsapp_dispatch_window: whatsappWindow } : {}),
      dispatch_config: dispatchConfig,
      dispatch: {
        ...dispatchConfig,
        status: !approved && autoSendWhenApproved ? 'waiting_template_approval' : 'prepared',
        context: effectiveDispatchContext,
        label: dispatchLabel,
        filter: dispatchFilter,
        whatsapp_template_id: template?.id || null,
        sender_origin_id: senderOriginId,
        sender_snapshot: buildWhatsappSenderSnapshot(senderConfig),
        template_snapshot: dispatchSnapshot,
        job_id: null,
        started_at: null,
        completed_at: null,
        last_batch_index: 0,
        last_batch_started_at: null,
        last_batch_completed_at: null,
        next_allowed_at: null,
        cancel_requested: false,
        batch_size: dispatchConfig.batch_size,
        delay_ms: dispatchConfig.delay_ms,
        min_read_rate: dispatchConfig.min_read_rate,
        read_rate_grace_ms: dispatchConfig.read_rate_grace_ms,
        max_opt_out_rate: dispatchConfig.max_opt_out_rate,
        business_hours: dispatchConfig.business_hours,
        prepared_at: new Date().toISOString(),
        auto_send_when_template_approved: autoSendWhenApproved,
      },
      auto_send_when_template_approved: autoSendWhenApproved,
    },
  };
  if (!isWelcomeDispatch) {
    listPatch.template_snapshot = snapshot;
  }
  await list.update(listPatch);

  await MarketingPatientContactEvent.create({
    list_id: list.id,
    event_type: 'mass_campaign_prepared',
    channel: list.channel,
    payload: {
      user_id: userId || null,
      template_id: template?.id || null,
      context: isWelcomeDispatch ? 'welcome' : 'campaign',
      dispatch_context: effectiveDispatchContext || (isWelcomeDispatch ? 'welcome' : 'campaign'),
      filter: dispatchFilter,
      safety_gates: nextGates,
      blocked_gates: getBlockedGates(nextGates),
    },
    occurred_at: new Date(),
  });

  const reloaded = await MarketingPatientList.findByPk(list.id);
  const accountQuality = await getWhatsappAccountQualityForList(reloaded, scope);
  await guardReviewCare(scope, reloaded, items);
  return {
    success: true,
    campaign: serializeCampaign(reloaded, { itemsPreview: items.slice(0, 5), allowReviewCare: !!scope.reviewCareAuthority }),
    dispatch_blocked: getBlockedGates(nextGates).length > 0,
    blocked_gates: getBlockedGates(nextGates),
    dispatch: getDispatchProgress(reloaded, counters, accountQuality),
    message: needsWhatsappTemplate && !template
      ? 'Selecciona una plantilla WhatsApp aprobada antes de preparar esta campaña.'
      : approved
      ? 'Campaña preparada. Puedes enviarla ahora o programarla respetando capping y horario permitido.'
      : 'La plantilla todavía no está aprobada. Meta suele aprobarla en unos 15 minutos.',
  };
}

async function sendTest(scope, campaignId, body = {}, { allowDiagnosticPaymentTest = false } = {}) {
  const list = await MarketingPatientList.findByPk(campaignId);
  ensureScopeAccess(list, scope);
  await guardReviewCare(scope, list);
  ensureDispatchableCampaignRecord(list, { allowPaymentTest: allowDiagnosticPaymentTest === true });
  const diagnostic = allowDiagnosticPaymentTest === true && list.source === 'whatsapp_payment_recovery_test'
    && list.status === 'archived' && list.criteria?.whatsapp_payment_recovery_test === true;
  if (allowDiagnosticPaymentTest === true && !diagnostic) {
    throw Object.assign(new Error('payment_test_not_dispatchable'), { code: 'payment_test_not_dispatchable', status: 409 });
  }
  if (diagnostic) {
    const criteria = list.criteria;
    const sample = await MarketingPatientListItem.findOne({ where: { id: body.item_id, list_id: list.id } });
    if (body.payment_recovery_probe !== true || body.channel && body.channel !== 'whatsapp'
      || Number(body.sender_origin_id) !== Number(criteria.sender_origin_id)
      || Number(body.whatsapp_template_id) !== Number(criteria.whatsapp_template_id)
      || Number(body.clinic_id) !== Number(list.clinica_id)
      || body.template_usage !== 'manual_patient_contact'
      || require('../lib/phone').normalizePhoneDigits(body.to) !== criteria.probe_to
      || body.sender_name !== undefined || body.senderName !== undefined || body.usuario_nombre !== undefined
      || !sample || sample.paciente_id || sample.status !== 'test_sample' || sample.selected !== false) {
      throw Object.assign(new Error('payment_test_input_changed'), { code: 'payment_test_input_changed', status: 409 });
    }
  }
  if (String(body.channel || '').toLowerCase() === 'email') {
    return marketingEmailDispatchService.sendTest(list, body);
  }
  let listCriteria = asPlainObject(list?.criteria);
  const storedCriteria = JSON.stringify(listCriteria);
  const hasExplicitCampaignSender = body.sender_name !== undefined
    || body.senderName !== undefined
    || body.usuario_nombre !== undefined;
  if (hasExplicitCampaignSender) {
    const nextSenderName = normalizeCampaignSenderName(
      body.sender_name ?? body.senderName ?? body.usuario_nombre
    ) || null;
    if ((listCriteria.sender_name || null) !== nextSenderName) {
      listCriteria = { ...listCriteria, sender_name: nextSenderName };
    }
  }
  const templateUsage = normalizeTemplateUsage(body.template_usage || listCriteria.template_usage || 'promocion');
  if (isReviewTemplateUsage(templateUsage)) {
    const hasExplicitSender = body.review_sender_name !== undefined || body.reviewSenderName !== undefined;
    if (hasExplicitSender) {
      requireReviewSenderName(body.review_sender_name ?? body.reviewSenderName);
    }
    const fallbackTemplate = await getLastReviewRequestTemplateForScope(scope).catch(() => null);
    const pickReviewText = (...values) => {
      for (const value of values) {
        const normalized = normalizeText(value || '');
        if (normalized) return normalized;
      }
      return '';
    };
    const nextCriteria = { ...listCriteria };
    if (body.review_display_clinic_name !== undefined || body.reviewDisplayClinicName !== undefined) {
      nextCriteria.review_display_clinic_name = pickReviewText(
        body.review_display_clinic_name,
        body.reviewDisplayClinicName,
        listCriteria.review_display_clinic_name,
        fallbackTemplate?.review_display_clinic_name
      ) || null;
    } else if (!normalizeText(nextCriteria.review_display_clinic_name || '') && fallbackTemplate?.review_display_clinic_name) {
      nextCriteria.review_display_clinic_name = fallbackTemplate.review_display_clinic_name;
    }
    if (body.review_sender_name !== undefined || body.reviewSenderName !== undefined) {
      nextCriteria.review_sender_name = pickReviewText(
        body.review_sender_name,
        body.reviewSenderName,
        listCriteria.review_sender_name,
        fallbackTemplate?.review_sender_name
      ) || null;
    } else if (!normalizeText(nextCriteria.review_sender_name || '') && fallbackTemplate?.review_sender_name) {
      nextCriteria.review_sender_name = fallbackTemplate.review_sender_name;
    }
    if (body.review_team_photo_url !== undefined || body.reviewTeamPhotoUrl !== undefined) {
      nextCriteria.review_team_photo_url = resolveReviewTeamPhotoSelection(body,
        listCriteria.review_team_photo_url, fallbackTemplate?.review_team_photo_url);
    } else if (!normalizeText(nextCriteria.review_team_photo_url || '') && fallbackTemplate?.review_team_photo_url) {
      nextCriteria.review_team_photo_url = fallbackTemplate.review_team_photo_url;
    }
    if (body.review_team_photo_overlay_color !== undefined || body.reviewTeamPhotoOverlayColor !== undefined) {
      nextCriteria.review_team_photo_overlay_color = publicMediaPersonalizationService.normalizeHexColor(
        body.review_team_photo_overlay_color
        || body.reviewTeamPhotoOverlayColor
        || listCriteria.review_team_photo_overlay_color
        || fallbackTemplate?.review_team_photo_overlay_color
      );
    } else if (!normalizeText(nextCriteria.review_team_photo_overlay_color || '') && fallbackTemplate?.review_team_photo_overlay_color) {
      nextCriteria.review_team_photo_overlay_color = fallbackTemplate.review_team_photo_overlay_color;
    }
    if (body.review_team_members_text !== undefined || body.reviewTeamMembersText !== undefined) {
      nextCriteria.review_team_members_text = pickReviewText(
        body.review_team_members_text,
        body.reviewTeamMembersText,
        listCriteria.review_team_members_text,
        fallbackTemplate?.review_team_members_text
      ) || null;
    } else if (!normalizeText(nextCriteria.review_team_members_text || '') && fallbackTemplate?.review_team_members_text) {
      nextCriteria.review_team_members_text = fallbackTemplate.review_team_members_text;
    }
    if (JSON.stringify(nextCriteria) !== JSON.stringify(listCriteria)) {
      listCriteria = nextCriteria;
    }
    requireReviewSenderName(listCriteria.review_sender_name || listCriteria.reviewSenderName);
  }
  const selectedTemplateId =
    body.whatsapp_template_id
    || body.template_id
    || listCriteria.whatsapp_template_id
    || list.template_snapshot?.id
    || list.template_id;
  const reviewTeamPhotoUrlForSelection = resolveReviewTeamPhotoSelection(body, listCriteria.review_team_photo_url);
  const reviewTeamPhotoOverlayColorForSelection = publicMediaPersonalizationService.normalizeHexColor(
    body.review_team_photo_overlay_color
    || body.reviewTeamPhotoOverlayColor
    || listCriteria.review_team_photo_overlay_color
  );
  let template = isReviewTemplateUsage(templateUsage)
    ? await findApprovedReviewWhatsappTemplate(scope, selectedTemplateId || null, {
      preferPhoto: isHttpsUrl(reviewTeamPhotoUrlForSelection),
      strictExplicitSelection: !!(body.whatsapp_template_id || body.template_id),
    })
    : await resolveWhatsappTemplate(selectedTemplateId, scope);
  if (!template) {
    if (isReviewTemplateUsage(templateUsage) && (body.whatsapp_template_id || body.template_id)) {
      throw explicitReviewTemplateSelectionError(selectedTemplateId);
    }
    const err = isReviewTemplateUsage(templateUsage) && isHttpsUrl(reviewTeamPhotoUrlForSelection)
      ? new Error('La foto está configurada, pero la plantilla de reseñas con imagen todavía no está aprobada por Meta. Cuando se apruebe, la prueba se enviará con foto.')
      : new Error('Selecciona una plantilla WhatsApp aprobada para enviar una prueba real.');
    err.status = isReviewTemplateUsage(templateUsage) && isHttpsUrl(reviewTeamPhotoUrlForSelection) ? 409 : 400;
    throw err;
  }
  if (String(template.status || '').toUpperCase() !== 'APPROVED') {
    const err = new Error('La plantilla no está aprobada. No se puede enviar prueba real hasta que Meta la apruebe.');
    err.status = 409;
    throw err;
  }
  if (
    isReviewTemplateUsage(templateUsage)
    && !matchesReviewTemplateMedia({
      hasImageHeader: templateHasImageHeader(template),
      hasPhoto: isHttpsUrl(reviewTeamPhotoUrlForSelection),
    })
  ) {
    const err = new Error('La foto está configurada, pero la plantilla de reseñas con imagen todavía no está aprobada por Meta. Cuando se apruebe, la prueba se enviará con foto.');
    err.status = 409;
    throw err;
  }
  // Build context in memory until the selected copy, its approval and media
  // have passed validation. A rejected test must not alter the saved campaign.
  const protectedCareTest = Number(list.criteria?.review_care_version) === 1;
  const reviewTest = isReviewTemplateUsage(templateUsage);
  const explicitDummy = reviewTest && body.test_sample === true;
  const hasItemId = body.item_id !== undefined && body.item_id !== null && String(body.item_id).trim() !== '';
  if (reviewTest && (explicitDummy && hasItemId || !explicitDummy
    && (!hasItemId || !/^[1-9]\d*$/.test(String(body.item_id)) || !Number.isSafeInteger(Number(body.item_id))))) {
    throw Object.assign(new Error('Selecciona el paciente de la prueba o solicita expresamente la muestra de ejemplo.'), {
      code: 'review_test_source_required', status: 400,
    });
  }
  if (!protectedCareTest && !reviewTest && JSON.stringify(listCriteria) !== storedCriteria) {
    await list.update({ criteria: listCriteria });
  }
  let item = explicitDummy ? null : body.item_id
    ? await MarketingPatientListItem.findOne({ where: { id: body.item_id, list_id: list.id } })
    : await MarketingPatientListItem.findOne({ where: { list_id: list.id, status: 'ready' }, order: [['id', 'ASC']] });
  const selectedSource = item?.get ? item.get({ plain: true }) : item;
  if (reviewTest && !explicitDummy && (!selectedSource || selectedSource.status === 'test_sample'
    || Number(selectedSource.list_id) !== Number(list.id)
    || !Number.isSafeInteger(Number(selectedSource.paciente_id)) || Number(selectedSource.paciente_id) <= 0)) {
    throw Object.assign(new Error('El paciente seleccionado ya no está disponible en esta lista. Vuelve a comprobarlo.'), {
      code: 'review_test_source_invalid', status: 400,
    });
  }
  await guardReviewCare(scope, list, item ? [item] : [], { checkHold: true });
  if (protectedCareTest && !reviewTest && JSON.stringify(listCriteria) !== storedCriteria) {
    await list.update({ criteria: listCriteria });
  }
  const targetPhone = whatsappService.normalizePhoneNumber(body.to || body.phone || '');
  if (!targetPhone) {
    const err = new Error('Número de prueba no válido.');
    err.status = 400;
    throw err;
  }
  const initialPlainItem = item?.get ? item.get({ plain: true }) : item;
  const allowedReviewScope = await assertReviewRequestCommunicationAllowed({ list, item, templateName: template.name, channel: 'whatsapp' });
  const clinicId = Number(body.clinic_id || body.clinica_id || initialPlainItem?.clinica_id || getClinicIdForList(list, scope) || 0);
  if (!clinicId) {
    const err = new Error('La campaña necesita una clínica concreta para enviar WhatsApp.');
    err.status = 400;
    throw err;
  }
  if (allowedReviewScope.review) {
    require('../lib/whatsappAppointmentEligibility').assertClinicNonOperationalAllowed(clinicId, {
      metadata: { communication_purpose: 'review_request' },
    });
    if (clinicId !== allowedReviewScope.clinicId) {
      throw Object.assign(new Error('review_communication_scope_unverified'), { code: 'review_communication_scope_unverified', retryable: false, status: 403 });
    }
  }
  if (reviewTest && JSON.stringify(listCriteria) !== storedCriteria) {
    await list.update({ criteria: listCriteria });
  }
  const clinic = await loadClinicForTemplateVariables(clinicId);
  if (!item && !explicitDummy) {
    const err = new Error('La campaña no tiene contactos listos para generar variables de prueba.');
    err.status = 400;
    throw err;
  }
  const clinicConfig = await resolveWhatsappClinicConfigForList(list, clinicId, body, { diagnostic });
  if (!isWhatsappRoutingConfigAvailable(clinicConfig)) {
    const err = new Error(clinicConfig?.routingUnavailable === true
      ? 'whatsapp_secondary_unavailable'
      : 'whatsapp_config_missing_for_scope');
    err.status = 409;
    throw err;
  }
  clinicConfig.clinicId = clinicId;
  const paymentRecoveryProbe = body.payment_recovery_probe === true && allowedReviewScope.review !== true;
  if (!paymentRecoveryProbe) {
    await whatsappAccountHealthService.assertCanSend({
      clinicConfig,
      source: 'marketing_bulk_send_test_preflight',
    });
  }
  template = await resolveWhatsappTemplateForClinic(template, clinicId, clinicConfig);
  if (!template) {
    const err = new Error('No hay plantilla WhatsApp aprobada compatible con la clínica del contacto de prueba.');
    err.status = 409;
    throw err;
  }
  if (reviewTest) await guardReviewCare(scope, list, item ? [item] : [], { checkHold: true });
  if (isReviewTemplateUsage(templateUsage)) {
    item = await getOrCreateReviewTestSampleItem(list, clinicId, listCriteria, {
      sourceItem: item, template, clinic, explicitDummy, allowReviewCare: !!scope.reviewCareAuthority,
    });
  }
  const plainItem = item.get({ plain: true });
  const missingVariables = buildMissingVariablesSummary({ template, items: [plainItem], list, clinic });
  if (missingVariables.length) {
    const err = new Error(formatMissingVariablesMessage(missingVariables));
    err.status = 409;
    err.details = { missing_variables: missingVariables };
    throw err;
  }
  assertTestSendCooldown({ clinicId, targetPhone });
  const params = await buildTemplateParams({ template, item: plainItem, list, clinic });
  const campaignImage = !reviewTest && templateHasImageHeader(template)
    ? await campaignImageForSelection(list, selectedTemplateId, body.whatsapp_header_image_asset_id, template) : null;
  const templateComponents = await buildTemplateComponentsForSend({
    template,
    params,
    list,
    item: plainItem,
    clinic,
    clinicId,
    reviewTeamPhotoUrl: reviewTeamPhotoUrlForSelection,
    reviewTeamPhotoOverlayColor: reviewTeamPhotoOverlayColorForSelection,
    ownerType: 'review_request_test',
    ownerId: item.id,
    reviewImage: reviewTest,
    campaignImage,
    bulkOptOutMode: !reviewTest && (normalizeDispatchContext(body.dispatch_context || list.criteria?.dispatch?.context) || 'campaign') === 'campaign'
      ? 'test' : null,
  });
  const previewText = await renderTemplatePreview({ template, item: plainItem, list, clinic });
  const templateCommercial = resolveTemplateCommercialFromMetaCategory(template, body.template_commercial === true
    || (body.template_commercial !== false && (listCriteria.template_commercial === true || isCommercialTemplateUsage(templateUsage))));
  const conversation = await findCanonicalWhatsappConversation({
    requireExactContact: true,
    clinicId,
    contactId: targetPhone,
    createIfMissing: true,
    lastMessageAt: new Date(),
  });
  if (!conversation || !Message) {
    const err = new Error('No se pudo crear la conversación de seguimiento para la prueba WhatsApp.');
    err.status = 500;
    throw err;
  }

  const appMessage = await Message.create({
    conversation_id: conversation.id,
    sender_id: null,
    direction: 'outbound',
    content: previewText,
    message_type: 'template',
    status: 'pending',
    metadata: {
      kind: 'mass_campaign_test',
      source: 'marketing_bulk_sends',
      list_id: list.id,
      item_id: item.id,
      objective_id: OBJECTIVE_ID,
      template_usage: resolveTemplateUsageFromMetaCategory(template, templateUsage),
      template_commercial: templateCommercial,
      template_category: template.category || template.catalog?.category || null,
      sender_name: listCriteria.sender_name || null,
      template_id: template.id,
      template_name: template.name,
      template_language: template.language || 'es',
      template_params: params,
      template_components: templateComponents,
      review_display_clinic_name: listCriteria.review_display_clinic_name || null,
      review_sender_name: listCriteria.review_sender_name || null,
      review_team_photo_url: listCriteria.review_team_photo_url || null,
      review_team_photo_overlay_color: listCriteria.review_team_photo_overlay_color || null,
      review_team_members_text: listCriteria.review_team_members_text || null,
      recipient: targetPhone,
      phoneNumberId: clinicConfig.phoneNumberId || null,
      wabaId: clinicConfig.wabaId || null,
      sender_origin_id: clinicConfig.originId || null,
      whatsapp_channel_role: resolveWhatsappChannelRole(clinicConfig),
      payment_recovery_probe: paymentRecoveryProbe,
      ...(diagnostic ? { payment_check_only: true } : {}),
      ...(reviewTest ? {
        review_test_source_item_id: plainItem.custom_fields?.review_test_source_item_id ?? null,
        review_test_render_fingerprint: plainItem.custom_fields?.review_test_render_fingerprint || null,
      } : {}),
    },
    sent_at: null,
  });
  emitQuickChatMessageCreated(conversation, appMessage);

  let response;
  try {
    response = await whatsappService.sendMessage({
      to: targetPhone,
      useTemplate: true,
      templateName: template.name,
      templateLanguage: template.language || 'es',
      templateParams: params,
      templateComponents,
      clinicConfig,
      healthContext: {
        source: paymentRecoveryProbe
          ? 'marketing_bulk_send_test_payment_recovery_probe'
          : 'marketing_bulk_sends',
        messageId: appMessage.id,
        allowPaymentRecoveryProbe: paymentRecoveryProbe,
      },
    });
  } catch (sendErr) {
    if (require('../lib/whatsapp-dispatch-wait').deferred(sendErr)) {
      return { sent: false, deferred: true, message_id: appMessage.id, app_message_id: appMessage.id,
        status: 'waiting_transport', provider_message_id: null };
    }
    const providerError = sendErr?.response?.data || sendErr?.message || 'whatsapp_send_failed';
    await appMessage.update({
      status: 'failed',
      metadata: {
        ...(appMessage.metadata || {}),
        error: providerError,
      },
    });
    emitQuickChatMessageUpdated(conversation, appMessage);
    await MarketingPatientContactEvent.create({
      list_id: list.id,
      item_id: item.id,
      event_type: 'mass_campaign_test_failed',
      channel: 'whatsapp',
      payload: {
        to: targetPhone,
        template_id: template.id,
        template_name: template.name,
        app_message_id: appMessage.id,
        conversation_id: conversation.id,
        error: providerError,
      },
      occurred_at: new Date(),
    });
    await whatsappConnectionStatusService.markDisconnectedAfterProviderError({
      error: providerError,
      clinicId,
      phoneId: clinicConfig.phoneNumberId || null,
      wabaId: clinicConfig.wabaId || null,
      messageId: appMessage.id,
      recipient: targetPhone,
      source: 'mass_campaign_test',
    }).catch(() => null);
    await whatsappPaymentStatusService.markMissingPaymentFromProviderError({
      error: providerError,
      clinicId,
      phoneId: clinicConfig.phoneNumberId || null,
      wabaId: clinicConfig.wabaId || null,
      messageId: appMessage.id,
      source: 'mass_campaign_test',
    }).catch(() => null);
    throw sendErr;
  }

  const providerMessageId = response?.messages?.[0]?.id || null;
  const immediate = await whatsappDeliveryGovernanceService.recordImmediateSendResponse({
    response,
    clinicId,
    wabaId: clinicConfig.wabaId,
    phoneNumberId: clinicConfig.phoneNumberId,
    template,
    listId: list.id,
    itemId: item.id,
    messageId: appMessage.id,
  }).catch((governanceError) => {
    console.warn('[marketing-bulk-sends] No se pudo registrar la aceptación inmediata de la prueba', {
      list_id: list.id,
      item_id: item.id,
      error: governanceError?.message || governanceError,
    });
    const status = normalizeText(response?.messages?.[0]?.message_status || 'accepted').toLowerCase();
    return {
      status,
      held: status === 'held_for_quality_assessment',
      providerMessageId: response?.messages?.[0]?.id || null,
    };
  });
  await appMessage.update({
    status: 'pending',
    metadata: {
      ...(appMessage.metadata || {}),
      wa_response: response || null,
        wamid: immediate.providerMessageId || providerMessageId,
        phoneId: clinicConfig.phoneNumberId || null,
        provider_acceptance_status: immediate.status,
        provider_acceptance_at: new Date().toISOString(),
    },
    sent_at: null,
  });
  emitQuickChatMessageUpdated(conversation, appMessage);
  await conversation.update({ last_message_at: new Date() });
  await MarketingPatientContactEvent.create({
    list_id: list.id,
    item_id: item.id,
    event_type: immediate.held ? 'mass_campaign_test_held' : 'mass_campaign_test_accepted',
    channel: 'whatsapp',
    payload: {
      to: targetPhone,
      template_id: template.id,
      template_name: template.name,
      message_id: immediate.providerMessageId || providerMessageId,
      provider_message_id: immediate.providerMessageId || providerMessageId,
      app_message_id: appMessage.id,
      conversation_id: conversation.id,
      provider_acceptance_status: immediate.status,
    },
    occurred_at: new Date(),
  });
  return {
    success: true,
    held: immediate.held,
    acceptance_status: immediate.status,
    to: targetPhone,
    message_id: immediate.providerMessageId || providerMessageId,
    provider_message_id: immediate.providerMessageId || providerMessageId,
    app_message_id: appMessage.id,
    conversation_id: conversation.id,
  };
}

async function getEmailTestStatus(scope, campaignId, messagePublicId) {
  const list = await MarketingPatientList.findByPk(campaignId);
  ensureScopeAccess(list, scope);

  const publicId = normalizeText(messagePublicId);
  if (!publicId || publicId.length > 64) {
    throw Object.assign(new Error('Identificador de prueba de email inválido'), { status: 400 });
  }

  const message = await db.EmailMessage.findOne({
    where: {
      public_id: publicId,
      related_type: 'marketing_bulk_send_test',
    },
  });
  const metadata = asPlainObject(message?.metadata);
  if (!message || Number(metadata.list_id || 0) !== Number(list.id)) {
    throw Object.assign(new Error('Prueba de email no encontrada'), { status: 404 });
  }

  return {
    success: true,
    email_message_id: message.public_id,
    status: message.status,
    provider_status: message.last_event_type || null,
    error: message.last_error_message
      ? { code: message.last_error_code || null, message: message.last_error_message }
      : null,
    sent_at: message.sent_at || null,
    delivered_at: message.delivered_at || null,
    updated_at: message.updated_at || null,
  };
}

async function listRecipients(scope, campaignId, query = {}) {
  const list = await MarketingPatientList.findByPk(campaignId);
  ensureScopeAccess(list, scope);
  await guardReviewCare(scope, list);
  await reconcileListMessageState(list, scope);
  const reloaded = await MarketingPatientList.findByPk(list.id);
  const page = Math.max(1, Number.parseInt(query.page || '1', 10) || 1);
  const pageSize = Math.min(100, Math.max(10, Number.parseInt(query.page_size || query.pageSize || '25', 10) || 25));
  const offset = (page - 1) * pageSize;
  const search = normalizeText(query.search || '');
  const status = normalizeText(query.status || '');
  const where = { list_id: list.id };
  if (status && status !== 'all') {
    if (status === 'excluded') {
      where.status = { [Op.like]: 'excluded%' };
    } else if (status === 'ready') {
      where.status = 'ready';
      where.selected = true;
      where[Op.or] = [{ dispatch_status: null }, { dispatch_status: 'pending' }];
    } else if (status === 'sent') {
      where.dispatch_status = { [Op.in]: ['sent', 'delivered', 'read', 'replied'] };
    } else {
      where.dispatch_status = status;
    }
  }
  if (search) {
    where[Op.or] = [
      { name: { [Op.like]: `%${search}%` } },
      { phone: { [Op.like]: `%${search}%` } },
      { email: { [Op.like]: `%${search}%` } },
      Sequelize.where(Sequelize.cast(Sequelize.fn('JSON_REMOVE', Sequelize.col('custom_fields'), '$.review_care_v1'), 'CHAR'), { [Op.like]: `%${search}%` }),
    ];
  }

  const { count, rows } = await MarketingPatientListItem.findAndCountAll({
    where,
    order: [['id', 'ASC']],
    limit: pageSize,
    offset,
  });
  await guardReviewCare(scope, list, rows);
  const counters = reloaded?.counters || await refreshListCounters(list.id);
  const hasEmail = normalizeChannels(list.criteria?.channels || list.action_mode || list.channel).includes('email');
  const [report, emailReport, emailStates] = await Promise.all([
    buildListReport(list.id),
    hasEmail && String(query.include_email_report).toLowerCase() === 'true'
      ? marketingEmailDispatchService.getEmailCampaignReport(list)
      : null,
    hasEmail ? marketingEmailDispatchService.getEmailRecipientStates(list.id, rows) : null,
  ]);
  const clickCountsByItem = new Map((report?.item_clicks || []).map((row) => [Number(row.item_id), Number(row.clicks || 0)]));
  return {
    success: true,
    page,
    page_size: pageSize,
    total: count,
    items: rows.map((row) => {
      const item = serializeItem(row, { allowReviewCare: !!scope.reviewCareAuthority });
      const email = emailStates?.get(Number(row.id));
      if (email) item.channel_status = { ...item.channel_status, email };
      return { ...item, link_clicks: clickCountsByItem.get(Number(row.id)) || 0 };
    }),
    summary: counters,
    report: emailReport ? { ...report, email: emailReport } : report,
  };
}

async function updateRecipient(scope, campaignId, itemId, body = {}, userId = null) {
  const list = await MarketingPatientList.findByPk(campaignId);
  ensureScopeAccess(list, scope);
  if (list.source === 'whatsapp_payment_recovery_test') ensureDispatchableCampaignRecord(list);
  const item = await MarketingPatientListItem.findOne({
    where: {
      id: itemId,
      list_id: list.id,
    },
  });
  if (!item) {
    const err = new Error('Contacto de la lista no encontrado');
    err.status = 404;
    throw err;
  }

  await guardReviewCare(scope, list, [item], { checkHold: true });
  if (Number(list.criteria?.review_care_version) === 1 && !careSnapshots.hasCareSnapshot(item)) {
    throw Object.assign(new Error('Comprueba la atención realizada de este paciente antes de habilitarlo.'), { status: 409 });
  }

  const action = normalizeKey(body.action || 'restore');
  if (action !== 'restore') {
    const err = new Error('Acción no soportada para este contacto');
    err.status = 400;
    throw err;
  }
  if (item.opt_out_at || item.exclusion_reason === 'opt_out' || item.status === 'excluded_opt_out') {
    const err = new Error('No se puede sacar de cuarentena un contacto que ha solicitado baja comercial.');
    err.status = 409;
    err.details = { reason: 'opt_out' };
    throw err;
  }
  if (item.exclusion_reason === 'incident' && await patientIncidents.unwantedRecipient({
    db, clinicId: item.clinica_id || getClinicIdForList(list, scope), patientId: item.paciente_id,
    phone: item.phone, email: item.email,
  })) {
    throw Object.assign(new Error('Retira la marca «No deseado» en la ficha antes de incluir a esta persona.'), {
      status: 409, code: 'PATIENT_INCIDENT_COMMERCIAL_BLOCK',
    });
  }
  if (!String(item.status || '').startsWith('excluded')) {
    return {
      success: true,
      action: 'unchanged',
      item: serializeItem(item),
      campaign: serializeCampaign(list),
      list: serializeCampaign(list),
    };
  }

  const previousStatus = item.status;
  const previousExclusionReason = item.exclusion_reason || null;
  await db.sequelize.transaction(async (transaction) => {
    await item.update({
      status: 'ready',
      reason: normalizeText(body.reason) || 'Contacto sacado de cuarentena manualmente.',
      exclusion_reason: null,
      selected: true,
      notes: [
        normalizeText(item.notes),
        `Sacado de cuarentena manualmente${userId ? ` por usuario ${userId}` : ''}.`,
      ].filter(Boolean).join('\n') || null,
    }, { transaction });
    const counters = await refreshListCounters(list.id, transaction);
    await MarketingPatientContactEvent.create({
      list_id: list.id,
      item_id: item.id,
      paciente_id: item.paciente_id || null,
      event_type: 'mass_campaign_recipient_restored',
      channel: list.channel,
      payload: {
        user_id: userId || null,
        previous_status: previousStatus,
        previous_exclusion_reason: previousExclusionReason,
        counters,
      },
      occurred_at: new Date(),
    }, { transaction });
  });

  const reloaded = await MarketingPatientList.findByPk(list.id);
  const updated = await MarketingPatientListItem.findByPk(item.id);
  await guardReviewCare(scope, reloaded, [updated], { checkHold: true });
  return {
    success: true,
    action: 'restored',
    item: serializeItem(updated, { allowReviewCare: !!scope.reviewCareAuthority }),
    campaign: serializeCampaign(reloaded, { itemsPreview: [updated], allowReviewCare: !!scope.reviewCareAuthority }),
    list: serializeCampaign(reloaded, { itemsPreview: [updated], allowReviewCare: !!scope.reviewCareAuthority }),
  };
}

async function getDispatchStatus(scope, campaignId, options = {}) {
  const list = await MarketingPatientList.findByPk(campaignId);
  ensureScopeAccess(list, scope);
  const progressOnly = options.progress_only === true;
  if (progressOnly && list.email_dispatch && normalizeChannels(list.criteria?.channels || list.action_mode || list.channel).join(',') === 'email') {
    const campaign = serializeCampaign(list);
    campaign.email_dispatch = await marketingEmailDispatchService.getEmailDispatchProgress(list);
    return { success: true, campaign, dispatch: campaign.dispatch };
  }
  if (progressOnly) {
    const jobState = await reconcileDispatchJobState(list);
    if (jobState.reconciled && list.reload) await list.reload();
  } else {
    await reconcileListMessageState(list, scope);
  }
  const dispatch = getDispatchConfig(list);
  const filter = getDispatchItemFilter(dispatch);
  const counters = progressOnly
    ? computeCounters(await getDispatchScopedItems(list.id, filter))
    : await getDispatchScopedCounters(list, filter);
  const reloaded = progressOnly ? list : await MarketingPatientList.findByPk(list.id);
  const accountQuality = await getWhatsappAccountQualityForList(reloaded, scope);
  const context = normalizeDispatchContext(dispatch.context);
  const followUpCounters = context === 'review_request' && String(dispatch.status || '').toLowerCase() === 'completed'
    ? await getReviewDispatchFollowUpCounters(reloaded, filter)
    : null;
  const progress = getDispatchProgress(reloaded, counters, accountQuality);
  const campaign = serializeCampaign(reloaded);
  if (isManuallyStoppedWhatsapp(dispatch)) campaign.dispatch = progress;
  if (campaign.email_dispatch) {
    campaign.email_dispatch = await marketingEmailDispatchService.getEmailDispatchProgress(reloaded);
  }
  return {
    success: true,
    campaign,
    dispatch: followUpCounters
      ? {
        ...progress,
        review_pending_replies: Number(followUpCounters.pending_replies || 0),
        review_pending_reminders: Number(followUpCounters.pending_reminders || 0),
      }
      : progress,
  };
}

async function getReviewQueueSchedule(scope, campaignId) {
  const list = await MarketingPatientList.findByPk(campaignId);
  ensureScopeAccess(list, scope);
  const policy = require('../lib/review-queue-schedule');
  const clinicIds = policy.assertQueue(list, scope, isReviewRequestList, true);
  const dispatch = getDispatchConfig(list);
  const job = dispatch.job_id ? await JobRequest.findByPk(dispatch.job_id, { attributes:['id','status','next_run_at'] }) : null;
  const destinations = [];
  for (const id of clinicIds) {
    const profile = await resolveClinicGoogleReviewProfile(id);
    const location = profile.location || await ClinicBusinessLocation.findOne({where:{clinica_id:id,is_active:true},order:[['id','DESC']],raw:true});
    destinations.push({ clinic_id:id, name:location?.location_name || profile.links?.review_profile_alias_location_name || profile.clinic?.nombre_clinica || null,
      business_location_id:Number(location?.id || profile.links?.business_location_id || 0) || null,
      review_url:profile.links?.url_dejar_resena || null });
  }
  return { success:true, revision:new Date(list.updated_at).toISOString(), configuration:policy.pick(dispatch),
    status:dispatch.status, job_status:job?.status || null, editable:job?.status !== 'running' && !policy.TERMINAL.includes(String(dispatch.status)) && !policy.TERMINAL.includes(String(list.status)), destinations,
    next_run_at:policy.LIVE.includes(dispatch.status) ? (job?.next_run_at || dispatch.next_allowed_at || null) : null };
}

async function updateReviewQueueSchedule(scope, campaignId, body = {}, userId = null) {
  const policy = require('../lib/review-queue-schedule');
  const initial = await MarketingPatientList.findByPk(campaignId);
  ensureScopeAccess(initial, scope); policy.assertQueue(initial,scope,isReviewRequestList);
  const config = policy.normalize(body.configuration);
  const initialDispatch = getDispatchConfig(initial);
  const hours = await resolveDispatchBusinessHoursForList(initial,scope,{...initialDispatch,...config});
  await db.sequelize.transaction(async transaction => {
    // Lock the native job before the list: a worker may claim it, never run
    // concurrently with a schedule edit or be replaced by another job here.
    const job = initialDispatch.job_id ? await JobRequest.findByPk(initialDispatch.job_id,{transaction,lock:transaction.LOCK.UPDATE}) : null;
    const list = await MarketingPatientList.findByPk(campaignId,{transaction,lock:transaction.LOCK.UPDATE});
    ensureScopeAccess(list,scope); policy.assertQueue(list,scope,isReviewRequestList);
    const dispatch = getDispatchConfig(list);
    if (new Date(list.updated_at).toISOString() !== body.revision || Number(dispatch.job_id || 0) !== Number(initialDispatch.job_id || 0)) throw Object.assign(new Error('La cola ha cambiado. Comprueba su estado y vuelve a guardar.'),{status:409});
    if (job?.status === 'running') throw Object.assign(new Error('Hay una tanda en curso. Espera a que termine y vuelve a guardar.'),{status:409});
    if (job && (job.type !== DISPATCH_JOB_TYPE || Number(job.payload?.list_id) !== Number(list.id)
      || job.payload?.__runtime_namespace !== (process.env.JOB_RUNTIME_NAMESPACE || process.env.RUNTIME_NAMESPACE))) throw Object.assign(new Error('El trabajo de esta cola no pertenece al entorno actual.'),{status:409});
    // This lock protects the campaign's next batch, not independent message
    // transport/Meta receipts. Editing future cadence never changes recipients
    // or their transport jobs; their pending result must not freeze this editor.
    const live = policy.LIVE.includes(dispatch.status) && dispatch.cancel_requested !== true;
    if (live && (!job || !['pending','queued','waiting'].includes(job.status))) throw Object.assign(new Error('Comprueba el estado del trabajo antes de modificar su programación.'),{status:409});
    const now = new Date(), scheduled = parseDate(config.scheduled_at);
    const lastBatch = parseDate(dispatch.last_batch_completed_at);
    const reference = new Date(Math.max(now.getTime()+1000,scheduled?.getTime() || 0,lastBatch ? lastBatch.getTime()+config.delay_ms : 0));
    const next = getNextBusinessAllowedAt(reference,hours);
    const patch = {...config,business_hours:hours};
    const nextDispatch = {...dispatch,...patch,...(live ? {next_allowed_at:next.toISOString(),status:'scheduled'} : {})};
    if (live) await job.update({status:'waiting',next_run_at:next},{transaction});
    await list.update({...(live ? {status:'scheduled'} : {}),criteria:{...list.criteria,
      dispatch_config:{...(list.criteria.dispatch_config || {}),...patch},dispatch:nextDispatch,
      schedule_mode:config.time_mode === 'specific_time' ? 'scheduled' : 'now',scheduled_at:config.scheduled_at || null}},{transaction});
    await MarketingPatientContactEvent.create({list_id:list.id,event_type:'review_dispatch_schedule_updated',channel:'whatsapp',
      payload:{user_id:userId,before:policy.pick(dispatch),after:patch,paused_preserved:!live,next_run_at:live ? next.toISOString() : null},occurred_at:now},{transaction});
  });
  require('./reviewOverview.service').invalidateQueues();
  const updated = await MarketingPatientList.findByPk(campaignId);
  return {success:true,campaign:serializeCampaign(updated),dispatch:getDispatchProgress(updated,updated.counters || null),
    schedule:await getReviewQueueSchedule(scope,campaignId)};
}

async function updateBulkWhatsappCadence(scope, campaignId, body = {}, userId = null) {
  const policy = require('../lib/marketing-whatsapp-cadence');
  const cadence = policy.normalizeCadence(body.whatsapp_cadence);
  const conflict = message => Object.assign(new Error(message), { status: 409 });
  const validateCampaign = list => {
    ensureScopeAccess(list, scope);
    ensureDispatchableCampaignRecord(list);
    const clinics = [...new Set([list.clinica_id, ...(Array.isArray(list.clinic_ids) ? list.clinic_ids : [])]
      .map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!clinics.length || !clinics.every(id => (scope.clinicIds || []).includes(id))) {
      throw Object.assign(new Error('Necesitas acceso a todas las clínicas de esta cola.'), { status: 403 });
    }
    const dispatch = getDispatchConfig(list);
    if (isReviewRequestList(list)
      || !normalizeChannels(list.criteria?.channels || list.action_mode || list.channel).includes('whatsapp')
      || ['welcome', 'review_request'].includes(dispatch.context)
      || !policy.EDITABLE_STATUSES.includes(dispatch.status) || dispatch.cancel_requested === true
      || !dispatch.job_id || ['archived', 'failed', 'cancelled', 'paused', 'completed'].includes(list.status)) {
      throw conflict('El ritmo solo se puede editar en una campaña de WhatsApp programada o entre lotes.');
    }
    return dispatch;
  };

  const initial = await MarketingPatientList.findByPk(campaignId);
  const initialDispatch = validateCampaign(initial);
  const runtimeNamespace = process.env.JOB_RUNTIME_NAMESPACE || process.env.RUNTIME_NAMESPACE;
  return db.sequelize.transaction(async transaction => {
    // Use the same job→campaign locking order as the review schedule editor.
    const job = await JobRequest.findByPk(initialDispatch.job_id, { transaction, lock: transaction.LOCK.UPDATE });
    const list = await MarketingPatientList.findByPk(campaignId, { transaction, lock: transaction.LOCK.UPDATE });
    const dispatch = validateCampaign(list);
    if (new Date(list.updated_at).toISOString() !== body.revision || Number(dispatch.job_id) !== Number(initialDispatch.job_id)) {
      throw conflict('La cola ha cambiado. Comprueba su estado antes de guardar.');
    }
    if (job?.status === 'running') throw conflict('Hay un lote en curso. Espera a que termine antes de modificar el ritmo.');
    if (!job || job.type !== DISPATCH_JOB_TYPE || Number(job.payload?.list_id) !== Number(list.id)
      || !runtimeNamespace || job.payload?.__runtime_namespace !== runtimeNamespace
      || !['pending', 'queued', 'waiting'].includes(job.status)) {
      throw conflict('Comprueba el estado del trabajo antes de modificar el ritmo.');
    }

    // Delay only a regular wait when the new interval requires it. A shorter
    // interval starts from the next batch, retaining any existing provider hold.
    const earliest = policy.earliestDelayChange({ dispatch, job, cadence });
    const next = earliest ? getNextBusinessAllowedAt(earliest, dispatch.business_hours) : null;
    if (next) await job.update({ next_run_at: next }, { transaction });
    await list.update({
      criteria: {
        ...list.criteria,
        whatsapp_cadence: cadence,
        dispatch_config: { ...(list.criteria.dispatch_config || {}), ...cadence },
        dispatch: { ...dispatch, ...cadence, ...(next ? { next_allowed_at: next.toISOString() } : {}) },
      },
    }, { transaction });
    await MarketingPatientContactEvent.create({
      list_id: list.id,
      event_type: 'mass_campaign_whatsapp_cadence_updated',
      channel: 'whatsapp',
      payload: {
        user_id: userId,
        before: { batch_size: dispatch.batch_size, delay_ms: dispatch.delay_ms },
        after: cadence,
        next_run_at: next?.toISOString() || null,
      },
      occurred_at: new Date(),
    }, { transaction });
    const campaign = serializeCampaign(list);
    return { success: true, campaign, dispatch: campaign.dispatch };
  });
}

async function reconcileBulkSendTemplateCategory(templateRow, logger = console) {
  const template = templateRow?.get ? templateRow.get({ plain: true }) : templateRow;
  const templateId = Number(template?.id || 0);
  if (!templateId) return { updated: 0 };

  const rows = await db.sequelize.query(
    `
    SELECT id
    FROM MarketingPatientLists
    WHERE objective_id = :objectiveId
      AND CAST(JSON_UNQUOTE(JSON_EXTRACT(criteria, '$.whatsapp_template_id')) AS UNSIGNED) = :templateId
    LIMIT 200
    `,
    {
      replacements: { objectiveId: OBJECTIVE_ID, templateId },
      type: QueryTypes.SELECT,
    }
  );

  const templateCategory = getTemplateCategory(template) || null;
  const templateSyncedAt = new Date().toISOString();
  let updated = 0;

  for (const row of rows) {
    const list = await MarketingPatientList.findByPk(row.id);
    if (!list) continue;
    const currentCriteria = list.criteria || {};
    const templateUsage = resolveTemplateUsageFromMetaCategory(template, currentCriteria.template_usage || 'promocion');
    const templateCommercial = resolveTemplateCommercialFromMetaCategory(
      template,
      currentCriteria.template_commercial === true || isCommercialTemplateUsage(templateUsage)
    );
    const nextDispatch = currentCriteria.dispatch && typeof currentCriteria.dispatch === 'object'
      ? {
          ...currentCriteria.dispatch,
          template_category: templateCategory,
          template_category_source: 'meta_sync',
          template_category_synced_at: templateSyncedAt,
        }
      : currentCriteria.dispatch;
    const nextCriteria = {
      ...currentCriteria,
      template_usage: templateUsage,
      template_commercial: templateCommercial,
      opt_out_text: templateCommercial ? normalizeText(currentCriteria.opt_out_text) : null,
      template_category: templateCategory,
      template_category_source: 'meta_sync',
      template_category_synced_at: templateSyncedAt,
      ...(nextDispatch ? { dispatch: nextDispatch } : {}),
    };

    try {
      await list.update({
        template_snapshot: buildTemplateSnapshot(template),
        criteria: nextCriteria,
      });
      updated += 1;
    } catch (error) {
      logger.warn?.('[marketing-bulk-sends] No se pudo reconciliar categoria de plantilla en campaña', {
        list_id: list.id,
        template_id: templateId,
        error: error?.message || error,
      });
    }
  }

  return { updated };
}

async function enqueueDispatchJob({ list, scope, nextRunAt = null, userId = null, context = null, filter = null, transaction = null }) {
  const job = await jobRequestsService.enqueueJobRequest({
    type: DISPATCH_JOB_TYPE,
    payload: {
      list_id: list.id,
      scope,
      context,
      filter,
    },
    priority: 'normal',
    status: nextRunAt ? 'waiting' : 'pending',
    origin: 'marketing_bulk_sends',
    requestedBy: userId || null,
    maxAttempts: 1,
    nextRunAt,
  }, transaction ? { transaction } : {});
  return job;
}

async function triggerDispatchJobIfReady(job, nextRunAt = null) {
  if (!job?.id || nextRunAt) return;
  try {
    const jobScheduler = require('./jobScheduler.service');
    if (typeof jobScheduler.triggerImmediate === 'function') {
      await jobScheduler.triggerImmediate(job.id);
    }
  } catch (error) {
    console.warn('[marketing-bulk-sends] No se pudo disparar el job inmediatamente:', error?.message || error);
  }
}

async function startCampaignDispatch(scope, campaignId, body = {}, actor = null) {
  const userId = getActorUserId(actor);
  const list = await MarketingPatientList.findByPk(campaignId);
  ensureScopeAccess(list, scope);
  await guardReviewCare(scope, list, [], { background: !scope.reviewCareAuthority });
  ensureDispatchableCampaignRecord(list);
  const rawDispatchOverride = body.dispatch_config || body.dispatchConfig || null;
  const requestedContext = normalizeDispatchContext(
    body.dispatch_context
    || body.dispatch_mode
    || rawDispatchOverride?.context
    || rawDispatchOverride?.dispatch_context
    || list.criteria?.dispatch_config?.context
    || list.criteria?.dispatch?.context
    || (isReviewRequestList(list) ? 'review_request' : null)
  );
  const dispatchOverride = requestedContext
    ? mergeDispatchConfigs(rawDispatchOverride || {}, { context: requestedContext })
    : rawDispatchOverride;
  const dispatch = await getDispatchConfigForList(list, dispatchOverride);
  const context = requestedContext || normalizeDispatchContext(dispatch.context);
  const isCampaignDispatch = !isReviewRequestList(list) && (!context || context === 'campaign');
  const filter = buildDispatchFilterFromBody(body, context) || getDispatchItemFilter(dispatch);
  const channels = Array.isArray(list.criteria?.channels)
    ? list.criteria.channels
    : normalizeChannels(list.action_mode || list.channel);
  const scheduleBundle = channels.some(channel => channel === 'email' || channel === 'whatsapp')
    ? channelSchedules.resolveSchedules(list.criteria || {}, body, channels, { requireFuture: true }) : null;
  const scheduleCriteria = campaignScheduleCriteria(list.criteria || {}, body, channels, list);
  if (isReviewRequestList(list)) {
    requireReviewSenderName(list.criteria?.review_sender_name || list.criteria?.reviewSenderName);
  }
  const blockedGates = getBlockedGates(list.safety_gates || {});
  if (blockedGates.length) {
    const err = new Error('La campaña tiene garantías pendientes antes del envío.');
    err.status = 409;
    err.details = { blocked_gates: blockedGates };
    throw err;
  }
  let emailReadiness = null;
  if (channels.includes('email')) {
    emailReadiness = await marketingEmailDispatchService.assertReady(list, { validateRecipients: true });
  }
  if (!channels.includes('whatsapp')) {
    if (!['prepared', 'paused', 'cancelled', 'sending', 'scheduled'].includes(String(list.status || '').toLowerCase())) {
      const err = new Error('Prepara la campaña antes de enviarla.');
      err.status = 409;
      throw err;
    }
    if (Object.keys(scheduleCriteria).length) await list.update({ criteria: mergeCriteria(list, scheduleCriteria) });
    const emailDispatch = await marketingEmailDispatchService.enqueueDispatch(list, {
      userId,
      scheduledAt: channelSchedules.scheduledAtFor(scheduleBundle, 'email'),
    });
    await list.update({ status: emailDispatch.status === 'scheduled' ? 'scheduled' : 'sending' });
    return {
      success: true,
      campaign: serializeCampaign(await list.reload()),
      dispatch: { channel: 'email', ...emailDispatch, eligible: emailReadiness?.eligible || 0 },
    };
  }
  if (!['prepared', 'paused', 'cancelled', 'sending'].includes(String(list.status || '').toLowerCase())) {
    const err = new Error('Prepara la campaña antes de enviarla.');
    err.status = 409;
    throw err;
  }
  if (isBlockingQualityPause(dispatch) && !isActorGlobalAdmin(actor)) {
    const err = new Error('No se puede reanudar una campaña pausada por baja calidad. Contacta con soporte.');
    err.status = 403;
    throw err;
  }
  const welcomeMessage = list.criteria?.welcome_message && typeof list.criteria.welcome_message === 'object'
    ? list.criteria.welcome_message
    : {};
  const selectedTemplateId = body.whatsapp_template_id
    || body.template_id
    || dispatch.whatsapp_template_id
    || dispatch.template_snapshot?.id
    || (context === 'welcome' ? welcomeMessage.template_id : null)
    || list.criteria?.whatsapp_template_id
    || list.template_snapshot?.id;
  let template = await resolveWhatsappTemplate(selectedTemplateId, scope);
  const clinicId = getClinicIdForList(list, scope);
  const clinicConfig = clinicId
    ? await resolveWhatsappClinicConfigForList(list, clinicId, body)
    : null;
  if (!isWhatsappRoutingConfigAvailable(clinicConfig)) {
    const err = new Error(clinicConfig?.routingUnavailable === true
      ? 'El WhatsApp secundario configurado no está disponible.'
      : 'La campaña necesita un número de WhatsApp disponible.');
    err.status = 409;
    throw err;
  }
  await whatsappAccountHealthService.assertCanSend({
    clinicConfig,
    source: 'marketing_bulk_send_start_preflight',
  });
  template = await resolveWhatsappTemplateForClinic(template, clinicId, clinicConfig);
  if (!template || String(template.status || '').toUpperCase() !== 'APPROVED') {
    const err = new Error('La plantilla no está aprobada. Meta suele aprobarla en unos 15 minutos.');
    err.status = 409;
    throw err;
  }
  const preparedImage = list.criteria?.whatsapp_header_image;
  if (isCampaignDispatch && (preparedImage || templateHasImageHeader(template))) {
    if (!templateHasImageHeader(template)) throw campaignImageMissing();
    if (!preparedImage || Number(preparedImage.template_id) !== Number(template.id)) throw campaignImageMissing();
    const currentImage = await campaignImageForSelection(list, template.id, preparedImage.asset_id);
    if (currentImage.url !== preparedImage.url) throw campaignImageMissing();
  }

  const counters = await getDispatchScopedCounters(list, filter);
  const remaining = await countDispatchRemainingItems(list.id, filter);
  if (remaining <= 0) {
    const err = new Error('No quedan contactos pendientes de envío en esta lista.');
    err.status = 409;
    throw err;
  }

  const accountQuality = await getWhatsappAccountQualityForList(list, scope);
  const scheduledAt = parseDate(channelSchedules.scheduledAtFor(scheduleBundle, 'whatsapp'));
  const reference = scheduledAt && scheduledAt.getTime() > Date.now() ? scheduledAt : new Date();
  const dispatchBusinessHours = await resolveDispatchBusinessHoursForList(list, scope, dispatch);
  const businessAllowedAt = getNextBusinessAllowedAt(reference, dispatchBusinessHours);
  const nextRunAt = businessAllowedAt.getTime() > Date.now() + 1000 ? businessAllowedAt : null;
  const baseDispatch = {
    ...dispatch,
    business_hours: dispatchBusinessHours,
    status: nextRunAt ? 'scheduled' : 'queued',
    context,
    label: context === 'welcome' ? getWelcomeDispatchLabel(channels) : dispatch.label || null,
    filter,
    whatsapp_template_id: template?.id || null,
    template_snapshot: buildTemplateSnapshot(template),
    whatsapp_header_image: isCampaignDispatch ? list.criteria?.whatsapp_header_image || null : null,
    whatsapp_lead_capture_policy: whatsappLeadCapturePolicy(list.criteria?.whatsapp_lead_capture_policy),
    capture_whatsapp_info_leads: isCampaignDispatch && list.criteria?.capture_whatsapp_info_leads === true,
    sender_origin_id: clinicConfig.originId || null,
    sender_snapshot: buildWhatsappSenderSnapshot(clinicConfig),
    job_id: null,
    batch_size: dispatch.batch_size,
    delay_ms: dispatch.delay_ms,
    min_read_rate: dispatch.min_read_rate,
    read_rate_grace_ms: dispatch.read_rate_grace_ms,
    max_opt_out_rate: dispatch.max_opt_out_rate,
    cancel_requested: false,
    paused_reason: null,
    started_at: new Date().toISOString(),
    next_allowed_at: nextRunAt ? nextRunAt.toISOString() : null,
    account_quality: accountQuality,
  };
  await list.update({
    status: nextRunAt ? 'scheduled' : 'sending',
    criteria: mergeCriteria(list, { ...scheduleCriteria, dispatch_config: { ...dispatch, business_hours: dispatchBusinessHours }, dispatch: baseDispatch }),
  });
  const primedList = await MarketingPatientList.findByPk(list.id);
  const job = await enqueueDispatchJob({ list: primedList || list, scope, nextRunAt, userId, context, filter });
  const nextDispatch = {
    ...baseDispatch,
    job_id: job.id,
  };
  await (primedList || list).update({
    criteria: mergeCriteria(primedList || list, { dispatch_config: { ...dispatch, business_hours: dispatchBusinessHours }, dispatch: nextDispatch }),
  });
  let emailDispatch = null;
  if (channels.includes('email')) {
    emailDispatch = await marketingEmailDispatchService.enqueueDispatch(primedList || list, {
      userId,
      scheduledAt: channelSchedules.scheduledAtFor(scheduleBundle, 'email'),
    });
  }
  if ((primedList || list).criteria?.channel_schedules) {
    await (primedList || list).reload();
    await (primedList || list).update({ status: channelSchedules.campaignStatus(primedList || list) });
  }
  await MarketingPatientContactEvent.create({
    list_id: list.id,
    event_type: 'mass_campaign_dispatch_queued',
    channel: 'whatsapp',
    payload: {
      job_id: job.id,
      remaining,
      scheduled_at: nextRunAt ? nextRunAt.toISOString() : null,
      account_quality: accountQuality,
      context,
      filter,
    },
    occurred_at: new Date(),
  });
  await triggerDispatchJobIfReady(job, nextRunAt);
  const reloaded = await MarketingPatientList.findByPk(list.id);
  const scopedCounters = await getDispatchScopedCounters(reloaded, filter);
  return {
    success: true,
    campaign: serializeCampaign(reloaded),
    dispatch: getDispatchProgress(reloaded, scopedCounters, accountQuality),
    email_dispatch: emailDispatch,
  };
}

async function cancelCampaignDispatch(scope, campaignId, body = {}, userId = null) {
  const list = await MarketingPatientList.findByPk(campaignId);
  ensureScopeAccess(list, scope);
  const channels = Array.isArray(list.criteria?.channels)
    ? list.criteria.channels
    : normalizeChannels(list.action_mode || list.channel);
  let emailDispatch = null;
  if (channels.includes('email')) {
    emailDispatch = await marketingEmailDispatchService.cancelDispatch(list, {
      userId,
      reason: normalizeText(body.reason) || 'Cancelado por el usuario',
    });
  }
  const dispatch = getDispatchConfig(list);
  const whatsappTerminal = ['completed', 'cancelled', 'archived', 'failed'].includes(String(dispatch.status || '').toLowerCase());
  if (!channels.includes('whatsapp') || whatsappTerminal) {
    await list.update({ status: 'cancelled' });
    return {
      success: true,
      campaign: serializeCampaign(await list.reload()),
      dispatch: { channel: 'email', ...(emailDispatch || {}) },
    };
  }
  const nextDispatch = {
    ...dispatch,
    status: 'cancel_requested',
    cancel_requested: true,
    cancelled_at: new Date().toISOString(),
    cancelled_by: userId || null,
    cancel_reason: normalizeText(body.reason) || 'Cancelado por el usuario',
  };
  await list.update({
    status: 'paused',
    criteria: mergeCriteria(list, { dispatch: nextDispatch }),
  });
  await MarketingPatientContactEvent.create({
    list_id: list.id,
    event_type: 'mass_campaign_dispatch_cancel_requested',
    channel: 'whatsapp',
    payload: { user_id: userId || null, reason: nextDispatch.cancel_reason },
    occurred_at: new Date(),
  });
  const counters = await refreshListCounters(list.id);
  const reloaded = await MarketingPatientList.findByPk(list.id);
  return {
    success: true,
    campaign: serializeCampaign(reloaded),
    dispatch: getDispatchProgress(reloaded, counters, await getWhatsappAccountQualityForList(reloaded, scope)),
  };
}

async function pauseCampaignDispatch(scope, campaignId, body = {}, userId = null) {
  const list = await MarketingPatientList.findByPk(campaignId);
  ensureScopeAccess(list, scope);
  const channels = Array.isArray(list.criteria?.channels)
    ? list.criteria.channels
    : normalizeChannels(list.action_mode || list.channel);
  let emailDispatch = null;
  if (channels.includes('email')) {
    emailDispatch = await marketingEmailDispatchService.pauseDispatch(list, {
      userId,
      reason: normalizeText(body.reason) || 'paused_by_user',
    });
  }
  const dispatch = getDispatchConfig(list);
  const normalizedStatus = String(dispatch.status || list.status || '').toLowerCase();
  if (!channels.includes('whatsapp') || ['completed', 'cancelled', 'archived', 'failed'].includes(normalizedStatus)) {
    if (!emailDispatch || ['completed', 'cancelled'].includes(String(emailDispatch.status || '').toLowerCase())) {
      const err = new Error('Esta cola ya no está en curso y no se puede pausar.');
      err.status = 409;
      throw err;
    }
    await list.update({ status: 'paused' });
    return {
      success: true,
      campaign: serializeCampaign(await list.reload()),
      dispatch: { channel: 'email', ...emailDispatch },
    };
  }
  if (['completed', 'cancelled', 'archived', 'failed'].includes(normalizedStatus)) {
    const err = new Error('Esta cola ya no está en curso y no se puede pausar.');
    err.status = 409;
    throw err;
  }
  if (
    normalizedStatus === 'pause_requested'
    || ((normalizedStatus.startsWith('paused') || list.status === 'paused')
      && !require('./whatsappPaymentQueueRecovery.service').paymentPause(dispatch))
  ) {
    const counters = await refreshListCounters(list.id);
    return {
      success: true,
      already_paused: true,
      campaign: serializeCampaign(list),
      dispatch: getDispatchProgress(list, counters, await getWhatsappAccountQualityForList(list, scope)),
    };
  }
  let cancelledPendingJob = false;
  let runningJob = false;
  if (dispatch.job_id && JobRequest) {
    const dispatchJob = await JobRequest.findByPk(dispatch.job_id, { attributes: ['id', 'status'] });
    runningJob = String(dispatchJob?.status || '').toLowerCase() === 'running';
    if (dispatchJob) {
      const [cancelledCount] = await JobRequest.update(
        {
          status: 'cancelled',
          next_run_at: null,
          error_message: 'Cola pausada manualmente',
        },
        {
          where: {
            id: dispatch.job_id,
            status: { [Op.in]: ['pending', 'queued', 'waiting'] },
          },
        },
      );
      cancelledPendingJob = cancelledCount > 0;
    }
  }
  const waitForRunningJob = runningJob && !cancelledPendingJob;
  const nextDispatch = {
    ...dispatch,
    status: waitForRunningJob ? 'pause_requested' : 'paused',
    cancel_requested: waitForRunningJob,
    stop_action: 'pause',
    paused_at: new Date().toISOString(),
    paused_by: userId || null,
    paused_reason: normalizeText(body.reason) || 'paused_by_user',
  };
  await list.update({
    status: 'paused',
    criteria: mergeCriteria(list, { dispatch: nextDispatch }),
  });
  await MarketingPatientContactEvent.create({
    list_id: list.id,
    event_type: 'mass_campaign_dispatch_pause_requested',
    channel: 'whatsapp',
    payload: {
      user_id: userId || null,
      reason: nextDispatch.paused_reason,
      pending_job_cancelled: cancelledPendingJob,
    },
    occurred_at: new Date(),
  });
  const counters = await refreshListCounters(list.id);
  const reloaded = await MarketingPatientList.findByPk(list.id);
  return {
    success: true,
    campaign: serializeCampaign(reloaded),
    dispatch: getDispatchProgress(reloaded, counters, await getWhatsappAccountQualityForList(reloaded, scope)),
  };
}

async function resumeCampaignDispatch(scope, campaignId, body = {}, actor = null, paymentRecovery = null) {
  const userId = getActorUserId(actor);
  const canReviewEmailQuality = isActorGlobalAdmin(actor);
  const recoveryPolicy = paymentRecovery && require('./whatsappPaymentQueueRecovery.service');
  const recoveryChanged = () => Object.assign(new Error('La pausa de pago o su remitente han cambiado.'), {status:409,code:'payment_pause_changed'});
  const list = await MarketingPatientList.findByPk(campaignId);
  ensureScopeAccess(list, scope);
  await guardReviewCare(scope, list, [], { background: !scope.reviewCareAuthority });
  ensureDispatchableCampaignRecord(list);
  if ((await reconcileDispatchJobState(list)).reconciled) await list.reload();
  const channels = Array.isArray(list.criteria?.channels)
    ? list.criteria.channels
    : normalizeChannels(list.action_mode || list.channel);
  if (paymentRecovery && (!channels.includes('whatsapp') || !recoveryPolicy.paymentPause(getDispatchConfig(list))
    || Number(getDispatchConfig(list).job_id) !== paymentRecovery.jobId)) throw recoveryChanged();
  if (body.channel === 'email' && !channels.includes('email')) {
    throw Object.assign(new Error('La campaña no tiene un envío de email.'), { status: 409 });
  }
  if (body.channel === 'email' || !channels.includes('whatsapp')) {
    const emailDispatch = await marketingEmailDispatchService.resumeDispatch(list, { userId, canReviewQuality: canReviewEmailQuality });
    await refreshResumedCampaignStatus(list, { email: emailDispatch.status }, emailDispatch.status === 'scheduled' ? 'scheduled' : 'sending');
    return {
      success: true,
      campaign: serializeCampaign(await list.reload()),
      dispatch: { channel: 'email', ...emailDispatch },
    };
  }
  const dispatch = getDispatchConfig(list);
  const filter = getDispatchItemFilter(dispatch);
  const manuallyStopped = isManuallyStoppedWhatsapp(dispatch);
  const stoppedRemaining = manuallyStopped && channels.includes('email')
    ? await countDispatchRemainingItems(list.id, filter) : null;
  const resumeEmailOnly = manuallyStopped
    ? stoppedRemaining === 0 && ['paused', 'cancelled', 'failed', 'queued', 'scheduled', 'sending', 'waiting_next_batch', 'awaiting_delivery'].includes(list.email_dispatch?.status)
    : ['completed', 'cancelled', 'archived', 'failed'].includes(String(dispatch.status || '').toLowerCase());
  if (resumeEmailOnly && channels.includes('email')) {
    const emailDispatch = await marketingEmailDispatchService.resumeDispatch(list, { userId, canReviewQuality: canReviewEmailQuality });
    if (!['queued', 'scheduled', 'sending', 'waiting_next_batch', 'awaiting_delivery'].includes(String(emailDispatch.status || '').toLowerCase())) {
      const err = new Error('Esta cola ya no tiene envíos pendientes que reanudar.');
      err.status = 409;
      throw err;
    }
    await refreshResumedCampaignStatus(list, { email: emailDispatch.status }, emailDispatch.status === 'scheduled' ? 'scheduled' : 'sending');
    return {
      success: true,
      campaign: serializeCampaign(await list.reload()),
      dispatch: { channel: 'email', ...emailDispatch },
    };
  }
  const context = normalizeDispatchContext(dispatch.context);
  const welcomeMessage = list.criteria?.welcome_message && typeof list.criteria.welcome_message === 'object'
    ? list.criteria.welcome_message
    : {};
  const dispatchStatus = String(dispatch.status || '').toLowerCase();
  const adminDecision = String(dispatch.admin_resolution?.decision || '').toLowerCase();
  if (
    ['queued', 'sending', 'waiting_next_batch', 'scheduled'].includes(dispatchStatus)
    && dispatch.cancel_requested !== true
  ) {
    let emailDispatch = list.email_dispatch || null;
    if (channels.includes('email') && !emailDispatch?.requires_admin_review
      && ['paused', 'cancelled', 'failed'].includes(String(emailDispatch?.status || ''))) {
      emailDispatch = await marketingEmailDispatchService.resumeDispatch(list, { userId, canReviewQuality: canReviewEmailQuality });
    }
    if (list.criteria?.channel_schedules) await refreshResumedCampaignStatus(list);
    const counters = await getDispatchScopedCounters(list, filter);
    return {
      success: true,
      already_running: true,
      campaign: serializeCampaign(list),
      dispatch: getDispatchProgress(list, counters, await getWhatsappAccountQualityForList(list, scope)),
      email_dispatch: emailDispatch,
    };
  }
  if (['cancelled', 'changes_required'].includes(adminDecision)) {
    const err = new Error(adminDecision === 'cancelled'
      ? 'Clinicaclick ha cancelado esta cola tras revisarla.'
      : 'Esta cola requiere cambios antes de poder reanudarse.');
    err.status = 409;
    err.details = { dispatch_status: dispatchStatus, admin_resolution: dispatch.admin_resolution };
    throw err;
  }
  if (canResumeIdentityConflict(dispatch) && dispatch.requires_admin_review === true && adminDecision !== 'authorized') {
    throw Object.assign(new Error('Esta cola requiere revisión antes de poder volver a enviarse.'), { status: 409 });
  }
  if (['held_meta', 'paused_review', 'awaiting_delivery'].includes(dispatchStatus)) {
    const err = new Error(
      dispatchStatus === 'held_meta'
        ? 'WhatsApp está evaluando la calidad de este envío. La cola continuará cuando Meta resuelva la retención.'
        : dispatchStatus === 'awaiting_delivery'
          ? 'La cola está esperando el estado final de mensajes ya aceptados por WhatsApp.'
          : 'Esta cola requiere revisión antes de poder volver a enviarse.'
    );
    err.status = 409;
    err.details = { dispatch_status: dispatchStatus };
    throw err;
  }
  if (isBlockingQualityPause(dispatch) && !isActorGlobalAdmin(actor)) {
    const err = new Error('No se puede reanudar una campaña pausada por baja calidad. Contacta con soporte.');
    err.status = 403;
    throw err;
  }
  if (!['paused', 'cancelled', 'scheduled', 'sending', 'prepared'].includes(String(list.status || '').toLowerCase())
    && !canResumeIdentityConflict(dispatch)) {
    const err = new Error('Esta campaña no se puede retomar desde su estado actual.');
    err.status = 409;
    throw err;
  }
  const remaining = stoppedRemaining ?? await countDispatchRemainingItems(list.id, filter);
  if (remaining <= 0) {
    const err = new Error('No quedan contactos pendientes de envío.');
    err.status = 409;
    throw err;
  }
  let template = await resolveWhatsappTemplate(
    dispatch.whatsapp_template_id
      || dispatch.template_snapshot?.id
      || (context === 'welcome' ? welcomeMessage.template_id : null)
      || list.criteria?.whatsapp_template_id
      || list.template_snapshot?.id,
    scope
  );
  const clinicId = getClinicIdForList(list, scope);
  const clinicConfig = clinicId
    ? await resolveWhatsappClinicConfigForList(list, clinicId, body)
    : null;
  if (paymentRecovery && (Number(clinicConfig?.originId) !== paymentRecovery.assetId
    || clinicConfig?.phoneNumberId !== paymentRecovery.phoneId)) throw recoveryChanged();
  if (!template || !isWhatsappRoutingConfigAvailable(clinicConfig)) {
    const err = new Error(clinicConfig?.routingUnavailable === true
      ? 'No se puede reanudar la cola porque el WhatsApp secundario configurado no está disponible.'
      : 'No se puede reanudar la cola hasta que la plantilla y la cuenta de WhatsApp estén disponibles.');
    err.status = 409;
    throw err;
  }
  await whatsappAccountHealthService.assertCanSend({
    clinicConfig,
    source: 'marketing_bulk_send_resume_preflight',
  });
  template = await resolveWhatsappTemplateForClinic(template, clinicId, clinicConfig);
  if (!template || String(template.status || '').toUpperCase() !== 'APPROVED') {
    const err = new Error('La plantilla no está aprobada para el número de WhatsApp seleccionado.');
    err.status = 409;
    throw err;
  }
  const deliveryGate = await whatsappDeliveryGovernanceService.getDispatchGate({
    clinicId,
    wabaId: clinicConfig.wabaId,
    phoneNumberId: clinicConfig.phoneNumberId,
    template,
    requestedBatchSize: dispatch.batch_size || DISPATCH_BATCH_SIZE,
    requestedDelayMs: dispatch.delay_ms || DISPATCH_BATCH_DELAY_MS,
  });
  if (!deliveryGate.allowed) {
    const err = new Error(getDeliveryGateBlockedMessage(deliveryGate.reason));
    err.status = 409;
    err.details = { delivery_governance: deliveryGate };
    throw err;
  }
  const dispatchBusinessHours = await resolveDispatchBusinessHoursForList(list, scope, dispatch);
  const resumeSchedules = channelSchedules.resolveSchedules(list.criteria || {}, {}, channels);
  const originalDueAt = parseDate(channelSchedules.scheduledAtFor(resumeSchedules, 'whatsapp', { resume: true }));
  const nextAllowed = getNextBusinessAllowedAt(originalDueAt || new Date(), dispatchBusinessHours);
  const nextRunAt = nextAllowed.getTime() > Date.now() + 1000 ? nextAllowed : null;
  const baseDispatch = {
    ...dispatch,
    business_hours: dispatchBusinessHours,
    status: nextRunAt ? 'scheduled' : 'queued',
    job_id: null,
    cancel_requested: false,
    stop_action: null,
    paused_reason: null,
    last_error: null,
    failed_at: null,
    job_status: null,
    resumed_at: new Date().toISOString(),
    next_allowed_at: nextRunAt ? nextRunAt.toISOString() : null,
    delivery_governance: deliveryGate,
  };
  // Persist the job, queue transition and audit together. A second resume
  // must observe the first job, not create another worker for this queue.
  const committed = await db.sequelize.transaction(async transaction => {
    const fresh = await MarketingPatientList.findByPk(list.id, { transaction, lock: transaction.LOCK.UPDATE });
    ensureScopeAccess(fresh, scope);
    const current = getDispatchConfig(fresh);
    if (['queued', 'sending', 'waiting_next_batch', 'scheduled'].includes(current.status) && !current.cancel_requested) {
      return { alreadyRunning: true, list: fresh };
    }
    if (fresh.status !== list.status || JSON.stringify(fresh.criteria) !== JSON.stringify(list.criteria)) {
      throw Object.assign(new Error('La cola ha cambiado durante la comprobación. Actualiza su estado antes de continuar.'), { status: 409 });
    }
    if (paymentRecovery) {
      const asset = await ClinicMetaAsset.findByPk(paymentRecovery.assetId, {
        attributes: ['id','phoneNumberId','wabaId','whatsappAuthorizationId','isActive','additionalData'], transaction, lock: transaction.LOCK.UPDATE,
      });
      if (!recoveryPolicy.confirmedRecovery(asset, current) || Number(current.job_id) !== paymentRecovery.jobId) throw recoveryChanged();
    }
    const job = await enqueueDispatchJob({ list: fresh, scope, nextRunAt, userId, context, filter, transaction });
    await fresh.update({ status: channelSchedules.campaignStatus(fresh, { whatsapp: baseDispatch.status }, nextRunAt ? 'scheduled' : 'sending'),
      criteria: mergeCriteria(fresh, { dispatch: { ...baseDispatch, job_id: job.id } }),
    }, { transaction });
    await MarketingPatientContactEvent.create({ list_id: list.id, event_type: 'mass_campaign_dispatch_resumed',
      channel: 'whatsapp', payload: { user_id: userId || null, job_id: job.id, remaining,
        ...(paymentRecovery && { reason:'payment_recovered', prior_job_id:paymentRecovery.jobId, sender_origin_id:paymentRecovery.assetId }) }, occurred_at: new Date(),
    }, { transaction });
    return { job, list: fresh };
  });
  if (paymentRecovery) return { success:true, already_running:!!committed.alreadyRunning, job_id:committed.job?.id };
  const primedList = committed.list;
  if (committed.alreadyRunning) {
    if (primedList.criteria?.channel_schedules) await refreshResumedCampaignStatus(primedList);
    const counters = await getDispatchScopedCounters(primedList, filter);
    return { success: true, already_running: true, campaign: serializeCampaign(primedList),
      dispatch: getDispatchProgress(primedList, counters, await getWhatsappAccountQualityForList(primedList, scope)) };
  }
  const job = committed.job;
  let emailDispatch = (primedList || list).email_dispatch || null;
  if (channels.includes('email') && !emailDispatch?.requires_admin_review
    && ['paused', 'cancelled', 'failed'].includes(String(emailDispatch?.status || ''))) {
    emailDispatch = await marketingEmailDispatchService.resumeDispatch(primedList || list, { userId, canReviewQuality: canReviewEmailQuality });
  }
  if ((primedList || list).criteria?.channel_schedules) await refreshResumedCampaignStatus(primedList || list);
  await triggerDispatchJobIfReady(job, nextRunAt);
  const counters = await refreshListCounters(list.id);
  const reloaded = await MarketingPatientList.findByPk(list.id);
  return {
    success: true,
    campaign: serializeCampaign(reloaded),
    dispatch: getDispatchProgress(reloaded, counters, await getWhatsappAccountQualityForList(reloaded, scope)),
    email_dispatch: emailDispatch,
  };
}

async function enqueueAutoDispatchForApprovedTemplate(templateRow, logger = console) {
  const template = templateRow?.get ? templateRow.get({ plain: true }) : templateRow;
  const templateId = Number(template?.id || 0);
  if (!templateId || String(template?.status || '').toUpperCase() !== 'APPROVED') {
    return { queued: 0 };
  }

  const reconciliation = await reconcileBulkSendTemplateCategory(template, logger);

  const rows = await db.sequelize.query(
    `
    SELECT id
    FROM MarketingPatientLists
    WHERE objective_id = :objectiveId
      AND status = 'prepared'
      AND JSON_UNQUOTE(JSON_EXTRACT(criteria, '$.auto_send_when_template_approved')) IN ('true', '1')
      AND CAST(JSON_UNQUOTE(JSON_EXTRACT(criteria, '$.whatsapp_template_id')) AS UNSIGNED) = :templateId
    LIMIT 25
    `,
    {
      replacements: { objectiveId: OBJECTIVE_ID, templateId },
      type: QueryTypes.SELECT,
    }
  );

  let queued = 0;
  for (const row of rows) {
    const list = await MarketingPatientList.findByPk(row.id);
    if (!list) continue;
    const templateUsage = resolveTemplateUsageFromMetaCategory(template, list.criteria?.template_usage || 'promocion');
    const templateCommercial = resolveTemplateCommercialFromMetaCategory(
      template,
      list.criteria?.template_commercial === true || isCommercialTemplateUsage(templateUsage)
    );
    const templateCategory = getTemplateCategory(template) || null;
    const templateSyncedAt = new Date().toISOString();
    const clinicIds = Array.isArray(list.clinic_ids)
      ? list.clinic_ids.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)
      : [];
    const clinicId = Number(list.clinica_id || 0);
    if (clinicId && !clinicIds.includes(clinicId)) clinicIds.push(clinicId);
    const scope = Number(list.grupo_clinica_id || 0)
      ? { scope: 'group', groupId: Number(list.grupo_clinica_id), clinicIds }
      : { scope: 'clinic', clinicIds };

    const dispatch = getDispatchConfig(list);
    await list.update({
      safety_gates: {
        ...(list.safety_gates || {}),
        approved_template: true,
      },
      template_snapshot: buildTemplateSnapshot(template),
      criteria: mergeCriteria(list, {
        template_usage: templateUsage,
        template_commercial: templateCommercial,
        opt_out_text: templateCommercial ? normalizeText(list.criteria?.opt_out_text) : null,
        template_category: templateCategory,
        template_category_source: 'meta_sync',
        template_category_synced_at: templateSyncedAt,
        dispatch: {
          ...dispatch,
          status: 'prepared',
          auto_send_when_template_approved: true,
          template_approved_at: new Date().toISOString(),
          template_category: templateCategory,
          template_category_source: 'meta_sync',
          template_category_synced_at: templateSyncedAt,
        },
      }),
    });

    try {
      await startCampaignDispatch(scope, list.id, { scheduled_at: list.criteria?.scheduled_at || null }, null);
      queued += 1;
    } catch (error) {
      logger.warn?.('[marketing-bulk-sends] No se pudo autoencolar campaña tras aprobar plantilla', {
        list_id: list.id,
        template_id: templateId,
        error: error?.message || error,
      });
    }
  }

  return { queued, reconciled: reconciliation.updated || 0 };
}

function extractProviderError(error) {
  const raw = error?.response?.data?.error || error?.response?.data || error;
  return {
    code: normalizeText(raw?.code || raw?.error_subcode || raw?.type || ''),
    message: normalizeText(raw?.message || raw?.error_data?.details || error?.message || 'whatsapp_send_failed'),
    raw,
  };
}

function canResumeIdentityConflict(dispatch) {
  return dispatch.status === 'failed' && dispatch.job_status === 'failed'
    && dispatch.last_error === 'El teléfono de destino no coincide con la conversación. Revisa la ficha antes de enviar.';
}

async function sendDispatchItem({
  list,
  item,
  template,
  clinic,
  clinicConfig,
  batchIndex,
  messageKind = null,
  dispatchContextOverride = null,
  eventType = 'mass_campaign_message_sent',
  connectionSource = 'mass_campaign_dispatch',
}) {
  await assertReviewRequestCommunicationAllowed({ list, item, templateName: template?.name, channel: 'whatsapp',
    deliveryClinicId: clinicConfig?.clinicId || getClinicIdForList(list) });
  const plainItem = item.get ? item.get({ plain: true }) : item;
  const dispatch = getDispatchConfig(list);
  const dispatchContext = normalizeDispatchContext(dispatchContextOverride || dispatch.context) || 'campaign';
  const templateUsage = resolveTemplateUsageFromMetaCategory(template, list.criteria?.template_usage || 'promocion');
  const templateCommercial = resolveTemplateCommercialFromMetaCategory(template,
    list.criteria?.template_commercial === true || isCommercialTemplateUsage(templateUsage));
  const claimCommercial = dispatchContext === 'campaign' && templateCommercial && !isReviewRequestList(list);
  const params = await buildTemplateParams({ template, item: plainItem, list, clinic });
  const templateComponents = await buildTemplateComponentsForSend({
    template,
    params,
    list,
    item: plainItem,
    clinic,
    clinicId: clinicConfig.clinicId || getClinicIdForList(list),
    groupId: list.group_id || null,
    ownerType: 'review_request',
    ownerId: item.id,
    campaignImage: dispatch.whatsapp_header_image,
    bulkOptOutMode: dispatchContext === 'campaign' && !isReviewRequestList(list) ? 'send' : null,
  });
  const previewText = await renderTemplatePreview({ template, item: plainItem, list, clinic });
  let conversation;
  try {
    conversation = await findCanonicalWhatsappConversation({
      requireExactContact: true,
      clinicId: clinicConfig.clinicId || getClinicIdForList(list),
      contactId: item.phone,
      patientId: item.paciente_id || null,
      createIfMissing: true,
      lastMessageAt: new Date(),
    });
  } catch (error) {
    if (error?.code !== 'whatsapp_contact_identity_conflict') throw error;
    await item.update({
      ...(!claimCommercial ? { status: 'excluded_whatsapp_identity_conflict', selected: false,
        exclusion_reason: 'whatsapp_contact_identity_conflict', reason: error.message } : {}),
      dispatch_status: claimCommercial ? 'skipped' : 'failed',
      failed_at: new Date(),
      last_error_code: error.code,
      last_error_message: error.message,
    });
    return { sent: false, error_code: error.code };
  }
  const appMessageValues = {
    conversation_id: conversation.id,
    sender_id: null,
    direction: 'outbound',
    content: previewText,
    message_type: 'template',
    status: 'pending',
    metadata: {
      kind: dispatchContext === 'welcome' ? 'mass_campaign_welcome_send' : 'mass_campaign_send',
      ...(messageKind ? { kind: messageKind } : {}),
      source: 'marketing_bulk_sends',
      dispatch_context: dispatchContext || 'campaign',
      ...(dispatchContext === 'campaign' && templateCommercial && !isReviewRequestList(list)
        ? {
          whatsapp_lead_capture_policy: whatsappLeadCapturePolicy(dispatch.whatsapp_lead_capture_policy),
          ...(dispatch.capture_whatsapp_info_leads === true ? { capture_whatsapp_info_leads:true } : {}),
          delivery_clinic_id: clinicConfig.clinicId || getClinicIdForList(list),
        } : {}),
      list_id: list.id,
      item_id: item.id,
      objective_id: OBJECTIVE_ID,
      template_usage: templateUsage,
      template_commercial: templateCommercial,
      template_category: template.category || template.catalog?.category || null,
      template_id: template.id,
      meta_template_id: template.meta_template_id || null,
      template_name: template.name,
      template_language: template.language || 'es',
      template_params: params,
      template_components: templateComponents,
      recipient: item.phone,
      phoneNumberId: clinicConfig.phoneNumberId || null,
      phoneId: clinicConfig.phoneNumberId || null,
      wabaId: clinicConfig.wabaId || null,
      sender_origin_id: clinicConfig.originId || null,
      batch_index: batchIndex,
      whatsapp_channel_role: resolveWhatsappChannelRole(clinicConfig),
    },
    sent_at: null,
  };
  const appMessage = claimCommercial ? await db.sequelize.transaction(async transaction => {
    const currentList = await MarketingPatientList.findByPk(list.id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!currentList || whatsappCampaignStopped(currentList)) return null;
    const current = await MarketingPatientListItem.findByPk(item.id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!current || Number(current.list_id) !== Number(list.id) || !current.selected || current.status !== 'ready'
      || current.dispatch_status === 'skipped' || whatsappAudience.alreadyProcessed(current)) return null;
    const message = await Message.create(appMessageValues, { transaction });
    await current.update({ app_message_id: message.id, conversation_id: conversation.id, dispatch_status: 'queued',
      send_batch_index: batchIndex, last_error_code: 'whatsapp_dispatch_claimed' }, { transaction });
    return message;
  }) : await Message.create(appMessageValues);
  if (!appMessage) return { sent: false, deferred: true };
  emitQuickChatMessageCreated(conversation, appMessage);

  try {
    await assertReviewRequestCommunicationAllowed({ list, item, conversation, templateName: template?.name, channel: 'whatsapp' });
    const response = await whatsappService.sendMessage({
      to: item.phone,
      useTemplate: true,
      templateName: template.name,
      templateLanguage: template.language || 'es',
      templateParams: params,
      templateComponents,
      clinicConfig,
      healthContext: { source: 'marketing_bulk_sends', messageId: appMessage.id },
    });
    const immediate = await whatsappDeliveryGovernanceService.recordImmediateSendResponse({
      response,
      clinicId: clinicConfig.clinicId || getClinicIdForList(list),
      wabaId: clinicConfig.wabaId,
      phoneNumberId: clinicConfig.phoneNumberId,
      template,
      listId: list.id,
      itemId: item.id,
      messageId: appMessage.id,
    }).catch((governanceError) => {
      console.warn('[marketing-bulk-sends] No se pudo registrar la aceptación inmediata', {
        list_id: list.id,
        item_id: item.id,
        error: governanceError?.message || governanceError,
      });
      const status = normalizeText(response?.messages?.[0]?.message_status || 'accepted').toLowerCase();
      return {
        status,
        held: status === 'held_for_quality_assessment',
        providerMessageId: response?.messages?.[0]?.id || null,
      };
    });
    const providerMessageId = immediate.providerMessageId;
    await appMessage.update({
      status: 'pending',
      metadata: {
        ...(appMessage.metadata || {}),
        wa_response: response || null,
        wamid: providerMessageId,
        provider_acceptance_status: immediate.status,
        provider_acceptance_at: new Date().toISOString(),
      },
      sent_at: null,
    });
    emitQuickChatMessageUpdated(conversation, appMessage);
    await item.update({
      dispatch_status: immediate.held ? 'held_quality' : 'accepted',
      provider_message_id: providerMessageId,
      app_message_id: appMessage.id,
      conversation_id: conversation.id,
      send_batch_index: batchIndex,
      sent_at: null,
      failed_at: null,
      last_error_code: null,
      last_error_message: null,
    });
    await conversation.update({ last_message_at: new Date() });
    await MarketingPatientContactEvent.create({
      list_id: list.id,
      item_id: item.id,
      paciente_id: item.paciente_id || null,
      event_type: immediate.held
        ? `${String(eventType || 'mass_campaign_message_sent').replace(/_sent$/, '')}_held`
        : `${String(eventType || 'mass_campaign_message_sent').replace(/_sent$/, '')}_accepted`,
      channel: 'whatsapp',
      payload: {
        provider_message_id: providerMessageId,
        app_message_id: appMessage.id,
        conversation_id: conversation.id,
        batch_index: batchIndex,
        provider_acceptance_status: immediate.status,
      },
      occurred_at: new Date(),
    });
    return {
      sent: true,
      held: immediate.held,
      acceptance_status: immediate.status,
      app_message_id: appMessage.id,
      message_id: appMessage.id,
      provider_message_id: providerMessageId,
      conversation_id: conversation.id,
      sent_at: null,
      template_id: template.id,
      template_name: template.name,
    };
  } catch (error) {
    const providerError = extractProviderError(error);
    if (require('../lib/whatsapp-dispatch-wait').deferred(error)) {
      await item.update({ dispatch_status: 'queued', app_message_id: appMessage.id, conversation_id: conversation.id,
        send_batch_index: batchIndex, failed_at: null, last_error_code: 'dispatch_wait',
        last_error_message: 'En espera de transporte; no aceptado por Meta todavia.' });
      // Existing batches already wait for their in-flight items; the native
      // message job owns retry/reconciliation, never a new campaign Message.
      return { sent: false, deferred: true, app_message_id: appMessage.id, error: null };
    }
    await appMessage.update({
      status: 'failed',
      metadata: {
        ...(appMessage.metadata || {}),
        error: providerError.raw || providerError.message,
      },
    });
    emitQuickChatMessageUpdated(conversation, appMessage);
    await item.update({
      dispatch_status: claimCommercial && whatsappAudience.labels[error?.code] ? 'skipped' : 'failed',
      app_message_id: appMessage.id,
      conversation_id: conversation.id,
      send_batch_index: batchIndex,
      failed_at: new Date(),
      last_error_code: providerError.code || null,
      last_error_message: providerError.message,
    });
    await MarketingPatientContactEvent.create({
      list_id: list.id,
      item_id: item.id,
      paciente_id: item.paciente_id || null,
      event_type: eventType === 'mass_campaign_message_sent' ? 'mass_campaign_message_failed' : `${eventType}_failed`,
      channel: 'whatsapp',
      payload: {
        app_message_id: appMessage.id,
        conversation_id: conversation.id,
        batch_index: batchIndex,
        error_code: providerError.code || null,
        error_message: providerError.message,
      },
      occurred_at: new Date(),
    });
    await whatsappConnectionStatusService.markDisconnectedAfterProviderError({
      error: providerError.raw || providerError,
      clinicId: clinicConfig.clinicId || getClinicIdForList(list),
      phoneId: clinicConfig.phoneNumberId || null,
      wabaId: clinicConfig.wabaId || null,
      messageId: appMessage.id,
      recipient: item.phone,
      source: connectionSource,
    }).catch(() => null);
    await whatsappPaymentStatusService.markMissingPaymentFromProviderError({
      error: providerError.raw || error,
      clinicId: clinicConfig.clinicId || getClinicIdForList(list),
      phoneId: clinicConfig.phoneNumberId || null,
      wabaId: clinicConfig.wabaId || null,
      messageId: appMessage.id,
      source: connectionSource,
    }).catch(() => null);
    return { sent: false, error: providerError };
  }
}

async function runDispatchJob(payload = {}, jobRequest = null) {
  const listId = Number(payload.list_id || payload.listId || 0);
  if (!Number.isInteger(listId) || listId <= 0) {
    throw new Error('marketing_bulk_send_dispatch requires payload.list_id');
  }
  const scope = payload.scope || {};
  const list = await MarketingPatientList.findByPk(listId);
  if (!list || list.objective_id !== OBJECTIVE_ID || String(list.status || '').toLowerCase() === 'archived') {
    return { status: 'completed', result: { skipped: true, reason: 'list_not_found_or_archived', list_id: listId } };
  }
  const rawDispatch = getDispatchConfig(list);
  const dispatchBusinessHours = await resolveDispatchBusinessHoursForList(list, scope, rawDispatch);
  const dispatch = {
    ...rawDispatch,
    business_hours: dispatchBusinessHours,
  };
  const payloadFilter = payload.filter && typeof payload.filter === 'object' && normalizeText(payload.filter.import_batch_id)
    ? payload.filter
    : null;
  const filter = payloadFilter || getDispatchItemFilter(dispatch);
  const context = normalizeDispatchContext(payload.context || dispatch.context) || 'campaign';
  if (!dispatch.cancel_requested && whatsappCampaignStopped(list)) {
    return { status: 'completed', result: { skipped: true, reason: 'dispatch_paused', list_id: list.id } };
  }
  if (dispatch.cancel_requested === true) {
    const pausedByUser = String(dispatch.stop_action || '').toLowerCase() === 'pause';
    await list.update({
      status: 'paused',
      criteria: mergeCriteria(list, {
        dispatch: {
          ...dispatch,
          status: pausedByUser ? 'paused' : 'cancelled',
          paused_reason: pausedByUser ? 'paused_by_user' : 'cancelled_by_user',
          stopped_at: new Date().toISOString(),
        },
      }),
    });
    return {
      status: 'completed',
      result: {
        cancelled: !pausedByUser,
        paused: pausedByUser,
        list_id: list.id,
      },
    };
  }
  if (!isWithinBusinessHours(new Date(), dispatch.business_hours)) {
    const nextAllowed = getNextBusinessAllowedAt(new Date(), dispatch.business_hours);
    await list.update({
      status: 'scheduled',
      criteria: mergeCriteria(list, {
        dispatch: {
          ...dispatch,
          status: 'scheduled',
          next_allowed_at: nextAllowed.toISOString(),
          paused_reason: 'outside_business_hours',
        },
      }),
    });
    return {
      status: 'waiting',
      nextRunAt: nextAllowed,
      nextAllowedAt: nextAllowed,
      result: { waiting: true, reason: 'outside_business_hours', list_id: list.id },
    };
  }

  const countersBefore = await getDispatchScopedCounters(list, filter);
  const sentBefore = Number(countersBefore.sent || 0);
  const optOutCount = await getWhatsappQualityOptOuts(list, filter, countersBefore);
  const readRate = sentBefore > 0 ? Number(countersBefore.read || 0) / sentBefore : 1;
  const optOutRate = sentBefore > 0 ? optOutCount / sentBefore : 0;
  const batchSize = Number(dispatch.batch_size || DISPATCH_BATCH_SIZE) || DISPATCH_BATCH_SIZE;
  const batchDelayMs = Number(dispatch.delay_ms || DISPATCH_BATCH_DELAY_MS) || DISPATCH_BATCH_DELAY_MS;
  const globalQuality=await require('./whatsappQueueQuality.service').current().read();
  const maxOptOutRate=globalQuality.max_opt_out_rate;
  const qualityDecision = require('../lib/marketing-quality-policy').evaluate({
    list, dispatch, sent: sentBefore, optOut: optOutCount, batchSize, maxOptOutRate,
    earlyWindow: globalQuality.early_window, earlyLimit: globalQuality.early_limit,
  });
  const earlyWarmupOptOut=qualityDecision.reason==='early_warmup_opt_out';
  if (qualityDecision.paused) {
    await list.update({
      status: 'paused',
      criteria: mergeCriteria(list, {
        dispatch: {
          ...dispatch,
          status: 'paused_quality',
          paused_reason: earlyWarmupOptOut ? 'early_warmup_opt_out' : 'opt_out_rate_high',
          paused_at: new Date().toISOString(),
          requires_admin_review: true,
          resume_automatically: false,
          quality_snapshot: { sent: sentBefore, read_rate: readRate, opt_out_rate: optOutRate },
          quality_warning: null,
          max_opt_out_rate:maxOptOutRate,quality_policy_revision:globalQuality.revision,
          quality_exception:null,admin_resolution:null,
        },
      }),
    });
    return {
      status: 'completed',
      result: {
        paused: true,
        reason: earlyWarmupOptOut ? 'early_warmup_opt_out' : 'opt_out_rate_high',
        list_id: list.id,
      },
    };
  }

  const accountQuality = await getWhatsappAccountQualityForList(list, scope);
  const welcomeMessage = list.criteria?.welcome_message && typeof list.criteria.welcome_message === 'object'
    ? list.criteria.welcome_message
    : {};
  let template = await resolveWhatsappTemplate(
    dispatch.whatsapp_template_id
      || dispatch.template_snapshot?.id
      || (context === 'welcome' ? welcomeMessage.template_id : null)
      || list.criteria?.whatsapp_template_id
      || list.template_snapshot?.id,
    scope
  );
  if (!template || String(template.status || '').toUpperCase() !== 'APPROVED') {
    await list.update({
      status: 'paused',
      criteria: mergeCriteria(list, {
        dispatch: {
          ...dispatch,
          status: 'paused_template',
          paused_reason: 'template_not_approved',
          paused_at: new Date().toISOString(),
        },
      }),
    });
    return { status: 'completed', result: { paused: true, reason: 'template_not_approved', list_id: list.id } };
  }
  const clinicId = getClinicIdForList(list, scope);
  const clinic = await loadClinicForTemplateVariables(clinicId);
  const clinicConfig = clinicId
    ? await resolveWhatsappClinicConfigForList(list, clinicId)
    : null;
  if (!isWhatsappRoutingConfigAvailable(clinicConfig)) {
    const pausedReason = clinicConfig?.routingUnavailable === true
      ? 'whatsapp_secondary_unavailable'
      : 'whatsapp_config_missing';
    await list.update({
      status: 'paused',
      criteria: mergeCriteria(list, {
        dispatch: {
          ...dispatch,
          status: 'paused_config',
          paused_reason: pausedReason,
          paused_at: new Date().toISOString(),
        },
      }),
    });
    return { status: 'completed', result: { paused: true, reason: pausedReason, list_id: list.id } };
  }
  clinicConfig.clinicId = clinicId;
  template = await resolveWhatsappTemplateForClinic(template, clinicId, clinicConfig);
  if (!template || String(template.status || '').toUpperCase() !== 'APPROVED') {
    await list.update({
      status: 'paused',
      criteria: mergeCriteria(list, {
        dispatch: {
          ...dispatch,
          status: 'paused_template',
          paused_reason: 'template_not_approved_for_sender',
          paused_at: new Date().toISOString(),
        },
      }),
    });
    return { status: 'completed', result: { paused: true, reason: 'template_not_approved_for_sender', list_id: list.id } };
  }
  try {
    await whatsappAccountHealthService.assertCanSend({
      clinicConfig,
      source: 'marketing_bulk_send_worker_preflight',
      jobId: jobRequest?.id || dispatch.job_id || null,
    });
  } catch (error) {
    await db.sequelize.transaction(async transaction => {
      const current = await MarketingPatientList.findByPk(list.id, { transaction, lock: transaction.LOCK.UPDATE });
      if (!current) return;
      const latest = getDispatchConfig(current);
      if (latest.stop_action || latest.cancel_requested || !['queued', 'scheduled', 'sending', 'waiting_next_batch'].includes(latest.status)
        || Number(latest.job_id) !== Number(jobRequest?.id || dispatch.job_id)) return;
      await current.update({
        status: 'paused',
        criteria: mergeCriteria(current, { dispatch: {
          ...latest,
          status: 'paused_config',
          paused_reason: error?.health?.reason_code || 'whatsapp_sender_health_blocked',
          payment_pause_origin_id: clinicConfig.originId || null,
          payment_pause_phone_id: clinicConfig.phoneNumberId || null,
          paused_at: new Date().toISOString(),
        } }),
      }, { transaction });
    });
    return {
      status: 'completed',
      result: { paused: true, reason: error?.health?.reason_code || 'whatsapp_sender_health_blocked', list_id: list.id },
    };
  }

  const commercial = context === 'campaign' && usesCommercialWhatsappAudience(list, template);
  const pacing = require('../lib/whatsapp-campaign-pacing-approval');
  const approval = commercial && list.scope_type === 'clinic' && Number(list.clinica_id) === Number(clinicId)
    ? pacing.readApproval() : null;
  const pacingScope = { listId: Number(list.id), clinicId: Number(clinicId),
    phoneNumberId: String(clinicConfig.phoneNumberId), templateId: Number(template.id) };
  let pacingApproval = null;
  let reservedBefore = 0;
  const countReserved = () => MarketingPatientListItem.count({ where: { list_id: list.id, [Op.or]: [
    { provider_message_id: { [Op.ne]: null } },
    { dispatch_status: 'queued', app_message_id: { [Op.ne]: null } },
  ] } });
  if (pacing.limitsFor(approval, { ...pacingScope, accepted: 0 })
    && !await MarketingPatientListItem.count({ where: { list_id: list.id, selected: true, status: 'ready',
      clinica_id: { [Op.ne]: Number(clinicId) } } })) {
    reservedBefore = await countReserved();
    pacingApproval = pacing.limitsFor(approval, { ...pacingScope, accepted: reservedBefore });
  }
  const deliveryGate = await whatsappDeliveryGovernanceService.getDispatchGate({
    clinicId,
    wabaId: clinicConfig.wabaId,
    phoneNumberId: clinicConfig.phoneNumberId,
    template,
    requestedBatchSize: batchSize,
    requestedDelayMs: batchDelayMs,
    pacingApproval,
  });
  if (!deliveryGate.allowed) {
    const gateStatus = deliveryGate.reason === 'portfolio_capacity_reached'
      ? 'paused_limit'
      : deliveryGate.reason === 'template_quality_assessment'
        ? 'held_meta'
        : deliveryGate.reason === 'template_quality_red'
          ? 'paused_quality'
          : 'paused_template';
    await list.update({
      status: 'paused',
      criteria: mergeCriteria(list, {
        dispatch: {
          ...dispatch,
          status: gateStatus,
          paused_reason: deliveryGate.reason,
          paused_at: new Date().toISOString(),
          next_allowed_at: null,
          delivery_governance: deliveryGate,
          resume_automatically: gateStatus === 'held_meta',
        },
      }),
    });
    return { status: 'completed', result: { paused: true, reason: deliveryGate.reason, list_id: list.id } };
  }

  let batchLimit = Math.min(Math.max(1, Number(deliveryGate.effective_batch_size || batchSize)),
    qualityDecision.initial_remaining || Infinity);
  if (commercial && qualityDecision.initial_remaining && !filter) {
    const inFlight = await MarketingPatientListItem.count({ where: {
      list_id: list.id, dispatch_status: { [Op.in]: ['queued', 'accepted', 'held_quality'] },
      app_message_id: { [Op.ne]: null }, sent_at: null,
    } });
    batchLimit = Math.min(batchLimit, qualityDecision.initial_remaining - inFlight);
    if (batchLimit <= 0) {
      const next = getNextBusinessAllowedAt(new Date(Date.now() + batchDelayMs), dispatch.business_hours);
      return { status: 'waiting', nextRunAt: next, nextAllowedAt: next,
        result: { list_id: list.id, waiting_for_initial_sample: true } };
    }
  }
  let batch;
  if (commercial) {
    const rows = await MarketingPatientListItem.findAll({ where: { list_id: list.id }, attributes: WHATSAPP_AUDIENCE_COLUMNS,
      order: [['id', 'ASC']], raw: true });
    // Evaluate the whole frozen audience so an earlier lot, a duplicate, or a
    // shared phone outside this batch cannot reopen a destination.
    const audience = await assessCampaignWhatsapp(list, rows, scope);
    const pending = rows.filter(row => row.selected && row.status === 'ready' && !whatsappAudience.alreadyProcessed(row)
      && row.dispatch_status !== 'skipped' && itemMatchesDispatchFilter(row, filter));
    const exclusions = new Map();
    for (const row of pending) {
      const reason = audience.reasons.get(Number(row.id));
      if (!reason) continue;
      if (!exclusions.has(reason)) exclusions.set(reason, []);
      exclusions.get(reason).push(row.id);
    }
    for (const [reason, ids] of exclusions) {
      await MarketingPatientListItem.update({ dispatch_status: 'skipped', last_error_code: reason,
        last_error_message: whatsappAudience.labels[reason] || 'Destinatario excluido de WhatsApp.' }, {
        where: { list_id: list.id, id: { [Op.in]: ids }, app_message_id: null,
          [Op.or]: [{ dispatch_status: null }, { dispatch_status: 'pending' }] },
      });
    }
    batch = await MarketingPatientListItem.findAll({ where: { list_id: list.id,
      id: { [Op.in]: pending.filter(row => !audience.reasons.has(Number(row.id))).slice(0, batchLimit).map(row => row.id) } },
      order: [['id', 'ASC']] });
  } else {
    batch = await findDispatchCandidateBatch(list.id, filter, batchLimit, isReviewRequestList(list));
  }

  const beforeBatch = await MarketingPatientList.findByPk(list.id);
  if (!beforeBatch || whatsappCampaignStopped(beforeBatch)) {
    return { status: 'completed', result: { skipped: true, reason: 'dispatch_paused', list_id: list.id } };
  }
  if (!batch.length) {
    if (commercial) await MarketingPatientListItem.update({ dispatch_status: 'failed', failed_at: new Date(),
      last_error_code: 'whatsapp_dispatch_unconfirmed', last_error_message: 'El envío no se pudo confirmar. Se conserva el intento para evitar duplicados.' }, {
      where: { list_id: list.id, dispatch_status: 'queued', last_error_code: 'whatsapp_dispatch_claimed',
        provider_message_id: null, updated_at: { [Op.lt]: new Date(Date.now() - 15 * 60 * 1000) } },
    });
    const transportPending = await MarketingPatientListItem.count({ where: { list_id: list.id, dispatch_status: 'queued' } });
    if (transportPending) return { status: 'waiting', nextAllowedAt: new Date(Date.now() + 60000),
      result: { list_id: list.id, waiting_transport: transportPending, provider_accepted: false } };
    await refreshListCounters(list.id);
    const finalCounters = await getDispatchScopedCounters(list, filter);
    const completedAt = new Date();
    const acceptedPending = await MarketingPatientListItem.count({
      where: { list_id: list.id, dispatch_status: 'accepted' },
    });
    const heldPending = await MarketingPatientListItem.count({
      where: { list_id: list.id, dispatch_status: 'held_quality' },
    });
    if (acceptedPending > 0 || heldPending > 0) {
      const nextStatus = heldPending > 0 ? 'held_meta' : 'awaiting_delivery';
      await list.update({
        status: heldPending > 0 ? 'paused' : 'sending',
        criteria: mergeCriteria(list, {
          dispatch: {
            ...dispatch,
            status: nextStatus,
            awaiting_delivery: acceptedPending + heldPending,
            paused_reason: heldPending > 0 ? 'template_quality_assessment' : dispatch.paused_reason || null,
            paused_at: heldPending > 0 ? (dispatch.paused_at || completedAt.toISOString()) : dispatch.paused_at || null,
            next_allowed_at: null,
            resume_automatically: heldPending > 0,
          },
        }),
      });
      return {
        status: 'completed',
        result: {
          completed: false,
          held: heldPending > 0,
          awaiting_delivery: acceptedPending + heldPending,
          list_id: list.id,
          counters: finalCounters,
        },
      };
    }
    const followUpCounters = context === 'review_request'
      ? await getReviewDispatchFollowUpCounters(list, filter)
      : null;
    await list.update({
      status: await completedWhatsappCampaignStatus(list),
      last_sent_at: completedAt,
      criteria: mergeCriteria(list, {
        dispatch: buildDispatchCompletedPatch(dispatch, followUpCounters, completedAt),
      }),
    });
    return { status: 'completed', result: { completed: true, list_id: list.id, counters: finalCounters } };
  }

  await list.update({
    status: 'sending',
    criteria: mergeCriteria(list, {
      dispatch: {
        ...dispatch,
        status: 'sending',
        job_id: jobRequest?.id || dispatch.job_id || null,
        last_batch_started_at: new Date().toISOString(),
        next_allowed_at: null,
        account_quality: accountQuality,
        delivery_governance: deliveryGate,
        quality_warning: qualityDecision.warning,
      },
    }),
  });

  if (!commercial) await revalidateDispatchExclusions(list, batch, scope, template);
  const freshBatch = await MarketingPatientListItem.findAll({
    where: {
      id: { [Op.in]: batch.map((item) => item.id) },
      status: 'ready',
      selected: true,
      [Op.or]: [{ dispatch_status: null }, { dispatch_status: 'pending' }],
    },
    order: [['id', 'ASC']],
  });
  const freshById = new Map(freshBatch.map(item => [Number(item.id),item]));
  const filteredFreshBatch = batch.map(item => freshById.get(Number(item.id))).filter(item => item && itemMatchesDispatchFilter(item,filter));

  const batchIndex = Number(dispatch.last_batch_index || 0) + 1;
  let sent = 0;
  let failed = 0;
  let attempted = 0;
  let heldByMeta = false;
  const approvedUntil = deliveryGate.pacing_approval ? Date.parse(deliveryGate.pacing_approval.expires_at) : null;
  for (const item of filteredFreshBatch) {
    if (approvedUntil !== null && Date.now() >= approvedUntil) break;
    if (list.criteria?.whatsapp_dispatch_window && !isWithinBusinessHours(new Date(), dispatch.business_hours)) break;
    const currentList = await MarketingPatientList.findByPk(list.id);
    if (!currentList || whatsappCampaignStopped(currentList)) {
      break;
    }
    attempted += 1;
    const plainItem = item.get ? item.get({ plain: true }) : item;
    const itemClinicId = Number(plainItem.clinica_id || clinicId || 0) || null;
    let itemClinic = clinic;
    let itemClinicConfig = clinicConfig;
    let itemTemplate = template;
    if (itemClinicId && itemClinicId !== Number(clinicId || 0)) {
      itemClinic = await loadClinicForTemplateVariables(itemClinicId);
      itemClinicConfig = await resolveWhatsappClinicConfigForList(list, itemClinicId).catch(() => null);
      if (itemClinicConfig) itemClinicConfig.clinicId = itemClinicId;
      itemTemplate = await resolveWhatsappTemplateForClinic(template, itemClinicId, itemClinicConfig);
    }
    if (!isWhatsappRoutingConfigAvailable(itemClinicConfig)) {
      const unavailableSecondary = itemClinicConfig?.routingUnavailable === true;
      failed += 1;
      await item.update({
        dispatch_status: 'failed',
        failed_at: new Date(),
        last_error_code: unavailableSecondary ? 'whatsapp_secondary_unavailable' : 'whatsapp_config_missing',
        last_error_message: unavailableSecondary
          ? 'El WhatsApp secundario configurado para este envío no está disponible.'
          : 'La clínica del contacto no tiene WhatsApp conectado.',
      });
      continue;
    }
    if (!itemTemplate || String(itemTemplate.status || '').toUpperCase() !== 'APPROVED') {
      failed += 1;
      await item.update({
        dispatch_status: 'failed',
        failed_at: new Date(),
        last_error_code: 'template_not_approved_for_clinic',
        last_error_message: 'No hay plantilla WhatsApp aprobada compatible con la clínica del contacto.',
      });
      continue;
    }
    if ((!context || context === 'campaign') && !isReviewRequestList(list)
      && templateHasImageHeader(itemTemplate) !== !!dispatch.whatsapp_header_image) {
      failed += 1;
      await item.update({
        dispatch_status: 'failed',
        failed_at: new Date(),
        last_error_code: 'whatsapp_campaign_image_mismatch',
        last_error_message: 'La plantilla de esta clínica no coincide con la cabecera preparada.',
      });
      continue;
    }
    const missingVariables = buildMissingVariablesSummary({ template: itemTemplate, items: [plainItem], list, clinic: itemClinic });
    if (missingVariables.length) {
      const message = formatMissingVariablesMessage(missingVariables);
      await item.update(commercial ? { dispatch_status: 'skipped', last_error_code: 'variables_faltantes', last_error_message: message }
        : { status: 'excluded_missing_variables', exclusion_reason: 'variables_faltantes', selected: false, reason: message,
          missing_variables: missingVariables });
      continue;
    }
    const result = await require('../lib/whatsapp-recipient-dispatch').isolateRecipient(item, () =>
      sendDispatchItem({ list, item, template:itemTemplate, clinic:itemClinic, clinicConfig:itemClinicConfig, batchIndex }));
    if (result.sent) sent += 1;
    else if (!result.deferred && !result.skipped) failed += 1;
    if (result.held) {
      heldByMeta = true;
      break;
    }
  }

  const stoppedList = await MarketingPatientList.findByPk(list.id);
  const stoppedDispatch = getDispatchConfig(stoppedList);
  if (stoppedList && whatsappCampaignStopped(stoppedList) && !stoppedDispatch.cancel_requested) {
    return { status: 'completed', result: { skipped: true, reason: 'dispatch_paused', list_id: list.id } };
  }
  if (stoppedDispatch.cancel_requested === true) {
    const pausedByUser = String(stoppedDispatch.stop_action || '').toLowerCase() === 'pause';
    await stoppedList.update({
      status: 'paused',
      criteria: mergeCriteria(stoppedList, {
        dispatch: {
          ...stoppedDispatch,
          status: pausedByUser ? 'paused' : 'cancelled',
          paused_reason: pausedByUser ? 'paused_by_user' : 'cancelled_by_user',
          stopped_at: new Date().toISOString(),
        },
      }),
    });
    return {
      status: 'completed',
      result: {
        cancelled: !pausedByUser,
        paused: pausedByUser,
        list_id: list.id,
      },
    };
  }

  await refreshListCounters(list.id);
  const countersAfter = await getDispatchScopedCounters(list, filter);
  await MarketingPatientContactEvent.create({
    list_id: list.id,
    event_type: 'mass_campaign_batch_processed',
    channel: 'whatsapp',
    payload: {
      batch_index: batchIndex,
      attempted,
      sent,
      failed,
      counters: countersAfter,
      context,
      filter,
    },
    occurred_at: new Date(),
  });

  if (heldByMeta) {
    await list.reload();
    return {
      status: 'completed',
      result: {
        paused: true,
        reason: 'template_quality_assessment',
        list_id: list.id,
        counters: countersAfter,
      },
    };
  }

  const remaining = await countDispatchRemainingItems(list.id, filter);
  if (remaining <= 0) {
    const transportPending = await MarketingPatientListItem.count({ where: { list_id: list.id, dispatch_status: 'queued' } });
    if (transportPending) return { status: 'waiting', nextAllowedAt: new Date(Date.now() + 60000),
      result: { list_id: list.id, waiting_transport: transportPending, provider_accepted: false } };
    const completedAt = new Date();
    const awaitingDelivery = await MarketingPatientListItem.count({
      where: {
        list_id: list.id,
        dispatch_status: { [Op.in]: ['accepted', 'held_quality'] },
      },
    });
    if (awaitingDelivery > 0) {
      await list.update({
        status: heldByMeta ? 'paused' : 'sending',
        criteria: mergeCriteria(list, {
          dispatch: {
            ...getDispatchConfig(list),
            status: heldByMeta ? 'held_meta' : 'awaiting_delivery',
            awaiting_delivery: awaitingDelivery,
            last_batch_index: batchIndex,
            last_batch_completed_at: completedAt.toISOString(),
            next_allowed_at: null,
          },
        }),
      });
      return {
        status: 'completed',
        result: {
          awaiting_delivery: awaitingDelivery,
          held: heldByMeta,
          list_id: list.id,
          counters: countersAfter,
        },
      };
    }
    const followUpCounters = context === 'review_request'
      ? await getReviewDispatchFollowUpCounters(list, filter)
      : null;
    await list.update({
      status: await completedWhatsappCampaignStatus(list),
      last_sent_at: completedAt,
      criteria: mergeCriteria(list, {
        dispatch: buildDispatchCompletedPatch({
          ...getDispatchConfig(list),
          last_batch_index: batchIndex,
        }, followUpCounters, completedAt),
      }),
    });
    return { status: 'completed', result: { completed: true, list_id: list.id, counters: countersAfter } };
  }

  let nextDelay = Number(deliveryGate.effective_delay_ms || batchDelayMs);
  if (approvedUntil !== null && (Date.now() + nextDelay >= approvedUntil
    || (reservedBefore + attempted >= pacingApproval.acceptedTarget && await countReserved() >= pacingApproval.acceptedTarget))) {
    nextDelay = batchDelayMs;
  }
  const nextAllowed = getNextBusinessAllowedAt(new Date(Date.now() + nextDelay), dispatch.business_hours);
  await list.update({
    status: 'sending',
    criteria: mergeCriteria(list, {
      dispatch: {
        ...getDispatchConfig(list),
        status: 'waiting_next_batch',
        last_batch_index: batchIndex,
        last_batch_completed_at: new Date().toISOString(),
        next_allowed_at: nextAllowed.toISOString(),
      },
    }),
  });
  return {
    status: 'waiting',
    nextRunAt: nextAllowed,
    nextAllowedAt: nextAllowed,
    result: {
      waiting: true,
      reason: 'batch_delay',
      list_id: list.id,
      batch_index: batchIndex,
      remaining,
      counters: countersAfter,
    },
  };
}

async function materializeMessageStatusFromWebhook({ message, status, mappedStatus }) {
  const metadata = message?.metadata || {};
  if (metadata.source !== 'marketing_bulk_sends') return { applied: false, reason: 'not_bulk_send' };
  if (isBulkSendTestMessage(message)) return { applied: false, reason: 'test_send_isolated' };
  const listId = Number(metadata.list_id || 0);
  const itemId = Number(metadata.item_id || 0);
  if (!listId || !itemId) return { applied: false, reason: 'missing_ids' };
  const item = await MarketingPatientListItem.findOne({ where: { id: itemId, list_id: listId } });
  if (!item) return { applied: false, reason: 'item_not_found' };
  const eventAt = parseWhatsappTimestamp(status?.timestamp, new Date());
  const patch = {
    provider_message_id: metadata.wamid || status?.id || item.provider_message_id || null,
    app_message_id: message.id || item.app_message_id || null,
  };
  if (mappedStatus === 'sent') {
    patch.dispatch_status = 'sent';
    patch.sent_at = item.sent_at || eventAt;
  } else if (mappedStatus === 'delivered') {
    patch.dispatch_status = 'delivered';
    patch.sent_at = item.sent_at || eventAt;
    patch.delivered_at = item.delivered_at || eventAt;
  } else if (mappedStatus === 'read') {
    patch.dispatch_status = 'read';
    patch.sent_at = item.sent_at || eventAt;
    patch.delivered_at = item.delivered_at || eventAt;
    patch.read_at = item.read_at || eventAt;
  } else if (mappedStatus === 'failed') {
    const error = Array.isArray(status?.errors) ? status.errors[0] : null;
    patch.dispatch_status = 'failed';
    patch.failed_at = item.failed_at || eventAt;
    patch.last_error_code = normalizeText(error?.code || error?.error_subcode || '') || item.last_error_code || null;
    patch.last_error_message = normalizeText(error?.message || error?.error_data?.details || '') || item.last_error_message || null;
  }
  await item.update(patch);
  await MarketingPatientContactEvent.create({
    list_id: listId,
    item_id: itemId,
    paciente_id: item.paciente_id || null,
    event_type: `mass_campaign_message_${mappedStatus}`,
    channel: 'whatsapp',
    payload: {
      provider_message_id: patch.provider_message_id || null,
      app_message_id: patch.app_message_id || null,
      raw_status: status || null,
    },
    occurred_at: eventAt,
  });
  const list = await MarketingPatientList.findByPk(listId);
  if (shouldScheduleReviewReminder({ message, list, mappedStatus })) {
    await enqueueReviewReminderJob({
      list,
      item,
      sentAt: patch.sent_at || eventAt,
      triggerMessageId: message.id,
    }).catch((error) => {
      console.warn('[marketing-bulk-sends] No se pudo programar recordatorio tras confirmar envío', {
        list_id: listId,
        item_id: itemId,
        error: error?.message || error,
      });
    });
  }
  await refreshListCounters(listId);
  if (list) {
    const dispatch = getDispatchConfig(list);
    if (String(dispatch.status || '').toLowerCase() === 'awaiting_delivery') {
      const awaitingDelivery = await MarketingPatientListItem.count({
        where: {
          list_id: listId,
          dispatch_status: { [Op.in]: ['accepted', 'held_quality'] },
        },
      });
      if (awaitingDelivery <= 0) {
        const completedAt = new Date();
        const followUpCounters = isReviewRequestList(list)
          ? await getReviewDispatchFollowUpCounters(list, dispatch.filter || null)
          : null;
        await list.update({
          status: await completedWhatsappCampaignStatus(list),
          last_sent_at: completedAt,
          criteria: mergeCriteria(list, {
            dispatch: buildDispatchCompletedPatch(dispatch, followUpCounters, completedAt),
          }),
        });
      } else {
        await list.update({
          criteria: mergeCriteria(list, {
            dispatch: { ...dispatch, awaiting_delivery: awaitingDelivery },
          }),
        });
      }
    }
  }
  return { applied: true, list_id: listId, item_id: itemId, status: mappedStatus };
}

async function materializeTestInboundReply({ list, item, conversation, inboundMessage, triggerMessage, repliedAt, ratingDetails }) {
  const previous = await MarketingPatientContactEvent.findAll({
    where: { list_id: list.id, item_id: item.id, event_type: { [Op.in]: [
      'mass_campaign_test_replied', 'review_test_rating_received', 'mass_campaign_test_reply_completed',
    ] } },
    order: [['occurred_at', 'DESC']],
    limit: 75,
  });
  const sameInbound = event => Number(event.payload?.inbound_message_id) === Number(inboundMessage.id);
  if (previous.some(event => event.event_type === 'mass_campaign_test_reply_completed' && sameInbound(event))) {
    // A duplicate still belongs to the test circuit, never to appointment AI.
    return { applied: true, reason: 'test_reply_already_processed', test_send: true, list_id: list.id, item_id: item.id };
  }
  const rating = isReviewRequestList(list) && isReviewRatingTriggerMessage(triggerMessage)
    ? ratingDetails.rating || null : null;
  if (!previous.some(event => event.event_type === 'mass_campaign_test_replied' && sameInbound(event))) {
    await MarketingPatientContactEvent.create({
      list_id: list.id, item_id: item.id, paciente_id: null,
      event_type: 'mass_campaign_test_replied', channel: 'whatsapp',
      payload: { inbound_message_id: inboundMessage.id, trigger_message_id: triggerMessage.id, test_send: true, rating },
      occurred_at: repliedAt,
    });
  }
  const privateFeedback = await materializeReviewPrivateFeedback({
    list, item, inboundMessage, triggerMessage, occurredAt: repliedAt,
  });
  let followUp = null;
  if (privateFeedback.applied || privateFeedback.reason === 'already_feedback_received') {
    followUp = await sendReviewPrivateFeedbackAcknowledgement({
      list, item, conversation, inboundMessage, triggerMessage, occurredAt: repliedAt,
    });
  } else if (rating) {
    if (!previous.some(event => event.event_type === 'review_test_rating_received' && sameInbound(event))) {
      await MarketingPatientContactEvent.create({
        list_id: list.id, item_id: item.id, paciente_id: null,
        event_type: 'review_test_rating_received', channel: 'whatsapp',
        payload: { inbound_message_id: inboundMessage.id, trigger_message_id: triggerMessage.id, test_send: true, rating },
        occurred_at: repliedAt,
      });
    }
    followUp = await sendReviewRatingFollowUpOrStoreInlineFeedback({
      list, item, conversation, rating,
      clinicId: conversation.clinic_id,
      triggerMessage, inboundMessage, occurredAt: repliedAt,
      inlineFeedbackReason: ratingDetails.reason || '',
    });
  }
  // Persist completion only after the continuation. A failed guard/read can be
  // retried without duplicating the rating; send/ack retain their own deduplication.
  await MarketingPatientContactEvent.create({
    list_id: list.id, item_id: item.id, paciente_id: null,
    event_type: 'mass_campaign_test_reply_completed', channel: 'whatsapp',
    payload: { inbound_message_id: inboundMessage.id, trigger_message_id: triggerMessage.id, test_send: true },
    occurred_at: new Date(),
  });
  return { applied: true, test_send: true, list_id: list.id, item_id: item.id, review_rating: rating, follow_up: followUp };
}

async function materializeInboundReply({ conversation, inboundMessage }) {
  if (!conversation?.id || !inboundMessage) return { applied: false, reason: 'missing_context' };
  let triggerMessage = await Message.findOne({
    where: {
      conversation_id: conversation.id,
      direction: 'outbound',
      createdAt: { [Op.lte]: inboundMessage.createdAt || new Date() },
    },
    order: [['createdAt', 'DESC']],
    limit: 1,
  });
  let metadata = asPlainObject(triggerMessage?.metadata);
  let inboundRatingDetails = extractReviewRatingDetailsFromInboundMessage(inboundMessage);
  const inboundRatingCandidate = inboundRatingDetails.rating || null;
  if (
    (inboundRatingCandidate || looksLikePotentialReviewRatingResponse(inboundMessage)) &&
    metadata.source === 'marketing_bulk_sends' &&
    normalizeKey(metadata.kind) !== 'review_private_feedback_request' &&
    !isReviewRatingTriggerMessage(triggerMessage)
  ) {
    const previousOutboundMessages = await Message.findAll({
      where: {
        conversation_id: conversation.id,
        direction: 'outbound',
        createdAt: { [Op.lte]: inboundMessage.createdAt || new Date() },
      },
      order: [['createdAt', 'DESC']],
      limit: 25,
    });
    const currentListId = Number(metadata.list_id || 0);
    const currentItemId = Number(metadata.item_id || 0);
    const ratingTrigger = previousOutboundMessages.find((message) => {
      const candidateMeta = asPlainObject(message?.metadata);
      if (candidateMeta.source !== 'marketing_bulk_sends') return false;
      if (!isReviewRatingTriggerMessage(message)) return false;
      if (currentListId && Number(candidateMeta.list_id || 0) !== currentListId) return false;
      if (currentItemId && Number(candidateMeta.item_id || 0) !== currentItemId) return false;
      return true;
    });
    if (ratingTrigger) {
      triggerMessage = ratingTrigger;
      metadata = asPlainObject(triggerMessage?.metadata);
    }
  }
  if (metadata.source !== 'marketing_bulk_sends') return { applied: false, reason: 'not_bulk_send' };
  const listId = Number(metadata.list_id || 0);
  const itemId = Number(metadata.item_id || 0);
  if (!listId || !itemId) return { applied: false, reason: 'missing_ids' };
  const list = await MarketingPatientList.findByPk(listId);
  if (!list) return { applied: false, reason: 'list_not_found' };
  const item = await MarketingPatientListItem.findOne({ where: { id: itemId, list_id: listId } });
  if (!item) return { applied: false, reason: 'item_not_found' };
  const repliedAt = inboundMessage.sent_at || inboundMessage.createdAt || new Date();
  if (isBulkSendTestMessage(triggerMessage)) {
    return materializeTestInboundReply({ list, item, conversation, inboundMessage, triggerMessage, repliedAt, ratingDetails: inboundRatingDetails });
  }
  const preclassifiedContactAction = asPlainObject(inboundMessage?.metadata?.marketing_opt_out);
  const listCriteria = asPlainObject(list.criteria);
  const delegatesAmbiguousReviewToV2 = Number(listCriteria.review_automation_template_id || 0) > 0;
  const isTestTrigger = normalizeKey(metadata.kind) === 'mass_campaign_test';
  let existingReply = null;
  if (isTestTrigger) {
    const replyEvents = await MarketingPatientContactEvent.findAll({
      where: {
        list_id: listId,
        item_id: itemId,
        event_type: 'mass_campaign_message_replied',
      },
      order: [['occurred_at', 'DESC']],
      limit: 25,
    });
    existingReply = replyEvents.find((event) => Number(event.payload?.trigger_message_id || 0) === Number(triggerMessage.id || 0)) || null;
  } else {
    existingReply = await MarketingPatientContactEvent.findOne({
      where: {
        list_id: listId,
        item_id: itemId,
        event_type: 'mass_campaign_message_replied',
      },
      order: [['occurred_at', 'DESC']],
    });
  }
  const privateFeedback = await materializeReviewPrivateFeedback({
    list,
    item,
    inboundMessage,
    triggerMessage,
    occurredAt: repliedAt,
  });
  if (privateFeedback.applied || privateFeedback.reason === 'already_feedback_received') {
    const acknowledgement = await sendReviewPrivateFeedbackAcknowledgement({
      list,
      item,
      conversation,
      inboundMessage,
      triggerMessage,
      occurredAt: repliedAt,
    });
    await refreshListCounters(listId);
    return {
      applied: true,
      list_id: listId,
      item_id: itemId,
      review_private_feedback: true,
      acknowledgement,
    };
  }
  if (isReviewRequestList(list) && isReviewRatingTriggerMessage(triggerMessage) && !inboundRatingDetails.rating) {
    if (delegatesAmbiguousReviewToV2) {
      await item.update({
        dispatch_status: 'replied',
        replied_at: item.replied_at || repliedAt,
        conversation_id: conversation.id,
      });
      if (!existingReply) {
        await MarketingPatientContactEvent.create({
          list_id: listId,
          item_id: itemId,
          paciente_id: item.paciente_id || null,
          event_type: 'mass_campaign_message_replied',
          channel: 'whatsapp',
          payload: {
            inbound_message_id: inboundMessage.id,
            trigger_message_id: triggerMessage.id,
            content_preview: normalizeText(inboundMessage.content).slice(0, 300),
            classification_delegated_to: 'automations_v2',
          },
          occurred_at: repliedAt,
        });
      }
      await refreshListCounters(listId);
      return {
        applied: true,
        list_id: listId,
        item_id: itemId,
        classification_delegated_to: 'automations_v2',
      };
    }
    const classification = await reviewResponseClassification.classifyReviewResponse({
      text: getReviewRatingCandidateTextsFromInboundMessage(inboundMessage)[0] || inboundMessage.content || '',
      allowAi: true,
      clinicId: list.clinic_id,
      groupId: list.group_id,
    });
    if (classification.intent === 'rating' && classification.rating) {
      inboundRatingDetails = {
        rating: classification.rating,
        reason: '',
        source_text: inboundMessage.content || '',
        source: classification.source,
        confidence: classification.confidence,
        model: classification.model,
      };
    } else {
      await item.update({
        dispatch_status: 'replied',
        replied_at: item.replied_at || repliedAt,
        conversation_id: conversation.id,
      });
      if (!existingReply) {
        await MarketingPatientContactEvent.create({
          list_id: listId,
          item_id: itemId,
          paciente_id: item.paciente_id || null,
          event_type: 'mass_campaign_message_replied',
          channel: 'whatsapp',
          payload: {
            inbound_message_id: inboundMessage.id,
            trigger_message_id: triggerMessage.id,
            content_preview: normalizeText(inboundMessage.content).slice(0, 300),
            response_intent: classification.intent,
            inference_source: classification.source,
            inference_confidence: classification.confidence,
          },
          occurred_at: repliedAt,
        });
      }
      const classificationEffect = preclassifiedContactAction.applied
        ? preclassifiedContactAction
        : await marketingOptOutService.applyInboundContactClassification({
          clinicId: item.clinica_id || list.clinica_id || conversation.clinic_id || null,
          conversation,
          inboundMessage,
          patientId: item.paciente_id || conversation.patient_id || null,
          classification,
        });
      const existingClassification = await MarketingPatientContactEvent.findOne({
        where: {
          list_id: listId,
          item_id: itemId,
          event_type: 'review_response_classified',
          [Op.and]: [db.sequelize.where(
            db.sequelize.literal("CAST(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.inbound_message_id')) AS UNSIGNED)"),
            Number(inboundMessage.id || 0)
          )],
        },
      });
      if (!existingClassification) {
        await MarketingPatientContactEvent.create({
          list_id: listId,
          item_id: itemId,
          paciente_id: item.paciente_id || null,
          event_type: 'review_response_classified',
          channel: 'whatsapp',
          payload: {
            inbound_message_id: inboundMessage.id,
            trigger_message_id: triggerMessage.id,
            response_intent: classification.intent,
            inference_source: classification.source,
            inference_confidence: classification.confidence,
            effect_applied: classificationEffect.applied === true,
          },
          occurred_at: repliedAt,
        });
      }
      await refreshListCounters(listId);
      return {
        applied: true,
        list_id: listId,
        item_id: itemId,
        review_response_intent: classification.intent,
        classification_effect: classificationEffect,
      };
    }
  }
  const reviewRating = isReviewRequestList(list) && isReviewRatingTriggerMessage(triggerMessage)
    ? (inboundRatingDetails.rating || null)
    : null;
  const inlineReviewFeedbackReason = reviewRating ? inboundRatingDetails.reason : '';
  const existingRating = reviewRating
    ? await findExistingReviewRatingEvent(listId, itemId, {
      sameTriggerOnly: isTestTrigger,
      triggerMessageId: triggerMessage.id,
    })
    : null;
  const alreadyReplied = existingReply || (!isTestTrigger && item.replied_at && String(item.dispatch_status || '').toLowerCase() === 'replied');
  if (alreadyReplied) {
    if (!item.replied_at || String(item.dispatch_status || '').toLowerCase() !== 'replied') {
      await item.update({
        dispatch_status: 'replied',
        replied_at: item.replied_at || repliedAt,
        conversation_id: conversation.id,
      });
    }
    if (reviewRating && existingRating) {
      const previousPayload = existingRating.payload || {};
      const previousRating = Number(previousPayload.rating || 0);
      if (previousRating && previousRating !== reviewRating) {
        const ratingChange = classifyReviewRatingChange(previousRating, reviewRating);
        if (ratingChange.action === 'ignore') {
          await createIgnoredReviewRatingEvent({
            list,
            item,
            inboundMessage,
            triggerMessage,
            previousRating,
            rating: reviewRating,
            reason: ratingChange.reason,
            occurredAt: repliedAt,
          });
          await refreshListCounters(listId);
          return {
            applied: true,
            list_id: listId,
            item_id: itemId,
            review_rating: reviewRating,
            previous_rating: previousRating,
            rating_ignored: true,
            reason: ratingChange.reason,
          };
        }
        await existingRating.update({
          payload: {
            ...previousPayload,
            rating: reviewRating,
            previous_rating: previousPayload.previous_rating || previousRating,
            updated_by_inbound_message_id: inboundMessage.id,
            updated_trigger_message_id: triggerMessage.id,
            updated_content_preview: normalizeText(inboundMessage.content).slice(0, 300),
            updated_at: repliedAt,
          },
        });
        await MarketingPatientContactEvent.create({
          list_id: listId,
          item_id: itemId,
          paciente_id: item.paciente_id || null,
          event_type: 'review_rating_updated',
          channel: 'whatsapp',
          payload: {
            previous_rating: previousRating,
            rating: reviewRating,
            inbound_message_id: inboundMessage.id,
            trigger_message_id: triggerMessage.id,
            content_preview: normalizeText(inboundMessage.content).slice(0, 300),
            ...buildReviewRatingInferencePayload(inboundRatingDetails),
          },
          occurred_at: repliedAt,
        });
        await sendReviewRatingFollowUpOrStoreInlineFeedback({
          list,
          item,
          conversation,
          rating: reviewRating,
          clinicId: item.clinica_id || list.clinica_id || conversation.clinic_id || null,
          triggerMessage,
          inboundMessage,
          occurredAt: repliedAt,
          inlineFeedbackReason: inlineReviewFeedbackReason,
        });
        await refreshListCounters(listId);
        return {
          applied: true,
          list_id: listId,
          item_id: itemId,
          review_rating: reviewRating,
          previous_rating: previousRating,
          rating_updated: true,
        };
      }
    }
    if (reviewRating && !existingRating) {
      await MarketingPatientContactEvent.create({
        list_id: listId,
        item_id: itemId,
        paciente_id: item.paciente_id || null,
        event_type: 'review_rating_received',
        channel: 'whatsapp',
        payload: {
          rating: reviewRating,
          inbound_message_id: inboundMessage.id,
          trigger_message_id: triggerMessage.id,
          content_preview: normalizeText(inboundMessage.content).slice(0, 300),
          ...buildReviewRatingInferencePayload(inboundRatingDetails),
        },
        occurred_at: repliedAt,
      });
      await sendReviewRatingFollowUpOrStoreInlineFeedback({
        list,
        item,
        conversation,
        rating: reviewRating,
        clinicId: item.clinica_id || list.clinica_id || conversation.clinic_id || null,
        triggerMessage,
        inboundMessage,
        occurredAt: repliedAt,
        inlineFeedbackReason: inlineReviewFeedbackReason,
      });
      await refreshListCounters(listId);
      return { applied: true, list_id: listId, item_id: itemId, review_rating: reviewRating };
    }
    return { applied: false, reason: 'already_replied', list_id: listId, item_id: itemId };
  }
  await item.update({
    dispatch_status: 'replied',
    replied_at: item.replied_at || repliedAt,
    conversation_id: conversation.id,
  });
  if (!existingReply) {
    await MarketingPatientContactEvent.create({
      list_id: listId,
      item_id: itemId,
      paciente_id: item.paciente_id || null,
      event_type: 'mass_campaign_message_replied',
      channel: 'whatsapp',
      payload: {
        inbound_message_id: inboundMessage.id,
        trigger_message_id: triggerMessage.id,
        content_preview: normalizeText(inboundMessage.content).slice(0, 300),
      },
      occurred_at: repliedAt,
    });
  }
  if (reviewRating && !existingRating) {
    await MarketingPatientContactEvent.create({
      list_id: listId,
      item_id: itemId,
      paciente_id: item.paciente_id || null,
      event_type: 'review_rating_received',
      channel: 'whatsapp',
      payload: {
        rating: reviewRating,
        inbound_message_id: inboundMessage.id,
        trigger_message_id: triggerMessage.id,
        content_preview: normalizeText(inboundMessage.content).slice(0, 300),
        ...buildReviewRatingInferencePayload(inboundRatingDetails),
      },
      occurred_at: repliedAt,
    });
    await sendReviewRatingFollowUpOrStoreInlineFeedback({
      list,
      item,
      conversation,
      rating: reviewRating,
      clinicId: item.clinica_id || list.clinica_id || conversation.clinic_id || null,
      triggerMessage,
      inboundMessage,
      occurredAt: repliedAt,
      inlineFeedbackReason: inlineReviewFeedbackReason,
    });
  }
  await refreshListCounters(listId);
  return {
    applied: true, list_id: listId, item_id: itemId,
    ...(reviewRating ? { review_rating: reviewRating } : {}),
    // Ordinary campaign attribution records the reply but leaves its response to the inbox dispatcher.
    ...(!isReviewRequestList(list) ? {classification_delegated_to:'automations_v2'} : {}),
  };
}

async function removeCampaign(scope, campaignId, userId = null) {
  const list = await MarketingPatientList.findByPk(campaignId);
  ensureScopeAccess(list, scope);
  const previousStatus = list.status;
  if (previousStatus === 'draft') {
    await db.sequelize.transaction(async (transaction) => {
      await MarketingPatientContactEvent.destroy({ where: { list_id: list.id }, transaction });
      await MarketingPatientListItem.destroy({ where: { list_id: list.id }, transaction });
      await list.destroy({ transaction });
    });
    return { success: true, action: 'deleted', id: list.id };
  }

  const dispatch = getDispatchConfig(list);
  await list.update({
    status: 'archived',
    criteria: mergeCriteria(list, {
      dispatch: {
        ...dispatch,
        status: 'archived',
        cancel_requested: true,
        cancelled_at: new Date().toISOString(),
        cancelled_by: userId || null,
        cancel_reason: 'Cola cancelada y archivada',
      },
    }),
  });
  await MarketingPatientContactEvent.create({
    list_id: list.id,
    event_type: 'mass_campaign_archived',
    channel: list.channel,
    payload: { previous_status: previousStatus, user_id: userId || null },
    occurred_at: new Date(),
  });
  await list.reload();
  return { success: true, action: 'archived', campaign: serializeCampaign(list) };
}

module.exports = {
  resolvePatientFirstNameForTemplate,
  buildGoogleRatingSummary,
  reviewReminderAllowedAt,
  assertReviewRequestCommunicationAllowed,
  deferredDispatchAllowedAt,
  listCampaigns,
  previewCurrentPatientAudience,
  assertStoredCampaignWhatsappAudience,
  createCampaign,
  getCampaign,
  estimateCampaign,
  updateCampaign,
  getReviewRequestAutomationStatus,
  getReviewRequestSummary,
  listReviewImportedLists,
  getMissingGoogleReviews,
  getAttributedGoogleReviews,
  getReviewQueueSchedule,
  updateReviewQueueSchedule,
  updateBulkWhatsappCadence,
  getReviewActivityReport,
  getGoogleReviewPublicationState,
  setReviewRequestAutomation,
  createAndStartReviewRequestForAppointment,
  sendReviewRequestReminder,
  runReviewRequestReminderJob,
  runReviewNoResponseJob,
  listRecipients,
  updateRecipient,
  prepareCampaign,
  sendTest,
  getEmailTestStatus,
  getDispatchStatus,
  startCampaignDispatch,
  pauseCampaignDispatch,
  cancelCampaignDispatch,
  resumeCampaignDispatch,
  enqueueAutoDispatchForApprovedTemplate,
  runDispatchJob,
  materializeMessageStatusFromWebhook,
  materializeInboundReply,
  getAdminBulkSendSettings,
  upsertAdminBulkSendSettings,
  removeCampaign,
  reconcileDispatchJobState,
  projectDispatchJobs,
  canResumeIdentityConflict,
  __testing: {
    buildItemsFromRows,
    serializeItem,
    isReviewImportedListEligible,
    buildReviewItemsFromImportedList,
    isReviewRequestList,
    sendDispatchItem,
    sendReviewPrivateFeedbackAcknowledgement,
    sendReviewRatingFollowUp,
    buildWhatsappSenderSnapshot,
    getRequestedWhatsappSenderOriginId,
    resolveWhatsappTemplateForClinic,
    scoreWhatsappTemplateForScope,
    computeCounters,
    mapReviewItemsFromImportedList,
    buildItemsForReviewRequest,
    attachLatestAttendedAppointmentDate,
    prepareReviewItemsForExclusions,
    resolveVariableValue,
    parseReviewImportListId,
    shouldScheduleReviewReminder,
    isBulkSendTestMessage,
    materializeTestInboundReply,
    buildItemDedupeKeyForChannels,
    buildItemChannelEligibilityPatch,
    cloneRecipientItemForCampaign,
    itemMatchesDispatchFilter,
    getWelcomeDispatchLabel,
    normalizeMassSendRecordKind,
    ensureDispatchableCampaignRecord,
    shouldPreserveRecipientListOnArchive,
    hasWhatsappConfigForClinic,
    isWhatsappRoutingConfigAvailable,
    getReviewWabaIdForScope,
    findApprovedReviewWhatsappTemplate,
    resolveReviewTeamPhotoSelection,
    isAllowedReviewRequestTemplateCopy,
    selectApprovedReviewTemplateCandidate,
    partitionItemsByTemplateVariableAvailability,
    persistMissingVariableExclusion,
  },
};

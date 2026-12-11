'use strict';

const axios = require('../lib/metaQuarantineHttp');
const { Op } = require('sequelize');
const db = require('../../models');
const { queues } = require('./queue.service');
const jobRequestsService = require('./jobRequests.service');
const { recomposeAutomationsUsingTemplate } = require('./whatsappTemplateAutomationSync.service');
const {
  haveSameTemplateComponents,
  stringifyComparableTemplateComponents,
} = require('../lib/whatsapp-template-components');
const {
  resolveEffectiveWabaForClinic,
} = require('../lib/whatsapp-template-catalog-coverage');
const {
  DEFAULT_PENDING_THRESHOLD_MS,
  evaluatePendingTemplateAutoResubmit,
  buildPendingTemplateResubmitDedupeScope,
  shouldKeepRemoteTemplateActive,
} = require('../lib/whatsapp-template-pending-resubmission');
const {
  normalizeWhatsappLocale,
  resolveCatalogLocale,
  resolveCatalogFamilyKey,
  resolveMetaTemplateLanguage,
} = require('../lib/whatsapp-template-locale');
const {
  acquireWabaCatalogCreationLease,
} = require('../lib/waba-catalog-creation-lease');
const whatsappInboxAdminSync = require('../lib/whatsappInboxAdminSync');
const templateSyncState = require('../lib/whatsappTemplateSyncState');
const {
  AVAILABILITY_FAMILY,
  PROPDENTAL_GROUP_ID,
  isPropdentalAvailabilityCatalog,
} = require('../lib/whatsapp-propdental-availability');

const {
  ClinicMetaAsset,
  Clinica,
  MarketingPatientList,
  MetaConnection,
  WhatsappTemplate,
  WhatsappTemplateCatalog,
  WhatsappTemplateCatalogDiscipline,
} = db;

const META_GRAPH_BASE = process.env.META_GRAPH_BASE_URL || process.env.META_API_BASE_URL || 'https://graph.facebook.com';
const META_API_VERSION = process.env.META_API_VERSION || 'v24.0';
const META_APP_ID = process.env.META_APP_ID || process.env.FACEBOOK_APP_ID || '1807844546609897';
const DEFAULT_LANGUAGE = process.env.META_WHATSAPP_TEMPLATE_LANGUAGE || 'es';
const DEFAULT_PROPAGATE_RESYNC_DELAY_MINUTES = Math.max(
  1,
  parseInt(process.env.WHATSAPP_PROPAGATE_RESYNC_DELAY_MINUTES || '12', 10) || 12,
);
const WHATSAPP_TEMPLATE_STATUS = {
  LOCAL_PENDING: 'PENDING_LOCAL',
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  DISCONNECTED: 'SIN_CONECTAR',
};
const WHATSAPP_TEMPLATE_BODY_MAX_LENGTH = 1024;
const WHATSAPP_TEMPLATE_IMAGE_HEADER_MAX_BYTES = 5 * 1024 * 1024;
const AUTO_RESUBMIT_PENDING_THRESHOLD_MS = Math.max(
  1,
  Number(process.env.WHATSAPP_TEMPLATE_AUTO_RESUBMIT_PENDING_MINUTES || 60) || 60,
) * 60 * 1000;
const AUTO_RESUBMIT_ENABLED = !['0', 'false', 'no', 'off'].includes(
  String(process.env.WHATSAPP_TEMPLATE_AUTO_RESUBMIT_ENABLED ?? 'true').trim().toLowerCase(),
);

function resolveGraphBase() {
  const base = META_GRAPH_BASE.replace(/\/+$/, '');
  if (/\/v\d+\.\d+$/i.test(base)) {
    return base;
  }
  return `${base}/${META_API_VERSION}`;
}

function graphUrl(path) {
  return `${resolveGraphBase()}/${path}`;
}

function parseMaybeJson(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value;
}

function normalizeTemplateComponentsForMeta(value) {
  const components = parseMaybeJson(value) || [];
  if (!Array.isArray(components)) return [];

  return components.map((stored) => {
    if (!stored || typeof stored !== 'object') return stored;
    const { campaign_image: _campaignImage, ...component } = stored;
    const type = String(component.type || '').trim().toUpperCase();
    if (type !== 'BODY' || typeof component.text !== 'string') {
      return { ...component };
    }
    return {
      ...component,
      text: component.text.trim(),
    };
  });
}

// Keep the existing helper names/call sites compatible; preparation now
// handles both supported media-header formats through the same broker action.
function findImageHeaderComponent(components) {
  const parsed = Array.isArray(components) ? components : normalizeTemplateComponentsForMeta(components);
  return parsed.find((component) => {
    const type = String(component?.type || '').trim().toUpperCase();
    const format = String(component?.format || '').trim().toUpperCase();
    return type === 'HEADER' && ['IMAGE', 'VIDEO'].includes(format);
  }) || null;
}

function resolveConfiguredTemplateImageHeaderHandle(format = 'IMAGE') {
  // An IMAGE handle must never be reused for a VIDEO header. A source URL in
  // the catalog is sufficient; no new environment setting is required.
  if (format === 'VIDEO') return cleanString(process.env.WHATSAPP_TEMPLATE_VIDEO_HEADER_HANDLE || '');
  return cleanString(
    process.env.WHATSAPP_REVIEW_TEMPLATE_HEADER_HANDLE ||
    process.env.WHATSAPP_TEMPLATE_IMAGE_HEADER_HANDLE ||
    ''
  );
}

function extractImageHeaderSample(template) {
  const components = normalizeTemplateComponentsForMeta(template?.components);
  const imageHeader = findImageHeaderComponent(components);
  const headerHandle = imageHeader?.example?.header_handle;
  return cleanString(Array.isArray(headerHandle) ? headerHandle[0] : headerHandle);
}

function getImageHeaderSampleIssue(template) {
  const components = normalizeTemplateComponentsForMeta(template?.components);
  const imageHeader = findImageHeaderComponent(components);
  if (!imageHeader) return null;

  const sample = extractImageHeaderSample({ components });
  const kind = String(imageHeader.format).trim().toLowerCase();
  if (!sample) return `missing_${kind}_header_sample`;
  if (/^https?:\/\//i.test(sample)) return `${kind}_header_sample_must_be_meta_handle`;
  return null;
}

function buildImageHeaderSamplePendingReason(issue) {
  if (String(issue).includes('video')) {
    if (issue === 'video_header_sample_upload_failed') return 'No se pudo preparar el ejemplo MP4 de la cabecera de vídeo. Revisa que la URL pública contenga el vídeo original válido de hasta 16 MB y que la cuenta tenga autorización vigente antes de reenviar a revisión.';
    if (issue === 'video_header_sample_must_be_meta_handle') return 'La cabecera de vídeo requiere un media handle de Meta. El backend lo preparará desde la URL pública del MP4 original de hasta 16 MB usando la cuenta autorizada.';
    return 'Falta un ejemplo real de vídeo para la cabecera. Añade la URL pública del MP4 original de hasta 16 MB en example.header_handle antes de enviarla a revisión.';
  }
  if (issue === 'image_header_sample_upload_failed') {
    return 'No se pudo preparar el media handle de ejemplo requerido por Meta para la cabecera de imagen. Revisa la URL publica de ejemplo, el token de WhatsApp y META_APP_ID antes de reenviar a revision.';
  }
  if (issue === 'image_header_sample_must_be_meta_handle') {
    return 'La plantilla tiene cabecera de imagen, pero Meta requiere un media handle de ejemplo, no una URL publica. El backend intentara generarlo automaticamente desde la URL publica; si falla, configura WHATSAPP_REVIEW_TEMPLATE_HEADER_HANDLE o WHATSAPP_TEMPLATE_IMAGE_HEADER_HANDLE.';
  }
  return 'La plantilla tiene cabecera de imagen, pero falta el media handle de ejemplo requerido por Meta. Configura WHATSAPP_REVIEW_TEMPLATE_HEADER_HANDLE o WHATSAPP_TEMPLATE_IMAGE_HEADER_HANDLE antes de enviarla a revision.';
}

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeTemplateKey(value) {
  return cleanString(value)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function buildCustomTemplateTechnicalName(displayName) {
  const base = normalizeTemplateKey(displayName).slice(0, 64) || 'plantilla_whatsapp';
  const suffix = Date.now().toString(36).slice(-8);
  return `cc_${base}_${suffix}`.slice(0, 100);
}

function isReviewRequestUsage(value) {
  return ['solicitud_resena', 'resena', 'review_request', 'reviews'].includes(normalizeTemplateKey(value));
}

function templateHasImageHeader(template) {
  const components = normalizeTemplateComponentsForMeta(template?.components);
  return components.some((component) => {
    const type = String(component?.type || '').trim().toUpperCase();
    const format = String(component?.format || '').trim().toUpperCase();
    return type === 'HEADER' && format === 'IMAGE';
  });
}

function isReviewPhotoTemplate(template, catalog = null) {
  if (!templateHasImageHeader(template)) return false;
  const searchable = [
    template?.name,
    template?.display_name,
    catalog?.name,
  ].map((value) => normalizeTemplateKey(value)).join('_');
  return searchable.includes('resena') || searchable.includes('review');
}

function requiresAllWhatsappAccounts(template) {
  return require('../lib/whatsapp-configuration-template').required(template)
    || (isReviewRequestTemplateFamily(template) && !isReviewReminderTemplateFamily(template));
}

function isReviewRequestTemplateFamily(template, catalog = null) {
  const names = [
    template?.name,
    template?.display_name,
    catalog?.name,
    catalog?.display_name,
  ].map((value) => normalizeTemplateKey(value)).filter(Boolean);

  return names.some((name) => (
    name === 'clinicaclick_solicitar_resena'
    || name === 'clinicaclick_solicitar_resena_foto'
    || name === 'clinicaclick_recordatorio_resena_sin_respuesta'
    || isTechnicalTemplateFamilyName('clinicaclick_solicitar_resena', name)
    || isTechnicalTemplateFamilyName('clinicaclick_solicitar_resena_foto', name)
    || isTechnicalTemplateFamilyName('clinicaclick_recordatorio_resena_sin_respuesta', name)
  ));
}

function isReviewReminderTemplateFamily(template, catalog = null) {
  const names = [
    template?.name,
    template?.display_name,
    catalog?.name,
    catalog?.display_name,
  ].map((value) => normalizeTemplateKey(value)).filter(Boolean);

  return names.some((name) => (
    name === 'clinicaclick_recordatorio_resena_sin_respuesta'
    || isTechnicalTemplateFamilyName('clinicaclick_recordatorio_resena_sin_respuesta', name)
  ));
}

function reviewTemplateBodyHasSender(value) {
  const raw = cleanString(value);
  const normalized = normalizeTemplateKey(raw);
  return /soy\s+\{\{\s*3\s*\}\}/i.test(raw)
    || normalized.includes('firma_resenas')
    || normalized.includes('remitente_resena')
    || normalized.includes('nombre_remitente_resenas')
    || normalized.includes('review_sender_name');
}

function isStaleReviewRequestTemplate(template, catalog = null) {
  if (!isReviewRequestTemplateFamily(template, catalog)) return false;
  const templateBody = cleanString(extractTemplateBodyText(template?.components));
  const catalogBody = cleanString(catalog?.body_text);
  if (catalogBody && templateBody) return templateBody !== catalogBody;
  if (isReviewReminderTemplateFamily(template, catalog)) return false;
  return !reviewTemplateBodyHasSender(templateBody);
}

function findApprovedReviewReplacement(template, catalog, items, managedMetaIds) {
  if (!isStaleReviewRequestTemplate(template, catalog) || isReviewReminderTemplateFamily(template, catalog)) return null;
  return items.find(item =>
    managedMetaIds.has(String(item.id))
    && normalizeWhatsappLocale(item.language) === normalizeWhatsappLocale(template.language)
    && isTechnicalTemplateFamilyName(getCatalogTechnicalFamilyName(catalog), item.name)
    && cleanString(item.status).toUpperCase() === WHATSAPP_TEMPLATE_STATUS.APPROVED
    && hasSameProviderAcceptedContent(catalog, item)) || null;
}

function hasApprovedReviewReplacement(template, catalog, items, managedMetaIds) {
  return !!findApprovedReviewReplacement(template, catalog, items, managedMetaIds);
}

const REVIEW_SUBMISSION_UNCONFIRMED = 'review_catalog_submission_unconfirmed';
const CATALOG_SUBMISSION_UNCONFIRMED = 'catalog_submission_unconfirmed';
const CATALOG_SUBMISSION_NOT_STARTED = 'catalog_submission_not_started';
function findPreparedCatalogSubmission({ familyRows, wabaId, template }) {
  return familyRows.find(row => String(row.waba_id || '') === String(wabaId)
    && row.origin === 'catalog' && row.is_active && !row.meta_template_id
    && [CATALOG_SUBMISSION_UNCONFIRMED, CATALOG_SUBMISSION_NOT_STARTED, REVIEW_SUBMISSION_UNCONFIRMED].includes(row.rejection_reason)
    && normalizeWhatsappLocale(row.language) === normalizeWhatsappLocale(getCatalogTemplateLanguage(template))
    && hasSameProviderAcceptedContent(template, row)) || null;
}
function findPreparedReviewSubmission({ familyRows, wabaId, template }) {
  if (!isReviewRequestTemplateFamily(template) || isReviewReminderTemplateFamily(template)) return null;
  return familyRows.find(row => String(row.waba_id || '') === String(wabaId)
    && row.origin === 'catalog' && row.is_active && !row.meta_template_id
    && row.rejection_reason === REVIEW_SUBMISSION_UNCONFIRMED
    && normalizeWhatsappLocale(row.language) === normalizeWhatsappLocale(getCatalogTemplateLanguage(template))
    && hasSameProviderAcceptedContent(template, row)) || null;
}

async function notifyReviewPhotoTemplateApproved(template, catalog = null) {
  if (!isReviewPhotoTemplate(template, catalog)) return;
  if (Number(template?.catalog_template_id || catalog?.id || 0) > 0) return;
  const clinicId = Number(template?.clinic_id || 0);
  if (!Number.isInteger(clinicId) || clinicId <= 0) return;

  try {
    const notificationService = require('./notifications.service');
    const clinic = await Clinica.findByPk(clinicId, {
      attributes: ['id_clinica', 'nombre_clinica'],
      raw: true,
    });
    await notificationService.dispatchEvent({
      event: 'whatsapp.review_photo_template_approved',
      clinicId,
      data: {
        clinicName: clinic?.nombre_clinica || 'tu clínica',
        templateName: template?.display_name || template?.name || catalog?.name || 'plantilla de reseñas con foto',
        link: '/marketing/campanas?objective=get_reviews&review_step=summary',
        useRouter: true,
      },
    });
  } catch (error) {
    console.warn('[whatsapp-templates] No se pudo notificar aprobación de plantilla de reseñas con foto', {
      template_id: template?.id || null,
      clinic_id: clinicId,
      error: error?.message || error,
    });
  }
}

function buildCustomTemplateExtraComponents({ templateUsage }) {
  return [];
}

function annotateTemplateVariables(variables = [], templateUsage = null) {
  const base = Array.isArray(variables) ? variables.map((variable) => ({ ...variable })) : [];
  const normalizedUsage = normalizeTemplateKey(templateUsage);
  if (!normalizedUsage) {
    return base;
  }

  return base.map((variable) => ({
    ...variable,
    template_usage: normalizedUsage,
  }));
}

function buildVariableContractFromBody(bodyText, rawVariables = []) {
  const explicit = Array.isArray(rawVariables) ? rawVariables : [];
  const explicitByKey = new Map(
    explicit
      .map((variable) => {
        const key = normalizeTemplateKey(variable?.key || variable?.name || variable?.variable);
        return key ? [key, variable] : null;
      })
      .filter(Boolean)
  );
  const variables = [];
  const seen = new Map();
  const replacedBody = cleanString(bodyText).replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, rawKey) => {
    const raw = normalizeTemplateKey(rawKey);
    const positional = /^\d+$/.test(raw) ? explicit.find(variable => Number(variable.index || variable.position) === Number(raw))
      || explicit[Number(raw) - 1] : null;
    const key = normalizeTemplateKey(positional?.key || positional?.name || raw);
    if (!key) return '';
    if (!seen.has(key)) {
      seen.set(key, seen.size + 1);
      const source = positional || explicitByKey.get(key) || {};
      variables.push({
        index: seen.get(key),
        position: seen.get(key),
        name: key,
        example: cleanString(source.example) || key.split('_').join(' '),
        description: cleanString(source.description || source.label) || `Variable ${key}`,
      });
    }
    return `{{${seen.get(key)}}}`;
  });
  return { body: replacedBody, variables };
}

function createTemplateValidationError(details) {
  const error = new Error('invalid_template_body');
  error.code = 'invalid_template_body';
  error.statusCode = 400;
  error.details = Array.isArray(details) ? details : [String(details || 'La plantilla no cumple las reglas de WhatsApp.')];
  return error;
}

function validateTemplateBodyForMeta(bodyText) {
  const text = cleanString(bodyText);
  const issues = [];
  if (!text) {
    issues.push('El cuerpo de la plantilla no puede estar vacío.');
    return issues;
  }
  if (text.length > WHATSAPP_TEMPLATE_BODY_MAX_LENGTH) {
    issues.push(`El mensaje tiene ${text.length} caracteres. WhatsApp permite un máximo de ${WHATSAPP_TEMPLATE_BODY_MAX_LENGTH} en el cuerpo de una plantilla.`);
  }
  if (/^\s*\{\{\d+\}\}/.test(text)) {
    issues.push('WhatsApp no permite que el cuerpo empiece por una variable. Añade texto fijo antes.');
  }
  if (/\{\{\d+\}\}\s*$/.test(text)) {
    issues.push('WhatsApp no permite que el cuerpo termine en una variable. Añade texto fijo después.');
  }
  if (/\{\{\d+\}\}\s*\{\{\d+\}\}/.test(text)) {
    issues.push('WhatsApp no permite variables consecutivas sin texto fijo entre ellas.');
  }
  return issues;
}

function hasSameMetaFacingContent(template, instance) {
  if (!template || !instance) return false;
  return (
    String(template.category || '').trim().toUpperCase() === String(instance.category || '').trim().toUpperCase()
    && stringifyComparableTemplateComponents(template.components) === stringifyComparableTemplateComponents(instance.components)
  );
}

function hasSameProviderAcceptedContent(template, instance) {
  if (!template || !instance) return false;
  return stringifyComparableTemplateComponents(template.components)
    === stringifyComparableTemplateComponents(instance.components);
}

function hasSameMetaFacingContract(template, instance) {
  if (!template || !instance) return false;
  return (
    String(template.name || '').trim() === String(instance.name || '').trim()
    && hasSameMetaFacingContent(template, instance)
  );
}

function getCatalogTemplateLanguage(template) {
  return resolveMetaTemplateLanguage(
    resolveCatalogLocale(template, normalizeWhatsappLocale(DEFAULT_LANGUAGE, { fallback: 'es' }) || 'es')
  );
}

function getCatalogTechnicalFamilyName(template) {
  return resolveCatalogFamilyKey(template) || cleanString(template?.name);
}

function buildVersionedTechnicalTemplateName(baseName, version) {
  const safeBaseName = cleanString(baseName);
  if (!safeBaseName) return '';
  const safeVersion = Number(version);
  if (!Number.isFinite(safeVersion) || safeVersion <= 1) {
    return safeBaseName;
  }
  return `${safeBaseName}_v${safeVersion}`;
}

function extractTechnicalTemplateVersion(baseName, candidateName) {
  const safeBaseName = cleanString(baseName);
  const safeCandidate = cleanString(candidateName);
  if (!safeBaseName || !safeCandidate) return null;
  if (safeCandidate === safeBaseName) return 1;
  const match = safeCandidate.match(/^(.*)_v(\d+)$/i);
  if (!match) return null;
  if (cleanString(match[1]) !== safeBaseName) return null;
  const parsed = Number(match[2]);
  return Number.isFinite(parsed) && parsed >= 2 ? parsed : null;
}

function isTechnicalTemplateFamilyName(baseName, candidateName) {
  return Number.isFinite(extractTechnicalTemplateVersion(baseName, candidateName));
}

function resolveNextTechnicalTemplateName(baseName, familyRows = []) {
  const safeBaseName = cleanString(baseName);
  if (!safeBaseName) return '';
  if (!Array.isArray(familyRows) || !familyRows.length) {
    return safeBaseName;
  }
  const versions = familyRows
    .map((row) => extractTechnicalTemplateVersion(baseName, row?.name))
    .filter((value) => Number.isFinite(value));
  const maxVersion = versions.length ? Math.max(...versions) : 1;
  return buildVersionedTechnicalTemplateName(safeBaseName, maxVersion + 1);
}

function mapRemoteStatusToLocalStatus(remoteStatus) {
  const normalized = String(remoteStatus || '').trim().toUpperCase();
  switch (normalized) {
    case 'APPROVED':
      return WHATSAPP_TEMPLATE_STATUS.APPROVED;
    case 'PENDING':
    case 'IN_REVIEW':
      return WHATSAPP_TEMPLATE_STATUS.PENDING;
    case 'REJECTED':
    case 'DISAPPROVED':
    case 'DECLINED':
      return WHATSAPP_TEMPLATE_STATUS.REJECTED;
    case 'SIN_CONECTAR':
      return WHATSAPP_TEMPLATE_STATUS.DISCONNECTED;
    default:
      return normalized || WHATSAPP_TEMPLATE_STATUS.LOCAL_PENDING;
  }
}

async function findLatestLocalTemplateForClinic({ clinicId, template }) {
  if (!clinicId || !template) return null;
  const language = getCatalogTemplateLanguage(template);
  const familyName = getCatalogTechnicalFamilyName(template);
  const candidates = await WhatsappTemplate.findAll({
    where: {
      clinic_id: clinicId,
      waba_id: null,
      language,
      origin: { [Op.ne]: 'custom' },
      ...(isReviewRequestTemplateFamily(template) && !isReviewReminderTemplateFamily(template)
        ? { superseded_by_template_id: null } : { is_active: true }),
      [Op.or]: [
        ...(Number.isFinite(Number(template.id)) && Number(template.id) > 0
          ? [{ catalog_template_id: Number(template.id) }]
          : []),
        { name: familyName },
        { name: { [Op.like]: `${familyName}%` } },
      ],
    },
    order: [['updatedAt', 'DESC']],
  });

  return candidates.find((row) => {
    const catalogId = Number(row?.catalog_template_id);
    if (Number.isFinite(catalogId) && catalogId > 0 && catalogId === Number(template.id)) {
      return true;
    }
    return isTechnicalTemplateFamilyName(familyName, row?.name);
  }) || null;
}

async function loadTemplateFamilyRows({ clinicId, wabaId, template }) {
  if (!template) return [];
  const language = getCatalogTemplateLanguage(template);
  const familyName = getCatalogTechnicalFamilyName(template);
  const rows = await WhatsappTemplate.findAll({
    where: {
      language,
      origin: { [Op.ne]: 'custom' },
      is_active: true,
      [Op.or]: [
        ...(Number.isFinite(Number(template.id)) && Number(template.id) > 0
          ? [{ catalog_template_id: Number(template.id) }]
          : []),
        ...(wabaId
          ? [{
              waba_id: String(wabaId),
              name: { [Op.like]: `${familyName}%` },
            }]
          : []),
        ...(clinicId
          ? [{
              clinic_id: clinicId,
              waba_id: null,
              name: { [Op.like]: `${familyName}%` },
            }]
          : []),
      ],
    },
    order: [['updatedAt', 'DESC']],
  });

  return rows.filter((row) => {
    const catalogId = Number(row?.catalog_template_id);
    if (Number.isFinite(catalogId) && catalogId > 0 && catalogId === Number(template.id)) {
      return true;
    }
    return isTechnicalTemplateFamilyName(familyName, row?.name);
  });
}

function isTemplateUsableForSend(templateLike) {
  return String(templateLike?.status || '').trim().toUpperCase() === WHATSAPP_TEMPLATE_STATUS.APPROVED
    && !!String(templateLike?.meta_template_id || '').trim();
}

function compareConnectedTemplatePreference(left, right) {
  const leftUsable = isTemplateUsableForSend(left) ? 1 : 0;
  const rightUsable = isTemplateUsableForSend(right) ? 1 : 0;
  if (leftUsable !== rightUsable) return rightUsable - leftUsable;

  const leftHasMeta = String(left?.meta_template_id || '').trim() ? 1 : 0;
  const rightHasMeta = String(right?.meta_template_id || '').trim() ? 1 : 0;
  if (leftHasMeta !== rightHasMeta) return rightHasMeta - leftHasMeta;

  const leftUpdatedAt = new Date(left?.updatedAt || left?.updated_at || 0).getTime();
  const rightUpdatedAt = new Date(right?.updatedAt || right?.updated_at || 0).getTime();
  if (leftUpdatedAt !== rightUpdatedAt) return rightUpdatedAt - leftUpdatedAt;

  return (Number(right?.id) || 0) - (Number(left?.id) || 0);
}

async function findConnectedTemplateForCatalogInWaba({ wabaId, template }) {
  if (!wabaId || !template) return null;
  const rows = await loadTemplateFamilyRows({ wabaId, template });
  return rows
    .filter((row) => String(row?.waba_id || '') === String(wabaId))
    .sort(compareConnectedTemplatePreference)[0] || null;
}

async function resolveTargetClinicIdsForTemplateProvisioning({ clinicId, groupId, assignmentScope, wabaId }) {
  const ids = new Set();
  const safeClinicId = Number(clinicId || 0);
  const safeGroupId = Number(groupId || 0);
  const scope = String(assignmentScope || '').trim().toLowerCase();

  if (scope === 'group' && Number.isInteger(safeGroupId) && safeGroupId > 0) {
    const clinics = await Clinica.findAll({
      where: { grupoClinicaId: safeGroupId },
      attributes: ['id_clinica'],
      raw: true,
    });
    clinics.forEach((clinic) => {
      const id = Number(clinic?.id_clinica || 0);
      if (Number.isInteger(id) && id > 0) ids.add(id);
    });
  }

  if (Number.isInteger(safeClinicId) && safeClinicId > 0) {
    ids.add(safeClinicId);
  }

  return wabaId
    ? require('./whatsappTemplateScope.service').filterClinicsForWaba(Array.from(ids), wabaId)
    : Array.from(ids);
}

function findSameContractRemoteTemplate({ familyRows, wabaId, template }) {
  const safeWabaId = wabaId ? String(wabaId) : '';
  const matches = familyRows
    .filter((row) => {
      const status = String(row?.status || '').trim().toUpperCase();
      const hasRemoteIdentity = !!cleanString(row?.meta_template_id);
      return (
        String(row?.waba_id || '') === safeWabaId &&
        hasRemoteIdentity &&
        ![WHATSAPP_TEMPLATE_STATUS.LOCAL_PENDING, WHATSAPP_TEMPLATE_STATUS.DISCONNECTED].includes(status) &&
        hasSameProviderAcceptedContent(template, row)
      );
    })
    .sort((left, right) => {
      const score = (row) => {
        const status = String(row?.status || '').trim().toUpperCase();
        if (status === WHATSAPP_TEMPLATE_STATUS.APPROVED) return 3;
        if (status === WHATSAPP_TEMPLATE_STATUS.PENDING || status === 'IN_REVIEW') return 2;
        if (status === WHATSAPP_TEMPLATE_STATUS.REJECTED) return 1;
        return 0;
      };
      const diff = score(right) - score(left);
      if (diff !== 0) return diff;
      return new Date(right?.updatedAt || 0).getTime() - new Date(left?.updatedAt || 0).getTime();
    });
  return matches[0] || null;
}

function findReconciledCatalogTemplate(template, wabaId, items) {
  const family = getCatalogTechnicalFamilyName(template);
  const locale = normalizeWhatsappLocale(getCatalogTemplateLanguage(template));
  const candidates = (Array.isArray(items) ? items : []).filter(row =>
    isTechnicalTemplateFamilyName(family, row.name)
    && normalizeWhatsappLocale(row.language) === locale
    && cleanString(row.category).toUpperCase() === cleanString(template.category).toUpperCase()
    && ['APPROVED', 'PENDING', 'IN_REVIEW'].includes(cleanString(row.status).toUpperCase()))
    .map(row => ({ ...row, waba_id: String(wabaId), meta_template_id: row.id }));
  return findSameContractRemoteTemplate({ familyRows: candidates, wabaId, template });
}

function buildTemplateForTechnicalName(template, technicalName) {
  const baseTemplate = template?.toJSON ? template.toJSON() : template;
  return {
    ...baseTemplate,
    name: cleanString(technicalName) || cleanString(baseTemplate?.name),
    body_text: cleanString(baseTemplate?.body_text),
    components: normalizeTemplateComponentsForMeta(baseTemplate?.components),
  };
}

function resolveCatalogTemplateByTechnicalName(catalogs, technicalName, language = null) {
  const safeTechnicalName = cleanString(technicalName);
  if (!safeTechnicalName || !Array.isArray(catalogs) || !catalogs.length) return null;
  const locale = normalizeWhatsappLocale(language);
  const matches = catalogs.filter((catalog) => (
    (!locale || resolveCatalogLocale(catalog, 'es') === locale)
    && isTechnicalTemplateFamilyName(getCatalogTechnicalFamilyName(catalog), safeTechnicalName)
  ));
  if (!matches.length) return null;
  matches.sort((left, right) => String(getCatalogTechnicalFamilyName(right) || '').length - String(getCatalogTechnicalFamilyName(left) || '').length);
  return matches[0] || null;
}

function normalizeDisciplines(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter(Boolean);
  return [];
}

function templateAppliesToDisciplines(template, disciplinas, clinicGroupId) {
  if (!template) return false;
  if (isPropdentalAvailabilityCatalog(template)) return Number(clinicGroupId) === PROPDENTAL_GROUP_ID;
  if (template.is_generic) return true;
  const templateDisciplines = normalizeDisciplines(
    template.disciplinas?.map((d) => d.disciplina_code)
  );
  if (!templateDisciplines.length) return false;
  const effectiveDisciplines = normalizeDisciplines(disciplinas);
  return effectiveDisciplines.some((code) => templateDisciplines.includes(code));
}

function isRetryableMetaError(err) {
  if (err?.retryable === true) return true;
  // Template jobs reconcile their pinned technical name before retrying. This
  // does not relax the separate, non-retryable patient-message send contract.
  if (['rate_limited', 'provider_timeout', 'outcome_unknown'].includes(err?.code)) return true;
  const status = err?.response?.status;
  if (status && (status >= 500 || status === 429)) {
    return true;
  }
  return false;
}

function isDuplicateTemplateNameError(err) {
  const parsed = parseMetaError(err);
  const haystack = [
    parsed?.message,
    parsed?.userTitle,
    parsed?.userMessage,
  ].map((value) => cleanString(value).toLowerCase()).filter(Boolean).join(' ');
  return (
    Number(parsed?.subcode) === 2388024
    || (haystack.includes('template') && (
      haystack.includes('already exists')
      || haystack.includes('duplicate')
      || haystack.includes('name is already')
      || haystack.includes('nombre ya existe')
    ))
  );
}

function buildMetaTemplateCheckpointPendingError(cause) {
  const error = new Error('whatsapp_template_meta_checkpoint_pending');
  error.code = 'whatsapp_template_meta_checkpoint_pending';
  error.retryable = true;
  error.cause = cause;
  return error;
}

function parseMetaError(err) {
  const base = err?.response?.data || err?.message || err;
  const nestedError = base?.error?.error || base?.error || base;
  const code = nestedError?.code || null;
  const message = nestedError?.message || String(base?.message || base || '');
  return {
    code,
    subcode: nestedError?.error_subcode || nestedError?.subcode || null,
    message,
    userTitle: nestedError?.error_user_title || null,
    userMessage: nestedError?.error_user_msg || null,
    raw: base,
  };
}

function guessFileNameFromUrl(url) {
  try {
    const parsed = new URL(url);
    const lastPath = parsed.pathname.split('/').filter(Boolean).pop();
    return cleanString(lastPath) || 'template-header-image.jpg';
  } catch {
    return 'template-header-image.jpg';
  }
}

function normalizeImageContentType(value, fallbackName = '') {
  const raw = cleanString(value).split(';')[0].trim().toLowerCase();
  if (['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(raw)) {
    return raw === 'image/jpg' ? 'image/jpeg' : raw;
  }
  const name = cleanString(fallbackName).toLowerCase();
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

async function downloadTemplateHeaderImage(sampleUrl) {
  if (!/^https:\/\//i.test(sampleUrl)) {
    throw new Error('template_image_header_sample_must_be_https');
  }

  const response = await axios.get(sampleUrl, {
    responseType: 'arraybuffer',
    timeout: 30000,
    maxBodyLength: WHATSAPP_TEMPLATE_IMAGE_HEADER_MAX_BYTES,
    maxContentLength: WHATSAPP_TEMPLATE_IMAGE_HEADER_MAX_BYTES,
  });
  const buffer = Buffer.from(response.data || []);
  if (!buffer.length) {
    throw new Error('template_image_header_sample_empty');
  }
  if (buffer.length > WHATSAPP_TEMPLATE_IMAGE_HEADER_MAX_BYTES) {
    throw new Error('template_image_header_sample_too_large');
  }

  const fileName = guessFileNameFromUrl(sampleUrl);
  return {
    buffer,
    fileName,
    contentType: normalizeImageContentType(response.headers?.['content-type'], fileName),
  };
}

async function uploadTemplateHeaderImageHandleToMeta({ accessToken, wabaId, sampleUrl, format = 'IMAGE', logger = console }) {
  if (await brokerTemplateBinding(wabaId)) {
    // AWS downloads the public media without credentials and uploads it to Meta.
    // The CRM neither reads a token nor makes a legacy Meta request.
    const result = await require('../lib/whatsappAuthorizedBrokerClient').templates(wabaId,
      require('../../services/integrations-broker/src/whatsapp-template-management').HEADER,
      { source: sampleUrl, ...(format === 'VIDEO' ? { format } : {}) });
    return result.handle;
  }
  if (format === 'VIDEO') throw new Error('whatsapp_template_video_header_authorized_broker_required');
  const safeAccessToken = cleanString(accessToken);
  if (!safeAccessToken) throw new Error('whatsapp_template_header_upload_missing_access_token');
  if (!META_APP_ID) throw new Error('whatsapp_template_header_upload_missing_meta_app_id');
  const image = await downloadTemplateHeaderImage(sampleUrl);
  const uploadSession = await axios.post(
    graphUrl(`${META_APP_ID}/uploads`),
    null,
    {
      params: {
        file_name: image.fileName,
        file_length: image.buffer.length,
        file_type: image.contentType,
        access_token: safeAccessToken,
      },
      timeout: 30000,
    }
  );

  const uploadSessionId = cleanString(uploadSession?.data?.id);
  if (!uploadSessionId) {
    throw new Error('whatsapp_template_header_upload_session_missing');
  }

  const uploadResponse = await axios.post(
    graphUrl(uploadSessionId),
    image.buffer,
    {
      headers: {
        Authorization: `OAuth ${safeAccessToken}`,
        file_offset: '0',
        'Content-Type': image.contentType,
      },
      timeout: 30000,
      maxBodyLength: WHATSAPP_TEMPLATE_IMAGE_HEADER_MAX_BYTES,
      maxContentLength: WHATSAPP_TEMPLATE_IMAGE_HEADER_MAX_BYTES,
    }
  );

  const mediaHandle = cleanString(uploadResponse?.data?.h || uploadResponse?.data?.handle || uploadResponse?.data?.id);
  if (!mediaHandle) {
    throw new Error('whatsapp_template_header_media_handle_missing');
  }

  logger.info?.('[whatsapp-templates] Media handle de cabecera generado para revision de plantilla', {
    fileName: image.fileName,
    contentType: image.contentType,
    bytes: image.buffer.length,
  });

  return mediaHandle;
}

function replaceImageHeaderHandleInComponents(components, mediaHandle) {
  const safeHandle = cleanString(mediaHandle);
  if (!safeHandle) return components;
  return normalizeTemplateComponentsForMeta(components).map((component) => {
    const type = String(component?.type || '').trim().toUpperCase();
    const format = String(component?.format || '').trim().toUpperCase();
    if (type !== 'HEADER' || !['IMAGE', 'VIDEO'].includes(format)) {
      return component;
    }
    return {
      ...component,
      example: {
        ...(component.example || {}),
        header_handle: [safeHandle],
      },
    };
  });
}

async function prepareTemplateImageHeaderForMeta({ template, accessToken, wabaId, logger = console }) {
  const components = normalizeTemplateComponentsForMeta(template?.components);
  const header = findImageHeaderComponent(components);
  if (!header) {
    return { template: { ...template, components }, issue: null };
  }
  const format = String(header.format).trim().toUpperCase();
  const kind = format.toLowerCase();

  const currentSample = extractImageHeaderSample({ components });
  if (currentSample && !/^https?:\/\//i.test(currentSample)) {
    return { template: { ...template, components }, issue: null };
  }

  const configuredHandle = resolveConfiguredTemplateImageHeaderHandle(format);
  if (configuredHandle) {
    return {
      template: {
        ...template,
        components: replaceImageHeaderHandleInComponents(components, configuredHandle),
      },
      issue: null,
      source: 'env',
    };
  }

  if (!currentSample) {
    return { template: { ...template, components }, issue: `missing_${kind}_header_sample` };
  }

  try {
    const mediaHandle = await uploadTemplateHeaderImageHandleToMeta({
      accessToken, wabaId,
      sampleUrl: currentSample,
      format,
      logger,
    });
    return {
      template: {
        ...template,
        components: replaceImageHeaderHandleInComponents(components, mediaHandle),
      },
      issue: null,
      source: 'meta_upload',
    };
  } catch (err) {
    logger.warn?.('[whatsapp-templates] No se pudo generar media handle para cabecera de plantilla', {
      reason: err?.response?.data || err?.message || err,
    });
    return { template: { ...template, components }, issue: `${kind}_header_sample_upload_failed`, error: err };
  }
}

async function selectCatalogTemplatesByDisciplines(disciplinas, clinicGroupId) {
  const configuration = require('../lib/whatsapp-configuration-template');
  const generic = await WhatsappTemplateCatalog.findAll({
    where: { is_active: true, is_generic: true },
  });
  if (!generic.some(configuration.required)) {
    const [template] = await WhatsappTemplateCatalog.findOrCreate({
      where: { family_key: configuration.family, locale: 'es' },
      defaults: configuration.definition,
    });
    generic.push(template);
  }

  let disciplineTemplates = [];
  if (disciplinas.length) {
    const links = await WhatsappTemplateCatalogDiscipline.findAll({
      where: { disciplina_code: { [Op.in]: disciplinas } },
      attributes: ['template_catalog_id'],
      raw: true,
    });
    const ids = Array.from(new Set(links.map((l) => l.template_catalog_id)));
    if (ids.length) {
      disciplineTemplates = await WhatsappTemplateCatalog.findAll({
        where: { id: { [Op.in]: ids }, is_active: true },
      });
    }
  }

  const templatesById = new Map();
  for (const template of [...generic, ...disciplineTemplates]) {
    if (!isPropdentalAvailabilityCatalog(template)) templatesById.set(template.id, template);
  }
  if (Number(clinicGroupId) === PROPDENTAL_GROUP_ID) {
    const availability = await WhatsappTemplateCatalog.findAll({
      where: { is_active: true, family_key: AVAILABILITY_FAMILY },
    });
    for (const template of availability) templatesById.set(template.id, template);
  }
  return Array.from(templatesById.values());
}

async function getCatalogTemplateById(templateCatalogId) {
  return WhatsappTemplateCatalog.findByPk(templateCatalogId, {
    include: [
      {
        model: WhatsappTemplateCatalogDiscipline,
        as: 'disciplinas',
        attributes: ['id', 'disciplina_code'],
      },
    ],
  });
}

async function createPlaceholderTemplatesForClinic({ clinicId, assignmentScope, groupId }) {
  if (!clinicId) return [];

  const disciplinas = await resolveDisciplines({
    clinicId: assignmentScope === 'clinic' ? clinicId : null,
    groupId: assignmentScope === 'group' ? groupId : null,
  });

  const clinic = await Clinica.findByPk(clinicId, { attributes: ['grupoClinicaId'], raw: true });
  const templates = await selectCatalogTemplatesByDisciplines(disciplinas, clinic?.grupoClinicaId);
  const created = [];

  for (const template of templates) {
    const language = getCatalogTemplateLanguage(template);
    const familyName = getCatalogTechnicalFamilyName(template);
    const existing = await WhatsappTemplate.findOne({
      where: {
        clinic_id: clinicId,
        name: familyName,
        language,
        status: 'SIN_CONECTAR',
      },
    });
    if (existing) continue;

    const row = await WhatsappTemplate.create({
      clinic_id: clinicId,
      waba_id: null,
      name: familyName,
      language,
      category: template.category,
      status: 'SIN_CONECTAR',
      components: normalizeTemplateComponentsForMeta(template.components),
      variables: parseMaybeJson(template.variables) || [],
      catalog_template_id: template.id,
      origin: 'catalog',
      is_active: true,
    });
    created.push(row);
  }

  return created;
}

async function upsertPlaceholderTemplateForClinic({ clinicId, template }) {
  if (!clinicId || !template) return { action: 'skipped' };

  const existing = await findLatestLocalTemplateForClinic({ clinicId, template });

  const payload = {
    clinic_id: clinicId,
    waba_id: null,
    name: getCatalogTechnicalFamilyName(template),
    language: getCatalogTemplateLanguage(template),
    category: template.category,
    status: 'SIN_CONECTAR',
    components: normalizeTemplateComponentsForMeta(template.components),
    variables: parseMaybeJson(template.variables) || [],
    catalog_template_id: template.id,
    origin: 'catalog',
    is_active: isReviewRequestTemplateFamily(template) && !isReviewReminderTemplateFamily(template)
      && existing && !existing.is_active ? false : !!template.is_active,
    rejection_reason: null,
  };

  if (existing) {
    await existing.update(payload);
    return { action: 'updated', row: existing };
  }

  const row = await WhatsappTemplate.create(payload);
  return { action: 'created', row };
}

async function upsertClinicOverrideTemplateForClinic({
  clinicId,
  template,
  technicalName,
  status = WHATSAPP_TEMPLATE_STATUS.PENDING,
  metaTemplateId,
  rejectionReason,
  logger = console,
}) {
  if (!clinicId || !template) return { action: 'skipped' };

  const existing = await findLatestLocalTemplateForClinic({ clinicId, template });
  const initialReview = isReviewRequestTemplateFamily(template) && !isReviewReminderTemplateFamily(template);
  if (initialReview && existing
    && cleanString(existing.status).toUpperCase() === WHATSAPP_TEMPLATE_STATUS.APPROVED
    && cleanString(status).toUpperCase() !== WHATSAPP_TEMPLATE_STATUS.APPROVED
    && !hasSameProviderAcceptedContent(template, existing)) {
    return { action: 'approval_pending' };
  }

  const payload = {
    clinic_id: clinicId,
    waba_id: null,
    name: cleanString(technicalName) || getCatalogTechnicalFamilyName(template),
    language: getCatalogTemplateLanguage(template),
    category: template.category,
    status,
    components: normalizeTemplateComponentsForMeta(template.components),
    variables: parseMaybeJson(template.variables) || [],
    catalog_template_id: template.id,
    origin: 'catalog',
    is_active: initialReview && existing && !existing.is_active ? false : !!template.is_active,
    pending_since_at: [WHATSAPP_TEMPLATE_STATUS.PENDING, 'IN_REVIEW'].includes(
      cleanString(status).toUpperCase(),
    ) ? (existing?.pending_since_at || new Date()) : null,
  };

  if (metaTemplateId !== undefined) {
    payload.meta_template_id = metaTemplateId;
  }

  if (rejectionReason !== undefined) {
    payload.rejection_reason = rejectionReason;
  }

  if (existing) {
    await existing.update(payload);
    return { action: 'updated', row: existing };
  }

  const row = await WhatsappTemplate.create(payload);
  logger.info?.('Creado override local de plantilla WhatsApp para clínica', {
    clinicId,
    templateCatalogId: template.id,
    templateName: template.name,
    status,
  });
  return { action: 'created', row };
}

async function upsertConnectedTemplateForWaba({
  wabaId,
  template,
  technicalName,
  status = WHATSAPP_TEMPLATE_STATUS.PENDING,
  metaTemplateId,
  rejectionReason,
}) {
  if (!wabaId || !template) return { action: 'skipped' };

  const safeTechnicalName = cleanString(technicalName) || getCatalogTechnicalFamilyName(template);
  const payload = {
    waba_id: String(wabaId),
    clinic_id: null,
    name: safeTechnicalName,
    language: getCatalogTemplateLanguage(template),
    category: template.category,
    status,
    components: normalizeTemplateComponentsForMeta(template.components),
    variables: parseMaybeJson(template.variables) || [],
    meta_template_id: metaTemplateId || null,
    catalog_template_id: template.id,
    origin: 'catalog',
    is_active: true,
    rejection_reason: rejectionReason !== undefined ? rejectionReason : null,
    last_synced_at: new Date(),
  };

  const existing = await WhatsappTemplate.findOne({
    where: {
      waba_id: String(wabaId),
      name: safeTechnicalName,
      language: getCatalogTemplateLanguage(template),
    },
    order: [['updatedAt', 'DESC']],
  });

  payload.pending_since_at = [WHATSAPP_TEMPLATE_STATUS.PENDING, 'IN_REVIEW'].includes(
    cleanString(status).toUpperCase(),
  ) ? (existing?.pending_since_at || payload.last_synced_at) : null;

  if (existing) {
    await existing.update(payload);
    return { action: 'updated', row: existing };
  }

  const row = await WhatsappTemplate.create(payload);
  return { action: 'created', row };
}

function buildLocalPendingReasonFromMetaError(err) {
  const parsed = parseMetaError(err);
  const detail = [
    parsed?.userTitle,
    parsed?.userMessage,
    parsed?.message,
  ].map((value) => String(value || '').trim()).filter(Boolean).join(' - ');
  const code = parsed?.code ? ` [${parsed.code}]` : '';
  if (!detail) {
    return `Meta no ha aceptado abrir una revisión nueva para esta plantilla${code}.`;
  }
  return `Meta no ha aceptado abrir una revisión nueva para esta plantilla${code}: ${detail}`;
}

function createMetaTemplateSubmissionError(parsed) {
  const error = new Error('meta_template_submission_failed');
  error.code = 'meta_template_submission_failed';
  error.statusCode = 400;
  error.details = [
    'Meta no aceptó abrir la revisión de esta plantilla por un problema técnico de formato. No la hemos guardado como pendiente para evitar confusión; revisa longitud, variables y formato, o avisa a soporte.',
  ];
  error.metaError = parsed || null;
  return error;
}

async function notifyBulkSendsTemplateApproval(templateRow, logger = console) {
  const plain = templateRow?.get ? templateRow.get({ plain: true }) : templateRow;
  if (String(plain?.status || '').toUpperCase() !== WHATSAPP_TEMPLATE_STATUS.APPROVED) return;
  try {
    const marketingBulkSendsService = require('./marketingBulkSends.service');
    if (typeof marketingBulkSendsService.enqueueAutoDispatchForApprovedTemplate === 'function') {
      await marketingBulkSendsService.enqueueAutoDispatchForApprovedTemplate(templateRow, logger);
    }
  } catch (error) {
    logger.warn?.('[whatsapp-templates] No se pudo notificar aprobación a envíos masivos', {
      template_id: plain?.id || null,
      name: plain?.name || null,
      error: error?.message || error,
    });
  }
}

async function resolveDisciplines({ clinicId, groupId }) {
  if (clinicId) {
    const clinic = await Clinica.findOne({ where: { id_clinica: clinicId }, raw: true });
    const cfg = clinic?.configuracion || {};
    const disciplinas = normalizeDisciplines(cfg.disciplinas);
    return disciplinas.length ? disciplinas : ['dental'];
  }

  if (groupId) {
    const clinics = await Clinica.findAll({ where: { grupoClinicaId: groupId }, raw: true });
    const set = new Set();
    clinics.forEach((c) => {
      const cfg = c?.configuracion || {};
      const list = normalizeDisciplines(cfg.disciplinas);
      (list.length ? list : ['dental']).forEach((d) => set.add(d));
    });
    return Array.from(set);
  }

  return [];
}

async function brokerTemplateBinding(wabaId, clinicId = null) {
  return require('../lib/whatsappAuthorizedBrokerClient').templateBinding(String(wabaId), clinicId);
}
async function templateConnectionAvailable(wabaId, accessToken, clinicId = null) {
  return !!(await brokerTemplateBinding(wabaId,clinicId)) || !!accessToken;
}
async function resolveWabaAssetById(wabaId) {
  const binding = await brokerTemplateBinding(wabaId);
  if (binding) {
    const asset = await ClinicMetaAsset.findByPk(binding.assetId);
    if (asset) { asset.whatsappAuthorizedBinding = binding; return asset; }
  }
  return ClinicMetaAsset.findOne({
    where: {
      isActive: true,
      wabaId,
      assetType: { [Op.in]: ['whatsapp_business_account', 'whatsapp_phone_number'] },
      waAccessToken: {
        [Op.and]: [
          { [Op.ne]: null },
          { [Op.ne]: '' },
        ],
      },
    },
    include: MetaConnection ? [{
      model: MetaConnection,
      as: 'metaConnection',
      attributes: ['id', 'accessToken'],
      required: false,
    }] : [],
    order: [['updatedAt', 'DESC']],
  });
}

async function createTemplateInMeta({ wabaId, accessToken, template, language }) {
  const components = normalizeTemplateComponentsForMeta(template.components);
  const payload = {
    name: cleanString(template.name),
    language,
    category: template.category,
    components: components || [],
  };

  if (await brokerTemplateBinding(wabaId)) return require('../lib/whatsappAuthorizedBrokerClient').templates(wabaId, require('../../services/integrations-broker/src/whatsapp-template-management').CREATE, { template: payload });
  const response = await axios.post(
    graphUrl(`${wabaId}/message_templates`),
    payload,
    { params: { access_token: accessToken } }
  );
  return response.data;
}

async function fetchTemplatesFromMeta({ wabaId, accessToken }) {
  if (await brokerTemplateBinding(wabaId)) {
    const broker = require('../lib/whatsappAuthorizedBrokerClient');
    const operation = require('../../services/integrations-broker/src/whatsapp-template-management').LIST;
    const all=[], seen=new Set(); let after;
    for(let page=0;page<50;page++) {
      const result=await broker.templates(wabaId,operation,after?{after}:{});
      all.push(...result.data);
      if(!result.after)return all;
      if(seen.has(result.after))throw new Error('whatsapp_template_pagination_loop');
      seen.add(result.after);after=result.after;
    }
    throw new Error('whatsapp_template_pagination_limit');
  }
  const items = [];
  const seenCursors = new Set();
  let after = null;

  // Meta pagina incluso con limit=200. Usar el cursor (en vez de paging.next,
  // que contiene el token en la URL) evita perder versiones técnicas antiguas
  // y evita propagar credenciales a logs de errores HTTP.
  for (let page = 0; page < 50; page += 1) {
    const response = await axios.get(graphUrl(`${wabaId}/message_templates`), {
      params: {
        access_token: accessToken,
        limit: 200,
        ...(after ? { after } : {}),
      },
    });
    const pageItems = Array.isArray(response.data?.data) ? response.data.data : [];
    items.push(...pageItems);

    const nextUrl = cleanString(response.data?.paging?.next);
    const nextCursor = cleanString(response.data?.paging?.cursors?.after);
    if (!nextUrl || !nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    after = nextCursor;
  }
  return items;
}

function findRemoteTemplate(items, { name, metaTemplateId, language = null } = {}) {
  const safeName = cleanString(name).toLowerCase();
  const safeMetaTemplateId = cleanString(metaTemplateId);
  const locale = normalizeWhatsappLocale(language);
  const rows = (Array.isArray(items) ? items : []).filter((item) => (
    !locale || normalizeWhatsappLocale(item?.language, { fallback: 'es' }) === locale
  ));
  if (safeMetaTemplateId) {
    const byId = rows.find((item) => cleanString(item?.id) === safeMetaTemplateId);
    if (byId) return byId;
  }
  if (!safeName) return null;
  return rows.find((item) => cleanString(item?.name).toLowerCase() === safeName) || null;
}

async function deleteTemplateInMeta({ wabaId, accessToken, name, metaTemplateId }) {
  if (await brokerTemplateBinding(wabaId)) return require('../lib/whatsappAuthorizedBrokerClient').templates(wabaId, require('../../services/integrations-broker/src/whatsapp-template-management').REMOVE, { name, templateId: String(metaTemplateId) });
  if (!wabaId || !accessToken || !name || !metaTemplateId) {
    throw new Error('missing_meta_template_delete_identity');
  }
  const response = await axios.delete(graphUrl(`${wabaId}/message_templates`), {
    params: {
      access_token: accessToken,
      name,
      hsm_id: metaTemplateId,
    },
  });
  return response.data;
}

async function deleteTemplateInMetaWithAssetCredentials({ asset, wabaId, name, metaTemplateId }) {
  if (asset?.whatsappAuthorizedBinding || await brokerTemplateBinding(wabaId)) return deleteTemplateInMeta({wabaId,name,metaTemplateId});
  const tokens = Array.from(new Set([
    cleanString(asset?.metaConnection?.accessToken),
    cleanString(asset?.waAccessToken),
  ].filter(Boolean)));
  if (!tokens.length) throw new Error('missing_meta_template_delete_credentials');

  let lastError = null;
  for (const accessToken of tokens) {
    try {
      return await deleteTemplateInMeta({ wabaId, accessToken, name, metaTemplateId });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('meta_template_delete_failed');
}

function compactMetaError(error) {
  const parsed = parseMetaError(error);
  const message = [
    parsed?.code ? `Meta ${parsed.code}` : null,
    parsed?.userTitle,
    parsed?.userMessage,
    parsed?.message,
    error?.message,
  ].map((value) => cleanString(value)).filter(Boolean).join(' - ');
  return (message || 'whatsapp_template_auto_resubmit_failed').slice(0, 4000);
}

async function recordAutoResubmitError(templateId, error) {
  const safeTemplateId = Number(templateId || 0);
  if (!Number.isInteger(safeTemplateId) || safeTemplateId <= 0) return;
  await WhatsappTemplate.update({
    auto_resubmit_error: compactMetaError(error),
  }, {
    where: { id: safeTemplateId },
  }).catch(() => null);
}

function isApprovedCurrentCatalogSibling(row, catalog, sourceId = null) {
  if (!row || Number(row.id) === Number(sourceId)) return false;
  return !!(
    row.is_active
    && cleanString(row.status).toUpperCase() === WHATSAPP_TEMPLATE_STATUS.APPROVED
    && cleanString(row.meta_template_id)
    && normalizeWhatsappLocale(row.language, { fallback: 'es' }) === normalizeWhatsappLocale(getCatalogTemplateLanguage(catalog), { fallback: 'es' })
    && isTechnicalTemplateFamilyName(getCatalogTechnicalFamilyName(catalog), row.name)
    && hasSameProviderAcceptedContent(catalog, row)
  );
}

async function loadWabaCatalogFamily({ wabaId, catalog, language = DEFAULT_LANGUAGE }) {
  if (!wabaId || !catalog) return [];
  return WhatsappTemplate.findAll({
    where: {
      waba_id: String(wabaId),
      clinic_id: null,
      language: cleanString(language) || DEFAULT_LANGUAGE,
      [Op.or]: [
        { catalog_template_id: Number(catalog.id) },
        { name: { [Op.like]: `${getCatalogTechnicalFamilyName(catalog)}%` } },
      ],
    },
    order: [['id', 'ASC']],
  });
}

async function resolveClinicOverrideIdsForWaba({ source, catalog }) {
  const overrides = await WhatsappTemplate.findAll({
    where: {
      waba_id: null,
      clinic_id: { [Op.ne]: null },
      catalog_template_id: Number(catalog.id),
      is_active: true,
      [Op.or]: [
        { meta_template_id: source.meta_template_id },
        { name: source.name },
      ],
    },
    attributes: ['id', 'clinic_id'],
    raw: true,
  });
  const clinicIds = Array.from(new Set(
    overrides.map((row) => Number(row.clinic_id)).filter((id) => Number.isInteger(id) && id > 0),
  ));
  if (!clinicIds.length) return [];

  const scopedIds = new Set(await require('./whatsappTemplateScope.service')
    .filterClinicsForWaba(clinicIds, source.waba_id));
  return overrides.filter(row => scopedIds.has(Number(row.clinic_id))).map(row => Number(row.id));
}

async function enqueueStalePendingTemplateResubmissions({ wabaId, now = new Date(), logger = console }) {
  if (!AUTO_RESUBMIT_ENABLED || !wabaId) return { queued: 0, candidates: 0 };

  const rows = await WhatsappTemplate.findAll({
    where: {
      waba_id: String(wabaId),
      clinic_id: null,
      is_active: true,
      status: { [Op.in]: [WHATSAPP_TEMPLATE_STATUS.PENDING, 'IN_REVIEW'] },
      catalog_template_id: { [Op.ne]: null },
    },
    include: [{
      model: WhatsappTemplateCatalog,
      as: 'catalog',
      required: true,
    }],
    order: [['id', 'ASC']],
  });

  let queued = 0;
  let candidates = 0;
  for (const row of rows) {
    const catalog = row.catalog;
    const familyRows = await loadWabaCatalogFamily({ wabaId, catalog, language: row.language });
    const approvedSiblingExists = familyRows.some((sibling) => (
      isApprovedCurrentCatalogSibling(sibling, catalog, row.id)
    ));
    const decision = evaluatePendingTemplateAutoResubmit({
      row,
      catalog,
      now,
      approvedSiblingExists,
      pendingThresholdMs: AUTO_RESUBMIT_PENDING_THRESHOLD_MS || DEFAULT_PENDING_THRESHOLD_MS,
      featureEnabled: AUTO_RESUBMIT_ENABLED,
    });
    if (!decision.eligible) continue;
    candidates += 1;

    const replacementName = resolveNextTechnicalTemplateName(getCatalogTechnicalFamilyName(catalog), familyRows);
    const dedupeScope = buildPendingTemplateResubmitDedupeScope(row);
    if (!replacementName || !dedupeScope) continue;

    const job = await db.sequelize.transaction(async (transaction) => {
      const cutoff = new Date(now.getTime() - AUTO_RESUBMIT_PENDING_THRESHOLD_MS);
      const [claimed] = await WhatsappTemplate.update({
        auto_resubmit_attempt_count: 1,
        auto_resubmit_attempted_at: now,
        auto_resubmit_error: null,
      }, {
        where: {
          id: row.id,
          waba_id: String(wabaId),
          is_active: true,
          status: { [Op.in]: [WHATSAPP_TEMPLATE_STATUS.PENDING, 'IN_REVIEW'] },
          auto_resubmit_attempt_count: 0,
          superseded_by_template_id: null,
          pending_since_at: { [Op.lt]: cutoff },
        },
        transaction,
      });
      if (!claimed) return null;

      let plannedReplacement = await WhatsappTemplate.findOne({
        where: {
          waba_id: String(wabaId),
          name: replacementName,
          language: row.language || DEFAULT_LANGUAGE,
        },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const plannedPayload = {
        waba_id: String(wabaId),
        clinic_id: null,
        name: replacementName,
        language: row.language || DEFAULT_LANGUAGE,
        category: catalog.category,
        status: WHATSAPP_TEMPLATE_STATUS.LOCAL_PENDING,
        components: normalizeTemplateComponentsForMeta(catalog.components),
        variables: parseMaybeJson(catalog.variables) || [],
        meta_template_id: null,
        catalog_template_id: catalog.id,
        origin: 'catalog',
        rejection_reason: 'Reenvío automático preparado; pendiente de apertura en Meta.',
        is_active: false,
        pending_since_at: null,
        auto_resubmit_attempt_count: 1,
        auto_resubmit_attempted_at: now,
        resubmitted_from_template_id: row.id,
        superseded_by_template_id: null,
        auto_resubmit_error: null,
      };
      if (plannedReplacement) {
        if (!hasSameMetaFacingContent(catalog, plannedReplacement)) {
          throw new Error('stale_pending_replacement_name_contract_conflict');
        }
        await plannedReplacement.update({
          catalog_template_id: catalog.id,
          auto_resubmit_attempt_count: 1,
          auto_resubmit_attempted_at: now,
          resubmitted_from_template_id: row.id,
          superseded_by_template_id: null,
          auto_resubmit_error: null,
        }, { transaction });
      } else {
        plannedReplacement = await WhatsappTemplate.create(plannedPayload, { transaction });
      }

      return jobRequestsService.enqueueJobRequest({
        type: 'whatsapp_template_create',
        priority: 'high',
        origin: 'whatsapp_template_auto_resubmit',
        maxAttempts: 3,
        payload: {
          mode: 'resubmit_stale_pending',
          source_template_id: row.id,
          replacement_template_id: plannedReplacement.id,
          wabaId: String(wabaId),
          replacement_name: replacementName,
          __dedupe_scope: dedupeScope,
        },
      }, { transaction });
    });

    if (job) {
      queued += 1;
      logger.info?.('[whatsapp-templates] Reenvío automático encolado para plantilla pendiente', {
        source_template_id: row.id,
        waba_id: String(wabaId),
        replacement_name: replacementName,
        pending_since_at: row.pending_since_at,
        job_request_id: job.id,
      });
    }
  }

  return { queued, candidates };
}

async function recoverSourceApprovedDuringCleanup({ source, replacement, remoteSource }) {
  const catalog = await WhatsappTemplateCatalog.findByPk(source.catalog_template_id);
  if (!catalog || !replacement) {
    throw new Error('approved_source_recovery_missing_catalog_or_replacement');
  }
  const overrideIds = await resolveClinicOverrideIdsForWaba({ source: replacement, catalog });
  const now = new Date();

  await db.sequelize.transaction(async (transaction) => {
    const lockedSource = await WhatsappTemplate.findByPk(source.id, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    const lockedReplacement = await WhatsappTemplate.findByPk(replacement.id, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!lockedSource || !lockedReplacement) {
      throw new Error('approved_source_recovery_rows_missing');
    }
    await lockedSource.update({
      status: WHATSAPP_TEMPLATE_STATUS.APPROVED,
      category: remoteSource.category || catalog.category,
      components: remoteSource.components || catalog.components,
      meta_template_id: remoteSource.id || source.meta_template_id,
      rejection_reason: null,
      is_active: true,
      pending_since_at: null,
      superseded_by_template_id: null,
      auto_resubmit_error: null,
      last_synced_at: now,
    }, { transaction });
    await lockedReplacement.update({
      is_active: false,
      superseded_by_template_id: source.id,
      auto_resubmit_error: null,
      rejection_reason: 'Reenvío automático retirado: Meta aprobó la plantilla original antes de eliminarla.',
      last_synced_at: now,
    }, { transaction });
    if (overrideIds.length) {
      await WhatsappTemplate.update({
        name: source.name,
        language: source.language || DEFAULT_LANGUAGE,
        category: remoteSource.category || catalog.category,
        status: WHATSAPP_TEMPLATE_STATUS.APPROVED,
        components: normalizeTemplateComponentsForMeta(catalog.components),
        variables: parseMaybeJson(catalog.variables) || [],
        meta_template_id: remoteSource.id || source.meta_template_id,
        rejection_reason: null,
        pending_since_at: null,
        resubmitted_from_template_id: null,
        superseded_by_template_id: null,
        auto_resubmit_error: null,
        last_synced_at: now,
      }, {
        where: { id: { [Op.in]: overrideIds }, is_active: true },
        transaction,
      });
    }
  });

  return {
    source_reactivated_after_approval_race: true,
    recovered_override_count: overrideIds.length,
  };
}

async function cleanupSupersededRemoteTemplate({ source, replacement, asset }) {
  const remoteItems = await fetchTemplatesFromMeta({
    wabaId: source.waba_id,
    accessToken: asset.waAccessToken,
  });
  const remoteSource = findRemoteTemplate(remoteItems, {
    name: source.name,
    metaTemplateId: source.meta_template_id,
    language: source.language,
  });
  if (!remoteSource) {
    await source.update({ auto_resubmit_error: null });
    return { deleted_old_remote: false, old_remote_already_absent: true };
  }

  if (cleanString(remoteSource.status).toUpperCase() === WHATSAPP_TEMPLATE_STATUS.APPROVED) {
    const recovery = await recoverSourceApprovedDuringCleanup({
      source,
      replacement,
      remoteSource,
    });
    const cancelledReplacement = await cancelPlannedReplacement({
      source,
      replacementTemplateId: replacement?.id,
      replacementName: replacement?.name,
      asset,
      reason: 'source_approved_during_cleanup',
    });
    return {
      deleted_old_remote: false,
      old_remote_already_absent: false,
      old_remote_became_approved: true,
      ...recovery,
      ...cancelledReplacement,
    };
  }

  try {
    await deleteTemplateInMetaWithAssetCredentials({
      asset,
      wabaId: source.waba_id,
      name: source.name,
      metaTemplateId: source.meta_template_id,
    });
    await source.update({ auto_resubmit_error: null });
    return { deleted_old_remote: true, old_remote_already_absent: false };
  } catch (error) {
    await recordAutoResubmitError(source.id, error);
    error.autoResubmitCleanupOnly = true;
    error.replacementTemplateId = replacement?.id || source.superseded_by_template_id || null;
    throw error;
  }
}

async function findPlannedReplacement({ source, replacementTemplateId, replacementName }) {
  const safeReplacementTemplateId = Number(replacementTemplateId || 0);
  if (Number.isInteger(safeReplacementTemplateId) && safeReplacementTemplateId > 0) {
    const byId = await WhatsappTemplate.findByPk(safeReplacementTemplateId);
    if (
      byId
      && String(byId.waba_id || '') === String(source.waba_id || '')
      && Number(byId.resubmitted_from_template_id || 0) === Number(source.id)
    ) {
      return byId;
    }
  }
  return WhatsappTemplate.findOne({
    where: {
      waba_id: String(source.waba_id),
      name: replacementName,
      resubmitted_from_template_id: source.id,
      auto_resubmit_attempt_count: { [Op.gte]: 1 },
    },
    order: [['id', 'DESC']],
  });
}

async function cancelPlannedReplacement({
  source,
  replacementTemplateId,
  replacementName,
  asset,
  reason,
}) {
  const planned = await findPlannedReplacement({
    source,
    replacementTemplateId,
    replacementName,
  });
  if (!planned) return { cancelled_replacement: false, replacement_not_found: true };

  const cancellationReason = cleanString(reason) || 'source_no_longer_requires_resubmit';
  const markCancelled = async (error = null) => planned.update({
    is_active: false,
    superseded_by_template_id: source.id,
    auto_resubmit_error: error ? compactMetaError(error) : null,
    rejection_reason: `Reenvío automático cancelado: ${cancellationReason}.`,
  });

  const remoteItems = await fetchTemplatesFromMeta({
    wabaId: source.waba_id,
    accessToken: asset.waAccessToken,
  });
  const remotePlanned = findRemoteTemplate(remoteItems, {
    name: planned.name,
    metaTemplateId: planned.meta_template_id,
    language: planned.language || source.language,
  });
  if (!remotePlanned) {
    await markCancelled();
    return {
      cancelled_replacement: true,
      replacement_template_id: planned.id,
      replacement_remote_deleted: false,
      replacement_remote_already_absent: true,
    };
  }

  try {
    await deleteTemplateInMetaWithAssetCredentials({
      asset,
      wabaId: source.waba_id,
      name: remotePlanned.name || planned.name,
      metaTemplateId: remotePlanned.id || planned.meta_template_id,
    });
    await markCancelled();
    return {
      cancelled_replacement: true,
      replacement_template_id: planned.id,
      replacement_remote_deleted: true,
      replacement_remote_already_absent: false,
    };
  } catch (error) {
    await markCancelled(error).catch(() => null);
    await recordAutoResubmitError(source.id, error);
    error.autoResubmitCleanupOnly = true;
    error.replacementTemplateId = planned.id;
    throw error;
  }
}

async function runStalePendingTemplateResubmission(payload = {}) {
  const sourceTemplateId = Number(payload.source_template_id || payload.sourceTemplateId || 0);
  const plannedReplacementTemplateId = Number(
    payload.replacement_template_id || payload.replacementTemplateId || 0,
  ) || null;
  const expectedWabaId = cleanString(payload.wabaId || payload.waba_id);
  const replacementName = cleanString(payload.replacement_name || payload.replacementName);
  if (!Number.isInteger(sourceTemplateId) || sourceTemplateId <= 0 || !expectedWabaId || !replacementName) {
    throw new Error('invalid_stale_pending_resubmit_payload');
  }

  let source = await WhatsappTemplate.findByPk(sourceTemplateId);
  if (!source || String(source.waba_id || '') !== expectedWabaId) {
    return { skipped: true, reason: 'source_template_not_found', source_template_id: sourceTemplateId };
  }
  const asset = await resolveWabaAssetById(expectedWabaId);
  if (!AUTO_RESUBMIT_ENABLED) {
    let cancellation = {};
    let canReleaseClaim = false;
    if (asset?.waAccessToken || asset?.whatsappAuthorizedBinding) {
      cancellation = await cancelPlannedReplacement({
        source,
        replacementTemplateId: plannedReplacementTemplateId,
        replacementName,
        asset,
        reason: 'feature_disabled',
      });
      canReleaseClaim = true;
    } else {
      const planned = await findPlannedReplacement({
        source,
        replacementTemplateId: plannedReplacementTemplateId,
        replacementName,
      });
      if (planned) {
        await planned.update({
          is_active: false,
          superseded_by_template_id: source.id,
          rejection_reason: 'Reenvío automático cancelado: feature_disabled.',
        });
      }
    }
    if (canReleaseClaim) {
      await WhatsappTemplate.update({
        auto_resubmit_attempt_count: 0,
        auto_resubmit_attempted_at: null,
        auto_resubmit_error: null,
      }, {
        where: {
          id: source.id,
          superseded_by_template_id: null,
          status: { [Op.in]: [WHATSAPP_TEMPLATE_STATUS.PENDING, 'IN_REVIEW'] },
        },
      });
    }
    return {
      skipped: true,
      reason: 'feature_disabled',
      source_template_id: sourceTemplateId,
      claim_released: canReleaseClaim,
      ...cancellation,
    };
  }

  if (!asset?.waAccessToken && !asset?.whatsappAuthorizedBinding) {
    throw new Error('stale_pending_resubmit_missing_active_waba_credentials');
  }

  if (source.superseded_by_template_id) {
    const replacement = await WhatsappTemplate.findByPk(source.superseded_by_template_id);
    const cleanup = await cleanupSupersededRemoteTemplate({ source, replacement, asset });
    return {
      source_template_id: source.id,
      replacement_template_id: replacement?.id || source.superseded_by_template_id,
      resumed_cleanup_only: true,
      ...cleanup,
    };
  }

  // Releer Meta antes de crear evita sustituir una plantilla que haya sido
  // aprobada mientras el JobRequest esperaba turno.
  await syncTemplatesForWaba({ wabaId: expectedWabaId, accessToken: asset.waAccessToken });
  source = await WhatsappTemplate.findByPk(sourceTemplateId);
  if (!source) {
    return { skipped: true, reason: 'source_template_not_found_after_sync', source_template_id: sourceTemplateId };
  }
  if (source.superseded_by_template_id) {
    const replacement = await WhatsappTemplate.findByPk(source.superseded_by_template_id);
    const cleanup = await cleanupSupersededRemoteTemplate({ source, replacement, asset });
    return {
      source_template_id: source.id,
      replacement_template_id: replacement?.id || source.superseded_by_template_id,
      resumed_cleanup_only: true,
      ...cleanup,
    };
  }

  const sourceStatus = cleanString(source.status).toUpperCase();
  if (![WHATSAPP_TEMPLATE_STATUS.PENDING, 'IN_REVIEW'].includes(sourceStatus) || !source.is_active) {
    const reason = sourceStatus === WHATSAPP_TEMPLATE_STATUS.APPROVED
      ? 'source_approved_before_resubmit'
      : 'source_no_longer_pending';
    const cancellation = await cancelPlannedReplacement({
      source,
      replacementTemplateId: plannedReplacementTemplateId,
      replacementName,
      asset,
      reason,
    });
    return {
      skipped: true,
      reason,
      source_template_id: source.id,
      source_status: sourceStatus,
      ...cancellation,
    };
  }

  const catalog = await WhatsappTemplateCatalog.findByPk(source.catalog_template_id);
  if (!catalog || !catalog.is_active || !hasSameProviderAcceptedContent(catalog, source)) {
    const cancellation = await cancelPlannedReplacement({
      source,
      replacementTemplateId: plannedReplacementTemplateId,
      replacementName,
      asset,
      reason: 'catalog_contract_no_longer_current',
    });
    return {
      skipped: true,
      reason: 'catalog_contract_no_longer_current',
      source_template_id: source.id,
      ...cancellation,
    };
  }
  const familyRows = await loadWabaCatalogFamily({
    wabaId: expectedWabaId,
    catalog,
    language: source.language,
  });
  if (familyRows.some((sibling) => isApprovedCurrentCatalogSibling(sibling, catalog, source.id))) {
    const cancellation = await cancelPlannedReplacement({
      source,
      replacementTemplateId: plannedReplacementTemplateId,
      replacementName,
      asset,
      reason: 'approved_sibling_exists',
    });
    return {
      skipped: true,
      reason: 'approved_sibling_exists',
      source_template_id: source.id,
      ...cancellation,
    };
  }
  if (!isTechnicalTemplateFamilyName(getCatalogTechnicalFamilyName(catalog), replacementName) || replacementName === source.name) {
    throw new Error('invalid_stale_pending_replacement_name');
  }

  let remoteItems = await fetchTemplatesFromMeta({
    wabaId: expectedWabaId,
    accessToken: asset.waAccessToken,
  });
  let remoteReplacement = findRemoteTemplate(remoteItems, {
    name: replacementName,
    language: source.language,
  });
  const remoteApprovedSibling = remoteItems.find((item) => (
    cleanString(item?.status).toUpperCase() === WHATSAPP_TEMPLATE_STATUS.APPROVED
    && normalizeWhatsappLocale(item?.language, { fallback: 'es' }) === normalizeWhatsappLocale(getCatalogTemplateLanguage(catalog), { fallback: 'es' })
    && isTechnicalTemplateFamilyName(getCatalogTechnicalFamilyName(catalog), item?.name)
    && hasSameProviderAcceptedContent(catalog, item)
    && cleanString(item?.id) !== cleanString(remoteReplacement?.id)
  ));
  if (remoteApprovedSibling) {
    await syncTemplatesForWaba({ wabaId: expectedWabaId, accessToken: asset.waAccessToken });
    source = await WhatsappTemplate.findByPk(source.id);
    const cancellation = await cancelPlannedReplacement({
      source,
      replacementTemplateId: plannedReplacementTemplateId,
      replacementName,
      asset,
      reason: cleanString(remoteApprovedSibling.id) === cleanString(source.meta_template_id)
        ? 'source_approved_before_resubmit'
        : 'approved_sibling_exists',
    });
    return {
      skipped: true,
      reason: cleanString(remoteApprovedSibling.id) === cleanString(source.meta_template_id)
        ? 'source_approved_before_resubmit'
        : 'approved_sibling_exists',
      source_template_id: source.id,
      approved_meta_template_id: remoteApprovedSibling.id || null,
      ...cancellation,
    };
  }
  let preparedTemplate = null;
  if (remoteReplacement && !hasSameProviderAcceptedContent(catalog, remoteReplacement)) {
    const error = new Error('stale_pending_replacement_name_contract_conflict');
    await recordAutoResubmitError(source.id, error);
    throw error;
  }
  if (!remoteReplacement) {
    preparedTemplate = await prepareTemplateImageHeaderForMeta({
      template: buildTemplateForTechnicalName(catalog, replacementName),
      wabaId: expectedWabaId, accessToken: asset.waAccessToken,
      logger: console,
    });
    const imageIssue = preparedTemplate.issue || getImageHeaderSampleIssue(preparedTemplate.template);
    if (imageIssue) {
      const error = new Error(`stale_pending_resubmit_${imageIssue}`);
      await recordAutoResubmitError(source.id, error);
      throw error;
    }
    try {
      const metaResponse = await createTemplateInMeta({
        wabaId: expectedWabaId,
        accessToken: asset.waAccessToken,
        template: preparedTemplate.template,
        language: source.language || DEFAULT_LANGUAGE,
      });
      remoteReplacement = {
        id: metaResponse?.id || null,
        name: replacementName,
        language: source.language || DEFAULT_LANGUAGE,
        category: catalog.category,
        status: metaResponse?.status || WHATSAPP_TEMPLATE_STATUS.PENDING,
        components: preparedTemplate.template.components,
      };
    } catch (error) {
      await recordAutoResubmitError(source.id, error);
      throw error;
    }
  }
  if (!cleanString(remoteReplacement?.id)) {
    const error = new Error('stale_pending_resubmit_missing_meta_template_id');
    await recordAutoResubmitError(source.id, error);
    throw error;
  }

  // Cierra la carrera entre la preparación/creación de la cabecera y la
  // aprobación del source. Nunca degradar una cobertura que Meta acaba de
  // aprobar sustituyéndola por otra versión todavía pendiente.
  const latestRemoteItems = await fetchTemplatesFromMeta({
    wabaId: expectedWabaId,
    accessToken: asset.waAccessToken,
  });
  const latestRemoteReplacement = findRemoteTemplate(latestRemoteItems, {
    name: replacementName,
    metaTemplateId: remoteReplacement.id,
    language: source.language,
  });
  if (latestRemoteReplacement) {
    remoteReplacement = latestRemoteReplacement;
  }
  const lateApprovedSibling = latestRemoteItems.find((item) => (
    cleanString(item?.status).toUpperCase() === WHATSAPP_TEMPLATE_STATUS.APPROVED
    && normalizeWhatsappLocale(item?.language, { fallback: 'es' }) === normalizeWhatsappLocale(getCatalogTemplateLanguage(catalog), { fallback: 'es' })
    && isTechnicalTemplateFamilyName(getCatalogTechnicalFamilyName(catalog), item?.name)
    && hasSameProviderAcceptedContent(catalog, item)
    && cleanString(item?.id) !== cleanString(remoteReplacement.id)
  ));
  if (lateApprovedSibling) {
    await syncTemplatesForWaba({ wabaId: expectedWabaId, accessToken: asset.waAccessToken });
    source = await WhatsappTemplate.findByPk(source.id);
    const reason = cleanString(lateApprovedSibling.id) === cleanString(source.meta_template_id)
      ? 'source_approved_during_resubmit'
      : 'approved_sibling_during_resubmit';
    const cancellation = await cancelPlannedReplacement({
      source,
      replacementTemplateId: plannedReplacementTemplateId,
      replacementName,
      asset,
      reason,
    });
    return {
      skipped: true,
      reason,
      source_template_id: source.id,
      approved_meta_template_id: lateApprovedSibling.id || null,
      ...cancellation,
    };
  }

  const now = new Date();
  const replacementStatus = mapRemoteStatusToLocalStatus(remoteReplacement.status);
  const overrideIds = await resolveClinicOverrideIdsForWaba({ source, catalog });
  const replacement = await db.sequelize.transaction(async (transaction) => {
    const lockedSource = await WhatsappTemplate.findByPk(source.id, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (lockedSource.superseded_by_template_id) {
      return WhatsappTemplate.findByPk(lockedSource.superseded_by_template_id, { transaction });
    }
    const lockedStatus = cleanString(lockedSource.status).toUpperCase();
    if (![WHATSAPP_TEMPLATE_STATUS.PENDING, 'IN_REVIEW'].includes(lockedStatus) || !lockedSource.is_active) {
      return null;
    }

    let next = await WhatsappTemplate.findOne({
      where: {
        waba_id: expectedWabaId,
        name: replacementName,
        language: remoteReplacement.language || source.language || DEFAULT_LANGUAGE,
      },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    const replacementPayload = {
      waba_id: expectedWabaId,
      clinic_id: null,
      name: replacementName,
      language: remoteReplacement.language || source.language || DEFAULT_LANGUAGE,
      category: remoteReplacement.category || catalog.category,
      status: replacementStatus,
      components: remoteReplacement.components || preparedTemplate?.template?.components || catalog.components,
      variables: parseMaybeJson(catalog.variables) || [],
      meta_template_id: remoteReplacement.id,
      catalog_template_id: catalog.id,
      origin: 'catalog',
      rejection_reason: remoteReplacement.rejected_reason || remoteReplacement.rejection_reason || null,
      is_active: true,
      pending_since_at: [WHATSAPP_TEMPLATE_STATUS.PENDING, 'IN_REVIEW'].includes(replacementStatus) ? now : null,
      auto_resubmit_attempt_count: 1,
      auto_resubmit_attempted_at: lockedSource.auto_resubmit_attempted_at || now,
      resubmitted_from_template_id: lockedSource.id,
      superseded_by_template_id: null,
      auto_resubmit_error: null,
      last_synced_at: now,
    };
    if (next) {
      await next.update(replacementPayload, { transaction });
    } else {
      next = await WhatsappTemplate.create(replacementPayload, { transaction });
    }

    await lockedSource.update({
      is_active: false,
      superseded_by_template_id: next.id,
      auto_resubmit_error: null,
    }, { transaction });

    if (overrideIds.length) {
      await WhatsappTemplate.update({
        name: replacementName,
        language: replacementPayload.language,
        category: replacementPayload.category,
        status: replacementStatus,
        components: normalizeTemplateComponentsForMeta(catalog.components),
        variables: parseMaybeJson(catalog.variables) || [],
        meta_template_id: remoteReplacement.id,
        rejection_reason: replacementPayload.rejection_reason,
        pending_since_at: replacementPayload.pending_since_at,
        auto_resubmit_attempt_count: 1,
        auto_resubmit_attempted_at: replacementPayload.auto_resubmit_attempted_at,
        resubmitted_from_template_id: lockedSource.id,
        auto_resubmit_error: null,
        last_synced_at: now,
      }, {
        where: {
          id: { [Op.in]: overrideIds },
          is_active: true,
          status: { [Op.in]: [WHATSAPP_TEMPLATE_STATUS.PENDING, 'IN_REVIEW'] },
        },
        transaction,
      });
    }
    return next;
  });

  if (!replacement) {
    source = await WhatsappTemplate.findByPk(source.id);
    const cancellation = await cancelPlannedReplacement({
      source,
      replacementTemplateId: plannedReplacementTemplateId,
      replacementName,
      asset,
      reason: 'source_changed_during_resubmit',
    });
    return {
      skipped: true,
      reason: 'source_changed_during_resubmit',
      source_template_id: source.id,
      ...cancellation,
    };
  }

  source = await WhatsappTemplate.findByPk(source.id);
  const cleanup = await cleanupSupersededRemoteTemplate({ source, replacement, asset });
  return {
    source_template_id: source.id,
    replacement_template_id: replacement.id,
    replacement_meta_template_id: replacement.meta_template_id,
    replacement_name: replacement.name,
    replacement_status: replacement.status,
    overrides_updated: overrideIds.length,
    ...cleanup,
  };
}

function extractTemplateBodyText(components) {
  const parsed = parseMaybeJson(components) || [];
  const body = Array.isArray(parsed)
    ? parsed.find((component) => String(component?.type || '').toUpperCase() === 'BODY')
    : null;
  return body?.text || '';
}

function buildTemplateSnapshot(template) {
  if (!template) return null;
  const plain = template.get ? template.get({ plain: true }) : template;
  return {
    id: plain.id,
    name: plain.name,
    display_name: plain.catalog?.display_name || plain.display_name || plain.name,
    status: plain.status,
    rejection_reason: plain.rejection_reason || null,
    language: plain.language || DEFAULT_LANGUAGE,
    body: extractTemplateBodyText(plain.components),
    variables: Array.isArray(plain.variables) ? plain.variables : [],
    captured_at: new Date().toISOString(),
  };
}

async function replaceTemplateInEditableBulkSends({ oldTemplateId, newTemplate, transaction = null }) {
  const oldId = Number(oldTemplateId || 0);
  if (!oldId || !MarketingPatientList || !newTemplate) return true;

  const snapshot = buildTemplateSnapshot(newTemplate);
  const newId = Number(snapshot?.id || 0);
  if (!newId) return true;

  const lists = await MarketingPatientList.findAll({
    where: {
      objective_id: 'mass_sends',
      status: { [Op.in]: ['draft', 'prepared'] },
      [Op.or]: [
        db.sequelize.where(
          db.sequelize.cast(db.sequelize.json('criteria.whatsapp_template_id'), 'UNSIGNED'),
          oldId
        ),
        db.sequelize.where(
          db.sequelize.cast(db.sequelize.json('template_snapshot.id'), 'UNSIGNED'),
          oldId
        ),
      ],
    },
    transaction,
    ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}),
  });

  for (const list of lists) {
    await list.update({
      template_snapshot: snapshot,
      criteria: {
        ...(list.criteria || {}),
        whatsapp_template_id: newId,
      },
      safety_gates: {
        ...(list.safety_gates || {}),
        approved_template: false,
      },
    }, { transaction });
  }
  return true;
}

async function enqueueCustomSubmissionSync(row, input) {
  return enqueueSyncTemplatesJob({ wabaId: row.waba_id,
    customSubmissionId: Number(row.id),
    replicaTargets: input.replicaTargets,
    customReplacement: input.replaceTemplateId ? { oldTemplateId: Number(input.replaceTemplateId),
      newTemplateId: Number(row.id), createdByUserId: Number(input.createdByUserId), clinicId: Number(input.clinicId) || null } : null,
  }, { delayMs: 15 * 60 * 1000 });
}

async function reconcileCustomReplacement(row, input) {
  if (!input.replaceTemplateId || !row.meta_template_id || ['REJECTED', 'DISAPPROVED'].includes(String(row.status).toUpperCase())) return;
  await db.sequelize.transaction(async transaction => {
    const rows=await WhatsappTemplate.findAll({where:{id:{[Op.in]:[Number(input.replaceTemplateId),Number(row.id)]}},
      order:[['id','ASC']],transaction,lock:transaction.LOCK.UPDATE});
    const current=rows.find(value=>Number(value.id)===Number(row.id)),previous=rows.find(value=>Number(value.id)===Number(input.replaceTemplateId));
    // An older follow-up job must never restore a version replaced meanwhile.
    if (current && (current.is_active === false || current.is_active === 0 || current.superseded_by_template_id || current.retired_at)) return;
    if (!current || !previous || Number(previous.created_by_user_id)!==Number(input.createdByUserId)
      || Number(current.created_by_user_id)!==Number(input.createdByUserId) || String(previous.waba_id)!==String(current.waba_id)
      || String(current.waba_id)!==String(row.waba_id) || Number(current.clinic_id||0)!==Number(input.clinicId||0)
      || previous.clinic_id!=null && Number(previous.clinic_id)!==Number(input.clinicId)
      || previous.superseded_by_template_id && Number(previous.superseded_by_template_id)!==Number(current.id)) throw Error('template_replacement_scope_changed');
    await replaceTemplateInEditableBulkSends({ oldTemplateId: previous.id, newTemplate: current, transaction });
    await WhatsappTemplate.update({ is_active: false, superseded_by_template_id: current.id }, {
      where: { id: previous.id, waba_id: current.waba_id, created_by_user_id: input.createdByUserId }, transaction,
    });
  });
}

async function createCustomTemplateForClinic(input) {
  return require('../lib/whatsapp-custom-submission').runCustomSubmission(input, {
    acquire: wabaId => acquireWabaCatalogCreationLease(wabaId, { sequelizeInstance: db.sequelize, waitSeconds: 0 }),
    find: where => WhatsappTemplate.findOne({ where }),
    create: createCustomTemplateWithLease,
    reconcile: reconcileCustomReplacement,
    enqueue: enqueueCustomSubmissionSync,
  });
}

async function createCustomTemplateWithLease({
  clinicId,
  wabaId,
  accessToken,
  displayName,
  bodyText,
  headerImageUrl = null,
  campaignImage = null,
  sourceComponents = null,
  replicaTargets = [],
  category = 'UTILITY',
  language = DEFAULT_LANGUAGE,
  variables = [],
  templateUsage = null,
  replaceTemplateId = null,
  createdByUserId = null,
  technicalName = null,
  existingRow = null,
  buttons = undefined,
  bulkOptOut = false,
  preserveBulkOptOut = false,
}) {
  const safeClinicId = Number(clinicId || 0) || null;
  const safeWabaId = cleanString(wabaId);
  const safeAccessToken = cleanString(accessToken);
  const safeDisplayName = cleanString(displayName) || 'Plantilla WhatsApp';
  const safeBodyText = cleanString(bodyText);
  const safeHeaderImageUrl = cleanString(headerImageUrl);
  const safeCategory = String(category || '').trim().toUpperCase() === 'MARKETING' ? 'MARKETING' : 'UTILITY';
  const safeTemplateUsage = cleanString(templateUsage).toLowerCase();
  if (!safeWabaId || !await templateConnectionAvailable(safeWabaId,safeAccessToken,safeClinicId)) {
    throw new Error('missing_waba_credentials');
  }
  if (!safeBodyText) {
    throw new Error('template_body_required');
  }
  const safeReplaceTemplateId = Number(replaceTemplateId || 0) || null;
  const parsedCreatedByUserId = Number(createdByUserId || 0);
  const safeCreatedByUserId = Number.isInteger(parsedCreatedByUserId) && parsedCreatedByUserId > 0
    ? parsedCreatedByUserId
    : null;
  if (!safeCreatedByUserId) {
    const error = new Error('template_creator_required');
    error.code = 'template_creator_required';
    error.statusCode = 401;
    throw error;
  }

  let replacedTemplate = null;
  if (safeReplaceTemplateId) {
    replacedTemplate = await WhatsappTemplate.findByPk(safeReplaceTemplateId);
    if (!replacedTemplate || replacedTemplate.is_active === false) {
      const error = new Error('template_not_found');
      error.code = 'template_not_found';
      error.statusCode = 404;
      throw error;
    }
    if (
      Number(replacedTemplate.created_by_user_id || 0) !== safeCreatedByUserId
      || String(replacedTemplate.waba_id || '') !== safeWabaId
    ) {
      const error = new Error('template_owner_forbidden');
      error.code = 'template_owner_forbidden';
      error.statusCode = 403;
      throw error;
    }
  }

  const contract = buildVariableContractFromBody(safeBodyText, variables);
  const validationIssues = validateTemplateBodyForMeta(contract.body);
  if (validationIssues.length) {
    throw createTemplateValidationError(validationIssues);
  }
  const bodyComponent = {
    type: 'BODY',
    text: contract.body,
    ...(contract.variables.length ? {
      example: {
        body_text: [contract.variables.map((variable) => variable.example || variable.name)],
      },
    } : {}),
  };
  // An edit applies the selected version to every account, including older copies
  // whose buttons or header were changed independently.
  const previousComponents = sourceComponents || replacedTemplate?.components;
  let extraComponents = buttons === undefined && previousComponents
    ? normalizeTemplateComponentsForMeta(previousComponents).filter(component => String(component.type).toUpperCase() === 'BUTTONS')
    : buildCustomTemplateExtraComponents({ templateUsage: safeTemplateUsage });
  if (buttons !== undefined) {
    const replies = require('../lib/whatsapp-template-buttons').normalizeQuickReplyButtons(buttons);
    if (replies.length) extraComponents.push({ type: 'BUTTONS', buttons: replies });
  }
  const bulkOptOutButtons = require('../lib/whatsapp-bulk-opt-out');
  if (bulkOptOut || preserveBulkOptOut || bulkOptOutButtons.buttonIndex({ language, components: previousComponents }) >= 0) {
    extraComponents = bulkOptOutButtons.requireOptOutButton(extraComponents, language);
  }
  const safeTechnicalName = cleanString(technicalName)
    ? normalizeTemplateKey(technicalName).slice(0, 100)
    : buildCustomTemplateTechnicalName(safeDisplayName);
  if (safeHeaderImageUrl && !/^https:\/\//i.test(safeHeaderImageUrl)) {
    const error = new Error('La imagen de cabecera debe usar una URL HTTPS publica.');
    error.code = 'invalid_template_header_image_url';
    error.statusCode = 400;
    throw error;
  }
  const previousHeader = normalizeTemplateComponentsForMeta(previousComponents)
    .find(component => String(component.type).toUpperCase() === 'HEADER');
  const { imageHeader, withCampaignImage } = require('../lib/whatsapp-campaign-image');
  const retainedImage = campaignImage || (!safeHeaderImageUrl && imageHeader(previousComponents)?.campaign_image) || null;
  const imageUrl = safeHeaderImageUrl || retainedImage?.url;
  const imageHeaderComponents = imageUrl ? [{
    type: 'HEADER',
    format: 'IMAGE',
    example: {
      header_handle: [imageUrl],
    },
  }] : (previousHeader ? [previousHeader] : []);
  const draftTemplate = {
    name: safeTechnicalName,
    category: safeCategory,
    components: [...imageHeaderComponents, bodyComponent, ...extraComponents],
  };
  const preparedTemplate = await prepareTemplateImageHeaderForMeta({
    template: draftTemplate,
    wabaId: safeWabaId, accessToken: safeAccessToken,
  });
  if (preparedTemplate.issue) {
    const error = new Error(buildImageHeaderSamplePendingReason(preparedTemplate.issue));
    error.code = preparedTemplate.issue;
    error.statusCode = 400;
    error.details = [error.message];
    throw error;
  }
  const template = preparedTemplate.template;
  const localComponents = withCampaignImage(template.components, retainedImage);

  const row = existingRow || await WhatsappTemplate.create({
    waba_id: safeWabaId, clinic_id: safeClinicId, name: safeTechnicalName,
    display_name: safeDisplayName, language, category: safeCategory,
    status: WHATSAPP_TEMPLATE_STATUS.LOCAL_PENDING, components: localComponents,
    variables: annotateTemplateVariables(contract.variables, safeTemplateUsage),
    created_by_user_id: safeCreatedByUserId, origin: 'custom',
    rejection_reason: 'custom_submission_not_started', is_active: true,
  });
  const submission = { replicaTargets, replaceTemplateId: safeReplaceTemplateId, createdByUserId: safeCreatedByUserId, clinicId: safeClinicId };
  // Persist the recovery job before contacting the provider. An interrupted
  // request is reconciled by its existing name, never by creating another name.
  await enqueueCustomSubmissionSync(row, submission);
  await row.update({ rejection_reason: 'custom_submission_outcome_unknown' });
  let metaTemplateId = null;
  try {
    const metaResp = await createTemplateInMeta({
      wabaId: safeWabaId,
      accessToken: safeAccessToken,
      template,
      language,
    });
    metaTemplateId = metaResp?.id || null;
    if (!metaTemplateId) return { row, submitted: false, outcome_unknown: true };
  } catch (err) {
    const parsed = parseMetaError(err);
    if (Number(parsed?.code) === 100 || /invalid parameter/i.test(String(parsed?.message || ''))) {
      await row.update({ status: WHATSAPP_TEMPLATE_STATUS.REJECTED, rejection_reason: String(parsed?.message || 'Parámetros rechazados por Meta.') });
      throw createMetaTemplateSubmissionError(parsed);
    }
    await row.update({ rejection_reason: buildLocalPendingReasonFromMetaError(err) });
    row.meta_submission_error = parsed;
    return { row, submitted: false, error: parsed || err.message };
  }

  await row.update({
    status: WHATSAPP_TEMPLATE_STATUS.PENDING,
    components: localComponents,
    variables: annotateTemplateVariables(contract.variables, safeTemplateUsage),
    created_by_user_id: safeCreatedByUserId,
    meta_template_id: metaTemplateId,
    origin: 'custom',
    rejection_reason: null,
    is_active: true,
  });

  await reconcileCustomReplacement(row, submission);

  return { row, submitted: true, meta_template_id: metaTemplateId };
}

async function createTemplatesFromCatalog({ wabaId, clinicId, groupId, assignmentScope, catalogTemplateIds = null }) {
  if (!wabaId) return;
  if (catalogTemplateIds !== null && (!Array.isArray(catalogTemplateIds) || !catalogTemplateIds.length
    || catalogTemplateIds.some(id => !Number.isSafeInteger(id) || id <= 0))) {
    throw new Error('catalog_template_ids_invalid');
  }

  const asset = await resolveWabaAssetById(wabaId);
  if (!asset?.waAccessToken && !asset?.whatsappAuthorizedBinding) {
    throw new Error('missing_wa_access_token');
  }

  const lease = await acquireWabaCatalogCreationLease(wabaId, {
    sequelizeInstance: db.sequelize,
  });
  if (!lease.acquired) {
    if (catalogTemplateIds !== null) {
      const error = new Error('waba_catalog_creation_in_progress');
      error.retryable = true;
      throw error;
    }
    return {
      skipped: true,
      reason: 'waba_catalog_creation_in_progress',
      lock_name: lease.lockName || null,
    };
  }

  try {
    // Refresh remote state under the same WABA lease before calculating the
    // next technical version.
    await syncTemplatesForWaba({ wabaId, accessToken: asset.waAccessToken });
    const result = await createTemplatesFromCatalogWithLease({
      wabaId,
      clinicId,
      groupId,
      assignmentScope,
      asset,
      catalogTemplateIds,
    });
    if (catalogTemplateIds === null) result.custom = await reconcileClinicCustomTemplatesWithLease({ wabaId, clinicId, groupId, assignmentScope });
    return result;
  } finally {
    await lease.release();
  }
}

async function customTemplateTargetClinics({ wabaId, clinicId, groupId, assignmentScope }) {
  const clinics = await Clinica.findAll({ where: assignmentScope === 'group'
    ? { grupoClinicaId: Number(groupId) || -1 } : { id_clinica: Number(clinicId) || -1 },
  attributes: ['id_clinica', 'grupoClinicaId'], raw: true });
  const assets = await ClinicMetaAsset.findAll({ where: { assetType: 'whatsapp_phone_number' },
    attributes: ['id', 'assetType', 'assignmentScope', 'clinicaId', 'grupoClinicaId', 'phoneNumberId', 'wabaId',
      'isActive', 'whatsappAuthorizationId', 'additionalData', 'updatedAt',
      [db.sequelize.literal("CASE WHEN waAccessToken IS NOT NULL AND TRIM(waAccessToken) <> '' THEN 1 ELSE 0 END"), 'hasCredentials']], raw: true });
  const channelBindings = await db.WhatsappChannelBinding.findAll({ where: {
    clinic_id: { [Op.in]: clinics.map(row => row.id_clinica) }, is_active: true }, raw: true });
  const broker = require('../lib/whatsappAuthorizedBrokerClient'), configured = broker.configuration();
  const authorizedBindings = configured ? [] : null;
  if (configured) for (const row of configured.bindings.filter(row => clinics.some(clinic => clinic.id_clinica === row.clinicId))) {
    try { const binding = await broker.binding(row.clinicId, row.assetId); if (binding) authorizedBindings.push(binding); }
    catch { /* A lost or revoked grant never falls back to local credentials. */ }
  }
  const { templateAssetsForClinic } = require('../lib/whatsapp-template-clinic-routing');
  return clinics.filter(clinic => templateAssetsForClinic({ clinic, assets, channelBindings, authorizedBindings })
    .some(asset => String(asset.wabaId) === String(wabaId))).map(row => Number(row.id_clinica));
}

async function reconcileClinicCustomTemplatesWithLease(input) {
  const { wabaId } = input, rules = require('../lib/whatsapp-clinic-template-reconciliation');
  const clinicIds = await customTemplateTargetClinics(input);
  const result = { copied: 0, pending: 0, reviews: [] };
  for (const clinicId of clinicIds) {
    const sources = await WhatsappTemplate.findAll({ where: { clinic_id: clinicId, origin: 'custom' }, raw: true });
    const targets = await WhatsappTemplate.findAll({ where: { waba_id: String(wabaId) }, raw: true });
    const planned = rules.planClinicTemplates({ clinicId, wabaId, sources, targets });
    result.reviews.push(...planned.reviews.map(row => ({ clinic_id: clinicId, ...row })));
    for (const { source, fingerprint, existing } of planned.plan) {
      if (input.sourceTemplateId && Number(input.sourceTemplateId) !== Number(source.id)) continue;
      const replacement = input.replaceTemplateId ? await WhatsappTemplate.findByPk(input.replaceTemplateId) : null;
      if (input.replaceTemplateId && (!replacement || !replacement.is_active || replacement.retired_at
        || replacement.superseded_by_template_id || String(replacement.waba_id) !== String(wabaId)
        || Number(replacement.clinic_id || clinicId) !== Number(clinicId)
        || Number(replacement.created_by_user_id) !== Number(source.created_by_user_id))) continue;
      const fresh = await WhatsappTemplate.findByPk(source.id, { raw: true });
      if (!rules.isSource(fresh, clinicId) || rules.contract(fresh) !== fingerprint
        || !(await customTemplateTargetClinics(input)).includes(clinicId)) {
        result.reviews.push({ clinic_id: clinicId, source_ids: [source.id], reason: 'clinic_template_source_or_routing_changed' }); continue;
      }
      const asset = await resolveWabaAssetById(wabaId);
      const { imageHeader, withCampaignImage } = require('../lib/whatsapp-campaign-image');
      const image = imageHeader(source.components)?.campaign_image;
      const components = image?.url ? replaceImageHeaderHandleInComponents(source.components, image.url) : source.components;
      const prepared = await prepareTemplateImageHeaderForMeta({ wabaId, accessToken: asset?.waAccessToken,
        template: { name: source.name, category: source.category, components } });
      if (prepared.issue) {
        result.reviews.push({ clinic_id: clinicId, source_ids: [source.id], reason: prepared.issue }); continue;
      }
      const row = existing ? await WhatsappTemplate.findByPk(existing.id) : await WhatsappTemplate.create({
        waba_id: String(wabaId), clinic_id: clinicId, name: source.name, display_name: source.display_name,
        language: source.language, category: source.category, components: withCampaignImage(prepared.template.components, image),
        variables: source.variables, created_by_user_id: source.created_by_user_id, origin: 'custom',
        status: WHATSAPP_TEMPLATE_STATUS.LOCAL_PENDING, is_active: true, rejection_reason: 'custom_submission_not_started',
      });
      const submission = { clinicId, createdByUserId: source.created_by_user_id, replaceTemplateId: input.replaceTemplateId || null };
      await enqueueCustomSubmissionSync(row, submission);
      const beforeSend = await WhatsappTemplate.findByPk(source.id, { raw: true });
      if (!rules.isSource(beforeSend, clinicId) || rules.contract(beforeSend) !== fingerprint
        || !(await customTemplateTargetClinics(input)).includes(clinicId)) {
        result.reviews.push({ clinic_id: clinicId, source_ids: [source.id], reason: 'clinic_template_source_or_routing_changed' }); continue;
      }
      await row.update({ rejection_reason: 'custom_submission_outcome_unknown' });
      try {
        const response = await createTemplateInMeta({ wabaId, accessToken: asset?.waAccessToken,
          template: prepared.template, language: source.language });
        if (!response?.id) { result.pending++; continue; }
        await row.update({ meta_template_id: response.id, status: WHATSAPP_TEMPLATE_STATUS.PENDING, rejection_reason: null });
        if (input.replaceTemplateId) await reconcileCustomReplacement(row, submission);
        result.copied++;
      } catch (error) {
        if (error?.code === 'rate_limited' || error?.response?.status === 429 || templateSyncState.blockedCode(error)) {
          await row.update({ rejection_reason: 'custom_submission_not_started' }); throw error;
        }
        if (Number(error?.response?.status) >= 400 && Number(error?.response?.status) < 500) {
          await row.update({ status: WHATSAPP_TEMPLATE_STATUS.REJECTED, rejection_reason: buildLocalPendingReasonFromMetaError(error) });
          result.reviews.push({ clinic_id: clinicId, source_ids: [source.id], reason: 'clinic_template_provider_rejected' });
        } else result.pending++;
      }
    }
  }
  return result;
}

async function reconcileClinicCustomTemplates(input) {
  const lease = await acquireWabaCatalogCreationLease(input.wabaId, { sequelizeInstance: db.sequelize });
  if (!lease.acquired) throw Object.assign(Error('waba_catalog_creation_in_progress'), { retryable: true });
  try {
    if (!(await customTemplateTargetClinics(input)).length) return { skipped: true, reason: 'no_configured_clinic_sender' };
    const asset = await resolveWabaAssetById(input.wabaId);
    await syncTemplatesForWaba({ wabaId: input.wabaId, accessToken: asset?.waAccessToken });
    return await reconcileClinicCustomTemplatesWithLease(input);
  } finally { await lease.release(); }
}

async function recoverCustomTemplateReplicas(sourceWabaId, sourceId, targets) {
  const rules = require('../lib/whatsapp-clinic-template-reconciliation');
  const source = await WhatsappTemplate.findByPk(sourceId, { raw: true });
  if (!source || !source.clinic_id || String(source.waba_id) !== sourceWabaId
    || !rules.isSource(source, source.clinic_id) || !source.meta_template_id
    || !['APPROVED', 'PENDING', 'IN_REVIEW'].includes(source.status)) return;
  for (const { wabaId, replaceTemplateId } of targets) {
    const existing = await WhatsappTemplate.findOne({ where: { waba_id: wabaId, name: source.name, language: source.language }, raw: true });
    if (existing?.meta_template_id) {
      if (replaceTemplateId && rules.isSource(existing, source.clinic_id) && rules.contract(existing) === rules.contract(source)
        && Number(existing.created_by_user_id) === Number(source.created_by_user_id)) {
        await reconcileCustomReplacement(existing, { replaceTemplateId, createdByUserId: source.created_by_user_id, clinicId: source.clinic_id });
      }
      continue;
    }
    // Re-read provider state and current clinic routing under the target account's creation lease.
    await reconcileClinicCustomTemplates({ wabaId, clinicId: source.clinic_id, assignmentScope: 'clinic',
      sourceTemplateId: source.id, replaceTemplateId });
  }
}

async function enqueueCustomTemplateReconciliation(data) {
  const scopeId = Number(data?.assignmentScope === 'clinic' ? data?.clinicId : data?.groupId);
  if (!data?.wabaId || !['clinic', 'group'].includes(data.assignmentScope)
    || !Number.isSafeInteger(scopeId) || scopeId <= 0) return null;
  const { job } = await jobRequestsService.enqueueUniqueJobRequest({ type: 'whatsapp_template_create', priority: 'normal',
    origin: 'whatsapp_clinic_custom_reconciliation', maxAttempts: 3,
    dedupeScope: 'clinic-custom:' + require('node:crypto').createHash('sha256')
      .update(JSON.stringify([data.wabaId, data.clinicId || null, data.groupId || null, data.assignmentScope])).digest('hex')
      + ':' + Math.floor(Date.now() / 60000),
    payload: { mode: 'reconcile_clinic_custom', wabaId: data.wabaId, clinicId: data.clinicId || null,
      groupId: data.groupId || null, assignmentScope: data.assignmentScope } },
  { activeStatuses: ['pending', 'queued', 'running', 'waiting', 'completed'] });
  return job;
}

async function createTemplatesFromCatalogWithLease({
  wabaId,
  clinicId,
  groupId,
  assignmentScope,
  asset,
  catalogTemplateIds = null,
}) {
  const disciplinas = await resolveDisciplines({
    clinicId: assignmentScope === 'clinic' ? clinicId : null,
    groupId: assignmentScope === 'group' ? groupId : null,
  });

  const targetClinicIds = await resolveTargetClinicIdsForTemplateProvisioning({
    clinicId,
    groupId,
    assignmentScope,
    wabaId,
  });
  const targetGroupClinics = targetClinicIds.length
    ? await Clinica.count({ where: { id_clinica: { [Op.in]: targetClinicIds }, grupoClinicaId: PROPDENTAL_GROUP_ID } })
    : 0;
  const applicableTemplates = await selectCatalogTemplatesByDisciplines(disciplinas,
    targetGroupClinics > 0 && targetGroupClinics === targetClinicIds.length ? PROPDENTAL_GROUP_ID : null);
  const templates = catalogTemplateIds === null ? applicableTemplates
    : applicableTemplates.filter(template => catalogTemplateIds.includes(Number(template.id)));
  const result = {
    wabaId,
    assignmentScope,
    clinicIds: targetClinicIds,
    connected: 0,
    submitted: 0,
    localPending: 0,
  };

  for (const template of templates) {
    const familyRows = await loadTemplateFamilyRows({
      clinicId: assignmentScope === 'clinic' ? clinicId : null,
      wabaId,
      template,
    });
    const sameContractRemoteTemplate = findSameContractRemoteTemplate({ familyRows, wabaId, template });

    if (sameContractRemoteTemplate) {
      if (Number(sameContractRemoteTemplate.catalog_template_id || 0) !== Number(template.id || 0)) {
        await sameContractRemoteTemplate.update({
          catalog_template_id: template.id,
          category: sameContractRemoteTemplate.category || template.category,
          origin: sameContractRemoteTemplate.origin || 'catalog',
          is_active: true,
        });
      }
      for (const targetClinicId of targetClinicIds) {
        await upsertClinicOverrideTemplateForClinic({
          clinicId: targetClinicId,
          template,
          technicalName: sameContractRemoteTemplate.name,
          status: mapRemoteStatusToLocalStatus(sameContractRemoteTemplate.status),
          metaTemplateId: sameContractRemoteTemplate.meta_template_id || null,
          rejectionReason: sameContractRemoteTemplate.rejection_reason || null,
        });
      }
      result.connected += 1;
      continue;
    }

    const familyName = getCatalogTechnicalFamilyName(template);
    const language = getCatalogTemplateLanguage(template);
    const preparedSubmission = findPreparedCatalogSubmission({ familyRows, wabaId, template });
    if (preparedSubmission && preparedSubmission.rejection_reason !== CATALOG_SUBMISSION_NOT_STARTED) {
      // The initial sync above has not yet found the pinned name. Absence is
      // not proof of a failed create: keep this attempt and continue the rest
      // of the catalog, rather than posting again or blocking all other names.
      await enqueueSyncTemplatesJob({ wabaId }, { delayMs: 15 * 60 * 1000 });
      result.localPending += 1;
      continue;
    }
    const technicalName = preparedSubmission?.name || (familyRows.length
      ? resolveNextTechnicalTemplateName(familyName, familyRows)
      : familyName);
    const preparedTemplate = await prepareTemplateImageHeaderForMeta({
      template: buildTemplateForTechnicalName(template, technicalName),
      wabaId, accessToken: asset.waAccessToken,
      logger: console,
    });
    const metaTemplate = preparedTemplate.template;
    const imageHeaderSampleIssue = preparedTemplate.issue || getImageHeaderSampleIssue(metaTemplate);
    if (imageHeaderSampleIssue) {
      const rejectionReason = buildImageHeaderSamplePendingReason(imageHeaderSampleIssue);
      await upsertConnectedTemplateForWaba({
        wabaId,
        template,
        technicalName,
        status: WHATSAPP_TEMPLATE_STATUS.LOCAL_PENDING,
        metaTemplateId: null,
        rejectionReason,
      });
      for (const targetClinicId of targetClinicIds) {
        await upsertClinicOverrideTemplateForClinic({
          clinicId: targetClinicId,
          template,
          technicalName,
          status: WHATSAPP_TEMPLATE_STATUS.LOCAL_PENDING,
          metaTemplateId: null,
          rejectionReason,
        });
        result.localPending += 1;
      }
      console.warn('Plantilla WhatsApp con cabecera multimedia no enviada a Meta por falta de media handle de ejemplo', {
        wabaId,
        name: technicalName,
        reason: imageHeaderSampleIssue,
      });
      continue;
    }

    await upsertConnectedTemplateForWaba({ wabaId, template, technicalName,
      status: WHATSAPP_TEMPLATE_STATUS.LOCAL_PENDING, metaTemplateId: null,
      rejectionReason: CATALOG_SUBMISSION_NOT_STARTED });
    await enqueueSyncTemplatesJob({ wabaId }, { delayMs: 15 * 60 * 1000 });
    await upsertConnectedTemplateForWaba({ wabaId, template, technicalName,
      status: WHATSAPP_TEMPLATE_STATUS.LOCAL_PENDING, metaTemplateId: null,
      rejectionReason: CATALOG_SUBMISSION_UNCONFIRMED });
    try {
      const metaResp = await createTemplateInMeta({
        wabaId,
        accessToken: asset.waAccessToken,
        template: metaTemplate,
        language,
      });
      if (!metaResp?.id) { result.localPending += 1; continue; }

      await upsertConnectedTemplateForWaba({
        wabaId,
        template,
        technicalName,
        status: WHATSAPP_TEMPLATE_STATUS.PENDING,
        metaTemplateId: metaResp?.id || null,
        rejectionReason: null,
      });

      for (const targetClinicId of targetClinicIds) {
        await upsertClinicOverrideTemplateForClinic({
          clinicId: targetClinicId,
          template,
          technicalName,
          status: WHATSAPP_TEMPLATE_STATUS.PENDING,
          metaTemplateId: metaResp?.id || null,
          rejectionReason: null,
        });
      }
      result.submitted += 1;
    } catch (err) {
      if (err?.code === 'rate_limited' || err?.response?.status === 429 || templateSyncState.blockedCode(err)) {
        await upsertConnectedTemplateForWaba({ wabaId, template, technicalName,
          status: WHATSAPP_TEMPLATE_STATUS.LOCAL_PENDING, metaTemplateId: null,
          rejectionReason: CATALOG_SUBMISSION_NOT_STARTED });
        throw err;
      }
      const providerStatus = Number(err?.response?.status);
      if (isRetryableMetaError(err) || !Number.isFinite(providerStatus) || providerStatus < 400 || providerStatus >= 500) {
        result.localPending += 1;
        continue;
      }
      await upsertConnectedTemplateForWaba({ wabaId, template, technicalName,
        status: WHATSAPP_TEMPLATE_STATUS.REJECTED, metaTemplateId: null,
        rejectionReason: buildLocalPendingReasonFromMetaError(err) });
      for (const targetClinicId of targetClinicIds) {
        try {
          await upsertClinicOverrideTemplateForClinic({
            clinicId: targetClinicId,
            template,
            technicalName,
            status: WHATSAPP_TEMPLATE_STATUS.LOCAL_PENDING,
            metaTemplateId: null,
            rejectionReason: buildLocalPendingReasonFromMetaError(err),
          });
          result.localPending += 1;
        } catch (updateErr) {
          console.error('Error guardando rechazo local de plantilla WhatsApp', {
            clinicId: targetClinicId,
            name: template.name,
            error: updateErr?.message || updateErr,
          });
        }
      }
      console.error('Error creando plantilla en Meta', {
        wabaId,
        name: technicalName,
        error: err?.response?.data || err.message,
      });
    }
  }

  return result;
}

async function propagateCatalogTemplateToAllClinics({
  templateCatalogId,
  logger = console,
  sourceUpdatedAt = null,
  clinicIds = null,
  wabaIds = null,
  updateCatalogPropagationState = true,
  enqueueFollowupSync = true,
  expectedCatalogDigest = null,
} = {}) {
  const template = await getCatalogTemplateById(templateCatalogId);
  if (!template) {
    throw new Error('catalog_not_found');
  }
  const assertCatalogCurrent = async () => {
    if (expectedCatalogDigest && require('../lib/whatsapp-catalog-propagation').catalogDigest(
      await getCatalogTemplateById(templateCatalogId)) !== expectedCatalogDigest) {
      throw Object.assign(Error('catalog_propagation_source_changed'), { code: 'catalog_propagation_source_changed' });
    }
  };
  await assertCatalogCurrent();

  const sourceUpdatedAtTs = sourceUpdatedAt ? new Date(sourceUpdatedAt).getTime() : null;
  const scopedClinicIds = Array.isArray(clinicIds)
    ? Array.from(new Set(clinicIds.map(Number).filter((id) => Number.isInteger(id) && id > 0)))
    : null;
  const scopedWabaIds = Array.isArray(wabaIds)
    ? new Set(wabaIds.map((value) => cleanString(String(value || ''))).filter(Boolean))
    : null;
  const canMarkCompleted = async () => {
    if (!updateCatalogPropagationState) return false;
    if (!Number.isFinite(sourceUpdatedAtTs)) return true;
    await template.reload();
    const currentUpdatedAtTs = new Date(template.updated_at || template.updatedAt || 0).getTime();
    return Number.isFinite(currentUpdatedAtTs) && currentUpdatedAtTs <= sourceUpdatedAtTs;
  };

  try {
    const clinics = await Clinica.findAll({
      ...(scopedClinicIds
        ? { where: { id_clinica: { [Op.in]: scopedClinicIds } } }
        : {}),
      attributes: ['id_clinica', 'grupoClinicaId', 'configuracion'],
      order: [['id_clinica', 'ASC']],
      raw: true,
    });

    const whatsappService = require('./whatsapp.service');
    const summary = {
      catalog_template_id: template.id,
      clinics_total: clinics.length,
      clinics_targeted: 0,
      skipped_not_applicable: 0,
      placeholders_created: 0,
      placeholders_updated: 0,
      placeholders_deactivated: 0,
      waba_templates_updated: 0,
      created_in_meta: 0,
      errors: [],
    };
    const syncedWabas = new Set();
    const remoteInventories = new Map();
    const followupSyncs = new Map();
    const affectedTemplateInstances = new Map();

    for (const clinic of clinics) {
      const clinicId = Number(clinic.id_clinica);
      const clinicDisciplines = normalizeDisciplines(clinic?.configuracion?.disciplinas);
      const effectiveDisciplines = clinicDisciplines.length ? clinicDisciplines : ['dental'];
      const familyName = getCatalogTechnicalFamilyName(template);
      const language = getCatalogTemplateLanguage(template);
      let pendingTechnicalName = familyName;

      if (!templateAppliesToDisciplines(template, effectiveDisciplines, clinic.grupoClinicaId)) {
        summary.skipped_not_applicable += 1;
        continue;
      }

      summary.clinics_targeted += 1;

      try {
        const clinicConfig = await whatsappService.getClinicConfig(clinicId);
        const wabaId = clinicConfig?.wabaId ? String(clinicConfig.wabaId) : null;
        if (scopedWabaIds && (!wabaId || !scopedWabaIds.has(wabaId))) {
          summary.skipped_outside_scope = (summary.skipped_outside_scope || 0) + 1;
          continue;
        }
        if (!wabaId) {
          const result = await upsertPlaceholderTemplateForClinic({ clinicId, template });
          if (result.action === 'created') summary.placeholders_created += 1;
          if (result.action === 'updated') summary.placeholders_updated += 1;
          if (result?.row?.id) affectedTemplateInstances.set(Number(result.row.id), result.row);
          continue;
        }

        if (!syncedWabas.has(wabaId) && (clinicConfig.accessToken || clinicConfig.authorizedBroker)) {
          const items = await syncTemplatesForWaba({ wabaId, accessToken: clinicConfig.accessToken });
          remoteInventories.set(wabaId, items);
          syncedWabas.add(wabaId);
        }

        if (template.is_active && wabaId && (clinicConfig.accessToken || clinicConfig.authorizedBroker)) {
          followupSyncs.set(wabaId, clinicConfig.accessToken);
        }

        if (!template.is_active) {
          const result = await upsertPlaceholderTemplateForClinic({ clinicId, template });
          if (result.action === 'created') summary.placeholders_created += 1;
          if (result.action === 'updated') summary.placeholders_updated += 1;
          if (result?.row?.id) affectedTemplateInstances.set(Number(result.row.id), result.row);
          continue;
        }

        const familyRows = await loadTemplateFamilyRows({ clinicId, wabaId, template });
        let sameContractRemoteTemplate = findSameContractRemoteTemplate({ familyRows, wabaId, template });
        if (!sameContractRemoteTemplate) {
          const remote = findReconciledCatalogTemplate(template, wabaId, remoteInventories.get(wabaId));
          if (remote) {
            await assertCatalogCurrent();
            await upsertConnectedTemplateForWaba({ wabaId, template, technicalName: remote.name,
              status: mapRemoteStatusToLocalStatus(remote.status), metaTemplateId: remote.meta_template_id,
              rejectionReason: null });
            sameContractRemoteTemplate = remote;
            summary.recovered_from_remote_list = (summary.recovered_from_remote_list || 0) + 1;
          }
        }

        if (sameContractRemoteTemplate) {
          const result = await upsertClinicOverrideTemplateForClinic({
            clinicId,
            template,
            technicalName: sameContractRemoteTemplate.name,
            status: mapRemoteStatusToLocalStatus(sameContractRemoteTemplate.status),
            metaTemplateId: sameContractRemoteTemplate.meta_template_id || null,
            rejectionReason: sameContractRemoteTemplate.rejection_reason || null,
            logger,
          });
          if (result.action === 'created') summary.placeholders_created += 1;
          if (result.action === 'updated') summary.placeholders_updated += 1;
          if (result?.row?.id) affectedTemplateInstances.set(Number(result.row.id), result.row);
          logger.info?.('Propagación reutiliza versión técnica ya existente en Meta', {
            clinicId,
            templateCatalogId,
            templateName: template.name,
            technicalName: sameContractRemoteTemplate.name,
            remoteStatus: sameContractRemoteTemplate.status,
          });
          continue;
        }

        const preparedSubmission = findPreparedCatalogSubmission({ familyRows, wabaId, template });
        if (preparedSubmission && preparedSubmission.rejection_reason !== CATALOG_SUBMISSION_NOT_STARTED) {
          await enqueueSyncTemplatesJob({ wabaId }, { delayMs: 15 * 60 * 1000 });
          throw Object.assign(Error('catalog_submission_unconfirmed'), { code: 'catalog_submission_unconfirmed', retryable: true });
        }
        const technicalName = preparedSubmission?.name || (familyRows.length
          ? resolveNextTechnicalTemplateName(familyName, familyRows)
          : familyName);
        pendingTechnicalName = cleanString(technicalName) || pendingTechnicalName;
        const preparedTemplate = await prepareTemplateImageHeaderForMeta({
          template: buildTemplateForTechnicalName(template, technicalName),
          wabaId, accessToken: clinicConfig.accessToken,
          logger,
        });
        const metaTemplate = preparedTemplate.template;
        const imageHeaderSampleIssue = preparedTemplate.issue || getImageHeaderSampleIssue(metaTemplate);
        if (imageHeaderSampleIssue) {
          const rejectionReason = buildImageHeaderSamplePendingReason(imageHeaderSampleIssue);
          await upsertConnectedTemplateForWaba({
            wabaId,
            template,
            technicalName,
            status: WHATSAPP_TEMPLATE_STATUS.LOCAL_PENDING,
            metaTemplateId: null,
            rejectionReason,
          });
          const result = await upsertClinicOverrideTemplateForClinic({
            clinicId,
            template,
            technicalName,
            status: WHATSAPP_TEMPLATE_STATUS.LOCAL_PENDING,
            metaTemplateId: null,
            rejectionReason,
            logger,
          });
          if (result.action === 'created') summary.placeholders_created += 1;
          if (result.action === 'updated') summary.placeholders_updated += 1;
          if (result?.row?.id) affectedTemplateInstances.set(Number(result.row.id), result.row);
          summary.waba_templates_updated += 1;
          logger.warn?.('Plantilla WhatsApp con cabecera multimedia no enviada a Meta por falta de media handle de ejemplo', {
            clinicId,
            wabaId,
            templateCatalogId,
            technicalName,
            reason: imageHeaderSampleIssue,
          });
          continue;
        }

        let metaResp;
        try {
          await assertCatalogCurrent();
          await upsertConnectedTemplateForWaba({ wabaId, template, technicalName,
            status: WHATSAPP_TEMPLATE_STATUS.LOCAL_PENDING, metaTemplateId: null,
            rejectionReason: CATALOG_SUBMISSION_NOT_STARTED });
          await enqueueSyncTemplatesJob({ wabaId }, { delayMs: 15 * 60 * 1000 });
          await upsertConnectedTemplateForWaba({ wabaId, template, technicalName,
            status: WHATSAPP_TEMPLATE_STATUS.LOCAL_PENDING, metaTemplateId: null,
            rejectionReason: CATALOG_SUBMISSION_UNCONFIRMED });
          metaResp = await createTemplateInMeta({
            wabaId,
            accessToken: clinicConfig.accessToken,
            template: metaTemplate,
            language,
          });
        } catch (createError) {
          if (createError?.code === 'rate_limited' || createError?.response?.status === 429 || templateSyncState.blockedCode(createError)) {
            await upsertConnectedTemplateForWaba({ wabaId, template, technicalName,
              status: WHATSAPP_TEMPLATE_STATUS.LOCAL_PENDING, metaTemplateId: null,
              rejectionReason: CATALOG_SUBMISSION_NOT_STARTED });
          }
          // Meta no ofrece una clave de idempotencia para esta operación. La
          // identidad estable es nombre técnico + idioma. Si el proceso cae
          // después del HTTP 200 y antes del checkpoint local, el reintento
          // recibe "already exists": resincronizamos y reutilizamos ese mismo
          // contrato; nunca generamos otro nombre por este borde de caída.
          if (!isDuplicateTemplateNameError(createError)) throw createError;
          await syncTemplatesForWaba({ wabaId, accessToken: clinicConfig.accessToken });
          const recoveredRows = await loadTemplateFamilyRows({ clinicId, wabaId, template });
          const recovered = findSameContractRemoteTemplate({
            familyRows: recoveredRows,
            wabaId,
            template,
          });
          if (!recovered || cleanString(recovered.name) !== cleanString(technicalName)) {
            throw buildMetaTemplateCheckpointPendingError(createError);
          }
          metaResp = {
            id: recovered.meta_template_id,
            status: recovered.status,
            recovered_after_duplicate: true,
          };
        }

        const submittedStatus = mapRemoteStatusToLocalStatus(
          metaResp?.status || WHATSAPP_TEMPLATE_STATUS.PENDING
        );

        await upsertConnectedTemplateForWaba({
          wabaId,
          template,
          technicalName,
          status: submittedStatus,
          metaTemplateId: metaResp?.id || null,
          rejectionReason: null,
        });

        const result = await upsertClinicOverrideTemplateForClinic({
          clinicId,
          template,
          technicalName,
          status: submittedStatus,
          metaTemplateId: metaResp?.id || null,
          rejectionReason: null,
          logger,
        });
        if (result.action === 'created') summary.placeholders_created += 1;
        if (result.action === 'updated') summary.placeholders_updated += 1;
        if (result?.row?.id) {
          await result.row.update({ meta_template_id: metaResp?.id || result.row.meta_template_id || null });
          affectedTemplateInstances.set(Number(result.row.id), result.row);
        }

        if (metaResp?.recovered_after_duplicate) {
          summary.recovered_after_meta_checkpoint = (summary.recovered_after_meta_checkpoint || 0) + 1;
        } else {
          summary.created_in_meta += 1;
        }
      } catch (err) {
        if (isRetryableMetaError(err)) throw err;
        const parsedMetaError = parseMetaError(err);
        const hasMetaResponse = !!(err?.response?.data || parsedMetaError?.message);
        if (hasMetaResponse && !isRetryableMetaError(err)) {
          const reason = buildLocalPendingReasonFromMetaError(err);
          try {
            const failedResult = await upsertClinicOverrideTemplateForClinic({
              clinicId,
              template,
              technicalName: pendingTechnicalName,
              status: WHATSAPP_TEMPLATE_STATUS.LOCAL_PENDING,
              metaTemplateId: null,
              rejectionReason: reason,
              logger,
            });
            if (failedResult.action === 'created') summary.placeholders_created += 1;
            if (failedResult.action === 'updated') summary.placeholders_updated += 1;
            if (failedResult?.row?.id) affectedTemplateInstances.set(Number(failedResult.row.id), failedResult.row);
          } catch (updateErr) {
            logger.error('Error guardando rechazo local de plantilla WhatsApp', {
              clinicId,
              templateCatalogId,
              error: updateErr?.message || updateErr,
            });
          }
          if (summary.errors.length < 25) {
            summary.errors.push({
              clinic_id: clinicId,
              error: `meta_submission_rejected:${reason}`,
            });
          }
          continue;
        }

        const errorMessage = err?.response?.data || err?.message || 'unknown_error';
        logger.error('Error propagando plantilla de catálogo a clínica', {
          clinicId,
          templateCatalogId,
          error: errorMessage,
        });
        if (summary.errors.length < 25) {
          summary.errors.push({
            clinic_id: clinicId,
            error: typeof errorMessage === 'string' ? errorMessage : JSON.stringify(errorMessage),
          });
        }
      }
    }

    // A review may leave through the clinic's secondary or a shared group WABA.
    // Provision these accounts separately without overwriting primary editor references.
    if (requiresAllWhatsappAccounts(template)) {
      const broker = require('../lib/whatsappAuthorizedBrokerClient');
      const seen = new Set(syncedWabas);
      for (const candidate of broker.configuration()?.bindings || []) {
        if (!candidate.sendEnabled || seen.has(candidate.wabaId)
          || scopedClinicIds && !scopedClinicIds.includes(candidate.clinicId)
          || scopedWabaIds && !scopedWabaIds.has(candidate.wabaId)) continue;
        try {
          const binding = await brokerTemplateBinding(candidate.wabaId, candidate.clinicId);
          if (!binding) continue;
          const asset = await ClinicMetaAsset.findByPk(binding.assetId);
          if (!asset || require('../lib/whatsappManualDisconnect').current(asset, binding)
            || (asset.additionalData?.whatsappHealth?.can_send === false
              && !(require('../lib/whatsapp-configuration-template').required(template)
                && asset.additionalData.whatsappHealth.reason_code === 'meta_error_131042_payment_missing'))) continue;
          await enqueueCreateTemplatesJob({ wabaId: candidate.wabaId,
            clinicId: asset.assignmentScope === 'clinic' ? Number(asset.clinicaId) : null,
            groupId: asset.grupoClinicaId || null, assignmentScope: asset.assignmentScope,
            catalogTemplateIds: [Number(template.id)] });
          seen.add(candidate.wabaId);
          summary.additional_wabas_queued = (summary.additional_wabas_queued || 0) + 1;
        } catch (error) {
          // Contained or revoked connections stay closed; do not use legacy credentials.
          summary.additional_wabas_unavailable = (summary.additional_wabas_unavailable || 0) + 1;
          logger.warn?.('Review catalog account unavailable', { wabaId: candidate.wabaId,
            code: error?.code || 'whatsapp_authorized_binding_unavailable' });
        }
      }
    }

    for (const templateInstance of affectedTemplateInstances.values()) {
      try {
        const syncResult = await recomposeAutomationsUsingTemplate({ templateInstance, logger });
        if (syncResult?.template_versions_touched) {
          summary.automation_templates_updated = (summary.automation_templates_updated || 0) + Number(syncResult.template_versions_touched || 0);
          summary.automation_nodes_updated = (summary.automation_nodes_updated || 0) + Number(syncResult.nodes_touched || 0);
        }
      } catch (syncErr) {
        const syncMessage = syncErr?.message || 'automation_recompose_failed';
        logger.error('Error recomponiendo automatizaciones ligadas a plantilla de catálogo', {
          templateCatalogId,
          templateInstanceId: templateInstance?.id || null,
          error: syncMessage,
        });
        if (summary.errors.length < 25) {
          summary.errors.push({
            clinic_id: templateInstance?.clinic_id || null,
            error: `automation_recompose_failed:${syncMessage}`,
          });
        }
      }
    }

    if (enqueueFollowupSync && followupSyncs.size > 0) {
      const delayMs = DEFAULT_PROPAGATE_RESYNC_DELAY_MINUTES * 60 * 1000;
      await Promise.all(
        Array.from(followupSyncs.entries()).map(([wabaId, accessToken]) =>
          enqueueSyncTemplatesJob(
            { wabaId, accessToken, trigger: 'propagate_followup' },
            { delayMs, dedupeWindowMs: delayMs }
          )
        )
      );
      summary.followup_sync_delay_minutes = DEFAULT_PROPAGATE_RESYNC_DELAY_MINUTES;
      summary.followup_sync_wabas = Array.from(followupSyncs.keys());
    }

    if (!updateCatalogPropagationState) {
      // Un rollout acotado no equivale a la propagación global del catálogo.
      // Conservamos sus marcadores globales sin cambios.
    } else if (summary.errors.length === 0) {
      if (await canMarkCompleted()) {
        await template.update({
          last_propagated_at: new Date(),
          propagation_state: 'completed',
        });
      } else {
        await template.update({
          propagation_state: null,
        });
      }
    } else {
      await template.update({
        propagation_state: 'failed',
      });
    }

    return summary;
  } catch (err) {
    if (updateCatalogPropagationState) {
      await template.update({
        propagation_state: 'failed',
      });
    }
    throw err;
  }
}

async function syncTemplatesForWaba({ wabaId, accessToken }) {
  if (!wabaId || !await templateConnectionAvailable(wabaId,accessToken)) {
    throw new Error('missing_waba_or_token');
  }

  const syncStartedAt = new Date();
  const items = await fetchTemplatesFromMeta({ wabaId, accessToken });
  const now = new Date();
  const catalogs = await WhatsappTemplateCatalog.findAll({
    attributes: ['id', 'name', 'family_key', 'locale', 'display_name', 'body_text', 'is_active', 'category', 'components', 'variables'],
    raw: true,
  });
  const catalogById = new Map(
    catalogs.map((catalog) => [Number(catalog.id), catalog]),
  );
  const managed = await WhatsappTemplate.findAll({ where: { waba_id: String(wabaId),
    origin: 'catalog', is_active: true, catalog_template_id: { [Op.ne]: null } },
    attributes: ['meta_template_id'], raw: true });
  const managedMetaIds = new Set(managed.map(row => String(row.meta_template_id || '')).filter(Boolean));

  for (const tpl of items) {
    const catalog = resolveCatalogTemplateByTechnicalName(catalogs, tpl.name, tpl.language);
    const catalogIsActive = !catalog || (catalog.is_active !== false && Number(catalog.is_active) !== 0);
    // Retain the approved previous version until this exact WABA has an approved
    // replacement. Approval in another account (or a pending version) is insufficient.
    const isStaleReviewTemplate = hasApprovedReviewReplacement(tpl, catalog, items, managedMetaIds);
    const remoteRejectionReason = tpl.rejected_reason || tpl.rejection_reason || null;
    const rejectionReason = isStaleReviewTemplate
      ? [
          remoteRejectionReason,
          'Retirada localmente: version antigua de plantilla de resenas.',
        ].filter(Boolean).join(' | ')
      : remoteRejectionReason;
    const remoteQuality = cleanString(
      tpl?.quality_score?.score
      || tpl?.quality_score
      || tpl?.quality_rating
    ).toUpperCase() || null;
    const payload = {
      waba_id: wabaId,
      name: tpl.name,
      language: tpl.language || DEFAULT_LANGUAGE,
      category: tpl.category || null,
      status: tpl.status || null,
      rejection_reason: rejectionReason,
      components: tpl.components || null,
      meta_template_id: tpl.id || null,
      catalog_template_id: catalog?.id || null,
      origin: 'external',
      last_synced_at: now,
    };

    const existing = await WhatsappTemplate.findOne({
      where: { waba_id: wabaId, name: payload.name, language: payload.language },
    });
    // Refresh CRM-managed templates only. Remote discovery is not an import.
    if (!existing) continue;
    payload.origin = existing.origin;
    const remoteStatus = cleanString(tpl.status).toUpperCase();
    if (remoteQuality) {
      payload.quality_score = remoteQuality;
      if (existing && remoteQuality !== cleanString(existing.quality_score).toUpperCase()) {
        payload.previous_quality_score = existing.quality_score || null;
        payload.quality_updated_at = now;
      } else if (!existing) {
        payload.quality_updated_at = now;
      }
    }
    if (!existing || remoteStatus !== cleanString(existing.status).toUpperCase()) {
      payload.provider_status_updated_at = now;
      if (remoteStatus === 'PAUSED') {
        payload.pause_count = Number(existing?.pause_count || 0) + 1;
        payload.last_paused_at = now;
      }
      if (['ACTIVE', 'APPROVED'].includes(remoteStatus)
        && ['PAUSED', 'DISABLED'].includes(cleanString(existing?.status).toUpperCase())) {
        payload.last_unpaused_at = now;
      }
    }
    const remoteIsPending = [WHATSAPP_TEMPLATE_STATUS.PENDING, 'IN_REVIEW'].includes(remoteStatus);
    payload.is_active = shouldKeepRemoteTemplateActive({
      existing,
      catalogIsActive,
      isStaleReviewTemplate,
    });
    payload.pending_since_at = remoteIsPending
      ? (existing?.pending_since_at || now)
      : null;
    const syncedRow = await db.sequelize.transaction(async transaction => {
      const current = await WhatsappTemplate.findByPk(existing.id, { transaction, lock: transaction.LOCK.UPDATE });
      if (!current) return null;
      const { imageHeader, withCampaignImage } = require('../lib/whatsapp-campaign-image');
      payload.components = withCampaignImage(payload.components, imageHeader(current.components)?.campaign_image);
      return current.update(payload, { transaction });
    });
    if (syncedRow && payload.is_active) {
      await require('./whatsappDeliveryGovernance.service').reconcileCurrentTemplateState({ template: syncedRow, occurredAt: now });
      if (cleanString(syncedRow.quality_score).toUpperCase() !== 'RED') {
        await notifyBulkSendsTemplateApproval(syncedRow);
      }
    }
  }

  const linkedAssets = await ClinicMetaAsset.findAll({
    where: {
      isActive: true,
      wabaId,
      assetType: { [Op.in]: ['whatsapp_business_account', 'whatsapp_phone_number'] },
    },
    attributes: ['clinicaId', 'grupoClinicaId', 'assignmentScope'],
    raw: true,
  });

  const clinicIds = new Set();
  const groupIds = new Set();
  for (const b of require('../lib/whatsappAuthorizedBrokerClient').configuration()?.bindings || []) {
    if (b.wabaId === String(wabaId) && await brokerTemplateBinding(wabaId,b.clinicId)) clinicIds.add(b.clinicId);
  }
  linkedAssets.forEach((asset) => {
    const assignmentScope = String(asset.assignmentScope || '').trim().toLowerCase();
    const clinicId = Number(asset.clinicaId || 0);
    const groupId = Number(asset.grupoClinicaId || 0);

    if (assignmentScope === 'clinic') {
      if (Number.isInteger(clinicId) && clinicId > 0) clinicIds.add(clinicId);
      return;
    }

    if (assignmentScope === 'group') {
      if (Number.isInteger(groupId) && groupId > 0) groupIds.add(groupId);
      return;
    }

    if (Number.isInteger(clinicId) && clinicId > 0) {
      clinicIds.add(clinicId);
    } else if (Number.isInteger(groupId) && groupId > 0) {
      groupIds.add(groupId);
    }
  });

  if (groupIds.size) {
    const groupClinics = await Clinica.findAll({
      where: { grupoClinicaId: { [Op.in]: Array.from(groupIds) } },
      attributes: ['id_clinica'],
      raw: true,
    });
    groupClinics.forEach((clinic) => {
      if (clinic.id_clinica) clinicIds.add(Number(clinic.id_clinica));
    });
  }

  const clinicIdList = await require('./whatsappTemplateScope.service')
    .filterClinicsForWaba(Array.from(clinicIds).filter(Number.isFinite), wabaId);
  if (!clinicIdList.length) {
    await enqueueStalePendingTemplateResubmissions({ wabaId, now });
    await whatsappInboxAdminSync.markReconciled(wabaId, syncStartedAt);
    return;
  }

  const overrides = await WhatsappTemplate.findAll({
    where: {
      clinic_id: { [Op.in]: clinicIdList },
      waba_id: null,
      is_active: true,
    },
  });

  const remoteByKey = new Map();
  items.forEach((tpl) => {
    const key = `${String(tpl.name || '').trim().toLowerCase()}|${String(tpl.language || DEFAULT_LANGUAGE).trim().toLowerCase()}`;
    if (!remoteByKey.has(key)) {
      remoteByKey.set(key, tpl);
    }
  });

  for (const override of overrides) {
    if (override.origin === 'custom') continue;
    const key = `${String(override.name || '').trim().toLowerCase()}|${String(override.language || DEFAULT_LANGUAGE).trim().toLowerCase()}`;
    const remote = remoteByKey.get(key);
    if (!remote) continue;

    const sameComponents = haveSameTemplateComponents(override.components, remote.components);
    const remoteStatus = String(remote.status || '').trim().toUpperCase();
    const catalog = catalogById.get(Number(override.catalog_template_id));
    const technicalVersion = extractTechnicalTemplateVersion(catalog?.name, override.name);
    const isVersionedTechnicalOverride = Number.isFinite(technicalVersion) && technicalVersion > 1;
    const sameTrackedMetaTemplate =
      !!override.meta_template_id
      && String(override.meta_template_id || '') === String(remote.id || '');
    const sameTrackedVersionedName =
      isVersionedTechnicalOverride
      && String(override.name || '').trim().toLowerCase() === String(remote.name || '').trim().toLowerCase();

    let nextStatus = override.status;
    let nextMetaTemplateId = override.meta_template_id || null;
    let nextRejectionReason = override.rejection_reason || null;
    if (sameTrackedMetaTemplate || sameTrackedVersionedName) {
      nextStatus = remoteStatus || override.status;
      nextMetaTemplateId = remote.id || override.meta_template_id || null;
      nextRejectionReason = remote.rejected_reason || remote.rejection_reason || null;
    } else if (sameComponents) {
      nextStatus = remoteStatus || override.status;
      nextMetaTemplateId = remote.id || override.meta_template_id || null;
      nextRejectionReason = remote.rejected_reason || remote.rejection_reason || null;
    } else if (['REJECTED', 'DISAPPROVED', 'DECLINED'].includes(remoteStatus)) {
      nextStatus = WHATSAPP_TEMPLATE_STATUS.LOCAL_PENDING;
      nextMetaTemplateId =
        String(override.meta_template_id || '') === String(remote.id || '')
          ? null
          : (override.meta_template_id || null);
      nextRejectionReason = override.rejection_reason || null;
    } else if (['PENDING', 'IN_REVIEW', 'APPROVED'].includes(remoteStatus)) {
      nextStatus = WHATSAPP_TEMPLATE_STATUS.LOCAL_PENDING;
      nextMetaTemplateId =
        String(override.meta_template_id || '') === String(remote.id || '')
          ? null
          : (override.meta_template_id || null);
      nextRejectionReason = override.rejection_reason || null;
    }

    const wasApproved = String(override.status || '').trim().toUpperCase() === WHATSAPP_TEMPLATE_STATUS.APPROVED;
    await override.update({
      status: nextStatus,
      ...(sameTrackedMetaTemplate || sameTrackedVersionedName || sameComponents
        ? { category: remote.category || override.category } : {}),
      meta_template_id: nextMetaTemplateId,
      rejection_reason: nextRejectionReason,
      pending_since_at: [WHATSAPP_TEMPLATE_STATUS.PENDING, 'IN_REVIEW'].includes(
        cleanString(nextStatus).toUpperCase(),
      ) ? (override.pending_since_at || now) : null,
      last_synced_at: now,
    });

    const isNowApproved = String(nextStatus || '').trim().toUpperCase() === WHATSAPP_TEMPLATE_STATUS.APPROVED;
    if (!wasApproved && isNowApproved) {
      await notifyReviewPhotoTemplateApproved(override, catalog);
    }
  }

  // Only primary-WABA clinic references are switched, and only after approval.
  // Keep the local ID so existing automation bindings retain their identity.
  for (const override of overrides) {
    const catalog = catalogById.get(Number(override.catalog_template_id));
    if (!catalog?.is_active || override.origin !== 'catalog') continue;
    const replacement = findApprovedReviewReplacement(override, catalog, items, managedMetaIds);
    if (!replacement) continue;
    const result = await upsertClinicOverrideTemplateForClinic({
      clinicId: override.clinic_id,
      template: { ...catalog, category: replacement.category || catalog.category },
      technicalName: replacement.name,
      status: WHATSAPP_TEMPLATE_STATUS.APPROVED,
      metaTemplateId: replacement.id,
      rejectionReason: replacement.rejected_reason || replacement.rejection_reason || null,
    });
    if (result.row) await recomposeAutomationsUsingTemplate({ templateInstance: result.row, logger: console });
  }

  await enqueueStalePendingTemplateResubmissions({ wabaId, now });
  await whatsappInboxAdminSync.markReconciled(wabaId, syncStartedAt);
  await require('./patientMobileVerificationLifecycle.service').signal();
  return items;
}

async function enqueueCreateTemplatesJob(data) {
  const binding = await brokerTemplateBinding(data?.wabaId);
  if (binding) {
    const {job}=await jobRequestsService.enqueueUniqueJobRequest({type:'whatsapp_template_create',priority:'normal',origin:'whatsapp_template_create',maxAttempts:3,
      dedupeScope:'create:'+require('node:crypto').createHash('sha256').update(JSON.stringify(data)).digest('hex')+':'+Math.floor(Date.now()/60000),
      payload:{wabaId:data.wabaId,clinicId:data.clinicId,groupId:data.groupId,assignmentScope:data.assignmentScope,
        ...(data.catalogTemplateIds ? { catalogTemplateIds: data.catalogTemplateIds } : {})}});
    return job;
  }
  if (data.catalogTemplateIds && require('../lib/whatsappAuthorizedBrokerClient').configuration()) {
    throw new Error('whatsapp_authorized_binding_unavailable');
  }
  return queues.whatsappTemplateCreate.add('create', data, {
    attempts: 5,
    backoff: { type: 'exponential', delay: 60000 },
    removeOnComplete: true,
    removeOnFail: false,
  });
}

async function enqueuePropagateCatalogTemplateJob(data) {
  if (require('../lib/whatsappAuthorizedBrokerClient').configuration()) {
    const catalog = await getCatalogTemplateById(data.templateCatalogId);
    if (!catalog) throw Error('catalog_not_found');
    const generation = require('../lib/whatsapp-catalog-propagation').catalogDigest(catalog);
    const {job}=await jobRequestsService.enqueueUniqueJobRequest({type:'whatsapp_template_create',priority:'normal',origin:'whatsapp_catalog_propagation',maxAttempts:3,
      dedupeScope:`propagate:${data.templateCatalogId}:${generation}`,
      payload:{...data,catalogGeneration:generation,mode:'propagate_catalog_item'}});
    return job;
  }
  return queues.whatsappTemplateCreate.add('propagate_catalog_item', data, {
    attempts: 5,
    backoff: { type: 'exponential', delay: 60000 },
    removeOnComplete: true,
    removeOnFail: false,
  });
}

function catalogPropagationCoordinator() {
  const { createPropagation, catalogDigest } = require('../lib/whatsapp-catalog-propagation');
  return createPropagation({
    JobRequest: db.JobRequest, sequelize: db.sequelize, loadCatalog: getCatalogTemplateById,
    listClinics: clinicIds => Clinica.findAll({ ...(Array.isArray(clinicIds)
      ? { where: { id_clinica: { [Op.in]: clinicIds } } } : {}),
      attributes: ['id_clinica', 'grupoClinicaId', 'configuracion'], order: [['id_clinica', 'ASC']], raw: true }),
    resolveConfig: clinicId => require('./whatsapp.service').getClinicConfig(clinicId),
    applies: (template, clinic) => templateAppliesToDisciplines(template,
      normalizeDisciplines(clinic.configuracion?.disciplinas).length ? normalizeDisciplines(clinic.configuracion.disciplinas) : ['dental'],
      clinic.grupoClinicaId),
    enqueue: (...args) => jobRequestsService.enqueueUniqueJobRequest(...args),
    propagate: propagateCatalogTemplateToAllClinics,
    acquireLease: wabaId => acquireWabaCatalogCreationLease(wabaId, { sequelizeInstance: db.sequelize, waitSeconds: 0 }),
    extraTargets: async (template, payload) => {
      if (!requiresAllWhatsappAccounts(template)) return [];
      const broker = require('../lib/whatsappAuthorizedBrokerClient'), targets = new Map();
      for (const candidate of broker.configuration()?.bindings || []) {
        if (!candidate.sendEnabled || targets.has(candidate.wabaId)
          || payload.clinicIds && !payload.clinicIds.includes(candidate.clinicId)
          || payload.wabaIds && !payload.wabaIds.map(String).includes(String(candidate.wabaId))) continue;
        try {
          const binding = await brokerTemplateBinding(candidate.wabaId, candidate.clinicId);
          if (!binding) continue;
          const asset = await ClinicMetaAsset.findByPk(binding.assetId);
          if (!asset || require('../lib/whatsappManualDisconnect').current(asset, binding)
            || (asset.additionalData?.whatsappHealth?.can_send === false
              && !(require('../lib/whatsapp-configuration-template').required(template)
                && asset.additionalData.whatsappHealth.reason_code === 'meta_error_131042_payment_missing'))) continue;
          targets.set(candidate.wabaId, { key: 'waba:' + candidate.wabaId, wabaId: String(candidate.wabaId),
            clinicIds: [candidate.clinicId], provisioning: { clinicId: asset.assignmentScope === 'clinic' ? Number(asset.clinicaId) : null,
              groupId: asset.grupoClinicaId || null, assignmentScope: asset.assignmentScope } });
        } catch (_) {
          targets.set(candidate.wabaId, { key: 'waba:' + candidate.wabaId, wabaId: String(candidate.wabaId),
            clinicIds: [candidate.clinicId], planningError: true });
        }
      }
      return [...targets.values()];
    },
    provisionSecondary: async ({ target, catalogId, generation }) => {
      const asset = await resolveWabaAssetById(target.wabaId), scope = target.provisioning;
      if (!asset || asset.assignmentScope !== scope.assignmentScope
        || Number(asset.clinicaId || 0) !== Number(scope.clinicId || 0) && scope.assignmentScope === 'clinic'
        || Number(asset.grupoClinicaId || 0) !== Number(scope.groupId || 0)) throw Error('catalog_propagation_routing_changed');
      if (require('../lib/whatsapp-catalog-propagation').catalogDigest(await getCatalogTemplateById(catalogId)) !== generation) {
        throw Error('catalog_propagation_source_changed');
      }
      return createTemplatesFromCatalog({ wabaId: target.wabaId, ...scope, catalogTemplateIds: [catalogId] });
    },
    settleCatalog: async ({ catalogId, generation, parentId, runtimeNamespace, state }) => db.sequelize.transaction(async transaction => {
      const catalog = await WhatsappTemplateCatalog.findByPk(catalogId, { transaction, lock: transaction.LOCK.UPDATE,
        include: [{ model: WhatsappTemplateCatalogDiscipline, as: 'disciplinas' }] });
      if (!catalog || catalogDigest(catalog) !== generation) return;
      const newer = await db.JobRequest.findOne({ where: { type: 'whatsapp_template_create', origin: 'whatsapp_catalog_propagation',
        id: { [Op.gt]: parentId }, [Op.and]: [
          db.sequelize.where(db.sequelize.json('payload.templateCatalogId'), catalogId),
          db.sequelize.where(db.sequelize.json('payload.__runtime_namespace'), runtimeNamespace),
        ] }, transaction });
      if (newer) return;
      await catalog.update({ propagation_state: state, ...(state === 'completed' ? { last_propagated_at: new Date() } : {}) },
        { transaction, silent: true });
    }),
  });
}

async function runCatalogPropagationJob(payload, job) {
  const coordinator = catalogPropagationCoordinator();
  return payload.mode === 'propagate_catalog_target' ? coordinator.target(payload, job) : coordinator.parent(payload, job);
}

function buildDelayedSyncJobId({ wabaId, delayMs, dedupeWindowMs }) {
  const safeWabaId = String(wabaId || '').trim();
  if (!safeWabaId || !delayMs || delayMs <= 0) {
    return null;
  }

  const windowMs = Math.max(delayMs, dedupeWindowMs || delayMs);
  const bucket = Math.floor((Date.now() + delayMs) / windowMs);
  const normalizedWabaId = safeWabaId.replace(/[^a-zA-Z0-9_-]+/g, '-');
  return `sync-${normalizedWabaId}-followup-${bucket}`;
}

async function enqueueSyncTemplatesJob(data, options = {}) {
  const delayMs = Math.max(0, Number(options.delayMs || 0));
  const jobId = buildDelayedSyncJobId({
    wabaId: data?.wabaId,
    delayMs,
    dedupeWindowMs: options.dedupeWindowMs,
  });

  if (delayMs > 0 || await brokerTemplateBinding(data?.wabaId || data?.waba_id)) {
    const wabaId = String(data?.wabaId || data?.waba_id || '').trim();
    if (!wabaId) {
      throw new Error('whatsapp_template_sync_delayed requires data.wabaId');
    }
    const nextRunAt = new Date(Date.now() + delayMs);
    const { job } = await jobRequestsService.enqueueUniqueJobRequest({
      type: 'whatsapp_template_sync_delayed',
      priority: 'normal',
      status: 'waiting',
      origin: 'whatsapp_template_followup',
      maxAttempts: 5,
      nextRunAt,
      dedupeScope: data.customSubmissionId ? `custom-submission:${Number(data.customSubmissionId)}` : jobId || `waba:${wabaId}:sync`,
      // Nunca persistir accessToken en JobRequests: el handler resuelve el
      // asset activo y sus credenciales justo antes de consultar Meta.
      payload: {
        wabaId,
        trigger: String(data?.trigger || 'template_followup').trim() || 'template_followup',
        scheduled_for: nextRunAt.toISOString(),
        ...(data.customSubmissionId && data.replicaTargets?.length ? { replicaTargets: data.replicaTargets } : {}),
        ...(data.customSubmissionId ? { customSubmissionId: Number(data.customSubmissionId), customReplacement: data.customReplacement || null } : {}),
      },
    });
    return job;
  }

  return queues.whatsappTemplateSync.add('sync', data, {
    attempts: 5,
    backoff: { type: 'exponential', delay: 60000 },
    removeOnComplete: true,
    removeOnFail: false,
  });
}

async function runDelayedSyncTemplatesJob(payload = {}) {
  const wabaId = String(payload.wabaId || payload.waba_id || '').trim();
  if (!wabaId) {
    throw new Error('whatsapp_template_sync_delayed requires payload.wabaId');
  }

  const scheduledFor = new Date(payload.scheduled_for || '');
  if (Number.isFinite(scheduledFor.getTime()) && scheduledFor.getTime() > Date.now() + 1000) {
    return {
      status: 'waiting',
      nextAllowedAt: scheduledFor,
      result: { waiting: true, wabaId, scheduled_for: scheduledFor.toISOString() },
    };
  }

  try {
    const asset = await resolveWabaAssetById(wabaId);
    if (!asset?.waAccessToken && !asset?.whatsappAuthorizedBinding) {
      throw Object.assign(new Error('whatsapp_template_connection_unavailable'), { code: 'whatsapp_template_connection_unavailable' });
    }
    await syncTemplatesForWaba({ wabaId, accessToken: asset.waAccessToken });
    if (payload.replicaTargets?.length && payload.customSubmissionId) {
      await recoverCustomTemplateReplicas(wabaId, payload.customSubmissionId, payload.replicaTargets);
    }
    if (payload.customReplacement) {
      const replacement = payload.customReplacement;
      const row = await WhatsappTemplate.findByPk(Number(replacement.newTemplateId));
      if (!row || String(row.waba_id) !== wabaId || row.origin !== 'custom'
        || Number(row.created_by_user_id) !== Number(replacement.createdByUserId)) throw Error('template_replacement_scope_changed');
      await reconcileCustomReplacement(row, { replaceTemplateId: replacement.oldTemplateId,
        createdByUserId: replacement.createdByUserId, clinicId: replacement.clinicId });
    }
  } catch (error) {
    const code = templateSyncState.blockedCode(error);
    if (!code) throw error;
    // Retain pending notices. A security denial is not a transport retry and
    // must not multiply five attempts inside every two-minute sweep.
    return { status: 'failed', retryable: false, error: Object.assign(new Error(code), { code }),
      result: { wabaId, reason: code, notices_preserved: true } };
  }
  return {
    status: 'completed',
    result: {
      wabaId,
      trigger: String(payload.trigger || 'template_followup').trim() || 'template_followup',
    },
  };
}

async function enqueueSyncForAllWabas(options = {}) {
  const onlyPending = options?.onlyPending === true;
  const onlyAccountEvents = options?.onlyAccountEvents === true;
  let targetWabaIds = null;

  if (onlyPending || onlyAccountEvents) {
    const adminWabaIds = await whatsappInboxAdminSync.pendingWabaIds();
    if (onlyAccountEvents) {
      targetWabaIds = adminWabaIds;
    } else {
      const pendingRows = await WhatsappTemplate.findAll({
        where: {
          is_active: true,
          waba_id: { [Op.ne]: null },
          status: { [Op.in]: [WHATSAPP_TEMPLATE_STATUS.PENDING, 'IN_REVIEW'] },
        },
        attributes: ['waba_id'],
        raw: true,
        group: ['waba_id'],
      });
      const pendingWabaIds = pendingRows
        .map((row) => String(row?.waba_id || '').trim())
        .filter(Boolean);

      const liveLists = await MarketingPatientList.findAll({
        where: {
          objective_id: 'mass_sends',
          status: { [Op.in]: ['prepared', 'queued', 'sending', 'scheduled', 'waiting_template_approval', 'paused'] },
        },
        attributes: ['criteria', 'template_snapshot'],
        raw: true,
      });
      const liveTemplateIds = Array.from(new Set(liveLists
        .filter((row) => String(parseMaybeJson(row?.criteria)?.dispatch?.status || '').toLowerCase() !== 'paused_review')
        .map((row) => Number(
          parseMaybeJson(row?.criteria)?.dispatch?.whatsapp_template_id
          || parseMaybeJson(row?.criteria)?.whatsapp_template_id
          || parseMaybeJson(row?.template_snapshot)?.id
          || 0
        ))
        .filter((id) => Number.isInteger(id) && id > 0)));
      const liveTemplateRows = liveTemplateIds.length
        ? await WhatsappTemplate.findAll({
          where: { id: { [Op.in]: liveTemplateIds }, is_active: true, waba_id: { [Op.ne]: null } },
          attributes: ['waba_id'],
          raw: true,
        })
        : [];
      targetWabaIds = Array.from(new Set([
        ...adminWabaIds,
        ...pendingWabaIds,
        ...liveTemplateRows.map((row) => String(row?.waba_id || '').trim()).filter(Boolean),
      ]));
    }
    if (!targetWabaIds.length) {
      return { queued: 0, only_pending: onlyPending, only_account_events: onlyAccountEvents };
    }
  }

  const assets = await ClinicMetaAsset.findAll({
    where: {
      isActive: true,
      assetType: { [Op.in]: ['whatsapp_phone_number', 'whatsapp_business_account'] },
      wabaId: targetWabaIds ? { [Op.in]: targetWabaIds } : { [Op.ne]: null },
    },
    attributes: ['id', 'assetType', 'assignmentScope', 'wabaId', 'waAccessToken', 'updatedAt'],
    order: [
      [db.sequelize.literal("CASE WHEN assetType = 'whatsapp_phone_number' THEN 0 ELSE 1 END"), 'ASC'],
      [db.sequelize.literal("CASE WHEN assignmentScope = 'group' THEN 0 ELSE 1 END"), 'ASC'],
      ['updatedAt', 'DESC'],
      ['id', 'DESC'],
    ],
    raw: true,
  });

  let queued = 0;
  const seenWabas = new Set();
  const configuredBindings = require('../lib/whatsappAuthorizedBrokerClient').configuration()?.bindings || [];
  const candidateIds = targetWabaIds || [...configuredBindings.map(binding => binding.wabaId), ...assets.map(asset => asset.wabaId)];
  const syncStates = await templateSyncState.recentJobs({ query: (...args) => db.sequelize.query(...args),
    wabaIds: candidateIds, namespace: jobRequestsService.getCurrentRuntimeNamespace() });
  const deferredWabas = new Set();
  // Authorized connections have intentionally inactive legacy rows and no token.
  // Queue only fresh metadata-only jobs; never resume the quarantined Bull backlog.
  for (const candidate of configuredBindings) {
    if (!candidate.sendEnabled || targetWabaIds && !targetWabaIds.includes(candidate.wabaId) || seenWabas.has(candidate.wabaId)) continue;
    if (templateSyncState.deferReason(syncStates.get(candidate.wabaId))) {
      seenWabas.add(candidate.wabaId); deferredWabas.add(candidate.wabaId); continue;
    }
    if (!await brokerTemplateBinding(candidate.wabaId,candidate.clinicId)) continue;
    await enqueueSyncTemplatesJob({wabaId:candidate.wabaId});
    seenWabas.add(candidate.wabaId); queued++;
  }
  for (const asset of assets) {
    if (!asset.wabaId || !asset.waAccessToken) continue;
    if (seenWabas.has(asset.wabaId)) continue;
    if (templateSyncState.deferReason(syncStates.get(String(asset.wabaId)))) {
      seenWabas.add(asset.wabaId); deferredWabas.add(asset.wabaId); continue;
    }
    seenWabas.add(asset.wabaId);
    await enqueueSyncTemplatesJob({ wabaId: asset.wabaId, accessToken: asset.waAccessToken });
    queued += 1;
  }

  return { queued, deferred: deferredWabas.size, only_pending: onlyPending, only_account_events: onlyAccountEvents, relevant_wabas: targetWabaIds?.length || null };
}

module.exports = {
  runCatalogPropagationJob,
  enqueueCustomTemplateReconciliation,
  reconcileClinicCustomTemplates,
  createTemplatesFromCatalog,
  createCustomTemplateForClinic,
  createPlaceholderTemplatesForClinic,
  propagateCatalogTemplateToAllClinics,
  syncTemplatesForWaba,
  enqueueStalePendingTemplateResubmissions,
  runStalePendingTemplateResubmission,
  enqueueCreateTemplatesJob,
  enqueuePropagateCatalogTemplateJob,
  enqueueSyncTemplatesJob,
  runDelayedSyncTemplatesJob,
  enqueueSyncForAllWabas,
  upsertClinicOverrideTemplateForClinic,
  _test: {
    prepareTemplateImageHeaderForMeta,
    getImageHeaderSampleIssue,
    buildImageHeaderSamplePendingReason,
    buildVariableContractFromBody,
    reconcileCustomReplacement,
    replaceTemplateInEditableBulkSends,
    findSameContractRemoteTemplate,
    findReconciledCatalogTemplate,
    isStaleReviewRequestTemplate,
    hasApprovedReviewReplacement,
    findApprovedReviewReplacement,
    findPreparedReviewSubmission,
    findPreparedCatalogSubmission,
    CATALOG_SUBMISSION_UNCONFIRMED,
    CATALOG_SUBMISSION_NOT_STARTED,
    isRetryableMetaError,
    REVIEW_SUBMISSION_UNCONFIRMED,
    isDuplicateTemplateNameError,
    buildMetaTemplateCheckpointPendingError,
  },
};

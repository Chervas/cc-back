'use strict';
const db = require('../../models');
const { Op } = require('sequelize');
const axios = require('../lib/metaQuarantineHttp');
const crypto = require('crypto');
const whatsappService = require('../services/whatsapp.service');
const whatsappPaymentStatusService = require('../services/whatsappPaymentStatus.service');
const {
  buildRegisteredSnapshot,
  enqueueSyncPhonesJob,
} = require('../services/whatsappPhones.service');
const whatsappCoexistenceService = require('../services/whatsappCoexistence.service');
const whatsappAccountComplianceService = require('../services/whatsappAccountCompliance.service');
const whatsappAccountHealthService = require('../services/whatsappAccountHealth.service');
const whatsappAuthorizedPhoneRefreshService = require('../services/whatsappAuthorizedPhoneRefresh.service');
const { profilePictureUrl: safeProfilePictureUrl } = require('../../services/integrations-broker/src/whatsapp-profile-picture');
const whatsappChannelBindingsService = require('../services/whatsappChannelBindings.service');
const whatsappPermissionInventoryService = require('../services/whatsappPermissionInventory.service');
const { buildWhatsappProfileAlignment } = require('../lib/whatsapp-profile-alignment');
const { filterEffectiveWhatsappPhoneAssets } = require('../lib/effective-whatsapp-phone');
const whatsappDeliveryGovernanceService = require('../services/whatsappDeliveryGovernance.service');
const { buildWhatsappTemplateVariableContract } = require('../lib/whatsapp-template-contract');
const { buttonIndex: bulkOptOutButtonIndex } = require('../lib/whatsapp-bulk-opt-out');
const { haveSameTemplateComponents } = require('../lib/whatsapp-template-components');
const { isPropdentalAvailabilityInstance, templateBelongsToClinic } = require('../lib/whatsapp-propdental-availability');
const { filterTemplatesForClinic } = require('../services/whatsappTemplateScope.service');
const {
  buildWhatsappTemplateCatalogCoverage,
  buildWhatsappCatalogStatus,
} = require('../lib/whatsapp-template-catalog-coverage');
const {
  canUserAccessWhatsappTemplateAsset,
  canUserSelectWhatsappTemplate,
  isLegacyUnassignedWhatsappTemplate,
  isSystemWhatsappTemplate,
  isWhatsappTemplateOwnedByUser,
} = require('../lib/whatsapp-template-ownership');
const {
  getWhatsappTemplateUsages,
  isAdminOnlyWhatsappTemplate,
  isReviewWorkflowWhatsappTemplate,
} = require('../lib/whatsapp-template-workflow');
const {
  getAccessibleMarketingClinicIds,
  hasMarketingClinicScopeAccess,
} = require('../lib/marketingScopeAccess');
const {
  normalizeWhatsappLocale,
  requireWhatsappLocale,
  resolveCatalogFamilyKey,
} = require('../lib/whatsapp-template-locale');
const {
  buildWhatsappRoutingAdditionalData,
  normalizeWhatsappChannelRole,
  normalizeWhatsappSecondaryPurposes,
  normalizeWhatsappSecondaryUnavailableAction,
  resolveWhatsappRouting,
} = require('../lib/whatsapp-channel-role');
const {
  clearWhatsappPhoneRoleCollision,
  hasWhatsappPrimaryForScope,
  unassignWhatsappPhoneAsset,
  whatsappPhoneScopeWhere,
} = require('../services/whatsappPhoneAssignment.service');

const {
  ClinicMetaAsset,
  UsuarioClinica,
  Clinica,
  WhatsappTemplate,
  MarketingPatientList,
  AutomationFlowCatalog,
  AutomationFlowTemplateV2,
  Tratamiento,
  MetaConnection,
  GrupoClinica,
  WhatsappTemplateCatalog,
  WhatsappTemplateCatalogDiscipline,
} = db;

const ADMIN_USER_IDS = (process.env.ADMIN_USER_IDS || '1,44').split(',').map((v) => parseInt(v.trim(), 10)).filter((n) => !Number.isNaN(n));
const META_API_VERSION = process.env.META_API_VERSION || 'v22.0';
const META_GRAPH_TOKEN = process.env.META_GRAPH_TOKEN || process.env.META_SYSTEM_USER_TOKEN || null;
const META_BUSINESS_ID = process.env.META_BUSINESS_ID || process.env.META_BM_ID || null;
const PREVERIFIED_ENABLED = String(process.env.WHATSAPP_PREVERIFIED_ENABLED || 'false').toLowerCase() === 'true';
const BUSINESS_VERIFICATION_CACHE_TTL_MS = 60 * 60 * 1000;
const businessVerificationCache = new Map();

function isWhatsappGlobalAdmin(userId) {
  return ADMIN_USER_IDS.includes(Number(userId));
}

const paymentRecoveryTest = require('../services/whatsappPaymentRecoveryTest.service').createService({
  authorize: ({ clinicId, userId }) => hasMarketingClinicScopeAccess({ userId, clinicIds: [clinicId],
    access: 'write', globalAdminCheck: isWhatsappGlobalAdmin }),
});

async function handlePaymentRecoveryTest(req, res, send) {
  res.set('Cache-Control', 'no-store');
  try {
    const input = send ? req.body || {} : req.query || {};
    const result = await paymentRecoveryTest[send ? 'send' : 'get']({ clinicId: Number(input.clinic_id),
      phoneNumberId: req.params.phoneNumberId, userId: Number(req.userData?.userId),
      requestId: input.request_id, ...(send ? { to: input.to } : {}) });
    res.json(result);
  } catch (error) {
    if (error?.code === 'payment_test_rate_limited' || !send && error?.code === 'rate_limited') {
      res.set('Retry-After', '60');
      return res.status(429).json({ error: 'payment_test_rate_limited', retry_after_seconds: 60 });
    }
    const status = [400, 403, 404, 409].includes(error.statusCode || error.status) ? error.statusCode || error.status : 503;
    const code = /^(payment_test_|payment_probe_)/.test(error.code || '') ? error.code : 'payment_test_unavailable';
    res.status(status).json({ error: code, retry_after_seconds: error.details?.retry_after_seconds || null });
  }
}
exports.getPaymentRecoveryTest = (req, res) => handlePaymentRecoveryTest(req, res, false);
exports.sendPaymentRecoveryTest = (req, res) => handlePaymentRecoveryTest(req, res, true);

async function assertWhatsappTemplateClinicAccess({ clinicId, userId }) {
  const safeClinicId = Number(clinicId);
  const safeUserId = Number(userId);
  const allowed = Number.isInteger(safeClinicId)
    && safeClinicId > 0
    && Number.isInteger(safeUserId)
    && safeUserId > 0
    && await hasMarketingClinicScopeAccess({
      userId: safeUserId,
      clinicIds: [safeClinicId],
      access: 'read',
      globalAdminCheck: isWhatsappGlobalAdmin,
    });
  if (allowed) return true;

  const error = new Error('whatsapp_template_clinic_scope_forbidden');
  error.code = 'whatsapp_template_clinic_scope_forbidden';
  error.statusCode = 403;
  throw error;
}

async function getUserClinics(userId) {
  const isAdmin = ADMIN_USER_IDS.includes(Number(userId));
  if (isAdmin) {
    const clinics = await Clinica.findAll({ attributes: ['id_clinica'], raw: true });
    return {
      clinicIds: clinics.map((c) => c.id_clinica),
      isAggregateAllowed: true,
    };
  }
  const memberships = await UsuarioClinica.findAll({
    where: { id_usuario: userId },
    attributes: ['id_clinica', 'rol_clinica'],
    raw: true,
  });
  const clinicIds = await getAccessibleMarketingClinicIds({ userId,
    clinicIds: memberships.map((m) => m.id_clinica), access: 'read', globalAdminCheck: isWhatsappGlobalAdmin });
  // A clinic owner/admin is not a platform administrator.
  return { clinicIds, isAggregateAllowed: false };
}

function assertAdmin(req, res) {
  const uid = Number(req.userData?.userId);
  if (!uid || !ADMIN_USER_IDS.includes(uid)) {
    res.status(403).json({ error: 'admin_only' });
    return false;
  }
  return true;
}

function extractTemplatePlaceholderIndexes(value) {
  return Array.from(new Set(
    Array.from(String(value || '').matchAll(/{{\s*(\d+)\s*}}/g))
      .map((match) => Number(match[1]))
      .filter((index) => Number.isInteger(index) && index > 0)
  )).sort((left, right) => left - right);
}

function assertMatchingTranslationVariableContract({ sourceBody, translatedBody }, res) {
  const source = extractTemplatePlaceholderIndexes(sourceBody);
  const translated = extractTemplatePlaceholderIndexes(translatedBody);
  if (JSON.stringify(source) === JSON.stringify(translated)) return true;
  res.status(400).json({
    error: 'whatsapp_template_translation_variable_contract_mismatch',
    message: 'La traducción debe conservar exactamente las mismas variables que la plantilla original.',
    expected_placeholders: source,
    received_placeholders: translated,
  });
  return false;
}

function buildCatalogTranslationName(familyKey, locale) {
  const suffix = `__${locale}`;
  const base = String(familyKey || 'plantilla').slice(0, Math.max(1, 100 - suffix.length));
  return `${base}${suffix}`;
}

function buildCatalogTranslationDisplayName(item, locale) {
  const label = locale === 'ca' ? 'Català' : 'English';
  return `${String(item?.display_name || item?.name || 'Plantilla').trim()} · ${label}`.slice(0, 150);
}

function replaceCatalogBodyComponent(components, bodyText) {
  const parsed = Array.isArray(components)
    ? components
    : (() => {
        try {
          return JSON.parse(components || '[]');
        } catch (_error) {
          return [];
        }
      })();
  if (!Array.isArray(parsed) || !parsed.length) return components || null;
  let replaced = false;
  const next = parsed.map((component) => {
    if (String(component?.type || '').trim().toUpperCase() !== 'BODY') return component;
    replaced = true;
    return { ...component, text: bodyText };
  });
  return replaced ? next : [...next, { type: 'BODY', text: bodyText }];
}

function buildDuplicateDisplayName(baseDisplayName, duplicateIndex) {
  const base = String(baseDisplayName || '').trim();
  if (!base) return duplicateIndex > 1 ? `Copia ${duplicateIndex}` : 'Copia';
  return duplicateIndex > 1 ? `${base} (copia ${duplicateIndex})` : `${base} (copia)`;
}

function buildDuplicateTechnicalName(baseName, duplicateIndex) {
  const normalized = String(baseName || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const safeBase = normalized || 'plantilla';
  return duplicateIndex > 1 ? `${safeBase}_copy_${duplicateIndex}` : `${safeBase}_copy`;
}

async function resolveWhatsappCatalogDuplicateNames(itemId, { baseName, baseDisplayName }) {
  const rows = await WhatsappTemplateCatalog.findAll({
    attributes: ['id', 'name', 'display_name'],
    raw: true,
  });
  const takenNames = new Set(
    rows
      .filter((row) => Number(row.id) !== Number(itemId))
      .map((row) => String(row.name || '').trim().toLowerCase())
      .filter(Boolean)
  );
  const takenDisplayNames = new Set(
    rows
      .filter((row) => Number(row.id) !== Number(itemId))
      .map((row) => String(row.display_name || '').trim().toLowerCase())
      .filter(Boolean)
  );

  let duplicateIndex = 1;
  let nextName = buildDuplicateTechnicalName(baseName, duplicateIndex);
  let nextDisplayName = buildDuplicateDisplayName(baseDisplayName || baseName, duplicateIndex);

  while (
    takenNames.has(String(nextName).trim().toLowerCase()) ||
    takenDisplayNames.has(String(nextDisplayName).trim().toLowerCase())
  ) {
    duplicateIndex += 1;
    nextName = buildDuplicateTechnicalName(baseName, duplicateIndex);
    nextDisplayName = buildDuplicateDisplayName(baseDisplayName || baseName, duplicateIndex);
  }

  return { name: nextName, display_name: nextDisplayName };
}

function parseIntOrNull(value) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isInteger(parsed) ? parsed : null;
}

function sanitizeTemplateKey(raw) {
  const base = String(raw || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return base || null;
}

function sanitizeTemplateReference(raw) {
  const base = String(raw || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return base || null;
}

async function getUserGroupIds({ clinicIds, isAggregateAllowed }) {
  if (isAggregateAllowed) {
    const clinics = await Clinica.findAll({
      attributes: ['grupoClinicaId'],
      raw: true,
    });
    return Array.from(
      new Set(clinics.map((c) => c.grupoClinicaId).filter((g) => !!g))
    );
  }

  if (!clinicIds.length) {
    return [];
  }

  const clinics = await Clinica.findAll({
    where: { id_clinica: { [Op.in]: clinicIds } },
    attributes: ['grupoClinicaId'],
    raw: true,
  });
  return Array.from(
    new Set(clinics.map((c) => c.grupoClinicaId).filter((g) => !!g))
  );
}

function parseWaError(err) {
  const base = err?.response?.data || err?.message || err;
  const nestedError = base?.error?.error || base?.error || base;
  const code = nestedError?.code || null;
  const subcode = nestedError?.error_subcode || nestedError?.subcode || null;
  const message = nestedError?.message || String(base?.message || base || '');
  return { code, subcode, message, raw: base };
}

function validateCatalogTemplateBodyForMeta(bodyText) {
  const text = typeof bodyText === 'string' ? bodyText : '';
  const issues = [];

  if (!text.trim()) {
    issues.push('El cuerpo de la plantilla no puede estar vacío.');
    return issues;
  }

  if (/^\s*\{\{\d+\}\}/.test(text)) {
    issues.push('Meta no permite que el cuerpo empiece por una variable.');
  }

  if (/\{\{\d+\}\}\s*$/.test(text)) {
    issues.push('Meta no permite que el cuerpo termine en una variable; añade texto fijo después del último placeholder.');
  }

  if (/\{\{\d+\}\}\{\{\d+\}\}/.test(text)) {
    issues.push('Meta no permite variables consecutivas sin texto fijo entre ellas.');
  }

  return issues;
}

function assertValidCatalogTemplatePayload({ bodyText }, res) {
  const issues = validateCatalogTemplateBodyForMeta(bodyText);
  if (!issues.length) {
    return true;
  }

  res.status(400).json({
    error: 'invalid_template_body',
    details: issues,
  });
  return false;
}

function normalizeWhatsappBusinessProfile(payload) {
  if (!payload) return null;
  if (Array.isArray(payload)) return payload[0] || null;
  if (Array.isArray(payload.data)) return payload.data[0] || null;
  return payload;
}

async function fetchBusinessVerificationStatus({ businessId }) {
  if (!businessId || !META_GRAPH_TOKEN) return null;
  const cached = businessVerificationCache.get(String(businessId));
  if (cached && Date.now() - cached.checkedAt < BUSINESS_VERIFICATION_CACHE_TTL_MS) {
    return cached.status;
  }
  try {
    const resp = await axios.get(`https://graph.facebook.com/${META_API_VERSION}/${businessId}` , {
      headers: { Authorization: `Bearer ${META_GRAPH_TOKEN}` },
      params: { fields: 'verification_status' },
    });
    const status = resp.data?.verification_status || null;
    businessVerificationCache.set(String(businessId), { status, checkedAt: Date.now() });
    return status;
  } catch (err) {
    businessVerificationCache.set(String(businessId), { status: null, checkedAt: Date.now() });
    return null;
  }
}

async function resolveScopedWhatsappAssetForClinic({ clinicId, assetTypes }) {
  if (!clinicId) {
    return null;
  }

  const clinic = await Clinica.findOne({
    where: { id_clinica: clinicId },
    attributes: ['grupoClinicaId'],
    raw: true,
  });
  const groupId = clinic?.grupoClinicaId || null;

  for (const assetType of assetTypes) {
    const clinicAsset = await ClinicMetaAsset.findOne({
      where: {
        clinicaId: clinicId,
        isActive: true,
        assetType,
      },
      order: [['updatedAt', 'DESC']],
      raw: true,
    });
    if (clinicAsset) {
      return clinicAsset;
    }

    if (!groupId) {
      continue;
    }

    const groupAsset = await ClinicMetaAsset.findOne({
      where: {
        assignmentScope: 'group',
        grupoClinicaId: groupId,
        isActive: true,
        assetType,
      },
      order: [['updatedAt', 'DESC']],
      raw: true,
    });
    if (groupAsset) {
      return groupAsset;
    }
  }

  return null;
}

function getTemplateIdentityKey(templateLike) {
  const catalogTemplateId = Number(templateLike?.catalog_template_id || templateLike?.catalog?.id);
  if (Number.isFinite(catalogTemplateId) && catalogTemplateId > 0) {
    return `catalog:${catalogTemplateId}`;
  }
  const rawName = String(templateLike?.name || '').trim().toLowerCase();
  const name = rawName.replace(/_v\d+$/i, '');
  const language = String(templateLike?.language || 'es').trim().toLowerCase();
  return `${name}|${language}`;
}

function getTemplateStatusRank(templateLike) {
  const status = String(templateLike?.status || '').trim().toUpperCase();
  if (status === 'APPROVED') return 4;
  if (status === 'PENDING' || status === 'IN_REVIEW') return 3;
  if (status === 'APPROVED_PENDING') return 2;
  if (status === 'REJECTED') return 1;
  return 0;
}

function normalizeTemplateBodyText(value) {
  return String(value || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractTemplateBodyText(templateLike) {
  let components = templateLike?.components;
  if (typeof components === 'string') {
    try {
      components = JSON.parse(components);
    } catch (_) {
      components = [];
    }
  }
  const body = Array.isArray(components)
    ? components.find((component) => String(component?.type || '').trim().toUpperCase() === 'BODY')
    : null;
  return normalizeTemplateBodyText(body?.text || '');
}

function getCurrentCatalogBodyMatchRank(templateLike) {
  const catalogBody = normalizeTemplateBodyText(templateLike?.catalog?.body_text);
  if (!catalogBody) return 0;
  const templateBody = extractTemplateBodyText(templateLike);
  return templateBody && templateBody === catalogBody ? 1 : 0;
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function nodeUsesWhatsappTemplate(node, { templateId, templateName, catalogTemplateId }) {
  if (!node || String(node.type || '').toLowerCase() !== 'action/send_whatsapp') return false;
  const config = isObject(node.config) ? node.config : {};
  const nodeTemplateId = String(config.template_id || '').trim();
  const nodeTemplateName = String(config.template_name || '').trim().toLowerCase();
  const nodeCatalogTemplateId = Number(config.catalog_template_id);
  const nodeFallbackTemplateId = String(config.fallback_template_id || '').trim();
  const nodeFallbackTemplateName = String(config.fallback_template_name || '').trim().toLowerCase();
  const nodeFallbackCatalogTemplateId = Number(config.fallback_catalog_template_id);
  const accessVariant = isObject(config.access_guidance_variant)
    ? config.access_guidance_variant
    : {};
  const variantTemplateId = String(accessVariant.template_id || '').trim();
  const variantTemplateName = String(accessVariant.template_name || '').trim().toLowerCase();
  const variantCatalogTemplateId = Number(accessVariant.catalog_template_id);
  return (
    (templateId && nodeTemplateId === String(templateId))
    || (!!templateName && !!nodeTemplateName && nodeTemplateName === String(templateName).trim().toLowerCase())
    || (Number.isFinite(nodeCatalogTemplateId) && nodeCatalogTemplateId > 0 && nodeCatalogTemplateId === Number(catalogTemplateId))
    || (templateId && nodeFallbackTemplateId === String(templateId))
    || (!!templateName && !!nodeFallbackTemplateName && nodeFallbackTemplateName === String(templateName).trim().toLowerCase())
    || (Number.isFinite(nodeFallbackCatalogTemplateId) && nodeFallbackCatalogTemplateId > 0 && nodeFallbackCatalogTemplateId === Number(catalogTemplateId))
    || (templateId && variantTemplateId === String(templateId))
    || (!!templateName && !!variantTemplateName && variantTemplateName === String(templateName).trim().toLowerCase())
    || (Number.isFinite(variantCatalogTemplateId) && variantCatalogTemplateId > 0 && variantCatalogTemplateId === Number(catalogTemplateId))
  );
}

async function loadAutomationCatalogLinkedTemplates(items) {
  const rows = Array.isArray(items) ? items : [];
  const publicIdRefs = new Set();
  const templateKeyRefs = new Set();

  rows.forEach((item) => {
    const rawRef = sanitizeTemplateReference(item?.template_key);
    if (!rawRef) return;
    publicIdRefs.add(rawRef);
    const asTemplateKey = sanitizeTemplateKey(rawRef);
    if (asTemplateKey) {
      templateKeyRefs.add(asTemplateKey);
    }
  });

  if (!publicIdRefs.size && !templateKeyRefs.size) {
    return new Map();
  }

  const linkedTemplates = await AutomationFlowTemplateV2.findAll({
    where: {
      [Op.or]: [
        publicIdRefs.size ? { public_id: { [Op.in]: Array.from(publicIdRefs) } } : null,
        templateKeyRefs.size ? { template_key: { [Op.in]: Array.from(templateKeyRefs) } } : null,
      ].filter(Boolean),
    },
    attributes: ['id', 'public_id', 'template_key', 'version', 'nodes'],
    raw: true,
  });

  const byItemId = new Map();
  rows.forEach((item) => {
    const rawRef = sanitizeTemplateReference(item?.template_key);
    const version = parseIntOrNull(item?.template_version);
    if (!rawRef) {
      byItemId.set(Number(item.id), null);
      return;
    }

    const byPublicId = linkedTemplates.filter((row) => String(row.public_id || '').trim().toLowerCase() === rawRef);
    const byTemplateKey = linkedTemplates.filter((row) => sanitizeTemplateKey(row.template_key) === sanitizeTemplateKey(rawRef));
    const familyRows = byPublicId.length ? byPublicId : byTemplateKey;
    if (!familyRows.length) {
      byItemId.set(Number(item.id), null);
      return;
    }

    let match = null;
    if (version) {
      match = familyRows.find((row) => Number(row.version) === version) || null;
    }
    if (!match) {
      match = [...familyRows].sort((a, b) => Number(b.version || 0) - Number(a.version || 0))[0] || null;
    }
    byItemId.set(Number(item.id), match);
  });

  return byItemId;
}

function pickPreferredTemplate(currentTemplate, nextTemplate, clinicId) {
  if (!currentTemplate) return nextTemplate;

  const currentBlocked = String(currentTemplate?.status || '').trim().toUpperCase() !== 'APPROVED' ? 1 : 0;
  const nextBlocked = String(nextTemplate?.status || '').trim().toUpperCase() !== 'APPROVED' ? 1 : 0;
  if (currentBlocked !== nextBlocked) {
    return nextBlocked ? currentTemplate : nextTemplate;
  }

  const currentClinicId = Number(currentTemplate?.clinic_id);
  const nextClinicId = Number(nextTemplate?.clinic_id);
  const currentIsClinicOverride = Number.isFinite(currentClinicId) && currentClinicId === Number(clinicId);
  const nextIsClinicOverride = Number.isFinite(nextClinicId) && nextClinicId === Number(clinicId);

  const currentStatusRank = getTemplateStatusRank(currentTemplate);
  const nextStatusRank = getTemplateStatusRank(nextTemplate);
  const currentBodyRank = getCurrentCatalogBodyMatchRank(currentTemplate);
  const nextBodyRank = getCurrentCatalogBodyMatchRank(nextTemplate);
  const reviewCatalogIds = new Set([9, 32, 34]);
  const currentCatalogId = Number(currentTemplate?.catalog_template_id || currentTemplate?.catalog?.id || 0);
  const nextCatalogId = Number(nextTemplate?.catalog_template_id || nextTemplate?.catalog?.id || 0);
  if (
    (reviewCatalogIds.has(currentCatalogId) || reviewCatalogIds.has(nextCatalogId))
    && currentBodyRank !== nextBodyRank
  ) {
    return nextBodyRank > currentBodyRank ? nextTemplate : currentTemplate;
  }
  if (currentStatusRank !== nextStatusRank) {
    return nextStatusRank > currentStatusRank ? nextTemplate : currentTemplate;
  }

  if (currentBodyRank !== nextBodyRank) {
    return nextBodyRank > currentBodyRank ? nextTemplate : currentTemplate;
  }

  if (currentIsClinicOverride !== nextIsClinicOverride) {
    return nextIsClinicOverride ? nextTemplate : currentTemplate;
  }

  const currentUpdatedAt = new Date(currentTemplate?.updatedAt || currentTemplate?.updated_at || 0).getTime();
  const nextUpdatedAt = new Date(nextTemplate?.updatedAt || nextTemplate?.updated_at || 0).getTime();
  if (nextUpdatedAt !== currentUpdatedAt) {
    return nextUpdatedAt > currentUpdatedAt ? nextTemplate : currentTemplate;
  }

  const currentId = Number(currentTemplate?.id || 0);
  const nextId = Number(nextTemplate?.id || 0);
  return nextId > currentId ? nextTemplate : currentTemplate;
}

function annotateEffectiveWhatsappTemplateScope(template, asset) {
  if (!template || !asset) return template;
  const patch = {
    effective_assignment_scope: asset.assignmentScope || null,
    effective_group_id: asset.grupoClinicaId || null,
    effective_waba_id: asset.wabaId || null,
    effective_phone_number_id: asset.phoneNumberId || null,
    effective_waba_shared: asset.assignmentScope === 'group',
  };
  if (typeof template.setDataValue === 'function') {
    Object.entries(patch).forEach(([key, value]) => template.setDataValue(key, value));
  } else {
    Object.assign(template, patch);
  }
  return template;
}

function extractTechnicalTemplateVersion(baseName, candidateName) {
  const safeBaseName = String(baseName || '').trim();
  const safeCandidate = String(candidateName || '').trim();
  if (!safeBaseName || !safeCandidate) return null;
  if (safeCandidate === safeBaseName) return 1;
  const match = safeCandidate.match(/^(.*)_v(\d+)$/i);
  if (!match) return null;
  if (String(match[1] || '').trim() !== safeBaseName) return null;
  const parsed = Number(match[2]);
  return Number.isFinite(parsed) && parsed >= 2 ? parsed : null;
}

async function loadEffectiveWhatsappTemplatesForClinic({
  clinicId,
  userId,
  includeCatalog,
  includeUserAuthoredFromSharedWaba = false,
  includeAllTemplates = false,
}) {
  await assertWhatsappTemplateClinicAccess({ clinicId, userId });

  const includeCatalogConfig = includeCatalog
    ? [{ model: WhatsappTemplateCatalog, as: 'catalog', attributes: ['id', 'name', 'family_key', 'locale', 'display_name', 'category', 'body_text', 'variables', 'is_active'] }]
    : [];

  const overrides = await WhatsappTemplate.findAll({
    where: { clinic_id: clinicId, waba_id: null, is_active: true },
    include: includeCatalogConfig,
    order: [['updatedAt', 'DESC']],
  });

  const asset = await resolveWabaFromContext({ clinicId, userId });
  if (!asset?.wabaId) {
    const visible = includeAllTemplates
      ? overrides
      : overrides.filter((template) => canUserSelectWhatsappTemplate(
        template?.toJSON ? template.toJSON() : template,
        userId
      ));
    return filterTemplatesForClinic(visible, clinicId);
  }

  const connectedClinicScopes = [
    { clinic_id: null },
    { clinic_id: clinicId },
  ];
  const safeUserId = Number(userId);
  if (includeUserAuthoredFromSharedWaba && Number.isInteger(safeUserId) && safeUserId > 0) {
    // Una WABA de grupo comparte el nombre tecnico en Meta. El autor debe poder
    // usar su plantilla desde otra sede del mismo WABA sin exponerla al resto.
    connectedClinicScopes.push({ created_by_user_id: safeUserId });
  }

  const connectedTemplates = await WhatsappTemplate.findAll({
    where: {
      waba_id: asset.wabaId,
      is_active: true,
      [Op.or]: connectedClinicScopes,
    },
    include: includeCatalogConfig,
    order: [['updatedAt', 'DESC']],
  });

  const effective = new Map();
  const visibleConnectedTemplates = includeAllTemplates
    ? connectedTemplates
    : connectedTemplates.filter((template) => canUserSelectWhatsappTemplate(
      template?.toJSON ? template.toJSON() : template,
      userId
    ));
  const visibleOverrides = includeAllTemplates
    ? overrides
    : overrides.filter((template) => canUserSelectWhatsappTemplate(
      template?.toJSON ? template.toJSON() : template,
      userId
    ));
  visibleConnectedTemplates.forEach((template) => {
    const key = getTemplateIdentityKey(template);
    effective.set(key, pickPreferredTemplate(effective.get(key), template, clinicId));
  });
  visibleOverrides.forEach((template) => {
    if (String(template.status || '').toUpperCase() === 'APPROVED') {
      // Local clinic references cannot override the sender's real catalog.
      template = require('../lib/whatsapp-template-scope').selectTemplateInWaba(
        template, visibleConnectedTemplates, { clinicId, wabaId: asset.wabaId });
      if (!template) return;
    }
    const key = getTemplateIdentityKey(template);
    effective.set(key, pickPreferredTemplate(effective.get(key), template, clinicId));
  });
  const scoped = await filterTemplatesForClinic(Array.from(effective.values()), clinicId);
  return scoped.map((template) => annotateEffectiveWhatsappTemplateScope(template, asset));
}

async function buildWhatsappTemplateUsageMap({ clinicId, templates }) {
  const safeClinicId = Number(clinicId);
  if (!Number.isFinite(safeClinicId) || safeClinicId <= 0 || !Array.isArray(templates) || !templates.length) {
    return new Map();
  }

  const clinic = await Clinica.findOne({
    where: { id_clinica: safeClinicId },
    attributes: ['id_clinica', 'grupoClinicaId'],
    raw: true,
  });
  const groupId = Number(clinic?.grupoClinicaId);

  const flowWhere = {
    is_active: true,
    published_at: { [Op.ne]: null },
    [Op.or]: [
      { clinic_id: safeClinicId },
      ...(Number.isFinite(groupId) && groupId > 0 ? [{ group_id: groupId }] : []),
      { is_system: true },
    ],
  };

  const flows = await AutomationFlowTemplateV2.findAll({
    where: flowWhere,
    attributes: ['id', 'public_id', 'template_key', 'name', 'nodes'],
    raw: true,
    order: [['updated_at', 'DESC'], ['id', 'DESC']],
  });

  const treatments = await Tratamiento.findAll({
    where: {
      activo: true,
      appointment_automation_template_key: { [Op.ne]: null },
      [Op.or]: [
        { clinica_id: safeClinicId },
        ...(Number.isFinite(groupId) && groupId > 0 ? [{ grupo_clinica_id: groupId }] : []),
      ],
    },
    attributes: ['id_tratamiento', 'nombre', 'appointment_automation_template_key'],
    raw: true,
    order: [['nombre', 'ASC']],
  });

  const usageMap = new Map();

  templates.forEach((template) => {
    const json = template?.toJSON ? template.toJSON() : template;
    const templateId = Number(json?.id);
    const templateName = String(json?.name || '').trim();
    const catalogTemplateId = Number(json?.catalog_template_id);

    const matchedFlows = [];
    const flowKeySet = new Set();
    flows.forEach((flow) => {
      const nodes = Array.isArray(flow?.nodes) ? flow.nodes : [];
      const matches = nodes.some((node) => nodeUsesWhatsappTemplate(node, { templateId, templateName, catalogTemplateId }));
      if (!matches) return;
      const uniqueKey = `${String(flow.public_id || flow.template_key || '')}|${String(flow.id)}`;
      if (flowKeySet.has(uniqueKey)) return;
      flowKeySet.add(uniqueKey);
      matchedFlows.push({
        id: flow.id,
        public_id: flow.public_id || null,
        template_key: flow.template_key || null,
        name: flow.name || null,
      });
    });

    const matchedTemplateKeys = new Set(
      matchedFlows
        .map((flow) => String(flow.template_key || '').trim())
        .filter(Boolean)
    );

    const matchedTreatments = treatments
      .filter((treatment) => matchedTemplateKeys.has(String(treatment.appointment_automation_template_key || '').trim()))
      .map((treatment) => ({
        id: treatment.id_tratamiento,
        name: treatment.nombre || null,
      }));

    usageMap.set(Number(templateId), {
      flows: matchedFlows,
      treatments: matchedTreatments,
    });
  });

  return usageMap;
}

function assertPreverifiedEnabled(req, res) {
  if (!PREVERIFIED_ENABLED) {
    res.status(403).json({ success: false, error: 'preverified_not_enabled' });
    return false;
  }
  if (!META_BUSINESS_ID || !META_GRAPH_TOKEN) {
    res.status(400).json({ success: false, error: 'preverified_not_configured' });
    return false;
  }
  return true;
}

function generateAutoPin() {
  const n = crypto.randomInt(0, 1_000_000);
  return String(n).padStart(6, '0');
}

async function ensureAutoPin(asset, forceNew = false) {
  const additionalData = asset.additionalData || {};
  const registration = additionalData.registration || {};
  if (registration.autoPin && !forceNew) {
    return registration.autoPin;
  }
  const autoPin = generateAutoPin();
  additionalData.registration = {
    ...registration,
    autoPin,
  };
  asset.additionalData = additionalData;
  await asset.save();
  return autoPin;
}

async function updateRegistrationOnAsset(asset, registration) {
  const additionalData = asset.additionalData || {};
  additionalData.registration = {
    ...(additionalData.registration || {}),
    ...registration,
  };
  asset.additionalData = additionalData;
  await asset.save();
}

async function fetchPhoneStatus({ phoneNumberId, accessToken }) {
  if (!phoneNumberId || !accessToken) {
    return null;
  }
  try {
    const resp = await axios.get(
      `https://graph.facebook.com/${META_API_VERSION}/${phoneNumberId}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        params: {
          fields:
            'id,verified_name,display_phone_number,quality_rating,code_verification_status,status,platform_type',
        },
      }
    );
    return resp.data;
  } catch (err) {
    return null;
  }
}

async function fetchDisplayNameStatus({ phoneNumberId, accessToken }) {
  if (!phoneNumberId || !accessToken) {
    return null;
  }
  try {
    const resp = await axios.get(
      `https://graph.facebook.com/${META_API_VERSION}/${phoneNumberId}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        params: {
          fields: 'id,verified_name,name_status,new_display_name,new_name_status',
        },
      }
    );
    return resp.data || null;
  } catch (err) {
    return null;
  }
}

async function attemptPhoneRegistration({ asset, pin, useAutoPin = false }) {
  const nowIso = new Date().toISOString();
  const accessToken = asset.waAccessToken;
  const phoneNumberId = asset.phoneNumberId;
  const explicitPin = pin ? String(pin).trim() : null;
  const autoPin = await ensureAutoPin(asset, useAutoPin);

  if (!accessToken || !phoneNumberId) {
    const registration = {
      status: 'error',
      requiresPin: false,
      lastAttemptAt: nowIso,
      lastErrorMessage: 'missing_access_token_or_phone_number_id',
      lastErrorCode: null,
    };
    await updateRegistrationOnAsset(asset, registration);
    return { success: false, registration };
  }

  try {
    // Si el numero ya esta conectado, no forzamos el registro ni pedimos PIN
    const currentStatus = await whatsappService.getPhoneNumberStatus({
      phoneNumberId,
      accessToken,
    });
    if (currentStatus?.status === 'CONNECTED') {
      const registration = {
        ...buildRegisteredSnapshot(currentStatus, asset.additionalData?.registration || null),
        autoPin: explicitPin || autoPin,
      };
      await updateRegistrationOnAsset(asset, registration);
      return { success: true, registration, status: currentStatus };
    }

    const pinToUse = explicitPin || (useAutoPin ? autoPin : null);
    if (pinToUse) {
      try {
        await whatsappService.setTwoStepVerification({
          phoneNumberId,
          accessToken,
          pin: pinToUse,
        });
      } catch (pinErr) {
        const parsed = parseWaError(pinErr);
        const registration = {
          status: 'pin_required',
          requiresPin: true,
          lastAttemptAt: nowIso,
          phoneStatus: currentStatus?.status || null,
          codeVerificationStatus: currentStatus?.code_verification_status || null,
          lastErrorCode: parsed.code,
          lastErrorMessage: parsed.message,
          lastErrorRaw: parsed.raw,
        };
        await updateRegistrationOnAsset(asset, registration);
        return { success: false, registration, error: parsed };
      }
    }

    await whatsappService.registerPhoneNumber({
      phoneNumberId,
      accessToken,
      pin: pinToUse || undefined,
    });
    const status = await whatsappService.getPhoneNumberStatus({
      phoneNumberId,
      accessToken,
    });
    const registration = {
      status: 'registered',
      requiresPin: false,
      lastAttemptAt: nowIso,
      registeredAt: nowIso,
      phoneStatus: status?.status || null,
      codeVerificationStatus: status?.code_verification_status || null,
      lastErrorCode: null,
      lastErrorMessage: null,
      autoPin: explicitPin || autoPin,
    };
    await updateRegistrationOnAsset(asset, registration);
    return { success: true, registration, status };
  } catch (err) {
    const { code, message, raw } = parseWaError(err);
    const lower = (message || '').toLowerCase();
    const pinRequired = code === 100 && lower.includes('pin');
    const alreadyRegistered = lower.includes('already registered');

    if (alreadyRegistered) {
      const status = await whatsappService.getPhoneNumberStatus({
        phoneNumberId,
        accessToken,
      });
      const registration = {
        status: 'registered',
        requiresPin: false,
        lastAttemptAt: nowIso,
        registeredAt: nowIso,
        phoneStatus: status?.status || null,
        codeVerificationStatus: status?.code_verification_status || null,
        lastErrorCode: null,
        lastErrorMessage: null,
        autoPin: explicitPin || autoPin,
      };
      await updateRegistrationOnAsset(asset, registration);
      return { success: true, registration, status };
    }

    // Intento silencioso con PIN auto-generado antes de pedir intervención humana
    if (pinRequired && !explicitPin) {
      try {
        await whatsappService.registerPhoneNumber({
          phoneNumberId,
          accessToken,
          pin: autoPin,
        });
        const status = await whatsappService.getPhoneNumberStatus({
          phoneNumberId,
          accessToken,
        });
        const registration = {
          status: 'registered',
          requiresPin: false,
          lastAttemptAt: nowIso,
          registeredAt: nowIso,
          phoneStatus: status?.status || null,
          codeVerificationStatus: status?.code_verification_status || null,
          lastErrorCode: null,
          lastErrorMessage: null,
          autoPinUsed: true,
          autoPin: explicitPin || autoPin,
        };
        await updateRegistrationOnAsset(asset, registration);
        return { success: true, registration, status };
      } catch (autoErr) {
        const autoParsed = parseWaError(autoErr);
        const autoLower = (autoParsed.message || '').toLowerCase();
        if (autoLower.includes('already registered')) {
          const status = await whatsappService.getPhoneNumberStatus({
            phoneNumberId,
            accessToken,
          });
          const registration = {
            status: 'registered',
            requiresPin: false,
            lastAttemptAt: nowIso,
            registeredAt: nowIso,
            phoneStatus: status?.status || null,
            codeVerificationStatus: status?.code_verification_status || null,
            lastErrorCode: null,
            lastErrorMessage: null,
            autoPinUsed: true,
            autoPin: explicitPin || autoPin,
          };
          await updateRegistrationOnAsset(asset, registration);
          return { success: true, registration, status };
        }
        const status = await fetchPhoneStatus({ phoneNumberId, accessToken });
        const registration = {
          status: 'pin_required',
          requiresPin: true,
          lastAttemptAt: nowIso,
          phoneStatus: status?.status || null,
          codeVerificationStatus: status?.code_verification_status || null,
          lastErrorCode: autoParsed.code,
          lastErrorMessage: autoParsed.message,
          lastErrorRaw: autoParsed.raw,
          autoPinUsed: true,
          autoPin: explicitPin || autoPin,
        };
        await updateRegistrationOnAsset(asset, registration);
        return { success: false, registration, status };
      }
    }

    const status = await fetchPhoneStatus({ phoneNumberId, accessToken });
    const registration = {
      status: pinRequired ? 'pin_required' : 'error',
      requiresPin: pinRequired,
      lastAttemptAt: nowIso,
      phoneStatus: status?.status || null,
      codeVerificationStatus: status?.code_verification_status || null,
      lastErrorCode: code,
      lastErrorMessage: message,
      lastErrorRaw: raw,
      autoPin: explicitPin || autoPin,
    };
    if (code === 133016 || String(message || '').toLowerCase().includes('too many attempts')) {
      registration.status = 'blocked';
      registration.blockedUntil = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      registration.requiresPin = false;
    }
    await updateRegistrationOnAsset(asset, registration);
    return { success: false, registration, status };
  }
}

exports.getStatus = async (req, res) => {
  try {
    const clinicId = Number(req.query.clinic_id);
    if (!/^[1-9][0-9]{0,9}$/.test(String(req.query.clinic_id)) || clinicId > 2147483647) {
      return res.status(400).json({ error: 'clinic_id requerido' });
    }
    await assertWhatsappTemplateClinicAccess({ clinicId, userId: req.userData?.userId });

    const asset = await resolveScopedWhatsappAssetForClinic({
      clinicId,
      assetTypes: ['whatsapp_phone_number', 'whatsapp_business_account'],
    });

    if (!asset) {
      return res.json({ configured: false });
    }

    return res.json({
      configured: true,
      wabaId: asset.wabaId || null,
      phoneNumberId: asset.phoneNumberId || null,
      waVerifiedName: asset.waVerifiedName || null,
      quality_rating: asset.quality_rating || null,
      messaging_limit: asset.messaging_limit || null,
      phoneNumber: asset.metaAssetName || null,
      compliance: whatsappAccountComplianceService.summarizeCompliance(asset.additionalData || {}),
      business_username: asset.additionalData?.businessUsername || null,
    });
  } catch (err) {
    if (err?.statusCode === 403) return res.status(403).json({ error: 'whatsapp_clinic_scope_forbidden' });
    return res.status(500).json({ error: 'Error obteniendo estado de WhatsApp' });
  }
};

exports.listAccounts = async (req, res) => {
  try {
    const userId = req.userData?.userId;
    const membershipScope = await getUserClinics(userId);
    const clinicIds = await getAccessibleMarketingClinicIds({
      userId,
      clinicIds: membershipScope.clinicIds,
      access: 'read',
      globalAdminCheck: isWhatsappGlobalAdmin,
    });
    const isGlobalAdmin = isWhatsappGlobalAdmin(userId);
    const userGroupIds = await getUserGroupIds({ clinicIds, isAggregateAllowed: isGlobalAdmin });
    const clinicIdFilter = req.query.clinic_id ? Number(req.query.clinic_id) : null;
    const groupIdFilter = req.query.group_id ? Number(req.query.group_id) : null;
    const where = {
      isActive: true,
      assetType: 'whatsapp_phone_number',
    };

    if (groupIdFilter) {
      const groupClinics = await Clinica.findAll({
        where: { grupoClinicaId: groupIdFilter },
        attributes: ['id_clinica'],
        raw: true,
      });
      const groupClinicIds = groupClinics.map((c) => c.id_clinica).filter(Boolean);
      const groupAllowed = groupClinicIds.length > 0 && await hasMarketingClinicScopeAccess({
        userId,
        clinicIds: groupClinicIds,
        access: 'read',
        globalAdminCheck: isWhatsappGlobalAdmin,
      });
      if (!groupAllowed) {
        return res.status(403).json({ error: 'group_scope_not_allowed' });
      }
      where[Op.or] = [
        { clinicaId: { [Op.in]: groupClinicIds.length ? groupClinicIds : [-1] } },
        { assignmentScope: 'group', grupoClinicaId: groupIdFilter },
      ];
    } else if (clinicIdFilter) {
      await assertWhatsappTemplateClinicAccess({ clinicId: clinicIdFilter, userId });
      const clinic = await Clinica.findOne({
        where: { id_clinica: clinicIdFilter },
        attributes: ['grupoClinicaId'],
        raw: true,
      });
      const groupIdFromClinic = clinic?.grupoClinicaId || null;
      where[Op.or] = [
        { clinicaId: clinicIdFilter },
        { assignmentScope: 'group', grupoClinicaId: groupIdFromClinic },
      ];
    } else if (!isGlobalAdmin) {
      where[Op.or] = [
        { clinicaId: { [Op.in]: clinicIds } },
        { assignmentScope: 'group', grupoClinicaId: { [Op.in]: userGroupIds.length ? userGroupIds : [-1] } },
        { assignmentScope: 'unassigned', '$metaConnection.userId$': userId },
      ];
    }
    const assets = await ClinicMetaAsset.findAll({
      where,
      include: [
        { model: Clinica, as: 'clinica', attributes: ['id_clinica', 'nombre_clinica'] },
        { model: MetaConnection, as: 'metaConnection', attributes: ['userId'] },
      ],
      raw: true,
    });

    const payload = assets.map((a) => ({
      clinic_id: a.clinicaId,
      clinic_name: a['clinica.nombre_clinica'] || null,
      wabaId: a.wabaId || null,
      phoneNumberId: a.phoneNumberId || null,
      waVerifiedName: a.waVerifiedName || null,
      quality_rating: a.quality_rating || null,
      messaging_limit: a.messaging_limit || null,
      assignmentScope: a.assignmentScope || 'clinic',
      compliance: whatsappAccountComplianceService.summarizeCompliance(a.additionalData || {}),
      business_username: a.additionalData?.businessUsername || null,
    }));
    return res.json(payload);
  } catch (err) {
    if (err?.code === 'whatsapp_template_clinic_scope_forbidden') {
      return res.status(403).json({ error: err.code });
    }
    console.error('Error listAccounts', err);
    return res.status(500).json({ error: 'Error obteniendo cuentas WhatsApp' });
  }
};

exports.templatesSummary = async (req, res) => {
  try {
    const clinicId = Number(req.query.clinic_id);
    if (!clinicId) {
      return res.status(400).json({ error: 'clinic_id requerido' });
    }
    const totals = await loadEffectiveWhatsappTemplatesForClinic({
      clinicId,
      userId: req.userData?.userId,
      includeCatalog: false,
      includeUserAuthoredFromSharedWaba: true,
    });
    const summary = { total: 0, approved: 0, pending: 0, rejected: 0, sin_conectar: 0 };
    totals
      .filter((row) => canUserSelectWhatsappTemplate(row?.toJSON ? row.toJSON() : row, req.userData?.userId))
      .forEach((row) => {
        summary.total += 1;
        const st = String(row.status || '').toLowerCase();
        if (st === 'approved' || st === 'approved_pending') summary.approved += 1;
        else if (st === 'pending' || st === 'in_review') summary.pending += 1;
        else if (st === 'rejected') summary.rejected += 1;
        else if (st === 'sin_conectar') summary.sin_conectar += 1;
      });
    return res.json(summary);
  } catch (err) {
    if (err?.code === 'whatsapp_template_clinic_scope_forbidden') {
      return res.status(403).json({ error: err.code });
    }
    console.error('Error templatesSummary', err);
    return res.status(500).json({ error: 'Error obteniendo resumen de plantillas' });
  }
};

async function resolveWabaFromContext({ clinicId, phoneNumberId, wabaId, userId }) {
  const membershipScope = await getUserClinics(userId);
  const clinicIds = await getAccessibleMarketingClinicIds({
    userId,
    clinicIds: membershipScope.clinicIds,
    access: 'read',
    globalAdminCheck: isWhatsappGlobalAdmin,
  });
  const isGlobalAdmin = isWhatsappGlobalAdmin(userId);
  const where = {
    isActive: true,
    assetType: { [Op.in]: ['whatsapp_phone_number', 'whatsapp_business_account'] },
  };

  // Resolver grupo de la clinica para soportar numeros con scope de grupo
  let clinicGroupId = null;
  let userGroupIds = [];
  if (clinicId) {
    const clinic = await Clinica.findOne({
      where: { id_clinica: clinicId },
      attributes: ['grupoClinicaId'],
      raw: true,
    });
    clinicGroupId = clinic?.grupoClinicaId || null;
  }

  if (clinicIds.length) {
    const clinics = await Clinica.findAll({
      where: { id_clinica: { [Op.in]: clinicIds } },
      attributes: ['grupoClinicaId'],
      raw: true,
    });
    userGroupIds = Array.from(
      new Set(clinics.map((c) => c.grupoClinicaId).filter((g) => !!g))
    );
  }

  if (clinicId && !phoneNumberId && !wabaId) {
    const routedAsset = await whatsappService.resolvePhoneAssetByClinic(clinicId);
    if (routedAsset) {
      return canUserAccessWhatsappTemplateAsset({
        asset: routedAsset,
        userId,
        accessibleClinicIds: clinicIds,
        accessibleGroupIds: userGroupIds,
        isGlobalAdmin,
      }) ? routedAsset : null;
    }
  }

  if (phoneNumberId) {
    where.phoneNumberId = phoneNumberId;
  }
  if (wabaId) {
    where.wabaId = wabaId;
  }
  if (!phoneNumberId && clinicId) {
    const clinicScope = [{ clinicaId: clinicId }];
    if (clinicGroupId) {
      clinicScope.push({ assignmentScope: 'group', grupoClinicaId: clinicGroupId });
    }
    where[Op.or] = clinicScope;
  }

  const broker = require('../lib/whatsappAuthorizedBrokerClient');
  const configured = broker.configuration();
  const selected = configured?.bindings.filter(b =>
    (!clinicId || b.clinicId === Number(clinicId)) && (!phoneNumberId || b.phoneId === String(phoneNumberId)) && (!wabaId || b.wabaId === String(wabaId))
    && (isGlobalAdmin || clinicIds.map(Number).includes(b.clinicId)));
  for (const candidate of selected || []) {
    const authorized = await broker.binding(candidate.clinicId,candidate.assetId);
    if (!authorized?.sendEnabled) continue;
    const asset = await ClinicMetaAsset.findByPk(candidate.assetId);
    if (asset) { asset.whatsappAuthorizedBinding=authorized; return asset; }
  }
  const asset = await ClinicMetaAsset.findOne({
    where,
    include: [{ model: MetaConnection, as: 'metaConnection', attributes: ['userId'] }],
    order: [['updatedAt', 'DESC']],
  });

  if (!asset) {
    return asset;
  }

  if (!canUserAccessWhatsappTemplateAsset({
    asset,
    userId,
    accessibleClinicIds: clinicIds,
    accessibleGroupIds: userGroupIds,
    isGlobalAdmin,
  })) {
    return null;
  }

  return asset;
}

async function resolveClinicTemplateAccounts({ clinicId, userId, requestedPhoneIds = [] }) {
  const forbidden = () => Object.assign(new Error('whatsapp_asset_scope_forbidden'), {
    code: 'whatsapp_asset_scope_forbidden', statusCode: 403,
  });
  if (!clinicId) {
    const first = await resolveWabaFromContext({ clinicId, userId, phoneNumberId: requestedPhoneIds[0] });
    if (!first) throw forbidden();
    if (first.assignmentScope === 'group' && first.grupoClinicaId) {
      const clinics = await Clinica.findAll({ where: { grupoClinicaId: first.grupoClinicaId },
        attributes: ['id_clinica'], limit: 2, raw: true });
      if (clinics.length !== 1) throw Object.assign(new Error('Selecciona una clínica para sincronizar los números del grupo.'), {
        code: 'whatsapp_template_clinic_required', statusCode: 409,
      });
      clinicId = Number(clinics[0].id_clinica);
    } else if (first.assignmentScope === 'clinic' && first.clinicaId) {
      clinicId = Number(first.clinicaId);
    } else {
      if (requestedPhoneIds.length > 1) throw forbidden();
      return [first];
    }
    await assertWhatsappTemplateClinicAccess({ clinicId, userId });
  }
  const [primary, secondary] = await Promise.all([
    whatsappService.resolvePhoneAssetByClinic(clinicId),
    whatsappService.resolvePhoneAssetByClinic(clinicId, { secondaryOnly: true }),
  ]);
  const usable = [primary, secondary].filter(asset => asset?.phoneNumberId && asset.wabaId
    && !asset.additionalData?.routing_disabled && !asset.additionalData?.whatsappArchive?.archivedAt
    && !require('../lib/whatsappManualDisconnect').current(asset, asset.whatsappAuthorizedBinding)
    && (asset.whatsappAuthorizedBinding ? asset.whatsappAuthorizedBinding.sendEnabled === true : !!asset.waAccessToken));
  const byPhone = new Map(usable.map(asset => [String(asset.phoneNumberId), asset]));
  if (requestedPhoneIds.some(id => !byPhone.has(id))) throw forbidden();
  // Return the calling editor's account first so it receives its own template ID.
  const accounts = new Map();
  for (const id of [...requestedPhoneIds, ...byPhone.keys()]) {
    const asset = byPhone.get(id);
    if (!accounts.has(String(asset.wabaId))) accounts.set(String(asset.wabaId), { ...asset, templateClinicId: clinicId });
  }
  return [...accounts.values()];
}

async function resolveAuthorizedWhatsappTemplateForSend({
  wabaId,
  userId,
  templateId,
  templateName,
  templateLanguage,
}) {
  const safeTemplateId = templateId === undefined || templateId === null || templateId === ''
    ? null
    : Number(templateId);
  const safeTemplateName = String(templateName || '').trim();
  const safeTemplateLanguage = String(templateLanguage || '').trim();

  if (safeTemplateId !== null && (!Number.isInteger(safeTemplateId) || safeTemplateId <= 0)) {
    const error = new Error('whatsapp_template_id_invalid');
    error.code = 'whatsapp_template_id_invalid';
    error.statusCode = 400;
    throw error;
  }
  if (safeTemplateId === null && !safeTemplateName) {
    const error = new Error('whatsapp_template_reference_required');
    error.code = 'whatsapp_template_reference_required';
    error.statusCode = 400;
    throw error;
  }

  const where = {
    waba_id: String(wabaId),
    is_active: true,
    status: 'APPROVED',
    ...(safeTemplateId !== null ? { id: safeTemplateId } : { name: safeTemplateName }),
    ...(safeTemplateId === null && safeTemplateLanguage ? { language: safeTemplateLanguage } : {}),
  };
  const rows = await WhatsappTemplate.findAll({
    where,
    order: [['updatedAt', 'DESC'], ['id', 'DESC']],
  });
  const plainRows = rows.map((row) => (row?.get ? row.get({ plain: true }) : row));
  const allowed = plainRows.find((row) => canUserSelectWhatsappTemplate(row, userId));

  if (!allowed) {
    const error = new Error(plainRows.length
      ? 'whatsapp_template_owner_forbidden'
      : 'whatsapp_template_not_approved');
    error.code = error.message;
    error.statusCode = plainRows.length ? 403 : 409;
    throw error;
  }

  return allowed;
}

exports.sendMessage = async (req, res) => {
  try {
    const {
      to,
      message,
      previewUrl = false,
      clinic_id: rawClinicId,
      metadata = {},
      useTemplate,
      templateId,
      template_id: legacyTemplateId,
      templateName,
      templateLanguage,
      templateParams,
      templateComponents,
    } = req.body || {};
    const userId = req.userData?.userId;
    const clinicId = Number(rawClinicId);
    const shouldUseTemplate = useTemplate === true
      || useTemplate === 1
      || ['true', '1'].includes(String(useTemplate || '').trim().toLowerCase());

    if (!to) {
      return res.status(400).json({ success: false, error: 'El campo "to" es obligatorio.' });
    }
    if (!message && !shouldUseTemplate) {
      return res.status(400).json({
        success: false,
        error: 'Debes proporcionar un "message" o habilitar "useTemplate".',
      });
    }
    if (!Number.isInteger(clinicId) || clinicId <= 0) {
      return res.status(400).json({ success: false, error: 'El campo "clinic_id" es obligatorio.' });
    }

    // El acceso a la clínica se comprueba antes incluso de resolver sus activos
    // o permitir texto libre, igual que en los selectores de plantillas.
    await assertWhatsappTemplateClinicAccess({ clinicId, userId });

    const normalized = whatsappService.normalizePhoneNumber(to);
    if (!normalized) {
      return res.status(400).json({
        success: false,
        error: 'No se pudo normalizar el número de destino.',
      });
    }

    const clinicConfig = await whatsappService.getClinicConfig(clinicId);
    if (!clinicConfig?.phoneNumberId || !clinicConfig?.accessToken) {
      return res.status(409).json({ success: false, error: 'whatsapp_config_missing_for_scope' });
    }

    // getClinicConfig resuelve clínica/herencia de grupo. Volvemos a resolver el
    // activo exacto con el scope del actor para no confiar solo en el clinic_id.
    const authorizedAsset = await resolveWabaFromContext({
      clinicId,
      phoneNumberId: clinicConfig.phoneNumberId,
      wabaId: clinicConfig.wabaId || null,
      userId,
    });
    if (!authorizedAsset) {
      return res.status(403).json({ success: false, error: 'whatsapp_asset_scope_forbidden' });
    }

    const effectiveConfig = {
      ...clinicConfig,
      phoneNumberId: authorizedAsset.phoneNumberId || clinicConfig.phoneNumberId,
      accessToken: authorizedAsset.waAccessToken || clinicConfig.accessToken,
      wabaId: authorizedAsset.wabaId || clinicConfig.wabaId || null,
    };
    let canonicalTemplateName = null;
    let canonicalTemplateLanguage = null;

    if (shouldUseTemplate) {
      if (!effectiveConfig.wabaId) {
        return res.status(409).json({ success: false, error: 'whatsapp_waba_missing_for_scope' });
      }
      const template = await resolveAuthorizedWhatsappTemplateForSend({
        wabaId: effectiveConfig.wabaId,
        userId,
        templateId: templateId ?? legacyTemplateId,
        templateName,
        templateLanguage,
      });
      canonicalTemplateName = template.name;
      canonicalTemplateLanguage = template.language;
    }

    const response = await whatsappService.sendMessage({
      to: normalized,
      body: message,
      previewUrl,
      useTemplate: shouldUseTemplate,
      templateName: canonicalTemplateName,
      templateLanguage: canonicalTemplateLanguage,
      templateParams,
      templateComponents,
      clinicConfig: effectiveConfig,
    });
    const safeMetadata = metadata && typeof metadata === 'object' && !Array.isArray(metadata)
      ? metadata
      : {};

    return res.status(200).json({
      success: true,
      messageId: response.messages?.[0]?.id || null,
      to: normalized,
      metadata: {
        ...safeMetadata,
        clinic_id: clinicId,
        phoneNumberId: effectiveConfig.phoneNumberId || null,
        wabaId: effectiveConfig.wabaId || null,
      },
    });
  } catch (error) {
    const reasonCode = require('../lib/whatsapp-failure-diagnostic').reasonCode(error);
    const diagnostic = reasonCode ? { details: { reason_code: reasonCode } } : {};
    if (error?.code && error?.statusCode) {
      return res.status(error.statusCode).json({ success: false, error: error.code, ...diagnostic });
    }
    const statusCode = error.response?.status || 500;
    const errorBody = error.response?.data || {
      message: error.message || 'Error desconocido enviando WhatsApp',
    };
    return res.status(statusCode).json({ success: false, error: errorBody, ...diagnostic });
  }
};

exports.listTemplatesForClinic = async (req, res) => {
  try {
    const clinicId = req.query.clinic_id ? Number(req.query.clinic_id) : null;
    const phoneNumberId = req.query.phone_number_id || null;
    const userId = req.userData?.userId;
    const templateContext = String(req.query.context || '').trim().toLowerCase();
    const includeAllForAdmin = isWhatsappGlobalAdmin(userId)
      && ['1', 'true', 'yes'].includes(String(req.query.include_all || '').trim().toLowerCase());

    if (!clinicId && !phoneNumberId) {
      return res.status(400).json({ error: 'clinic_id o phone_number_id requerido' });
    }

    let templates = [];
    let selectedAsset = null;
    const templateSenders = new Map();
    if (!phoneNumberId && clinicId && req.query.all_senders === '1') {
      await assertWhatsappTemplateClinicAccess({ clinicId, userId });
      const sources = new Map();
      for (const purpose of [null, 'bulk_campaigns', 'review_requests', 'lead_first_contact']) {
        const asset = await whatsappService.resolvePhoneAssetByClinic(clinicId, { purpose });
        if (asset?.wabaId && asset.phoneNumberId && !require('../lib/whatsappManualDisconnect').current(asset)
          && !asset.additionalData?.whatsappArchive?.archivedAt) sources.set(Number(asset.id), asset);
      }
      for (const binding of await whatsappChannelBindingsService.listClinicBindings(clinicId)) {
        const asset = await ClinicMetaAsset.findByPk(binding.asset_id);
        if (asset?.isActive && !require('../lib/whatsappManualDisconnect').current(asset)
          && !asset.additionalData?.whatsappArchive?.archivedAt) {
          sources.set(Number(asset.id), whatsappChannelBindingsService.applyBindingToAsset(asset, binding));
        }
      }
      const rowsById = new Map();
      for (const candidate of sources.values()) {
        const asset = await resolveWabaFromContext({ clinicId, phoneNumberId: candidate.phoneNumberId, userId });
        if (!asset?.wabaId) continue;
        const rows = await WhatsappTemplate.findAll({ where: { waba_id: asset.wabaId, is_active: true },
          include: [{ model: WhatsappTemplateCatalog, as: 'catalog', attributes: ['id', 'name', 'family_key', 'locale', 'display_name', 'category', 'body_text', 'variables', 'is_active'] }],
          order: [['name', 'ASC']] });
        for (const row of rows) {
          rowsById.set(Number(row.id), row);
          const senders = templateSenders.get(Number(row.id)) || [];
          senders.push({ asset_id: Number(asset.id), phone_number_id: asset.phoneNumberId,
            phone_number: asset.metaAssetName || null, role: resolveWhatsappRouting(candidate).role,
            waba_id: asset.wabaId, assignment_scope: asset.assignmentScope, group_id: asset.grupoClinicaId || null });
          templateSenders.set(Number(row.id), senders);
        }
      }
      templates = [...rowsById.values()];
    } else if (phoneNumberId) {
      selectedAsset = await resolveWabaFromContext({ clinicId, phoneNumberId, userId });
      if (!selectedAsset || !selectedAsset.wabaId) {
        return res.json([]);
      }
      templates = await WhatsappTemplate.findAll({
        where: {
          waba_id: selectedAsset.wabaId,
          is_active: true,
        },
        include: [{ model: WhatsappTemplateCatalog, as: 'catalog', attributes: ['id', 'name', 'family_key', 'locale', 'display_name', 'category', 'body_text', 'variables'] }],
        order: [['name', 'ASC']],
      });
    } else if (clinicId) {
      templates = await loadEffectiveWhatsappTemplatesForClinic({
        clinicId,
        userId,
        includeCatalog: true,
        includeUserAuthoredFromSharedWaba: true,
        includeAllTemplates: includeAllForAdmin,
      });
    } else {
      selectedAsset = await resolveWabaFromContext({ clinicId, phoneNumberId, userId });
      if (!selectedAsset || !selectedAsset.wabaId) {
        return res.json([]);
      }
      templates = await WhatsappTemplate.findAll({
        where: {
          waba_id: selectedAsset.wabaId,
          is_active: true,
        },
        include: [{ model: WhatsappTemplateCatalog, as: 'catalog', attributes: ['id', 'name', 'family_key', 'locale', 'display_name', 'category', 'body_text', 'variables'] }],
        order: [['name', 'ASC']],
      });
    }

    if (phoneNumberId || req.query.all_senders === '1') {
      templates = await filterTemplatesForClinic(templates, clinicId || selectedAsset?.clinicaId);
    }
    const usageMap = clinicId
      ? await buildWhatsappTemplateUsageMap({ clinicId, templates })
      : new Map();

    const payload = templates
        .map((item) => {
          const json = item.toJSON ? item.toJSON() : item;
          const { created_by_user_id: _createdByUserId, ...publicJson } = json;
          const usage = usageMap.get(Number(json.id)) || { flows: [], treatments: [] };
          const isSystem = isSystemWhatsappTemplate(json);
          const isOwnedByCurrentUser = isWhatsappTemplateOwnedByUser(json, userId);
          const isLegacyUnassigned = isLegacyUnassignedWhatsappTemplate(json);
          return {
            ...publicJson,
            senders: templateSenders.get(Number(json.id)) || [],
            ...(templateSenders.get(Number(json.id))?.[0] ? {
              effective_phone_number_id: templateSenders.get(Number(json.id))[0].phone_number_id,
              effective_waba_id: templateSenders.get(Number(json.id))[0].waba_id,
              effective_assignment_scope: templateSenders.get(Number(json.id))[0].assignment_scope,
              effective_waba_shared: templateSenders.get(Number(json.id))[0].assignment_scope === 'group',
            } : {}),
            ...(selectedAsset ? {
              effective_assignment_scope: selectedAsset.assignmentScope || null,
              effective_group_id: selectedAsset.grupoClinicaId || null,
              effective_waba_id: selectedAsset.wabaId || null,
              effective_phone_number_id: selectedAsset.phoneNumberId || null,
              effective_waba_shared: selectedAsset.assignmentScope === 'group',
            } : {}),
            variables: buildWhatsappTemplateVariableContract(json),
            template_usages: getWhatsappTemplateUsages(json),
            workflow_scope: isReviewWorkflowWhatsappTemplate(json) ? 'review_campaign' : null,
            usage,
            is_system: isSystem,
            is_owned_by_current_user: isOwnedByCurrentUser,
            is_legacy_unassigned: isLegacyUnassigned,
            ownership_scope: isSystem
              ? 'system'
              : (isOwnedByCurrentUser ? 'personal' : (isLegacyUnassigned ? 'legacy_unassigned' : 'other_user')),
            can_send_by_current_user: canUserSelectWhatsappTemplate(json, userId),
            can_manage_by_current_user: isOwnedByCurrentUser && !isPropdentalAvailabilityInstance(json),
          };
        })
        .filter((item) => {
          if (!item.catalog) return true;
          return item.catalog.is_active !== false && Number(item.catalog.is_active) !== 0;
        });

    const contextPayload = (() => {
      if (templateContext === 'system_monitoring') {
        return isWhatsappGlobalAdmin(userId)
          ? payload.filter((item) => isAdminOnlyWhatsappTemplate(item))
          : [];
      }
      if (templateContext === 'quick_chat') {
        return payload.filter((item) => (
          !isReviewWorkflowWhatsappTemplate(item)
          && !isAdminOnlyWhatsappTemplate(item)
        ));
      }
      return payload.filter((item) => !isAdminOnlyWhatsappTemplate(item));
    })();

    if (templateContext === 'system_monitoring') {
      return res.json(contextPayload);
    }

    return res.json(
      includeAllForAdmin
        ? contextPayload
        : contextPayload.filter((item) => item.can_send_by_current_user === true)
    );
  } catch (err) {
    if (err?.code === 'whatsapp_template_clinic_scope_forbidden') {
      return res.status(403).json({ error: err.code });
    }
    console.error('Error listTemplatesForClinic', err);
    return res.status(500).json({ error: 'Error obteniendo plantillas' });
  }
};

exports.getTemplateStatusForClinic = async (req, res) => {
  try {
    const templateId = Number(req.params.id);
    const clinicId = Number(req.query.clinic_id);
    const userId = req.userData?.userId;
    if (!Number.isInteger(templateId) || templateId <= 0 || !Number.isInteger(clinicId) || clinicId <= 0) {
      return res.status(400).json({ error: 'template_id_and_clinic_id_required' });
    }

    await assertWhatsappTemplateClinicAccess({ clinicId, userId });
    const [clinic, template] = await Promise.all([
      Clinica.findOne({
        where: { id_clinica: clinicId },
        attributes: ['grupoClinicaId'],
        raw: true,
      }),
      WhatsappTemplate.findOne({
        where: { id: templateId, is_active: true },
        attributes: ['id', 'name', 'waba_id', 'clinic_id', 'status', 'origin', 'catalog_template_id', 'created_by_user_id'],
        raw: true,
      }),
    ]);
    if (!template || !canUserSelectWhatsappTemplate(template, userId) || !templateBelongsToClinic(template, clinic)) {
      return res.status(404).json({ error: 'template_not_found' });
    }

    const scope = [
      { assignmentScope: 'clinic', clinicaId: clinicId },
      ...(clinic?.grupoClinicaId
        ? [{ assignmentScope: 'group', grupoClinicaId: clinic.grupoClinicaId }]
        : []),
    ];
    const asset = await ClinicMetaAsset.findOne({
      where: {
        wabaId: String(template.waba_id),
        isActive: true,
        assetType: { [Op.in]: ['whatsapp_phone_number', 'whatsapp_business_account'] },
        [Op.or]: scope,
      },
      attributes: ['id'],
      raw: true,
    });
    if (!asset) {
      return res.status(404).json({ error: 'template_not_found' });
    }

    return res.json({ id: template.id, status: template.status });
  } catch (err) {
    if (err?.code === 'whatsapp_template_clinic_scope_forbidden') {
      return res.status(403).json({ error: err.code });
    }
    console.error('Error getTemplateStatusForClinic', err);
    return res.status(500).json({ error: 'Error obteniendo estado de plantilla' });
  }
};

exports.syncTemplates = async (req, res) => {
  try {
    const clinicId = req.query.clinic_id ? Number(req.query.clinic_id) : null;
    const phoneNumberId = req.query.phone_number_id || null;
    const userId = req.userData?.userId;

    if (!clinicId && !phoneNumberId) {
      return res.status(400).json({ error: 'clinic_id o phone_number_id requerido' });
    }
    if (clinicId) {
      await assertWhatsappTemplateClinicAccess({ clinicId, userId });
    }

    const asset = await resolveWabaFromContext({ clinicId, phoneNumberId, userId });
    if (!asset || !asset.wabaId || (!asset.waAccessToken && !asset.whatsappAuthorizedBinding)) {
      return res.status(404).json({ error: 'waba_not_found' });
    }

    const { enqueueSyncTemplatesJob } = require('../services/whatsappTemplates.service');
    const job = await enqueueSyncTemplatesJob({ wabaId: asset.wabaId, accessToken: asset.waAccessToken });
    return res.json({ success: true, jobId: job?.id || null });
  } catch (err) {
    if (err?.code === 'whatsapp_template_clinic_scope_forbidden') {
      return res.status(403).json({ error: err.code });
    }
    console.error('Error syncTemplates', err);
    return res.status(500).json({ error: 'Error sincronizando plantillas' });
  }
};

exports.setTemplateCampaignImage = async (req, res) => {
  try {
    const templateId = Number(req.params.id);
    const clinicId = Number(req.body?.clinic_id);
    const userId = req.userData?.userId;
    await assertWhatsappTemplateClinicAccess({ clinicId, userId });
    const { imageHeader, withCampaignImage, resolveCampaignImage } = require('../lib/whatsapp-campaign-image');
    const image = await resolveCampaignImage(db.PublicMediaAsset, req.body?.asset_id, { clinicIds: [clinicId] });
    const saved = await db.sequelize.transaction(async transaction => {
      const template = await WhatsappTemplate.findByPk(templateId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!template || !template.is_active || Number(template.clinic_id) !== clinicId
        || !isWhatsappTemplateOwnedByUser(template, userId) || isSystemWhatsappTemplate(template)
        || isReviewWorkflowWhatsappTemplate(template)
        || !imageHeader(template.components)) return false;
      await template.update({ components: withCampaignImage(
        Array.isArray(template.components) ? template.components : JSON.parse(template.components), image
      ) }, { transaction });
      return true;
    });
    return saved ? res.json({ image }) : res.status(404).json({ error: 'template_image_unavailable' });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      error: error.statusCode ? error.code : 'template_image_update_failed',
    });
  }
};

exports.deleteTemplate = async (req, res) => {
  try {
    const id = Number(req.params.id || 0);
    const userId = req.userData?.userId;

    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'template_id_invalid' });
    }

    const template = await WhatsappTemplate.findByPk(id);
    if (!template || template.is_active === false) {
      return res.status(404).json({ error: 'template_not_found' });
    }

    const templateJson = template.get ? template.get({ plain: true }) : template;
    const isSystemTemplate = isSystemWhatsappTemplate(templateJson);
    if (isSystemTemplate) {
      return res.status(403).json({
        error: 'system_template_read_only',
        message: 'Las plantillas de sistema son de solo lectura.',
      });
    }
    if (!isWhatsappTemplateOwnedByUser(templateJson, userId)) {
      return res.status(403).json({
        error: 'template_owner_forbidden',
        message: 'Solo la persona que creó esta plantilla puede modificarla o retirarla.',
      });
    }

    const asset = await resolveWabaFromContext({
      clinicId: template.clinic_id ? Number(template.clinic_id) : null,
      wabaId: template.waba_id || null,
      userId,
    });
    if (!asset || String(asset.wabaId || '') !== String(template.waba_id || '')) {
      return res.status(403).json({ error: 'template_scope_forbidden' });
    }

    const linkedCampaigns = MarketingPatientList
      ? await MarketingPatientList.count({
        where: {
          status: { [Op.ne]: 'archived' },
          [Op.or]: [
            db.sequelize.where(
              db.sequelize.cast(db.sequelize.json('criteria.whatsapp_template_id'), 'UNSIGNED'),
              id
            ),
            db.sequelize.where(
              db.sequelize.cast(db.sequelize.json('template_snapshot.id'), 'UNSIGNED'),
              id
            ),
          ],
        },
      })
      : 0;
    const confirmLinked = String(req.query.confirm_linked || req.body?.confirm_linked || '').toLowerCase() === 'true';
    if (linkedCampaigns > 0 && !confirmLinked) {
      return res.status(409).json({
        error: 'template_linked_to_campaigns',
        message: `Esta plantilla está asociada a ${linkedCampaigns} campaña(s) o lista(s). Si la ocultas, esas campañas conservarán la captura del mensaje, pero no podrán reutilizar la plantilla.`,
        linked_campaigns: linkedCampaigns,
      });
    }

    const isCatalogApproved = String(template.status || '').toUpperCase() === 'APPROVED'
      && (String(template.origin || '').toLowerCase() === 'catalog' || template.catalog_template_id);
    if (isCatalogApproved) {
      return res.status(409).json({
        error: 'approved_template_cannot_be_deleted',
        message: 'No se puede borrar una plantilla aprobada de catálogo desde ClinicaClick. Puedes duplicarla y crear una versión nueva.',
      });
    }

    await template.update({
      is_active: false,
      retired_at: new Date(),
      retired_by_user_id: Number(userId),
    });
    return res.json({ success: true, id });
  } catch (err) {
    console.error('Error deleteTemplate WhatsApp', err);
    return res.status(500).json({ error: 'Error eliminando plantilla WhatsApp' });
  }
};

exports.createTemplatesFromCatalog = async (req, res) => {
  try {
    const catalogTemplateIds = req.body?.catalog_template_ids;
    if (catalogTemplateIds !== undefined) {
      // Administrative recovery may prepare a reviewed subset through the same
      // leased/checkpointed provisioner used at connection time.
      if (!assertAdmin(req, res)) return;
      if (!Array.isArray(catalogTemplateIds) || !catalogTemplateIds.length || catalogTemplateIds.length > 100
        || catalogTemplateIds.some(id => !Number.isSafeInteger(id) || id <= 0)) {
        return res.status(400).json({ error: 'catalog_template_ids_invalid' });
      }
    }
    const clinicId = req.query.clinic_id ? Number(req.query.clinic_id) : null;
    const phoneNumberId = req.query.phone_number_id || null;
    const userId = req.userData?.userId;

    if (!clinicId && !phoneNumberId) {
      return res.status(400).json({ error: 'clinic_id o phone_number_id requerido' });
    }
    if (clinicId) {
      await assertWhatsappTemplateClinicAccess({ clinicId, userId });
    }

    // An administrative repair is explicitly scoped to the requested account.
    const assets = catalogTemplateIds !== undefined
      ? [await resolveWabaFromContext({ clinicId, phoneNumberId, userId })].filter(Boolean)
      : await resolveClinicTemplateAccounts({ clinicId, userId, requestedPhoneIds: phoneNumberId ? [String(phoneNumberId)] : [] });
    if (!assets.length || assets.some(asset => !asset.wabaId)) {
      return res.status(404).json({ error: 'waba_not_found' });
    }

    const { enqueueCreateTemplatesJob } = require('../services/whatsappTemplates.service');
    const jobs = [];
    for (const asset of assets) {
      jobs.push(await enqueueCreateTemplatesJob({
        wabaId: asset.wabaId,
        clinicId: asset.clinicaId || null,
        groupId: asset.grupoClinicaId || null,
        assignmentScope: asset.assignmentScope || 'clinic',
        ...(catalogTemplateIds !== undefined ? { catalogTemplateIds: [...new Set(catalogTemplateIds)] } : {}),
      }));
    }
    return res.json({ success: true, jobId: jobs[0]?.id || null, jobIds: jobs.map(job => job?.id).filter(Boolean) });
  } catch (err) {
    if (err?.code === 'whatsapp_template_clinic_scope_forbidden' || err?.code === 'whatsapp_asset_scope_forbidden') {
      return res.status(403).json({ error: err.code });
    }
    if (err?.statusCode) return res.status(err.statusCode).json({ error: err.code, message: err.message });
    console.error('Error createTemplatesFromCatalog', err);
    return res.status(500).json({ error: 'Error creando plantillas' });
  }
};

exports.createCustomTemplate = async (req, res) => {
  try {
    let clinicId = req.body?.clinic_id ? Number(req.body.clinic_id) : (req.query.clinic_id ? Number(req.query.clinic_id) : null);
    const phoneNumberId = req.body?.phone_number_id || req.query.phone_number_id || null;
    let requestedPhoneNumberIds = Array.from(new Set([
      ...(Array.isArray(req.body?.phone_number_ids) ? req.body.phone_number_ids : []),
      ...(phoneNumberId ? [phoneNumberId] : []),
    ].map((value) => String(value || '').trim()).filter(Boolean))).slice(0, 4);
    const userId = req.userData?.userId;
    const templateUsage = String(
      req.body?.template_usage || req.body?.uso || req.body?.usage || ''
    ).trim().toLowerCase();
    if (
      ['solicitud_resena', 'resena', 'review_request', 'reviews'].includes(templateUsage)
      && !isWhatsappGlobalAdmin(userId)
    ) {
      return res.status(403).json({
        error: 'review_template_admin_only',
        message: 'Solo un administrador puede cambiar el primer mensaje de una campana de resenas.',
      });
    }

    if (!clinicId && !requestedPhoneNumberIds.length) {
      return res.status(400).json({ error: 'clinic_id o phone_number_id requerido' });
    }
    if (clinicId) {
      await assertWhatsappTemplateClinicAccess({ clinicId, userId });
    }

    if (
      clinicId
      && !requestedPhoneNumberIds.length
      && ['solicitud_resena', 'resena', 'review_request', 'reviews'].includes(templateUsage)
    ) {
      const reviewSender = await whatsappService.resolvePhoneAssetByClinic(clinicId, {
        purpose: 'review_requests',
      });
      const reviewPhoneNumberId = String(reviewSender?.phoneNumberId || '').trim();
      if (reviewPhoneNumberId) requestedPhoneNumberIds = [reviewPhoneNumberId];
    }

    const assets = await resolveClinicTemplateAccounts({ clinicId, userId, requestedPhoneIds: requestedPhoneNumberIds });
    if (!assets.length || assets.some((asset) => !asset.wabaId || (!asset.waAccessToken && !asset.whatsappAuthorizedBinding))) {
      return res.status(404).json({ error: 'waba_not_found' });
    }

    clinicId ||= Number(assets[0].templateClinicId || assets[0].clinicaId) || null;
    const { createCustomTemplateForClinic } = require('../services/whatsappTemplates.service');
    const campaignImage = req.body?.header_image_asset_id != null
      ? await require('../lib/whatsapp-campaign-image').resolveCampaignImage(
        require('../../models').PublicMediaAsset, req.body.header_image_asset_id, { clinicIds: clinicId ? [clinicId] : [] }
      )
      : null;
    const replacementIds = [...new Set([
      req.body?.replace_template_id || req.body?.replaceTemplateId,
      ...(Array.isArray(req.body?.replace_template_ids) ? req.body.replace_template_ids : []),
    ].filter(value => value != null).map(Number))];
    if (replacementIds.length > 4 || replacementIds.some(id => !Number.isSafeInteger(id) || id <= 0)) {
      return res.status(400).json({ error: 'template_replacements_invalid' });
    }
    const replacements = new Map();
    let sourceTemplate = null;
    for (const id of replacementIds) {
      const previous = await WhatsappTemplate.findByPk(id);
      if (!previous || isPropdentalAvailabilityInstance(previous) || Number(previous.created_by_user_id) !== Number(userId)
        || Number(previous.clinic_id || clinicId) !== Number(clinicId)
        || !assets.some(asset => String(asset.wabaId) === String(previous.waba_id))
        || replacements.has(String(previous.waba_id))) return res.status(403).json({ error: 'template_owner_forbidden' });
      if (sourceTemplate && (sourceTemplate.name !== previous.name || sourceTemplate.language !== previous.language)) {
        return res.status(400).json({ error: 'template_replacements_invalid' });
      }
      sourceTemplate ||= previous;
      replacements.set(String(previous.waba_id), previous);
    }
    if (sourceTemplate && assets.length > replacements.size) {
      const clinic = Number(clinicId || sourceTemplate.clinic_id || assets[0].clinicaId);
      // Keep the same predecessors on retries even if one account already superseded its row.
      const siblings = await WhatsappTemplate.findAll({ where: {
        clinic_id: clinic, created_by_user_id: userId, origin: 'custom', catalog_template_id: null,
        name: sourceTemplate.name, language: sourceTemplate.language,
        waba_id: { [Op.in]: assets.map(asset => String(asset.wabaId)).filter(waba => !replacements.has(waba)) },
      } });
      for (const sibling of siblings) {
        if (!isPropdentalAvailabilityInstance(sibling)) replacements.set(String(sibling.waba_id), sibling);
      }
    }
    const previousCopies = [...replacements.values()];
    const predecessorIds = previousCopies.map(row => Number(row.id)).sort((a, b) => a - b);
    const preserveBulkOptOut = previousCopies.some(row => bulkOptOutButtonIndex(row) >= 0);
    const copiesDiffer = previousCopies.some(row => !haveSameTemplateComponents(sourceTemplate.components, row.components));
    const results = [];
    let sharedTechnicalName = null;
    for (const asset of assets) {
      try {
        const result = await createCustomTemplateForClinic({
          clinicId: clinicId || asset.clinicaId || null,
          wabaId: asset.wabaId,
          accessToken: asset.waAccessToken,
          displayName: req.body?.display_name || req.body?.nombre || req.body?.name,
          bodyText: req.body?.body_text || req.body?.contenido || req.body?.body,
          headerImageUrl: campaignImage?.url || req.body?.header_image_url || req.body?.headerImageUrl || null,
          campaignImage,
          sourceComponents: sourceTemplate?.components,
          category: req.body?.category || (req.body?.template_commercial ? 'MARKETING' : 'UTILITY'),
          language: req.body?.language || 'es',
          variables: req.body?.variables || [],
          buttons: req.body?.buttons,
          bulkOptOut: req.body?.bulk_opt_out === true,
          preserveBulkOptOut,
          divergentSourceId: copiesDiffer ? Number(sourceTemplate.id) : null,
          templateUsage: templateUsage || null,
          replaceTemplateId: replacements.get(String(asset.wabaId))?.id || null,
          createdByUserId: userId,
          technicalName: sharedTechnicalName,
          requestId: req.body?.request_id || null,
          targetWabaIds: assets.map(item => String(item.wabaId)),
          replicaTargets: assets.filter(item => item !== asset).map(item => ({
            wabaId: String(item.wabaId), replaceTemplateId: replacements.get(String(item.wabaId))?.id || null,
          })),
          replacementTemplateIds: predecessorIds,
        });
        const raw = result.row.get ? result.row.get({ plain: true }) : result.row;
        sharedTechnicalName = sharedTechnicalName || raw.name;
        results.push({ asset, result, raw, success: true });
      } catch (error) {
        results.push({ asset, error, success: false });
      }
    }
    const successful = results.filter((item) => item.success);
    if (!successful.length) {
      throw results[0]?.error || new Error('template_submission_failed');
    }
    const result = successful[0].result;
    const allSubmitted = results.every(item => item.success && item.result.submitted === true);
    const rawJson = successful[0].raw;
    const { created_by_user_id: _createdByUserId, ...json } = rawJson;
    return res.status(201).json({
      success: true,
      submitted: allSubmitted,
      template: {
        ...json,
        variables: buildWhatsappTemplateVariableContract(json),
        template_usages: getWhatsappTemplateUsages(rawJson),
        is_system: false,
        is_owned_by_current_user: true,
        is_legacy_unassigned: false,
        ownership_scope: 'personal',
        can_send_by_current_user: true,
        can_manage_by_current_user: true,
      },
      message: allSubmitted
        ? (assets.length > 1
          ? 'Plantilla enviada a revisión en los números de la clínica.'
          : 'Plantilla enviada a revisión en WhatsApp.')
        : 'No se ha confirmado el envío de todas las copias. Consulta el estado de cada número; no repitas el envío.',
      ...(result.error ? { error: result.error } : {}),
      replicas: results.map((item) => ({
        success: item.success,
        phone_number_id: item.asset?.phoneNumberId || null,
        waba_id: item.asset?.wabaId || null,
        template_id: item.success ? item.raw?.id || null : null,
        status: item.success ? item.raw?.status || null : null,
        submitted: item.success ? item.result?.submitted === true : false,
        error: item.success ? item.result?.error || null : item.error?.code || item.error?.message || 'template_submission_failed',
      })),
    });
  } catch (err) {
    console.error('Error createCustomTemplate', err);
    if (err?.statusCode || err?.code === 'invalid_template_body' || err?.code === 'meta_template_submission_failed') {
      return res.status(err.statusCode || 400).json({
        error: err.code || 'template_submission_failed',
        message: Array.isArray(err.details) && err.details.length ? err.details[0] : (err.message || 'No se pudo enviar la plantilla a WhatsApp.'),
        details: Array.isArray(err.details) ? err.details : [],
      });
    }
    return res.status(500).json({ error: err.message || 'Error creando plantilla WhatsApp' });
  }
};

exports.listPhones = async (req, res) => {
  try {
    const userId = req.userData?.userId;
    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    const userGroupIds = await getUserGroupIds({ clinicIds, isAggregateAllowed });
    const clinicIdFilter = req.query.clinic_id ? Number(req.query.clinic_id) : null;
    const groupIdFilter = req.query.group_id ? Number(req.query.group_id) : null;
    for (const key of ['clinic_id', 'group_id', 'routing_scope_clinic_id']) {
      if (req.query[key] !== undefined && (!/^[1-9][0-9]{0,9}$/.test(String(req.query[key])) || Number(req.query[key]) > 2147483647)) {
        return res.status(400).json({ error: 'whatsapp_scope_invalid' });
      }
    }
    if (clinicIdFilter && groupIdFilter) return res.status(400).json({ error: 'whatsapp_scope_invalid' });
    const effectiveOnly = ['1', 'true', 'yes'].includes(
      String(req.query.effective_only || '').trim().toLowerCase()
    );
    const routingScopeClinicId = Number(req.query.routing_scope_clinic_id || 0) || null;
    const includeGroupRouting = req.query.include_group_routing === '1';
    if (req.query.include_group_routing !== undefined && (!includeGroupRouting || !groupIdFilter || routingScopeClinicId)) {
      return res.status(400).json({ error: 'whatsapp_scope_invalid' });
    }
    if (routingScopeClinicId) {
      await assertWhatsappTemplateClinicAccess({
        clinicId: routingScopeClinicId,
        userId,
      });
    }
    let groupIdFromClinic = null;
    if (clinicIdFilter) {
      await assertWhatsappTemplateClinicAccess({ clinicId: clinicIdFilter, userId });
      const clinic = await Clinica.findOne({ where: { id_clinica: clinicIdFilter }, attributes: ['grupoClinicaId'], raw: true });
      groupIdFromClinic = clinic?.grupoClinicaId || null;
    }

    const where = {
      [Op.and]:[{[Op.or]:[{isActive:true},{whatsappAuthorizationId:{[Op.ne]:null}}]}],
      assetType: 'whatsapp_phone_number',
    };

    let groupClinicIds = [];
    if (groupIdFilter) {
      const groupClinics = await Clinica.findAll({
        where: { grupoClinicaId: groupIdFilter },
        attributes: ['id_clinica'],
        raw: true,
      });
      groupClinicIds = groupClinics.map((c) => c.id_clinica).filter(Boolean);
      if (!groupClinicIds.length || !await hasMarketingClinicScopeAccess({ userId, clinicIds: groupClinicIds,
        access: 'read', globalAdminCheck: isWhatsappGlobalAdmin })) return res.status(403).json({ error: 'group_scope_not_allowed' });
      where[Op.or] = [
        { clinicaId: { [Op.in]: groupClinicIds.length ? groupClinicIds : [-1] } },
        { assignmentScope: 'group', grupoClinicaId: groupIdFilter },
      ];
    } else if (clinicIdFilter) {
      where[Op.or] = [
        { clinicaId: clinicIdFilter },
        { assignmentScope: 'group', grupoClinicaId: groupIdFromClinic },
      ];
    } else if (!isAggregateAllowed) {
      where[Op.or] = [
        { clinicaId: { [Op.in]: clinicIds } },
        { assignmentScope: 'group', grupoClinicaId: { [Op.in]: userGroupIds.length ? userGroupIds : [-1] } },
        { assignmentScope: 'unassigned', '$metaConnection.userId$': userId },
      ];
    }

    let phones = await ClinicMetaAsset.findAll({
      where,
      attributes: { exclude: ['waAccessToken', 'pageAccessToken'] },
      include: [
        { 
          model: Clinica, 
          as: 'clinica', 
          attributes: ['id_clinica', 'nombre_clinica', 'url_avatar', 'grupoClinicaId'],
          include: [{
            model: GrupoClinica,
            as: 'grupoClinica',
            attributes: ['id_grupo', 'nombre_grupo']
          }]
        },
        {
          // Necesario cuando el scope es "group" y no hay clinicaId
          model: GrupoClinica,
          as: 'grupoClinica',
          attributes: ['id_grupo', 'nombre_grupo'],
        },
        { model: MetaConnection, as: 'metaConnection', attributes: ['userId'] },
      ],
      order: [['createdAt', 'DESC']],
    });

    if (clinicIdFilter && effectiveOnly) {
      const effectiveConfig = await whatsappService.getClinicConfig(clinicIdFilter);
      phones = filterEffectiveWhatsappPhoneAssets(phones, effectiveConfig);
    }

    const wabaIds = Array.from(
      new Set(
        phones
          .map((p) => p.wabaId)
          .filter((id) => id && String(id).trim().length > 0)
      )
    );
    const templateCounts = new Map();
    if (wabaIds.length) {
      const counts = await WhatsappTemplate.findAll({
        where: { waba_id: { [Op.in]: wabaIds }, is_active: true },
        attributes: [
          'waba_id',
          'status',
          [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'count'],
        ],
        group: ['waba_id', 'status'],
        raw: true,
      });
      for (const row of counts) {
        const current = templateCounts.get(row.waba_id) || { total: 0, approved: 0, pending: 0, rejected: 0 };
        const count = Number(row.count) || 0;
        current.total += count;
        if (String(row.status).toUpperCase() === 'APPROVED') current.approved += count;
        if (['PENDING', 'IN_REVIEW'].includes(String(row.status).toUpperCase())) current.pending += count;
        if (String(row.status).toUpperCase() === 'REJECTED') current.rejected += count;
        templateCounts.set(row.waba_id, current);
      }
    }
    const wabaBusinessMap = new Map();
    if (wabaIds.length) {
      const wabaAssets = await ClinicMetaAsset.findAll({
        where: {
          assetType: 'whatsapp_business_account',
          wabaId: { [Op.in]: wabaIds },
        },
        attributes: ['wabaId', 'additionalData'],
      });
      for (const wa of wabaAssets) {
        const businessId = wa.additionalData?.businessId || null;
        if (businessId) {
          wabaBusinessMap.set(wa.wabaId, businessId);
        }
      }
    }

    // Historical view during containment: never read credentials into jobs or
    // trigger Graph refreshes merely by opening the list.

    const routingBindings = routingScopeClinicId
      ? await whatsappChannelBindingsService.listClinicBindings(routingScopeClinicId)
      : [];
    const routingBindingByAssetId = new Map(
      routingBindings.map((binding) => [Number(binding.asset_id), binding])
    );
    const groupAssignments = includeGroupRouting
      ? await whatsappChannelBindingsService.listGroupPhoneAssignments({ groupId: groupIdFilter, clinicIds: groupClinicIds, phones })
      : null;
    const permissionStatuses = await whatsappPermissionInventoryService.read({
      clinicId: routingScopeClinicId || clinicIdFilter,
      phones,
    });
    const payload = [];

    const authorizedBroker = require('../lib/whatsappAuthorizedBrokerClient');
    const configuredBindings = authorizedBroker.configuration()?.bindings || [];
    const configurationTestBindings = new Map();
    const superseded = whatsappPermissionInventoryService.supersededPhoneIds(phones);
    for (const p of phones) {
      if (p.additionalData?.whatsappArchive?.archivedAt) continue;
      const managementClinicId = routingScopeClinicId || clinicIdFilter || Number(p.clinicaId)
        || configuredBindings.find(binding => Number(binding.assetId) === Number(p.id)
          && (isAggregateAllowed || clinicIds.map(Number).includes(Number(binding.clinicId))))?.clinicId || null;
      let managementBinding = null;
      try { if (managementClinicId) managementBinding = await require('../lib/whatsappAuthorizedBrokerClient').binding(managementClinicId, Number(p.id), p); } catch { /* Keep unverified capabilities closed. */ }
      configurationTestBindings.set(Number(p.id), managementBinding);
      const manualDisconnect = require('../lib/whatsappManualDisconnect').current(p, managementBinding);
      if (managementClinicId && !permissionStatuses.has(Number(p.id))) {
        const checked = await whatsappPermissionInventoryService.read({ clinicId: managementClinicId, phones: [p] });
        if (checked.has(Number(p.id))) permissionStatuses.set(Number(p.id), checked.get(Number(p.id)));
      }
      const clinica = p.clinica || {};
      const grupoDirecto = p.grupoClinica || {};
      const grupoClinica = clinica.grupoClinica || {};
      const grupo = grupoDirecto.id_grupo ? grupoDirecto : grupoClinica;
      const registration = p.additionalData?.registration || null;
      const additionalData = p.additionalData || {};
      const payment = whatsappPaymentStatusService.derivePaymentSnapshot(additionalData);
      const usage = await whatsappService.getOutboundUsageForPhone({
        clinicConfig: {
          assignmentScope: p.assignmentScope,
          clinicaId: p.clinicaId,
          grupoClinicaId: p.grupoClinicaId,
          additionalData: p.additionalData || {},
        },
        displayPhoneNumber: p.metaAssetName || null,
      });
      const baseChannelRouting = resolveWhatsappRouting(p);
      const scopeBinding = routingBindingByAssetId.get(Number(p.id)) || null;
      const effectiveRoutingAsset = scopeBinding
        ? whatsappChannelBindingsService.applyBindingToAsset(p, scopeBinding)
        : p;
      const channelRouting = resolveWhatsappRouting(effectiveRoutingAsset);

      const managerBusinessId =
        additionalData.whatsappBusinessHealth?.business_id
        || p.additionalData?.businessId
        || wabaBusinessMap.get(p.wabaId)
        || null;
      const businessVerificationStatus =
        additionalData.whatsappBusinessHealth?.business_verification_status ||
        p.additionalData?.businessVerificationStatus ||
        null;

      payload.push({
        id: p.id,
        phoneNumberId: p.phoneNumberId,
        wabaId: p.wabaId,
        phoneNumber: p.metaAssetName || null,
        waVerifiedName: p.waVerifiedName || null,
        quality_rating: p.quality_rating || null,
        messaging_limit: p.messaging_limit || null,
        assignmentScope: p.assignmentScope,
        base_whatsapp_channel_role: baseChannelRouting.role,
        whatsapp_channel_role: channelRouting.role,
        authorization_id: p.whatsappAuthorizationId || null,
        can_refresh: !!managementBinding,
        management_clinic_id: managementClinicId,
        can_archive: !!managementBinding && manualDisconnect?.state === 'disconnected',
        can_disconnect: !!managementBinding && !manualDisconnect
          && require('../services/whatsappDisconnectControl.service').available(),
        disconnect_state: manualDisconnect?.state || null,
        superseded: superseded.has(Number(p.id)),
        profile_observed_at: additionalData.authorizedProfileObservedAt || null,
        sending_enabled: p.whatsappAuthorizationId ? !!p.isActive && !!managementBinding?.sendEnabled
          && !manualDisconnect && permissionStatuses.get(Number(p.id)) !== 'disconnected' : undefined,
        permission_status: manualDisconnect ? 'disconnected' : permissionStatuses.get(Number(p.id)) || undefined,
        requires_clinic_selection: additionalData.requireClinicSelection === true,
        routing_disabled: additionalData.routing_disabled === true,
        activation_state: additionalData.activationState || null,
        routing_purposes: channelRouting.purposes,
        secondary_unavailable_action: channelRouting.unavailableAction,
        routing_binding: scopeBinding ? {
          id: scopeBinding.id,
          clinic_id: scopeBinding.clinic_id,
          role: channelRouting.role,
        } : null,
        ...(groupAssignments ? { routing_bindings: groupAssignments.get(Number(p.id)) || [] } : {}),
        clinic_id: p.clinicaId || null,
        clinic_name: clinica.nombre_clinica || null,
        clinic_avatar: clinica.url_avatar || null,
        group_id: grupo.id_grupo || p.grupoClinicaId || clinica.grupoClinicaId || null,
        group_name: grupo.nombre_grupo || null,
        manager_business_id: managerBusinessId,
        business_verification_status: businessVerificationStatus,
        waba_account_review_status: additionalData.whatsappBusinessHealth?.account_review_status || null,
        waba_account_review_rejection_reason: additionalData.whatsappBusinessHealth?.account_review_rejection_reason || null,
        waba_health_can_send_message: additionalData.whatsappBusinessHealth?.can_send_message || null,
        waba_health_observed_at: additionalData.whatsappBusinessHealth?.observed_at || null,
        waba_health_entities: Array.isArray(additionalData.whatsappBusinessHealth?.entities)
          ? additionalData.whatsappBusinessHealth.entities
          : [],
        webhook_subscription: additionalData.whatsappWebhookSubscription || null,
        name_status: additionalData.nameStatus || null,
        name_status_reason: additionalData.nameStatusReason || null,
        requested_display_name: additionalData.requestedDisplayName || null,
        new_display_name: additionalData.newDisplayName || additionalData.new_display_name || null,
        new_name_status: additionalData.newNameStatus || additionalData.new_name_status || null,
        display_name_requested_at: additionalData.requestedDisplayNameAt || additionalData.displayNameRequestedAt || null,
        profile_picture_url: safeProfilePictureUrl(additionalData.profilePictureUrl),
        profile_description: additionalData.profileDescription || null,
        profile_category: additionalData.profileCategory || null,
        profile_email: additionalData.profileEmail || null,
        profile_website: additionalData.profileWebsite || null,
        profile_address: additionalData.profileAddress || null,
        registration_status: registration?.status || null,
        registration_requires_pin: registration?.requiresPin || false,
        registration_phone_status: registration?.phoneStatus || null,
        registration_code_verification_status: registration?.codeVerificationStatus || null,
        registration_blocked_until: registration?.blockedUntil || null,
        registration_last_error: registration?.lastErrorMessage || null,
        limited_mode: usage?.limitedMode || false,
        limited_mode_count: usage?.limitedMode ? usage.count : null,
        limited_mode_limit: usage?.limitedMode ? usage.limit : null,
        payment_status: payment.status || null,
        payment_last_error_code: payment.last_error_code || null,
        payment_last_error_message: payment.last_error_message || null,
        payment_last_error_href: payment.last_error_href || null,
        payment_last_detected_at: payment.last_detected_at || null,
        payment_last_success_at: payment.last_success_at || null,
        payment_recovery_probe: managementBinding?.sendEnabled === true && !manualDisconnect
          && permissionStatuses.get(Number(p.id)) === 'connected'
          ? require('../lib/whatsapp-payment-recovery-probe').availability({ asset: p,
            health: whatsappAccountHealthService.summarizeAssetHealth(p) })
          : { allowed: false, reason: 'payment_probe_sender_unavailable' },
        template_count: templateCounts.get(p.wabaId)?.total || 0,
        approved_template_count: templateCounts.get(p.wabaId)?.approved || 0,
        pending_template_count: templateCounts.get(p.wabaId)?.pending || 0,
        rejected_template_count: templateCounts.get(p.wabaId)?.rejected || 0,
        meta_billed_by: p.meta_billed_by ?? null,
        is_test_number: !!additionalData.isTestNumber,
        account_mode: additionalData.accountMode || null,
        platform_type: additionalData.platformType || null,
        is_on_biz_app: additionalData.isOnBizApp ?? null,
        connection_mode: additionalData.whatsappConnectionMode || additionalData.connectionMode || null,
        coexistence_status: additionalData.coexistence?.status || null,
        coexistence_can_send_api: additionalData.coexistence?.canSendApi ?? null,
        coexistence_initial_sync_status: additionalData.coexistence?.initial_sync_status || null,
        coexistence_contacts_sync_status: additionalData.coexistence?.contacts_sync_status || null,
        coexistence_contacts_sync_last_at: additionalData.coexistence?.contacts_sync_last_at || null,
        coexistence_contacts_sync_request_id: additionalData.coexistence?.contacts_sync_request_id || null,
        coexistence_history_sync_status: additionalData.coexistence?.history_sync_status || null,
        coexistence_history_sync_last_at: additionalData.coexistence?.history_sync_last_at || null,
        coexistence_history_sync_request_id: additionalData.coexistence?.history_sync_request_id || null,
        coexistence_history_sync_error: additionalData.coexistence?.history_sync_error || null,
        compliance: whatsappAccountComplianceService.summarizeCompliance(additionalData),
        health: whatsappAccountHealthService.summarizeAssetHealth(p),
        business_username: additionalData.businessUsername || null,
        is_preverified: !!additionalData.isPreverified,
        verification_expiry_time: additionalData.verificationExpiryTime || null,
        createdAt: p.createdAt,
      });
    }

    const configurationTests = await require('../services/whatsappConfigurationTestEvidence.service').forAssets(
      phones, { bindings: configurationTestBindings });
    for (const phone of payload) phone.configuration_test = configurationTests.get(Number(phone.id)) || null;
    return res.json({ phones: payload, preverified_enabled: PREVERIFIED_ENABLED, routing_enabled: true,
      ...(groupAssignments ? { group_routing_included: true } : {}) });
  } catch (err) {
    if (err?.statusCode === 403) return res.status(403).json({ error: 'whatsapp_clinic_scope_forbidden' });
    return res.status(503).json({ error: 'whatsapp_phones_unavailable' });
  }
};

exports.updateClinicPhoneRoutingBinding = async (req, res) => {
  try {
    const clinicId = Number(req.body?.clinic_id || 0);
    const phoneNumberId = String(req.params.phoneNumberId || '').trim();
    if (!clinicId || !phoneNumberId) {
      return res.status(400).json({ success: false, error: 'invalid_whatsapp_scope_binding' });
    }
    await assertWhatsappTemplateClinicAccess({
      clinicId,
      userId: req.userData?.userId,
    });
    const phone = await ClinicMetaAsset.findOne({
      where: { assetType: 'whatsapp_phone_number', phoneNumberId, isActive: true },
      attributes: ['id'],
      raw: true,
    });
    if (!phone) return res.status(404).json({ success: false, error: 'phone_not_found' });

    const binding = await whatsappChannelBindingsService.upsertClinicBinding({
      clinicId,
      assetId: phone.id,
      role: req.body?.channel_role,
      purposes: req.body?.routing_purposes,
      unavailableAction: req.body?.secondary_unavailable_action,
      actorUserId: req.userData?.userId,
    });
    return res.json({ success: true, binding });
  } catch (error) {
    console.error('Error updateClinicPhoneRoutingBinding', error);
    return res.status(error?.status || 500).json({
      success: false,
      error: error?.message || 'whatsapp_scope_binding_update_failed',
    });
  }
};

exports.deleteClinicPhoneRoutingBinding = async (req, res) => {
  try {
    const clinicId = Number(req.query?.clinic_id || req.body?.clinic_id || 0);
    const role = String(req.query?.channel_role || req.body?.channel_role || '').trim();
    if (!clinicId || !role) {
      return res.status(400).json({ success: false, error: 'invalid_whatsapp_scope_binding' });
    }
    await assertWhatsappTemplateClinicAccess({
      clinicId,
      userId: req.userData?.userId,
    });
    const removed = await whatsappChannelBindingsService.removeClinicBinding({
      clinicId,
      role,
      actorUserId: req.userData?.userId,
    });
    return res.json({ success: true, removed });
  } catch (error) {
    console.error('Error deleteClinicPhoneRoutingBinding', error);
    return res.status(error?.status || 500).json({
      success: false,
      error: error?.message || 'whatsapp_scope_binding_delete_failed',
    });
  }
};

exports.getComplianceStatus = async (req, res) => {
  try {
    const clinicId = Number(req.query.clinic_id);
    if (!Number.isInteger(clinicId) || clinicId <= 0) {
      return res.status(400).json({ error: 'clinic_id_required' });
    }
    await assertWhatsappTemplateClinicAccess({
      clinicId,
      userId: req.userData?.userId,
    });
    return res.json(await whatsappAccountComplianceService.getClinicStatus(clinicId));
  } catch (error) {
    if (error?.code === 'whatsapp_template_clinic_scope_forbidden') {
      return res.status(403).json({ error: error.code });
    }
    console.error('Error getComplianceStatus', error);
    return res.status(500).json({ error: 'whatsapp_compliance_status_failed' });
  }
};

exports.requestComplianceReview = async (req, res) => {
  try {
    const clinicId = Number(req.body?.clinic_id || req.query?.clinic_id);
    const incidentId = req.body?.incident_id ? Number(req.body.incident_id) : null;
    if (!Number.isInteger(clinicId) || clinicId <= 0) {
      return res.status(400).json({ error: 'clinic_id_required' });
    }
    await assertWhatsappTemplateClinicAccess({
      clinicId,
      userId: req.userData?.userId,
    });
    const incident = await whatsappAccountComplianceService.requestClinicClickReview({
      clinicId,
      incidentId,
      userId: req.userData?.userId,
    });
    return res.json({ success: true, incident });
  } catch (error) {
    if (error?.code === 'whatsapp_template_clinic_scope_forbidden') {
      return res.status(403).json({ error: error.code });
    }
    return res.status(error?.statusCode || 500).json({
      error: error?.message || 'whatsapp_compliance_review_request_failed',
    });
  }
};

exports.listComplianceIncidents = async (req, res) => {
  try {
    const userId = req.userData?.userId;
    const isAdmin = isWhatsappGlobalAdmin(userId);
    const clinicId = req.query.clinic_id ? Number(req.query.clinic_id) : null;
    let clinicIds = null;
    let groupIds = null;
    if (!isAdmin) {
      const scope = await getUserClinics(userId);
      clinicIds = scope.clinicIds.map(Number);
      const clinics = await Clinica.findAll({
        where: { id_clinica: { [Op.in]: clinicIds.length ? clinicIds : [-1] } },
        attributes: ['grupoClinicaId'],
        raw: true,
      });
      groupIds = [...new Set(clinics.map((clinic) => Number(clinic.grupoClinicaId)).filter(Boolean))];
    }
    if (clinicId) {
      await assertWhatsappTemplateClinicAccess({ clinicId, userId });
      clinicIds = [clinicId];
      const clinic = await Clinica.findByPk(clinicId, { attributes: ['grupoClinicaId'], raw: true });
      groupIds = clinic?.grupoClinicaId ? [Number(clinic.grupoClinicaId)] : [];
    }
    const incidents = await whatsappAccountComplianceService.listIncidents({
      clinicIds,
      groupIds,
      status: req.query.status || 'all',
      limit: req.query.limit || 100,
      includeActivity: isAdmin && ['1', 'true'].includes(String(req.query.include_activity || '').toLowerCase()),
    });
    return res.json({ incidents });
  } catch (error) {
    if (error?.code === 'whatsapp_template_clinic_scope_forbidden') {
      return res.status(403).json({ error: error.code });
    }
    console.error('Error listComplianceIncidents', error);
    return res.status(500).json({ error: 'whatsapp_compliance_incidents_failed' });
  }
};

exports.getComplianceAdminOverview = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const [incidents, phoneAssets, deliveryGovernance] = await Promise.all([
      whatsappAccountComplianceService.listIncidents({
        status: req.query.status || 'all',
        limit: req.query.limit || 200,
      }),
      ClinicMetaAsset.findAll({
        where: { isActive: true, assetType: 'whatsapp_phone_number' },
        attributes: { exclude: ['waAccessToken', 'pageAccessToken'] },
        include: [
          {
            model: Clinica,
            as: 'clinica',
            attributes: [
              'id_clinica',
              'nombre_clinica',
              'direccion',
              'codigo_postal',
              'ciudad',
              'provincia',
              'pais',
            ],
            required: false,
          },
          { model: GrupoClinica, as: 'grupoClinica', attributes: ['id_grupo', 'nombre_grupo'], required: false },
        ],
        order: [['updatedAt', 'DESC']],
      }),
      whatsappDeliveryGovernanceService.getAdminOverview({ limit: req.query.limit || 200 }),
    ]);
    const superseded = whatsappPermissionInventoryService.supersededPhoneIds(phoneAssets);
    const phones = phoneAssets.filter(phone => !superseded.has(Number(phone.id)));
    const healthHistoryByAsset = await whatsappAccountHealthService.listEventsForAssets(
      phones.map((phone) => Number(phone.id)),
      { perAsset: 20 }
    );
    const accounts = phones.map((phone) => {
      const additionalData = phone.additionalData || {};
      const businessHealth = additionalData.whatsappBusinessHealth || {};
      const payment = whatsappPaymentStatusService.derivePaymentSnapshot(additionalData);
      const health = whatsappAccountHealthService.summarizeAssetHealth(phone);
      const profileAlignment = buildWhatsappProfileAlignment({
        clinic: phone.clinica,
        verifiedName: phone.waVerifiedName,
        additionalData,
      });
      return {
        id: phone.id,
        clinic_id: phone.clinicaId || null,
        clinic_name: phone.clinica?.nombre_clinica || null,
        group_id: phone.grupoClinicaId || null,
        group_name: phone.grupoClinica?.nombre_grupo || null,
        waba_id: phone.wabaId || null,
        phone_number_id: phone.phoneNumberId || null,
        phone_number: phone.metaAssetName || null,
        verified_name: phone.waVerifiedName || null,
        quality_rating: phone.quality_rating || null,
        updated_at: phone.updatedAt || null,
        health,
        health_history: healthHistoryByAsset.get(Number(phone.id)) || [],
        compliance: whatsappAccountComplianceService.summarizeCompliance(additionalData),
        business_username: additionalData.businessUsername || null,
        business_id: businessHealth.business_id || additionalData.businessId || null,
        business_verification_status: businessHealth.business_verification_status
          || additionalData.businessVerificationStatus
          || null,
        waba_account_review_status: businessHealth.account_review_status || null,
        waba_account_review_rejection_reason: businessHealth.account_review_rejection_reason || null,
        waba_health_can_send_message: businessHealth.can_send_message || null,
        waba_health_observed_at: businessHealth.observed_at || null,
        waba_health_entities: Array.isArray(businessHealth.entities) ? businessHealth.entities : [],
        webhook_subscription: additionalData.whatsappWebhookSubscription || null,
        name_status: additionalData.nameStatus || null,
        new_name_status: additionalData.newNameStatus || additionalData.new_name_status || null,
        requested_display_name: additionalData.newDisplayName
          || additionalData.new_display_name
          || additionalData.requestedDisplayName
          || null,
        profile_alignment: profileAlignment,
        last_diagnostic: additionalData.whatsappDiagnostics || null,
        payment_status: payment.status || null,
        payment_missing: payment.missing === true,
        payment_message: payment.last_error_message || null,
        payment_last_error_href: payment.last_error_href || null,
        payment_last_detected_at: payment.last_detected_at || null,
        payment_last_success_at: payment.last_success_at || null,
      };
    });
    const blockedAccounts = accounts.filter((account) => account.health?.can_send === false).length;
    const staleAccounts = accounts.filter((account) => account.health?.state === 'stale').length;
    const degradedAccounts = accounts.filter((account) => account.health?.state === 'degraded').length;
    const operationalAccounts = accounts.filter((account) => (
      account.health?.can_send === true && !account.health?.is_stale
    )).length;
    const identityRiskAccounts = accounts.filter((account) => (
      ['warning', 'review'].includes(account.profile_alignment?.risk_level)
    )).length;
    return res.json({
      accounts,
      incidents,
      delivery_governance: deliveryGovernance,
      summary: {
        total_accounts: accounts.length,
        operational_accounts: operationalAccounts,
        affected_accounts: accounts.filter((account) => (
          account.health?.can_send === false
          || account.health?.state === 'stale'
          || account.health?.state === 'degraded'
          || (account.compliance && account.compliance.status !== 'active')
          || ['warning', 'review'].includes(account.profile_alignment?.risk_level)
        )).length,
        blocked_accounts: blockedAccounts,
        stale_accounts: staleAccounts,
        degraded_accounts: degradedAccounts,
        identity_risk_accounts: identityRiskAccounts,
        suspended_accounts: accounts.filter((account) => (
          ['suspended', 'deleted'].includes(account.compliance?.status)
        )).length,
        pending_reviews: incidents.filter((incident) => ['clinicaclick_review_requested', 'draft_ready', 'submitted', 'in_review'].includes(incident.status)).length,
      },
      source: {
        enforcement: 'account_update/account_review_update webhooks, provider failures and sender preflight',
        technical_refresh: 'lightweight status sync every cycle; WABA health and webhook subscription audit at most hourly',
      },
    });
  } catch (error) {
    console.error('Error getComplianceAdminOverview', error);
    return res.status(500).json({ error: 'whatsapp_compliance_admin_overview_failed' });
  }
};

exports.resolveCompliancePausedQueue = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const result = await require('../services/whatsappQueueResolution.service').resolve({
      listId: req.params.listId,
      decision: req.body?.decision,
      note: req.body?.note,
      adminUserId: req.userData?.userId || null,
    });
    require('../services/reviewOverview.service').invalidate();
    return res.json(result);
  } catch (error) {
    console.error('Error resolveCompliancePausedQueue', error);
    return res.status(error?.status || 500).json({
      error: error?.message || 'whatsapp_delivery_queue_resolution_failed',
    });
  }
};

exports.getComplianceAdminIncident = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const incident = await whatsappAccountComplianceService.getIncidentById(req.params.id, {
      includeActivity: true,
    });
    if (!incident) return res.status(404).json({ error: 'whatsapp_compliance_incident_not_found' });
    return res.json({ incident });
  } catch (error) {
    console.error('Error getComplianceAdminIncident', error);
    return res.status(500).json({ error: 'whatsapp_compliance_incident_detail_failed' });
  }
};

exports.getComplianceAdminAccountHealthHistory = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const result = await whatsappAccountHealthService.listAccountEventHistory({
      assetId: Number(req.params.assetId),
      limit: req.query.limit,
      beforeObservedAt: req.query.before_observed_at,
      beforeId: req.query.before_id,
    });
    return res.json(result);
  } catch (error) {
    return res.status(error?.statusCode || 500).json({
      error: error?.message || 'whatsapp_health_history_failed',
    });
  }
};

exports.refreshComplianceAdminOverview = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const assets = await ClinicMetaAsset.findAll({
      where: {
        isActive: true,
        assetType: 'whatsapp_phone_number',
        wabaId: { [Op.ne]: null },
      },
      attributes: ['wabaId', 'waAccessToken'],
      raw: true,
    });
    const unique = new Map();
    assets.forEach((asset) => {
      if (asset.wabaId && asset.waAccessToken && !unique.has(asset.wabaId)) {
        unique.set(asset.wabaId, asset.waAccessToken);
      }
    });
    const results = await Promise.allSettled(Array.from(unique.entries()).map(([wabaId, accessToken]) =>
      enqueueSyncPhonesJob({ wabaId, accessToken, mode: 'full', ensureTemplates: false })
    ));
    return res.json({
      success: true,
      queued: results.filter((result) => result.status === 'fulfilled').length,
      failed: results.filter((result) => result.status === 'rejected').length,
      enforcement_source: 'account_update webhook',
    });
  } catch (error) {
    console.error('Error refreshComplianceAdminOverview', error);
    return res.status(500).json({ error: 'whatsapp_compliance_refresh_failed' });
  }
};

exports.diagnoseComplianceAccount = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const result = await whatsappAccountComplianceService.diagnoseAccount({
      assetId: Number(req.params.assetId),
      userId: req.userData?.userId,
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    return res.status(error?.statusCode || 500).json({
      error: error?.message || 'whatsapp_compliance_diagnostic_failed',
    });
  }
};

exports.prepareManualComplianceAppeal = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const incident = await whatsappAccountComplianceService.prepareManualAccountReview({
      assetId: Number(req.params.assetId),
      userId: req.userData?.userId,
    });
    return res.json({ success: true, incident });
  } catch (error) {
    return res.status(error?.statusCode || 500).json({
      error: error?.message || 'whatsapp_manual_review_prepare_failed',
    });
  }
};

exports.prepareComplianceAppeal = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const incident = await whatsappAccountComplianceService.prepareAppeal({
      incidentId: Number(req.params.id),
      userId: req.userData?.userId,
      serviceContext: req.body?.service_context,
      reviewNotes: req.body?.review_notes,
    });
    return res.json({ success: true, incident });
  } catch (error) {
    return res.status(error?.statusCode || 500).json({
      error: error?.message || 'whatsapp_compliance_appeal_prepare_failed',
    });
  }
};

exports.markComplianceAppealSubmitted = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const incident = await whatsappAccountComplianceService.markAppealSubmitted({
      incidentId: Number(req.params.id),
      userId: req.userData?.userId,
    });
    return res.json({ success: true, incident });
  } catch (error) {
    return res.status(error?.statusCode || 500).json({
      error: error?.message || 'whatsapp_compliance_appeal_submit_failed',
    });
  }
};

// =======================
// Catálogo de plantillas
// =======================

exports.listCatalog = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const items = await WhatsappTemplateCatalog.findAll({
      include: [
        {
          model: WhatsappTemplateCatalogDiscipline,
          as: 'disciplinas',
          attributes: ['id', 'disciplina_code'],
        },
      ],
      order: [['name', 'ASC']],
    });

    const catalogIds = items
      .map((item) => Number(item?.id))
      .filter((value) => Number.isFinite(value) && value > 0);

    const instances = catalogIds.length
      ? await WhatsappTemplate.findAll({
          where: {
            catalog_template_id: { [Op.in]: catalogIds },
            is_active: true,
          },
          attributes: [
            'id',
            'catalog_template_id',
            'name',
            'language',
            'category',
            'components',
            'status',
            'waba_id',
            'clinic_id',
            'meta_template_id',
            'updatedAt',
          ],
          raw: true,
        })
      : [];

    const [clinics, whatsappAssets] = await Promise.all([
      Clinica.findAll({
        attributes: ['id_clinica', 'nombre_clinica', 'grupoClinicaId', 'configuracion'],
        raw: true,
      }),
      ClinicMetaAsset.findAll({
        where: {
          isActive: true,
          assetType: { [Op.in]: ['whatsapp_phone_number', 'whatsapp_business_account'] },
        },
        attributes: [
          'id',
          'clinicaId',
          'grupoClinicaId',
          'assignmentScope',
          'assetType',
          'wabaId',
          'phoneNumberId',
          'whatsappAuthorizationId',
          'additionalData',
          [
            db.sequelize.literal(
              "CASE WHEN waAccessToken IS NOT NULL AND TRIM(waAccessToken) <> '' THEN 1 ELSE 0 END"
            ),
            'hasCredentials',
          ],
          'isActive',
          'updatedAt',
        ],
        raw: true,
      }),
    ]);

    const channelBindings = await db.WhatsappChannelBinding.findAll({ where: { is_active: true }, raw: true });
    const broker = require('../lib/whatsappAuthorizedBrokerClient');
    const brokerConfig = broker.configuration(), authorizedBindings = brokerConfig ? [] : null;
    if (brokerConfig) for (const configured of brokerConfig.bindings) {
      const asset = whatsappAssets.find(asset => Number(asset.id) === configured.assetId);
      if (!asset) continue;
      try { const binding = await broker.binding(configured.clinicId, configured.assetId, asset); if (binding) authorizedBindings.push(binding); }
      catch { /* Coverage cannot fall back to a revoked or unverified grant. */ }
    }

    const automationCatalogItems = await AutomationFlowCatalog.findAll({
      attributes: ['id', 'name', 'display_name', 'template_key', 'template_version', 'is_active'],
      raw: true,
    });
    const automationLinkedTemplatesByCatalogId = await loadAutomationCatalogLinkedTemplates(automationCatalogItems);

    const instancesByCatalogId = new Map();
    instances.forEach((instance) => {
      const catalogId = Number(instance.catalog_template_id);
      if (!Number.isFinite(catalogId) || catalogId <= 0) return;
      if (!instancesByCatalogId.has(catalogId)) {
        instancesByCatalogId.set(catalogId, []);
      }
      instancesByCatalogId.get(catalogId).push(instance);
    });

    return res.json(
      items.map((item) => {
        const data = item?.toJSON ? item.toJSON() : item;
        const familyRows = instancesByCatalogId.get(Number(data?.id)) || [];
        const coverage = buildWhatsappTemplateCatalogCoverage({
          catalog: data,
          familyRows,
          clinics,
          assets: whatsappAssets,
          channelBindings,
          authorizedBindings,
        });
        const status = buildWhatsappCatalogStatus(data, coverage);
        const associatedAutomations = automationCatalogItems
          .filter((automationItem) => {
            const linkedTemplate = automationLinkedTemplatesByCatalogId.get(Number(automationItem.id));
            const nodes = Array.isArray(linkedTemplate?.nodes) ? linkedTemplate.nodes : [];
            return nodes.some((node) => nodeUsesWhatsappTemplate(node, {
              templateId: null,
              templateName: data?.name,
              catalogTemplateId: Number(data?.id),
            }));
          })
          .map((automationItem) => ({
            id: Number(automationItem.id),
            name: String(automationItem.display_name || automationItem.name || '').trim() || `Automatización ${automationItem.id}`,
            is_active: Boolean(Number(automationItem.is_active)),
          }));
        return {
          ...data,
          ...status,
          approved_count: coverage.approved_count,
          approved_total: coverage.approved_total,
          unapproved_clinics: coverage.unapproved_clinics,
          automation_count: associatedAutomations.length,
          automations: associatedAutomations,
        };
      })
    );
  } catch (err) {
    console.error('Error listCatalog', err);
    return res.status(500).json({ error: 'Error obteniendo catálogo' });
  }
};

exports.createCatalog = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const { name, family_key, locale = 'es', display_name, category, body_text, variables, components, is_generic = false, is_active = true } = req.body || {};
    if (!name || !category || !body_text) {
      return res.status(400).json({ error: 'name, category y body_text son obligatorios' });
    }
    if (!assertValidCatalogTemplatePayload({ bodyText: body_text }, res)) {
      return;
    }
    const normalizedLocale = requireWhatsappLocale(locale);
    const normalizedFamilyKey = String(family_key || name).trim();
    const item = await WhatsappTemplateCatalog.create({
      name,
      family_key: normalizedFamilyKey,
      locale: normalizedLocale,
      display_name: display_name || null,
      category,
      body_text,
      variables: variables || null,
      components: replaceCatalogBodyComponent(components, body_text) || null,
      propagation_state: null,
      is_generic: !!is_generic,
      is_active: !!is_active,
    });
    return res.status(201).json(item);
  } catch (err) {
    if (err?.code === 'whatsapp_template_locale_invalid') {
      return res.status(400).json({ error: err.code, message: 'Idioma no admitido. Usa es, ca o en.' });
    }
    console.error('Error createCatalog', err);
    return res.status(500).json({ error: 'Error creando catálogo' });
  }
};

exports.updateCatalog = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const id = Number(req.params.id);
    const item = await WhatsappTemplateCatalog.findByPk(id);
    if (!item) return res.status(404).json({ error: 'catalog_not_found' });

    const { display_name, category, body_text, variables, components, is_generic, is_active, name } = req.body || {};
    if (require('../lib/whatsapp-configuration-template').required(item)
      && ((is_active !== undefined && !is_active) || (is_generic !== undefined && !is_generic) || (name && name !== item.name)
        || !require('../lib/whatsapp-configuration-template').compatible(body_text || item.body_text, variables === undefined ? item.variables : variables, components === undefined ? item.components : components))) return res.status(409).json({ error:'configuration_template_required', message:'La plantilla de prueba de conexión es obligatoria para todas las cuentas de WhatsApp.' });
    const nextBodyText = body_text || item.body_text;
    if (!assertValidCatalogTemplatePayload({ bodyText: nextBodyText }, res)) {
      return;
    }
    const familyKey = resolveCatalogFamilyKey(item);
    const familyBase = familyKey
      ? await WhatsappTemplateCatalog.findOne({
          where: { family_key: familyKey, locale: 'es' },
          attributes: ['id', 'body_text'],
          raw: true,
        })
      : null;
    if (
      normalizeWhatsappLocale(item.locale, { fallback: 'es' }) !== 'es'
      && familyBase
      && !assertMatchingTranslationVariableContract({
        sourceBody: familyBase.body_text,
        translatedBody: nextBodyText,
      }, res)
    ) {
      return;
    }
    await item.update({
      name: name || item.name,
      display_name: display_name !== undefined ? display_name : item.display_name,
      category: category || item.category,
      body_text: nextBodyText,
      variables: variables !== undefined ? variables : item.variables,
      components: replaceCatalogBodyComponent(
        components !== undefined ? components : item.components,
        nextBodyText
      ),
      propagation_state: null,
      is_generic: is_generic !== undefined ? !!is_generic : item.is_generic,
      is_active: is_active !== undefined ? !!is_active : item.is_active,
    });
    return res.json(item);
  } catch (err) {
    console.error('Error updateCatalog', err);
    return res.status(500).json({ error: 'Error actualizando catálogo' });
  }
};

exports.deleteCatalog = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const id = Number(req.params.id);
    const item = await WhatsappTemplateCatalog.findByPk(id);
    if (!item) return res.status(404).json({ error: 'catalog_not_found' });

    if (require('../lib/whatsapp-configuration-template').required(item)) return res.status(409).json({ error:'configuration_template_required', message:'La plantilla de prueba de conexión es obligatoria para todas las cuentas de WhatsApp.' });
    // El FK de WhatsappTemplates.catalog_template_id está en SET NULL, por lo que
    // se permite borrar plantillas del catálogo aunque estén referenciadas.
    await WhatsappTemplateCatalog.destroy({ where: { id } });
    return res.json({ success: true });
  } catch (err) {
    console.error('Error deleteCatalog', err);
    return res.status(500).json({ error: 'Error eliminando catálogo' });
  }
};

exports.toggleCatalog = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const id = Number(req.params.id);
    const item = await WhatsappTemplateCatalog.findByPk(id);
    if (!item) return res.status(404).json({ error: 'catalog_not_found' });
    const newState = req.body?.is_active;
    if (require('../lib/whatsapp-configuration-template').required(item) && newState !== true) return res.status(409).json({ error:'configuration_template_required', message:'La plantilla de prueba de conexión es obligatoria para todas las cuentas de WhatsApp.' });
    if (newState === undefined) {
      item.is_active = !item.is_active;
    } else {
      item.is_active = !!newState;
    }
    item.propagation_state = null;
    await item.save();
    return res.json(item);
  } catch (err) {
    console.error('Error toggleCatalog', err);
    return res.status(500).json({ error: 'Error actualizando estado' });
  }
};

exports.duplicateCatalog = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const id = Number(req.params.id);
    const item = await WhatsappTemplateCatalog.findByPk(id, {
      include: [
        {
          model: WhatsappTemplateCatalogDiscipline,
          as: 'disciplinas',
          attributes: ['id', 'disciplina_code'],
        },
      ],
    });
    if (!item) return res.status(404).json({ error: 'catalog_not_found' });

    const names = await resolveWhatsappCatalogDuplicateNames(item.id, {
      baseName: item.name,
      baseDisplayName: item.display_name || item.name,
    });

    const duplicated = await WhatsappTemplateCatalog.create({
      name: names.name,
      family_key: names.name,
      locale: normalizeWhatsappLocale(item.locale, { fallback: 'es' }),
      display_name: names.display_name,
      category: item.category,
      body_text: item.body_text,
      variables: item.variables || null,
      components: item.components || null,
      propagation_state: null,
      is_generic: !!item.is_generic,
      is_active: false,
    });

    const disciplinaCodes = Array.isArray(item.disciplinas)
      ? item.disciplinas
          .map((disc) => (typeof disc?.disciplina_code === 'string' ? disc.disciplina_code.trim() : null))
          .filter(Boolean)
      : [];

    if (!duplicated.is_generic && disciplinaCodes.length) {
      await WhatsappTemplateCatalogDiscipline.bulkCreate(
        disciplinaCodes.map((code) => ({
          template_catalog_id: duplicated.id,
          disciplina_code: code,
          created_at: new Date(),
          updated_at: new Date(),
        }))
      );
    }

    const created = await WhatsappTemplateCatalog.findByPk(duplicated.id, {
      include: [
        {
          model: WhatsappTemplateCatalogDiscipline,
          as: 'disciplinas',
          attributes: ['id', 'disciplina_code'],
        },
      ],
    });
    return res.status(201).json(created);
  } catch (err) {
    console.error('Error duplicateCatalog', err);
    return res.status(500).json({ error: 'Error duplicando catálogo' });
  }
};

exports.createCatalogTranslation = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const id = Number(req.params.id);
    const locale = requireWhatsappLocale(req.body?.locale);
    if (locale === 'es') {
      return res.status(400).json({
        error: 'whatsapp_template_translation_source_locale',
        message: 'La plantilla base ya es la variante en español.',
      });
    }

    const source = await WhatsappTemplateCatalog.findByPk(id, {
      include: [{
        model: WhatsappTemplateCatalogDiscipline,
        as: 'disciplinas',
        attributes: ['id', 'disciplina_code'],
      }],
    });
    if (!source) return res.status(404).json({ error: 'catalog_not_found' });
    if (normalizeWhatsappLocale(source.locale, { fallback: 'es' }) !== 'es') {
      return res.status(400).json({
        error: 'whatsapp_template_translation_source_must_be_spanish',
        message: 'Crea la traducción desde la variante española de la familia.',
      });
    }

    const familyKey = resolveCatalogFamilyKey(source);
    const existing = await WhatsappTemplateCatalog.findOne({
      where: { family_key: familyKey, locale },
    });
    if (existing) {
      return res.status(409).json({
        error: 'whatsapp_template_translation_exists',
        catalog_template_id: existing.id,
      });
    }

    const translatedBody = String(req.body?.body_text || source.body_text || '').trim();
    if (!assertValidCatalogTemplatePayload({ bodyText: translatedBody }, res)) return;
    if (!assertMatchingTranslationVariableContract({
      sourceBody: source.body_text,
      translatedBody,
    }, res)) return;

    const created = await db.sequelize.transaction(async (transaction) => {
      const translation = await WhatsappTemplateCatalog.create({
        name: buildCatalogTranslationName(familyKey, locale),
        family_key: familyKey,
        locale,
        display_name: String(req.body?.display_name || buildCatalogTranslationDisplayName(source, locale)).trim(),
        category: source.category,
        body_text: translatedBody,
        variables: source.variables || null,
        components: replaceCatalogBodyComponent(
          req.body?.components || source.components,
          translatedBody
        ) || null,
        propagation_state: null,
        is_generic: !!source.is_generic,
        // Crear la traducción nunca la registra ni la activa silenciosamente.
        is_active: false,
      }, { transaction });

      const disciplineCodes = Array.isArray(source.disciplinas)
        ? source.disciplinas
            .map((discipline) => String(discipline?.disciplina_code || '').trim())
            .filter(Boolean)
        : [];
      if (!translation.is_generic && disciplineCodes.length) {
        await WhatsappTemplateCatalogDiscipline.bulkCreate(
          disciplineCodes.map((code) => ({
            template_catalog_id: translation.id,
            disciplina_code: code,
            created_at: new Date(),
            updated_at: new Date(),
          })),
          { transaction }
        );
      }
      return translation;
    });

    const response = await WhatsappTemplateCatalog.findByPk(created.id, {
      include: [{
        model: WhatsappTemplateCatalogDiscipline,
        as: 'disciplinas',
        attributes: ['id', 'disciplina_code'],
      }],
    });
    return res.status(201).json(response);
  } catch (err) {
    if (err?.code === 'whatsapp_template_locale_invalid') {
      return res.status(400).json({ error: err.code, message: 'Idioma no admitido. Usa ca o en.' });
    }
    if (err?.name === 'SequelizeUniqueConstraintError') {
      return res.status(409).json({ error: 'whatsapp_template_translation_exists' });
    }
    console.error('Error createCatalogTranslation', err);
    return res.status(500).json({ error: 'Error creando traducción de catálogo' });
  }
};

exports.startLanguageRollout = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const service = require('../services/whatsappLanguageRollout.service');
    const { job, created } = await service.enqueueRollout({
      requestedBy: req.userData?.userId || null,
      requestedByName: req.userData?.name || req.userData?.email || null,
    });
    return res.status(created ? 202 : 200).json({
      success: true,
      created,
      job: service.buildRolloutJobView(job),
    });
  } catch (error) {
    console.error('Error startLanguageRollout', error);
    return res.status(500).json({
      success: false,
      error: 'whatsapp_language_rollout_enqueue_failed',
      message: error?.message || 'No se pudo preparar el despliegue de idiomas.',
    });
  }
};

exports.getLanguageRolloutStatus = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const service = require('../services/whatsappLanguageRollout.service');
    const job = await service.getLatestRollout();
    if (!job) return res.json({ success: true, job: null });
    return res.json({
      success: true,
      job: service.buildRolloutJobView(job),
    });
  } catch (error) {
    console.error('Error getLanguageRolloutStatus', error);
    return res.status(500).json({
      success: false,
      error: 'whatsapp_language_rollout_status_failed',
    });
  }
};

exports.setCatalogDisciplines = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const id = Number(req.params.id);
    const item = await WhatsappTemplateCatalog.findByPk(id);
    if (!item) return res.status(404).json({ error: 'catalog_not_found' });

    const disciplinaCodes = Array.isArray(req.body?.disciplina_codes) ? req.body.disciplina_codes : [];
    await WhatsappTemplateCatalogDiscipline.destroy({ where: { template_catalog_id: id } });

    if (disciplinaCodes.length) {
      const rows = disciplinaCodes.map((code) => ({
        template_catalog_id: id,
        disciplina_code: code,
        created_at: new Date(),
        updated_at: new Date(),
      }));
      await WhatsappTemplateCatalogDiscipline.bulkCreate(rows);
    }
    await item.update({ propagation_state: null });
    const updated = await WhatsappTemplateCatalog.findByPk(id, {
      include: [{ model: WhatsappTemplateCatalogDiscipline, as: 'disciplinas', attributes: ['id', 'disciplina_code'] }],
    });
    return res.json(updated);
  } catch (err) {
    console.error('Error setCatalogDisciplines', err);
    return res.status(500).json({ error: 'Error actualizando disciplinas' });
  }
};

exports.propagateCatalogToClinics = async (req, res) => {
  if (!assertAdmin(req, res)) return;
  try {
    const id = Number(req.params.id);
    if (!id) {
      return res.status(400).json({ error: 'catalog_id_required' });
    }

    const item = await WhatsappTemplateCatalog.findByPk(id, {
      attributes: ['id', 'name', 'display_name', 'body_text', 'is_active', 'updated_at', 'propagation_state'],
    });
    if (!item) {
      return res.status(404).json({ error: 'catalog_not_found' });
    }

    if (!item.is_active) {
      return res.status(400).json({
        error: 'catalog_template_inactive',
        message: 'Activa la plantilla antes de propagarla. Las plantillas inactivas no se envían a revisión de Meta.',
      });
    }

    if (!assertValidCatalogTemplatePayload({ bodyText: item.body_text }, res)) {
      return;
    }

    await item.update({ propagation_state: 'pending' });

    const { enqueuePropagateCatalogTemplateJob } = require('../services/whatsappTemplates.service');
    const job = await enqueuePropagateCatalogTemplateJob({
      templateCatalogId: id,
      requestedBy: req.userData?.userId || null,
      sourceUpdatedAt: item.updated_at || item.updatedAt || new Date(),
    });

    return res.json({
      success: true,
      jobId: job?.id || null,
      catalog_template_id: id,
      template_name: item.display_name || item.name,
      is_active: !!item.is_active,
      propagation_state: 'pending',
    });
  } catch (err) {
    console.error('Error propagateCatalogToClinics', err);
    return res.status(500).json({ error: 'Error propagando plantilla a clínicas' });
  }
};

exports.assignPhone = async (req, res) => {
  try {
    const userId = req.userData?.userId;
    const phoneNumberId = req.params.phoneNumberId;
    const { assignmentScope, clinic_id, group_id, grupo_clinica_id } = req.body || {};
    const channelRole = normalizeWhatsappChannelRole(req.body?.channel_role) || 'primary';
    const registerAfterAssign = Boolean(req.body?.register_after_assign);

    if (!['group', 'clinic'].includes(assignmentScope)) {
      return res.status(400).json({ success: false, error: 'invalid_assignment_scope' });
    }

    const phone = await ClinicMetaAsset.findOne({
      where: {
        assetType: 'whatsapp_phone_number',
        phoneNumberId: phoneNumberId,
        isActive: true,
      },
      include: [
        { model: MetaConnection, as: 'metaConnection', attributes: ['userId'] },
        // Ajustar a columna grupoClinicaId (no id_grupo)
        { model: Clinica, as: 'clinica', attributes: ['id_clinica', 'grupoClinicaId', 'nombre_clinica'] },
      ],
    });

    if (!phone) {
      return res.status(404).json({ success: false, error: 'phone_not_found' });
    }

    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    const isOwner = phone.metaConnection?.userId === userId;
    const canManage =
      isOwner ||
      isAggregateAllowed ||
      (phone.clinicaId && clinicIds.includes(phone.clinicaId)) ||
      assignmentScope === 'clinic';

    if (!canManage) {
      return res.status(403).json({ success: false, error: 'forbidden' });
    }

    let targetClinicId = null;
    let targetGroupId = null;

    if (assignmentScope === 'clinic') {
      if (!clinic_id) {
        return res.status(400).json({ success: false, error: 'clinic_id_required' });
      }
      const clinic = await Clinica.findOne({
        where: { id_clinica: clinic_id },
        attributes: ['id_clinica', 'grupoClinicaId', 'nombre_clinica'],
        raw: true,
      });
      if (!clinic) {
        return res.status(404).json({ success: false, error: 'invalid_clinic' });
      }
      if (!isAggregateAllowed && !clinicIds.includes(clinic_id)) {
        return res.status(403).json({ success: false, error: 'forbidden' });
      }
      targetClinicId = clinic_id;
      targetGroupId = clinic.grupoClinicaId || null;
    } else if (assignmentScope === 'group') {
      const requestedGroupId = parseIntOrNull(group_id ?? grupo_clinica_id);
      if (requestedGroupId) {
        const group = await GrupoClinica.findOne({
          where: { id_grupo: requestedGroupId },
          attributes: ['id_grupo'],
          raw: true,
        });
        if (!group) {
          return res.status(404).json({ success: false, error: 'invalid_group' });
        }
        if (!isAggregateAllowed) {
          const allowedGroupIds = await getUserGroupIds({ clinicIds, isAggregateAllowed });
          if (!allowedGroupIds.includes(requestedGroupId)) {
            return res.status(403).json({ success: false, error: 'forbidden' });
          }
        }
        targetGroupId = requestedGroupId;
      } else {
        if (!clinic_id) {
          return res.status(400).json({ success: false, error: 'clinic_id_or_group_id_required_for_group' });
        }
        const clinic = await Clinica.findOne({
          where: { id_clinica: clinic_id },
          attributes: ['grupoClinicaId'],
          raw: true,
        });
        if (!clinic) {
          return res.status(404).json({ success: false, error: 'invalid_clinic' });
        }
        if (!isAggregateAllowed && !clinicIds.includes(clinic_id)) {
          return res.status(403).json({ success: false, error: 'forbidden' });
        }
        targetGroupId = clinic.grupoClinicaId || null;
      }
    }

    if (channelRole === 'secondary') {
      const hasPrimary = await hasWhatsappPrimaryForScope({
        assignmentScope,
        clinicId: targetClinicId,
        groupId: targetGroupId,
        exceptPhoneNumberId: phoneNumberId,
      });
      if (!hasPrimary) {
        return res.status(409).json({ success: false, error: 'primary_whatsapp_required' });
      }
    }

    await clearWhatsappPhoneRoleCollision({
      assignmentScope,
      clinicId: targetClinicId,
      groupId: targetGroupId,
      role: channelRole,
      exceptPhoneNumberId: phoneNumberId,
    });

    await phone.update({
      assignmentScope,
      clinicaId: targetClinicId,
      grupoClinicaId: targetGroupId,
      additionalData: buildWhatsappRoutingAdditionalData(phone.additionalData, {
        role: channelRole,
        purposes: channelRole === 'secondary'
          ? normalizeWhatsappSecondaryPurposes(req.body?.routing_purposes)
          : [],
        unavailableAction: req.body?.secondary_unavailable_action,
      }),
    });

    if (phone.wabaId && channelRole === 'primary') {
      await ClinicMetaAsset.update(
        {
          assignmentScope,
          clinicaId: targetClinicId,
          grupoClinicaId: targetGroupId,
        },
        {
          where: {
            assetType: 'whatsapp_business_account',
            isActive: true,
            wabaId: phone.wabaId,
          },
        }
      );
    }

    // Encolar creación automática de plantillas al asignar
    const { enqueueCreateTemplatesJob } = require('../services/whatsappTemplates.service');
    if (phone.wabaId && assignmentScope !== 'unassigned') {
      enqueueCreateTemplatesJob({
        wabaId: phone.wabaId,
        clinicId: targetClinicId,
        groupId: targetGroupId,
        assignmentScope,
      }).catch((err) => {
        console.error('Error encolando plantillas al asignar número', err?.message || err);
      });
    }

    let registration = phone.additionalData?.registration || null;
    if (registerAfterAssign) {
      try {
        const registrationResult = await attemptPhoneRegistration({ asset: phone });
        registration = registrationResult?.registration || registration;
      } catch (regErr) {
        console.warn('No se pudo registrar el numero tras asignarlo', regErr?.message || regErr);
      }
    }

    return res.json({
      success: true,
      phoneNumberId,
      assignmentScope,
      whatsapp_channel_role: channelRole,
      clinic_id: targetClinicId,
      clinic_name: phone.clinica?.nombre_clinica || null,
      registration,
    });
  } catch (err) {
    console.error('Error assignPhone', err);
    return res.status(500).json({ success: false, error: 'assign_failed' });
  }
};

exports.updatePhoneRouting = async (req, res) => {
  try {
    const userId = Number(req.userData?.userId || 0);
    const phoneNumberId = String(req.params.phoneNumberId || '').trim();
    const role = normalizeWhatsappChannelRole(req.body?.channel_role);
    if (!phoneNumberId || !role) {
      return res.status(400).json({ success: false, error: 'invalid_whatsapp_routing' });
    }

    const phone = await ClinicMetaAsset.findOne({
      where: {
        assetType: 'whatsapp_phone_number',
        phoneNumberId,
        isActive: true,
      },
      include: [{ model: MetaConnection, as: 'metaConnection', attributes: ['userId'] }],
    });
    if (!phone) {
      return res.status(404).json({ success: false, error: 'phone_not_found' });
    }

    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    const ownsConnection = Number(phone.metaConnection?.userId) === userId;
    const allowedGroupIds = await getUserGroupIds({ clinicIds, isAggregateAllowed });
    const canManage = ownsConnection
      || isAggregateAllowed
      || (phone.clinicaId && clinicIds.includes(Number(phone.clinicaId)))
      || (phone.grupoClinicaId && allowedGroupIds.includes(Number(phone.grupoClinicaId)));
    if (!canManage) {
      return res.status(403).json({ success: false, error: 'forbidden' });
    }
    if (!['clinic', 'group'].includes(phone.assignmentScope)) {
      return res.status(409).json({ success: false, error: 'phone_must_be_assigned_before_routing' });
    }

    const currentRole = resolveWhatsappRouting(phone).role;
    if (currentRole === 'primary' && role === 'secondary') {
      const scoped = await ClinicMetaAsset.findAll({
        where: {
          assetType: 'whatsapp_phone_number',
          isActive: true,
          ...whatsappPhoneScopeWhere({
            assignmentScope: phone.assignmentScope,
            clinicId: phone.clinicaId,
            groupId: phone.grupoClinicaId,
          }),
          phoneNumberId: { [Op.ne]: phoneNumberId },
        },
      });
      if (!scoped.some((asset) => resolveWhatsappRouting(asset).role === 'primary')) {
        return res.status(409).json({ success: false, error: 'primary_whatsapp_required' });
      }
    }

    await clearWhatsappPhoneRoleCollision({
      assignmentScope: phone.assignmentScope,
      clinicId: phone.clinicaId,
      groupId: phone.grupoClinicaId,
      role,
      exceptPhoneNumberId: phoneNumberId,
    });
    const additionalData = buildWhatsappRoutingAdditionalData(phone.additionalData, {
      role,
      purposes: req.body?.routing_purposes,
      unavailableAction: normalizeWhatsappSecondaryUnavailableAction(
        req.body?.secondary_unavailable_action
      ),
    });
    await phone.update({ additionalData });

    await require('../services/whatsappTemplates.service').enqueueCustomTemplateReconciliation({
      wabaId: phone.wabaId, clinicId: phone.clinicaId, groupId: phone.grupoClinicaId, assignmentScope: phone.assignmentScope,
    }).catch(error => console.error('Could not queue routing template reconciliation', error.code || error.name));

    return res.json({
      success: true,
      phoneNumberId,
      assignmentScope: phone.assignmentScope,
      clinic_id: phone.clinicaId || null,
      group_id: phone.grupoClinicaId || null,
      whatsapp_channel_role: role,
      routing_purposes: resolveWhatsappRouting({ additionalData }).purposes,
      secondary_unavailable_action: resolveWhatsappRouting({ additionalData }).unavailableAction,
    });
  } catch (err) {
    console.error('Error updatePhoneRouting', err);
    return res.status(500).json({ success: false, error: 'routing_update_failed' });
  }
};

exports.unassignPhone = async (req, res) => {
  try {
    const userId = req.userData?.userId;
    const phoneNumberId = req.params.phoneNumberId;
    if (!phoneNumberId) {
      return res.status(400).json({ success: false, error: 'phone_number_id_required' });
    }

    const phone = await ClinicMetaAsset.findOne({
      where: {
        assetType: 'whatsapp_phone_number',
        phoneNumberId,
        isActive: true,
      },
      include: [
        { model: MetaConnection, as: 'metaConnection', attributes: ['userId'] },
        { model: Clinica, as: 'clinica', attributes: ['id_clinica', 'grupoClinicaId', 'nombre_clinica'] },
      ],
    });

    if (!phone) {
      return res.status(404).json({ success: false, error: 'phone_not_found' });
    }

    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    const userGroupIds = await getUserGroupIds({ clinicIds, isAggregateAllowed });
    const isOwner = phone.metaConnection?.userId === userId;
    const hasClinicAccess = phone.clinicaId ? clinicIds.includes(phone.clinicaId) : false;
    const hasGroupAccess =
      phone.assignmentScope === 'group' &&
      phone.grupoClinicaId &&
      userGroupIds.includes(phone.grupoClinicaId);
    const canManage = isOwner || isAggregateAllowed || hasClinicAccess || hasGroupAccess;

    if (!canManage) {
      return res.status(403).json({ success: false, error: 'forbidden' });
    }

    const previousScope = phone.assignmentScope || null;
    const previousClinicId = phone.clinicaId || null;
    const previousGroupId = phone.grupoClinicaId || phone.clinica?.grupoClinicaId || null;

    await unassignWhatsappPhoneAsset(phone);

    return res.json({
      success: true,
      phoneNumberId,
      previous_assignment_scope: previousScope,
      previous_clinic_id: previousClinicId,
      previous_group_id: previousGroupId,
      assignmentScope: 'unassigned',
    });
  } catch (err) {
    console.error('Error unassignPhone', err);
    return res.status(500).json({ success: false, error: 'unassign_failed' });
  }
};

exports.registerPhone = async (req, res) => {
  try {
    const userId = req.userData?.userId;
    const phoneNumberId = req.params.phoneNumberId;
    const pin = req.body?.pin;
    const useAutoPin = Boolean(req.body?.use_auto_pin || req.body?.reset_pin);

    if (!phoneNumberId) {
      return res
        .status(400)
        .json({ success: false, error: 'phone_number_id_required' });
    }

    const phone = await ClinicMetaAsset.findOne({
      where: {
        assetType: 'whatsapp_phone_number',
        phoneNumberId,
        isActive: true,
      },
      include: [
        { model: MetaConnection, as: 'metaConnection', attributes: ['userId'] },
        {
          model: Clinica,
          as: 'clinica',
          attributes: ['id_clinica', 'grupoClinicaId', 'nombre_clinica'],
        },
      ],
    });

    if (!phone) {
      return res.status(404).json({ success: false, error: 'phone_not_found' });
    }

    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    const userGroupIds = await getUserGroupIds({ clinicIds, isAggregateAllowed });
    const isOwner = phone.metaConnection?.userId === userId;
    const hasClinicAccess = phone.clinicaId && clinicIds.includes(phone.clinicaId);
    const hasGroupAccess =
      phone.assignmentScope === 'group' &&
      phone.grupoClinicaId &&
      userGroupIds.includes(phone.grupoClinicaId);

    if (!isOwner && !isAggregateAllowed && !hasClinicAccess && !hasGroupAccess) {
      return res.status(403).json({ success: false, error: 'forbidden' });
    }

    const result = await attemptPhoneRegistration({ asset: phone, pin, useAutoPin });
    const error =
      result.success
        ? null
        : result.registration?.requiresPin
        ? 'pin_required'
        : 'registration_failed';

    return res.json({
      success: result.success,
      phoneNumberId,
      registration: result.registration,
      status: result.status || null,
      error,
    });
  } catch (err) {
    console.error('Error registerPhone', err);
    return res.status(500).json({ success: false, error: 'register_failed' });
  }
};

exports.refreshPhoneStatus = async (req, res) => {
  try {
    const userId = req.userData?.userId;
    const phoneNumberId = req.params.phoneNumberId;

    if (!phoneNumberId) {
      return res.status(400).json({ success: false, error: 'phone_number_id_required' });
    }

    const phone = await ClinicMetaAsset.findOne({
      where: {
        assetType: 'whatsapp_phone_number',
        phoneNumberId,
        isActive: true,
      },
      include: [
        { model: MetaConnection, as: 'metaConnection', attributes: ['userId'] },
        {
          model: Clinica,
          as: 'clinica',
          attributes: ['id_clinica', 'grupoClinicaId', 'nombre_clinica'],
        },
      ],
    });

    if (!phone) {
      return res.status(404).json({ success: false, error: 'phone_not_found' });
    }

    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    const userGroupIds = await getUserGroupIds({ clinicIds, isAggregateAllowed });
    const isOwner = phone.metaConnection?.userId === userId;
    const hasClinicAccess = phone.clinicaId && clinicIds.includes(phone.clinicaId);
    const hasGroupAccess =
      phone.assignmentScope === 'group' &&
      phone.grupoClinicaId &&
      userGroupIds.includes(phone.grupoClinicaId);

    if (!isOwner && !isAggregateAllowed && !hasClinicAccess && !hasGroupAccess) {
      return res.status(403).json({ success: false, error: 'forbidden' });
    }

    {
      const requestedClinicId = Number(req.body?.clinic_id || phone.clinicaId || 0);
      if (!Number.isInteger(requestedClinicId) || requestedClinicId <= 0) {
        return res.status(400).json({ success: false, error: 'clinic_id_required' });
      }
      await assertWhatsappTemplateClinicAccess({ clinicId: requestedClinicId, userId });
      const requestedClinic = await Clinica.findByPk(requestedClinicId, {
        attributes: ['id_clinica', 'grupoClinicaId'],
        raw: true,
      });
      if ((phone.assignmentScope === 'clinic' && Number(phone.clinicaId) !== requestedClinicId)
        || (phone.assignmentScope === 'group' && Number(requestedClinic?.grupoClinicaId) !== Number(phone.grupoClinicaId))
        || !['clinic', 'group'].includes(phone.assignmentScope)) {
        return res.status(400).json({ success: false, error: 'whatsapp_scope_invalid' });
      }
      const binding = await require('../lib/whatsappAuthorizedBrokerClient').binding(requestedClinicId, Number(phone.id), phone);
      if (!binding) return res.status(503).json({ success: false, error: 'whatsapp_authorized_refresh_unavailable' });
      const stopped = require('../lib/whatsappManualDisconnect').current(phone, binding);
      if (stopped) {
        // Reconcile the same durable revocation IDs; never start a second intent.
        if (stopped.state === 'pending') await require('../services/whatsappPhoneDisconnect.service').disconnect({
          assetId: Number(phone.id), clinicId: requestedClinicId, scopeToken: stopped.scopeToken,
        }, { userId, sessionRef: req.authSession?.id, sessionExpiresAt: req.authSession?.expiresAt });
        return res.json({ success: true, mode: 'authorized', permission_status: 'disconnected',
          health: whatsappAccountHealthService.summarizeAssetHealth(phone) });
      }
      const result = await whatsappAuthorizedPhoneRefreshService.refresh({
        asset: phone,
        clinicId: requestedClinicId,
      });
      return res.json({ success: true, mode: 'authorized', health: result.health,
        checked_at: new Date().toISOString(), permission_status: result.profile ? 'connected' : 'disconnected',
        configuration_test: await require('../services/whatsappConfigurationTestEvidence.service').read(phone, binding),
        payment_status: whatsappPaymentStatusService.derivePaymentSnapshot(phone.additionalData || {}).status });
    }

  } catch (err) {
    if (err?.statusCode === 403 || err?.code === 'whatsapp_template_clinic_scope_forbidden') {
      return res.status(403).json({ success: false, error: 'forbidden' });
    }
    if (err?.code === 'rate_limited') {
      res.set('Retry-After', '60');
      return res.status(429).json({ success: false, error: 'whatsapp_refresh_rate_limited',
        retry_after_seconds: 60,
        message: 'Se han hecho demasiadas comprobaciones de WhatsApp. Espera un minuto y vuelve a intentarlo. Se mantiene el último estado conocido.' });
    }
    if (['connection_blocked', 'scope_denied', 'whatsapp_authorized_scope_blocked'].includes(err?.code)) {
      return res.status(409).json({ success: false, error: 'whatsapp_refresh_broker_denied',
        message: 'El broker de Clinicaclick no autoriza esta conexión. No se ha podido consultar Meta; este resultado no confirma un bloqueo de Meta.' });
    }
    if (['provider_timeout', 'provider_failed', 'whatsapp_authorized_binding_changed'].includes(err?.code)) {
      return res.status(503).json({ success: false, error: 'whatsapp_refresh_unconfirmed',
        message: 'No se ha podido confirmar el estado actual. Se conserva la última observación; no se han reactivado envíos.' });
    }
    console.error('Error refreshPhoneStatus', err);
    return res.status(500).json({ success: false, error: 'refresh_failed' });
  }
};

exports.enqueueCoexistenceInitialSync = async (req, res) => {
  try {
    const userId = req.userData?.userId;
    const phoneNumberId = req.params.phoneNumberId;

    if (!phoneNumberId) {
      return res.status(400).json({ success: false, error: 'phone_number_id_required' });
    }

    const phone = await ClinicMetaAsset.findOne({
      where: {
        assetType: 'whatsapp_phone_number',
        phoneNumberId,
        isActive: true,
      },
      include: [
        { model: MetaConnection, as: 'metaConnection', attributes: ['userId'] },
        {
          model: Clinica,
          as: 'clinica',
          attributes: ['id_clinica', 'grupoClinicaId', 'nombre_clinica'],
        },
      ],
    });

    if (!phone) {
      return res.status(404).json({ success: false, error: 'phone_not_found' });
    }

    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    const userGroupIds = await getUserGroupIds({ clinicIds, isAggregateAllowed });
    const isOwner = phone.metaConnection?.userId === userId;
    const hasClinicAccess = phone.clinicaId && clinicIds.includes(phone.clinicaId);
    const hasGroupAccess =
      phone.assignmentScope === 'group' &&
      phone.grupoClinicaId &&
      userGroupIds.includes(phone.grupoClinicaId);

    if (!isOwner && !isAggregateAllowed && !hasClinicAccess && !hasGroupAccess) {
      return res.status(403).json({ success: false, error: 'forbidden' });
    }

    if (!whatsappCoexistenceService.isCoexistenceAsset(phone)) {
      return res.status(409).json({ success: false, error: 'not_coexistence' });
    }

    const result = await whatsappCoexistenceService.enqueueInitialSyncJobs({
      phoneNumberId,
      requestedBy: userId || null,
      requestedByName: req.userData?.email || null,
      requestedByRole: req.userData?.role || null,
    });

    return res.json({
      success: true,
      ...result,
    });
  } catch (err) {
    console.error('Error enqueueCoexistenceInitialSync', err);
    return res.status(err.statusCode || 500).json({
      success: false,
      error: err.message || 'coexistence_initial_sync_failed',
    });
  }
};

exports.updatePhoneDisplayName = async (req, res) => {
  try {
    const userId = req.userData?.userId;
    const phoneNumberId = req.params.phoneNumberId;
    const displayName =
      req.body?.display_name ||
      req.body?.displayName ||
      req.body?.name ||
      null;

    if (!phoneNumberId) {
      return res
        .status(400)
        .json({ success: false, error: 'phone_number_id_required' });
    }
    if (!displayName) {
      return res
        .status(400)
        .json({ success: false, error: 'display_name_required' });
    }

    const phone = await ClinicMetaAsset.findOne({
      where: {
        assetType: 'whatsapp_phone_number',
        phoneNumberId,
        isActive: true,
      },
      include: [
        { model: MetaConnection, as: 'metaConnection', attributes: ['userId'] },
        {
          model: Clinica,
          as: 'clinica',
          attributes: ['id_clinica', 'grupoClinicaId', 'nombre_clinica'],
        },
      ],
    });

    if (!phone) {
      return res.status(404).json({ success: false, error: 'phone_not_found' });
    }

    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    const userGroupIds = await getUserGroupIds({ clinicIds, isAggregateAllowed });
    const isOwner = phone.metaConnection?.userId === userId;
    const hasClinicAccess = phone.clinicaId && clinicIds.includes(phone.clinicaId);
    const hasGroupAccess =
      phone.assignmentScope === 'group' &&
      phone.grupoClinicaId &&
      userGroupIds.includes(phone.grupoClinicaId);

    if (!isOwner && !isAggregateAllowed && !hasClinicAccess && !hasGroupAccess) {
      return res.status(403).json({ success: false, error: 'forbidden' });
    }

    if (!phone.waAccessToken) {
      return res.status(400).json({ success: false, error: 'missing_access_token' });
    }

    const trimmedName = String(displayName).trim();
    if (trimmedName.length < 2 || trimmedName.length > 64) {
      return res.status(400).json({
        success: false,
        error: 'display_name_invalid_length',
        message: 'El nombre visible debe tener entre 2 y 64 caracteres.',
      });
    }

    const additionalData = phone.additionalData && typeof phone.additionalData === 'object'
      ? { ...phone.additionalData }
      : {};
    const normalizeDisplayName = (value) => String(value || '').trim().toLowerCase();

    // Meta acepta solicitudes de cambio mediante `new_display_name`.
    // `verified_name` es de lectura y hacía que la UI simulara éxito local.
    try {
      await axios.post(
        `https://graph.facebook.com/${META_API_VERSION}/${phoneNumberId}`,
        null,
        {
          headers: { Authorization: `Bearer ${phone.waAccessToken}` },
          params: { new_display_name: trimmedName },
        }
      );
    } catch (err) {
      const parsed = parseWaError(err);
      additionalData.requestedDisplayName = trimmedName;
      additionalData.requestedDisplayNameAt = new Date().toISOString();
      additionalData.nameStatusReason = parsed.message || null;
      additionalData.displayNameRequestError = {
        code: parsed.code || null,
        subcode: parsed.subcode || null,
        message: parsed.message || 'display_name_update_failed',
        at: new Date().toISOString(),
      };
      phone.additionalData = { ...additionalData };
      phone.changed('additionalData', true);
      await phone.save();

      return res.status(502).json({
        success: false,
        error: 'display_name_meta_rejected',
        message: parsed.message || 'Meta no ha aceptado la solicitud de cambio de nombre.',
        code: parsed.code || null,
        subcode: parsed.subcode || null,
        managerUrl: 'https://business.facebook.com/wa/manage/phone-numbers/',
      });
    }

    const status = await fetchDisplayNameStatus({
      phoneNumberId,
      accessToken: phone.waAccessToken,
    });
    if (status?.verified_name) {
      phone.waVerifiedName = status.verified_name;
    }
    if (status?.name_status) {
      additionalData.nameStatus = status.name_status;
    }
    if (status?.new_display_name !== undefined) {
      additionalData.newDisplayName = status.new_display_name || null;
    }
    if (status?.new_name_status !== undefined) {
      additionalData.newNameStatus = status.new_name_status || null;
    }
    additionalData.nameStatusReason = null;
    additionalData.displayNameRequestError = null;
    const applied = normalizeDisplayName(phone.waVerifiedName) === normalizeDisplayName(trimmedName);
    additionalData.requestedDisplayName = applied ? null : trimmedName;
    additionalData.requestedDisplayNameAt = applied ? null : new Date().toISOString();
    if (applied) {
      additionalData.newDisplayName = null;
      additionalData.newNameStatus = null;
    } else if (additionalData.newDisplayName === undefined || additionalData.newDisplayName === null) {
      additionalData.newDisplayName = trimmedName;
    }
    phone.additionalData = { ...additionalData };
    phone.changed('additionalData', true);
    await phone.save();

    return res.json({
      success: true,
      phoneNumberId,
      requestedDisplayName: additionalData.requestedDisplayName,
      nameStatus: additionalData.nameStatus || null,
      newDisplayName: additionalData.newDisplayName || null,
      newNameStatus: additionalData.newNameStatus || null,
      manualRequired: false,
      managerUrl: 'https://business.facebook.com/wa/manage/phone-numbers/',
    });
  } catch (err) {
    console.error('Error updatePhoneDisplayName', err);
    return res
      .status(500)
      .json({ success: false, error: 'display_name_update_failed' });
  }
};

exports.updatePhoneProfile = async (req, res) => {
  try {
    const userId = req.userData?.userId;
    const phoneNumberId = req.params.phoneNumberId;
    const category = req.body?.category || req.body?.vertical || null;
    const description = req.body?.description || null;
    const address = req.body?.address || null;
    const email = req.body?.email || null;
    const website = req.body?.website || null;
    const profilePictureUrl = req.body?.profile_picture_url || req.body?.profilePictureUrl || null;

    if (!phoneNumberId) {
      return res
        .status(400)
        .json({ success: false, error: 'phone_number_id_required' });
    }

    if (!category && !description && !address && !email && !website && !profilePictureUrl) {
      return res
        .status(400)
        .json({ success: false, error: 'profile_fields_required' });
    }

    const phone = await ClinicMetaAsset.findOne({
      where: {
        assetType: 'whatsapp_phone_number',
        phoneNumberId,
        isActive: true,
      },
      include: [
        { model: MetaConnection, as: 'metaConnection', attributes: ['userId'] },
        {
          model: Clinica,
          as: 'clinica',
          attributes: ['id_clinica', 'grupoClinicaId', 'nombre_clinica'],
        },
      ],
    });

    if (!phone) {
      return res.status(404).json({ success: false, error: 'phone_not_found' });
    }

    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    const userGroupIds = await getUserGroupIds({ clinicIds, isAggregateAllowed });
    const isOwner = phone.metaConnection?.userId === userId;
    const hasClinicAccess = phone.clinicaId && clinicIds.includes(phone.clinicaId);
    const hasGroupAccess =
      phone.assignmentScope === 'group' &&
      phone.grupoClinicaId &&
      userGroupIds.includes(phone.grupoClinicaId);

    if (!isOwner && !isAggregateAllowed && !hasClinicAccess && !hasGroupAccess) {
      return res.status(403).json({ success: false, error: 'forbidden' });
    }

    if (!phone.wabaId || !phone.waAccessToken) {
      return res.status(400).json({ success: false, error: 'missing_waba_or_token' });
    }

    const payload = {
      messaging_product: 'whatsapp',
    };
    if (category) payload.vertical = String(category).trim();
    if (description) {
      const desc = String(description).trim();
      payload.description = desc;
      payload.about = desc; // algunos perfiles devuelven/guardan en about
    }
    if (address) payload.address = String(address).trim();
    if (email) payload.email = String(email).trim();
    if (website) payload.websites = [String(website).trim()];
    if (profilePictureUrl) payload.profile_picture_url = String(profilePictureUrl).trim();

    await axios.post(
      `https://graph.facebook.com/${META_API_VERSION}/${phoneNumberId}/whatsapp_business_profile`,
      payload,
      { headers: { Authorization: `Bearer ${phone.waAccessToken}` } }
    );

    // Obtener estado real tras el update para guardar lo que Meta devuelve
    let profileRemote = null;
    try {
      const resp = await axios.get(
        `https://graph.facebook.com/${META_API_VERSION}/${phoneNumberId}/whatsapp_business_profile`,
        {
          headers: { Authorization: `Bearer ${phone.waAccessToken}` },
          params: { fields: 'about,description,profile_picture_url,vertical,email,websites,address' },
        }
      );
      profileRemote = normalizeWhatsappBusinessProfile(resp.data);
    } catch (e) {
      profileRemote = null;
    }

    const additionalData = phone.additionalData || {};
    additionalData.profileCategory =
      profileRemote?.vertical ||
      payload.vertical ||
      additionalData.profileCategory ||
      null;
    additionalData.profileDescription =
      profileRemote?.description ||
      profileRemote?.about ||
      payload.description ||
      payload.about ||
      additionalData.profileDescription ||
      null;
    additionalData.profilePictureUrl =
      profileRemote?.profile_picture_url ||
      payload.profile_picture_url ||
      additionalData.profilePictureUrl ||
      null;
    additionalData.profileEmail =
      profileRemote?.email ||
      payload.email ||
      additionalData.profileEmail ||
      null;
    additionalData.profileWebsite =
      profileRemote?.websites?.[0] ||
      payload.websites?.[0] ||
      additionalData.profileWebsite ||
      null;
    additionalData.profileAddress =
      profileRemote?.address ||
      payload.address ||
      additionalData.profileAddress ||
      null;
    phone.additionalData = additionalData;
    await phone.save();

    return res.json({ success: true, profile: additionalData });
  } catch (err) {
    console.error('Error updatePhoneProfile', err);
    return res.status(500).json({ success: false, error: 'profile_update_failed' });
  }
};

// =======================
// Pre-verified numbers API
// =======================

exports.preverifiedStart = async (req, res) => {
  try {
    if (!assertPreverifiedEnabled(req, res)) return;

    const rawNumber =
      req.body?.phone_number ||
      req.body?.phoneNumber ||
      req.body?.number ||
      null;
    const codeMethod = (req.body?.code_method || req.body?.codeMethod || 'SMS').toUpperCase();
    const language = req.body?.language || 'es_ES';

    if (!rawNumber) {
      return res.status(400).json({ success: false, error: 'phone_number_required' });
    }

    const digits = String(rawNumber).replace(/\D/g, '');
    if (!digits || digits.length < 8) {
      return res.status(400).json({ success: false, error: 'invalid_phone_number' });
    }

    // 1) Crear número verificado previamente
    const createResp = await axios.post(
      `https://graph.facebook.com/${META_API_VERSION}/${META_BUSINESS_ID}/add_phone_numbers`,
      null,
      {
        headers: { Authorization: `Bearer ${META_GRAPH_TOKEN}` },
        params: { phone_number: digits },
      }
    );

    const preverifiedId = createResp.data?.id;
    if (!preverifiedId) {
      return res.status(500).json({ success: false, error: 'preverified_id_missing' });
    }

    // 2) Solicitar código OTP
    await axios.post(
      `https://graph.facebook.com/${META_API_VERSION}/${preverifiedId}/request_code`,
      null,
      {
        headers: { Authorization: `Bearer ${META_GRAPH_TOKEN}` },
        params: { code_method: codeMethod, language },
      }
    );

    return res.json({
      success: true,
      preverified_id: preverifiedId,
      phone_number: digits,
      code_method: codeMethod,
      language,
    });
  } catch (err) {
    const { code, message, raw } = parseWaError(err);
    console.error('Error preverifiedStart', message || err);
    return res.status(500).json({
      success: false,
      error: 'preverified_start_failed',
      meta_error: { code, message, raw },
    });
  }
};

exports.preverifiedVerify = async (req, res) => {
  try {
    if (!assertPreverifiedEnabled(req, res)) return;

    const preverifiedId =
      req.body?.preverified_id ||
      req.body?.preverifiedId ||
      req.body?.phone_id ||
      null;
    const code = req.body?.code || req.body?.otp || null;

    if (!preverifiedId || !code) {
      return res.status(400).json({ success: false, error: 'preverified_id_and_code_required' });
    }

    const resp = await axios.post(
      `https://graph.facebook.com/${META_API_VERSION}/${preverifiedId}/verify_code`,
      null,
      {
        headers: { Authorization: `Bearer ${META_GRAPH_TOKEN}` },
        params: { code: String(code).trim() },
      }
    );

    return res.json({ success: true, response: resp.data || null });
  } catch (err) {
    const { code, message, raw } = parseWaError(err);
    console.error('Error preverifiedVerify', message || err);
    return res.status(500).json({
      success: false,
      error: 'preverified_verify_failed',
      meta_error: { code, message, raw },
    });
  }
};

exports.preverifiedProfile = async (req, res) => {
  try {
    if (!assertPreverifiedEnabled(req, res)) return;

    const phoneNumberId =
      req.body?.phone_number_id ||
      req.body?.phoneNumberId ||
      null;
    const displayName =
      req.body?.display_name ||
      req.body?.displayName ||
      null;
    const category = req.body?.category || req.body?.vertical || null;
    const description = req.body?.description || null;

    if (!phoneNumberId) {
      return res.json({
        success: true,
        stored: false,
        message: 'profile_data_should_be_sent_via_embedded_signup_extras',
      });
    }

    const asset = await ClinicMetaAsset.findOne({
      where: {
        assetType: 'whatsapp_phone_number',
        phoneNumberId,
      },
    });

    if (asset) {
      const additionalData = { ...(asset.additionalData || {}) };
      if (displayName) additionalData.requestedDisplayName = displayName;
      additionalData.preverifiedProfile = {
        ...(additionalData.preverifiedProfile || {}),
        displayName: displayName || additionalData.preverifiedProfile?.displayName || null,
        category: category || additionalData.preverifiedProfile?.category || null,
        description: description || additionalData.preverifiedProfile?.description || null,
      };
      asset.additionalData = additionalData;
      await asset.save();
    }

    return res.json({ success: true });
  } catch (err) {
    console.error('Error preverifiedProfile', err);
    return res.status(500).json({ success: false, error: 'preverified_profile_failed' });
  }
};

exports.deletePhone = async (req, res) => {
  try {
    const userId = req.userData?.userId;
    const phoneNumberId = req.params.phoneNumberId;
    if (!phoneNumberId) {
      return res.status(400).json({ success: false, error: 'phone_number_id_required' });
    }

    const phone = await ClinicMetaAsset.findOne({
      where: { assetType: 'whatsapp_phone_number', phoneNumberId, isActive: true },
      include: [
        { model: MetaConnection, as: 'metaConnection', attributes: ['userId'] },
        { model: Clinica, as: 'clinica', attributes: ['id_clinica', 'grupoClinicaId', 'nombre_clinica'] },
      ],
    });

    if (!phone) {
      return res.status(404).json({ success: false, error: 'phone_not_found' });
    }

    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    const isOwner = phone.metaConnection?.userId === userId;
    const hasClinicAccess = phone.clinicaId ? clinicIds.includes(phone.clinicaId) : false;
    const canManage = isOwner || isAggregateAllowed || hasClinicAccess;
    if (!canManage) {
      return res.status(403).json({ success: false, error: 'forbidden' });
    }

    await phone.update({
      isActive: false,
      assignmentScope: 'unassigned',
      clinicaId: null,
      grupoClinicaId: null,
    });

    if (phone.wabaId) {
      await ClinicMetaAsset.update(
        {
          isActive: false,
          assignmentScope: 'unassigned',
          clinicaId: null,
          grupoClinicaId: null,
        },
        { where: { assetType: 'whatsapp_business_account', wabaId: phone.wabaId } }
      );
    }

    return res.json({ success: true, phoneNumberId });
  } catch (err) {
    console.error('Error deletePhone', err);
    return res.status(500).json({ success: false, error: 'delete_failed' });
  }
};

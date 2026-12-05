
const googleCutoverAdmission = require('../lib/googleCutoverAdmission').application;
const crypto = require('crypto');
const axios = require('axios');
const asyncHandler = require('express-async-handler');
const db = require('../../models');
const { Op, literal } = db.Sequelize;
const { resolveClinicTimezone } = require('../lib/availability-calendar');

const LeadIntake = db.LeadIntake;
const LeadAttributionAudit = db.LeadAttributionAudit;
const LeadContactAttempt = db.LeadContactAttempt;
const FormSubmissionEvent = db.FormSubmissionEvent;
const Conversation = db.Conversation;
const Message = db.Message;
const Usuario = db.Usuario;
const Clinica = db.Clinica;
const GrupoClinica = db.GrupoClinica;
const { preparationRevision, validatePreparation, applyCampaignPreparation, mergeVerifiedDomains } = require('../lib/intake-campaign-preparation');
const Paciente = db.Paciente;
const PacienteClinica = db.PacienteClinica;
const CitaPaciente = db.CitaPaciente;
const Campana = db.Campana;
const AdCache = db.AdCache;
const ClinicMetaAsset = db.ClinicMetaAsset;
const MetaConnection = db.MetaConnection;
const ClinicGoogleAdsAccount = db.ClinicGoogleAdsAccount;
const IntakeConfig = db.IntakeConfig;
const { scopeWhatsAppFlows } = require('../lib/intakeWhatsAppDestination');
const { resolvePublicWhatsapp } = require('../lib/intakePublicWhatsapp');
const ExternalCampaignInventory = db.ExternalCampaignInventory;
const ChatFlowTemplate = db.ChatFlowTemplate;
const ClinicaHorario = db.ClinicaHorario;
const WhatsAppWebOrigin = db.WhatsAppWebOrigin;
const { enqueueInboundFormSubmissionResume } = require('../services/automationsV2Resume.service');
const { buildUserData: buildMetaUserData } = require('../services/metaCapi.service');
const { sendCampaignMetaWebEvent: sendMetaEvent, resolveMetaWebAdvertisingIdentity } = require('../services/campaignWorkspaceMetaWeb.service');
const { extractMetaWebAttribution, WEB_LEAD_SOURCES } = require('../lib/meta-web-attribution');
const { resolveWorkspaceWebAdIdentity } = require('../services/campaignWorkspaceWebAdAttribution.service');
const { resolveMetaWebLeadIdentity } = require('../services/leadAdvertisingIdentity.service');
const { normalizeCallState, leadCallStateWhere, countLeadCallStates, enrichLeadCallState } = require('../services/leadCallState.service');
const { enrichContactSummary, mergeLeadContactAttempts } = require('../services/leadContactSummary.service');
const {
  normalizeGoogleConsent,
} = require('../services/googleAdsConversionUpload.service');
const { maybeUploadCampaignGoogleConversion: maybeUploadGoogleConversion } = require('../services/campaignWorkspaceGoogleConversion.service');
const { prepareWebSignals, persistLeadAndWebSignals, persistWebSignalJobs } = require('../services/campaignWorkspaceWebSignalJob.service');
const webEventsService = require('../services/webEvents.service');
const { getIO } = require('../services/socket.service');
const jobRequestsService = require('../services/jobRequests.service');
const leadAssistantDrafts = require('../services/leadAssistantDraft.service').create(db);
const leadAutoReplyService = require('../services/leadAutoReply.service');
const patientDirectionService = require('../services/patientDirection.service');
const { persistLeadWithCrmSignals } = require('../services/leadCrmSignalPersistence.service');
const {
  localDateTimeToUtc,
  resolveClinicOpenState: resolveSharedClinicOpenState,
  resolveClinicTimeZone,
} = require('../services/clinicOpeningHours.service');
const {
  enqueueGoogleDataManagerControlPlaneReconciliation,
} = require('../services/googleDataManagerDiagnosticsEnqueue.service');
const { previewLeadImport, executeLeadImport } = require('../services/leadImport.service');
const { findCanonicalWhatsappConversation } = require('../lib/canonical-conversation');
const { normalizePhoneDigits, getPhoneLookupCandidates } = require('../lib/phone');
const { normalizeConfiguredLocations } = require('../lib/intake-public-locations');
const { resolveChatStateClinicSelection } = require('../lib/intakeChatLocation');
const {
  extractClinicLabelHint,
  resolveConfiguredFormClinicLocation,
} = require('../lib/intakeFormClinicLocation');
const {
  isQuickChatSummaryRequest,
  validateQuickChatContact,
} = require('../services/intakeQuickChatSummary.service');
const {
  isCompletedChatbotLeadRequest,
  persistLeadAuditAndQuickChatOutbox,
  persistExistingLeadAuditAndQuickChatOutbox,
  triggerIntakeQuickChatSummaryFastPath,
} = require('../services/intakeQuickChatOutbox.service');
const { buildClinicMatcher } = require('../lib/clinicAttribution');
const {
  getAccessibleMarketingClinicIds,
  hasMarketingClinicScopeAccess,
} = require('../lib/marketingScopeAccess');
const { resolveLeadCompetitionPeerScope } = require('../lib/leadCompetitionScope');
const {
  APPOINTMENT_STATUS_EVENT_TYPE,
  APPOINTMENT_STAFF_EVENT_TYPE,
  APPOINTMENT_IMPORT_EVENT_TYPE,
  APPOINTMENT_PROGRAM_EVENT_TYPE,
  serializeAppointmentStatusActivity,
} = require('../services/appointmentActivity.service');
const { isGlobalAdmin } = require('../lib/role-helpers');
const {
  canUserAccessFeature,
  getAccessibleClinicIdsForFeature,
} = require('../lib/access-policy');
const { resolveSafeHttpTarget } = require('../lib/safeHttpTarget');
const {
  configuredLocationsWithinAllowedScope,
  parseIntakeId,
  resolveIntakeLocationVisibility,
} = require('../lib/intakeLocations');
const { detectLegacyJoinChat } = require('../lib/intake-legacy-chat');
const { detectExternalCookieProviders } = require('../lib/intake-cookie-notice');
const { inspectSnippetRuntime } = require('../lib/intake-snippet-runtime');
const {
  attribute: readDiagnosticAttribute,
  snippetTagsInHtml,
  readStoredWebEvidence,
  buildWebDiagnostics,
} = require('../lib/intake-web-diagnostics');
const {
  buildVerificationConfigHash,
  canonicalizeIntakeDomain,
  canonicalizeIntakeDomains,
  cookieNoticeProviderMatches,
  issueVerificationAttestation,
  verifyPersistedVerificationAttestation,
  verifyVerificationAttestation,
} = require('../lib/intake-verification-attestation');
const {
  configuredClinicIds,
  matchClinicByPageUrl,
} = require('../lib/intake-page-clinic');
const { matchClinicByContactPhone } = require('../lib/intake-clinic-phone-routing');
const {
  resolveGoogleAdsCampaignId,
  resolveGoogleLeadRoute,
} = require('../lib/google-lead-routing');
const { deriveLeadConsentMetadata } = require('../lib/intake-lead-consent');
const {
  extractGoogleTagId,
  normalizeMetaAdsConfig,
  normalizeGoogleAdsConfig: normalizeEffectiveGoogleAdsConfig,
  resolveEffectiveTrackingConfig
} = require('../services/effectiveMarketingAssets.service');
const {
  mergeIntakeConfigForEditorWrite,
} = require('../lib/intake-config-write-merge');
const {
  buildMarketingOriginWhere,
  buildLeadCreatedDescription,
  buildLeadAttributionView,
} = require('../lib/lead-attribution-view');
const {
  ensureQualifiedLeadConversion,
  maybeUploadQualifiedLeadStatusTransition,
  uploadScheduleForLinkedAppointment,
} = require('../services/leadQualificationMilestone.service');
const {
  getPendingReplyStatesByConversationIds,
} = require('../services/conversationPendingReply.service');
const {
  buildWebLandingAttributionSteps,
  resolveWebLandingAttribution,
  resolveWebLandingInterest,
  webLandingInterestNote,
} = require('../services/webLandingAttribution.service');
const {
  runtimeConfigFromArtifactHeader,
} = require('../services/webArtifactRuntimeHeader.service');
const {
  resolveEffectivePublicIntakeRecords,
} = require('../services/webEffectiveIntakeConfig.service');
const {
  authenticatePublicIntakeRequest,
  pickMatchingIntakeConfig,
} = require('../lib/intakePublicAuthentication');

const CHANNELS = new Set(['paid', 'organic', 'unknown']);
const SOURCES = new Set(['meta_ads', 'google_ads', 'web', 'whatsapp', 'call_click', 'tiktok_ads', 'seo', 'direct', 'local_services']);
const DERIVED_MARKETING_ORIGINS = new Set(['meta_form', 'email', 'bulk_email', 'bulk_whatsapp']);
const STATUSES = new Set(['nuevo', 'contactado', 'esperando_info', 'info_recibida', 'cualificado', 'citado', 'acudio_cita', 'convertido', 'descartado']);
const DEDUPE_WINDOW_HOURS = parseInt(process.env.INTAKE_DEDUPE_WINDOW_HOURS || '24', 10);
const LEAD_COMPETITION_STATS_CACHE_TTL_MS = Math.max(
  60_000,
  parseInt(process.env.LEAD_COMPETITION_STATS_CACHE_TTL_MS || `${5 * 60 * 1000}`, 10) || (5 * 60 * 1000),
);
const LEAD_COMPETITION_STATS_STALE_MS = Math.max(
  LEAD_COMPETITION_STATS_CACHE_TTL_MS,
  parseInt(process.env.LEAD_COMPETITION_STATS_STALE_MS || `${20 * 60 * 1000}`, 10) || (20 * 60 * 1000),
);
const LEAD_COMPETITION_DEFAULT_LOOKBACK_DAYS = Math.max(
  1,
  parseInt(process.env.LEAD_COMPETITION_DEFAULT_LOOKBACK_DAYS || '30', 10) || 30,
);
const LEAD_COMPETITION_RESPONSE_TARGET_MINUTES = Math.max(
  15,
  parseInt(process.env.LEAD_COMPETITION_RESPONSE_TARGET_MINUTES || '240', 10) || 240,
);
const LEAD_COMPETITION_PERIODS = {
  '30d': { days: LEAD_COMPETITION_DEFAULT_LOOKBACK_DAYS, label: `Últimos ${LEAD_COMPETITION_DEFAULT_LOOKBACK_DAYS} días`, buckets: 6 },
  '90d': { days: 90, label: 'Últimos 3 meses', buckets: 9 },
  '365d': { days: 365, label: 'Último año', buckets: 12 },
};
const leadCompetitionStatsCache = new Map();
const LEAD_ACTIVE_APPOINTMENT_STATES = new Set([
  'pendiente',
  'info_enviada',
  'info_confirmada',
  'recordatorio_enviado',
  'recordatorio_confirmado',
  'cambio_solicitado',
  'reprogramada',
]);
const LEAD_STATUSES_CLOSED_FOR_PENDING_SIGNALS = new Set([
  'citado',
  'acudio_cita',
  'convertido',
  'descartado',
]);
const LEAD_CONTACT_CHANNELS = new Set(['llamada', 'whatsapp', 'email', 'dm', 'otro']);
const LEAD_NOTICE_RESOLUTIONS = new Set([
  'appointment_scheduled',
  'information_sent',
  'no_answer',
  'close_notice',
]);

const SIGNATURE_HEADER = 'x-cc-signature';
const SIGNATURE_HEADER_SHA = 'x-cc-signature-sha256';
const EVENT_ID_HEADER = 'x-cc-event-id';
const parseInteger = parseIntakeId;
const withRuntimeTransitionHmacs = async (config) => {
  if (!config) return null;
  const value = config.get ? config.get({ plain: true }) : config;
  const candidates = await require('../services/webIntakeRuntimeReconciliation.service')
    .authenticationCandidatesForConfig(value, { models: db });
  return { ...value, runtime_transition_candidates: candidates };
};
const requireIntakeConfigScopeAccess = async (req, res, { clinicId = null, groupId = null, access = 'read' } = {}) => {
  const userId = Number.parseInt(String(req.userData?.userId || ''), 10);
  let clinicIds = [];

  if (clinicId !== null) {
    clinicIds.push(clinicId);
  }
  if (groupId !== null) {
    const rows = await Clinica.findAll({
      where: { grupoClinicaId: groupId },
      attributes: ['id_clinica'],
      raw: true,
    });
    clinicIds.push(...rows.map((row) => row.id_clinica).filter(Boolean));
  }

  const allowed = await hasMarketingClinicScopeAccess({ userId, clinicIds, access });
  if (allowed) return true;
  res.status(403).json({ success: false, error: 'scope_forbidden' });
  return false;
};

const requireLeadAutomationClinicAccess = async (req, res, clinicId) => {
  const actorId = parseInteger(req.userData?.userId);
  if (isGlobalAdmin(actorId)) return true;
  const allowed = actorId !== null && await canUserAccessFeature({
    actorId,
    featureKey: 'leads.manage',
    clinicId,
  }).catch(() => false);
  if (allowed) return true;
  res.status(403).json({ success: false, error: 'lead_manage_forbidden' });
  return false;
};

const resolveIntakeCandidateClinicIds = async ({ clinicId = null, groupId = null } = {}) => {
  if (groupId !== null) {
    const rows = await Clinica.findAll({
      where: { grupoClinicaId: groupId },
      attributes: ['id_clinica'],
      raw: true,
    });
    return rows.map((row) => row.id_clinica).filter(Boolean);
  }

  if (clinicId === null) return [];
  const clinic = await Clinica.findOne({
    where: { id_clinica: clinicId },
    attributes: ['id_clinica', 'grupoClinicaId'],
    raw: true,
  });
  if (!clinic?.grupoClinicaId) return [clinicId];

  const rows = await Clinica.findAll({
    where: { grupoClinicaId: clinic.grupoClinicaId },
    attributes: ['id_clinica'],
    raw: true,
  });
  return rows.map((row) => row.id_clinica).filter(Boolean);
};
const countMojibakeMarkers = (value) => {
  if (!value || typeof value !== 'string') return 0;
  const matches = value.match(/Ã.|Â.|â[\u0080-\u00BF]|�/g);
  return matches ? matches.length : 0;
};
const repairLikelyMojibake = (value) => {
  if (!value || typeof value !== 'string') return value;
  if (!/[ÃÂâ�]/.test(value)) return value;

  try {
    const repaired = Buffer.from(value, 'latin1').toString('utf8');
    if (!repaired) return value;
    return countMojibakeMarkers(repaired) < countMojibakeMarkers(value)
      ? repaired.normalize('NFC')
      : value;
  } catch (_error) {
    return value;
  }
};
const cleanString = (value) => {
  if (value === undefined || value === null) return null;
  const normalized = repairLikelyMojibake(String(value)).trim();
  return normalized || null;
};
const truncateString = (value, maxLength) => {
  const normalized = cleanString(value);
  if (!normalized) return null;
  return normalized.length > maxLength ? normalized.slice(0, maxLength) : normalized;
};
const normalizeLeadContactChannel = (value, fallback = 'llamada') => {
  const normalized = String(value || '').trim().toLowerCase();
  if (LEAD_CONTACT_CHANNELS.has(normalized)) return normalized;
  return LEAD_CONTACT_CHANNELS.has(fallback) ? fallback : 'llamada';
};
const inferLeadContactChannel = (motivo, explicitChannel = null) => {
  const motive = String(motivo || '').trim().toLowerCase();
  const fallback = motive.startsWith('whatsapp') ? 'whatsapp' : 'llamada';
  return normalizeLeadContactChannel(explicitChannel, fallback);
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
// Acepta IDs separados por coma (ej: "36,37,38") y también "all" (=> null, sin filtro).
const parseIntegerList = (value) => {
  if (value === undefined || value === null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (raw.toLowerCase() === 'all') return null;
  const parts = raw.split(',').map(p => p.trim()).filter(Boolean);
  const ids = [];
  for (const part of parts) {
    const n = parseInteger(part);
    if (n !== null) ids.push(n);
  }
  const unique = Array.from(new Set(ids));
  return unique.length ? unique : null;
};
const coalesce = (...values) => values.find(v => v !== undefined && v !== null);

const buildIdWhere = (field, ids) => {
  const normalizedIds = Array.from(new Set((Array.isArray(ids) ? ids : [ids])
    .map((value) => parseInteger(value))
    .filter((value) => value !== null)));
  if (!normalizedIds.length) return null;
  return {
    [field]: normalizedIds.length === 1 ? normalizedIds[0] : { [Op.in]: normalizedIds },
  };
};

const appendAndWhere = (where, condition) => {
  if (!condition) return;
  where[Op.and] = [...(where[Op.and] || []), condition];
};

const findClinicIdsByGroup = async (groupId) => {
  const parsedGroupId = parseInteger(groupId);
  if (parsedGroupId === null) return [];
  const rows = await Clinica.findAll({
    where: { grupoClinicaId: parsedGroupId },
    attributes: ['id_clinica'],
    raw: true,
  });
  return rows.map((row) => parseInteger(row.id_clinica)).filter((value) => value !== null);
};

const findAllClinicIds = async () => {
  const rows = await Clinica.findAll({
    attributes: ['id_clinica'],
    raw: true,
  });
  return rows.map((row) => parseInteger(row.id_clinica)).filter((value) => value !== null);
};

const findGroupIdsForClinics = async (clinicIds) => {
  const normalizedClinicIds = Array.from(new Set((Array.isArray(clinicIds) ? clinicIds : [clinicIds])
    .map((value) => parseInteger(value))
    .filter((value) => value !== null)));
  if (!normalizedClinicIds.length) return [];
  const rows = await Clinica.findAll({
    where: { id_clinica: { [Op.in]: normalizedClinicIds } },
    attributes: ['grupoClinicaId'],
    raw: true,
  });
  return Array.from(new Set(rows
    .map((row) => parseInteger(row.grupoClinicaId))
    .filter((value) => value !== null)));
};

const hasFullGroupMarketingAccess = async (userId, groupId, knownClinicIds = null) => {
  const normalizedUserId = parseInteger(userId);
  const normalizedGroupId = parseInteger(groupId);
  if (normalizedUserId === null || normalizedGroupId === null) return false;
  const groupClinicIds = Array.isArray(knownClinicIds)
    ? Array.from(new Set(knownClinicIds.map((value) => parseInteger(value)).filter((value) => value !== null)))
    : await findClinicIdsByGroup(normalizedGroupId);
  if (!groupClinicIds.length) return false;
  return hasMarketingClinicScopeAccess({
    userId: normalizedUserId,
    clinicIds: groupClinicIds,
    access: 'read',
  });
};

const resolveLeadScopeFilter = async (query = {}, userId = null) => {
  const normalizedUserId = parseInteger(userId);
  const clinicIdRaw = coalesce(query.clinicId, query.clinica_id);
  const groupIdRaw = coalesce(query.groupId, query.grupo_clinica_id);
  const clinicIdsParsed = parseIntegerList(clinicIdRaw);
  const groupIdParsed = String(groupIdRaw || '').trim().toLowerCase() === 'all'
    ? null
    : parseInteger(groupIdRaw);

  let requestedClinicIds = clinicIdsParsed;
  if (requestedClinicIds === null && groupIdParsed !== null) {
    requestedClinicIds = await findClinicIdsByGroup(groupIdParsed);
  }

  const includeGroupLevel = clinicIdsParsed === null;
  if (isGlobalAdmin(normalizedUserId)) {
    if (requestedClinicIds !== null) {
      return {
        clinicIds: requestedClinicIds,
        groupIds: groupIdParsed !== null && includeGroupLevel ? [groupIdParsed] : [],
      };
    }
    return null;
  }

  const targetClinicIds = requestedClinicIds !== null ? requestedClinicIds : await findAllClinicIds();
  const clinicIds = await getAccessibleLeadClinicIds({
    userId: normalizedUserId,
    clinicIds: targetClinicIds,
    access: 'read',
  });
  const candidateGroupIds = includeGroupLevel
    ? (groupIdParsed !== null ? [groupIdParsed] : await findGroupIdsForClinics(clinicIds))
    : [];
  const groupIds = [];
  for (const candidateGroupId of candidateGroupIds) {
    const knownGroupClinicIds = groupIdParsed === candidateGroupId ? targetClinicIds : null;
    if (await hasFullGroupMarketingAccess(normalizedUserId, candidateGroupId, knownGroupClinicIds)) {
      groupIds.push(candidateGroupId);
    }
  }

  return { clinicIds, groupIds };
};

const getAccessibleLeadClinicIds = async ({ userId, clinicIds, access = 'read' } = {}) => {
  const normalizedClinicIds = Array.from(new Set((Array.isArray(clinicIds) ? clinicIds : [clinicIds])
    .map((clinicId) => parseInteger(clinicId))
    .filter((clinicId) => clinicId !== null)));
  if (!normalizedClinicIds.length) return [];

  const [marketingClinicIds, policyClinicIds] = await Promise.all([
    getAccessibleMarketingClinicIds({ userId, clinicIds: normalizedClinicIds, access }),
    getAccessibleClinicIdsForFeature({
      actorId: userId,
      featureKey: access === 'write' ? 'leads.manage' : 'leads.sensitive.view',
      clinicIds: normalizedClinicIds,
    }),
  ]);
  const allowed = new Set([...marketingClinicIds, ...policyClinicIds].map(Number));
  return normalizedClinicIds.filter((clinicId) => allowed.has(Number(clinicId)));
};

const applyLeadScopeWhere = async (where, query = {}, userId = null) => {
  const scope = await resolveLeadScopeFilter(query, userId);
  if (scope === null) return;

  const scopeConditions = [];
  const clinicWhere = buildIdWhere('clinica_id', scope.clinicIds);
  if (clinicWhere) scopeConditions.push(clinicWhere);

  const groupWhere = buildIdWhere('grupo_clinica_id', scope.groupIds);
  if (groupWhere) {
    scopeConditions.push({
      clinica_id: null,
      ...groupWhere,
    });
  }

  if (!scopeConditions.length) {
    appendAndWhere(where, { clinica_id: 0 });
    return;
  }

  appendAndWhere(where, scopeConditions.length === 1 ? scopeConditions[0] : { [Op.or]: scopeConditions });
};

const ensureLeadScopeAccess = async (req, res, lead) => {
  const normalizedUserId = parseInteger(req.userData?.userId);
  if (isGlobalAdmin(normalizedUserId)) return true;

  const clinicId = parseInteger(lead?.clinica_id);
  if (clinicId !== null) {
    const allowedClinicIds = await getAccessibleLeadClinicIds({
      userId: normalizedUserId,
      clinicIds: [clinicId],
      access: 'read',
    });
    if (allowedClinicIds.length) return true;
  }

  const groupId = parseInteger(lead?.grupo_clinica_id);
  if (clinicId === null && groupId !== null) {
    const groupClinicIds = await findClinicIdsByGroup(groupId);
    if (await hasFullGroupMarketingAccess(normalizedUserId, groupId, groupClinicIds)) return true;
  }

  res.status(403).json({ success: false, error: 'lead_scope_forbidden' });
  return false;
};

const leadClinicIds = async (lead) => {
  const clinicId = parseInteger(lead?.clinica_id);
  if (clinicId !== null) return [clinicId];
  const groupId = parseInteger(lead?.grupo_clinica_id);
  return groupId !== null ? findClinicIdsByGroup(groupId) : [];
};

const canAccessLeadFeature = async (req, lead, featureKey) => {
  const actorId = parseInteger(req.userData?.userId);
  if (isGlobalAdmin(actorId)) return true;
  if (actorId === null) return false;
  const clinicIds = await leadClinicIds(lead);
  if (!clinicIds.length) return false;
  const decisions = await Promise.all(clinicIds.map((clinicId) => canUserAccessFeature({
    actorId,
    featureKey,
    clinicId,
  }).catch(() => false)));
  return parseInteger(lead?.clinica_id) === null
    ? decisions.every(Boolean)
    : decisions.some(Boolean);
};

const ensureLeadFeatureAccess = async (req, res, lead, featureKey) => {
  if (!(await ensureLeadScopeAccess(req, res, lead))) return false;
  const allowed = await canAccessLeadFeature(req, lead, featureKey);
  const canSeeSensitiveData = featureKey !== 'leads.manage'
    || await canAccessLeadFeature(req, lead, 'leads.sensitive.view');
  if (allowed && canSeeSensitiveData) return true;
  res.status(403).json({
    success: false,
    error: featureKey === 'leads.manage' ? 'lead_manage_forbidden' : 'lead_sensitive_forbidden',
  });
  return false;
};

const leadPrivacySuffix = (lead) => crypto
  .createHash('sha256')
  .update(`lead:${lead?.id || 'unknown'}`)
  .digest('hex')
  .slice(0, 6)
  .toUpperCase();

const compactPrivacyObject = (value) => Object.fromEntries(
  Object.entries(value).filter(([, fieldValue]) => fieldValue !== undefined),
);

const sanitizeLeadClinic = (clinic) => {
  if (!clinic || typeof clinic !== 'object') return null;
  return compactPrivacyObject({
    id_clinica: parseInteger(clinic.id_clinica),
    nombre_clinica: clinic.nombre_clinica || null,
  });
};

const sanitizeLeadGroup = (group) => {
  if (!group || typeof group !== 'object') return null;
  return compactPrivacyObject({
    id_grupo: parseInteger(group.id_grupo),
    nombre_grupo: group.nombre_grupo || null,
  });
};

const sanitizeLeadCampaign = (campaign) => {
  if (!campaign || typeof campaign !== 'object') return null;
  return compactPrivacyObject({
    id: parseInteger(campaign.id),
    nombre: campaign.nombre || null,
    campaign_id: campaign.campaign_id || null,
  });
};

const sanitizeLeadMarketingCampaign = (campaign) => {
  if (!campaign || typeof campaign !== 'object') return null;
  return compactPrivacyObject({
    provider: campaign.provider || null,
    customer_id: campaign.customer_id || null,
    external_id: campaign.external_id || null,
    name: campaign.name || null,
    resolution: campaign.resolution || null,
    ...(campaign.provider === 'meta_ads' ? {
      adset_id: cleanString(campaign.adset_id) || null,
      adset_name: cleanString(campaign.adset_name) || null,
      ad_id: cleanString(campaign.ad_id) || null,
      ad_name: cleanString(campaign.ad_name) || null,
      page_id: cleanString(campaign.page_id) || null,
      form_id: cleanString(campaign.form_id) || null,
    } : {}),
  });
};

const sanitizeLeadMetaForm = (form) => {
  if (!form || form.provider !== 'meta' || !/^[1-9][0-9]{0,29}$/.test(form.page_id || '')
    || !/^[1-9][0-9]{0,29}$/.test(form.form_id || '') || typeof form.organic !== 'boolean') return null;
  return { provider: 'meta', page_id: form.page_id, form_id: form.form_id,
    name: cleanString(form.name) || null, organic: form.organic };
};

const sanitizeLeadSourceTrace = (trace) => {
  if (!trace || typeof trace !== 'object' || Array.isArray(trace)) return null;
  const utm = trace.utm && typeof trace.utm === 'object' && !Array.isArray(trace.utm)
    ? compactPrivacyObject({
        source: trace.utm.source || null,
        medium: trace.utm.medium || null,
        campaign: trace.utm.campaign || null,
      })
    : null;
  return compactPrivacyObject({
    source: trace.source || null,
    channel: trace.channel || null,
    utm,
  });
};

const redactLeadForPrivacy = (lead) => {
  const plain = toPlain(lead) || {};
  return compactPrivacyObject({
    id: parseInteger(plain.id),
    clinica_id: parseInteger(plain.clinica_id),
    grupo_clinica_id: parseInteger(plain.grupo_clinica_id),
    campana_id: parseInteger(plain.campana_id),
    clinica: sanitizeLeadClinic(plain.clinica),
    grupoClinica: sanitizeLeadGroup(plain.grupoClinica),
    campana: sanitizeLeadCampaign(plain.campana),
    channel: CHANNELS.has(plain.channel) ? plain.channel : null,
    source: SOURCES.has(plain.source) ? plain.source : null,
    contact_method: plain.contact_method || null,
    marketing_origin: plain.marketing_origin || null,
    marketing_campaign: sanitizeLeadMarketingCampaign(plain.marketing_campaign),
    ...(plain.meta_form ? { meta_form: sanitizeLeadMetaForm(plain.meta_form) } : {}),
    clinic_match_source: plain.clinic_match_source || null,
    utm_source: plain.utm_source || null,
    utm_medium: plain.utm_medium || null,
    utm_campaign: plain.utm_campaign || null,
    google_ads_customer_id: plain.google_ads_customer_id || null,
    google_ads_campaign_id: plain.google_ads_campaign_id || null,
    status_lead: STATUSES.has(plain.status_lead) ? plain.status_lead : null,
    created_at: plain.created_at || null,
    updated_at: plain.updated_at || null,
    archived_at: plain.archived_at || null,
    nombre: 'Lead',
    apellidos: `#${leadPrivacySuffix(plain)}`,
    privacy_redacted: true,
    privacy_access: 'attribution_only',
    source_trace: sanitizeLeadSourceTrace(plain.source_trace),
    patient_match: null,
    es_paciente: false,
    linked_appointment: null,
    recent_appointment: null,
    formSubmissionEvents: [],
    historial_contactos: [],
    conversation_id: null,
    pending_whatsapp_reply_count: 0,
    pending_automation_attention: false,
  });
};

const protectLeadRowsForRequest = async (req, rows = []) => {
  const enriched = await require('../services/leadPatientAttention.service').enrich(rows, { actorId: req.userData?.userId });
  const visible = await Promise.all(enriched.map(async lead => await canAccessLeadFeature(req, lead, 'leads.sensitive.view')
    ? toPlain(lead) : redactLeadForPrivacy(lead)));
  const scoped = await require('../services/leadGroupBooking.service').protectLinkedAppointments(visible, req.userData?.userId);
  return require('../services/leadPatientNameProjection.service').fillExistingPatientNames(scoped, {
    canSeePatientDetails: clinicId => canAccessLeadFeature(req, { clinica_id: clinicId }, 'patients.sensitive.view'),
    loadPatients: ids => Paciente.findAll({
      where: { id_paciente: { [Op.in]: ids } },
      attributes: ['id_paciente', 'clinica_id', 'telefono_movil', 'nombre', 'apellidos'],
      include: [{ model: PacienteClinica, as: 'clinicasVinculadas', attributes: ['clinica_id'] }],
    }),
  });
};

const canSearchSensitiveLeadFields = async (query, userId) => {
  const actorId = parseInteger(userId);
  if (isGlobalAdmin(actorId)) return true;
  if (actorId === null) return false;
  const scope = await resolveLeadScopeFilter(query, actorId);
  const clinicIds = Array.isArray(scope?.clinicIds) ? scope.clinicIds : [];
  if (!clinicIds.length) return false;
  const decisions = await Promise.all(clinicIds.map((clinicId) => canUserAccessFeature({
    actorId,
    featureKey: 'leads.sensitive.view',
    clinicId,
  }).catch(() => false)));
  return decisions.every(Boolean);
};

const buildLeadSearchConditions = (search, {
  canSearchSensitive = false,
  includeCampaignRelation = false,
} = {}) => {
  const rawTerm = String(search || '').trim();
  if (!rawTerm) return [];
  const term = `%${rawTerm}%`;
  const conditions = [];

  if (canSearchSensitive) {
    conditions.push(
      { nombre: { [Op.like]: term } },
      { email: { [Op.like]: term } },
      { telefono: { [Op.like]: term } },
      { source_detail: { [Op.like]: term } },
      { page_url: { [Op.like]: term } },
      { landing_url: { [Op.like]: term } },
    );
  }

  conditions.push({ utm_campaign: { [Op.like]: term } });
  if (includeCampaignRelation) {
    // Sequelize does not map nested $alias.attribute$ paths to the physical field name.
    conditions.push({ '$campana.nombre_campana$': { [Op.like]: term } });
  }

  const normalizedSource = rawTerm.toLowerCase();
  if (SOURCES.has(normalizedSource)) {
    conditions.push({ source: normalizedSource });
  }

  return conditions;
};

const buildLeadStatsWhereFromRequest = async (
  req,
  {
    clinicIdRaw = null,
    groupIdRaw = null,
    scopeCondition = null,
    includeSearch = true,
    forceCreatedAtRange = null,
  } = {},
) => {
  const {
    clinicId,
    groupId,
    campanaId,
    channel,
    source,
    search,
    startDate,
    endDate,
  } = req.query || {};

  const where = {};
  const includeArchived = ['1', 'true', 'yes'].includes(
    String(req.query?.includeArchived || req.query?.include_archived || '').toLowerCase(),
  );
  if (!includeArchived) where.archived_at = null;

  const effectiveClinicIdRaw = clinicIdRaw || clinicId || req.query?.clinica_id;
  const effectiveGroupIdRaw = groupIdRaw || groupId || req.query?.grupo_clinica_id;
  const campanaIdParsed = parseInteger(campanaId || req.query?.campana_id);

  if (scopeCondition) {
    appendAndWhere(where, scopeCondition);
  } else {
    await applyLeadScopeWhere(
      where,
      { ...req.query, clinicId: effectiveClinicIdRaw, groupId: effectiveGroupIdRaw },
      req.userData?.userId,
    );
  }

  if (campanaIdParsed !== null) where.campana_id = campanaIdParsed;
  if (channel && CHANNELS.has(channel)) where.channel = channel;
  if (source && (SOURCES.has(source) || DERIVED_MARKETING_ORIGINS.has(source))) {
    const originWhere = buildMarketingOriginWhere(source, Op);
    if (originWhere) where[Op.and] = [...(where[Op.and] || []), originWhere];
  }

  if (forceCreatedAtRange) {
    where.created_at = forceCreatedAtRange;
  } else if (startDate || endDate) {
    where.created_at = {};
    if (startDate) where.created_at[Op.gte] = new Date(startDate);
    if (endDate) where.created_at[Op.lte] = new Date(endDate);
  }

  if (includeSearch && search) {
    const canSearchSensitive = await canSearchSensitiveLeadFields(
      { ...req.query, clinicId: effectiveClinicIdRaw, groupId: effectiveGroupIdRaw },
      req.userData?.userId,
    );
    const searchConditions = buildLeadSearchConditions(search, { canSearchSensitive });
    if (searchConditions.length) where[Op.or] = searchConditions;
  }

  return where;
};

const isValidDate = (date) => date instanceof Date && Number.isFinite(date.getTime());

const toFiniteDate = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return isValidDate(date) ? date : null;
};

const isFiniteNumberValue = (value) => (
  value !== null
  && value !== undefined
  && value !== ''
  && Number.isFinite(Number(value))
);

const roundOne = (value) => (
  isFiniteNumberValue(value) ? Math.round(Number(value) * 10) / 10 : null
);

const average = (values) => {
  const numeric = (values || []).filter(isFiniteNumberValue);
  if (!numeric.length) return null;
  return numeric.reduce((sum, value) => sum + Number(value), 0) / numeric.length;
};

const median = (values) => {
  const numeric = (values || [])
    .filter(isFiniteNumberValue)
    .map(Number)
    .sort((a, b) => a - b);
  if (!numeric.length) return null;
  const middle = Math.floor(numeric.length / 2);
  return numeric.length % 2
    ? numeric[middle]
    : (numeric[middle - 1] + numeric[middle]) / 2;
};

const percent = (part, total) => {
  const numerator = Number(part || 0);
  const denominator = Number(total || 0);
  if (!denominator) return null;
  return roundOne((numerator / denominator) * 100);
};

const localPartsForCompetition = (date, timeZone) => {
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
  parts.forEach((part) => {
    if (part.type !== 'literal') bag[part.type] = Number(part.value);
  });
  if (bag.hour === 24) bag.hour = 0;
  return bag;
};

const localDateForCompetition = (date, timeZone) => {
  const parts = localPartsForCompetition(date, timeZone);
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
};

const addLocalDateDaysForCompetition = (dateValue, days) => {
  const match = String(dateValue || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + Number(days || 0)));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
};

const isoWeekdayForCompetition = (dateValue) => {
  const match = String(dateValue || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const day = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).getUTCDay();
  return day === 0 ? 7 : day;
};

const normalizeCompetitionScheduleRows = (rows = []) => (Array.isArray(rows) ? rows : [])
  .map((row) => row?.get ? row.get({ plain: true }) : row)
  .filter((row) => row && (row.activo === undefined || row.activo === true || row.activo === 1))
  .map((row) => ({
    weekday: Number(row.dia_semana) === 0 ? 7 : Number(row.dia_semana),
    start: cleanString(row.hora_inicio),
    end: cleanString(row.hora_fin),
  }))
  .filter((row) => Number.isInteger(row.weekday)
    && row.weekday >= 1
    && row.weekday <= 7
    && /^\d{2}:\d{2}$/.test(row.start)
    && /^\d{2}:\d{2}$/.test(row.end)
    && row.start < row.end)
  .sort((a, b) => a.weekday - b.weekday || a.start.localeCompare(b.start));

const businessMinutesBetweenForCompetition = (startValue, endValue, clinicRuntime) => {
  const start = toFiniteDate(startValue);
  const end = toFiniteDate(endValue);
  if (!start || !end || end <= start) return 0;

  const schedule = Array.isArray(clinicRuntime?.schedule) ? clinicRuntime.schedule : [];
  if (!schedule.length) {
    return Math.max(0, Math.round((end.getTime() - start.getTime()) / 60000));
  }

  const timeZone = clinicRuntime?.timeZone || 'Europe/Madrid';
  let currentDate = localDateForCompetition(start, timeZone);
  const finalDate = localDateForCompetition(end, timeZone);
  let guard = 0;
  let totalMs = 0;

  while (currentDate && guard < 90) {
    const weekday = isoWeekdayForCompetition(currentDate);
    const intervals = schedule.filter((row) => row.weekday === weekday);
    for (const interval of intervals) {
      const windowStart = localDateTimeToUtc(currentDate, interval.start, timeZone);
      const windowEnd = localDateTimeToUtc(currentDate, interval.end, timeZone);
      if (!windowStart || !windowEnd || windowEnd <= windowStart) continue;
      const overlapStart = Math.max(start.getTime(), windowStart.getTime());
      const overlapEnd = Math.min(end.getTime(), windowEnd.getTime());
      if (overlapEnd > overlapStart) totalMs += overlapEnd - overlapStart;
    }

    if (currentDate === finalDate) break;
    currentDate = addLocalDateDaysForCompetition(currentDate, 1);
    guard += 1;
  }

  return Math.max(0, Math.round(totalMs / 60000));
};

const parseJsonArrayForCompetition = (value) => {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_error) {
    return [];
  }
};

const firstHumanContactFromHistory = (lead) => {
  const createdAt = toFiniteDate(lead?.created_at);
  const rows = parseJsonArrayForCompetition(lead?.historial_contactos);
  const candidates = rows
    .filter((row) => row && row.usuario_id !== null && row.usuario_id !== undefined)
    .filter((row) => !String(row.motivo || '').startsWith('lead_auto_reply'))
    .map((row) => toFiniteDate(row.fecha))
    .filter((date) => date && (!createdAt || date >= createdAt));
  if (!candidates.length) return null;
  return candidates.sort((a, b) => a.getTime() - b.getTime())[0];
};

const firstLeadAutoReplyAt = (lead) => {
  const createdAt = toFiniteDate(lead?.created_at);
  const rows = parseJsonArrayForCompetition(lead?.historial_contactos);
  const candidates = rows
    .filter((row) => row && String(row?.motivo || '').toLowerCase().startsWith('lead_auto_reply'))
    .map((row) => toFiniteDate(row.fecha))
    .filter((date) => date && (!createdAt || date >= createdAt));
  if (!candidates.length) return null;
  return candidates.sort((a, b) => a.getTime() - b.getTime())[0];
};

const appendLeadCompetitionDate = (map, leadId, value) => {
  const safeLeadId = parseInteger(leadId);
  const date = toFiniteDate(value);
  if (safeLeadId === null || !date) return;
  const list = map.get(safeLeadId) || [];
  list.push(date);
  map.set(safeLeadId, list);
};

const sortedLeadCompetitionDates = (map, leadId) => (
  (map.get(parseInteger(leadId)) || [])
    .map((value) => toFiniteDate(value))
    .filter(Boolean)
    .sort((a, b) => a.getTime() - b.getTime())
);

const firstLeadCompetitionDate = (map, leadId) => sortedLeadCompetitionDates(map, leadId)[0] || null;

const firstLeadCompetitionDateAtOrAfter = (map, leadId, referenceValue) => {
  const reference = toFiniteDate(referenceValue);
  if (!reference) return null;
  return sortedLeadCompetitionDates(map, leadId)
    .find((date) => date >= reference) || null;
};

const earliestLeadCompetitionDate = (...values) => (
  values
    .map((value) => toFiniteDate(value))
    .filter(Boolean)
    .sort((a, b) => a.getTime() - b.getTime())[0] || null
);

const leadStateChangedAfterForCompetition = (lead, referenceValue, appointmentCreatedAt = null) => {
  const reference = toFiniteDate(referenceValue);
  if (!reference) return null;
  const status = String(cleanString(lead?.status_lead) || '').toLowerCase();
  const candidates = [];
  const callOutcomeAt = toFiniteDate(lead?.call_outcome_at);
  if (callOutcomeAt && callOutcomeAt >= reference) candidates.push(callOutcomeAt);
  const appointmentAt = toFiniteDate(appointmentCreatedAt);
  if (appointmentAt && appointmentAt >= reference) candidates.push(appointmentAt);
  const updatedAt = toFiniteDate(lead?.updated_at);
  if (updatedAt && updatedAt >= reference && status !== 'nuevo') {
    candidates.push(updatedAt);
  }
  return earliestLeadCompetitionDate(...candidates);
};

const getLeadCompetitionMessageDate = (message) => (
  toFiniteDate(message?.sent_at)
  || toFiniteDate(message?.createdAt)
  || toFiniteDate(message?.created_at)
);

const getLeadCompetitionMessageMetadata = (message) => {
  const metadata = message?.metadata;
  if (!metadata) return {};
  if (typeof metadata === 'object') return metadata;
  if (typeof metadata !== 'string') return {};
  try {
    const parsed = JSON.parse(metadata);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_error) {
    return {};
  }
};

const isAutomatedLeadCompetitionOutboundMessage = (message) => {
  const metadata = getLeadCompetitionMessageMetadata(message);
  const source = String(cleanString(metadata.source) || '').toLowerCase();
  const origin = String(cleanString(metadata.origin) || '').toLowerCase();
  const sourceEvent = String(cleanString(metadata.source_event || metadata?.coexistence?.source_event) || '').toLowerCase();
  const kind = String(cleanString(metadata.kind || metadata?.coexistence?.kind) || '').toLowerCase();
  const rawType = String(cleanString(metadata.raw_type) || '').toLowerCase();
  if (cleanString(message?.automation_delivery_key)) return true;
  if (source.includes('automation') || origin.includes('automation')) return true;
  if (metadata.execution_id || metadata.node_id || metadata.flow_execution_id) return true;
  if (sourceEvent.includes('automation') || sourceEvent.includes('auto_reply')) return true;
  if (sourceEvent.includes('away') || sourceEvent.includes('greeting')) return true;
  if (kind.includes('automation') || kind.includes('auto_reply')) return true;
  if (rawType.includes('auto_reply') || rawType.includes('away') || rawType.includes('greeting')) return true;
  return false;
};

const resolveHumanFirstContactAt = (lead, firstAttemptAt, linkedAppointmentCreatedAt = null, extraCandidates = []) => {
  const createdAt = toFiniteDate(lead?.created_at);
  const candidates = [
    toFiniteDate(firstAttemptAt),
    firstHumanContactFromHistory(lead),
    toFiniteDate(linkedAppointmentCreatedAt),
    ...extraCandidates.map((value) => toFiniteDate(value)),
  ];

  const callOutcome = String(cleanString(lead?.call_outcome) || '').toLowerCase();
  if (['citado', 'informacion'].includes(callOutcome)) {
    candidates.push(toFiniteDate(lead?.call_outcome_at));
  }

  if (Number(lead?.num_contactos || 0) > 0) {
    const history = parseJsonArrayForCompetition(lead?.historial_contactos);
    const onlyAutoReply = history.length > 0 && history.every((row) => String(row?.motivo || '').startsWith('lead_auto_reply'));
    if (!onlyAutoReply) candidates.push(toFiniteDate(lead?.ultimo_contacto));
  }

  const valid = candidates
    .filter((date) => date && (!createdAt || date >= createdAt))
    .sort((a, b) => a.getTime() - b.getTime());
  return valid[0] || null;
};

const activeLeadStatusesForCompetition = new Set(['nuevo', 'contactado', 'esperando_info', 'info_recibida', 'cualificado']);
const appointmentConvertedStatusesForCompetition = new Set(['citado', 'acudio_cita', 'convertido']);

const resolveLeadCompetitionScope = async (req, { clinicIdRaw = null, groupIdRaw = null } = {}) => {
  const actorId = parseInteger(req.userData?.userId);
  const requestedClinicIds = parseIntegerList(clinicIdRaw || req.query?.clinicId || req.query?.clinica_id);
  const selectedClinicId = requestedClinicIds && requestedClinicIds.length === 1 ? requestedClinicIds[0] : null;
  let groupId = parseInteger(groupIdRaw || req.query?.groupId || req.query?.grupo_clinica_id);

  if (groupId === null && requestedClinicIds && requestedClinicIds.length) {
    const rows = await Clinica.findAll({
      where: { id_clinica: { [Op.in]: requestedClinicIds } },
      attributes: ['grupoClinicaId'],
      raw: true,
    });
    const groupIds = Array.from(new Set(rows
      .map((row) => parseInteger(row.grupoClinicaId))
      .filter((value) => value !== null)));
    if (groupIds.length === 1) groupId = groupIds[0];
  }

  if (groupId === null && selectedClinicId !== null) {
    const clinic = await Clinica.findByPk(selectedClinicId, {
      attributes: ['id_clinica', 'grupoClinicaId'],
      raw: true,
    });
    groupId = parseInteger(clinic?.grupoClinicaId);
  }

  if (groupId === null) {
    return { ready: false, reason: 'group_scope_required' };
  }

  const group = await GrupoClinica.findByPk(groupId, {
    attributes: ['id_grupo', 'nombre_grupo'],
    raw: true,
  });

  const groupClinicRows = await Clinica.findAll({
    where: { grupoClinicaId: groupId },
    attributes: ['id_clinica', 'nombre_clinica', 'configuracion'],
    raw: true,
  });
  const groupClinicIds = groupClinicRows
    .map((row) => parseInteger(row.id_clinica))
    .filter((value) => value !== null);

  if (!groupClinicIds.length) {
    return { ready: false, reason: 'group_without_clinics', groupId, groupName: group?.nombre_grupo || null };
  }

  const globalAdmin = isGlobalAdmin(actorId);
  let directlyAccessibleClinicIds = groupClinicIds;
  let manageableClinicIds = groupClinicIds;
  if (!globalAdmin) {
    directlyAccessibleClinicIds = await getAccessibleLeadClinicIds({
      userId: actorId,
      clinicIds: groupClinicIds,
      access: 'read',
    });
    const featureClinicIds = selectedClinicId !== null
      ? [selectedClinicId]
      : directlyAccessibleClinicIds;
    const featureDecisions = await Promise.all(featureClinicIds.map(async (clinicId) => ({
      clinicId,
      allowed: await canUserAccessFeature({
        actorId,
        featureKey: 'leads.manage',
        clinicId,
      }).catch(() => false),
    })));
    manageableClinicIds = featureDecisions
      .filter((decision) => decision.allowed)
      .map((decision) => decision.clinicId);
  }

  const peerScope = resolveLeadCompetitionPeerScope({
    groupClinicIds,
    directlyAccessibleClinicIds,
    manageableClinicIds,
    selectedClinicId,
    globalAdmin,
  });
  if (!peerScope.ready) {
    return {
      ready: false,
      reason: peerScope.reason,
      groupId,
      groupName: group?.nombre_grupo || null,
      selectedClinicId,
      clinicIds: peerScope.clinicIds,
    };
  }

  return {
    ready: true,
    scope: 'group',
    groupId,
    groupName: group?.nombre_grupo || null,
    selectedClinicId,
    clinicIds: peerScope.clinicIds,
  };
};

const normalizeLeadCompetitionPeriodKey = (value) => (
  Object.prototype.hasOwnProperty.call(LEAD_COMPETITION_PERIODS, cleanString(value) || '')
    ? cleanString(value)
    : '30d'
);

const leadCompetitionPeriodForRequest = (req) => {
  const now = new Date();
  const periodKey = normalizeLeadCompetitionPeriodKey(req.query?.competitionPeriod || req.query?.competition_period);
  const preset = LEAD_COMPETITION_PERIODS[periodKey] || LEAD_COMPETITION_PERIODS['30d'];
  const startDate = toFiniteDate(req.query?.competitionStartDate || req.query?.competition_start_date || req.query?.startDate);
  const endDate = toFiniteDate(req.query?.competitionEndDate || req.query?.competition_end_date || req.query?.endDate);
  const defaulted = !startDate && !endDate;
  const start = startDate || new Date(now.getTime() - (preset.days * 24 * 60 * 60 * 1000));
  const end = endDate || now;
  return {
    key: periodKey,
    start,
    end,
    defaulted,
    bucketCount: preset.buckets,
    label: defaulted ? preset.label : 'Periodo filtrado',
  };
};

const formatLeadCompetitionTrendLabel = (date) => {
  const safeDate = toFiniteDate(date);
  if (!safeDate) return '';
  return `${String(safeDate.getUTCDate()).padStart(2, '0')}/${String(safeDate.getUTCMonth() + 1).padStart(2, '0')}`;
};

const buildLeadCompetitionTrendBuckets = (period) => {
  const start = toFiniteDate(period?.start);
  const end = toFiniteDate(period?.end);
  if (!start || !end || end <= start) return [];
  const bucketCount = Math.max(2, Math.min(12, Number(period.bucketCount || 6)));
  const bucketMs = Math.max(1, Math.ceil((end.getTime() - start.getTime()) / bucketCount));
  return Array.from({ length: bucketCount }, (_, index) => {
    const bucketStart = new Date(start.getTime() + (bucketMs * index));
    const bucketEnd = index === bucketCount - 1
      ? end
      : new Date(Math.min(end.getTime(), start.getTime() + (bucketMs * (index + 1))));
    return {
      start: bucketStart,
      end: bucketEnd,
      label: formatLeadCompetitionTrendLabel(bucketStart),
      leads_total: 0,
      response_minutes: [],
      service_evaluable_count: 0,
      under_target_count: 0,
      open_without_human_response_over_target: 0,
      appointment_converted_count: 0,
    };
  });
};

const findLeadCompetitionTrendBucket = (buckets, createdAt) => {
  const timestamp = toFiniteDate(createdAt)?.getTime();
  if (!Number.isFinite(timestamp) || !Array.isArray(buckets) || !buckets.length) return null;
  return buckets.find((bucket, index) => (
    timestamp >= bucket.start.getTime()
    && (timestamp < bucket.end.getTime() || index === buckets.length - 1)
  )) || null;
};

const updateLeadCompetitionTrendBucket = (bucket, {
  responseMinutes = null,
  serviceEvaluable = false,
  serviceOnTime = false,
  cooled = false,
  appointmentConverted = false,
}) => {
  if (!bucket) return;
  bucket.leads_total += 1;
  if (isFiniteNumberValue(responseMinutes)) {
    bucket.response_minutes.push(responseMinutes);
  }
  if (serviceEvaluable) {
    bucket.service_evaluable_count += 1;
    if (serviceOnTime) bucket.under_target_count += 1;
  }
  if (cooled) {
    bucket.open_without_human_response_over_target += 1;
  }
  if (appointmentConverted) bucket.appointment_converted_count += 1;
};

const compactLeadCompetitionTrendBucket = (bucket) => ({
  label: bucket.label,
  start: bucket.start.toISOString(),
  end: bucket.end.toISOString(),
  leads_total: bucket.leads_total,
  human_contacted: bucket.response_minutes.length,
  avg_response_minutes: roundOne(average(bucket.response_minutes)),
  response_target_rate: percent(bucket.under_target_count, bucket.service_evaluable_count),
  open_without_human_response_over_target: bucket.open_without_human_response_over_target,
  service_evaluable_count: bucket.service_evaluable_count,
  service_action_on_time_count: bucket.under_target_count,
  appointment_converted_count: bucket.appointment_converted_count,
  appointment_conversion_rate: percent(bucket.appointment_converted_count, bucket.leads_total),
});

const compactClinicCompetitionStats = (stat) => {
  const responseMinutes = stat.response_minutes || [];
  const avgResponseMinutes = roundOne(average(responseMinutes));
  return {
    clinic_id: stat.clinic_id,
    clinic_name: stat.clinic_name,
    leads_total: stat.leads_total,
    human_contacted: responseMinutes.length,
    avg_response_minutes: avgResponseMinutes,
    median_response_minutes: roundOne(median(responseMinutes)),
    response_target_rate: percent(stat.under_target_count, stat.service_evaluable_count),
    under_target_count: stat.under_target_count,
    open_without_human_response_over_target: stat.open_without_human_response_over_target,
    service_evaluable_count: stat.service_evaluable_count,
    service_action_on_time_count: stat.under_target_count,
    cooled_reason_breakdown: stat.cooled_reason_breakdown,
    appointment_converted_count: stat.appointment_converted_count,
    appointment_conversion_rate: percent(stat.appointment_converted_count, stat.leads_total),
  };
};

const computeLeadCompetitionStats = async (req, scope) => {
  const period = leadCompetitionPeriodForRequest(req);
  const scopeCondition = { clinica_id: { [Op.in]: scope.clinicIds } };
  const where = await buildLeadStatsWhereFromRequest(req, {
    scopeCondition,
    includeSearch: false,
    forceCreatedAtRange: {
      [Op.gte]: period.start,
      [Op.lte]: period.end,
    },
  });

  const [clinicRows, scheduleRows, leads] = await Promise.all([
    Clinica.findAll({
      where: { id_clinica: { [Op.in]: scope.clinicIds } },
      attributes: ['id_clinica', 'nombre_clinica', 'configuracion'],
      raw: true,
    }),
    ClinicaHorario
      ? ClinicaHorario.findAll({
          where: { clinica_id: { [Op.in]: scope.clinicIds }, activo: true },
          attributes: ['clinica_id', 'dia_semana', 'hora_inicio', 'hora_fin', 'activo'],
          raw: true,
        })
      : Promise.resolve([]),
    LeadIntake.findAll({
      where,
      attributes: [
        'id',
        'clinica_id',
        'telefono',
        'created_at',
        'status_lead',
        'num_contactos',
        'ultimo_contacto',
        'historial_contactos',
        'call_outcome',
        'call_outcome_at',
        'call_outcome_appointment_id',
        'updated_at',
      ],
      raw: true,
    }),
  ]);

  const leadIds = leads.map((lead) => parseInteger(lead.id)).filter((value) => value !== null);
  const humanContactDatesByLead = new Map();
  for (const lead of leads) {
    const leadId = parseInteger(lead.id);
    const createdAt = toFiniteDate(lead.created_at);
    for (const row of parseJsonArrayForCompetition(lead.historial_contactos)) {
      if (!row || row.usuario_id === null || row.usuario_id === undefined) continue;
      if (String(row.motivo || '').toLowerCase().startsWith('lead_auto_reply')) continue;
      const date = toFiniteDate(row.fecha);
      if (date && (!createdAt || date >= createdAt) && date <= period.end) {
        appendLeadCompetitionDate(humanContactDatesByLead, leadId, date);
      }
    }
  }
  const humanAttemptRows = leadIds.length && LeadContactAttempt
    ? await LeadContactAttempt.findAll({
        attributes: ['lead_intake_id', 'created_at'],
        where: {
          lead_intake_id: { [Op.in]: leadIds },
          usuario_id: { [Op.not]: null },
          created_at: { [Op.lte]: period.end },
          [Op.or]: [
            { motivo: null },
            { motivo: { [Op.notLike]: 'lead_auto_reply%' } },
          ],
        },
        order: [['created_at', 'ASC']],
        raw: true,
      })
    : [];
  for (const row of humanAttemptRows) {
    appendLeadCompetitionDate(humanContactDatesByLead, row.lead_intake_id, row.created_at);
  }
  const autoReplyAtByLead = new Map(leads
    .map((lead) => [parseInteger(lead.id), firstLeadAutoReplyAt(lead)])
    .filter(([leadId, date]) => leadId !== null && date));
  const autoReplyAttemptRows = leadIds.length && LeadContactAttempt
    ? await LeadContactAttempt.findAll({
        attributes: [
          'lead_intake_id',
          [db.Sequelize.fn('MIN', db.Sequelize.col('created_at')), 'first_auto_reply_at'],
        ],
        where: {
          lead_intake_id: { [Op.in]: leadIds },
          canal: 'whatsapp',
          motivo: { [Op.like]: 'lead_auto_reply%' },
        },
        group: ['lead_intake_id'],
        raw: true,
      })
    : [];
  for (const row of autoReplyAttemptRows) {
    const leadId = parseInteger(row.lead_intake_id);
    const date = toFiniteDate(row.first_auto_reply_at);
    if (leadId === null || !date) continue;
    const current = toFiniteDate(autoReplyAtByLead.get(leadId));
    if (!current || date < current) autoReplyAtByLead.set(leadId, date);
  }
  const linkedAppointmentIds = leads
    .map((lead) => parseInteger(lead.call_outcome_appointment_id))
    .filter((value) => value !== null);
  const appointmentLookupConditions = [];
  if (leadIds.length) appointmentLookupConditions.push({ lead_intake_id: { [Op.in]: leadIds } });
  if (linkedAppointmentIds.length) appointmentLookupConditions.push({ id_cita: { [Op.in]: linkedAppointmentIds } });
  const linkedAppointmentRows = appointmentLookupConditions.length && CitaPaciente
    ? await CitaPaciente.findAll({
        attributes: ['id_cita', 'lead_intake_id', 'created_at'],
        where: appointmentLookupConditions.length === 1
          ? appointmentLookupConditions[0]
          : { [Op.or]: appointmentLookupConditions },
        raw: true,
      })
    : [];
  const leadIdByAppointmentId = new Map(leads
    .map((lead) => [parseInteger(lead.call_outcome_appointment_id), parseInteger(lead.id)])
    .filter(([appointmentId, leadId]) => appointmentId !== null && leadId !== null));
  const appointmentCreatedByLead = new Map();
  for (const row of linkedAppointmentRows) {
    const directLeadId = parseInteger(row.lead_intake_id);
    const leadId = directLeadId !== null
      ? directLeadId
      : (leadIdByAppointmentId.get(parseInteger(row.id_cita)) ?? null);
    const createdAt = toFiniteDate(row.created_at);
    if (leadId === null || !createdAt) continue;
    const current = toFiniteDate(appointmentCreatedByLead.get(leadId));
    if (!current || createdAt < current) {
      appointmentCreatedByLead.set(leadId, createdAt);
    }
  }

  const leadById = new Map(leads
    .map((lead) => [parseInteger(lead.id), lead])
    .filter(([leadId]) => leadId !== null));
  const leadIdsByClinicPhone = new Map();
  const phoneLookupCandidates = new Set();
  const addLeadPhoneCandidate = (clinicId, phoneCandidate, leadId) => {
    if (clinicId === null || leadId === null || !phoneCandidate) return;
    const key = `${clinicId}:${phoneCandidate}`;
    const list = leadIdsByClinicPhone.get(key) || [];
    if (!list.includes(leadId)) list.push(leadId);
    leadIdsByClinicPhone.set(key, list);
    phoneLookupCandidates.add(phoneCandidate);
  };
  for (const lead of leads) {
    const leadId = parseInteger(lead.id);
    const clinicId = parseInteger(lead.clinica_id);
    for (const candidate of getPhoneLookupCandidates(lead.telefono)) {
      addLeadPhoneCandidate(clinicId, candidate, leadId);
    }
  }
  const conversationLookupConditions = [];
  if (leadIds.length) conversationLookupConditions.push({ lead_id: { [Op.in]: leadIds } });
  if (phoneLookupCandidates.size) {
    conversationLookupConditions.push({
      clinic_id: { [Op.in]: scope.clinicIds },
      contact_id: { [Op.in]: Array.from(phoneLookupCandidates) },
    });
  }
  const conversationRows = conversationLookupConditions.length && Conversation
    ? await Conversation.findAll({
        where: conversationLookupConditions.length === 1
          ? conversationLookupConditions[0]
          : { [Op.or]: conversationLookupConditions },
        attributes: ['id', 'clinic_id', 'lead_id', 'contact_id'],
        raw: true,
      })
    : [];
  const leadIdsByConversation = new Map();
  const addConversationLead = (conversationId, leadId) => {
    if (conversationId === null || leadId === null || !leadById.has(leadId)) return;
    const list = leadIdsByConversation.get(conversationId) || [];
    if (!list.includes(leadId)) list.push(leadId);
    leadIdsByConversation.set(conversationId, list);
  };
  for (const conversation of conversationRows) {
    const conversationId = parseInteger(conversation.id);
    addConversationLead(conversationId, parseInteger(conversation.lead_id));
    const clinicId = parseInteger(conversation.clinic_id);
    for (const candidate of getPhoneLookupCandidates(conversation.contact_id)) {
      const matchedLeadIds = leadIdsByClinicPhone.get(`${clinicId}:${candidate}`) || [];
      for (const leadId of matchedLeadIds) addConversationLead(conversationId, leadId);
    }
  }
  const messageRows = leadIdsByConversation.size && Message
    ? await Message.findAll({
        where: {
          conversation_id: { [Op.in]: Array.from(leadIdsByConversation.keys()) },
          direction: { [Op.in]: ['inbound', 'outbound'] },
          status: { [Op.ne]: 'failed' },
          [Op.or]: [
            { sent_at: { [Op.gte]: period.start, [Op.lte]: period.end } },
            { createdAt: { [Op.gte]: period.start, [Op.lte]: period.end } },
          ],
        },
        attributes: [
          'id',
          'conversation_id',
          'sender_id',
          'direction',
          'message_type',
          'status',
          'metadata',
          'automation_delivery_key',
          'sent_at',
          'createdAt',
        ],
        order: [['sent_at', 'ASC'], ['id', 'ASC']],
        raw: true,
      })
    : [];
  const firstHumanWhatsappMessageByLead = new Map();
  const firstInboundAfterAutoReplyByLead = new Map();
  for (const message of messageRows) {
    const conversationId = parseInteger(message.conversation_id);
    const relatedLeadIds = leadIdsByConversation.get(conversationId) || [];
    if (!relatedLeadIds.length) continue;
    const messageAt = getLeadCompetitionMessageDate(message);
    if (!messageAt) continue;
    const direction = String(cleanString(message.direction) || '').toLowerCase();
    for (const leadId of relatedLeadIds) {
      const lead = leadById.get(leadId);
      const leadCreatedAt = toFiniteDate(lead?.created_at);
      if (leadCreatedAt && messageAt < leadCreatedAt) continue;
      if (direction === 'inbound') {
        const autoReplyAt = toFiniteDate(autoReplyAtByLead.get(leadId));
        if (autoReplyAt && messageAt > autoReplyAt) {
          const current = toFiniteDate(firstInboundAfterAutoReplyByLead.get(leadId));
          if (!current || messageAt < current) firstInboundAfterAutoReplyByLead.set(leadId, messageAt);
        }
      } else if (direction === 'outbound' && !isAutomatedLeadCompetitionOutboundMessage(message)) {
        const current = toFiniteDate(firstHumanWhatsappMessageByLead.get(leadId));
        if (!current || messageAt < current) firstHumanWhatsappMessageByLead.set(leadId, messageAt);
        appendLeadCompetitionDate(humanContactDatesByLead, leadId, messageAt);
      }
    }
  }

  const schedulesByClinic = new Map();
  for (const row of scheduleRows || []) {
    const clinicId = parseInteger(row.clinica_id);
    if (clinicId === null) continue;
    const list = schedulesByClinic.get(clinicId) || [];
    list.push(row);
    schedulesByClinic.set(clinicId, list);
  }

  const clinicRuntimeById = new Map();
  const statsByClinic = new Map();
  for (const clinic of clinicRows) {
    const clinicId = parseInteger(clinic.id_clinica);
    if (clinicId === null) continue;
    const schedule = normalizeCompetitionScheduleRows(schedulesByClinic.get(clinicId) || []);
    clinicRuntimeById.set(clinicId, {
      timeZone: resolveClinicTimeZone(clinic),
      schedule,
    });
    statsByClinic.set(clinicId, {
      clinic_id: clinicId,
      clinic_name: clinic.nombre_clinica || `Clínica ${clinicId}`,
      leads_total: 0,
      response_minutes: [],
      service_evaluable_count: 0,
      under_target_count: 0,
      open_without_human_response_over_target: 0,
      cooled_reason_breakdown: {
        first_action_over_target: 0,
        patient_reply_after_auto_over_target: 0,
      },
      appointment_converted_count: 0,
    });
  }

  const targetMinutes = LEAD_COMPETITION_RESPONSE_TARGET_MINUTES;
  const allResponseMinutes = [];
  const groupTrendBuckets = buildLeadCompetitionTrendBuckets(period);
  const selectedTrendBuckets = scope.selectedClinicId !== null
    ? buildLeadCompetitionTrendBuckets(period)
    : null;
  let leadsAnalyzed = 0;
  let scheduleFallbackClinics = 0;

  for (const runtime of clinicRuntimeById.values()) {
    if (!runtime.schedule.length) scheduleFallbackClinics += 1;
  }

  for (const lead of leads) {
    const clinicId = parseInteger(lead.clinica_id);
    const stat = statsByClinic.get(clinicId);
    if (!stat) continue;
    const createdAt = toFiniteDate(lead.created_at);
    if (!createdAt) continue;

    leadsAnalyzed += 1;
    stat.leads_total += 1;

    const runtime = clinicRuntimeById.get(clinicId) || { schedule: [], timeZone: 'Europe/Madrid' };
    const leadId = parseInteger(lead.id);
    const status = String(cleanString(lead.status_lead) || '').toLowerCase();
    const appointmentCreatedAt = toFiniteDate(appointmentCreatedByLead.get(leadId));
    const callOutcome = String(cleanString(lead?.call_outcome) || '').toLowerCase();
    if (['citado', 'informacion'].includes(callOutcome)) {
      appendLeadCompetitionDate(humanContactDatesByLead, leadId, lead.call_outcome_at);
    }
    if (appointmentCreatedAt) {
      appendLeadCompetitionDate(humanContactDatesByLead, leadId, appointmentCreatedAt);
    }
    if (firstHumanWhatsappMessageByLead.has(leadId)) {
      appendLeadCompetitionDate(humanContactDatesByLead, leadId, firstHumanWhatsappMessageByLead.get(leadId));
    }
    const firstContactAt = firstLeadCompetitionDate(humanContactDatesByLead, leadId);
    const autoReplyAt = toFiniteDate(autoReplyAtByLead.get(leadId));
    const inboundAfterAutoReplyAt = toFiniteDate(firstInboundAfterAutoReplyByLead.get(leadId));
    const appointmentConverted = appointmentConvertedStatusesForCompetition.has(status) || appointmentCreatedByLead.has(leadId);
    if (appointmentConverted) {
      stat.appointment_converted_count += 1;
    }

    let responseMinutes = null;
    if (firstContactAt) {
      const responseStartAt = autoReplyAt
        && inboundAfterAutoReplyAt
        && firstContactAt >= inboundAfterAutoReplyAt
        ? inboundAfterAutoReplyAt
        : createdAt;
      responseMinutes = businessMinutesBetweenForCompetition(responseStartAt, firstContactAt, runtime);
      stat.response_minutes.push(responseMinutes);
      allResponseMinutes.push(responseMinutes);
    }

    const firstActionAt = earliestLeadCompetitionDate(firstContactAt, autoReplyAt);
    const activeLead = activeLeadStatusesForCompetition.has(status);
    let serviceEvaluable = false;
    let firstActionOnTime = false;
    let firstActionOverTarget = false;
    let postAutoHandledOnTime = false;
    let postAutoOverTarget = false;

    if (firstActionAt) {
      serviceEvaluable = true;
      const firstActionMinutes = businessMinutesBetweenForCompetition(createdAt, firstActionAt, runtime);
      if (firstActionMinutes <= targetMinutes) {
        firstActionOnTime = true;
      } else {
        firstActionOverTarget = true;
      }
    } else if (activeLead) {
      const initialOpenMinutes = businessMinutesBetweenForCompetition(createdAt, period.end, runtime);
      if (initialOpenMinutes > targetMinutes) {
        serviceEvaluable = true;
        firstActionOverTarget = true;
      }
    }

    const needsHumanAfterAutoReply = !!(autoReplyAt && inboundAfterAutoReplyAt);
    if (needsHumanAfterAutoReply) {
      const humanAfterInboundAt = firstLeadCompetitionDateAtOrAfter(humanContactDatesByLead, leadId, inboundAfterAutoReplyAt);
      const stateChangedAfterInboundAt = leadStateChangedAfterForCompetition(lead, inboundAfterAutoReplyAt, appointmentCreatedAt);
      const postAutoHandledAt = earliestLeadCompetitionDate(humanAfterInboundAt, stateChangedAfterInboundAt);
      if (postAutoHandledAt) {
        serviceEvaluable = true;
        const postAutoMinutes = businessMinutesBetweenForCompetition(inboundAfterAutoReplyAt, postAutoHandledAt, runtime);
        if (postAutoMinutes <= targetMinutes) {
          postAutoHandledOnTime = true;
        } else {
          postAutoOverTarget = true;
        }
      } else if (activeLead) {
        const postAutoOpenMinutes = businessMinutesBetweenForCompetition(inboundAfterAutoReplyAt, period.end, runtime);
        if (postAutoOpenMinutes > targetMinutes) {
          serviceEvaluable = true;
          postAutoOverTarget = true;
        }
      }
    }

    const cooled = firstActionOverTarget || postAutoOverTarget;
    const serviceOnTime = serviceEvaluable
      && !cooled
      && (needsHumanAfterAutoReply ? postAutoHandledOnTime : firstActionOnTime);
    if (serviceEvaluable) {
      stat.service_evaluable_count += 1;
      if (serviceOnTime) stat.under_target_count += 1;
    }
    if (cooled) {
      stat.open_without_human_response_over_target += 1;
      if (firstActionOverTarget) stat.cooled_reason_breakdown.first_action_over_target += 1;
      if (postAutoOverTarget) stat.cooled_reason_breakdown.patient_reply_after_auto_over_target += 1;
    }

    const trendPayload = {
      responseMinutes,
      serviceEvaluable,
      serviceOnTime,
      cooled,
      appointmentConverted,
    };
    updateLeadCompetitionTrendBucket(findLeadCompetitionTrendBucket(groupTrendBuckets, createdAt), trendPayload);
    if (selectedTrendBuckets && Number(clinicId) === Number(scope.selectedClinicId)) {
      updateLeadCompetitionTrendBucket(findLeadCompetitionTrendBucket(selectedTrendBuckets, createdAt), trendPayload);
    }
  }

  const ranking = Array.from(statsByClinic.values())
    .map(compactClinicCompetitionStats)
    .sort((a, b) => {
      const aHas = isFiniteNumberValue(a.avg_response_minutes);
      const bHas = isFiniteNumberValue(b.avg_response_minutes);
      if (aHas && bHas) return Number(a.avg_response_minutes) - Number(b.avg_response_minutes);
      if (aHas) return -1;
      if (bHas) return 1;
      return String(a.clinic_name || '').localeCompare(String(b.clinic_name || ''));
    })
    .map((row, index) => ({ ...row, rank: index + 1 }));

  const selectedClinic = scope.selectedClinicId
    ? ranking.find((row) => Number(row.clinic_id) === Number(scope.selectedClinicId)) || null
    : null;
  const bestClinic = ranking.find((row) => isFiniteNumberValue(row.avg_response_minutes)) || null;
  const groupAvg = roundOne(average(allResponseMinutes));
  const groupMedian = roundOne(median(allResponseMinutes));
  const selectedAvg = selectedClinic?.avg_response_minutes;
  const selectedVsGroupAvgPercent = isFiniteNumberValue(selectedAvg) && isFiniteNumberValue(groupAvg) && Number(groupAvg) > 0
    ? roundOne(((Number(groupAvg) - Number(selectedAvg)) / Number(groupAvg)) * 100)
    : null;
  const selectedVsBestMinutes = selectedClinic && bestClinic
    && isFiniteNumberValue(selectedClinic.avg_response_minutes)
    && isFiniteNumberValue(bestClinic.avg_response_minutes)
    ? roundOne(Number(selectedClinic.avg_response_minutes) - Number(bestClinic.avg_response_minutes))
    : null;

  const overdueOpenLeads = ranking.reduce((sum, row) => sum + Number(row.open_without_human_response_over_target || 0), 0);
  const appointmentConvertedLeads = ranking.reduce((sum, row) => sum + Number(row.appointment_converted_count || 0), 0);
  const humanContacted = allResponseMinutes.length;
  const serviceEvaluableLeads = ranking.reduce((sum, row) => sum + Number(row.service_evaluable_count || 0), 0);
  const serviceActionOnTimeLeads = ranking.reduce((sum, row) => sum + Number(row.service_action_on_time_count || row.under_target_count || 0), 0);
  const cooledReasonBreakdown = ranking.reduce((acc, row) => {
    const breakdown = row.cooled_reason_breakdown || {};
    acc.first_action_over_target += Number(breakdown.first_action_over_target || 0);
    acc.patient_reply_after_auto_over_target += Number(breakdown.patient_reply_after_auto_over_target || 0);
    return acc;
  }, {
    first_action_over_target: 0,
    patient_reply_after_auto_over_target: 0,
  });

  return {
    ready: true,
    refreshing: false,
    stale: false,
    scope: 'group',
    group_id: scope.groupId,
    group_name: scope.groupName,
    selected_clinic_id: scope.selectedClinicId,
    period: {
      key: period.key,
      start: period.start.toISOString(),
      end: period.end.toISOString(),
      label: period.label,
      defaulted: period.defaulted,
    },
    target_response_minutes: targetMinutes,
    auto_reply_excluded: true,
    auto_reply_counts_as_first_action: true,
    business_hours_applied: scheduleFallbackClinics === 0,
    schedule_fallback_clinics: scheduleFallbackClinics,
    summary: {
      clinics_count: ranking.length,
      leads_analyzed: leadsAnalyzed,
      human_contacted: humanContacted,
      avg_response_minutes: groupAvg,
      median_response_minutes: groupMedian,
      response_target_rate: percent(serviceActionOnTimeLeads, serviceEvaluableLeads),
      service_evaluable_count: serviceEvaluableLeads,
      service_action_on_time_count: serviceActionOnTimeLeads,
      open_without_human_response_over_target: overdueOpenLeads,
      cooled_reason_breakdown: cooledReasonBreakdown,
      appointment_converted_count: appointmentConvertedLeads,
      appointment_conversion_rate: percent(appointmentConvertedLeads, leadsAnalyzed),
      best_clinic: bestClinic,
      selected_clinic: selectedClinic,
      selected_rank: selectedClinic?.rank || null,
      selected_vs_group_avg_percent: selectedVsGroupAvgPercent,
      selected_vs_best_minutes: selectedVsBestMinutes,
    },
    ranking,
    trend: {
      scope: selectedTrendBuckets ? 'selected_clinic' : 'group',
      buckets: (selectedTrendBuckets || groupTrendBuckets).map(compactLeadCompetitionTrendBucket),
      group_buckets: groupTrendBuckets.map(compactLeadCompetitionTrendBucket),
    },
    next_metrics: {
      treatment_conversion: {
        status: 'coming_soon',
        label: 'Conversión a tratamiento',
      },
    },
    generated_at: new Date().toISOString(),
  };
};

const leadCompetitionCacheKey = (req, scope) => JSON.stringify({
  userId: parseInteger(req.userData?.userId),
  scope: 'group',
  groupId: scope.groupId,
  selectedClinicId: scope.selectedClinicId,
  clinicIds: scope.clinicIds,
  campanaId: req.query?.campanaId || req.query?.campana_id || null,
  channel: req.query?.channel || null,
  source: req.query?.source || null,
  competitionPeriod: req.query?.competitionPeriod || req.query?.competition_period || null,
  competitionStartDate: req.query?.competitionStartDate || req.query?.competition_start_date || null,
  competitionEndDate: req.query?.competitionEndDate || req.query?.competition_end_date || null,
  startDate: req.query?.startDate || null,
  endDate: req.query?.endDate || null,
  includeArchived: req.query?.includeArchived || req.query?.include_archived || null,
});

const sweepLeadCompetitionCache = () => {
  if (leadCompetitionStatsCache.size <= 100) return;
  const now = Date.now();
  for (const [key, entry] of leadCompetitionStatsCache.entries()) {
    if (!entry?.refreshPromise && (!entry?.updatedAt || now - entry.updatedAt > LEAD_COMPETITION_STATS_STALE_MS)) {
      leadCompetitionStatsCache.delete(key);
    }
  }
};

const scheduleLeadCompetitionRefresh = (key, req, scope) => {
  const existing = leadCompetitionStatsCache.get(key);
  if (existing?.refreshPromise) return existing.refreshPromise;

  const requestSnapshot = {
    query: { ...(req.query || {}) },
    userData: { ...(req.userData || {}) },
  };
  const refreshPromise = Promise.resolve()
    .then(() => computeLeadCompetitionStats(requestSnapshot, scope))
    .then((value) => {
      leadCompetitionStatsCache.set(key, {
        value,
        updatedAt: Date.now(),
        refreshPromise: null,
      });
      sweepLeadCompetitionCache();
      return value;
    })
    .catch((error) => {
      console.warn('⚠️ No se pudo refrescar la comparativa de leads:', error.message || error);
      leadCompetitionStatsCache.set(key, {
        value: existing?.value || null,
        updatedAt: existing?.updatedAt || 0,
        error: error.message || String(error),
        refreshPromise: null,
      });
      return null;
    });

  leadCompetitionStatsCache.set(key, {
    value: existing?.value || null,
    updatedAt: existing?.updatedAt || 0,
    refreshPromise,
  });
  return refreshPromise;
};

const getLeadCompetitionStatsForResponse = async (req, { clinicIdRaw = null, groupIdRaw = null } = {}) => {
  const scope = await resolveLeadCompetitionScope(req, { clinicIdRaw, groupIdRaw });
  if (!scope.ready) {
    return {
      ready: false,
      refreshing: false,
      reason: scope.reason,
      scope: 'group',
      group_id: scope.groupId || null,
      group_name: scope.groupName || null,
      selected_clinic_id: scope.selectedClinicId || null,
      target_response_minutes: LEAD_COMPETITION_RESPONSE_TARGET_MINUTES,
    };
  }

  const key = leadCompetitionCacheKey(req, scope);
  const entry = leadCompetitionStatsCache.get(key);
  const now = Date.now();

  if (entry?.value && entry.updatedAt && now - entry.updatedAt <= LEAD_COMPETITION_STATS_CACHE_TTL_MS) {
    return { ...entry.value, refreshing: false, stale: false };
  }

  scheduleLeadCompetitionRefresh(key, req, scope);

  if (entry?.value && entry.updatedAt && now - entry.updatedAt <= LEAD_COMPETITION_STATS_STALE_MS) {
    return { ...entry.value, refreshing: true, stale: true };
  }

  const period = leadCompetitionPeriodForRequest(req);
  return {
    ready: false,
    refreshing: true,
    reason: 'refreshing',
    scope: 'group',
    group_id: scope.groupId,
    group_name: scope.groupName,
    selected_clinic_id: scope.selectedClinicId,
    period: {
      start: period.start.toISOString(),
      end: period.end.toISOString(),
      label: period.label,
      defaulted: period.defaulted,
    },
    target_response_minutes: LEAD_COMPETITION_RESPONSE_TARGET_MINUTES,
  };
};

const getLeadCompetitionStatsMode = (req) => {
  const includeRaw = req.query?.includeCompetition ?? req.query?.include_competition;
  const modeRaw = req.query?.competitionMode ?? req.query?.competition_mode;
  const normalizedInclude = String(includeRaw || '').trim().toLowerCase();
  const normalizedMode = String(modeRaw || '').trim().toLowerCase();
  if (normalizedInclude === 'summary' || normalizedMode === 'summary') return 'summary';
  if (normalizedInclude === 'full' || normalizedMode === 'full') return 'full';
  if (['1', 'true', 'yes', 'on'].includes(normalizedInclude)) return 'full';
  return null;
};

const compactLeadCompetitionSummaryClinic = (clinic) => {
  if (!clinic) return null;
  return {
    clinic_id: clinic.clinic_id,
    clinic_name: clinic.clinic_name,
    leads_total: clinic.leads_total,
    human_contacted: clinic.human_contacted,
    avg_response_minutes: clinic.avg_response_minutes,
    response_target_rate: clinic.response_target_rate,
    service_evaluable_count: clinic.service_evaluable_count,
    service_action_on_time_count: clinic.service_action_on_time_count,
    open_without_human_response_over_target: clinic.open_without_human_response_over_target,
    cooled_reason_breakdown: clinic.cooled_reason_breakdown,
    appointment_converted_count: clinic.appointment_converted_count,
    appointment_conversion_rate: clinic.appointment_conversion_rate,
    rank: clinic.rank,
  };
};

const compactLeadCompetitionSummaryResponse = (competition) => {
  if (!competition) return null;
  const summary = competition.summary || null;
  return {
    ready: competition.ready,
    refreshing: competition.refreshing,
    stale: competition.stale,
    reason: competition.reason,
    detail_level: 'summary',
    scope: competition.scope,
    group_id: competition.group_id,
    group_name: competition.group_name,
    selected_clinic_id: competition.selected_clinic_id,
    period: competition.period || null,
    target_response_minutes: competition.target_response_minutes,
    auto_reply_excluded: competition.auto_reply_excluded,
    auto_reply_counts_as_first_action: competition.auto_reply_counts_as_first_action,
    business_hours_applied: competition.business_hours_applied,
    schedule_fallback_clinics: competition.schedule_fallback_clinics,
    summary: summary ? {
      clinics_count: summary.clinics_count,
      leads_analyzed: summary.leads_analyzed,
      human_contacted: summary.human_contacted,
      avg_response_minutes: summary.avg_response_minutes,
      median_response_minutes: summary.median_response_minutes,
      response_target_rate: summary.response_target_rate,
      service_evaluable_count: summary.service_evaluable_count,
      service_action_on_time_count: summary.service_action_on_time_count,
      open_without_human_response_over_target: summary.open_without_human_response_over_target,
      cooled_reason_breakdown: summary.cooled_reason_breakdown,
      appointment_converted_count: summary.appointment_converted_count,
      appointment_conversion_rate: summary.appointment_conversion_rate,
      best_clinic: compactLeadCompetitionSummaryClinic(summary.best_clinic),
      selected_clinic: compactLeadCompetitionSummaryClinic(summary.selected_clinic),
      selected_rank: summary.selected_rank,
      selected_vs_group_avg_percent: summary.selected_vs_group_avg_percent,
      selected_vs_best_minutes: summary.selected_vs_best_minutes,
    } : null,
  };
};

const requireLeadManageForImport = async (req, res) => {
  const clinicId = parseInteger(req.body?.config?.clinic_id ?? req.body?.config?.clinica_id);
  const actorId = parseInteger(req.userData?.userId);
  if (clinicId === null) {
    res.status(400).json({ success: false, error: 'clinic_id_required' });
    return false;
  }
  const allowed = isGlobalAdmin(actorId) || (actorId !== null && (
    await canUserAccessFeature({ actorId, featureKey: 'leads.manage', clinicId }).catch(() => false)
    && await canUserAccessFeature({ actorId, featureKey: 'leads.sensitive.view', clinicId }).catch(() => false)
  ));
  if (!allowed) {
    res.status(403).json({ success: false, error: 'lead_manage_forbidden' });
    return false;
  }
  return true;
};

const toPlain = (row) => (row && typeof row.get === 'function' ? row.get({ plain: true }) : row);

const hashValue = (value) => {
  if (!value) return null;
  return crypto.createHash('sha256').update(value).digest('hex');
};

const normalizeEmail = (email) => (email || '').trim().toLowerCase() || null;
const normalizePhone = (phone) => {
  return normalizePhoneDigits(phone);
};
const normalizeLookupKey = (value = '') => String(value || '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .trim();

const resolveFallbackClinicForGroup = async (groupId) => {
  const normalizedGroupId = parseInteger(groupId);
  if (!normalizedGroupId) return null;

  const clinic = await Clinica.findOne({
    where: { grupoClinicaId: normalizedGroupId },
    attributes: ['id_clinica', 'fecha_creacion'],
    order: [
      ['fecha_creacion', 'ASC'],
      ['id_clinica', 'ASC'],
    ],
    raw: true,
  });

  return parseInteger(clinic?.id_clinica);
};

const collectPacienteClinics = (paciente) => {
  const clinics = new Map();

  const addClinic = (clinicLike) => {
    const clinicId = parseInteger(clinicLike?.clinica_id ?? clinicLike?.id_clinica);
    if (!clinicId) return;
    clinics.set(clinicId, {
      clinica_id: clinicId,
      nombre_clinica: clinicLike?.nombre_clinica || clinicLike?.clinica?.nombre_clinica || null,
      grupo_clinica_id: parseInteger(clinicLike?.grupoClinicaId ?? clinicLike?.clinica?.grupoClinicaId)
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

const buildLeadPatientMatch = (lead, pacientes = []) => {
  const normPhone = normalizePhone(lead?.telefono);
  const normEmail = normalizeEmail(lead?.email);
  if (!normPhone && !normEmail) return null;

  const targetClinicaId = parseInteger(lead?.clinica_id ?? lead?.clinica?.id_clinica);
  const targetGrupoId = parseInteger(lead?.grupo_clinica_id ?? lead?.grupoClinica?.id_grupo);

  let bestMatch = null;

  for (const pacienteRaw of pacientes) {
    const paciente = toPlain(pacienteRaw);
    const matchedBy = normPhone && normalizePhone(paciente?.telefono_movil) === normPhone
      ? 'phone'
      : normEmail && normalizeEmail(paciente?.email) === normEmail
        ? 'email'
        : null;
    if (!matchedBy) continue;

    const coverage = collectPacienteClinics(paciente);
    const sameClinic = !!targetClinicaId && coverage.some((clinic) => clinic.clinica_id === targetClinicaId);
    const sameGroupClinic = !sameClinic && !!targetGrupoId
      ? coverage.find((clinic) => clinic.grupo_clinica_id === targetGrupoId)
      : null;

    if (!sameClinic && !sameGroupClinic) continue;

    const candidate = {
      exists: true,
      patient_id: parseInteger(paciente?.id_paciente),
      same_clinic: sameClinic,
      clinic_id: sameClinic ? targetClinicaId : sameGroupClinic?.clinica_id || null,
      clinic_name: sameClinic
        ? (lead?.clinica?.nombre_clinica || null)
        : (sameGroupClinic?.nombre_clinica || paciente?.clinica?.nombre_clinica || null),
      match_field: matchedBy,
    };

    const score = sameClinic ? 2 : 1;
    if (!bestMatch || score > bestMatch.score) {
      bestMatch = { score, data: candidate };
    }
  }

  return bestMatch?.data || null;
};

const enrichLeadsWithPatientMatches = async (leadRows = []) => {
  const leads = leadRows.map((lead) => toPlain(lead));
  if (!leads.length) return leads;

  const phoneSet = new Set();
  const emailSet = new Set();
  for (const lead of leads) {
    const normPhone = normalizePhone(lead?.telefono);
    const normEmail = normalizeEmail(lead?.email);
    if (normPhone) phoneSet.add(normPhone);
    if (normEmail) emailSet.add(normEmail);
  }

  if (!phoneSet.size && !emailSet.size) {
    return leads.map((lead) => ({
      ...lead,
      patient_match: null,
      es_paciente: ['acudio_cita', 'convertido'].includes(String(lead?.status_lead || '').trim().toLowerCase()),
    }));
  }

  const contactOr = [];
  if (phoneSet.size) {
    contactOr.push({ telefono_movil: { [Op.in]: Array.from(phoneSet) } });
  }
  if (emailSet.size) {
    contactOr.push({ email: { [Op.in]: Array.from(emailSet) } });
  }

  const pacientes = await Paciente.findAll({
    where: { [Op.or]: contactOr },
    include: [
      { model: Clinica, as: 'clinica', attributes: ['id_clinica', 'nombre_clinica', 'grupoClinicaId'] },
      {
        model: PacienteClinica,
        as: 'clinicasVinculadas',
        required: false,
        attributes: ['clinica_id', 'es_principal'],
        include: [{ model: Clinica, as: 'clinica', attributes: ['id_clinica', 'nombre_clinica', 'grupoClinicaId'] }]
      }
    ]
  });

  return leads.map((lead) => {
    const patientMatch = buildLeadPatientMatch(lead, pacientes);
    return {
      ...lead,
      patient_match: patientMatch,
      // Al agendar se crea la ficha técnica del paciente, pero comercialmente
      // el lead no se convierte hasta que acude a clínica.
      es_paciente: ['acudio_cita', 'convertido'].includes(String(lead?.status_lead || '').trim().toLowerCase()),
    };
  });
};

const latestManualContactDateFromLeadHistory = (lead) => {
  const rows = parseJsonArrayForCompetition(lead?.historial_contactos);
  const candidates = rows
    .filter((row) => row && row.usuario_id !== null && row.usuario_id !== undefined)
    .filter((row) => !String(row.motivo || '').toLowerCase().startsWith('lead_auto_reply'))
    .map((row) => toFiniteDate(row.fecha))
    .filter(Boolean)
    .sort((a, b) => b.getTime() - a.getTime());
  return candidates[0] || null;
};

const enrichLeadsWithConversationState = async (leadRows = []) => {
  const leads = leadRows.map((lead) => toPlain(lead));
  const leadIds = Array.from(new Set(
    leads
      .map((lead) => parseInteger(lead?.id))
      .filter((id) => id !== null)
  ));

  if (!leads.length || !leadIds.length || !Conversation) {
    return leads.map((lead) => ({
      ...lead,
      conversation_id: lead?.conversation_id || null,
      pending_whatsapp_reply_count: 0,
      pending_automation_attention: false,
    }));
  }

  const conversations = await Conversation.findAll({
    where: {
      lead_id: { [Op.in]: leadIds },
      channel: 'whatsapp',
    },
    attributes: ['id', 'lead_id', 'last_message_at', 'updatedAt'],
    order: [['last_message_at', 'DESC'], ['updatedAt', 'DESC'], ['id', 'DESC']],
    raw: true,
  });

  const conversationByLead = new Map();
  conversations.forEach((conversation) => {
    const leadId = parseInteger(conversation.lead_id);
    if (leadId !== null && !conversationByLead.has(leadId)) {
      conversationByLead.set(leadId, conversation);
    }
  });

  const pendingStates = await getPendingReplyStatesByConversationIds([
    ...Array.from(conversationByLead.values()).map((conversation) => conversation.id),
    ...leads.map((lead) => lead?.conversation_id),
  ]);

  const conversationIds = Array.from(new Set(
    [
      ...Array.from(conversationByLead.values()).map((conversation) => parseInteger(conversation.id)),
      ...leads.map((lead) => parseInteger(lead?.conversation_id)),
    ].filter((id) => id !== null)
  ));
  const latestInboundAtByConversation = new Map();
  if (conversationIds.length && Message) {
    const latestInboundRows = await db.sequelize.query(`
      SELECT
        conversation_id,
        MAX(COALESCE(sent_at, createdAt)) AS latest_inbound_at
      FROM Messages
      WHERE conversation_id IN (:conversationIds)
        AND direction = 'inbound'
        AND message_type <> 'event'
        AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.qa_cleanup')), 'false') <> 'true'
        AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.hide_from_quickchat')), 'false') <> 'true'
      GROUP BY conversation_id
    `, {
      replacements: { conversationIds },
      type: db.Sequelize.QueryTypes.SELECT,
    });
    latestInboundRows.forEach((row) => {
      const conversationId = parseInteger(row.conversation_id);
      const latestInboundAt = toFiniteDate(row.latest_inbound_at);
      if (conversationId !== null && latestInboundAt) {
        latestInboundAtByConversation.set(conversationId, latestInboundAt);
      }
    });
  }

  const latestManualContactAtByLead = new Map();
  if (leadIds.length && LeadContactAttempt) {
    const attemptRows = await LeadContactAttempt.findAll({
      attributes: [
        'lead_intake_id',
        [db.Sequelize.fn('MAX', db.Sequelize.col('created_at')), 'latest_contact_at'],
      ],
      where: {
        lead_intake_id: { [Op.in]: leadIds },
        usuario_id: { [Op.not]: null },
        [Op.or]: [
          { motivo: null },
          { motivo: { [Op.notLike]: 'lead_auto_reply%' } },
        ],
      },
      group: ['lead_intake_id'],
      raw: true,
    });
    attemptRows.forEach((row) => {
      const leadId = parseInteger(row.lead_intake_id);
      const latestContactAt = toFiniteDate(row.latest_contact_at);
      if (leadId !== null && latestContactAt) {
        latestManualContactAtByLead.set(leadId, latestContactAt);
      }
    });
  }

  return leads.map((lead) => {
    const leadId = parseInteger(lead?.id);
    const conversation = conversationByLead.get(leadId);
    const conversationId = parseInteger(conversation?.id) || parseInteger(lead?.conversation_id);
    if (isLeadClosedForPendingSignals(lead)) {
      return {
        ...lead,
        conversation_id: conversationId,
        pending_whatsapp_reply_count: 0,
        pending_automation_attention: false,
      };
    }
    const pendingState = conversationId !== null ? pendingStates.get(conversationId) : null;
    let pendingReplyCount = pendingState?.count || 0;
    let pendingAutomationAttention = pendingState?.requiresAutomationAttention === true;
    if (pendingReplyCount > 0 && leadId !== null && conversationId !== null) {
      const latestInboundAt = latestInboundAtByConversation.get(conversationId);
      const latestManualContactAt = [
        latestManualContactAtByLead.get(leadId),
        latestManualContactDateFromLeadHistory(lead),
      ]
        .filter(Boolean)
        .sort((a, b) => b.getTime() - a.getTime())[0] || null;
      if (latestInboundAt && latestManualContactAt && latestManualContactAt.getTime() > latestInboundAt.getTime()) {
        pendingReplyCount = 0;
        pendingAutomationAttention = false;
      }
    }
    return {
      ...lead,
      conversation_id: conversationId,
      pending_whatsapp_reply_count: pendingReplyCount,
      pending_automation_attention: pendingAutomationAttention,
    };
  });
};

const isLeadClosedForPendingSignals = (lead) => {
  const status = String(cleanString(lead?.status_lead) || '').toLowerCase();
  if (LEAD_STATUSES_CLOSED_FOR_PENDING_SIGNALS.has(status)) return true;
  const callOutcome = String(cleanString(lead?.call_outcome) || '').toLowerCase();
  if (['citado', 'informacion'].includes(callOutcome)) return true;
  if (parseInteger(lead?.linked_appointment?.id) !== null) return true;
  const recentAppointmentStatus = String(cleanString(lead?.recent_appointment?.estado) || '').toLowerCase();
  return !lead?.linked_appointment?.id && recentAppointmentStatus === 'cancelada';
};

const buildLinkedAppointmentSummary = (appointmentRow) => {
  const appointment = toPlain(appointmentRow);
  if (!appointment?.id_cita) {
    return null;
  }

  const inicio = appointment.inicio ? new Date(appointment.inicio) : null;
  const timeZone = resolveClinicTimezone(appointment.clinica);
  return {
    id: appointment.id_cita,
    fecha: inicio && Number.isFinite(inicio.getTime()) ? inicio.toISOString() : appointment.inicio || null,
    hora: inicio && Number.isFinite(inicio.getTime())
      ? inicio.toLocaleTimeString('es-ES', { timeZone, hour: '2-digit', minute: '2-digit' })
      : null,
    time_zone: timeZone,
    tipo_cita: cleanString(appointment.tipo_cita),
    estado: cleanString(appointment.estado),
    tratamiento: cleanString(appointment?.tratamiento?.nombre),
    clinica_id: parseInteger(appointment.clinica_id),
    clinica_nombre: cleanString(appointment?.clinica?.nombre_clinica),
    paciente_id: parseInteger(appointment.paciente_id),
    paciente_nombre: [
      cleanString(appointment?.paciente?.nombre),
      cleanString(appointment?.paciente?.apellidos),
    ].filter(Boolean).join(' ').trim() || cleanString(appointment?.paciente?.nombre),
  };
};

const enrichLeadsWithLinkedAppointments = async (leadRows = []) => {
  const leads = leadRows.map((lead) => toPlain(lead));
  if (!leads.length || !CitaPaciente) {
    return leads.map((lead) => ({ ...lead, linked_appointment: null, recent_appointment: null }));
  }

  const explicitAppointmentIds = Array.from(new Set(
    leads
      .map((lead) => parseInteger(lead?.call_outcome_appointment_id))
      .filter((id) => id !== null)
  ));
  const leadIds = Array.from(new Set(
    leads
      .map((lead) => parseInteger(lead?.id))
      .filter((id) => id !== null)
  ));

  const include = [
    { model: Clinica, as: 'clinica', attributes: ['id_clinica', 'nombre_clinica', 'configuracion'], required: false },
    { model: Paciente, as: 'paciente', attributes: ['id_paciente', 'nombre', 'apellidos'], required: false },
    db.Tratamiento ? { model: db.Tratamiento, as: 'tratamiento', attributes: ['id_tratamiento', 'nombre'], required: false } : null,
  ].filter(Boolean);

  const explicitAppointments = explicitAppointmentIds.length
    ? await CitaPaciente.findAll({
        where: {
          id_cita: { [Op.in]: explicitAppointmentIds },
          estado: { [Op.in]: Array.from(LEAD_ACTIVE_APPOINTMENT_STATES) },
        },
        include,
      })
    : [];

  const latestAppointmentsByLead = leadIds.length
    ? await CitaPaciente.findAll({
        where: { lead_intake_id: { [Op.in]: leadIds } },
        include,
        order: [['inicio', 'DESC'], ['id_cita', 'DESC']],
      })
    : [];

  const explicitById = new Map(
    explicitAppointments
      .map((row) => [parseInteger(toPlain(row)?.id_cita), buildLinkedAppointmentSummary(row)])
      .filter(([id, summary]) => id !== null && summary)
  );

  const latestByLead = new Map();
  const recentByLead = new Map();
  for (const row of latestAppointmentsByLead) {
    const plain = toPlain(row);
    const leadId = parseInteger(plain?.lead_intake_id);
    if (leadId === null || latestByLead.has(leadId)) {
      if (!recentByLead.has(leadId)) {
        const summary = buildLinkedAppointmentSummary(row);
        if (summary) {
          recentByLead.set(leadId, summary);
        }
      }
      continue;
    }
    const summary = buildLinkedAppointmentSummary(row);
    if (summary && !recentByLead.has(leadId)) {
      recentByLead.set(leadId, summary);
    }
    if (summary && LEAD_ACTIVE_APPOINTMENT_STATES.has(String(summary.estado || '').toLowerCase())) {
      latestByLead.set(leadId, summary);
    }
  }

  return leads.map((lead) => {
    const explicitAppointmentId = parseInteger(lead?.call_outcome_appointment_id);
    const linkedAppointment = (explicitAppointmentId !== null ? explicitById.get(explicitAppointmentId) : null)
      || latestByLead.get(parseInteger(lead?.id))
      || null;
    const recentAppointment = recentByLead.get(parseInteger(lead?.id)) || null;
    return {
      ...lead,
      linked_appointment: linkedAppointment,
      recent_appointment: recentAppointment,
    };
  });
};

const enrichLeadsWithAttributionView = async (leadRows = []) => {
  const leads = leadRows.map((lead) => toPlain(lead));
  if (!leads.length) return leads;
  const metaInventory = await require('../services/metaLeadAttributionView.service')
    .loadMetaLeadAttribution({ models: db, leads });

  const googleKeys = Array.from(new Map(
    leads
      .filter((lead) => cleanString(lead?.google_ads_campaign_id))
      .map((lead) => {
        const campaignId = cleanString(lead.google_ads_campaign_id);
        const customerId = cleanString(lead.google_ads_customer_id);
        return [`${customerId || '*'}:${campaignId}`, { customerId, campaignId }];
      })
  ).values());

  const inventoryRows = ExternalCampaignInventory && googleKeys.length
    ? await ExternalCampaignInventory.findAll({
        where: {
          provider: 'google_ads',
          [Op.or]: googleKeys.map(({ customerId, campaignId }) => ({
            campaign_id: campaignId,
            ...(customerId ? { customer_id: customerId } : {}),
          })),
        },
        attributes: ['provider', 'customer_id', 'campaign_id', 'campaign_name'],
        order: [['last_seen_at', 'DESC'], ['id', 'DESC']],
        raw: true,
      })
    : [];

  const inventoryByExactKey = new Map();
  const inventoryByCampaignKey = new Map();
  for (const row of inventoryRows) {
    const campaignId = cleanString(row.campaign_id);
    if (!campaignId) continue;
    const customerId = cleanString(row.customer_id);
    if (customerId && !inventoryByExactKey.has(`${customerId}:${campaignId}`)) {
      inventoryByExactKey.set(`${customerId}:${campaignId}`, row);
    }
    if (!inventoryByCampaignKey.has(campaignId)) {
      inventoryByCampaignKey.set(campaignId, row);
    } else {
      const current = inventoryByCampaignKey.get(campaignId);
      if (current && cleanString(current.customer_id) !== customerId) {
        // A campaign id without its customer is not a safe cross-account key.
        inventoryByCampaignKey.set(campaignId, null);
      }
    }
  }

  return leads.map((lead) => {
    const campaignId = cleanString(lead.google_ads_campaign_id);
    const customerId = cleanString(lead.google_ads_customer_id);
    const inventory = metaInventory.get(String(lead.id)) || (campaignId
      ? (customerId
          ? inventoryByExactKey.get(`${customerId}:${campaignId}`)
          : inventoryByCampaignKey.get(campaignId))
      : null);
    return buildLeadAttributionView(lead, inventory);
  });
};

const enrichLeadsForUi = async (leadRows = []) => {
  const withAttribution = await enrichLeadsWithAttributionView(leadRows);
  const withPatientMatches = await enrichLeadsWithPatientMatches(withAttribution);
  const withAppointments = await enrichLeadsWithLinkedAppointments(withPatientMatches);
  const withConversations = await enrichLeadsWithConversationState(withAppointments);
  const withPatientContext = await require('../services/leadPatientContext.service').enrich(withConversations);
  const withContacts = await enrichContactSummary({ models: db, leads: withPatientContext });
  const withCalls = await enrichLeadCallState({ models: db, leads: withContacts });
  return require('../services/leadHumanInteraction.service').enrichHumanInteraction({ models: db, leads: withCalls });
};

const resolveClinicIdsForSocket = async ({ clinicId, groupId }) => {
  const parsedClinicId = parseInteger(clinicId);
  if (parsedClinicId !== null) {
    return [parsedClinicId];
  }

  const parsedGroupId = parseInteger(groupId);
  if (parsedGroupId === null) {
    return [];
  }

  const clinics = await Clinica.findAll({
    where: { grupoClinicaId: parsedGroupId },
    attributes: ['id_clinica'],
    raw: true,
  });

  return clinics
    .map((row) => parseInteger(row.id_clinica))
    .filter((id) => id !== null);
};

const emitLeadSocketEvent = async (eventName, payload, { clinicId, groupId } = {}) => {
  const io = getIO();
  if (!io) return;

  const clinicIds = await resolveClinicIdsForSocket({ clinicId, groupId });
  if (!clinicIds.length) return;

  const uniqueClinicIds = Array.from(new Set(clinicIds));
  uniqueClinicIds.forEach((id) => {
    io.to(`clinic:${id}`).emit(eventName, payload);
  });
};

const buildLeadCreatedSocketPayload = (lead) => {
  const plain = toPlain(lead);
  return {
    type: 'created',
    lead_id: plain.id,
    clinic_id: plain.clinica_id || null,
    group_id: plain.grupo_clinica_id || null,
    campaign_id: plain.campana_id || null,
    source: plain.source || null,
    source_detail: plain.source_detail || null,
    channel: plain.channel || null,
    status_lead: plain.status_lead || 'nuevo',
    created_at: plain.created_at instanceof Date ? plain.created_at.toISOString() : String(plain.created_at || ''),
    emitted_at: new Date().toISOString(),
  };
};

const buildLeadCallInitiatedSocketPayload = ({ lead, clinicId, groupId, clickedTel, pageUrl, source, sourceDetail, linkedBy = 'lead_id' }) => {
  const plain = toPlain(lead);
  const callInitiatedAt = plain.call_initiated_at instanceof Date
    ? plain.call_initiated_at.toISOString()
    : String(plain.call_initiated_at || new Date().toISOString());

  return {
    type: 'call_initiated',
    lead_id: plain.id,
    clinic_id: parseInteger(clinicId) || plain.clinica_id || null,
    group_id: parseInteger(groupId) || plain.grupo_clinica_id || null,
    emitted_at: new Date().toISOString(),
    call_initiated: true,
    call_initiated_at: callInitiatedAt,
    source: source || plain.source || 'web',
    source_detail: sourceDetail || 'tel_modal_call',
    linked_by: linkedBy,
  };
};

const buildLeadCallOutcomeSocketPayload = ({ lead, clinicId, groupId }) => {
  const plain = toPlain(lead);
  return {
    type: 'call_outcome',
    lead_id: plain.id,
    clinic_id: parseInteger(clinicId) || plain.clinica_id || null,
    group_id: parseInteger(groupId) || plain.grupo_clinica_id || null,
    emitted_at: new Date().toISOString(),
    call_initiated: !!plain.call_initiated,
    call_initiated_at: plain.call_initiated_at instanceof Date ? plain.call_initiated_at.toISOString() : String(plain.call_initiated_at || ''),
    call_outcome: plain.call_outcome || null,
    call_outcome_at: plain.call_outcome_at instanceof Date ? plain.call_outcome_at.toISOString() : String(plain.call_outcome_at || ''),
    call_outcome_appointment_id: plain.call_outcome_appointment_id || null,
  };
};

const resolveClinicByPhoneWithinGroup = async (groupId, phone, configRecord = null) => {
  const parsedGroupId = parseInteger(groupId);
  const normalizedPhone = normalizePhone(phone);
  if (parsedGroupId === null || !normalizedPhone) {
    return null;
  }

  const clinics = await Clinica.findAll({
    where: { grupoClinicaId: parsedGroupId },
    attributes: ['id_clinica', 'grupoClinicaId', 'estado_clinica', 'telefono', 'telefono_fijo', 'telefono_movil', 'telefono_whatsapp'],
    raw: true,
  });

  const clinicIds = clinics.map((clinic) => clinic.id_clinica).filter(Boolean);
  const clinicPhoneAssets = clinicIds.length
    ? await ClinicMetaAsset.findAll({
        where: {
          clinicaId: { [Op.in]: clinicIds },
          assignmentScope: 'clinic',
          isActive: true,
          assetType: 'whatsapp_phone_number',
        },
        attributes: ['clinicaId', 'assignmentScope', 'metaAssetName', 'additionalData'],
        raw: true,
      })
    : [];

  return matchClinicByContactPhone({
    phone: normalizedPhone,
    clinics,
    clinicPhoneAssets,
    configRecord,
    allowedClinicIds: configuredClinicIds(configRecord),
  });
};

const resolveClinicByPageUrlWithinGroup = async (groupId, pageUrl, configRecord = null) => {
  const parsedGroupId = parseInteger(groupId);
  if (parsedGroupId === null || !pageUrl) return null;

  const clinics = await Clinica.findAll({
    where: { grupoClinicaId: parsedGroupId },
    attributes: ['id_clinica', 'grupoClinicaId', 'nombre_clinica', 'url_web', 'estado_clinica'],
    raw: true,
  });
  return matchClinicByPageUrl(pageUrl, clinics, configuredClinicIds(configRecord));
};

const CALL_OUTCOMES = new Set(['citado', 'informacion', 'no_contactado']);

const buildTrackingScopeFromRecords = ({ clinicId, groupId, selectedRecord }) => {
  const selectedClinicId = parseInteger(selectedRecord?.clinic_id);
  const selectedGroupId = parseInteger(selectedRecord?.group_id);
  return {
    assignment_scope: selectedRecord?.assignment_scope === 'group'
      ? 'group'
      : (groupId && !clinicId ? 'group' : 'clinic'),
    clinic_id: clinicId || selectedClinicId || null,
    group_id: groupId || selectedGroupId || null
  };
};

const resolveEffectiveTrackingFromRecords = ({ clinicId, groupId, selectedRecord, clinicCfg, groupCfg }) => {
  const scope = buildTrackingScopeFromRecords({ clinicId, groupId, selectedRecord });
  return resolveEffectiveTrackingConfig(scope, {
    clinicRecord: clinicCfg || null,
    groupRecord: groupCfg || null
  });
};

const resolveMetaCapiRuntimeConfig = async ({ clinicId, groupId, selectedRecord, clinicCfg, groupCfg }) => {
  const tracking = resolveEffectiveTrackingFromRecords({ clinicId, groupId, selectedRecord, clinicCfg, groupCfg });
  const signalPolicyRecord = tracking?.meta_ads?.config_source === 'group' ? groupCfg : clinicCfg || selectedRecord;
  const usesWorkspacePolicy = [selectedRecord, signalPolicyRecord].some(record => Object.prototype.hasOwnProperty.call(record?.config?.campaigns || {}, 'workspace_policy'));
  let accessToken = usesWorkspacePolicy ? null : cleanString(process.env.META_CAPI_TOKEN);
  const connectionId = parseInteger(tracking?.meta_ads?.connection_id);

  if (connectionId) {
    const connection = await MetaConnection.findByPk(connectionId, {
      attributes: ['id', 'accessToken'],
      raw: true
    });
    if (connection?.accessToken) {
      accessToken = connection.accessToken;
    }
  }

  return {
    tracking,
    signalPolicyRecord,
    webPolicyRecord: selectedRecord,
    adAccountId: cleanString(tracking?.meta_ads?.ad_account_id),
    pixelId: cleanString(tracking?.meta_ads?.pixel_id),
    accessToken: accessToken || null
  };
};
// Número de WhatsApp "público" para wa.me (dígitos, con prefijo de país si existe).
// En ClinicMetaAssets solemos tenerlo en additionalData.displayPhoneNumber o en metaAssetName.
const extractWhatsAppNumber = (asset) => {
  if (!asset) return null;
  const additional = asset.additionalData && typeof asset.additionalData === 'object' ? asset.additionalData : {};
  const raw =
    additional.displayPhoneNumber ||
    additional.display_phone_number ||
    asset.metaAssetName ||
    null;
  return normalizePhone(raw);
};
const normalizeDomain = (domain) => {
  if (!domain || typeof domain !== 'string') return null;
  const raw = domain.trim().toLowerCase();
  if (!raw) return null;
  if (raw === '*') return raw;
  if (raw.startsWith('*.')) {
    const root = canonicalizeIntakeDomain(raw.slice(2));
    return root ? `*.${root}` : null;
  }
  return canonicalizeIntakeDomain(raw) || null;
};
const stripWww = (host) => (host && host.startsWith('www.') ? host.slice(4) : host);
const isDomainAllowed = (allowlist, domain) => {
  // Sin allowlist configurada => permitido
  if (!Array.isArray(allowlist) || allowlist.length === 0) return true;
  const host = normalizeDomain(domain);
  if (!host) return false;

  for (const rawEntry of allowlist) {
    const entry = normalizeDomain(String(rawEntry || ''));
    if (!entry) continue;
    if (entry === '*') return true;

    // Soporte básico de wildcard "*.example.com" (equivale a cualquier subdominio, incluyendo "www")
    if (entry.startsWith('*.')) {
      const root = entry.slice(2);
      if (!root) continue;
      if (host === root || host.endsWith('.' + root)) return true;
      continue;
    }

    // Por defecto: "example.com" permite:
    // - example.com
    // - www.example.com
    // - cualquier subdominio (*.example.com)
    const root = stripWww(entry);
    if (host === entry || host === root || host === 'www.' + root) return true;
    if (host.endsWith('.' + root)) return true;
  }

  return false;
};
const parseDate = (value) => {
  const d = value ? new Date(value) : null;
  return d && !isNaN(d.getTime()) ? d : null;
};

// Normaliza textos para evitar caracteres “exóticos” (p. ej. tipografías bold de unicode)
const sanitizeText = (value) => {
  if (!value || typeof value !== 'string') return value;
  return value
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}\s.,@'+-]/gu, '') // deja letras, números y signos básicos
    .trim();
};

const sanitizeLeadNoteText = (value) => {
  if (!value || typeof value !== 'string') return value;
  return value
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}\s.,@'+\-:/?&=#()%_]/gu, '')
    .trim();
};

const LEAD_CONTACT_REASON_LABELS = {
  no_contesta: 'No contesta',
  otro: 'Otro motivo',
};

const formatLeadContactReason = (value) => {
  const normalized = cleanString(value);
  return normalized ? (LEAD_CONTACT_REASON_LABELS[normalized] || normalized.replace(/_/g, ' ')) : null;
};

const formatAppointmentStateLabel = (estado) => {
  const normalized = cleanString(estado);
  if (!normalized) return null;
  const labels = {
    pendiente: 'Pendiente',
    info_enviada: 'Datos de la cita enviados',
    info_confirmada: 'Cita confirmada',
    recordatorio_enviado: 'Recordatorio enviado',
    recordatorio_confirmado: 'Cita confirmada',
    ha_acudido: 'Ha acudido',
    en_atencion: 'Atención iniciada',
    completada: 'Atención finalizada',
    no_asistio: 'No asistió',
    cancelada: 'Cancelada',
    reprogramada: 'Reprogramada',
  };
  return labels[normalized] || normalized.replace(/_/g, ' ');
};

const buildAppointmentActivityDescription = ({ telefono, inicio, tratamiento, estado }) => {
  const fields = [];
  const phoneValue = cleanString(telefono);
  const dateValue = formatDateEs(inicio);
  const timeValue = formatTimeEs(inicio);
  const treatmentValue = cleanString(tratamiento);
  const stateValue = formatAppointmentStateLabel(estado);

  if (phoneValue) fields.push({ label: 'Teléfono', value: phoneValue });
  if (dateValue) fields.push({ label: 'Fecha', value: dateValue });
  if (timeValue) fields.push({ label: 'Hora', value: timeValue });
  if (treatmentValue) fields.push({ label: 'Tratamiento', value: treatmentValue });
  if (stateValue) fields.push({ label: 'Estado', value: stateValue });

  return {
    plain: fields.map(({ label, value }) => `${label}: ${value}`).join('\n') || 'Sin detalles',
    html: fields.map(({ label, value }) => `<div><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</div>`).join('') || '<div>Sin detalles</div>',
  };
};

const sanitizeFormSubmissionValue = (value, depth = 0) => {
  if (depth > 3) return null;
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    const normalized = value.normalize('NFKC').trim();
    return normalized.length > 2000 ? normalized.slice(0, 2000) : normalized;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value
      .map((item) => sanitizeFormSubmissionValue(item, depth + 1))
      .filter((item) => item !== null);
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const normalized = sanitizeFormSubmissionValue(item, depth + 1);
      if (normalized !== null) out[key] = normalized;
    }
    return out;
  }
  return null;
};

const normalizeFormSubmission = (input) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const fields = input.fields && typeof input.fields === 'object' && !Array.isArray(input.fields)
    ? sanitizeFormSubmissionValue(input.fields)
    : {};
  return {
    page_url: cleanString(input.page_url || input.pageUrl),
    form_id: cleanString(input.form_id || input.formId),
    form_name: cleanString(input.form_name || input.formName),
    form_selector: cleanString(input.form_selector || input.formSelector),
    submitted_at: parseDate(input.submitted_at || input.submittedAt) || new Date(),
    fields: fields && typeof fields === 'object' && !Array.isArray(fields) ? fields : {},
    payload: sanitizeFormSubmissionValue(input.payload || null),
  };
};

const extractLeadDataFromFormFields = (fields) => {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    return {};
  }

  const entries = Object.entries(fields)
    .map(([key, value]) => [String(key || '').trim(), normalizeLookupKey(key), cleanString(value)] )
    .filter(([key, value]) => key && value);

  const findValue = (matcher) => {
    const hit = entries.find(([, normalizedKey]) => matcher(normalizedKey));
    return hit?.[2] || null;
  };

  const findByValue = (matcher) => {
    const hit = entries.find(([, , value]) => matcher(String(value || '').trim()));
    return hit?.[2] || null;
  };

  const email =
    findValue((key) => key.includes('email') || key.includes('correo')) ||
    findByValue((value) => /.+@.+\..+/.test(value));

  const phone =
    findValue((key) => key.includes('phone') || key.includes('telefono') || key.includes('teléfono') || key.includes('mobile') || key.includes('movil') || key.includes('móvil') || key.includes('whatsapp')) ||
    (() => {
      const messageLike = findValue((key) => key.includes('message') || key.includes('mensaje'));
      if (messageLike && normalizePhone(messageLike)) return messageLike;
      return null;
    })() ||
    findByValue((value) => !!normalizePhone(value));

  const nombre =
    findValue((key) => key.includes('full_name') || key.includes('nombre_completo')) ||
    findValue((key) => (key.includes('name') || key.includes('nombre')) && !key.includes('company') && !key.includes('empresa'));

  const clinica =
    findValue((key) => key.includes('clinic') || key.includes('clinica') || key.includes('sede') || key.includes('centro') || key.includes('ubicacion')) ||
    null;

  return {
    nombre,
    email,
    telefono: phone,
    clinica,
  };
};

const stableStringify = (obj) => {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return `[${obj.map(stableStringify).join(',')}]`;
  const keys = Object.keys(obj).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
};

const normalizeMarketingConsent = (consent) => {
  const normalized = normalizeGoogleConsent(consent);
  if (normalized === 'GRANTED') return true;
  if (normalized === 'DENIED') return false;
  return null;
};

const isConsentModeEnabledForRecord = (record) => {
  const cfg = record?.config && typeof record.config === 'object' && !Array.isArray(record.config)
    ? record.config
    : {};
  return cfg.features?.consent_mode_enabled === true;
};

const metaLeadWebhook = require('../services/metaLeadWebhook.service').createMetaLeadWebhookHandlers();

async function dedupeAndCreateLead(leadPayload, rawPayload = {}, attributionSteps = {}, options = {}) {
  const normalizedEmail = normalizeEmail(leadPayload.email);
  const normalizedPhone = normalizePhone(leadPayload.telefono);
  const dedupeCutoff = new Date(Date.now() - (DEDUPE_WINDOW_HOURS * 60 * 60 * 1000));

  const payload = {
    ...leadPayload,
    email: normalizedEmail,
    email_hash: normalizedEmail ? hashValue(normalizedEmail) : null,
    telefono: normalizedPhone || leadPayload.telefono || null,
    phone_hash: normalizedPhone ? hashValue(normalizedPhone) : null
  };

  const deliveryScope = payload.external_source === 'wordpress_elementor' && payload.clinica_id
    ? { clinica_id: payload.clinica_id } : {};

  const createLead = async (transaction = null) => {
    const queryOptions = transaction ? { transaction } : {};
    if (payload.external_source && payload.external_id) {
      const existingExternal = await LeadIntake.findOne({
        where: { ...deliveryScope, external_source: payload.external_source, external_id: payload.external_id, archived_at: null },
        ...queryOptions,
      });
      if (existingExternal) {
        const err = new Error('Lead duplicado (external_id)');
        err.status = 409;
        err.existingId = existingExternal.id;
        throw err;
      }
    }

    if (payload.event_id) {
      const existing = await LeadIntake.findOne({
        where: { ...deliveryScope, event_id: payload.event_id, archived_at: null },
        ...queryOptions,
      });
      if (existing) {
        const err = new Error('Lead duplicado (event_id)');
        err.status = 409;
        err.existingId = existing.id;
        throw err;
      }
    }

    if (normalizedPhone || normalizedEmail) {
      const dedupeWhere = {
        ...deliveryScope,
        archived_at: null,
        created_at: { [Op.gte]: dedupeCutoff },
        [Op.or]: []
      };
      if (normalizedPhone) dedupeWhere[Op.or].push({ phone_hash: payload.phone_hash });
      if (normalizedEmail) dedupeWhere[Op.or].push({ email_hash: payload.email_hash });
      if (dedupeWhere[Op.or].length > 0) {
        const existingRecent = await LeadIntake.findOne({ where: dedupeWhere, ...queryOptions });
        if (existingRecent) {
          const err = new Error('Lead duplicado (contacto reciente)');
          err.status = 409;
          err.existingId = existingRecent.id;
          throw err;
        }
      }
    }

    return LeadIntake.create(payload, queryOptions);
  };

  if (options.quickChatOutbox === true) {
    const persisted = await persistLeadAuditAndQuickChatOutbox({
      createLead,
      rawPayload,
      attributionSteps,
      persistWebSignals: options.webSignals?.requests.length
        ? (lead, transaction) => persistWebSignalJobs(lead, options.webSignals, { transaction }) : undefined,
    });
    if (typeof options.onQuickChatOutboxCreated === 'function') {
      options.onQuickChatOutboxCreated(persisted);
    }
    return persisted.lead;
  }

  if (options.webSignals?.requests.length) {
    return persistLeadAndWebSignals({ createLead, rawPayload, attributionSteps, plan: options.webSignals, models: db });
  }

  const lead = await createLead();

  try {
    await LeadAttributionAudit.create({
      lead_intake_id: lead.id,
      raw_payload: rawPayload || {},
      attribution_steps: attributionSteps || {}
    });
  } catch (auditErr) {
    console.warn('⚠️ No se pudo registrar la auditoría de LeadIntake:', auditErr.message || auditErr);
  }

  return lead;
}

exports.ingestLead = asyncHandler(async (req, res) => {
  return await googleCutoverAdmission.run('intake_leads', async () => {

  const body = req.body || {};
  const eventId = (req.headers[EVENT_ID_HEADER] || body?.event_id || body?.eventId || null) || null;

  const {
    clinica_id,
    clinic_id,
    grupo_clinica_id,
    group_id,
    campana_id,
    channel,
    source,
    source_detail,
    clinic_match_source,
    clinic_match_value,
    utm_source,
    utm_medium,
    utm_campaign,
    utm_content,
    utm_term,
    gclid,
    gbraid,
    wbraid,
    ga_client_id,
    google_ads_customer_id,
    google_ads_campaign_id,
    fbclid,
    ttclid,
    referrer,
    page_url,
    landing_url,
    user_agent,
    ip,
    nombre,
    email,
    telefono,
    notas,
    status_lead,
    consentimiento_canal,
    consent_basis,
    consent_captured_at,
    consent_source,
    consent_version,
    external_source,
    external_id
  } = body;

  // Compat: intake.js usa clinic_id; el backend histórico usa clinica_id
  const explicitClinicIdRaw = coalesce(clinica_id, clinic_id, body.clinicaId, body.clinicId);
  const explicitClinicId = parseInteger(explicitClinicIdRaw);
  const explicitGroupId = parseInteger(coalesce(grupo_clinica_id, group_id, body.grupoClinicaId, body.groupId));
  let clinicaIdParsed = explicitClinicId;
  let grupoClinicaIdParsed = explicitGroupId;
  const webLandingAttribution = req.webLandingEventAttribution
    && typeof req.webLandingEventAttribution === 'object'
    && !Array.isArray(req.webLandingEventAttribution)
    ? req.webLandingEventAttribution
    : await resolveWebLandingAttribution({ body, models: db });
  if (webLandingAttribution) {
    clinicaIdParsed = webLandingAttribution.clinic_id;
    grupoClinicaIdParsed = webLandingAttribution.group_id;
  }
  const normalizedSourceForRouting = SOURCES.has(source) ? source : null;
  let canResolveGroupClinicHint = explicitClinicId === null && explicitGroupId !== null;
  const campanaIdParsed = parseInteger(campana_id);
  const attribution = body?.attribution || {};
  const leadData = body?.lead_data || {};
  const formSubmission = normalizeFormSubmission(body?.form_submission || body?.formSubmission);
  const webLandingInterest = webLandingAttribution
    ? resolveWebLandingInterest(webLandingAttribution, formSubmission?.fields || {}) : null;
  if (webLandingAttribution && formSubmission?.fields) {
    // Only the published revision supplies the human label; ignore browser labels.
    delete formSubmission.fields.interest_label;
    if (webLandingInterest) formSubmission.fields.interest_label = webLandingInterest.label;
  }
  const formLeadData = extractLeadDataFromFormFields(formSubmission?.fields || {});
  const clinicNameHint = extractClinicLabelHint(body, leadData, formLeadData, formSubmission?.fields || {});

  // Validación por dominio + HMAC por clínica/grupo cuando hay IntakeConfig guardada.
  // Fallback legacy: INTAKE_WEB_SECRET solo se usa si NO existe configuración.
  const pageUrlForDomain = coalesce(
    attribution.page_url,
    body.page_url,
    body.pageUrl,
    attribution.landing_url,
    body.landing_url,
    body.landingUrl
  );
  const derivedDomain = getHostnameFromUrl(pageUrlForDomain || '');
  const domain = normalizeDomain(body.domain || derivedDomain) || '';

  // Resolución automática de clínica por activo publicitario (Meta / Google Ads)
  let clinicMatchSource = clinic_match_source || null;
  let clinicMatchValue = clinic_match_value || null;
  if (webLandingAttribution) {
    clinicMatchSource = 'clinicaclick_web_publication';
    clinicMatchValue = webLandingAttribution.publication_id;
  }

  let clinicCfg = null;
  let groupCfg = null;
  let domainCfg = null;
  if (clinicaIdParsed !== null) {
    clinicCfg = await IntakeConfig.findOne({ where: { clinic_id: clinicaIdParsed }, raw: true });
  }
  if (grupoClinicaIdParsed !== null) {
    groupCfg = await IntakeConfig.findOne({ where: { group_id: grupoClinicaIdParsed, assignment_scope: 'group' }, raw: true });
  }
  if (domain) {
    domainCfg = await IntakeConfig.findOne({
      where: db.Sequelize.literal(`JSON_CONTAINS(COALESCE(domains,'[]'), '\"${domain.toLowerCase()}\"') AND assignment_scope='clinic'`),
      order: [['created_at', 'ASC'], ['id', 'ASC']],
    });
    if (!domainCfg) {
      domainCfg = await IntakeConfig.findOne({
        where: db.Sequelize.literal(`JSON_CONTAINS(COALESCE(domains,'[]'), '\"${domain.toLowerCase()}\"') AND assignment_scope='group'`),
        order: [['created_at', 'ASC'], ['id', 'ASC']],
      });
    }
    if (domainCfg) domainCfg = domainCfg.get ? domainCfg.get({ plain: true }) : domainCfg;
  }

  ({ clinicCfg, groupCfg, domainCfg } = await resolveEffectivePublicIntakeRecords({
    clinicCfg,
    groupCfg,
    domainCfg,
    clinicId: clinicaIdParsed,
    groupId: grupoClinicaIdParsed,
    models: db,
  }));
  [clinicCfg, groupCfg, domainCfg] = await Promise.all([
    withRuntimeTransitionHmacs(clinicCfg),
    withRuntimeTransitionHmacs(groupCfg),
    withRuntimeTransitionHmacs(domainCfg),
  ]);
  const providedSignature = req.headers[SIGNATURE_HEADER] || req.headers[SIGNATURE_HEADER_SHA];
  const artifactRuntime = await runtimeConfigFromArtifactHeader(req, [clinicCfg, groupCfg, domainCfg]);
  if (artifactRuntime.present && !artifactRuntime.config) {
    return res.status(409).json({ message: 'La versión web publicada ya no está autorizada.', code: 'intake_web_artifact_not_authorized' });
  }
  const cfg = artifactRuntime.config || pickMatchingIntakeConfig({
    req,
    providedSignature,
    clinicCfg,
    groupCfg,
    domainCfg
  });

  if (cfg && Array.isArray(cfg.domains) && cfg.domains.length > 0) {
    if (!domain || !isDomainAllowed(cfg.domains, domain)) {
      return res.status(403).json({ message: 'Domain not allowed' });
    }
  }

  const intakeAuthentication = authenticatePublicIntakeRequest({
    req,
    config: cfg,
    fallbackSecret: process.env.INTAKE_WEB_SECRET,
  });
  if (!intakeAuthentication.ok) {
    return res.status(intakeAuthentication.status).json({
      message: intakeAuthentication.message,
      code: intakeAuthentication.code,
    });
  }
  req.publicIntakeAuthentication = intakeAuthentication.source;

  // Si el widget llega a nivel grupo y además recibimos nombre de clínica, ese dato
  // debe tener prioridad sobre el fallback por dominio o por clínica por defecto.
  const domainClinicId = parseInteger(domainCfg?.clinic_id);
  const domainGroupId = parseInteger(domainCfg?.group_id);
  if (!grupoClinicaIdParsed && domainGroupId !== null) {
    grupoClinicaIdParsed = domainGroupId;
  }

  // Runtime 3.2.1 conserva la sede solo en chat_state; 3.2.3 también la replica
  // como clinic_id. En scope de grupo validamos ambos caminos y, si llegan los
  // dos valores, exigimos que coincidan antes de confiar en ellos.
  const chatGroupConfigRecord = [cfg, groupCfg, domainCfg]
    .find((record) => record?.assignment_scope === 'group') || null;
  // A published Web landing has already resolved and validated its clinic in
  // the server-side publication bridge. Reinterpreting that canonical clinic
  // as a browser-submitted chat location would lose the authoritative
  // `clinicaclick_web_publication` attribution (and needlessly validate the
  // same group membership twice).
  const mustValidateGroupChatLocation = !webLandingAttribution && (
    clinicaIdParsed === null || cfg?.assignment_scope === 'group'
  );
  if (mustValidateGroupChatLocation) {
    const chatClinicSelection = await resolveChatStateClinicSelection({
      body,
      requestedGroupId: grupoClinicaIdParsed,
      submittedClinicId: explicitClinicIdRaw,
      configRecord: chatGroupConfigRecord,
      findClinicById: (candidateClinicId) => Clinica.findOne({
        where: { id_clinica: candidateClinicId },
        attributes: ['id_clinica', 'grupoClinicaId', 'estado_clinica'],
        raw: true,
      }),
    });
    if (chatClinicSelection.matched) {
      clinicaIdParsed = chatClinicSelection.clinicId;
      grupoClinicaIdParsed = chatClinicSelection.groupId;
      clinicMatchSource = 'chat_location';
      clinicMatchValue = String(chatClinicSelection.clinicId);
    } else if (chatClinicSelection.hasCandidate) {
      return res.status(422).json({
        success: false,
        error: 'invalid_chat_location',
        message: 'La sede seleccionada no es válida para este formulario',
      });
    }
  }

  let preserveGoogleGroupScope = false;
  if (clinicaIdParsed === null && normalizedSourceForRouting === 'google_ads') {
    const googleRoute = await resolveGoogleLeadRoute({
      body,
      currentGroupId: grupoClinicaIdParsed,
      accountModel: ClinicGoogleAdsAccount,
      assignmentModel: db.ExternalCampaignAssignment,
    });
    if (googleRoute.matched) {
      if (googleRoute.groupId !== null) {
        grupoClinicaIdParsed = googleRoute.groupId;
        canResolveGroupClinicHint = true;
      }
      if (googleRoute.clinicId !== null) {
        clinicaIdParsed = googleRoute.clinicId;
        clinicMatchSource = googleRoute.matchSource;
        clinicMatchValue = googleRoute.matchValue;
      }
      preserveGoogleGroupScope = googleRoute.preserveGroupScope;
    }
  }

  if (
    clinicaIdParsed === null
    && grupoClinicaIdParsed !== null
    && clinicNameHint
  ) {
    const groupClinics = await Clinica.findAll({
      where: { grupoClinicaId: grupoClinicaIdParsed },
      attributes: ['id_clinica', 'grupoClinicaId', 'nombre_clinica', 'estado_clinica'],
      raw: true,
    });

    const authoritativeGroupConfig = chatGroupConfigRecord?.assignment_scope === 'group'
      ? chatGroupConfigRecord
      : null;
    if (authoritativeGroupConfig) {
      const configuredClinicMatch = resolveConfiguredFormClinicLocation({
        hint: clinicNameHint,
        requestedGroupId: grupoClinicaIdParsed,
        configRecord: authoritativeGroupConfig,
        clinics: groupClinics,
      });
      if (configuredClinicMatch.matched) {
        clinicaIdParsed = configuredClinicMatch.clinicId;
        clinicMatchSource = clinicMatchSource || 'configured_location_label';
        clinicMatchValue = clinicMatchValue || clinicNameHint;
      } else if (configuredClinicMatch.hasCandidate) {
        return res.status(422).json({
          success: false,
          error: 'invalid_form_location',
          reason: configuredClinicMatch.reason || 'invalid_location',
          message: 'La sede seleccionada no es válida para este formulario',
        });
      }
    } else if (canResolveGroupClinicHint) {
      // Compatibilidad con instalaciones legacy sin configuración de sedes.
      const clinicMatcher = buildClinicMatcher(groupClinics, {
        allowFallback: true,
        requireDelimiter: false,
      });
      const clinicMatch = clinicMatcher.matchFromText(clinicNameHint, {
        source: 'clinic_name_field',
      });
      const matchedClinicId = parseInteger(clinicMatch?.match?.clinic?.id);
      if (matchedClinicId !== null) {
        clinicaIdParsed = matchedClinicId;
        clinicMatchSource = clinicMatchSource || 'clinic_name_field';
        clinicMatchValue = clinicMatchValue || clinicNameHint;
      }
    }
  }

  if (clinicaIdParsed === null && grupoClinicaIdParsed !== null && pageUrlForDomain) {
    const pageClinic = await resolveClinicByPageUrlWithinGroup(
      grupoClinicaIdParsed,
      pageUrlForDomain,
      chatGroupConfigRecord,
    );
    if (pageClinic) {
      clinicaIdParsed = parseInteger(pageClinic.id_clinica);
      clinicMatchSource = clinicMatchSource || 'page_url';
      clinicMatchValue = clinicMatchValue || pageUrlForDomain;
    }
  }

  if (!clinicaIdParsed && domainClinicId !== null) {
    clinicaIdParsed = domainClinicId;
    clinicMatchSource = clinicMatchSource || 'intake_domain';
    clinicMatchValue = clinicMatchValue || domain;
  }

  if (clinicaIdParsed === null && grupoClinicaIdParsed !== null && !preserveGoogleGroupScope) {
    const fallbackClinicId = await resolveFallbackClinicForGroup(grupoClinicaIdParsed);
    if (fallbackClinicId !== null) {
      clinicaIdParsed = fallbackClinicId;
      clinicMatchSource = clinicMatchSource || 'group_default_clinic';
      clinicMatchValue = clinicMatchValue || String(grupoClinicaIdParsed);
    }
  }

  if (clinicaIdParsed !== null && grupoClinicaIdParsed === null) {
    const clinicScope = await Clinica.findOne({
      where: { id_clinica: clinicaIdParsed },
      attributes: ['id_clinica', 'grupoClinicaId'],
      raw: true,
    });
    if (clinicScope?.grupoClinicaId) {
      grupoClinicaIdParsed = parseInteger(clinicScope.grupoClinicaId);
    }
  }

  const utmSource = coalesce(attribution.utm_source, utm_source);
  const utmMedium = coalesce(attribution.utm_medium, utm_medium);
  const utmCampaign = coalesce(attribution.utm_campaign, utm_campaign);
  const utmContent = coalesce(attribution.utm_content, utm_content);
  const utmTerm = coalesce(attribution.utm_term, utm_term);
  const gclidValue = coalesce(attribution.gclid, gclid);
  const gbraidValue = coalesce(attribution.gbraid, gbraid, body.gBraid);
  const wbraidValue = coalesce(attribution.wbraid, wbraid, body.wBraid);
  const gaClientIdValue = coalesce(attribution.ga_client_id, attribution.client_id, ga_client_id, body.gaClientId, body.client_id);
  const pageUrlValue = coalesce(attribution.page_url, page_url, body.pageUrl);
  const landingUrlValue = coalesce(attribution.landing_url, landing_url, body.landingUrl);
  // Una landing publicada nunca puede persistir IDs de Google elegidos por el
  // navegador. El resolver ya los ha contrastado contra la cuenta y la
  // asignación de campaña autorizadas para la clínica canónica.
  const googleAdsCustomerIdValue = webLandingAttribution
    ? (webLandingAttribution.google_ads_customer_id || null)
    : coalesce(
        attribution.ccGadsCustomerId,
        attribution.google_ads_customer_id,
        attribution.googleAdsCustomerId,
        attribution.cc_gads_customer_id,
        google_ads_customer_id,
        body.googleAdsCustomerId,
        body.cc_gads_customer_id,
        body.ccGadsCustomerId,
        body.customer_id,
        body.google_customer_id
      );
  const googleAdsCampaignIdValue = webLandingAttribution
    ? (webLandingAttribution.google_ads_campaign_id || null)
    : resolveGoogleAdsCampaignId({
        ccCandidates: [
          attribution.cc_gads_campaign_id,
          body.cc_gads_campaign_id,
        ],
        canonicalCandidates: [
          attribution.google_ads_campaign_id,
          google_ads_campaign_id,
          body.google_campaign_id,
        ],
        gadCandidates: [
          attribution.gad_campaignid,
          body.gad_campaignid,
          body.gadCampaignId,
        ],
        urls: [pageUrlValue, landingUrlValue],
      });
  const fbclidValue = coalesce(attribution.fbclid, fbclid);
  const ttclidValue = coalesce(attribution.ttclid, ttclid);
  const referrerValue = coalesce(attribution.referrer, referrer);

  const leadNombre = sanitizeText(coalesce(leadData.nombre, formLeadData.nombre, nombre));
  const leadEmail = coalesce(leadData.email, formLeadData.email, email);
  const leadTelefono = coalesce(leadData.telefono, formLeadData.telefono, telefono);
  const leadNotas = sanitizeLeadNoteText(webLandingInterestNote(coalesce(leadData.notas, notas), webLandingInterest));
  const consentValue = coalesce(req.body?.consent, consentimiento_canal);
  const derivedConsentMetadata = deriveLeadConsentMetadata(consentValue);
  const isCompletedChatbotLead = isCompletedChatbotLeadRequest(body);
  const isDirectQuickChatSummary = isQuickChatSummaryRequest(body);
  const isQuickChatOutboxLead = isCompletedChatbotLead || isDirectQuickChatSummary;
  if (isQuickChatOutboxLead) {
    const quickChatContact = validateQuickChatContact({
      body,
      lead: {
        telefono: leadTelefono,
        email: leadEmail,
      },
    });
    if (!quickChatContact.phone_valid || !quickChatContact.email_valid) {
      const invalidPhone = !quickChatContact.phone_valid;
      return res.status(422).json({
        id: null,
        quickchat_summary_saved: false,
        error: invalidPhone ? 'quickchat_phone_invalid' : 'quickchat_email_invalid',
        message: invalidPhone
          ? 'Introduce un teléfono válido de entre 9 y 15 dígitos'
          : 'Introduce un email válido o deja el campo vacío',
      });
    }
  }

  if (clinicaIdParsed !== null) {
    const clinic = await Clinica.findOne({ where: { id_clinica: clinicaIdParsed } });
    if (!clinic) {
      return res.status(400).json({ message: 'La clínica indicada no existe' });
    }
  }

  if (grupoClinicaIdParsed !== null) {
    const group = await GrupoClinica.findOne({ where: { id_grupo: grupoClinicaIdParsed } });
    if (!group) {
      if (clinicaIdParsed !== null) {
        console.warn('⚠️ Intake lead con clínica válida pero grupo no resoluble; se continúa sin group_id', {
          clinic_id: clinicaIdParsed,
          group_id: grupoClinicaIdParsed,
          event_id: eventId || null
        });
        grupoClinicaIdParsed = null;
      } else {
        return res.status(400).json({ message: 'El grupo indicado no existe' });
      }
    }
  }

  if (campanaIdParsed !== null && Campana) {
    const camp = await Campana.findByPk(campanaIdParsed);
    if (!camp) {
      return res.status(400).json({ message: 'La campaña indicada no existe' });
    }
  }

  const normalizedChannel = CHANNELS.has(channel) ? channel : 'unknown';
  const normalizedSource = normalizedSourceForRouting;
  const normalizedStatus = STATUSES.has(status_lead) ? status_lead : 'nuevo';

  const normalizedEmail = normalizeEmail(leadEmail);
  const normalizedPhone = normalizePhone(leadTelefono);
  const payloadHash = hashValue(stableStringify(req.body || {}));
  const externalSource = external_source || source || null;
  const externalId = external_id || req.body?.meta_lead_id || req.body?.google_lead_id || req.body?.form_id || eventId || null;

  if (!clinicaIdParsed && normalizedSource === 'meta_ads') {
    const pageId = coalesce(req.body?.page_id, req.body?.pageId, req.body?.page?.id, req.body?.payload?.page_id);
    const adAccountId = coalesce(req.body?.ad_account_id, req.body?.adAccountId, req.body?.payload?.ad_account_id);

    let assetFound = null;

    if (pageId) {
      assetFound = await ClinicMetaAsset.findOne({
        where: { metaAssetId: String(pageId), assetType: 'facebook_page', isActive: true }
      });
      if (assetFound) {
        clinicaIdParsed = assetFound.clinicaId || clinicaIdParsed;
        grupoClinicaIdParsed = assetFound.grupoClinicaId || grupoClinicaIdParsed;
        clinicMatchSource = clinicMatchSource || 'meta_page';
        clinicMatchValue = clinicMatchValue || String(pageId);
      }
    }

    if (!clinicaIdParsed && adAccountId) {
      const asset = await ClinicMetaAsset.findOne({
        where: { metaAssetId: String(adAccountId), assetType: 'ad_account', isActive: true }
      });
      if (asset) {
        assetFound = asset;
        clinicaIdParsed = asset.clinicaId || clinicaIdParsed;
        grupoClinicaIdParsed = asset.grupoClinicaId || grupoClinicaIdParsed;
        clinicMatchSource = clinicMatchSource || 'meta_ad_account';
        clinicMatchValue = clinicMatchValue || String(adAccountId);
      }
    }

    // Si no hay activo configurado para la página/cuenta, no ingerimos para evitar saturar
    if (!clinicaIdParsed && (pageId || adAccountId)) {
      return res.status(202).json({
        message: 'Lead descartado: activo Meta no conectado en Settings',
        page_id: pageId ? String(pageId) : null,
        ad_account_id: adAccountId ? String(adAccountId) : null
      });
    }
  }

  if (clinicaIdParsed === null && grupoClinicaIdParsed === null) {
    return res.status(202).json({
      message: 'Lead descartado: no se pudo resolver clínica o grupo',
      source: normalizedSource || null,
      clinic_match_source: clinicMatchSource || null,
      clinic_match_value: clinicMatchValue || null
    });
  }

  let metaWebIdentity = null;
  if (WEB_LEAD_SOURCES.includes(normalizedSource) && externalSource !== 'meta_leadgen' && clinicaIdParsed && !isDirectQuickChatSummary) {
    try {
      metaWebIdentity = await resolveMetaWebAdvertisingIdentity({ models: db, clinicId: clinicaIdParsed, recordId: cfg?.id,
        attribution: extractMetaWebAttribution(body), eventSourceUrl: pageUrlValue || landingUrlValue });
    } catch (error) {
      // Attribution is optional for reception. Never drop a form because its advertising context is unresolved.
      console.warn('Meta web attribution unavailable:', /^workspace_/.test(error.code || '') ? error.code : 'workspace_meta_attribution_unavailable');
    }
  }
  let webAdIdentity = null;
  if (clinicaIdParsed && !isDirectQuickChatSummary) {
    try {
      webAdIdentity = await resolveWorkspaceWebAdIdentity({ models: db, body, clinicId: clinicaIdParsed, recordId: cfg?.id,
        source: normalizedSource, externalSource, metaIdentity: metaWebIdentity, eventSourceUrl: pageUrlValue || landingUrlValue });
    } catch (error) {
      console.warn('Web ad attribution unavailable:', /^workspace_/.test(error.code || '') ? error.code : 'workspace_web_ad_attribution_unavailable');
    }
  }
  const leadPayload = {
    event_id: eventId,
    clinica_id: clinicaIdParsed,
    grupo_clinica_id: grupoClinicaIdParsed,
    campana_id: campanaIdParsed,
    channel: metaWebIdentity || webAdIdentity ? 'paid' : normalizedChannel,
    source: normalizedSource,
    source_detail: source_detail || null,
    clinic_match_source: clinicMatchSource,
    clinic_match_value: clinicMatchValue,
    utm_source: utmSource || null,
    utm_medium: utmMedium || null,
    utm_campaign: utmCampaign || null,
    utm_content: utmContent || null,
    utm_term: utmTerm || null,
    gclid: gclidValue || null,
    gbraid: gbraidValue || null,
    wbraid: wbraidValue || null,
    ga_client_id: gaClientIdValue || null,
    google_ads_customer_id: googleAdsCustomerIdValue || null,
    google_ads_campaign_id: googleAdsCampaignIdValue || null,
    fbclid: fbclidValue || null,
    ttclid: ttclidValue || null,
    referrer: referrerValue || null,
    page_url: pageUrlValue || null,
    landing_url: landingUrlValue || null,
    user_agent: coalesce(user_agent, req.headers['user-agent']) || null,
    ip: coalesce(ip, req.headers['x-forwarded-for'], req.socket?.remoteAddress) || null,
    nombre: leadNombre || null,
    email: leadEmail || null,
    telefono: leadTelefono || null,
    notas: leadNotas || null,
    status_lead: normalizedStatus,
    consentimiento_canal: consentValue || null,
    consent_basis: consent_basis || derivedConsentMetadata.basis || null,
    consent_captured_at: consent_captured_at
      ? parseDate(consent_captured_at)
      : derivedConsentMetadata.capturedAt,
    consent_source: consent_source || derivedConsentMetadata.source || pageUrlValue || landingUrlValue || null,
    consent_version: consent_version || derivedConsentMetadata.version || null,
    external_source: externalSource,
    external_id: externalId,
    web_project_id: webLandingAttribution?.project_id || null,
    web_revision_id: webLandingAttribution?.revision_id || null,
    web_page_id: webLandingAttribution?.page_id || null,
    web_publication_id: webLandingAttribution?.publication_id || null,
    web_artifact_id: webLandingAttribution?.artifact_id || null,
    web_form_id: webLandingAttribution?.form_id || null,
    intake_payload_hash: payloadHash
  };

  let quickChatOutboxJob = null;
  let lead;
  let dedupeConflict = null;
  let shouldEmitLeadCreated = false;
  const requestedEventName = String(coalesce(body.event_name, body.eventName) || '').trim().toLowerCase();
  const receivedPhoneContact = !isQuickChatOutboxLead && !formSubmission && normalizedSource === 'web'
    && leadPayload.source_detail === 'tel_modal' && requestedEventName === 'contact'
    && Boolean(clinicaIdParsed && pageUrlValue && /^\d{9,15}$/.test(normalizePhone(leadTelefono) || ''))
    && ['intake_config_hmac', 'intake_runtime_transition_hmac'].includes(intakeAuthentication.source);
  const leadAttributionSteps = buildWebLandingAttributionSteps(webLandingAttribution, {
    ...(metaWebIdentity ? { advertising_identity: metaWebIdentity } : {}),
    ...(webAdIdentity ? { web_ad_identity: webAdIdentity } : {}),
    ...(receivedPhoneContact ? { web_contact_receipt: 'tel_modal' } : {}),
    clinic_match_source: clinicMatchSource || null,
    clinic_match_value: clinicMatchValue || null,
    resolved_clinic_id: clinicaIdParsed,
    resolved_group_id: grupoClinicaIdParsed,
  });
  const normalizedEventNameForCapi =
    requestedEventName === 'contact' ? 'Contact' :
      requestedEventName === 'schedule' ? 'Schedule' :
        requestedEventName === 'purchase' ? 'Purchase' :
          'Lead';
  const webSignalPlan = isDirectQuickChatSummary ? null : await prepareWebSignals({ models: db, lead: leadPayload,
    recordId: cfg?.id, metaIdentity: metaWebIdentity, eventName: normalizedEventNameForCapi });
  if (webSignalPlan?.reviewFailed) console.warn('workspace_web_signal_preparation_unavailable');
  try {
    lead = await dedupeAndCreateLead(leadPayload, req.body || {}, leadAttributionSteps, {
      quickChatOutbox: isQuickChatOutboxLead,
      webSignals: webSignalPlan,
      onQuickChatOutboxCreated: ({ job }) => {
        quickChatOutboxJob = job || null;
      },
    });
    shouldEmitLeadCreated = true;
  } catch (err) {
    if (err.status === 422 && isQuickChatOutboxLead) {
      return res.status(422).json({
        id: null,
        quickchat_summary_saved: false,
        error: err.code || 'invalid_quickchat_contact',
        message: err.message,
      });
    }
    if (err.status === 409) {
      dedupeConflict = err;
      lead = err.existingId ? await LeadIntake.findByPk(err.existingId) : null;
      if (lead) {
        const leadUpdates = {};
        if (!lead.clinica_id && clinicaIdParsed !== null) {
          leadUpdates.clinica_id = clinicaIdParsed;
        }
        if (!lead.grupo_clinica_id && grupoClinicaIdParsed !== null) {
          leadUpdates.grupo_clinica_id = grupoClinicaIdParsed;
        }
        if (!lead.clinic_match_source && clinicMatchSource) {
          leadUpdates.clinic_match_source = clinicMatchSource;
        }
        if (!lead.clinic_match_value && clinicMatchValue) {
          leadUpdates.clinic_match_value = clinicMatchValue;
        }
        if (isQuickChatOutboxLead) {
          try {
            const persisted = await persistExistingLeadAuditAndQuickChatOutbox({
              leadId: lead.id,
              rawPayload: req.body || {},
              attributionSteps: leadAttributionSteps,
              leadUpdates,
            });
            lead = persisted.lead;
            quickChatOutboxJob = persisted.job || null;
            shouldEmitLeadCreated = Object.keys(leadUpdates).length > 0;
          } catch (outboxError) {
            if (outboxError.status === 422) {
              return res.status(422).json({
                id: null,
                quickchat_summary_saved: false,
                error: outboxError.code || 'invalid_quickchat_contact',
                message: outboxError.message,
              });
            }
            throw outboxError;
          }
        } else if (Object.keys(leadUpdates).length) {
          await lead.update(leadUpdates);
          shouldEmitLeadCreated = true;
        }
      }
    } else {
      throw err;
    }
  }

  if (lead && shouldEmitLeadCreated && !dedupeConflict) {
    void require('../services/leadCreatedRealtime.service').publishLeadDirectorAlert(lead);
  }

  // Ambos contratos del widget dejan audit + JobRequest en el mismo commit,
  // también cuando el lead se deduplica. El fast path consume ese mismo job;
  // nunca materializa por una segunda vía lateral.
  let quickChatFastPathOutcome = null;
  if (isQuickChatOutboxLead && lead && quickChatOutboxJob?.id) {
    try {
      quickChatFastPathOutcome = await triggerIntakeQuickChatSummaryFastPath(quickChatOutboxJob.id);
    } catch (summaryError) {
      // Defensa final: el servicio relee JobRequest incluso si triggerImmediate
      // falla. Si también fallase esta envoltura, solo sabemos que el outbox fue
      // confirmado; no inventamos un estado pending/waiting.
      quickChatFastPathOutcome = {
        quickchat_summary_saved: false,
        quickchat_summary_queued: false,
        quickchat_summary_outcome_unknown: true,
        quickchat_summary_state: 'unknown_durable',
        job_status: null,
      };
      console.warn('⚠️ No se pudo consumir inmediatamente el outbox QuickChat:', summaryError.message || summaryError);
    }
  }

  // Esta segunda acción pública termina aquí: representa solo el resumen
  // interno y jamás invoca Meta CAPI, Google Ads ni una salida de WhatsApp.
  if (lead && shouldEmitLeadCreated && String(cleanString(lead.source) || '').toLowerCase() !== 'call_click') {
    try {
      await leadAutoReplyService.enqueueForLead({
        lead,
        eventKind: 'write',
        eventAt: lead.created_at || lead.createdAt || new Date(),
      });
    } catch (automationError) {
      console.warn('⚠️ No se pudo encolar la respuesta automática del lead:', automationError.message || automationError);
    }
  }

  if (isDirectQuickChatSummary) {
    if (lead && shouldEmitLeadCreated) {
      try {
        await emitLeadSocketEvent('lead:created', buildLeadCreatedSocketPayload(lead), {
          clinicId: lead.clinica_id || clinicaIdParsed,
          groupId: lead.grupo_clinica_id || grupoClinicaIdParsed,
        });
      } catch (emitErr) {
        console.warn('⚠️ No se pudo emitir lead:created:', emitErr.message || emitErr);
      }
    }

    if (quickChatFastPathOutcome?.quickchat_summary_saved === true) {
      return res.status(dedupeConflict ? 200 : 201).json({
        id: lead?.id || dedupeConflict?.existingId,
        deduped: !!dedupeConflict,
        quickchat_summary_sent: true,
        quickchat_summary_saved: true,
        quickchat_summary_queued: false,
        quickchat_summary_stale: quickChatFastPathOutcome.stale === true,
        quickchat_summary_created: quickChatFastPathOutcome.created,
        conversation_id: quickChatFastPathOutcome.conversation_id,
        message_id: quickChatFastPathOutcome.message_id,
      });
    }

    if (quickChatFastPathOutcome?.quickchat_summary_queued === true) {
      return res.status(202).json({
        id: lead?.id || dedupeConflict?.existingId || null,
        deduped: !!dedupeConflict,
        quickchat_summary_sent: false,
        quickchat_summary_saved: false,
        quickchat_summary_queued: true,
        job_status: quickChatFastPathOutcome.job_status,
      });
    }

    if (quickChatFastPathOutcome?.quickchat_summary_outcome_unknown === true) {
      return res.status(202).json({
        id: lead?.id || dedupeConflict?.existingId || null,
        deduped: !!dedupeConflict,
        quickchat_summary_sent: false,
        quickchat_summary_saved: false,
        quickchat_summary_queued: false,
        quickchat_summary_outcome_unknown: true,
        quickchat_summary_state: 'unknown_durable',
      });
    }

    const terminalHttpStatus = Number(quickChatFastPathOutcome?.http_status);
    const safeTerminalStatus = Number.isInteger(terminalHttpStatus)
      && terminalHttpStatus >= 400
      && terminalHttpStatus < 500
      ? terminalHttpStatus
      : 500;
    return res.status(safeTerminalStatus).json({
      id: lead?.id || dedupeConflict?.existingId || null,
      deduped: !!dedupeConflict,
      quickchat_summary_sent: false,
      quickchat_summary_saved: false,
      quickchat_summary_queued: false,
      error: quickChatFastPathOutcome?.error_code || 'quickchat_summary_failed',
      message: quickChatFastPathOutcome?.error_message || 'No se pudo crear el resumen QuickChat',
    });
  }

  const embeddedQuickChatSummary = quickChatFastPathOutcome?.quickchat_summary_saved === true
    ? quickChatFastPathOutcome
    : null;

  let formSubmissionEvent = null;
  if (formSubmission && FormSubmissionEvent) {
    try {
      const attributes = {
        clinic_id: lead?.clinica_id || clinicaIdParsed,
        group_id: lead?.grupo_clinica_id || grupoClinicaIdParsed,
        lead_intake_id: lead?.id || null,
        page_url: formSubmission.page_url || pageUrlValue || landingUrlValue || null,
        form_id: formSubmission.form_id || null,
        form_name: formSubmission.form_name || null,
        form_selector: formSubmission.form_selector || null,
        match_domain: normalizeDomain(getHostnameFromUrl(formSubmission.page_url || pageUrlValue || '')),
        source_detail: source_detail || 'web_form',
        email_normalized: normalizedEmail,
        phone_normalized: normalizedPhone,
        fields_json: formSubmission.fields || {},
        payload_json: formSubmission.payload || req.body || {},
        submitted_at: formSubmission.submitted_at || new Date(),
      };
      if (externalSource === 'wordpress_elementor' && lead?.id && eventId) {
        formSubmissionEvent = await db.sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, async transaction => {
          await LeadIntake.findByPk(lead.id, { attributes: ['id'], transaction, lock: transaction.LOCK.UPDATE });
          const existing = await FormSubmissionEvent.findOne({
            where: { lead_intake_id: lead.id,
              [Op.and]: db.Sequelize.where(db.Sequelize.json('payload_json.event_id'), String(eventId)) },
            transaction,
          });
          return existing || FormSubmissionEvent.create(attributes, { transaction });
        });
      } else {
        formSubmissionEvent = await FormSubmissionEvent.create(attributes);
      }

      await enqueueInboundFormSubmissionResume({
        clinicId: lead?.clinica_id || clinicaIdParsed,
        leadId: lead?.id || null,
        email: normalizedEmail,
        phone: normalizedPhone,
        pageUrl: formSubmission.page_url || pageUrlValue || null,
        formId: formSubmission.form_id || null,
        formName: formSubmission.form_name || null,
        formSelector: formSubmission.form_selector || null,
        fields: formSubmission.fields || {},
        submittedAt: formSubmission.submitted_at instanceof Date
          ? formSubmission.submitted_at.toISOString()
          : String(formSubmission.submitted_at || ''),
        formSubmissionEventId: formSubmissionEvent.id,
        sourceDetail: source_detail || 'web_form',
        payload: formSubmission.payload || req.body || {},
      });
    } catch (formErr) {
      if (externalSource === 'wordpress_elementor') {
        console.warn('wordpress_elementor_intake_retry_required');
        return res.status(503).json({ error: 'wordpress_elementor_intake_retry_required' });
      }
      console.warn('⚠️ No se pudo registrar/reanudar envío de formulario:', formErr.message || formErr);
    }
  }

  if (lead && shouldEmitLeadCreated) {
    try {
      await emitLeadSocketEvent('lead:created', buildLeadCreatedSocketPayload(lead), {
        clinicId: lead.clinica_id || clinicaIdParsed,
        groupId: lead.grupo_clinica_id || grupoClinicaIdParsed
      });
    } catch (emitErr) {
      console.warn('⚠️ No se pudo emitir lead:created:', emitErr.message || emitErr);
    }
  }

  // Un cierre `chatbot` deduplicado ya conserva su audit/outbox y no es una
  // nueva conversión publicitaria. Devuelve el outcome del mismo job antes de
  // Meta/Google; el 409 general inferior queda reservado al resto de dedupes.
  if (dedupeConflict && isCompletedChatbotLead) {
    if (quickChatFastPathOutcome?.quickchat_summary_saved === true) {
      return res.status(200).json({
        id: lead?.id || dedupeConflict.existingId,
        deduped: true,
        quickchat_summary_saved: true,
        quickchat_summary_queued: false,
        quickchat_summary_stale: quickChatFastPathOutcome.stale === true,
        quickchat_summary_created: quickChatFastPathOutcome.created,
        conversation_id: quickChatFastPathOutcome.conversation_id,
        message_id: quickChatFastPathOutcome.message_id,
      });
    }
    if (quickChatFastPathOutcome?.quickchat_summary_queued === true) {
      return res.status(202).json({
        id: lead?.id || dedupeConflict.existingId,
        deduped: true,
        quickchat_summary_saved: false,
        quickchat_summary_queued: true,
        job_status: quickChatFastPathOutcome.job_status,
      });
    }
    if (quickChatFastPathOutcome?.quickchat_summary_outcome_unknown === true) {
      return res.status(202).json({
        id: lead?.id || dedupeConflict.existingId,
        deduped: true,
        quickchat_summary_saved: false,
        quickchat_summary_queued: false,
        quickchat_summary_outcome_unknown: true,
        quickchat_summary_state: 'unknown_durable',
      });
    }
    const terminalHttpStatus = Number(quickChatFastPathOutcome?.http_status);
    const safeTerminalStatus = Number.isInteger(terminalHttpStatus)
      && terminalHttpStatus >= 400
      && terminalHttpStatus < 500
      ? terminalHttpStatus
      : 500;
    return res.status(safeTerminalStatus).json({
      id: lead?.id || dedupeConflict.existingId,
      deduped: true,
      quickchat_summary_saved: false,
      quickchat_summary_queued: false,
      error: quickChatFastPathOutcome?.error_code || 'quickchat_summary_failed',
      ...(quickChatFastPathOutcome?.error_message
        ? { message: quickChatFastPathOutcome.error_message }
        : {}),
    });
  }

  if (dedupeConflict) {
    return res.status(409).json({ message: dedupeConflict.message, id: dedupeConflict.existingId, reason: dedupeConflict.message });
  }

  if (!webSignalPlan) {
    const finalClinicCfg = clinicaIdParsed !== null
      ? await IntakeConfig.findOne({ where: { clinic_id: clinicaIdParsed }, raw: true })
      : null;
    const finalGroupCfg = grupoClinicaIdParsed !== null
      ? await IntakeConfig.findOne({ where: { group_id: grupoClinicaIdParsed, assignment_scope: 'group' }, raw: true })
      : null;
    const effectiveTracking = resolveEffectiveTrackingFromRecords({
      clinicId: clinicaIdParsed,
      groupId: grupoClinicaIdParsed,
      selectedRecord: cfg,
      clinicCfg: finalClinicCfg,
      groupCfg: finalGroupCfg
    });
    const metaRuntime = await resolveMetaCapiRuntimeConfig({
      clinicId: clinicaIdParsed,
      groupId: grupoClinicaIdParsed,
      selectedRecord: cfg,
      clinicCfg: finalClinicCfg,
      groupCfg: finalGroupCfg
    });
    const leadConsentModeEnabled = [cfg, finalClinicCfg, finalGroupCfg].some(isConsentModeEnabledForRecord);
    const leadMarketingConsent = normalizeMarketingConsent(coalesce(body.consent, body.consentimiento_canal) || null);
    const allowLeadAdPlatformEvents = !leadConsentModeEnabled || leadMarketingConsent === true;

    // Emitir a Meta CAPI si hay datos mínimos
    try {
      const userData = buildMetaUserData({
        email: leadEmail,
        phone: leadTelefono,
        ip: coalesce(ip, req.headers['x-forwarded-for'], req.socket?.remoteAddress),
        ua: coalesce(user_agent, req.headers['user-agent']),
        externalId: lead.id
      });
      if (allowLeadAdPlatformEvents && Number(lead?.clinica_id) === clinicaIdParsed) {
        await sendMetaEvent({
          webIdentity: await resolveMetaWebLeadIdentity({ models: db, lead }),
          requirePersistedIdentity: true, leadId: lead.id,
          eventName: normalizedEventNameForCapi,
          eventTime: Math.floor(Date.now() / 1000),
          eventId: lead.event_id || `lead-${lead.id}`,
          actionSource: 'website',
          eventSourceUrl: pageUrlValue || landingUrlValue || null,
          clinicId: clinicaIdParsed,
          source: normalizedSource,
          sourceDetail: source_detail || null,
          utmCampaign: utmCampaign || null,
          userData,
          pixelId: metaRuntime.pixelId,
          accessToken: metaRuntime.accessToken,
          signalPolicyRecord: metaRuntime.signalPolicyRecord,
          webPolicyRecord: metaRuntime.webPolicyRecord,
          adAccountId: metaRuntime.adAccountId,
          campaignId: body.meta_ads_campaign_id || null,
          advertisingConsent: leadMarketingConsent
        }, { legacyCapture: true });
      }
    } catch (e) {
      console.warn('⚠️ No se pudo enviar evento Meta CAPI:', e.message || e);
    }

    // Conversión server-side de Google Ads al capturar lead/contact.
    // Siempre que sea posible se atribuye por click id. Para los scopes/eventos
    // autorizados y con consentimiento explícito, la misma petición añade email
    // y teléfono normalizados + SHA-256 como Conversión mejorada; nunca adjunta
    // tratamiento, página sensible ni datos clínicos.
    try {
      const googleCustomData = {
        gclid: gclidValue || null,
        gbraid: gbraidValue || null,
        wbraid: wbraidValue || null,
        client_id: gaClientIdValue || null,
        value: coalesce(body.value, body.conversion_value),
        currency: coalesce(body.currency, body.conversion_currency),
        conversion_time: coalesce(body.conversion_time, body.conversionDateTime, new Date()),
        customer_id: coalesce(googleAdsCustomerIdValue, body.customerId),
        campaign_id: googleAdsCampaignIdValue || null,
        conversion_action: coalesce(body.conversion_action, body.conversionAction),
        conversion_action_id: coalesce(body.conversion_action_id, body.conversionActionId),
        send_to: coalesce(body.send_to, body.sendTo),
        consent: coalesce(body.consent, body.consentimiento_canal)
      };
      await maybeUploadGoogleConversion({
        cfgRecord: cfg,
        signalPolicyRecord: effectiveTracking.google_ads?.config_source === 'group' ? finalGroupCfg : finalClinicCfg,
        googleAdsConfig: effectiveTracking.google_ads,
        eventName: normalizedEventNameForCapi,
        customData: googleCustomData,
        userData: {
          email: leadEmail,
          phone: leadTelefono
        },
        consent: coalesce(body.consent, body.consentimiento_canal),
        eventId: lead.event_id || `lead-${lead.id}`,
        clinicId: clinicaIdParsed,
        groupId: grupoClinicaIdParsed,
        assignmentScope: effectiveTracking.google_ads?.config_source === 'group' ? 'group' : 'clinic',
        allowUpload: allowLeadAdPlatformEvents,
        consentModeEnabled: leadConsentModeEnabled,
        dependencies: { legacyCapture: true }
      });
    } catch (adsErr) {
      console.warn('⚠️ Google Ads upload error (ingestLead):', adsErr.response?.data || adsErr.message || adsErr);
    }
  }

  const quickChatSummaryQueued = isCompletedChatbotLead
    && quickChatFastPathOutcome?.quickchat_summary_queued === true;
  const quickChatSummaryOutcomeUnknown = isCompletedChatbotLead
    && quickChatFastPathOutcome?.quickchat_summary_outcome_unknown === true;
  const quickChatSummaryFailed = isCompletedChatbotLead
    && quickChatFastPathOutcome?.quickchat_summary_saved !== true
    && quickChatFastPathOutcome?.quickchat_summary_queued !== true
    && quickChatFastPathOutcome?.quickchat_summary_outcome_unknown !== true;
  const quickChatTerminalHttpStatus = Number(quickChatFastPathOutcome?.http_status);
  const safeQuickChatTerminalStatus = Number.isInteger(quickChatTerminalHttpStatus)
    && quickChatTerminalHttpStatus >= 400
    && quickChatTerminalHttpStatus < 500
    ? quickChatTerminalHttpStatus
    : 500;
  const ingestResponseStatus = quickChatSummaryQueued || quickChatSummaryOutcomeUnknown
    ? 202
    : (quickChatSummaryFailed ? safeQuickChatTerminalStatus : 201);

  res.status(ingestResponseStatus).json({
    id: lead.id,
    ...(dedupeConflict ? { deduped: true } : {}),
    ...(embeddedQuickChatSummary
      ? {
          quickchat_summary_saved: true,
          quickchat_summary_queued: false,
          quickchat_summary_stale: embeddedQuickChatSummary.stale === true,
          quickchat_summary_created: embeddedQuickChatSummary.created,
          conversation_id: embeddedQuickChatSummary.conversation_id,
          message_id: embeddedQuickChatSummary.message_id,
        }
      : {}),
    ...(quickChatSummaryQueued
      ? {
          quickchat_summary_saved: false,
          quickchat_summary_queued: true,
          job_status: quickChatFastPathOutcome.job_status,
        }
      : {}),
    ...(quickChatSummaryOutcomeUnknown
      ? {
          quickchat_summary_saved: false,
          quickchat_summary_queued: false,
          quickchat_summary_outcome_unknown: true,
          quickchat_summary_state: 'unknown_durable',
        }
      : {}),
    ...(quickChatSummaryFailed
      ? {
          quickchat_summary_saved: false,
          quickchat_summary_queued: false,
          error: quickChatFastPathOutcome?.error_code || 'quickchat_summary_failed',
          ...(quickChatFastPathOutcome?.error_message
            ? { message: quickChatFastPathOutcome.error_message }
            : {}),
        }
      : {}),
  });


  });
});

exports.previewLeadImport = asyncHandler(async (req, res) => {
  if (!(await requireLeadManageForImport(req, res))) return;
  const preview = await previewLeadImport(req.body || {});
  return res.json(preview);
});

exports.executeLeadImport = asyncHandler(async (req, res) => {
  if (!(await requireLeadManageForImport(req, res))) return;
  const result = await executeLeadImport(req.body || {});
  return res.status(201).json(result);
});

// ===========================
// Configuración del snippet
// ===========================

const DEFAULT_CHAT_FLOW = {
  version: '1.0',
  steps: [
    { type: 'message', text: 'Hola. Te ayudamos a pedir cita.' },
    { type: 'input', text: 'Como te llamas?', input_type: 'text', placeholder: 'Tu nombre', field: 'nombre' },
    { type: 'input', text: 'Gracias {{paciente.nombre}}. Cual es tu telefono?', input_type: 'tel', placeholder: 'Tu telefono', field: 'telefono' },
    { type: 'input', text: 'Y tu email? (opcional)', input_type: 'email', placeholder: 'Tu email', field: 'email' },
    { type: 'cta', text: 'Confirma que quieres que te contactemos:', button_text: 'Ok, contactadme' }
  ]
};

const DEFAULT_TEXTS = {
  chat_title: 'WhatsApp',
  chat_welcome: 'Hola. Quieres pedirnos una cita de valoracion sin coste?',
  // Tel modal (bloqueante): capturamos datos antes de abrir tel:
  // Nota: el snippet soporta variables {nombre_clinica} y {telefono}.
  tel_modal_title: 'Conectando con la recepción de {nombre_clinica}',
  tel_modal_subtitle: 'Déjanos tu teléfono por si se pierde la conexión',
  consent_text: 'Acepto la politica de privacidad',
  privacy_url: '/politica-privacidad',
  terms_url: '/terminos-y-condiciones'
};

const DEFAULT_APPEARANCE = {
  position: 'bottom-right',
  icon_type: 'whatsapp',
  icon_color: '#FFFFFF',
  icon_bg_color: '#25D366',
  bubble_text: 'Necesitas ayuda?',
  bubble_enabled: true,
  bubble_delay: 3000,
  bubble_bg_color: '#FFFFFF',
  bubble_text_color: '#1F2937',
  animation: 'bounce',
  header_bg_color: '#075E54',
  header_text_color: '#FFFFFF',
  chat_width: 380,
  chat_height: 520,
  auto_open_delay: 0,
  typing_delay: 1500,
  mobile_fullscreen: true,
  frequency: 'every_visit',
  frequency_hours: 24,
  show_branding: true,
  // Tel modal header color (used for gradient + button styling in snippet)
  tel_modal_header_color: '#3B82F6'
};

const DEFAULT_GOOGLE_ADS = {
  enabled: false,
  customer_id: null,
  conversion_action: null,
  conversion_action_id: null,
  send_to: null,
  currency: 'EUR'
};

const DEFAULT_META_ADS = {
  enabled: true,
  connection_id: null,
  ad_account_id: null,
  pixel_id: null
};

const parseClinicConfigForSchedule = (value) => {
  if (!value) return null;
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch (_error) {
      return null;
    }
  }
  return null;
};

const normalizeDisciplinesFromClinicConfigForFlow = (configuracion) => {
  const cfg = parseClinicConfigForSchedule(configuracion) || {};
  const raw = Array.isArray(cfg.disciplinas) ? cfg.disciplinas : (cfg.disciplina ? [cfg.disciplina] : []);
  return raw
    .map((d) => String(d || '').trim().toLowerCase())
    .filter(Boolean);
};

const matchesTemplateDisciplinesForFlow = (templateDisciplinaCodes, clinicDisciplinaCodes) => {
  const templateCodes = Array.isArray(templateDisciplinaCodes)
    ? templateDisciplinaCodes.map((code) => String(code || '').trim().toLowerCase()).filter(Boolean)
    : [];
  const clinicCodes = Array.isArray(clinicDisciplinaCodes)
    ? clinicDisciplinaCodes.map((code) => String(code || '').trim().toLowerCase()).filter(Boolean)
    : [];

  if (clinicCodes.length === 0) return true;
  if (templateCodes.length === 0) return true;
  return templateCodes.some((code) => clinicCodes.includes(code));
};

const DAY_SHORT_LABELS = {
  0: 'D',
  1: 'L',
  2: 'M',
  3: 'X',
  4: 'J',
  5: 'V',
  6: 'S',
};

const formatOpeningHourTime = (value) => {
  const match = String(value || '').match(/^(\d{1,2}):(\d{2})/);
  if (!match) return String(value || '').trim();
  const hour = String(Number(match[1]));
  const minute = match[2] === '00' ? '' : `:${match[2]}`;
  return `${hour}${minute}`;
};

const formatOpeningHourRanges = (ranges) => {
  const validRanges = (ranges || [])
    .map((range) => ({
      start: String(range?.hora_inicio || '').trim(),
      end: String(range?.hora_fin || '').trim(),
    }))
    .filter((range) => range.start && range.end)
    .sort((a, b) => a.start.localeCompare(b.start));

  if (!validRanges.length) return '';

  return validRanges
    .map((range) => `de ${formatOpeningHourTime(range.start)} a ${formatOpeningHourTime(range.end)}h`)
    .join(' y ');
};

const formatDayGroupLabel = (days) => {
  const ordered = (days || []).map((day) => Number(day)).filter((day) => Number.isInteger(day));
  if (!ordered.length) return '';
  if (ordered.length === 1) return DAY_SHORT_LABELS[ordered[0]] || '';

  const groups = [];
  let start = ordered[0];
  let prev = ordered[0];
  for (let i = 1; i < ordered.length; i++) {
    const current = ordered[i];
    if (current === prev + 1) {
      prev = current;
      continue;
    }
    groups.push(start === prev ? DAY_SHORT_LABELS[start] : `${DAY_SHORT_LABELS[start]}-${DAY_SHORT_LABELS[prev]}`);
    start = current;
    prev = current;
  }
  groups.push(start === prev ? DAY_SHORT_LABELS[start] : `${DAY_SHORT_LABELS[start]}-${DAY_SHORT_LABELS[prev]}`);
  return groups.join(' y ');
};

const buildOpeningHoursText = (horarios) => {
  if (!Array.isArray(horarios) || horarios.length === 0) return null;

  const activeByDay = new Map();
  horarios
    .filter((h) => h && (h.activo === undefined || h.activo === true || h.activo === 1))
    .forEach((h) => {
      const day = Number(h.dia_semana);
      if (!Number.isInteger(day) || day < 0 || day > 6) return;
      const list = activeByDay.get(day) || [];
      list.push({ hora_inicio: h.hora_inicio, hora_fin: h.hora_fin });
      activeByDay.set(day, list);
    });

  const dayOrder = [1, 2, 3, 4, 5, 6, 0];
  const groupsBySignature = [];
  for (const day of dayOrder) {
    const ranges = activeByDay.get(day) || [];
    const rangeText = formatOpeningHourRanges(ranges);
    if (!rangeText) continue;
    const last = groupsBySignature[groupsBySignature.length - 1];
    if (last && last.rangeText === rangeText) {
      last.days.push(day);
    } else {
      groupsBySignature.push({ rangeText, days: [day] });
    }
  }

  if (!groupsBySignature.length) return null;

  return groupsBySignature
    .map((group) => `${formatDayGroupLabel(group.days)} ${group.rangeText}`)
    .join(' y ');
};

const buildOpeningHoursTextByClinicId = async (clinicIds) => {
  const ids = Array.from(new Set((clinicIds || []).map((id) => parseInteger(id)).filter(Boolean)));
  const result = new Map();
  if (!ids.length || !ClinicaHorario) return result;

  const rows = await ClinicaHorario.findAll({
    where: { clinica_id: { [Op.in]: ids }, activo: true },
    attributes: ['clinica_id', 'dia_semana', 'hora_inicio', 'hora_fin'],
    raw: true,
  });

  for (const id of ids) {
    const horarios = rows.filter((row) => Number(row.clinica_id) === Number(id));
    result.set(id, buildOpeningHoursText(horarios));
  }

  return result;
};

const resolveClinicOpenState = async (clinicId) => {
  const normalizedClinicId = parseInteger(clinicId);
  return resolveSharedClinicOpenState({ clinicId: normalizedClinicId });
};

const extractClosedClinicFlowRules = (template) => {
  const base = template?.toJSON ? template.toJSON() : template;
  if (!base || !base.show_when_clinic_closed) return [];

  if (Array.isArray(base.flows) && base.flows.length > 0) {
    return base.flows
      .filter((flowRule) => flowRule?.flow?.steps?.length > 0)
      .map((flowRule, index) => ({
        id: `template_${base.id}_${index}`,
        name: resolveChatFlowTemplateRuleName(base, flowRule.name),
        is_default: false,
        enabled: flowRule.enabled !== false,
        url_rules: Array.isArray(flowRule.url_rules) && flowRule.url_rules.length ? flowRule.url_rules : ['*'],
        show_when_clinic_closed: true,
        template_id: base.id,
        catalog_template_id: base.id,
        template_flow_index: index,
        catalog_template_flow_index: index,
        flow: flowRule.flow,
      }));
  }

  if (base.flow?.steps?.length > 0) {
    return [{
      id: `template_${base.id}_0`,
      name: base.name,
      is_default: false,
      enabled: true,
      url_rules: ['*'],
      show_when_clinic_closed: true,
      template_id: base.id,
      catalog_template_id: base.id,
      template_flow_index: 0,
      catalog_template_flow_index: 0,
      flow: base.flow,
    }];
  }

  return [];
};

function resolveChatFlowTemplateRuleName(template, flowName) {
  const baseName = String(template?.name || '').trim();
  const name = String(flowName || '').trim();
  if (!name || name.toLowerCase() === 'default') return baseName || 'Flujo de chat';
  return name;
}

const getCatalogTemplateIdFromFlowRule = (flowRule) => {
  const parsed = parseInteger(flowRule?.catalog_template_id ?? flowRule?.template_id ?? flowRule?._templateId);
  if (parsed) return parsed;

  const idMatch = String(flowRule?.id || '').match(/^catalog_(\d+)_\d+$/);
  if (idMatch) {
    const idParsed = parseInteger(idMatch[1]);
    if (idParsed) return idParsed;
  }

  return null;
};

const getCatalogTemplateFlowIndexFromFlowRule = (flowRule) => {
  const value = flowRule?.catalog_template_flow_index ?? flowRule?.template_flow_index;
  if (value !== undefined && value !== null) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }

  const idMatch = String(flowRule?.id || '').match(/^catalog_\d+_(\d+)$/);
  if (idMatch) {
    const indexParsed = Number(idMatch[1]);
    if (Number.isFinite(indexParsed)) return indexParsed;
  }

  return 0;
};

const hasCatalogFlowCopy = (flows, templateId, templateFlowIndex) => {
  const parsedTemplateId = parseInteger(templateId);
  if (!parsedTemplateId) return false;
  return (flows || []).some((flowRule) => (
    getCatalogTemplateIdFromFlowRule(flowRule) === parsedTemplateId
    && getCatalogTemplateFlowIndexFromFlowRule(flowRule) === Number(templateFlowIndex || 0)
  ));
};

const loadClosedClinicTemplateFlows = async (clinicId) => {
  const normalizedClinicId = parseInteger(clinicId);
  if (!normalizedClinicId || !ChatFlowTemplate) return [];

  const clinica = await Clinica.findOne({
    where: { id_clinica: normalizedClinicId },
    attributes: ['id_clinica', 'configuracion'],
    raw: true,
  });
  const clinicDisciplinaCodes = normalizeDisciplinesFromClinicConfigForFlow(clinica?.configuracion);

  const templates = await ChatFlowTemplate.findAll({
    where: { is_active: true, show_when_clinic_closed: true },
    order: [['updated_at', 'DESC'], ['id', 'DESC']],
  });

  return (templates || [])
    .filter((template) => matchesTemplateDisciplinesForFlow(template.disciplina_codes, clinicDisciplinaCodes))
    .flatMap(extractClosedClinicFlowRules);
};

const defaultConfigPayload = (clinicId, groupId) => ({
  clinic_id: clinicId || null,
  group_id: groupId || null,
  assignment_scope: groupId ? 'group' : 'clinic',
  config_exists: false,
  domains: [],
  features: {
    chat_enabled: true,
    tel_modal_enabled: true,
    viewcontent_enabled: true,
    form_intercept_enabled: true,
    webevents_enabled: true,
    consent_mode_enabled: false,
    consent_provider: 'clinicaclick',
    external_cmp_provider: 'complianz',
    // Capability flag only: the emitted value is always the visitor's choice.
    // Defaults never imply GRANTED consent.
    ad_personalization_enabled: true,
    ad_personalization_consent_source: 'visitor_choice',
    google_ads_user_data_enabled: false,
    google_ads_user_data_disclosure_confirmed: false,
    google_ads_user_data_runtime_enabled: false
  },
  flow: DEFAULT_CHAT_FLOW,
  flows: null,
  appearance: DEFAULT_APPEARANCE,
  google_ads: DEFAULT_GOOGLE_ADS,
  meta_ads: DEFAULT_META_ADS,
  tracking: {
    meta_ads: {
      enabled: false,
      pixel_id: null,
      tag_injection_enabled: false,
      config_source: null
    },
    google_ads: {
      enabled: false,
      send_to: null,
      tag_id: null,
      tag_injection_enabled: false,
      config_source: null
    }
  },
  texts: DEFAULT_TEXTS,
  clinic_open_state: null,
  snippet_verification: null,
  locations: [],
  has_hmac: false,
  config: {}
});

const resolveSharedWebGroupConfigForClinic = async (clinicId) => {
  const parsedClinicId = parseInteger(clinicId);
  if (parsedClinicId === null) {
    return null;
  }

  const clinicRow = await Clinica.findOne({
    where: { id_clinica: parsedClinicId },
    attributes: ['id_clinica', 'grupoClinicaId', 'nombre_clinica'],
    raw: true
  });
  const groupId = parseInteger(clinicRow?.grupoClinicaId);
  if (!clinicRow || groupId === null) {
    return { clinicRow, groupId: null, record: null };
  }

  const group = await GrupoClinica.findOne({
    where: { id_grupo: groupId },
    attributes: ['id_grupo', 'nombre_grupo', 'web_assignment_mode'],
    raw: true
  });
  const record = await IntakeConfig.findOne({
    where: { group_id: groupId, assignment_scope: 'group' },
    raw: true
  });
  const recordConfig = record?.config && typeof record.config === 'object'
    && !Array.isArray(record.config)
    ? record.config
    : {};
  const locationIds = new Set((Array.isArray(recordConfig.locations) ? recordConfig.locations : [])
    .map((location) => parseInteger(location?.id || location?.clinic_id))
    .filter(Boolean));
  const usesSharedWebConfig = group?.web_assignment_mode === 'automatic'
    || locationIds.has(parsedClinicId);

  return {
    clinicRow,
    groupId,
    group,
    record: usesSharedWebConfig ? (record || null) : null
  };
};

const getIntakeConfig = async (
  req,
  res,
  { includeAllLocations = false, allowedLocationClinicIds = null } = {},
) => {
  // La config es “source of truth” para el snippet; evitar 304/ETag y cachés agresivas.
  res.set('Cache-Control', 'no-store');

  const clinicIdRaw = req.query.clinic_id;
  const groupIdRaw = req.query.group_id;
  const domain = normalizeDomain(String(req.query.domain || '')) || '';
  const clinicIdParsed = parseInteger(clinicIdRaw);
  const groupIdParsed = parseInteger(groupIdRaw);

  let record = null;
  let sharedWebContext = null;
  // Prioridad:
  // - Si el snippet pasa clinic_id explícito y su grupo usa web compartida => config efectiva de grupo.
  // - Si el snippet pasa clinic_id explícito sin web compartida => config de clínica.
  // - Si el snippet pasa group_id explícito => config de grupo.
  // - Si no hay IDs => resolver por dominio (primero clínica, aplicando web compartida, luego grupo).
  //
  // Motivo: el HMAC se configura por scope (clínica vs grupo). Si el snippet se instala con
  // data-group-id, NO debemos devolver config de clínica solo por el dominio, o el snippet firmará
  // con la key de grupo pero el backend esperará la key de clínica (401).
  if (clinicIdParsed !== null) {
    sharedWebContext = await resolveSharedWebGroupConfigForClinic(clinicIdParsed);
    record = sharedWebContext?.record || null;
    if (!record) {
      record = await IntakeConfig.findOne({ where: { clinic_id: clinicIdParsed }, raw: true });
    }
  }
  if (!record && groupIdParsed !== null) {
    record = await IntakeConfig.findOne({ where: { group_id: groupIdParsed, assignment_scope: 'group' }, raw: true });
  }
  if (!record && domain && !includeAllLocations) {
    record = await IntakeConfig.findOne({
      where: db.Sequelize.literal(`JSON_CONTAINS(COALESCE(domains,'[]'), '\"${domain}\"') AND assignment_scope='clinic'`)
    });
    if (record && record.get) record = record.get({ plain: true });
    if (record?.clinic_id) {
      sharedWebContext = await resolveSharedWebGroupConfigForClinic(record.clinic_id);
      record = sharedWebContext?.record || record;
    }
  }
  if (!record && domain && !includeAllLocations) {
    record = await IntakeConfig.findOne({
      where: db.Sequelize.literal(`JSON_CONTAINS(COALESCE(domains,'[]'), '\"${domain}\"') AND assignment_scope='group'`)
    });
    if (record && record.get) record = record.get({ plain: true });
  }

  let effectiveClinicId = sharedWebContext?.clinicRow?.id_clinica || record?.clinic_id || clinicIdParsed || null;
  let effectiveGroupId = sharedWebContext?.groupId || record?.group_id || groupIdParsed || null;
  let effectiveClinicRow = sharedWebContext?.clinicRow || null;
  let effectiveGroupRow = sharedWebContext?.group || null;
  if (!effectiveGroupId && effectiveClinicId) {
    effectiveClinicRow = await Clinica.findOne({
      where: { id_clinica: effectiveClinicId },
      attributes: ['id_clinica', 'grupoClinicaId', 'nombre_clinica'],
      raw: true
    });
    effectiveGroupId = parseInteger(effectiveClinicRow?.grupoClinicaId);
  }

  const clinicRecord = effectiveClinicId
    ? await IntakeConfig.findOne({ where: { clinic_id: effectiveClinicId }, raw: true })
    : null;
  const groupRecord = effectiveGroupId
    ? await IntakeConfig.findOne({ where: { group_id: effectiveGroupId, assignment_scope: 'group' }, raw: true })
    : null;
  const effectiveTracking = resolveEffectiveTrackingFromRecords({
    clinicId: effectiveClinicId,
    groupId: effectiveGroupId,
    selectedRecord: record,
    clinicCfg: clinicRecord,
    groupCfg: groupRecord
  });

  const payload = defaultConfigPayload(record?.clinic_id || clinicIdParsed, record?.group_id || groupIdParsed);
  if (includeAllLocations) {
    payload.preparation_revision = preparationRevision(record);
    const preparationGroup = record?.assignment_scope === 'group' ? record.group_id : !record ? groupIdParsed : null;
    const preparationClinics = preparationGroup
      ? await resolveIntakeCandidateClinicIds({ groupId: preparationGroup })
      : [record?.clinic_id || clinicIdParsed].filter(Boolean);
    payload.preparation_can_write = preparationClinics.length > 0 && await hasMarketingClinicScopeAccess({
      userId: req.userData?.userId, clinicIds: preparationClinics, access: 'write',
    });
  }
  if (effectiveClinicId && !effectiveClinicRow) {
    effectiveClinicRow = await Clinica.findOne({
      where: { id_clinica: effectiveClinicId },
      attributes: ['id_clinica', 'nombre_clinica'],
      raw: true
    });
  }
  if (effectiveClinicRow?.nombre_clinica) {
    payload.clinic_name = effectiveClinicRow.nombre_clinica;
  }
  if (effectiveGroupId && !effectiveGroupRow) {
    effectiveGroupRow = await GrupoClinica.findOne({
      where: { id_grupo: effectiveGroupId },
      attributes: ['id_grupo', 'nombre_grupo'],
      raw: true
    });
  }
  if (effectiveGroupRow?.nombre_grupo) {
    payload.group_name = effectiveGroupRow.nombre_grupo;
    if (record?.assignment_scope === 'group' || sharedWebContext?.record || groupIdParsed !== null) {
      payload.clinic_name = effectiveGroupRow.nombre_grupo;
    }
  }
  if (record) {
    const cfg = record.config || {};
    payload.config_exists = true;
    payload.clinic_id = record.clinic_id || null;
    payload.group_id = record.group_id || null;
    payload.assignment_scope = record.assignment_scope || payload.assignment_scope;
    payload.domains = record.domains || [];
    payload.features = { ...payload.features, ...(cfg.features || {}) };
    payload.flow = cfg.flow || payload.flow;
    payload.flows = cfg.flows || payload.flows;
    payload.appearance = { ...payload.appearance, ...(cfg.appearance || {}) };
    payload.google_ads = { ...payload.google_ads, ...normalizeEffectiveGoogleAdsConfig(effectiveTracking.google_ads || {}) };
    payload.meta_ads = { ...payload.meta_ads, ...normalizeMetaAdsConfig(effectiveTracking.meta_ads || {}) };
    payload.tracking = {
      meta_ads: {
        enabled: effectiveTracking.meta_ads.enabled !== false && !!effectiveTracking.meta_ads.pixel_id,
        pixel_id: effectiveTracking.meta_ads.pixel_id || null,
        config_source: effectiveTracking.meta_ads.config_source || null,
        tag_injection_enabled: !!effectiveTracking.meta_ads.pixel_id
      },
      google_ads: {
        enabled: effectiveTracking.google_ads.enabled !== false && !!extractGoogleTagId(effectiveTracking.google_ads.send_to),
        send_to: effectiveTracking.google_ads.send_to || null,
        tag_id: extractGoogleTagId(effectiveTracking.google_ads.send_to),
        config_source: effectiveTracking.google_ads.config_source || null,
        tag_injection_enabled: !!extractGoogleTagId(effectiveTracking.google_ads.send_to)
      }
    };
    payload.texts = { ...payload.texts, ...(cfg.texts || {}) };
    payload.snippet_verification = cfg.snippet_verification || null;
    if (!includeAllLocations && payload.snippet_verification) {
      // The public runtime needs feature flags, not reusable admin proofs.
      const {
        attestations_by_domain: _attestations,
        attestation_config_hash: _configHash,
        ...publicVerificationSummary
      } = payload.snippet_verification;
      payload.snippet_verification = publicVerificationSummary;
    }
    if (!includeAllLocations && payload.features) {
      const {
        ad_personalization_activation_audit: _personalizationAudit,
        ...publicFeatures
      } = payload.features;
      payload.features = publicFeatures;
    }
    payload.locations = cfg.locations || [];
    payload.config = includeAllLocations
      ? cfg
      : {
          features: payload.features,
          flow: payload.flow,
          flows: payload.flows,
          appearance: payload.appearance,
          google_ads: payload.google_ads,
          meta_ads: payload.meta_ads,
          texts: payload.texts,
          snippet_verification: payload.snippet_verification,
          locations: payload.locations,
        };
    payload.has_hmac = !!record.hmac_key;
    if (sharedWebContext?.record) {
      payload.effective_config_source = 'group_web_shared';
      payload.requested_clinic_id = clinicIdParsed || sharedWebContext.clinicRow?.id_clinica || null;
    }
    if (domain && payload.domains.length > 0 && !isDomainAllowed(payload.domains, domain)) {
      return res.status(403).json({ message: 'Domain not allowed' });
    }
  } else {
    payload.google_ads = { ...payload.google_ads, ...normalizeEffectiveGoogleAdsConfig(effectiveTracking.google_ads || {}) };
    payload.meta_ads = { ...payload.meta_ads, ...normalizeMetaAdsConfig(effectiveTracking.meta_ads || {}) };
    payload.tracking = {
      meta_ads: {
        enabled: effectiveTracking.meta_ads.enabled !== false && !!effectiveTracking.meta_ads.pixel_id,
        pixel_id: effectiveTracking.meta_ads.pixel_id || null,
        config_source: effectiveTracking.meta_ads.config_source || null,
        tag_injection_enabled: !!effectiveTracking.meta_ads.pixel_id
      },
      google_ads: {
        enabled: effectiveTracking.google_ads.enabled !== false && !!extractGoogleTagId(effectiveTracking.google_ads.send_to),
        send_to: effectiveTracking.google_ads.send_to || null,
        tag_id: extractGoogleTagId(effectiveTracking.google_ads.send_to),
        config_source: effectiveTracking.google_ads.config_source || null,
        tag_injection_enabled: !!extractGoogleTagId(effectiveTracking.google_ads.send_to)
      }
    };
  }

  // Locations disponibles para el editor (sedes = clínicas del mismo grupo).
  // - Si la config es por grupo => todas las clínicas del grupo.
  // - Si la config es por clínica y pertenece a un grupo => todas las clínicas del grupo.
  // - Si no pertenece a un grupo => solo la propia clínica.
  payload.available_locations = [];
  try {
    let resolvedGroupId = payload.group_id || null;
    let clinicRow = null;

    if (!resolvedGroupId && payload.clinic_id) {
      clinicRow = await Clinica.findOne({
        where: { id_clinica: payload.clinic_id },
        attributes: ['id_clinica', 'nombre_clinica', 'telefono', 'telefono_fijo', 'telefono_movil', 'telefono_whatsapp', 'direccion', 'grupoClinicaId'],
        raw: true
      });
      resolvedGroupId = clinicRow?.grupoClinicaId || null;
    }

    if (resolvedGroupId) {
      const clinics = await Clinica.findAll({
        where: { grupoClinicaId: resolvedGroupId },
        attributes: ['id_clinica', 'grupoClinicaId', 'nombre_clinica', 'telefono', 'telefono_fijo', 'telefono_movil', 'telefono_whatsapp', 'direccion', 'url_web', 'url_avatar'],
        order: [['nombre_clinica', 'ASC']],
        raw: true
      });

      // Consultar sólo metadata pública y bindings; nunca cargar tokens.
      const clinicIds = clinics.map((c) => c.id_clinica).filter(Boolean);
      const openingHoursByClinicId = await buildOpeningHoursTextByClinicId(clinicIds);
      const [phoneAssets, phoneBindings] = await Promise.all([
        ClinicMetaAsset.findAll({
          where: {assetType: 'whatsapp_phone_number', isActive: true,
            [Op.or]: [{clinicaId: {[Op.in]: clinicIds}}, {assignmentScope: 'group', grupoClinicaId: resolvedGroupId}]},
          attributes: ['id', 'clinicaId', 'grupoClinicaId', 'assignmentScope', 'assetType', 'isActive', 'metaAssetName', 'additionalData'], raw: true,
        }),
        db.WhatsappChannelBinding.findAll({where: {clinic_id: {[Op.in]: clinicIds}, is_active: true},
          attributes: ['clinic_id', 'asset_id', 'role', 'is_active'], raw: true}),
      ]);

      payload.available_locations = clinics.map((c) => {
        const fixedPhone = c.telefono_fijo || c.telefono || null;
        const mobilePhone = c.telefono_movil || null;
        const phone = fixedPhone || mobilePhone || null;
        const whatsappContact = resolvePublicWhatsapp({clinic: c, assets: phoneAssets, bindings: phoneBindings,
          configured: (payload.locations || []).find(location => Number(location.id) === c.id_clinica) || {}});
        return {
          id: c.id_clinica,
          label: c.nombre_clinica,
          phone,
          fixed_phone: fixedPhone,
          mobile_phone: mobilePhone,
          phone_capture_aliases: [c.telefono, c.telefono_fijo, c.telefono_movil].filter(Boolean),
          phone_source: fixedPhone ? 'clinic_fixed' : (mobilePhone ? 'clinic_mobile' : null),
          ...whatsappContact,
          address: c.direccion || null,
          url_web: c.url_web || null,
          opening_hours_text: openingHoursByClinicId.get(c.id_clinica) || null,
          url_avatar: c.url_avatar || null
        };
      });
    } else if (payload.clinic_id) {
      if (!clinicRow) {
        clinicRow = await Clinica.findOne({
          where: { id_clinica: payload.clinic_id },
          attributes: ['id_clinica', 'nombre_clinica', 'telefono', 'telefono_fijo', 'telefono_movil', 'telefono_whatsapp', 'direccion', 'url_web', 'url_avatar'],
          raw: true
        });
      }
      if (clinicRow) {
        const [phoneAssets, phoneBindings] = await Promise.all([
          ClinicMetaAsset.findAll({where: {clinicaId: clinicRow.id_clinica, isActive: true, assetType: 'whatsapp_phone_number'},
            attributes: ['id', 'clinicaId', 'grupoClinicaId', 'assignmentScope', 'assetType', 'isActive', 'metaAssetName', 'additionalData'], raw: true}),
          db.WhatsappChannelBinding.findAll({where: {clinic_id: clinicRow.id_clinica, is_active: true},
            attributes: ['clinic_id', 'asset_id', 'role', 'is_active'], raw: true}),
        ]);
        const whatsappContact = resolvePublicWhatsapp({clinic: clinicRow, assets: phoneAssets, bindings: phoneBindings,
          configured: (payload.locations || []).find(location => Number(location.id) === clinicRow.id_clinica) || {}});
        const fixedPhone = clinicRow.telefono_fijo || clinicRow.telefono || null;
        const mobilePhone = clinicRow.telefono_movil || null;
        const openingHoursByClinicId = await buildOpeningHoursTextByClinicId([clinicRow.id_clinica]);
        payload.available_locations = [{
          id: clinicRow.id_clinica,
          label: clinicRow.nombre_clinica,
          phone: fixedPhone || mobilePhone || null,
          fixed_phone: fixedPhone,
          mobile_phone: mobilePhone,
          phone_capture_aliases: [clinicRow.telefono, clinicRow.telefono_fijo, clinicRow.telefono_movil].filter(Boolean),
          phone_source: fixedPhone ? 'clinic_fixed' : (mobilePhone ? 'clinic_mobile' : null),
          ...whatsappContact,
          address: clinicRow.direccion || null,
          url_web: clinicRow.url_web || null,
          opening_hours_text: openingHoursByClinicId.get(clinicRow.id_clinica) || null,
          url_avatar: clinicRow.url_avatar || null
        }];
      }
    }
  } catch (e) {
    // No bloquear el snippet por un fallo de soporte UI.
    payload.available_locations = [];
  }
  // Preserve the persisted subset before editor normalization: that helper
  // deliberately expands an empty list to every candidate for admin editing.
  // Public responses must instead expose only the configured subset. A clinic
  // scope may safely fall back to itself; an empty group scope exposes none.
  const locationVisibility = resolveIntakeLocationVisibility(
    payload.available_locations,
    payload.locations,
    {
      includeAllLocations,
      clinicId: payload.clinic_id,
      allowedClinicIds: allowedLocationClinicIds,
    },
  );
  payload.available_locations = locationVisibility.availableLocations;
  payload.locations = normalizeConfiguredLocations(
    locationVisibility.configuredLocations,
    payload.available_locations,
  );
  if (payload.config && typeof payload.config === 'object' && !Array.isArray(payload.config)) {
    payload.config = { ...payload.config, locations: payload.locations };
  }

  // Estado de apertura + flujos especiales de "clínica cerrada".
  // Si no hay horario estructurado, open_now queda null y el widget mantiene su lógica normal.
  try {
    const openStateClinicId = effectiveClinicId || payload.clinic_id || null;
    payload.clinic_open_state = await resolveClinicOpenState(openStateClinicId);

    if (payload.clinic_open_state?.open_now === false) {
      const persistedFlows = Array.isArray(payload.flows) ? payload.flows : [];
      const closedFlows = (await loadClosedClinicTemplateFlows(openStateClinicId))
        .filter((flowRule) => !hasCatalogFlowCopy(
          persistedFlows,
          flowRule.template_id,
          getCatalogTemplateFlowIndexFromFlowRule(flowRule)
        ));
      if (closedFlows.length > 0) {
        payload.flows = [
          ...closedFlows,
          ...persistedFlows,
        ];
      }
    }
  } catch (e) {
    payload.clinic_open_state = {
      open_now: null,
      has_schedule: false,
      checked_at: new Date().toISOString(),
      error: 'clinic_schedule_unavailable',
    };
  }

  if (!includeAllLocations) {
    const scopedFlows = scopeWhatsAppFlows({
      flow: payload.flow, flows: payload.flows, availableLocations: payload.available_locations,
    });
    Object.assign(payload, scopedFlows);
    if (payload.config) Object.assign(payload.config, scopedFlows);
  }

  return res.json(payload);
};

exports.getIntakeConfig = asyncHandler(async (req, res) => getIntakeConfig(req, res));

exports.getIntakeConfigAdmin = asyncHandler(async (req, res) => {
  const clinicId = parseInteger(req.query.clinic_id);
  const groupId = parseInteger(req.query.group_id);
  if (clinicId === null && groupId === null) {
    return res.status(400).json({ success: false, error: 'clinic_or_group_required' });
  }
  if (clinicId !== null && groupId !== null) {
    return res.status(400).json({ success: false, error: 'ambiguous_scope' });
  }
  if (!(await requireIntakeConfigScopeAccess(req, res, {
    clinicId,
    groupId,
    access: 'read'
  }))) return;

  let allowedLocationClinicIds = null;
  if (clinicId !== null && groupId === null) {
    const candidateClinicIds = await resolveIntakeCandidateClinicIds({ clinicId });
    allowedLocationClinicIds = await getAccessibleMarketingClinicIds({
      userId: req.userData?.userId,
      clinicIds: candidateClinicIds,
      access: 'read',
    });
  }

  return getIntakeConfig(req, res, {
    includeAllLocations: true,
    allowedLocationClinicIds,
  });
});

const snippetAttestationError = (reason, domain = null) => {
  const error = new Error('La verificación de la web ya no es válida. Vuelve a comprobar los dominios antes de guardar.');
  error.code = 'snippet_verification_attestation_invalid';
  error.reason = reason || 'attestation_invalid';
  error.domain = domain || null;
  return error;
};

const positiveSnippetVerificationClaim = (verification) => {
  if (!verification || typeof verification !== 'object' || Array.isArray(verification)) return false;
  return [
    'verified',
    'runtime_compatible',
    'consent_mode_detected',
    'cookie_notice_detected',
    'google_consent_mode_detected',
  ].some((key) => verification[key] === true)
    || [
      'domains',
      'runtime_compatible_domains',
      'consent_mode_domains',
      'cookie_notice_domains',
      'google_consent_mode_domains',
    ].some((key) => Array.isArray(verification[key]) && verification[key].length > 0);
};

const rebuildTrustedSnippetVerification = ({
  rawVerification,
  scopeType,
  scopeId,
  domains,
  config,
  hmacKey,
  rejectInvalid,
}) => {
  const source = rawVerification && typeof rawVerification === 'object' && !Array.isArray(rawVerification)
    ? rawVerification
    : {};
  const rawAttestations = source.attestations_by_domain
    && typeof source.attestations_by_domain === 'object'
    && !Array.isArray(source.attestations_by_domain)
    ? source.attestations_by_domain
    : {};
  if (rejectInvalid && Object.keys(rawAttestations).length === 0 && positiveSnippetVerificationClaim(source)) {
    throw snippetAttestationError('attestation_missing');
  }

  const configuredDomains = canonicalizeIntakeDomains(domains);
  const configuredDomainSet = new Set(configuredDomains);
  const configHash = buildVerificationConfigHash({
    scopeType,
    scopeId,
    domains,
    config,
    hmacKey,
  });
  const validByDomain = new Map();

  for (const [rawDomain, rawToken] of Object.entries(rawAttestations)) {
    const domain = canonicalizeIntakeDomain(rawDomain);
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!domain || !token || !configuredDomainSet.has(domain) || validByDomain.has(domain)) {
      if (rejectInvalid) {
        throw snippetAttestationError(
          !configuredDomainSet.has(domain) ? 'attestation_domain_not_configured' : 'attestation_malformed',
          domain || rawDomain,
        );
      }
      continue;
    }
    let verified = (rejectInvalid
      ? verifyVerificationAttestation
      : verifyPersistedVerificationAttestation)(token, {
      scopeType,
      scopeId,
      domain,
      configHash,
    });
    if (!verified.valid) {
      if (rejectInvalid) throw snippetAttestationError(verified.reason, domain);
      continue;
    }
    if (rejectInvalid) {
      const persisted = verifyPersistedVerificationAttestation(token, {
        scopeType,
        scopeId,
        domain,
        configHash,
      });
      if (!persisted.valid) throw snippetAttestationError(persisted.reason, domain);
      verified = { ...verified, ...persisted };
    }
    validByDomain.set(domain, {
      token,
      claims: verified.claims,
      operationalExpiresAtIso: verified.operationalExpiresAtIso || null,
    });
  }

  const attestationsByDomain = {};
  const expiresByDomain = {};
  const verificationExpiresByDomain = {};
  const runtimeVersionsByDomain = {};
  const cookieProvidersByDomain = {};
  const legacyChatProvidersByDomain = {};
  const legalPagesByDomain = {};
  const checkedUrls = {};
  const installedDomains = [];
  const runtimeDomains = [];
  const consentDomains = [];
  const cookieDomains = [];
  const googleConsentDomains = [];
  const legacyChatDomains = [];
  const legalDomains = [];
  const issuedAtValues = [];

  for (const domain of configuredDomains) {
    const item = validByDomain.get(domain);
    if (!item) continue;
    const { token, claims } = item;
    const signals = claims.signals || {};
    attestationsByDomain[domain] = token;
    expiresByDomain[domain] = new Date(Number(claims.exp) * 1000).toISOString();
    verificationExpiresByDomain[domain] = item.operationalExpiresAtIso
      || new Date(Number(claims.exp) * 1000).toISOString();
    issuedAtValues.push(Number(claims.iat));
    if (signals.installed === true) installedDomains.push(domain);
    if (signals.runtime_compatible === true) runtimeDomains.push(domain);
    if (signals.consent_mode_detected === true) consentDomains.push(domain);
    if (signals.cookie_notice_detected === true) cookieDomains.push(domain);
    if (signals.google_consent_mode_detected === true) googleConsentDomains.push(domain);
    if (signals.legacy_chat_detected === true) legacyChatDomains.push(domain);
    if (signals.legal_urls_detected === true) legalDomains.push(domain);
    runtimeVersionsByDomain[domain] = signals.runtime_version || null;
    cookieProvidersByDomain[domain] = signals.cookie_notice_provider || null;
    legacyChatProvidersByDomain[domain] = signals.legacy_chat_provider || null;
    legalPagesByDomain[domain] = signals.legal_pages || {};
    checkedUrls[domain] = signals.checked_url || null;
  }

  const everyDomain = (covered) => configuredDomains.length > 0
    && configuredDomains.every((domain) => covered.includes(domain));
  const providers = Array.from(new Set(
    Object.values(cookieProvidersByDomain).filter(Boolean),
  ));
  const legacyChatProviders = Array.from(new Set(
    Object.values(legacyChatProvidersByDomain).filter(Boolean),
  ));
  const latestIssuedAt = issuedAtValues.length > 0 ? Math.max(...issuedAtValues) : null;

  return {
    verified: everyDomain(installedDomains),
    verified_at: latestIssuedAt ? new Date(latestIssuedAt * 1000).toISOString() : null,
    domains: installedDomains,
    runtime_compatible: everyDomain(runtimeDomains),
    runtime_compatible_domains: runtimeDomains,
    runtime_versions_by_domain: runtimeVersionsByDomain,
    consent_mode_detected: everyDomain(consentDomains),
    consent_mode_domains: consentDomains,
    cookie_notice_detected: everyDomain(cookieDomains),
    cookie_notice_provider: providers.join(', ') || null,
    cookie_notice_domains: cookieDomains,
    cookie_notice_providers_by_domain: cookieProvidersByDomain,
    google_consent_mode_detected: everyDomain(googleConsentDomains),
    google_consent_mode_domains: googleConsentDomains,
    legacy_chat_detected: legacyChatDomains.length > 0,
    legacy_chat_provider: legacyChatProviders.join(', ') || null,
    legacy_chat_domains: legacyChatDomains,
    legacy_chat_providers_by_domain: legacyChatProvidersByDomain,
    legal_urls_detected: everyDomain(legalDomains),
    legal_pages_by_domain: legalPagesByDomain,
    checked_urls: checkedUrls,
    attestations_by_domain: attestationsByDomain,
    attestation_expires_at_by_domain: expiresByDomain,
    verification_expires_at_by_domain: verificationExpiresByDomain,
    attestation_config_hash: configHash,
  };
};

exports.upsertIntakeConfig = asyncHandler(async (req, res) => {
  const clinicId = parseInteger(req.params.clinicId);
  const requestedGroupId = parseInteger(req.body?.group_id);
  if (!clinicId && !requestedGroupId) return res.status(400).json({ message: 'clinicId o group_id requerido' });
  if (!(await requireIntakeConfigScopeAccess(req, res, {
    clinicId: requestedGroupId ? null : clinicId,
    groupId: requestedGroupId,
    access: 'write'
  }))) return;

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const verificationOnlyMutation = body.mutation_kind === 'snippet_verification';
  const domainAddMutation = body.mutation_kind === 'domain_add';
  const preparationMutation = body.mutation_kind === 'campaign_preparation';
  if (preparationMutation) {
    try { validatePreparation(body); }
    catch (error) { return res.status(error.status || 400).json({ success: false, error: error.code }); }
  }
  const ga4BridgeMutation = body.mutation_kind === 'ga4_bridge';
  if (ga4BridgeMutation && (Object.keys(body).some(key => !['mutation_kind', 'group_id', 'enabled', 'measurement_id', 'channels'].includes(key))
    || typeof body.enabled !== 'boolean' || typeof body.measurement_id !== 'string' || !Array.isArray(body.channels))) {
    return res.status(400).json({ success: false, error: 'ga4_bridge_invalid' });
  }
  const partialMutation = verificationOnlyMutation || domainAddMutation || ga4BridgeMutation;
  let groupId = requestedGroupId;
  let scope = groupId ? 'group' : 'clinic';
  if (scope === 'clinic') {
    const sharedWebContext = await resolveSharedWebGroupConfigForClinic(clinicId);
    if (sharedWebContext?.record) {
      if (partialMutation && !ga4BridgeMutation) {
        // The caller remains authorized against the selected clinic. Only the
        // two narrow, lock-protected mutations may resolve their effective web
        // row automatically; a full group editor write still requires group
        // scope so one clinic cannot replace shared configuration.
        scope = 'group';
        groupId = sharedWebContext.groupId;
      } else {
        return res.status(409).json({
          message: 'Esta clínica usa la configuración web del grupo. Selecciona el grupo para editarla para todas las clínicas.',
          assignment_scope: 'group',
          group_id: sharedWebContext.groupId,
          clinic_id: clinicId
        });
      }
    }
  }

  const domainToAdd = domainAddMutation ? canonicalizeIntakeDomain(body.domain) : null;
  if (domainAddMutation && !domainToAdd) {
    return res.status(400).json({ success: false, error: 'intake_domain_invalid' });
  }
  const submittedDomains = Array.isArray(body.domains) ? body.domains : [];
  const hasHmacKeyField = Object.prototype.hasOwnProperty.call(body, 'hmac_key');
  const requestedHmacKey = body.hmac_key;
  let allowedLocationClinicIds = [];
  if (!partialMutation && !preparationMutation) {
    const candidateLocationClinicIds = await resolveIntakeCandidateClinicIds({
      clinicId: scope === 'clinic' ? clinicId : null,
      groupId: scope === 'group' ? groupId : null,
    });
    allowedLocationClinicIds = await getAccessibleMarketingClinicIds({
      userId: req.userData?.userId,
      clinicIds: candidateLocationClinicIds,
      access: 'write',
    });
  }
  const hasRootVerification = Object.prototype.hasOwnProperty.call(body, 'snippet_verification');
  const hasNestedVerification = Boolean(
    body.config
      && typeof body.config === 'object'
      && !Array.isArray(body.config)
      && Object.prototype.hasOwnProperty.call(body.config, 'snippet_verification')
  );
  const submittedVerification = hasRootVerification
    ? body.snippet_verification
    : (hasNestedVerification ? body.config.snippet_verification : null);
  const scopeWhere = scope === 'group'
    ? { group_id: groupId, assignment_scope: 'group' }
    : { clinic_id: clinicId };

  const persistence = await db.sequelize.transaction(async (transaction) => {
    if (preparationMutation) {
      const ownerModel = scope === 'group' ? GrupoClinica : Clinica;
      const owner = await ownerModel.findByPk(scope === 'group' ? groupId : clinicId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!owner) return { error: { status: 404, body: { success: false, error: 'intake_scope_not_found' } } };
    }
    // Serialize editor writes with the automatic gate/reconciliation jobs. The
    // merge must use the latest committed server-owned state, not the snapshot
    // that happened to be returned when the editor screen was opened.
    const existing = await IntakeConfig.findOne({
      where: scopeWhere,
      transaction,
      lock: transaction.LOCK.UPDATE,
      raw: true,
    });
    const existingConfig = existing?.config && typeof existing.config === 'object'
      && !Array.isArray(existing.config)
      ? existing.config
      : {};
    if (partialMutation && !existing) {
      return {
        error: {
          status: 404,
          body: { success: false, error: 'intake_config_not_found' },
        },
      };
    }
    const existingDomains = canonicalizeIntakeDomains(Array.isArray(existing?.domains) ? existing.domains : []);
    let preparation = null;
    if (preparationMutation) {
      try { preparation = applyCampaignPreparation(existing, body); }
      catch (error) { return { error: { status: error.status || 400, body: { success: false, error: error.code } } }; }
    }
    const domains = preparation ? preparation.domains : verificationOnlyMutation || ga4BridgeMutation
      ? existingDomains
      : domainAddMutation
        ? canonicalizeIntakeDomains([...existingDomains, domainToAdd])
        : submittedDomains;
    const config = preparation ? preparation.config : partialMutation
      ? { ...existingConfig }
      : mergeIntakeConfigForEditorWrite(
          existingConfig,
          body,
          normalizeEffectiveGoogleAdsConfig,
          normalizeMetaAdsConfig,
        );

    if (ga4BridgeMutation) config.features = { ...(config.features || {}),
      ga4_bridge_enabled: body.enabled, ga4_measurement_id: body.measurement_id, ga4_bridge_channels: body.channels };
    const ga4Error = require('../lib/intake-ga4-bridge').ga4BridgeError(config.features);
    if (ga4Error) return { error: { status: 400, body: { success: false, error: ga4Error } } };

    if (!partialMutation && !preparationMutation
      && Object.prototype.hasOwnProperty.call(config, 'locations')
      && !Array.isArray(config.locations)) {
      return { error: { status: 400, body: { success: false, error: 'locations_invalid' } } };
    }
    const configuredLocations = Array.isArray(config.locations) ? config.locations : [];
    if (!partialMutation && !preparationMutation
      && !configuredLocationsWithinAllowedScope(configuredLocations, allowedLocationClinicIds)) {
      return { error: { status: 403, body: { success: false, error: 'location_scope_forbidden' } } };
    }

    // If the frontend omits hmac_key, preserve the value read under lock.
    let nextHmacKey = null;
    if (partialMutation) {
      nextHmacKey = existing?.hmac_key || null;
    } else if (hasHmacKeyField) {
      nextHmacKey = requestedHmacKey ? String(requestedHmacKey) : null;
    } else {
      nextHmacKey = existing?.hmac_key || null;
      if (!nextHmacKey && domains.length > 0) {
        nextHmacKey = crypto.randomBytes(32).toString('hex');
      }
    }

    const verificationSource = hasRootVerification || hasNestedVerification
      ? submittedVerification
      : existingConfig.snippet_verification;
    if (verificationOnlyMutation && !hasRootVerification && !hasNestedVerification) {
      return {
        error: {
          status: 400,
          body: { success: false, error: 'snippet_verification_required' },
        },
      };
    }
    try {
      const rebuild = (rawVerification, rejectInvalid) => rebuildTrustedSnippetVerification({
        rawVerification,
        scopeType: scope,
        scopeId: scope === 'group' ? groupId : clinicId,
        domains,
        config,
        hmacKey: nextHmacKey,
        rejectInvalid,
      });
      config.snippet_verification = verificationOnlyMutation && body.merge_verified_domains === true
        ? mergeVerifiedDomains(existingConfig.snippet_verification, verificationSource, rebuild)
        : rebuild(verificationSource, hasRootVerification || hasNestedVerification);
    } catch (error) {
      if (error?.code === 'snippet_verification_attestation_invalid') {
        return {
          error: {
            status: 400,
            body: {
              success: false,
              error: error.code,
              reason: error.reason,
              domain: error.domain,
              message: error.message,
            },
          },
        };
      }
      throw error;
    }

    await IntakeConfig.upsert({
      clinic_id: scope === 'clinic' ? (clinicId || null) : null,
      group_id: groupId || null,
      assignment_scope: scope,
      domains,
      config,
      hmac_key: nextHmacKey,
    }, { transaction });
    return { config, domains };
  });

  if (persistence.error) {
    return res.status(persistence.error.status).json(persistence.error.body);
  }
  try {
    await enqueueGoogleDataManagerControlPlaneReconciliation({
      origin: verificationOnlyMutation
        ? 'marketing:web_measurement_verified'
        : domainAddMutation
          ? 'marketing:web_measurement_domain_added'
          : preparationMutation
            ? 'marketing:campaign_web_preparation'
            : 'marketing:web_measurement_configured',
      requestedBy: req.userData?.userId || null,
      requestedByName: req.userData?.name
        || req.userData?.nombre
        || req.userData?.email
        || null,
      requestedByRole: req.userData?.role || req.userData?.rol || null,
    });
  } catch (error) {
    // Saving the web configuration is the source of truth. The periodic
    // diagnostics pass remains the fallback if the immediate durable enqueue
    // is temporarily unavailable.
    console.warn('No se pudo encolar la reconciliación de medición web:', error.message || error);
  }
  return res.json({
    success: true,
    domains: persistence.domains,
    snippet_verification: persistence.config.snippet_verification,
  });
});

// ======================================
// Config secreta (solo UI autenticada)
// ======================================

exports.getIntakeConfigSecretClinic = asyncHandler(async (req, res) => {
  const clinicId = parseInteger(req.params.clinicId);
  if (clinicId === null) return res.status(400).json({ message: 'clinicId requerido' });
  if (!(await requireIntakeConfigScopeAccess(req, res, { clinicId, access: 'read' }))) return;

  const sharedWebContext = await resolveSharedWebGroupConfigForClinic(clinicId);
  const record = sharedWebContext?.record
    || await IntakeConfig.findOne({ where: { clinic_id: clinicId }, raw: true });
  return res.json({
    clinic_id: clinicId,
    assignment_scope: sharedWebContext?.record ? 'group' : 'clinic',
    group_id: sharedWebContext?.record ? sharedWebContext.groupId : null,
    has_hmac: !!record?.hmac_key,
    hmac_key: record?.hmac_key || null
  });
});

exports.getIntakeConfigSecretGroup = asyncHandler(async (req, res) => {
  const groupId = parseInteger(req.params.groupId);
  if (groupId === null) return res.status(400).json({ message: 'groupId requerido' });
  if (!(await requireIntakeConfigScopeAccess(req, res, { groupId, access: 'read' }))) return;

  const record = await IntakeConfig.findOne({ where: { group_id: groupId, assignment_scope: 'group' }, raw: true });
  return res.json({
    group_id: groupId,
    has_hmac: !!record?.hmac_key,
    hmac_key: record?.hmac_key || null
  });
});

// ======================================
// Verificación de instalación del snippet
// (UI autenticada)
// ======================================

// On-demand onboarding: typed broker reads and a narrow, consented local mutation.
exports.prepareAnalytics = asyncHandler(async (req, res) => {
  const body = req.body || {};
  const apply = req.params.action === 'apply';
  const allowed = ['clinic_id', 'group_id', 'domain', 'stream_name', 'verification_attestation',
    ...(apply ? ['expected_revision', 'channels', 'channels_reviewed'] : [])];
  const positiveId = v => Number.isSafeInteger(v) && v > 0 && v <= 2147483647;
  const clinicId = body.clinic_id ?? null;
  const groupId = body.group_id ?? null;
  if (!['plan', 'apply'].includes(req.params.action) || Object.keys(body).some(k => !allowed.includes(k))
    || (clinicId === null) === (groupId === null) || clinicId !== null && !positiveId(clinicId) || groupId !== null && !positiveId(groupId)
    || typeof body.domain !== 'string' || body.domain.length > 253
    || body.stream_name !== undefined && (typeof body.stream_name !== 'string' || !/^properties\/[1-9]\d{0,19}\/dataStreams\/[1-9]\d{0,19}$/.test(body.stream_name))
    || body.verification_attestation !== undefined && (typeof body.verification_attestation !== 'string' || body.verification_attestation.length > 32768)) {
    return res.status(400).json({ error: 'analytics_preparation_invalid' });
  }
  if (!await requireIntakeConfigScopeAccess(req, res, { clinicId, groupId, access: apply ? 'write' : 'read' })) return;
  if (clinicId && (await resolveSharedWebGroupConfigForClinic(clinicId))?.record) {
    return res.status(409).json({ error: 'analytics_shared_web', message: 'Selecciona el grupo para preparar su web compartida.' });
  }
  const record = await IntakeConfig.findOne({ where: groupId ? { assignment_scope: 'group', group_id: groupId } : { clinic_id: clinicId }, raw: true });
  if (!record) return res.status(409).json({ error: 'analytics_web_setup_required' });
  const clinicIds = groupId ? await resolveIntakeCandidateClinicIds({ groupId }) : [clinicId];
  if (!clinicIds.length) return res.status(403).json({ error: 'scope_forbidden' });
  try {
    const sessions = require('../services/accessSession.service');
    const session = await sessions.verify(sessions.bearer(req.headers.authorization));
    if (!require('../lib/delegatedOperationPolicy').isManagedBusinessSession(session) || !session.jti
      || Number(session.userId) !== Number(req.userData?.userId)) {
      return res.status(401).json({ error: 'google_discovery_session_required' });
    }
    const scopeInput = { clinicIdRaw: clinicId, groupIdRaw: groupId, assignmentScopeRaw: groupId ? 'group' : 'clinic' };
    const resolveEffectiveMappings = async transaction => {
      const current = await sessions.verify(sessions.bearer(req.headers.authorization));
      if (current.jti !== session.jti || current.userId !== session.userId) throw Object.assign(Error(), { code: 'google_discovery_session_required', status: 401 });
      if (transaction) await sessions.verifyReference({ userId: session.userId, sessionRef: session.jti, expiresAt: new Date(session.exp * 1000) }, { transaction });
      const members = groupId ? await resolveIntakeCandidateClinicIds({ groupId }) : [clinicId];
      if (members.length !== clinicIds.length || members.some(id => !clinicIds.includes(id))
        || !await hasMarketingClinicScopeAccess({ userId: session.userId, clinicIds, access: apply ? 'write' : 'read' })) {
        throw Object.assign(Error(), { code: 'scope_forbidden', status: 403 });
      }
      const resolved = await require('../services/scopeConnectionResolver.service').resolveGoogleConnectionForScope({
        userId: session.userId, ...scopeInput, allowLegacyUserFallback: false, metadataOnly: true });
      if (!resolved.connection) return [];
      return require('../services/googlePropertyInventoryScope.service').resolve({ kind: 'analytics', scopeInput, clinicIds, connectionId: Number(resolved.connection.id) });
    };
    const service = require('../services/analyticsPreparation.service').createAnalyticsPreparation({ db,
      broker: require('../services/analyticsBroker.service'), resolveEffectiveMappings });
    const result = apply ? await service.apply({ record, clinicIds, body }) : (await service.inspect({ record, clinicIds, body })).result;
    if (!apply && !await hasMarketingClinicScopeAccess({ userId: session.userId, clinicIds, access: 'write' })) {
      result.can_apply = false; result.pending.push('scope_forbidden');
    }
    return res.json(result);
  } catch (error) {
    const code = typeof error.code === 'string' && /^[a-z_]{1,80}$/.test(error.code) ? error.code : 'analytics_preparation_failed';
    return res.status([400, 401, 403, 409].includes(error.status) ? error.status : 503).json({ error: code });
  }
});

exports.verifySnippetInstalled = asyncHandler(async (req, res) => {
  const domainRaw = String(req.query.domain || '').trim();
  const clinicId = parseInteger(req.query.clinic_id);
  const groupId = parseInteger(req.query.group_id);
  const pageUrlRaw = String(req.query.url || req.query.page_url || '').trim();

  if (!domainRaw) {
    return res.status(400).json({ installed: false, details: 'Falta el parámetro domain' });
  }
  const domain = normalizeDomain(domainRaw);
  if (!domain) {
    return res.status(400).json({ installed: false, details: 'Dominio inválido' });
  }
  if (domain === 'localhost' || domain.endsWith('.local') || domain === '127.0.0.1') {
    return res.status(400).json({ installed: false, details: 'Dominio no permitido para verificación' });
  }

  // Requerimos un scope explícito para evitar verificar config de terceros por "solo dominio".
  if (clinicId === null && groupId === null) {
    return res.status(400).json({ installed: false, details: 'clinic_id o group_id requerido' });
  }
  if (clinicId !== null && groupId !== null) {
    return res.status(400).json({ installed: false, details: 'El scope de verificación es ambiguo' });
  }
  if (!(await requireIntakeConfigScopeAccess(req, res, { clinicId, groupId, access: 'read' }))) return;

  let record = null;
  let effectiveGroupId = groupId;
  if (clinicId !== null) {
    const sharedWebContext = await resolveSharedWebGroupConfigForClinic(clinicId);
    record = sharedWebContext?.record
      || await IntakeConfig.findOne({ where: { clinic_id: clinicId }, raw: true });
    effectiveGroupId = sharedWebContext?.record ? sharedWebContext.groupId : null;
  }
  if (!record && groupId !== null) {
    record = await IntakeConfig.findOne({ where: { group_id: groupId, assignment_scope: 'group' }, raw: true });
  }
  if (!record) {
    return res.status(404).json({ installed: false, details: 'No hay configuración de intake para este scope' });
  }

  const allowlist = Array.isArray(record.domains) ? record.domains : [];
  if (allowlist.length === 0) {
    return res.status(400).json({ installed: false, details: 'Añade al menos un dominio en la configuración antes de verificar' });
  }
  if (!isDomainAllowed(allowlist, domain)) {
    return res.status(403).json({ installed: false, details: 'Dominio no permitido para esta configuración' });
  }

  const scope = effectiveGroupId !== null ? 'group' : 'clinic';
  const expectedId = scope === 'group' ? (record.group_id || effectiveGroupId) : (record.clinic_id || clinicId);
  const expectedAttr = scope === 'group' ? 'data-group-id' : 'data-clinic-id';
  const recordConfig = record?.config && typeof record.config === 'object' && !Array.isArray(record.config)
    ? record.config
    : {};
  const recordFeatures = recordConfig.features && typeof recordConfig.features === 'object'
    && !Array.isArray(recordConfig.features)
    ? recordConfig.features
    : {};
  const configuredConsentEnabled = recordFeatures.consent_mode_enabled === true;
  const configuredConsentProvider = String(recordFeatures.consent_provider || '').trim().toLowerCase();
  const configuredExternalCmpProvider = String(recordFeatures.external_cmp_provider || '').trim().toLowerCase();

  // Construir URLs candidatas a verificar.
  // Si el usuario pasa una URL completa, la respetamos (pero debe coincidir el host allowlisted).
  const candidates = [];
  if (pageUrlRaw) {
    try {
      const u = new URL(pageUrlRaw);
      const host = normalizeDomain(u.hostname);
      if (!host || !isDomainAllowed(allowlist, host) || stripWww(host) !== stripWww(domain)) {
        return res.status(400).json({ installed: false, details: 'La URL no coincide con el dominio allowlisteado' });
      }
      candidates.push(u.toString());
    } catch {
      return res.status(400).json({ installed: false, details: 'URL inválida' });
    }
  } else {
    const base = stripWww(domain);
    candidates.push(`https://${base}/`);
    if (!base.startsWith('www.')) {
      candidates.push(`https://www.${base}/`);
    }
    candidates.push(`http://${base}/`);
    if (!base.startsWith('www.')) {
      candidates.push(`http://www.${base}/`);
    }
  }
  const uniqueCandidates = Array.from(new Set(candidates));

  const fetchSafeHtml = async (initialUrl, bypassCache = false) => {
    let currentUrl = initialUrl;
    for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
      const safeTarget = await resolveSafeHttpTarget(currentUrl);
      if (!isDomainAllowed(allowlist, normalizeDomain(safeTarget.hostname))) {
        throw new Error('La redirección salió del dominio allowlisteado');
      }
      try {
        const resp = await axios.get(safeTarget.url, {
          timeout: 8000,
          maxRedirects: 0,
          maxContentLength: 2 * 1024 * 1024,
          maxBodyLength: 2 * 1024 * 1024,
          httpAgent: safeTarget.httpAgent,
          httpsAgent: safeTarget.httpsAgent,
          proxy: false,
          headers: {
            'User-Agent': 'ClinicaClick Snippet Verifier/1.0',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            ...(bypassCache ? {
              'Cache-Control': 'no-cache, no-store, max-age=0',
              'Pragma': 'no-cache'
            } : {})
          },
          validateStatus: (status) => status >= 200 && status < 400
        });
        if (resp.status >= 300 && resp.status < 400) {
          const location = String(resp.headers?.location || '').trim();
          if (!location || redirectCount === 5) {
            throw new Error('La web devolvió demasiadas redirecciones o una redirección inválida');
          }
          currentUrl = new URL(location, safeTarget.url).toString();
          continue;
        }
        if (typeof resp.data === 'string' && resp.data.length > 0) {
          return { html: resp.data, finalUrl: safeTarget.url, lastError: null };
        }
        throw new Error('La web no devolvió contenido HTML');
      } finally {
        safeTarget.httpAgent.destroy();
        safeTarget.httpsAgent.destroy();
      }
    }
    throw new Error('La web superó el límite de redirecciones');
  };

  const fetchFirstHtml = async (urls, bypassCache = false) => {
    let lastError = null;

    for (const url of urls) {
      try {
        return await fetchSafeHtml(url, bypassCache);
      } catch (e) {
        lastError = e;
      }
    }

    return { html: null, finalUrl: null, lastError };
  };

  const verifyConfiguredLegalPages = async (checkedUrl) => {
    const config = record?.config && typeof record.config === 'object' && !Array.isArray(record.config)
      ? record.config
      : {};
    const texts = config?.texts && typeof config.texts === 'object' && !Array.isArray(config.texts)
      ? config.texts
      : {};
    const definitions = {
      legal: texts.legal_url || texts.terms_url || null,
      cookies: texts.cookies_url || null,
      privacy: texts.privacy_url || null,
    };
    const baseUrl = checkedUrl || `https://${stripWww(domain)}/`;
    const pages = {};

    for (const [key, configuredValue] of Object.entries(definitions)) {
      const raw = String(configuredValue || '').trim();
      if (!raw) {
        pages[key] = { configured: false, reachable: false, url: null, reason: 'missing_url' };
        continue;
      }
      let absoluteUrl;
      try {
        absoluteUrl = new URL(raw, baseUrl).toString();
        const host = normalizeDomain(new URL(absoluteUrl).hostname);
        if (!host || !isDomainAllowed(allowlist, host)) {
          pages[key] = { configured: true, reachable: false, url: absoluteUrl, reason: 'domain_not_allowed' };
          continue;
        }
      } catch (_error) {
        pages[key] = { configured: true, reachable: false, url: raw, reason: 'invalid_url' };
        continue;
      }

      try {
        const fetched = await fetchSafeHtml(absoluteUrl, false);
        pages[key] = {
          configured: true,
          reachable: true,
          url: absoluteUrl,
          checked_url: fetched.finalUrl || absoluteUrl,
          reason: null,
        };
      } catch (error) {
        pages[key] = {
          configured: true,
          reachable: false,
          url: absoluteUrl,
          reason: 'unreachable',
          details: truncateString(error?.message || 'No se pudo abrir la URL', 255),
        };
      }
    }

    const values = Object.values(pages);
    return {
      legal_pages: pages,
      legal_urls_detected: values.every((page) => page.configured && page.reachable),
      missing_legal_urls: Object.entries(pages)
        .filter(([, page]) => !page.configured)
        .map(([key]) => key),
      unreachable_legal_urls: Object.entries(pages)
        .filter(([, page]) => page.configured && !page.reachable)
        .map(([key]) => key),
    };
  };

  const withCacheBust = (url) => {
    try {
      const u = new URL(url);
      u.searchParams.set('cc_cache_bust', Date.now().toString());
      return u.toString();
    } catch {
      return url;
    }
  };

  const isClinicaClickAssetHost = (src, checkedUrl) => {
    try {
      const url = new URL(src, checkedUrl || `https://${domain}/`);
      const host = normalizeDomain(url.hostname);
      return Boolean(
        host === 'clinicaclick.com' ||
        host.endsWith('.clinicaclick.com')
      );
    } catch {
      return false;
    }
  };

  const fetchSnippetScriptInfo = async (src, checkedUrl) => {
    if (!src || !isClinicaClickAssetHost(src, checkedUrl)) return null;
    try {
      let currentUrl = new URL(src, checkedUrl || `https://${domain}/`).toString();
      let body = '';
      let finalUrl = null;
      for (let redirectCount = 0; redirectCount <= 3; redirectCount += 1) {
        const safeTarget = await resolveSafeHttpTarget(currentUrl);
        if (!isClinicaClickAssetHost(safeTarget.url, safeTarget.url)) {
          throw new Error('El runtime redirigió fuera de los dominios de ClinicaClick');
        }
        try {
          const resp = await axios.get(safeTarget.url, {
            timeout: 5000,
            maxRedirects: 0,
            maxContentLength: 512 * 1024,
            maxBodyLength: 512 * 1024,
            httpAgent: safeTarget.httpAgent,
            httpsAgent: safeTarget.httpsAgent,
            proxy: false,
            headers: {
              'User-Agent': 'ClinicaClick Snippet Verifier/1.0',
              'Accept': 'application/javascript,text/javascript,*/*;q=0.8',
              'Cache-Control': 'no-cache',
              'Pragma': 'no-cache',
            },
            validateStatus: (status) => status >= 200 && status < 400,
          });
          if (resp.status >= 300 && resp.status < 400) {
            const location = String(resp.headers?.location || '').trim();
            if (!location || redirectCount === 3) {
              throw new Error('El runtime devolvió demasiadas redirecciones o una redirección inválida');
            }
            currentUrl = new URL(location, safeTarget.url).toString();
            continue;
          }
          body = typeof resp.data === 'string' ? resp.data : '';
          finalUrl = safeTarget.url;
          break;
        } finally {
          safeTarget.httpAgent.destroy();
          safeTarget.httpsAgent.destroy();
        }
      }
      if (!body) return null;
      return { body, finalUrl: finalUrl || currentUrl };
    } catch (err) {
      console.warn('[intake] No se pudo inspeccionar runtime del snippet', src, err?.message || err);
      return null;
    }
  };

  const detectExternalCookieNotice = (htmlToCheck) => {
    const html = String(htmlToCheck || '');
    const providers = detectExternalCookieProviders(html);

    // Detect an actual default command in served HTML. WP Consent API merely
    // exposes a category API and is not proof that Google Consent Mode is
    // configured or that a default-denied command runs before advertising.
    const googleConsentModeDetected =
      /(?:\b|\.)gtag\s*\(\s*['"]consent['"]\s*,\s*['"]default['"]/i.test(html);

    // JoinChat es el chat heredado que estamos sustituyendo por el runtime de
    // ClinicaClick. Informarlo en la misma verificacion permite migrar en dos
    // tiempos: instalar y verificar primero; desactivar JoinChat despues.
    const joinChatDetected = detectLegacyJoinChat(html);

    return {
      cookie_notice_detected: providers.length > 0,
      cookie_notice_provider: providers.join(', ') || null,
      cookie_notice_providers: providers,
      google_consent_mode_detected: googleConsentModeDetected,
      legacy_chat_detected: joinChatDetected,
      legacy_chat_provider: joinChatDetected ? 'JoinChat' : null,
    };
  };

  const getSnippetRuntimeInfo = async (tags, checkedUrl) => {
    return inspectSnippetRuntime({
      tags,
      checkedUrl,
      fetchScript: fetchSnippetScriptInfo,
      isAllowedAssetUrl: isClinicaClickAssetHost,
    });
  };

  const evaluateSnippetHtml = async (htmlToCheck, checkedUrl) => {
    const externalCookieNoticeInfo = detectExternalCookieNotice(htmlToCheck);
    const snippetTags = snippetTagsInHtml(htmlToCheck, checkedUrl, isClinicaClickAssetHost);
    if (snippetTags.length === 0) {
      return {
        installed: false,
        reason: 'missing_snippet',
        checked_url: checkedUrl,
        details: `No se encontró el fragmento de código de medición de ClinicaClick en ${checkedUrl || domain}.`,
        ...externalCookieNoticeInfo,
      };
    }

    const tagsForScope = snippetTags.filter((tag) => readDiagnosticAttribute(tag, expectedAttr) === String(expectedId));
    if (tagsForScope.length === 0) {
      // Pista útil: ¿hay intake.js pero con otro scope/id?
      const clinicIdMatch = snippetTags.map((t) => t.match(/data-clinic-id\s*=\s*['"]?(\d+)['"]?/i)).find(Boolean);
      const groupIdMatch = snippetTags.map((t) => t.match(/data-group-id\s*=\s*['"]?(\d+)['"]?/i)).find(Boolean);
      const hint = clinicIdMatch?.[1]
        ? `Se detectó data-clinic-id="${clinicIdMatch[1]}".`
        : (groupIdMatch?.[1] ? `Se detectó data-group-id="${groupIdMatch[1]}".` : null);
      return {
        installed: false,
        reason: 'scope_mismatch',
        checked_url: checkedUrl,
        details: `Se encontró el fragmento de código de medición, pero no coincide con esta configuración (${expectedAttr}="${expectedId}").${hint ? ` ${hint}` : ''}`,
        ...externalCookieNoticeInfo,
      };
    }

    const runtimeInfo = await getSnippetRuntimeInfo(tagsForScope, checkedUrl);
    const consentAttributesDetected = tagsForScope.some((tag) => {
      const enabled = tag.match(/data-consent-mode-enabled\s*=\s*['"]([^'"]+)['"]/i)?.[1];
      const provider = tag.match(/data-consent-provider\s*=\s*['"]([^'"]+)['"]/i)?.[1];
      return String(enabled || '').trim().toLowerCase() === 'true'
        && String(provider || '').trim().toLowerCase() === configuredConsentProvider;
    });
    const clinicaclickBootstrapDetected =
      /data-clinicaclick-consent-bootstrap\s*=\s*['"][^'"]+['"]/i.test(htmlToCheck)
      && /ClinicaClickConsentBootstrap/i.test(htmlToCheck)
      && /(?:\b|\.)gtag\s*\(\s*['"]consent['"]\s*,\s*['"]default['"]/i.test(htmlToCheck);
    const providerBootstrapDetected = configuredConsentProvider === 'clinicaclick'
      ? clinicaclickBootstrapDetected
      : (
          configuredConsentProvider === 'external_cmp'
          && externalCookieNoticeInfo.cookie_notice_detected === true
          && cookieNoticeProviderMatches(
            externalCookieNoticeInfo.cookie_notice_providers,
            configuredExternalCmpProvider,
          )
          && externalCookieNoticeInfo.google_consent_mode_detected === true
        );
    const consentModeDetected = configuredConsentEnabled
      && ['clinicaclick', 'external_cmp'].includes(configuredConsentProvider)
      && runtimeInfo.runtime_compatible === true
      && consentAttributesDetected
      && providerBootstrapDetected;
    const detectedRuntime = {
      ...runtimeInfo,
      consent_attributes_detected: consentAttributesDetected,
      consent_bootstrap_detected: providerBootstrapDetected,
      consent_mode_detected: consentModeDetected,
    };

    // Si existe HMAC en backend, aceptar cualquier tag del scope que tenga la clave vigente.
    // El plugin/editor actuales no publican esa clave: exponen un relay
    // same-origin fijo y firman server-side. El HMAC en el tag se conserva solo
    // como compatibilidad durante la migración de snippets manuales antiguos.
    if (record.hmac_key) {
      const expectedHmac = String(record.hmac_key).trim();
      const hmacKeys = tagsForScope.map((tag) => {
        const m = tag.match(/data-hmac-key\s*=\s*['"]([^'"]+)['"]/i);
        return m?.[1] ? String(m[1]).trim() : null;
      });

      if (hmacKeys.includes(expectedHmac)) {
        return { installed: true, checked_url: checkedUrl, security_transport: 'legacy_browser_hmac', ...detectedRuntime, ...externalCookieNoticeInfo, consent_mode_detected: consentModeDetected };
      }

      const sameOriginBridgeDetected = tagsForScope.some((tag) => {
        const value = tag.match(/data-event-bridge-url\s*=\s*['"]([^'"]+)['"]/i)?.[1];
        return String(value || '').trim() === '/_clinicaclick/events';
      });
      if (sameOriginBridgeDetected) {
        return {
          installed: true,
          checked_url: checkedUrl,
          security_transport: 'same_origin_server_bridge',
          ...detectedRuntime,
          ...externalCookieNoticeInfo,
          consent_mode_detected: consentModeDetected,
        };
      }

      if (hmacKeys.every((key) => !key)) {
        return {
          installed: false,
          reason: 'missing_secure_transport',
          checked_url: checkedUrl,
          details: 'Se encontró el fragmento de medición, pero no su canal seguro de envío. Actualiza el plugin o vuelve a copiar el fragmento.',
          ...detectedRuntime,
          ...externalCookieNoticeInfo,
        };
      }

      return {
        installed: false,
        reason: 'hmac_mismatch',
        checked_url: checkedUrl,
        details: 'Se encontró el fragmento de código de medición, pero la clave de seguridad no coincide con la que tiene guardada ClinicaClick.',
        ...detectedRuntime,
        ...externalCookieNoticeInfo,
      };
    }

    return { installed: true, checked_url: checkedUrl, ...detectedRuntime, ...externalCookieNoticeInfo, consent_mode_detected: consentModeDetected };
  };

  const storedEvidence = await readStoredWebEvidence({
    models: db,
    Op,
    scopeType: scope,
    scopeId: expectedId,
    clinicId,
    domain,
    locationIds: configuredClinicIds(record),
  });
  const diagnosticsFor = (html, checkedUrl, evaluation) => buildWebDiagnostics({
    html, checkedUrl, evaluation, stored: storedEvidence, features: record?.config?.features,
    isAllowedAssetUrl: isClinicaClickAssetHost, expectedAttr, expectedId,
  });
  const primaryFetch = await fetchFirstHtml(uniqueCandidates, false);

  if (!primaryFetch.html) {
    const code = primaryFetch.lastError?.response?.status || null;
    return res.status(502).json({
      installed: false,
      diagnostics: diagnosticsFor(null, null, {}),
      details: `No se pudo acceder a ${domain} para verificar${code ? ` (HTTP ${code})` : ''}`
    });
  }

  const primaryEvaluation = await evaluateSnippetHtml(primaryFetch.html, primaryFetch.finalUrl);
  const diagnostics = diagnosticsFor(primaryFetch.html, primaryFetch.finalUrl, primaryEvaluation);
  const legalPageVerification = await verifyConfiguredLegalPages(
    primaryEvaluation.checked_url || primaryFetch.finalUrl
  );
  if (primaryEvaluation.installed) {
    const configHash = buildVerificationConfigHash({
      scopeType: scope,
      scopeId: expectedId,
      domains: record.domains,
      config: recordConfig,
      hmacKey: record.hmac_key,
    });
    const attestation = issueVerificationAttestation({
      scopeType: scope,
      scopeId: expectedId,
      domain,
      configHash,
      signals: {
        ...primaryEvaluation,
        ...legalPageVerification,
        analytics_tags: diagnostics.tags,
      },
    });
    return res.json({
      installed: true,
      diagnostics,
      checked_url: primaryEvaluation.checked_url,
      consent_mode_detected: !!primaryEvaluation.consent_mode_detected,
      uses_loader: !!primaryEvaluation.uses_loader,
      runtime_version: primaryEvaluation.runtime_version || null,
      runtime_declared_version: primaryEvaluation.runtime_declared_version || null,
      runtime_compatible: !!primaryEvaluation.runtime_compatible,
      security_transport: primaryEvaluation.security_transport || (record.hmac_key ? 'legacy_browser_hmac' : null),
      cookie_notice_detected: !!primaryEvaluation.cookie_notice_detected,
      cookie_notice_provider: primaryEvaluation.cookie_notice_provider || null,
      google_consent_mode_detected: !!primaryEvaluation.google_consent_mode_detected,
      legacy_chat_detected: !!primaryEvaluation.legacy_chat_detected,
      legacy_chat_provider: primaryEvaluation.legacy_chat_provider || null,
      ...legalPageVerification,
      verification_attestation: attestation.token,
      verification_attestation_expires_at: attestation.expiresAt,
      verification_attestation_error: attestation.reason,
    });
  }

  const bypassCandidates = uniqueCandidates.map(withCacheBust);
  const bypassFetch = await fetchFirstHtml(bypassCandidates, true);
  if (bypassFetch.html) {
    const bypassEvaluation = await evaluateSnippetHtml(bypassFetch.html, bypassFetch.finalUrl);
    if (bypassEvaluation.installed) {
      return res.json({
        installed: false,
        cache_stale: true,
        diagnostics: {
          ...diagnostics,
          installation: { ...diagnostics.installation, status: 'cache_stale' },
        },
        checked_url: primaryEvaluation.checked_url || primaryFetch.finalUrl,
        bypass_checked_url: bypassEvaluation.checked_url,
        consent_mode_detected: !!bypassEvaluation.consent_mode_detected,
        uses_loader: !!bypassEvaluation.uses_loader,
        runtime_version: bypassEvaluation.runtime_version || null,
        runtime_declared_version: bypassEvaluation.runtime_declared_version || null,
        runtime_compatible: !!bypassEvaluation.runtime_compatible,
        cookie_notice_detected: !!bypassEvaluation.cookie_notice_detected,
        cookie_notice_provider: bypassEvaluation.cookie_notice_provider || null,
        google_consent_mode_detected: !!bypassEvaluation.google_consent_mode_detected,
        legacy_chat_detected: !!bypassEvaluation.legacy_chat_detected,
        legacy_chat_provider: bypassEvaluation.legacy_chat_provider || null,
        ...legalPageVerification,
        details: 'La web devuelve el fragmento seguro al saltar caché, pero la página normal sigue sirviendo una versión antigua. Purga la caché de WordPress, del hosting o de la CDN y vuelve a verificar.'
      });
    }
  }

  return res.json({ ...primaryEvaluation, ...legalPageVerification, diagnostics });
});

// ===========================
// Eventos genéricos (ViewContent, Contact, Schedule, Purchase)
// ===========================

const getHostnameFromUrl = (value) => {
  if (!value || typeof value !== 'string') return null;
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
};

exports.registerWhatsappOrigin = asyncHandler(async (req, res) => {
  if (!WhatsAppWebOrigin) {
    return res.status(503).json({ success: false, message: 'WhatsApp web origin no disponible' });
  }

  const body = req.body || {};
  const ref = cleanString(body.ref)?.toLowerCase();
  if (!ref || !/^[a-f0-9]{8,64}$/.test(ref)) {
    return res.status(400).json({ success: false, message: 'ref inválido' });
  }

  let clinicIdParsed = parseInteger(coalesce(body.clinic_id, body.clinica_id, body.clinicId));
  let groupIdParsed = parseInteger(coalesce(body.group_id, body.grupo_clinica_id, body.groupId));
  const pageUrl = truncateString(coalesce(body.page_url, body.pageUrl), 1024);
  const googleAdsCampaignId = resolveGoogleAdsCampaignId({
    ccCandidates: [body.cc_gads_campaign_id],
    canonicalCandidates: [body.google_ads_campaign_id, body.google_campaign_id],
    gadCandidates: [body.gad_campaignid, body.gadCampaignId],
    urls: [pageUrl, body.landing_url, body.landingUrl],
  });
  const derivedDomain = getHostnameFromUrl(pageUrl || '');
  const domain = normalizeDomain(coalesce(body.domain, derivedDomain));
  if (domain && !/^[a-z0-9.-]+$/.test(domain)) {
    return res.status(400).json({ success: false, message: 'domain inválido' });
  }

  let clinicCfg = null;
  let groupCfg = null;
  let domainCfg = null;
  if (clinicIdParsed !== null) {
    clinicCfg = await IntakeConfig.findOne({ where: { clinic_id: clinicIdParsed }, raw: true });
  }
  if (groupIdParsed !== null) {
    groupCfg = await IntakeConfig.findOne({ where: { group_id: groupIdParsed, assignment_scope: 'group' }, raw: true });
  }
  if (domain) {
    domainCfg = await IntakeConfig.findOne({
      where: db.Sequelize.literal(`JSON_CONTAINS(COALESCE(domains,'[]'), '\"${domain}\"') AND assignment_scope='clinic'`),
      order: [['created_at', 'ASC'], ['id', 'ASC']],
      raw: true,
    });
    if (!domainCfg) {
      domainCfg = await IntakeConfig.findOne({
        where: db.Sequelize.literal(`JSON_CONTAINS(COALESCE(domains,'[]'), '\"${domain}\"') AND assignment_scope='group'`),
        order: [['created_at', 'ASC'], ['id', 'ASC']],
        raw: true,
      });
    }
  }

  ({ clinicCfg, groupCfg, domainCfg } = await resolveEffectivePublicIntakeRecords({
    clinicCfg,
    groupCfg,
    domainCfg,
    clinicId: clinicIdParsed,
    groupId: groupIdParsed,
    models: db,
  }));
  [clinicCfg, groupCfg, domainCfg] = await Promise.all([
    withRuntimeTransitionHmacs(clinicCfg),
    withRuntimeTransitionHmacs(groupCfg),
    withRuntimeTransitionHmacs(domainCfg),
  ]);
  const provided = req.headers[SIGNATURE_HEADER] || req.headers[SIGNATURE_HEADER_SHA];
  const artifactRuntime = await runtimeConfigFromArtifactHeader(req, [clinicCfg, groupCfg, domainCfg]);
  if (artifactRuntime.present && !artifactRuntime.config) {
    return res.status(409).json({ success: false, message: 'La versión web publicada ya no está autorizada.', code: 'intake_web_artifact_not_authorized' });
  }
  const cfg = artifactRuntime.config || pickMatchingIntakeConfig({
    req,
    providedSignature: provided,
    clinicCfg,
    groupCfg,
    domainCfg
  });

  if (cfg && Array.isArray(cfg.domains) && cfg.domains.length > 0) {
    if (!domain || !isDomainAllowed(cfg.domains, domain)) {
      return res.status(403).json({ success: false, message: 'Domain not allowed' });
    }
  }

  const intakeAuthentication = authenticatePublicIntakeRequest({
    req,
    config: cfg,
    fallbackSecret: process.env.INTAKE_WEB_SECRET,
  });
  if (!intakeAuthentication.ok) {
    return res.status(intakeAuthentication.status).json({
      success: false,
      message: intakeAuthentication.message,
      code: intakeAuthentication.code,
    });
  }
  req.publicIntakeAuthentication = intakeAuthentication.source;

  const domainClinicId = parseInteger(domainCfg?.clinic_id);
  const domainGroupId = parseInteger(domainCfg?.group_id);
  if (clinicIdParsed === null && domainClinicId !== null) {
    clinicIdParsed = domainClinicId;
  }
  if (groupIdParsed === null && domainGroupId !== null) {
    groupIdParsed = domainGroupId;
  }
  if (clinicIdParsed === null && groupIdParsed !== null) {
    const pageClinic = await resolveClinicByPageUrlWithinGroup(
      groupIdParsed,
      pageUrl,
      [cfg, groupCfg, domainCfg].find((record) => record?.assignment_scope === 'group') || null,
    );
    clinicIdParsed = parseInteger(pageClinic?.id_clinica)
      || await resolveFallbackClinicForGroup(groupIdParsed);
  }
  if (clinicIdParsed === null && groupIdParsed === null) {
    return res.status(400).json({ success: false, message: 'clinic_id o group_id requerido' });
  }

  const ttlDays = Math.max(1, parseInteger(process.env.WHATSAPP_WEB_ORIGIN_TTL_DAYS) || 7);
  const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);
  const payload = {
    ref,
    clinic_id: clinicIdParsed,
    group_id: groupIdParsed,
    domain: truncateString(domain, 255),
    page_url: pageUrl,
    referrer: truncateString(body.referrer, 1024),
    utm_source: truncateString(body.utm_source, 128),
    utm_medium: truncateString(body.utm_medium, 128),
    utm_campaign: truncateString(body.utm_campaign, 128),
    utm_content: truncateString(body.utm_content, 128),
    utm_term: truncateString(body.utm_term, 128),
    gclid: truncateString(body.gclid, 128),
    gbraid: truncateString(body.gbraid || body.gBraid, 255),
    wbraid: truncateString(body.wbraid || body.wBraid, 255),
    ga_client_id: truncateString(body.ga_client_id || body.gaClientId || body.client_id, 191),
    google_ads_customer_id: truncateString(body.google_ads_customer_id || body.cc_gads_customer_id, 32),
    google_ads_campaign_id: googleAdsCampaignId,
    fbclid: truncateString(body.fbclid, 128),
    ttclid: truncateString(body.ttclid, 128),
    event_id: truncateString(req.headers[EVENT_ID_HEADER] || body.event_id || body.eventId, 128),
    expires_at: expiresAt,
    metadata: body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
      ? body.metadata
      : null,
  };

  const existing = await WhatsAppWebOrigin.findOne({ where: { ref } });
  let record = existing;
  let created = false;
  if (existing) {
    await existing.update(payload);
  } else {
    record = await WhatsAppWebOrigin.create(payload);
    created = true;
  }

  return res.json({
    success: true,
    ref,
    id: record.id,
    created,
    expires_at: expiresAt.toISOString(),
  });
});

exports.receiveIntakeEvent = asyncHandler(async (req, res) => {
  return await googleCutoverAdmission.run('intake_events', async () => {

  const body = req.body || {};

  const eventName = body.event_name || body.eventName || 'ViewContent';
  let clinicIdParsed = parseInteger(coalesce(body.clinic_id, body.clinica_id, body.clinicId));
  let groupIdParsed = parseInteger(coalesce(body.group_id, body.grupo_clinica_id, body.groupId));

  const eventSourceUrl = coalesce(
    body.event_source_url,
    body.eventSourceUrl,
    body.page_url,
    body.pageUrl,
    body.event_data?.page_url,
    body.event_data?.pageUrl
  );

  const domainFromBody = body.domain || null;
  const derivedDomain = getHostnameFromUrl(eventSourceUrl || '');
  const domain = normalizeDomain(domainFromBody || derivedDomain) || '';

  const customDataFromBody =
    body.custom_data && typeof body.custom_data === 'object' && !Array.isArray(body.custom_data) ? body.custom_data : {};
  const eventDataFromBody =
    body.event_data && typeof body.event_data === 'object' && !Array.isArray(body.event_data) ? body.event_data : {};

  // Aceptar el payload del snippet "v2" (campos planos + event_data) y el payload "canónico" (custom_data/user_data).
  const custom_data = {
    ...customDataFromBody,
    ...eventDataFromBody
  };

  // Compat: campos planos (utm/gclid/etc.)
  if (body.source && custom_data.source == null) custom_data.source = body.source;
  if (body.source_detail && custom_data.source_detail == null) custom_data.source_detail = body.source_detail;
  if (body.utm_campaign && custom_data.utm_campaign == null) custom_data.utm_campaign = body.utm_campaign;
  if (body.gclid && custom_data.gclid == null) custom_data.gclid = body.gclid;
  if (body.gbraid && custom_data.gbraid == null) custom_data.gbraid = body.gbraid;
  if (body.wbraid && custom_data.wbraid == null) custom_data.wbraid = body.wbraid;
  if (body.fbclid && custom_data.fbclid == null) custom_data.fbclid = body.fbclid;
  if (body.value != null && custom_data.value == null) custom_data.value = body.value;
  if (body.currency && custom_data.currency == null) custom_data.currency = body.currency;
  const googleAdsCampaignId = resolveGoogleAdsCampaignId({
    ccCandidates: [
      body.cc_gads_campaign_id,
      customDataFromBody.cc_gads_campaign_id,
      eventDataFromBody.cc_gads_campaign_id,
    ],
    canonicalCandidates: [
      body.google_ads_campaign_id,
      body.google_campaign_id,
      customDataFromBody.google_ads_campaign_id,
      customDataFromBody.google_campaign_id,
      customDataFromBody.campaign_id,
      eventDataFromBody.google_ads_campaign_id,
    ],
    gadCandidates: [
      body.gad_campaignid,
      body.gadCampaignId,
      customDataFromBody.gad_campaignid,
      eventDataFromBody.gad_campaignid,
    ],
    urls: [
      eventSourceUrl,
      body.landing_url,
      body.landingUrl,
      eventDataFromBody.landing_url,
      eventDataFromBody.landingUrl,
    ],
  });
  if (googleAdsCampaignId) {
    custom_data.campaign_id = googleAdsCampaignId;
    custom_data.google_ads_campaign_id = googleAdsCampaignId;
  }

  const userDataFromBody =
    body.user_data && typeof body.user_data === 'object' && !Array.isArray(body.user_data) ? body.user_data : {};

  // Compat: algunos clientes pueden mandar lead_data (nombre/email/telefono) también en eventos.
  const leadDataFromBody =
    body.lead_data && typeof body.lead_data === 'object' && !Array.isArray(body.lead_data) ? body.lead_data : {};

  const user_data = {
    ...userDataFromBody,
    ...leadDataFromBody
  };

  const fbp = body.fbp || user_data.fbp;
  const fbc = body.fbc || user_data.fbc;

  let clinicCfg = null;
  let groupCfg = null;
  let domainCfg = null;
  if (clinicIdParsed !== null) {
    clinicCfg = await IntakeConfig.findOne({ where: { clinic_id: clinicIdParsed }, raw: true });
  }
  if (groupIdParsed !== null) {
    groupCfg = await IntakeConfig.findOne({ where: { group_id: groupIdParsed, assignment_scope: 'group' }, raw: true });
  }
  if (domain) {
    domainCfg = await IntakeConfig.findOne({
      where: db.Sequelize.literal(`JSON_CONTAINS(COALESCE(domains,'[]'), '\"${domain.toLowerCase()}\"') AND assignment_scope='clinic'`),
      order: [['created_at', 'ASC'], ['id', 'ASC']],
    });
    if (!domainCfg) {
      domainCfg = await IntakeConfig.findOne({
        where: db.Sequelize.literal(`JSON_CONTAINS(COALESCE(domains,'[]'), '\"${domain.toLowerCase()}\"') AND assignment_scope='group'`),
        order: [['created_at', 'ASC'], ['id', 'ASC']],
      });
    }
    if (domainCfg) domainCfg = domainCfg.get ? domainCfg.get({ plain: true }) : domainCfg;
  }

  ({ clinicCfg, groupCfg, domainCfg } = await resolveEffectivePublicIntakeRecords({
    clinicCfg,
    groupCfg,
    domainCfg,
    clinicId: clinicIdParsed,
    groupId: groupIdParsed,
    models: db,
  }));
  [clinicCfg, groupCfg, domainCfg] = await Promise.all([
    withRuntimeTransitionHmacs(clinicCfg),
    withRuntimeTransitionHmacs(groupCfg),
    withRuntimeTransitionHmacs(domainCfg),
  ]);
  const provided = req.headers['x-cc-signature'] || req.headers['x-cc-signature-sha256'];
  const artifactRuntime = await runtimeConfigFromArtifactHeader(req, [clinicCfg, groupCfg, domainCfg]);
  if (artifactRuntime.present && !artifactRuntime.config) {
    return res.status(409).json({ message: 'La versión web publicada ya no está autorizada.', code: 'intake_web_artifact_not_authorized' });
  }
  const cfg = artifactRuntime.config || pickMatchingIntakeConfig({
    req,
    providedSignature: provided,
    clinicCfg,
    groupCfg,
    domainCfg
  });

  if (cfg && Array.isArray(cfg.domains) && cfg.domains.length > 0) {
    // Si hay allowlist configurada, el dominio es obligatorio.
    if (!domain || !isDomainAllowed(cfg.domains, domain)) {
      return res.status(403).json({ message: 'Domain not allowed' });
    }
  }

  const intakeAuthentication = authenticatePublicIntakeRequest({
    req,
    config: cfg,
    fallbackSecret: process.env.INTAKE_WEB_SECRET,
  });
  if (!intakeAuthentication.ok) {
    return res.status(intakeAuthentication.status).json({
      message: intakeAuthentication.message,
      code: intakeAuthentication.code,
    });
  }
  req.publicIntakeAuthentication = intakeAuthentication.source;

  const domainClinicId = parseInteger(domainCfg?.clinic_id);
  const domainGroupId = parseInteger(domainCfg?.group_id);
  if (clinicIdParsed === null && domainClinicId !== null) {
    clinicIdParsed = domainClinicId;
  }
  if (groupIdParsed === null && domainGroupId !== null) {
    groupIdParsed = domainGroupId;
  }
  if (clinicIdParsed === null && groupIdParsed !== null) {
    const pageClinic = await resolveClinicByPageUrlWithinGroup(
      groupIdParsed,
      eventSourceUrl,
      [cfg, groupCfg, domainCfg].find((record) => record?.assignment_scope === 'group') || null,
    );
    clinicIdParsed = parseInteger(pageClinic?.id_clinica);
  }
  if (clinicIdParsed === null && groupIdParsed !== null && String(eventName).trim().toLowerCase() === 'callinitiated') {
    const clickedTel = cleanString(coalesce(
      body.clicked_tel,
      body.clickedTel,
      eventDataFromBody.clicked_tel,
      eventDataFromBody.clickedTel,
    ));
    const phoneClinic = await resolveClinicByPhoneWithinGroup(
      groupIdParsed,
      clickedTel,
      [cfg, groupCfg, domainCfg].find((record) => record?.assignment_scope === 'group') || null,
    );
    clinicIdParsed = parseInteger(phoneClinic?.id_clinica);
  }

  const finalClinicCfg = clinicIdParsed !== null
    ? await IntakeConfig.findOne({ where: { clinic_id: clinicIdParsed }, raw: true })
    : null;
  const finalGroupCfg = groupIdParsed !== null
    ? await IntakeConfig.findOne({ where: { group_id: groupIdParsed, assignment_scope: 'group' }, raw: true })
    : null;
  const effectiveTracking = resolveEffectiveTrackingFromRecords({
    clinicId: clinicIdParsed,
    groupId: groupIdParsed,
    selectedRecord: cfg,
    clinicCfg: finalClinicCfg,
    groupCfg: finalGroupCfg
  });
  const metaRuntime = await resolveMetaCapiRuntimeConfig({
    clinicId: clinicIdParsed,
    groupId: groupIdParsed,
    selectedRecord: cfg,
    clinicCfg: finalClinicCfg,
    groupCfg: finalGroupCfg
  });
  const consentRecord = cfg || finalClinicCfg || finalGroupCfg || null;
  const consentModeEnabled = [cfg, finalClinicCfg, finalGroupCfg].some(isConsentModeEnabledForRecord);
  const marketingConsent = normalizeMarketingConsent(body.consent || custom_data.consent || eventDataFromBody.consent || null);
  const allowAdPlatformEvents = body.first_party_only !== true
    && (!consentModeEnabled || marketingConsent === true);

  try {
    await webEventsService.recordWebEvent({
      req,
      body,
      cfgRecord: consentRecord,
      clinicId: cfg?.clinic_id || clinicIdParsed || null,
      groupId: cfg?.group_id || groupIdParsed || null,
      eventName: eventName || 'ViewContent',
      eventSourceUrl,
      customData: custom_data
    });
  } catch (webEventErr) {
    console.warn('⚠️ WebEvent persist error:', webEventErr.message || webEventErr);
  }

  const userData = buildMetaUserData({
    email: user_data.email,
    phone: user_data.phone || user_data.telefono,
    ip: user_data.ip || req.headers['x-forwarded-for'] || req.socket?.remoteAddress,
    ua: user_data.ua || req.headers['user-agent'],
    fbp: fbp || user_data.fbp,
    fbc: fbc || user_data.fbc,
    externalId: user_data.external_id
  });

  if (allowAdPlatformEvents) {
    await sendMetaEvent({
      eventName: eventName || 'ViewContent',
      eventTime: body.event_time || Math.floor(Date.now() / 1000),
      eventId: body.event_id || undefined,
      actionSource: body.action_source || 'website',
      eventSourceUrl: eventSourceUrl || undefined,
      clinicId: cfg?.clinic_id || clinicIdParsed || null,
      source: custom_data.source,
      sourceDetail: custom_data.source_detail,
      utmCampaign: custom_data.utm_campaign,
      value: custom_data.value,
      currency: custom_data.currency || 'EUR',
      userData,
      pixelId: metaRuntime.pixelId,
      accessToken: metaRuntime.accessToken,
      signalPolicyRecord: metaRuntime.signalPolicyRecord,
      webPolicyRecord: metaRuntime.webPolicyRecord,
      adAccountId: metaRuntime.adAccountId,
      campaignId: custom_data.meta_ads_campaign_id || null,
      advertisingConsent: marketingConsent,
      attribution: { ...body, custom_data }
    });
  }

  // Google Ads Enhanced Conversions (server-side)
  // Prioridad de configuración:
  // 1) custom_data del propio evento
  // 2) config.google_ads (clínica/grupo)
  // 3) variables de entorno
  try {
    await maybeUploadGoogleConversion({
      cfgRecord: cfg,
      signalPolicyRecord: effectiveTracking.google_ads?.config_source === 'group' ? finalGroupCfg : finalClinicCfg,
      googleAdsConfig: effectiveTracking.google_ads,
      eventName: eventName || 'ViewContent',
      customData: {
        ...custom_data,
        conversion_time: coalesce(custom_data.conversion_time, custom_data.conversionDateTime, body.event_time)
      },
      userData: user_data,
      consent: body.consent || null,
      eventId: body.event_id || user_data.external_id || null,
      clinicId: clinicIdParsed,
      groupId: groupIdParsed,
      assignmentScope: effectiveTracking.google_ads?.config_source === 'group' ? 'group' : 'clinic',
      allowUpload: allowAdPlatformEvents,
      consentModeEnabled
    });
  } catch (adsErr) {
    console.warn('⚠️ Google Ads upload error (events):', adsErr.response?.data || adsErr.message || adsErr);
  }

  const normalizedEventName = String(eventName || '').trim().toLowerCase();
  if (normalizedEventName === 'callinitiated') {
    const leadId = parseInteger(coalesce(body.lead_id, body.leadId, eventDataFromBody.lead_id, eventDataFromBody.leadId));
    const clickedTel = cleanString(coalesce(body.clicked_tel, body.clickedTel, eventDataFromBody.clicked_tel, eventDataFromBody.clickedTel));
    const pageUrl = cleanString(coalesce(body.page_url, body.pageUrl, eventDataFromBody.page_url, eventDataFromBody.pageUrl, eventSourceUrl));
    let lead = leadId !== null ? await LeadIntake.findByPk(leadId) : null;

    let resolvedClinicId = clinicIdParsed;
    let resolvedGroupId = groupIdParsed;

    if (!resolvedClinicId && lead?.clinica_id) {
      resolvedClinicId = parseInteger(lead.clinica_id);
    }
    if (!resolvedGroupId && lead?.grupo_clinica_id) {
      resolvedGroupId = parseInteger(lead.grupo_clinica_id);
    }

    if (!resolvedClinicId && resolvedGroupId !== null && clickedTel) {
      const matchedClinic = await resolveClinicByPhoneWithinGroup(
        resolvedGroupId,
        clickedTel,
        finalGroupCfg || groupCfg || cfg || null,
      );
      if (matchedClinic) {
        resolvedClinicId = parseInteger(matchedClinic.id_clinica);
        resolvedGroupId = parseInteger(matchedClinic.grupoClinicaId) || resolvedGroupId;
      }
    }

    if (lead) {
      const callInitiatedAt = new Date();
      const updatePayload = {
        call_initiated: true,
        call_initiated_at: callInitiatedAt,
        call_outcome: null,
        call_outcome_at: null,
        call_outcome_notes: null,
        call_outcome_appointment_id: null,
      };
      if (!lead.clinica_id && resolvedClinicId !== null) {
        updatePayload.clinica_id = resolvedClinicId;
      }
      if (!lead.grupo_clinica_id && resolvedGroupId !== null) {
        updatePayload.grupo_clinica_id = resolvedGroupId;
      }
      await lead.update(updatePayload);

      try {
        await leadAutoReplyService.enqueueForLead({
          lead,
          eventKind: 'call',
          eventAt: callInitiatedAt,
        });
      } catch (automationError) {
        console.warn('⚠️ No se pudo encolar la respuesta automática tras la llamada:', automationError.message || automationError);
      }

      try {
        await LeadAttributionAudit.create({
          lead_intake_id: lead.id,
          raw_payload: body || {},
          attribution_steps: { action: 'call_initiated', clinic_id: resolvedClinicId, group_id: resolvedGroupId }
        });
      } catch (auditErr) {
        console.warn('⚠️ No se pudo registrar auditoría de llamada iniciada:', auditErr.message || auditErr);
      }

      try {
        await emitLeadSocketEvent(
          'lead:call_initiated',
          buildLeadCallInitiatedSocketPayload({
            lead,
            clinicId: resolvedClinicId,
            groupId: resolvedGroupId,
            clickedTel,
            pageUrl,
            source: body.source || 'web',
            sourceDetail: eventDataFromBody.source_detail || body.source_detail || 'tel_modal_call',
            linkedBy: leadId !== null ? 'lead_id' : 'phone'
          }),
          { clinicId: resolvedClinicId, groupId: resolvedGroupId }
        );
      } catch (emitErr) {
        console.warn('⚠️ No se pudo emitir lead:call_initiated:', emitErr.message || emitErr);
      }
    }
  }

  res.json({ success: true });

  });
});

exports.verifyMetaWebhook = asyncHandler(async (req, res) => {
  return metaLeadWebhook.verify(req, res);
});

exports.receiveMetaWebhook = asyncHandler(async (req, res) => {
  return metaLeadWebhook.receive(req, res);
});

const LEAD_LIST_SORT_FIELDS = new Set(['created_at', 'channel', 'source', 'status_lead', 'campana_id']);

const buildLeadListPayload = async (query = {}, context = {}) => {
  const {
    clinicId,
    groupId,
    campanaId,
    channel,
    source,
    status,
    search,
    startDate,
    endDate,
    limit = 50,
    offset = 0,
    page,
    pageSize,
    sortBy,
    sortOrder
  } = query;

  const where = {};
  const includeArchived = ['1', 'true', 'yes'].includes(String(query.includeArchived || query.include_archived || '').toLowerCase());
  if (!includeArchived) where.archived_at = null;
  const clinicIdRaw = clinicId || query.clinica_id;
  const groupIdRaw = groupId || query.grupo_clinica_id;
  const campanaIdParsed = parseInteger(campanaId || query.campana_id);

  await applyLeadScopeWhere(where, { ...query, clinicId: clinicIdRaw, groupId: groupIdRaw }, context.userId);
  if (campanaIdParsed !== null) where.campana_id = campanaIdParsed;
  if (channel && CHANNELS.has(channel)) where.channel = channel;
  if (source && (SOURCES.has(source) || DERIVED_MARKETING_ORIGINS.has(source))) {
    const originWhere = buildMarketingOriginWhere(source, Op);
    if (originWhere) where[Op.and] = [...(where[Op.and] || []), originWhere];
  }
  if (status && STATUSES.has(status)) where.status_lead = status;
  const callState = normalizeCallState(query.call_state);
  if (callState) appendAndWhere(where, leadCallStateWhere(callState));

  if (startDate || endDate) {
    where.created_at = {};
    if (startDate) where.created_at[Op.gte] = new Date(startDate);
    if (endDate) where.created_at[Op.lte] = new Date(endDate);
  }

  if (search) {
    const canSearchSensitive = await canSearchSensitiveLeadFields(query, context.userId);
    const searchConditions = buildLeadSearchConditions(search, {
      canSearchSensitive,
      includeCampaignRelation: true,
    });
    if (searchConditions.length) where[Op.or] = searchConditions;
  }

  const pageSizeParsed = Math.max(parseInteger(pageSize) || Math.min(Math.max(Number(limit) || 50, 1), 200), 1);
  const pageParsed = Math.max(parseInteger(page) || 0, 0);
  const parsedOffset = pageParsed > 0 ? (pageParsed - 1) * pageSizeParsed : Math.max(Number(offset) || 0, 0);
  const parsedLimit = pageSizeParsed;
  const normalizedSortBy = LEAD_LIST_SORT_FIELDS.has(sortBy) ? sortBy : 'created_at';
  const normalizedSortOrder = String(sortOrder || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

  const order = [[normalizedSortBy, normalizedSortOrder]];
  if (normalizedSortBy !== 'id') {
    order.push(['id', normalizedSortOrder]);
  }

  const leads = await LeadIntake.findAndCountAll({
    where,
    include: [
      { model: Clinica, as: 'clinica', attributes: ['id_clinica', 'nombre_clinica'] },
      { model: GrupoClinica, as: 'grupoClinica', attributes: ['id_grupo', 'nombre_grupo'] },
      { model: Campana, as: 'campana', attributes: ['id', 'nombre', 'campaign_id'], required: false }
    ].filter(Boolean),
    distinct: true,
    subQuery: false,
    order,
    limit: parsedLimit,
    offset: parsedOffset
  });

  const pageNumber = pageParsed > 0 ? pageParsed : Math.floor(parsedOffset / parsedLimit) + 1;
  const totalPages = parsedLimit > 0 ? Math.ceil(leads.count / parsedLimit) : 0;

  const enrichedItems = await enrichLeadsForUi(leads.rows);
  const requestLike = { userData: { userId: context.userId } };
  const items = await protectLeadRowsForRequest(requestLike, enrichedItems);

  return {
    total: leads.count,
    limit: parsedLimit,
    offset: parsedOffset,
    page: pageNumber,
    pageSize: parsedLimit,
    totalPages,
    items
  };
};

exports.listLeads = asyncHandler(async (req, res) => {
  const payload = await buildLeadListPayload(req.query, { userId: req.userData?.userId });
  res.status(200).json(payload);
});

exports.inboundLeadCaptureConfig = asyncHandler(async (req, res) => {
  const cfg = require('../services/inboundLeadCaptureConfig.service');
  const clinicId = Number(req.params.clinicId), channel = req.params.channel;
  if (!/^[1-9]\d*$/.test(req.params.clinicId) || !Number.isSafeInteger(clinicId) || !cfg.CHANNELS.includes(channel))
    return res.status(400).json({error:'lead_capture_scope_invalid'});
  if (!(await requireLeadAutomationClinicAccess(req,res,clinicId))) return;
  res.set('Cache-Control','private, no-store');
  if (req.method === 'GET') return res.json(cfg.status(channel,await cfg.current(db,clinicId,channel)));
  if (!req.body || Object.keys(req.body).length !== 1 || typeof req.body.active !== 'boolean')
    return res.status(400).json({error:'lead_capture_config_invalid'});
  return res.json(await cfg.save(db,clinicId,channel,Number(req.userData.userId),req.body.active));
});

exports.simulateWhatsappLeadCapture = asyncHandler(async (req, res) => {
  const clinicId = Number(req.params.clinicId);
  if (!/^[1-9]\d*$/.test(req.params.clinicId) || !Number.isSafeInteger(clinicId))
    return res.status(400).json({ error:'lead_capture_scope_invalid' });
  if (!(await requireLeadAutomationClinicAccess(req, res, clinicId))) return;
  res.set('Cache-Control', 'private, no-store');
  const { campaignText, message, history, optedOut } = req.body || {};
  const validMessage = value => typeof value === 'string' && !!value.trim() && value.length <= 1600;
  if (typeof campaignText !== 'string' || campaignText.length > 4096 || !validMessage(message)
      || !Array.isArray(history) || history.length >= 20 || !history.every(validMessage) || typeof optedOut !== 'boolean')
    return res.status(400).json({ error:'lead_capture_simulation_invalid' });
  const clinic = await db.Clinica.findByPk(clinicId, { attributes:['id_clinica','grupoClinicaId'], raw:true });
  if (!clinic) return res.status(404).json({ error:'clinic_not_found' });
  const decision = await require('../services/inboundLeadCaptureDecision.service').simulate(
    { campaignText, message, history, optedOut }, { clinicId, groupId:clinic.grupoClinicaId, reportFailure:true, beforeDispatch:async () => true });
  return res.json(decision);
});

exports.getLeadAutoReplyStatus = asyncHandler(async (req, res) => {
  const clinicId = parseInteger(req.query.clinic_id || req.query.clinicId);
  if (clinicId === null) {
    return res.status(400).json({ success: false, error: 'clinic_id_required' });
  }
  if (!(await requireLeadAutomationClinicAccess(req, res, clinicId))) return;
  const status = await leadAutoReplyService.getStatus(clinicId);
  return res.status(200).json({ success: true, data: status });
});

exports.leadAssistantSimulator = asyncHandler(async (req, res) => {
  const clinicId = Number(req.params.clinicId);
  if (!/^[1-9]\d*$/.test(req.params.clinicId) || !Number.isSafeInteger(clinicId))
    return res.status(400).json({error:'clinic_id_required'});
  if (!(await requireLeadAutomationClinicAccess(req,res,clinicId))) return;
  res.set('Cache-Control','private, no-store');
  const simulator = require('../services/leadAssistantSimulator.service').current();
  const actorId = Number(req.userData.userId);
  try {
    const result = req.params.sessionId ? await simulator.turn(clinicId, actorId, req.params.sessionId, req.body)
      : await simulator.start(clinicId, actorId);
    return res.json(result);
  } catch (error) {
    if (error.status && /^assistant_simulator_|^clinic_not_found$/.test(error.code || ''))
      return res.status(error.status).json({error:error.code});
    return res.status(503).json({error:'assistant_simulator_unavailable'});
  }
});

exports.leadAssistantDraft = asyncHandler(async (req, res) => {
  const id = req.params.clinicId;
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) {
    return res.status(400).json({ error: 'clinic_id_required' });
  }
  const clinicId = Number(id);
  if (!(await requireLeadAutomationClinicAccess(req, res, clinicId))) return;
  res.set('Cache-Control', 'private, no-store');
  try {
    if (req.method === 'POST') {
      if (!req.body || Object.keys(req.body).length !== 1 || !Object.hasOwn(req.body, 'version')) {
        return res.status(400).json({ error: 'assistant_version_invalid' });
      }
      return res.json(await leadAssistantDrafts.approve(clinicId, Number(req.userData.userId), req.body.version));
    }
    const draft = req.method === 'PUT'
      ? await leadAssistantDrafts.save(clinicId, Number(req.userData.userId), req.body)
      : await leadAssistantDrafts.read(clinicId);
    if (req.method === 'GET') {
      const { destination } = await require('../services/leadAssistantHandoff.service').recipients(db, clinicId);
      draft.handoffDestination = destination;
      draft.platform = require('../services/leadAssistantDialogue.service').platformPolicy();
    }
    return res.json({ ...draft, approvedVersion: await leadAssistantDrafts.approvedVersion(clinicId) });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.code });
    throw error;
  }
});

exports.afterHoursLeadSettings = asyncHandler(async (req, res) => {
  const clinicId = Number(req.params.clinicId);
  if (!/^[1-9]\d*$/.test(req.params.clinicId) || !Number.isSafeInteger(clinicId)) {
    return res.status(400).json({ error: 'clinic_id_required' });
  }
  if (!(await requireLeadAutomationClinicAccess(req, res, clinicId))) return;
  const settings = require('../services/afterHoursLeadSettings.service').create(db);
  res.set('Cache-Control', 'private, no-store');
  try {
    const result = req.method === 'PUT'
      ? await settings.save(clinicId, Number(req.userData.userId), req.body)
      : await settings.read(clinicId);
    return res.json(result);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.code });
    throw error;
  }
});

exports.getLeadAutoReplyFormPreview = asyncHandler(async (req, res) => {
  const clinicId = parseInteger(req.query.clinic_id);
  if (!clinicId) return res.status(400).json({ success: false, error: 'clinic_id_required' });
  if (!(await requireLeadAutomationClinicAccess(req, res, clinicId))) return;
  res.set('Cache-Control', 'private, no-store');
  return res.json({ success: true, data: await leadAutoReplyService.getFormPreview(clinicId) });
});

exports.getLeadAutoReplyPendingPreview = asyncHandler(async (req, res) => {
  const clinicId = parseInteger(req.query.clinic_id || req.query.clinicId);
  if (clinicId === null) return res.status(400).json({ success: false, error: 'clinic_id_required' });
  if (!(await requireLeadAutomationClinicAccess(req, res, clinicId))) return;
  const preview = await leadAutoReplyService.getPendingPreview(clinicId);
  return res.status(200).json({ success: true, data: preview });
});

exports.startLeadAutoReplyPendingSend = asyncHandler(async (req, res) => {
  const clinicId = parseInteger(req.body?.clinic_id || req.body?.clinicId);
  if (clinicId === null) return res.status(400).json({ success: false, error: 'clinic_id_required' });
  if (!(await requireLeadAutomationClinicAccess(req, res, clinicId))) return;
  try {
    const batch = await leadAutoReplyService.startPendingBatch({
      clinicId,
      actorUserId: parseInteger(req.userData?.userId) || 1,
      selection: req.body?.selection,
      flowId: req.body?.flow_id,
      delivery: req.body?.delivery,
    });
    return res.status(202).json({ success: true, data: batch });
  } catch (error) {
    return res.status(error.status || 500).json({
      success: false,
      error: error.code || 'lead_auto_reply_batch_start_failed',
      message: error.message,
    });
  }
});

exports.getLeadAutoReplyPendingProgress = asyncHandler(async (req, res) => {
  const clinicId = parseInteger(req.query.clinic_id || req.query.clinicId);
  const jobId = parseInteger(req.params.jobId);
  if (clinicId === null || jobId === null) {
    return res.status(400).json({ success: false, error: 'clinic_id_and_job_id_required' });
  }
  if (!(await requireLeadAutomationClinicAccess(req, res, clinicId))) return;
  try {
    const progress = await leadAutoReplyService.getPendingBatchProgress({ clinicId, jobId });
    return res.status(200).json({ success: true, data: progress });
  } catch (error) {
    return res.status(error.status || 500).json({
      success: false,
      error: error.code || 'lead_auto_reply_batch_progress_failed',
      message: error.message,
    });
  }
});

exports.updateLeadAutoReply = asyncHandler(async (req, res) => {
  const clinicId = parseInteger(req.body?.clinic_id || req.body?.clinicId);
  if (clinicId === null) {
    return res.status(400).json({ success: false, error: 'clinic_id_required' });
  }
  if (!(await requireLeadAutomationClinicAccess(req, res, clinicId))) return;
  try {
    const hasConfig = req.body?.config && typeof req.body.config === 'object' && !Array.isArray(req.body.config);
    const status = hasConfig
      ? await leadAutoReplyService.saveConfig({
          clinicId,
          actorUserId: parseInteger(req.userData?.userId) || 1,
          input: {
            ...req.body.config,
            ...(req.body.active !== undefined ? { active: req.body.active === true } : {}),
          },
        })
      : await leadAutoReplyService.setActive({ clinicId, active: req.body?.active === true });
    return res.status(200).json({ success: true, data: status });
  } catch (error) {
    return res.status(error.status || 500).json({
      success: false,
      error: error.code || 'lead_auto_reply_update_failed',
      message: error.message,
      details: error.details || null,
    });
  }
});

exports.searchLeads = asyncHandler(async (req, res) => {
  const payload = await buildLeadListPayload(req.query, { userId: req.userData?.userId });
  res.status(200).json(payload);
});

exports.getLeadBookingClinics = asyncHandler(async (req, res) => {
  const id = parseInteger(req.params.id);
  const lead = id && await LeadIntake.findByPk(id);
  if (!lead) return res.status(404).json({message:'Lead no encontrado'});
  if (!(await ensureLeadFeatureAccess(req, res, lead, 'leads.manage'))) return;
  const clinics = await require('../services/leadGroupBooking.service').destinations({db,lead,actorId:req.userData.userId});
  return res.json({clinics});
});

exports.getLeadById = asyncHandler(async (req, res) => {
  const leadId = parseInteger(req.params.id);
  if (!leadId) {
    return res.status(400).json({ message: 'Lead inválido' });
  }

  const requestedClinicIds = req.query?.clinicId;
  const where = { id: leadId };
  if (requestedClinicIds !== undefined && requestedClinicIds !== 'all') {
    const clinicWhere = buildIdWhere('clinica_id', parseIntegerList(requestedClinicIds));
    if (!clinicWhere) return res.status(400).json({ message: 'Clínica inválida' });
    Object.assign(where, clinicWhere);
  }

  const lead = await LeadIntake.findOne({
    where,
    include: [
      { model: Clinica, as: 'clinica', attributes: ['id_clinica', 'nombre_clinica'] },
      { model: GrupoClinica, as: 'grupoClinica', attributes: ['id_grupo', 'nombre_grupo'] },
      { model: Campana, as: 'campana', attributes: ['id', 'nombre', 'campaign_id'], required: false },
      {
        model: FormSubmissionEvent,
        as: 'formSubmissionEvents',
        separate: true,
        order: [['submitted_at', 'DESC']],
        limit: 10,
      },
    ],
  });

  if (!lead) {
    return res.status(404).json({ message: 'Lead no encontrado' });
  }
  if (!(await ensureLeadScopeAccess(req, res, lead))) return;

  const out = lead.toJSON();
  const latestFormSubmission = Array.isArray(out.formSubmissionEvents) && out.formSubmissionEvents.length
    ? out.formSubmissionEvents[0]
    : null;
  const fallbackLeadData = latestFormSubmission?.payload_json?.lead_data && typeof latestFormSubmission.payload_json.lead_data === 'object'
    ? latestFormSubmission.payload_json.lead_data
    : {};

  if (!out.nombre && fallbackLeadData.nombre) out.nombre = fallbackLeadData.nombre;
  if (!out.email && fallbackLeadData.email) out.email = normalizeEmail(fallbackLeadData.email) || fallbackLeadData.email;
  if (!out.telefono && fallbackLeadData.telefono) out.telefono = normalizePhone(fallbackLeadData.telefono) || fallbackLeadData.telefono;

  if (Conversation) {
    const conversation = await findCanonicalWhatsappConversation({
      clinicId: out.clinica_id,
      contactId: out.telefono,
      leadId,
      preserveExistingLead: true,
      createIfMissing: false,
    });
    out.conversation_id = conversation?.id || null;
  }

  out.group_booking_candidate = require('../services/leadGroupBooking.service').eligibleLead(out);
  const [enrichedLead] = await enrichLeadsForUi([out]);
  const [protectedLead] = await protectLeadRowsForRequest(req, [enrichedLead || out]);

  // A new lead can already have a commercial preference before a WhatsApp thread exists.
  // Existing threads expose their own current restrictions through /conversations/by-lead.
  if (protectedLead && !protectedLead.privacy_redacted && !out.conversation_id && protectedLead.telefono) {
    protectedLead.contact_restrictions = await require('../services/marketingOptOut.service').getActiveContactRestrictionsForPatient({
      clinicIds: [out.clinica_id], phone: protectedLead.telefono,
    });
  }
  res.status(200).json(protectedLead || redactLeadForPrivacy(out));
});

exports.decidePatientAttention = asyncHandler(async (req, res) => {
  const id = parseInteger(req.params.id);
  const lead = id && await LeadIntake.findByPk(id);
  if (!lead) return res.status(404).json({ error: 'lead_not_found' });
  if (!(await ensureLeadFeatureAccess(req, res, lead, 'leads.manage'))) return;
  try {
    await require('../services/leadPatientAttention.service').decide({
      leadId: id, actorId: req.userData?.userId,
      decision: req.body?.decision, requestKind: req.body?.request_kind,
    });
    // The GET returns the same ACL-filtered DTO used by both surfaces.
    return exports.getLeadById(req, res);
  } catch (error) {
    const status = error.status >= 400 && error.status < 500 ? error.status : 503;
    return res.status(status).json({ error: status === 503 ? 'patient_attention_unavailable' : error.code,
      message: status === 409 ? 'La solicitud ha cambiado. Actualiza la conversación antes de decidir.'
        : status === 403 ? 'No tienes permiso para gestionar esta solicitud.' : 'No se ha podido guardar la decisión.' });
  }
});

exports.getLeadActivity = asyncHandler(async (req, res) => {
  const leadId = parseInteger(req.params.id);
  if (!leadId) {
    return res.status(400).json({ message: 'Lead inválido' });
  }

  const lead = await LeadIntake.findByPk(leadId, {
    include: [
      {
        model: FormSubmissionEvent,
        as: 'formSubmissionEvents',
        separate: true,
        order: [['submitted_at', 'DESC']],
        limit: 20,
      },
    ],
  });

  if (!lead) {
    return res.status(404).json({ message: 'Lead no encontrado' });
  }
  if (!(await ensureLeadFeatureAccess(req, res, lead, 'leads.sensitive.view'))) return;

  const [attempts, contactAudits] = await Promise.all([
    LeadContactAttempt.findAll({
      where: { lead_intake_id: leadId },
      attributes: ['id', 'created_at', 'usuario_id', 'canal', 'motivo', 'notas'],
      order: [['id', 'ASC']],
      raw: true,
    }),
    LeadAttributionAudit.findAll({
      where: {
        lead_intake_id: leadId,
        [Op.and]: literal(`(
          JSON_UNQUOTE(JSON_EXTRACT(attribution_steps, '$.action')) = 'call_outcome'
          OR (JSON_UNQUOTE(JSON_EXTRACT(attribution_steps, '$.action')) = 'status_update'
            AND JSON_CONTAINS_PATH(raw_payload, 'one', '$.notas_internas') = 1)
        )`),
      },
      attributes: ['id', 'created_at', 'attribution_steps', 'raw_payload'],
      order: [['id', 'ASC']],
      raw: true,
    }),
  ]);
  const contactAttempts = mergeLeadContactAttempts(attempts, lead.historial_contactos);

  if (lead.telefono && lead.clinica_id) {
    await findCanonicalWhatsappConversation({
      clinicId: lead.clinica_id,
      contactId: lead.telefono,
      leadId,
      preserveExistingLead: true,
      createIfMissing: false,
    });
  }

  const conversations = await Conversation.findAll({
    where: { lead_id: leadId },
    attributes: ['id', 'channel'],
    raw: true,
  });
  const conversationIds = conversations.map((row) => Number(row.id)).filter((id) => Number.isFinite(id) && id > 0);

  const appointments = await CitaPaciente.findAll({
    where: { lead_intake_id: leadId },
    attributes: [
      'id_cita',
      'paciente_id',
      'created_by',
      'updated_by',
      'created_at',
      'updated_at',
      'inicio',
      'estado',
      'tipo_cita',
    ],
    include: [
      db.Paciente ? { model: db.Paciente, as: 'paciente', attributes: ['id_paciente', 'nombre', 'apellidos', 'telefono_movil'], required: false } : null,
      db.Tratamiento ? { model: db.Tratamiento, as: 'tratamiento', attributes: ['id_tratamiento', 'nombre'], required: false } : null,
    ].filter(Boolean),
    order: [['inicio', 'ASC'], ['id_cita', 'ASC']],
  });

  const messages = conversationIds.length
    ? await Message.findAll({
        where: { conversation_id: { [Op.in]: conversationIds } },
        attributes: [
          'id',
          'conversation_id',
          'sender_id',
          'direction',
          'content',
          'message_type',
          'status',
          'metadata',
          'sent_at',
          'createdAt',
        ],
        order: [['createdAt', 'DESC']],
        raw: true,
        limit: 100,
      })
    : [];

  const appointmentIds = new Set(
    appointments
      .map((appointment) => Number(toPlain(appointment)?.id_cita))
      .filter((id) => Number.isFinite(id) && id > 0)
  );
  const appointmentPatientIds = Array.from(new Set(
    appointments
      .map((appointment) => Number(toPlain(appointment)?.paciente_id))
      .filter((id) => Number.isFinite(id) && id > 0)
  ));
  const appointmentStatusEvents = db.PatientOperationalEvent && appointmentPatientIds.length
    ? (await db.PatientOperationalEvent.findAll({
        where: {
          patient_id: { [Op.in]: appointmentPatientIds },
          clinic_id: lead.clinica_id,
          event_type: { [Op.in]: [APPOINTMENT_STATUS_EVENT_TYPE, APPOINTMENT_STAFF_EVENT_TYPE, APPOINTMENT_IMPORT_EVENT_TYPE, APPOINTMENT_PROGRAM_EVENT_TYPE] },
        },
        order: [['occurred_at', 'ASC'], ['id', 'ASC']],
        raw: true,
      })).filter((event) => appointmentIds.has(Number(event?.metadata?.appointment_id)))
    : [];

  const actorIds = Array.from(new Set(
    [
      ...contactAttempts.map((attempt) => Number(attempt.usuario_id)),
      ...contactAudits.map((audit) => Number(audit.attribution_steps?.userId)),
      ...messages.map((message) => Number(message.sender_id)),
      ...appointments.map((appointment) => Number(toPlain(appointment)?.created_by)),
      ...appointments.map((appointment) => Number(toPlain(appointment)?.updated_by)),
      ...appointmentStatusEvents.map((event) => Number(event.actor_user_id)),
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
  const contactActorName = (userId) => {
    const user = usuariosById.get(Number(userId));
    return user ? ([user.nombre, user.apellidos].filter(Boolean).join(' ').trim() || 'Usuario') : null;
  };

  const items = [];
  const appointmentsWithStatusHistory = new Set(
    appointmentStatusEvents
      .filter(event => event.event_type === APPOINTMENT_STATUS_EVENT_TYPE)
      .map((event) => Number(event?.metadata?.appointment_id))
      .filter((id) => Number.isFinite(id) && id > 0)
  );

  for (const event of appointmentStatusEvents) {
    const actor = usuariosById.get(Number(event.actor_user_id));
    items.push(serializeAppointmentStatusActivity(event, {
      leadId,
      actorName: buildActorLabel(actor),
    }));
  }

  for (const event of lead.formSubmissionEvents || []) {
    const detailParts = [];
    if (event.form_name) detailParts.push(event.form_name);
    if (event.page_url) detailParts.push(event.page_url);
    items.push({
      id: `lead-form-${event.id}`,
      leadId: String(leadId),
      fecha: event.submitted_at || event.created_at || lead.created_at,
      tipo: 'lead_form_submitted',
      titulo: 'Formulario enviado',
      descripcion: detailParts.join(' · ') || (String(event.source_detail || '').startsWith('meta_leadgen:')
        ? 'Formulario de Meta' : 'Envío de formulario web'),
      icono: 'heroicons_outline:document-text',
      color: 'info',
      detalles: {
        form_id: event.form_id || null,
        form_name: event.form_name || null,
        page_url: event.page_url || null,
      },
    });
  }

  const channelLabels = { llamada: 'Llamada', whatsapp: 'WhatsApp', email: 'Correo electrónico', dm: 'Mensaje directo' };
  const messageIds = new Set(messages.map((message) => Number(message.id)));
  for (const [index, contacto] of contactAttempts.entries()) {
    const automaticReply = /^lead_auto_reply(?::(\d+))?$/.exec(contacto.motivo || '');
    if (automaticReply && messageIds.has(Number(automaticReply[1] || contacto.message_id))) continue;
    const channel = normalizeLeadContactChannel(contacto.canal);
    const reason = automaticReply ? 'Respuesta automática registrada' : formatLeadContactReason(contacto.motivo);
    const note = automaticReply && contacto.id ? null : cleanString(contacto.notas);
    items.push({
      id: contacto.id ? `lead-attempt-${contacto.id}` : `lead-contact-${leadId}-${index}`,
      leadId: String(leadId),
      fecha: contacto.created_at || lead.updated_at || lead.created_at,
      tipo: 'lead_contact_attempt',
      titulo: channelLabels[channel] || 'Contacto registrado',
      descripcion: [reason, note === reason ? null : note].filter(Boolean).join(' · ') || 'Intento de contacto',
      icono: channel === 'llamada' ? 'heroicons_outline:phone' : 'heroicons_outline:chat-bubble-left-right',
      color: 'warning',
      usuarioId: contacto.usuario_id ? String(contacto.usuario_id) : null,
      usuarioNombre: automaticReply ? 'Sistema' : contactActorName(contacto.usuario_id),
      detalles: { motivo: contacto.motivo || null, canal: channel },
    });
  }

  const callOutcomeLabels = { citado: 'Cita agendada', informacion: 'Solo pidió información', no_contactado: 'No contesta' };
  for (const audit of contactAudits) {
    const { action, userId } = audit.attribution_steps || {};
    if (!(parseInteger(userId) > 0)) continue;
    const payload = audit.raw_payload || {};
    const isCall = action === 'call_outcome';
    const result = isCall ? callOutcomeLabels[payload.outcome] : null;
    if (isCall && !result) continue;
    const note = cleanString(isCall ? payload.notes : payload.notas_internas);
    items.push({
      id: `lead-contact-audit-${audit.id}`,
      leadId: String(leadId),
      fecha: audit.created_at,
      tipo: isCall ? 'lead_contact_attempt' : 'lead_internal_note',
      titulo: isCall ? 'Llamada' : (note ? 'Nota interna guardada' : 'Nota interna eliminada'),
      descripcion: [result, note === result ? null : note].filter(Boolean).join(' · ') || null,
      icono: isCall ? 'heroicons_outline:phone' : 'heroicons_outline:document-text',
      color: isCall ? 'warning' : 'info',
      usuarioId: String(userId),
      usuarioNombre: contactActorName(userId),
    });
  }

  if (lead.callback_reminder_at) {
    items.push({
      id: `lead-callback-reminder-${leadId}`,
      leadId: String(leadId),
      fecha: lead.callback_reminder_at,
      tipo: 'lead_contact_attempt',
      titulo: 'Recordatorio para volver a llamar',
      descripcion: lead.callback_reminder_reason || lead.callback_reminder_notes || 'Seguimiento pendiente',
      icono: 'heroicons_outline:clock',
      color: 'warning',
    });
  }

  items.push({
    id: `lead-created-${leadId}`,
    leadId: String(leadId),
    fecha: lead.created_at,
    tipo: 'lead_created',
    titulo: 'Lead creado',
    descripcion: buildLeadCreatedDescription(lead),
    icono: 'heroicons_outline:user-plus',
    color: 'success',
  });

  for (const appointment of appointments) {
    const plain = toPlain(appointment);
    const createdByUser = usuariosById.get(Number(plain.created_by));
    const updatedByUser = usuariosById.get(Number(plain.updated_by));
    const createdDescriptions = buildAppointmentActivityDescription({
      telefono: cleanString(plain?.paciente?.telefono_movil) || cleanString(lead.telefono),
      inicio: plain.inicio,
      tratamiento: plain?.tratamiento?.nombre,
    });

    items.push({
      id: `lead-appointment-created-${plain.id_cita}`,
      leadId: String(leadId),
      fecha: plain.created_at || plain.inicio || lead.updated_at || lead.created_at,
      tipo: 'appointment_created',
      titulo: 'Cita agendada',
      descripcion: createdDescriptions.plain,
      descripcion_html: createdDescriptions.html,
      icono: 'heroicons_outline:calendar-days',
      color: 'info',
      usuarioId: createdByUser ? String(createdByUser.id_usuario) : null,
      usuarioNombre: buildActorLabel(createdByUser),
      detalles: {
        cita_id: plain.id_cita,
        estado: plain.estado || null,
        tipo_cita: plain.tipo_cita || null,
      },
    });

    if (appointmentsWithStatusHistory.has(Number(plain.id_cita))) {
      continue;
    }

    const updatedAt = plain.updated_at ? new Date(plain.updated_at).getTime() : null;
    const createdAt = plain.created_at ? new Date(plain.created_at).getTime() : null;
    if (!updatedAt || !createdAt || updatedAt <= createdAt) {
      continue;
    }

    const statusToEventType = {
      info_enviada: 'appointment_created',
      info_confirmada: 'appointment_confirmed',
      recordatorio_enviado: 'appointment_reminder_window',
      recordatorio_confirmado: 'appointment_confirmed',
      ha_acudido: 'appointment_arrived',
      en_atencion: 'appointment_care_started',
      completada: 'appointment_completed',
      cancelada: 'appointment_cancelled',
      no_asistio: 'appointment_no_show',
      reprogramada: 'appointment_rescheduled',
    };
    const eventType = statusToEventType[String(plain.estado || '').toLowerCase()] || 'appointment_created';
    const statusDescriptions = buildAppointmentActivityDescription({
      telefono: cleanString(plain?.paciente?.telefono_movil) || cleanString(lead.telefono),
      inicio: plain.inicio,
      tratamiento: plain?.tratamiento?.nombre,
      estado: plain.estado,
    });

    items.push({
      id: `lead-appointment-status-${plain.id_cita}`,
      leadId: String(leadId),
      fecha: plain.updated_at,
      tipo: eventType,
      titulo: 'Estado de cita actualizado',
      descripcion: statusDescriptions.plain,
      descripcion_html: statusDescriptions.html,
      icono: 'heroicons_outline:check-badge',
      color: ['cancelada', 'no_asistio'].includes(String(plain.estado || '').toLowerCase()) ? 'warning' : 'success',
      usuarioId: updatedByUser ? String(updatedByUser.id_usuario) : null,
      usuarioNombre: buildActorLabel(updatedByUser),
      detalles: {
        cita_id: plain.id_cita,
        estado: plain.estado || null,
      },
    });
  }

  for (const message of messages) {
    const actor = usuariosById.get(Number(message.sender_id));
    const createdAt = message.sent_at || message.createdAt || lead.updated_at || lead.created_at;
    const text = cleanString(message.content) || '—';
    const isFailed = String(message.status || '').toLowerCase() === 'failed';
    const metadata = message.metadata && typeof message.metadata === 'object' ? message.metadata : {};
    const waError = Array.isArray(metadata.wa_error) && metadata.wa_error.length
      ? cleanString(metadata.wa_error[0]?.message) || cleanString(metadata.wa_error[0]?.title)
      : null;
    const isAutomationEvent = message.message_type === 'event' && metadata.kind === 'automation_flow_event';
    if (isAutomationEvent && String(metadata.reason || '').toLowerCase() === 'flow_send_whatsapp') {
      continue;
    }

    if (message.direction === 'outbound') {
      const isTemplate = message.message_type === 'template';
      items.push({
        id: `lead-message-${message.id}`,
        leadId: String(leadId),
        fecha: createdAt,
        tipo: isTemplate ? 'lead_whatsapp_template_sent' : 'lead_whatsapp_message_sent',
        titulo: isTemplate ? 'Plantilla de WhatsApp enviada' : (isAutomationEvent ? 'Evento automático' : 'Mensaje de WhatsApp enviado'),
        descripcion: isFailed && waError ? `${text} · ${waError}` : text,
        icono: isTemplate ? 'heroicons_outline:document-text' : (isAutomationEvent ? 'heroicons_outline:bolt' : 'heroicons_outline:chat-bubble-left-right'),
        color: isFailed ? 'warning' : 'info',
        usuarioId: actor ? String(actor.id_usuario) : null,
        usuarioNombre: buildActorLabel(actor),
        detalles: {
          status: message.status || null,
          message_type: message.message_type || null,
          conversation_id: message.conversation_id || null,
        },
      });
      continue;
    }

    items.push({
      id: `lead-message-${message.id}`,
      leadId: String(leadId),
      fecha: createdAt,
      tipo: 'lead_whatsapp_reply',
      titulo: 'Respuesta recibida por WhatsApp',
      descripcion: text,
      icono: 'heroicons_outline:chat-bubble-left-right',
      color: 'info',
      usuarioId: null,
      usuarioNombre: cleanString(lead.nombre) || 'Lead',
      detalles: {
        status: message.status || null,
        message_type: message.message_type || null,
        conversation_id: message.conversation_id || null,
      },
    });
  }

  return res.status(200).json(
    items.sort((a, b) => new Date(a.fecha).getTime() - new Date(b.fecha).getTime())
  );
});

exports.getLeadStats = asyncHandler(async (req, res) => {
  const clinicIdRaw = req.query.clinicId || req.query.clinica_id;
  const groupIdRaw = req.query.groupId || req.query.grupo_clinica_id;
  const where = await buildLeadStatsWhereFromRequest(req, {
    clinicIdRaw,
    groupIdRaw,
  });
  const callState = normalizeCallState(req.query?.call_state);
  if (callState) appendAndWhere(where, leadCallStateWhere(callState));
  const callStateCounts = await countLeadCallStates({ LeadIntake, where });

  const { loadReportingPatientContexts, patientContextBreakdown, PATIENT_CONTEXT_EXPLANATION } = require('../services/campaignWorkspace.service');
  const segmentRows = await LeadIntake.findAll({ where, attributes: ['id', 'clinica_id'], raw: true });
  const patientContext = patientContextBreakdown(await loadReportingPatientContexts({ models: db, leads: segmentRows }));
  // Operational counters still include all pending requests; commercial segmentation is explicit.
  const total = await LeadIntake.count({ where });
  const nuevos = await LeadIntake.count({ where: { ...where, status_lead: 'nuevo' } });
  const contactados = await LeadIntake.count({ where: { ...where, status_lead: 'contactado' } });
  const esperando_info = await LeadIntake.count({ where: { ...where, status_lead: 'esperando_info' } });
  const info_recibida = await LeadIntake.count({ where: { ...where, status_lead: 'info_recibida' } });
  const cualificados = await LeadIntake.count({ where: { ...where, status_lead: 'cualificado' } });
  const citados = await LeadIntake.count({ where: { ...where, status_lead: 'citado' } });
  const acudio_cita = await LeadIntake.count({ where: { ...where, status_lead: 'acudio_cita' } });
  const convertidos = await LeadIntake.count({ where: { ...where, status_lead: 'convertido' } });
  const descartados = await LeadIntake.count({ where: { ...where, status_lead: 'descartado' } });

  const tasa_conversion = total > 0 ? (convertidos / total) * 100 : 0;
  const competitionMode = getLeadCompetitionStatsMode(req);
  const rawCompetition = competitionMode
    ? await getLeadCompetitionStatsForResponse(req, {
      clinicIdRaw,
      groupIdRaw,
    })
    : null;
  const competition = competitionMode === 'summary'
    ? compactLeadCompetitionSummaryResponse(rawCompetition)
    : (rawCompetition ? { ...rawCompetition, detail_level: 'full' } : null);

  res.status(200).json({
    total,
    nuevos,
    contactados,
    esperando_info,
    info_recibida,
    cualificados,
    citados,
    acudio_cita,
    convertidos,
    descartados,
    tasa_conversion,
    patient_context_breakdown: patientContext,
    patient_context_explanation: PATIENT_CONTEXT_EXPLANATION,
    call_state_counts: callStateCounts,
    competition
  });
});

exports.updateLeadStatus = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { status_lead, notas_internas, asignado_a, motivo_descarte } = req.body || {};

  const lead = await LeadIntake.findByPk(id);
  if (!lead) {
    return res.status(404).json({ message: 'Lead no encontrado' });
  }
  if (!(await ensureLeadFeatureAccess(req, res, lead, 'leads.manage'))) return;

  if (status_lead && !STATUSES.has(status_lead)) {
    return res.status(400).json({ message: 'status_lead inválido' });
  }

  if (status_lead === 'descartado' && !motivo_descarte) {
    return res.status(400).json({ message: 'motivo_descarte es obligatorio al descartar' });
  }

  let previousStatus = String(lead.status_lead || '').trim().toLowerCase();
  const updatePayload = {};
  if (status_lead) updatePayload.status_lead = status_lead;
  if (notas_internas !== undefined) updatePayload.notas_internas = notas_internas;
  if (asignado_a !== undefined) updatePayload.asignado_a = asignado_a;
  if (motivo_descarte !== undefined) updatePayload.motivo_descarte = motivo_descarte;

  const persisted = await persistLeadWithCrmSignals({ lead, changes: updatePayload });
  previousStatus = String(persisted.previousStatus || '').trim().toLowerCase();

  if (status_lead === 'descartado') {
    await patientDirectionService.handleLeadDiscarded({
      lead,
      actorUserId: req.userData?.userId || null,
    }).catch((error) => {
      console.warn('[patient-direction] No se pudo finalizar el lead descartado:', error.message || error);
    });
  }

  let qualifiedLeadConversion = null;
  if (status_lead === 'cualificado') {
    qualifiedLeadConversion = await maybeUploadQualifiedLeadStatusTransition({
      lead,
      previousStatus,
      nextStatus: status_lead,
      occurredAt: lead.updated_at || new Date(),
      logger: console,
    });
  }

  try {
    await LeadAttributionAudit.create({
      lead_intake_id: lead.id,
      raw_payload: { status_lead, notas_internas, asignado_a, motivo_descarte },
      attribution_steps: {
        action: 'status_update',
        userId: req.userData?.userId || null,
        previous_status: previousStatus,
        qualified_lead_event_id: status_lead === 'cualificado' ? `lead-${lead.id}-qualified` : null,
        qualified_lead_conversion: qualifiedLeadConversion
          ? {
              sent: qualifiedLeadConversion.sent === true,
              accepted: qualifiedLeadConversion.accepted === true,
              reason: qualifiedLeadConversion.reason || null,
            }
          : null,
      }
    });
  } catch (auditErr) {
    console.warn('⚠️ No se pudo registrar auditoría de cambio de estado:', auditErr.message || auditErr);
  }

  res.status(200).json((await enrichLeadCallState({ models: db, leads: [lead] }))[0]);
});

exports.registrarContacto = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { motivo, notas, canal } = req.body || {};
  const reminderAtRaw = req.body?.callback_reminder_at;
  const reminderReason = cleanString(req.body?.callback_reminder_reason) || formatLeadContactReason(motivo) || 'Volver a llamar';
  const reminderNotes = cleanString(req.body?.callback_reminder_notes) || cleanString(notas);
  const hasReminderField = Object.prototype.hasOwnProperty.call(req.body || {}, 'callback_reminder_at');

  const lead = await LeadIntake.findByPk(id);
  if (!lead) {
    return res.status(404).json({ message: 'Lead no encontrado' });
  }
  if (!(await ensureLeadFeatureAccess(req, res, lead, 'leads.manage'))) return;

  let reminderAt = null;
  if (hasReminderField && reminderAtRaw) {
    reminderAt = new Date(reminderAtRaw);
    if (!Number.isFinite(reminderAt.getTime())) {
      return res.status(400).json({ message: 'callback_reminder_at inválido' });
    }
  }

  // Obtener historial actual o inicializar
  const historial = Array.isArray(lead.historial_contactos) ? [...lead.historial_contactos] : [];
  
  // Añadir nuevo registro de contacto
  const contactedAt = new Date();
  const contactChannel = inferLeadContactChannel(motivo, canal);
  const nuevoContacto = {
    fecha: contactedAt.toISOString(),
    motivo: motivo || 'no_contesta',
    notas: notas || null,
    canal: contactChannel,
    usuario_id: req.userData?.userId || null
  };
  
  historial.push(nuevoContacto);

  if (lead.callback_reminder_job_id) {
    try {
      await jobRequestsService.markCancelled(lead.callback_reminder_job_id, {
        errorMessage: 'Recordatorio sustituido por una nueva programación',
      });
    } catch (_err) {
      // no bloqueamos el update del lead si no encontramos el job previo
    }
  }

  let reminderJob = null;
  if (reminderAt) {
    reminderJob = await jobRequestsService.enqueueJobRequest({
      type: 'lead_callback_reminder_notify',
      priority: 'normal',
      status: 'waiting',
      origin: 'lead_callback_reminder',
      requestedBy: req.userData?.userId || null,
      requestedByName: cleanString(
        req.userData?.name
        || req.userData?.nombre
        || req.userData?.username
        || req.userData?.email
        || null
      ),
      requestedByRole: cleanString(req.userData?.role || req.userData?.rol || 'admin'),
      nextRunAt: reminderAt,
      payload: {
        lead_id: lead.id,
        user_id: req.userData?.userId || null,
        clinic_id: lead.clinica_id || null,
        reason: reminderReason,
        notes: reminderNotes,
      },
    });
  }

  // Actualizar el lead
  const updatePayload = {
    historial_contactos: historial,
    num_contactos: (lead.num_contactos || 0) + 1,
    ultimo_contacto: contactedAt,
    // Registrar otro intento no degrada hitos CRM ya alcanzados. Volver a
    // `contactado` desde `cualificado` solo puede ser una transición explícita.
    status_lead: ['cualificado', 'citado', 'acudio_cita', 'convertido', 'descartado']
      .includes(String(lead.status_lead || '').trim().toLowerCase())
      ? lead.status_lead
      : 'contactado',
  };
  if (hasReminderField) {
    updatePayload.callback_reminder_at = reminderAt ? reminderAt.toISOString() : null;
    updatePayload.callback_reminder_reason = reminderAt ? reminderReason : null;
    updatePayload.callback_reminder_notes = reminderAt ? reminderNotes : null;
    updatePayload.callback_reminder_created_by = reminderAt ? (req.userData?.userId || null) : null;
    updatePayload.callback_reminder_job_id = reminderAt ? reminderJob?.id || null : null;
    updatePayload.callback_reminder_notified_at = null;
  }

  await lead.update(updatePayload);

  if (LeadContactAttempt) {
    try {
      await LeadContactAttempt.create({
        lead_intake_id: lead.id,
        usuario_id: req.userData?.userId || null,
        canal: contactChannel,
        motivo: motivo || 'no_contesta',
        notas: notas || null,
        created_at: contactedAt,
        updated_at: contactedAt,
      });
    } catch (attemptErr) {
      // El historial legado ya conserva el contacto; no hacemos fallar una
      // acción del usuario por una incidencia de normalización secundaria.
      console.warn('⚠️ No se pudo normalizar el intento de contacto:', attemptErr.message || attemptErr);
    }
  }

  // Registrar auditoría
  try {
    await LeadAttributionAudit.create({
      lead_intake_id: lead.id,
      raw_payload: {
        action: 'registrar_contacto',
        motivo,
        notas,
        canal: contactChannel,
        callback_reminder_at: reminderAt ? reminderAt.toISOString() : null,
        callback_reminder_reason: reminderAt ? reminderReason : null,
      },
      attribution_steps: { action: 'registrar_contacto', userId: req.userData?.userId || null }
    });
  } catch (auditErr) {
    console.warn('⚠️ No se pudo registrar auditoría de contacto:', auditErr.message || auditErr);
  }

  res.status(200).json((await enrichLeadCallState({ models: db, leads: [lead] }))[0]);
});

exports.resolveLeadNotice = asyncHandler(async (req, res) => {
  const leadId = parseInteger(req.params.id);
  const resolution = cleanString(req.body?.resolution);
  const appointmentId = parseInteger(req.body?.appointment_id);
  const notes = cleanString(req.body?.notes);

  if (leadId === null) {
    return res.status(400).json({ message: 'Lead inválido' });
  }
  if (!LEAD_NOTICE_RESOLUTIONS.has(resolution)) {
    return res.status(400).json({ message: 'resolution inválida' });
  }
  if (appointmentId !== null && resolution !== 'appointment_scheduled') {
    return res.status(400).json({ message: 'appointment_id solo es válido para appointment_scheduled' });
  }

  const lead = await LeadIntake.findByPk(leadId);
  if (!lead) {
    return res.status(404).json({ message: 'Lead no encontrado' });
  }
  if (!(await ensureLeadFeatureAccess(req, res, lead, 'leads.manage'))) return;

  let linkedAppointment = null;
  let qualifiedLeadConversion = null;
  let scheduleConversion = null;
  const now = new Date();

  if (resolution === 'appointment_scheduled') {
    if (appointmentId === null) {
      return res.status(400).json({ message: 'appointment_id es obligatorio para vincular una cita' });
    }
    linkedAppointment = await CitaPaciente.findByPk(appointmentId);
    if (!linkedAppointment) {
      return res.status(404).json({ message: 'Cita no encontrada' });
    }
    if (parseInteger(linkedAppointment.clinica_id) !== parseInteger(lead.clinica_id)) {
      return res.status(409).json({ message: 'La cita no pertenece a la clínica del lead' });
    }
    const linkedLeadId = parseInteger(linkedAppointment.lead_intake_id);
    if (linkedLeadId !== null && linkedLeadId !== leadId) {
      return res.status(409).json({ message: 'La cita ya está vinculada a otro lead' });
    }
    if (!LEAD_ACTIVE_APPOINTMENT_STATES.has(String(linkedAppointment.estado || '').trim().toLowerCase())) {
      return res.status(409).json({ message: 'La cita no está activa y no puede cerrar este lead' });
    }

    const updatePayload = {
      status_lead: 'citado',
      call_outcome_appointment_id: appointmentId,
      callback_reminder_at: null,
      callback_reminder_reason: null,
      callback_reminder_notes: null,
      callback_reminder_created_by: null,
      callback_reminder_job_id: null,
      callback_reminder_notified_at: null,
    };
    if (lead.call_initiated && !lead.call_outcome) {
      updatePayload.call_outcome = 'citado';
      updatePayload.call_outcome_at = now;
      updatePayload.call_outcome_notes = notes || 'Cita vinculada desde la resolución del aviso del lead.';
    }

    if (lead.callback_reminder_job_id) {
      try {
        await jobRequestsService.markCancelled(lead.callback_reminder_job_id, {
          errorMessage: 'Recordatorio cancelado por resolución del aviso del lead',
        });
      } catch (_err) {
        // no bloqueamos el guardado de la resolución
      }
    }

    await persistLeadWithCrmSignals({ lead, changes: updatePayload, appointment: linkedAppointment });
    qualifiedLeadConversion = await ensureQualifiedLeadConversion({
      lead,
      occurredAt: linkedAppointment.created_at || now,
      logger: console,
    });

    scheduleConversion = await uploadScheduleForLinkedAppointment({
      lead,
      appointment: linkedAppointment,
      logger: console,
    });
  } else {
    const resolutionContact = {
      information_sent: {
        motivo: 'whatsapp_message_sent',
        canal: 'whatsapp',
        notas: notes || 'Información enviada al lead.',
      },
      no_answer: {
        motivo: 'no_contesta',
        canal: 'llamada',
        notas: notes || 'Se intentó contactar, no contesta.',
      },
      close_notice: {
        motivo: 'otro',
        canal: 'otro',
        notas: notes || 'Aviso operativo cerrado sin cambiar estado.',
      },
    }[resolution];

    const historial = Array.isArray(lead.historial_contactos) ? [...lead.historial_contactos] : [];
    const contactChannel = normalizeLeadContactChannel(resolutionContact.canal);
    historial.push({
      fecha: now.toISOString(),
      motivo: resolutionContact.motivo,
      notas: resolutionContact.notas,
      canal: contactChannel,
      usuario_id: req.userData?.userId || null,
    });

    const currentStatus = String(lead.status_lead || '').trim().toLowerCase();
    const updatePayload = {
      historial_contactos: historial,
      num_contactos: (lead.num_contactos || 0) + 1,
      ultimo_contacto: now,
    };
    if (resolution !== 'close_notice' && !['cualificado', 'citado', 'acudio_cita', 'convertido', 'descartado'].includes(currentStatus)) {
      updatePayload.status_lead = 'contactado';
    }
    if (resolution === 'information_sent' && lead.call_initiated && !lead.call_outcome) {
      updatePayload.call_outcome = 'informacion';
      updatePayload.call_outcome_at = now;
      updatePayload.call_outcome_notes = resolutionContact.notas;
    }
    if (resolution === 'no_answer' && lead.call_initiated && !lead.call_outcome) {
      updatePayload.call_outcome = 'no_contactado';
      updatePayload.call_outcome_at = now;
      updatePayload.call_outcome_notes = resolutionContact.notas;
    }
    await lead.update(updatePayload);

    if (LeadContactAttempt) {
      try {
        await LeadContactAttempt.create({
          lead_intake_id: lead.id,
          usuario_id: req.userData?.userId || null,
          canal: contactChannel,
          motivo: resolutionContact.motivo,
          notas: resolutionContact.notas,
          created_at: now,
          updated_at: now,
        });
      } catch (attemptErr) {
        console.warn('⚠️ No se pudo normalizar la resolución del aviso:', attemptErr.message || attemptErr);
      }
    }
  }

  try {
    await LeadAttributionAudit.create({
      lead_intake_id: lead.id,
      raw_payload: {
        action: 'resolve_notice',
        resolution,
        appointment_id: appointmentId,
        notes,
      },
      attribution_steps: {
        action: 'resolve_notice',
        userId: req.userData?.userId || null,
        appointment_linked: Boolean(linkedAppointment),
        qualified_lead_event_id: linkedAppointment ? `lead-${lead.id}-qualified` : null,
        schedule_event_id: linkedAppointment ? `appointment-${linkedAppointment.id_cita}` : null,
        qualified_lead_conversion: qualifiedLeadConversion
          ? { sent: qualifiedLeadConversion.sent === true, accepted: qualifiedLeadConversion.accepted === true, reason: qualifiedLeadConversion.reason || null }
          : null,
        schedule_conversion: scheduleConversion
          ? { sent: scheduleConversion.sent === true, accepted: scheduleConversion.accepted === true, reason: scheduleConversion.reason || null }
          : null,
      },
    });
  } catch (auditErr) {
    console.warn('⚠️ No se pudo registrar auditoría de resolución de aviso:', auditErr.message || auditErr);
  }

  if (lead.call_outcome) {
    try {
      await emitLeadSocketEvent(
        'lead:call_outcome',
        buildLeadCallOutcomeSocketPayload({
          lead,
          clinicId: lead.clinica_id,
          groupId: lead.grupo_clinica_id,
        }),
        { clinicId: lead.clinica_id, groupId: lead.grupo_clinica_id }
      );
    } catch (emitErr) {
      console.warn('⚠️ No se pudo emitir lead:call_outcome:', emitErr.message || emitErr);
    }
  }

  return res.status(200).json({ lead: (await enrichLeadCallState({ models: db, leads: [lead] }))[0] });
});

exports.getCandidateAppointments = asyncHandler(async (req, res) => {
  const leadId = parseInteger(req.params.id);
  const hours = Math.max(1, Math.min(parseInteger(req.query.hours) || 48, 168));

  if (leadId === null) {
    return res.status(400).json({ message: 'Lead inválido' });
  }

  const lead = await LeadIntake.findByPk(leadId);
  if (!lead) {
    return res.status(404).json({ message: 'Lead no encontrado' });
  }
  if (!(await ensureLeadFeatureAccess(req, res, lead, 'leads.manage'))) return;

  const clinicId = parseInteger(lead.clinica_id);
  const normalizedPhone = normalizePhone(lead.telefono);
  const now = new Date();
  const from = new Date(now.getTime() - hours * 60 * 60 * 1000);
  const to = new Date(now.getTime() + hours * 60 * 60 * 1000);

  const appointmentWhere = {
    clinica_id: clinicId,
    inicio: { [Op.between]: [from, to] },
  };

  const appointments = await CitaPaciente.findAll({
    where: appointmentWhere,
    include: [
      {
        model: Paciente,
        as: 'paciente',
        attributes: ['id_paciente', 'nombre', 'apellidos', 'telefono_movil'],
        required: false,
      },
      db.Tratamiento ? { model: db.Tratamiento, as: 'tratamiento', attributes: ['id_tratamiento', 'nombre'], required: false } : null,
    ].filter(Boolean),
    order: [['inicio', 'DESC'], ['id_cita', 'DESC']],
  });

  const items = (appointments || []).map((appointment) => {
    const plain = toPlain(appointment);
    const phone = normalizePhone(plain?.paciente?.telefono_movil);
    const matchesLead = parseInteger(plain?.lead_intake_id) === leadId;
    const matchesPhone = !!normalizedPhone && !!phone && phone === normalizedPhone;
    if (!matchesLead && !matchesPhone) {
      return null;
    }
    const start = plain?.inicio ? new Date(plain.inicio) : null;
    return {
      id: parseInteger(plain?.id_cita),
      fecha: start && Number.isFinite(start.getTime()) ? start.toISOString() : plain?.inicio || null,
      hora: start && Number.isFinite(start.getTime())
        ? start.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })
        : null,
      paciente_nombre: [cleanString(plain?.paciente?.nombre), cleanString(plain?.paciente?.apellidos)].filter(Boolean).join(' ').trim() || cleanString(plain?.paciente?.nombre) || 'Paciente',
      paciente_telefono: cleanString(plain?.paciente?.telefono_movil),
      tratamiento: cleanString(plain?.tratamiento?.nombre),
      phone_match: matchesPhone,
    };
  }).filter((item) => item && item.id !== null);

  return res.status(200).json({ success: true, items });
});

exports.saveCallOutcome = asyncHandler(async (req, res) => {
  const leadId = parseInteger(req.params.id);
  const outcome = cleanString(req.body?.outcome);
  const appointmentId = parseInteger(req.body?.appointment_id);
  const notes = cleanString(req.body?.notes);

  if (leadId === null) {
    return res.status(400).json({ message: 'Lead inválido' });
  }

  if (!CALL_OUTCOMES.has(outcome)) {
    return res.status(400).json({ message: 'call_outcome inválido' });
  }
  if (appointmentId !== null && outcome !== 'citado') {
    return res.status(400).json({ message: 'appointment_id solo es válido para call_outcome citado' });
  }

  const lead = await LeadIntake.findByPk(leadId);
  if (!lead) {
    return res.status(404).json({ message: 'Lead no encontrado' });
  }
  if (!(await ensureLeadFeatureAccess(req, res, lead, 'leads.manage'))) return;

  let linkedAppointment = null;
  if (appointmentId !== null) {
    linkedAppointment = await CitaPaciente.findByPk(appointmentId);
    if (!linkedAppointment) {
      return res.status(404).json({ message: 'Cita no encontrada' });
    }
    if (parseInteger(linkedAppointment.clinica_id) !== parseInteger(lead.clinica_id)) {
      return res.status(409).json({ message: 'La cita no pertenece a la clínica del lead' });
    }
    const linkedLeadId = parseInteger(linkedAppointment.lead_intake_id);
    if (linkedLeadId !== null && linkedLeadId !== leadId) {
      return res.status(409).json({ message: 'La cita ya está vinculada a otro lead' });
    }
    if (!LEAD_ACTIVE_APPOINTMENT_STATES.has(String(linkedAppointment.estado || '').trim().toLowerCase())) {
      return res.status(409).json({ message: 'La cita no está activa y no puede cerrar este lead' });
    }
  }

  const updatePayload = {
    call_initiated: true,
    call_outcome: outcome,
    call_outcome_at: new Date(),
    call_outcome_notes: notes || null,
    call_outcome_appointment_id: appointmentId || null,
    callback_reminder_at: null,
    callback_reminder_reason: null,
    callback_reminder_notes: null,
    callback_reminder_created_by: null,
    callback_reminder_job_id: null,
  };

  if (lead.callback_reminder_job_id) {
    try {
      await jobRequestsService.markCancelled(lead.callback_reminder_job_id, {
        errorMessage: 'Recordatorio cancelado por resolución manual de la llamada',
      });
    } catch (_err) {
      // no bloqueamos el guardado del outcome
    }
  }

  if (!lead.call_initiated_at) {
    updatePayload.call_initiated_at = new Date();
  }
  if (outcome === 'citado') {
    updatePayload.status_lead = 'citado';
  } else if (outcome === 'informacion') {
    updatePayload.status_lead = 'descartado';
    updatePayload.motivo_descarte = 'solo_pidio_informacion';
  }

  await persistLeadWithCrmSignals({ lead, changes: updatePayload, appointment: linkedAppointment });
  let qualifiedLeadConversion = null;
  if (outcome === 'citado' && linkedAppointment) {
    qualifiedLeadConversion = await ensureQualifiedLeadConversion({
      lead,
      occurredAt: linkedAppointment.created_at || new Date(),
      logger: console,
    });
  }

  let scheduleConversion = null;
  if (outcome === 'citado' && linkedAppointment) {
    scheduleConversion = await uploadScheduleForLinkedAppointment({
      lead,
      appointment: linkedAppointment,
      logger: console,
    });
  }

  try {
    await LeadAttributionAudit.create({
      lead_intake_id: lead.id,
      raw_payload: { outcome, appointment_id: appointmentId, notes },
      attribution_steps: {
        action: 'call_outcome',
        userId: req.userData?.userId || null,
        appointment_linked: Boolean(linkedAppointment),
        qualified_lead_event_id: linkedAppointment ? `lead-${lead.id}-qualified` : null,
        schedule_event_id: linkedAppointment ? `appointment-${linkedAppointment.id_cita}` : null,
        qualified_lead_conversion: qualifiedLeadConversion
          ? { sent: qualifiedLeadConversion.sent === true, accepted: qualifiedLeadConversion.accepted === true, reason: qualifiedLeadConversion.reason || null }
          : null,
        schedule_conversion: scheduleConversion
          ? { sent: scheduleConversion.sent === true, accepted: scheduleConversion.accepted === true, reason: scheduleConversion.reason || null }
          : null,
      }
    });
  } catch (auditErr) {
    console.warn('⚠️ No se pudo registrar auditoría de call_outcome:', auditErr.message || auditErr);
  }

  try {
    await emitLeadSocketEvent(
      'lead:call_outcome',
      buildLeadCallOutcomeSocketPayload({
        lead,
        clinicId: lead.clinica_id,
        groupId: lead.grupo_clinica_id
      }),
      { clinicId: lead.clinica_id, groupId: lead.grupo_clinica_id }
    );
  } catch (emitErr) {
    console.warn('⚠️ No se pudo emitir lead:call_outcome:', emitErr.message || emitErr);
  }

  return res.status(200).json({ lead: (await enrichLeadCallState({ models: db, leads: [lead] }))[0] });
});

exports.deleteLead = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const lead = await LeadIntake.findByPk(id);
  if (!lead) {
    return res.status(404).json({ message: 'Lead no encontrado' });
  }
  if (!(await ensureLeadFeatureAccess(req, res, lead, 'leads.manage'))) return;

  // Registrar auditoría antes de eliminar
  try {
    await LeadAttributionAudit.create({
      lead_intake_id: lead.id,
      raw_payload: { action: 'delete', lead_data: lead.toJSON() },
      attribution_steps: { action: 'delete', userId: req.userData?.userId || null }
    });
  } catch (auditErr) {
    console.warn('⚠️ No se pudo registrar auditoría de eliminación:', auditErr.message || auditErr);
  }

  await lead.destroy();

  res.status(200).json({ message: 'Lead eliminado correctamente', id: parseInt(id) });
});

// Utilidades puras para contratos de privacidad. No se exponen como ruta HTTP.
exports.__leadPrivacyContract = Object.freeze({
  buildLeadSearchConditions,
  ensureLeadScopeAccess,
  hasFullGroupMarketingAccess,
  isLeadClosedForPendingSignals,
  redactLeadForPrivacy,
  resolveLeadScopeFilter,
});

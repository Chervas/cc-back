'use strict';
const { Op } = require('sequelize');
const db = require('../../models');
const capturePresentation = require('../services/inboundLeadCapturePresentation.service');
const leadAssistantProcessing = require('../services/leadAssistantProcessing.service');
const conversationAttention = require('../services/conversationAttention.service');
const { clinicPatientDirectors } = require('../lib/clinic-patient-directors');
const groupBookingPolicy = require('../services/leadGroupBooking.service');
const { activeUnwantedPatientIds } = require('../services/patientIncidents.service');
const groupBookingFields = ['campana_id','channel','source','external_source','utm_campaign','google_ads_campaign_id','gclid','gbraid','wbraid','ttclid','archived_at'];
const contactIdentity=require('../services/whatsappContactIdentity.service');
const { queues } = require('../services/queue.service');
const { getIO } = require('../services/socket.service');
const whatsappService = require('../services/whatsapp.service');
const { isWhatsappRoutingConfigAvailable } = require('../lib/whatsapp-channel-role');
const patientDirectionService = require('../services/patientDirection.service');
const { findCanonicalWhatsappConversation } = require('../lib/canonical-conversation');
const { canUserAccessFeature } = require('../lib/access-policy');
const { canUserSelectWhatsappTemplate } = require('../lib/whatsapp-template-ownership');
const { isReviewWorkflowWhatsappTemplate } = require('../lib/whatsapp-template-workflow');
const { findCurrentConversation } = require('../services/patientWhatsappContactChange.service');
const { normalizePhoneE164 } = require('../lib/phone');
const { quickChatActivitySql, quickChatHasLeadSql, parseChangedConversationIds } = require('../lib/quickchat-bulk-visibility');
const {
  extractWhatsappTemplateDisplayButtons,
} = require('../lib/whatsapp-template-display');
const {
  completeAutomationStateAfterHumanReplyForConversation,
  completeManualAutomationStateForConversation,
  getPendingReplyStatesByConversationIds,
  resolveAutomationAttentionForConversation,
} = require('../services/conversationPendingReply.service');
const {
  resolveWhatsappReplySender,
  resolveWhatsappTemplateSender,
} = require('../services/whatsappServiceWindow.service');
const {
  startPatientWhatsappConversation,
  normalizeOperationalSource,
} = require('../services/patientContact.service');
const {
  markBufferedResponseExecutionsForHumanReply,
} = require('../services/automationHumanIntervention.service');
const {
  applyVerifiedStoredBulkWhatsappOptOut,
  getActiveContactRestrictionsForConversations,
} = require('../services/marketingOptOut.service');

const {
  Conversation,
  Message,
  UsuarioClinica,
  Paciente,
  LeadIntake,
  ConversationRead,
  Clinica,
  FormSubmissionEvent,
  MarketingPatientListItem,
  CitaPaciente,
  WhatsappTemplate,
  WhatsappTemplateCatalog,
} = db;

const ROLE_AGGREGATE = ['propietario', 'admin'];
const { registerLeadWhatsappContactAttempt } = require('../services/manualLeadWhatsappContact.service');
const ADMIN_USER_IDS = (process.env.ADMIN_USER_IDS || '1,44')
  .split(',')
  .map((v) => parseInt(v.trim(), 10))
  .filter((n) => !Number.isNaN(n));

const routingReview = require('../lib/whatsappInboxRoutingReview');
async function routingAuthorizer(userId) {
  const access = await getUserClinics(userId);
  const cache = new Map();
  return async conversation => {
    if (!ensureAccess(access, conversation.clinic_id)) return false;
    const key = `${conversation.clinic_id}:${getQuickChatConversationCategory(conversation)}`;
    if (!cache.has(key)) cache.set(key, await canReadQuickChatConversation(userId, conversation));
    return cache.get(key);
  };
}
async function attachRoutingReviews(conversations, userId, historyGroups) {
  if (!routingReview.enabled()) return conversations;
  const whatsapp = conversations.filter(row => row.channel === 'whatsapp');
  const groups = historyGroups ? whatsapp.map(row => historyGroups.get(Number(row.id)))
    : await Promise.all(whatsapp.map(row => contactIdentity.cluster(row)));
  const ids=[...new Set(groups.flatMap(g=>g.ids))];
  if (!ids.length) return conversations;
  const authorize = await routingAuthorizer(userId);
  const reviews = await routingReview.withConnection(db.sequelize, c => routingReview.pending(c, ids, authorize));
  return conversations.map(conversation => ({ ...conversation, routing_reviews: reviews
    .filter(review => review.conversationIds.some(id=>groups.find(g=>g.canonicalId===Number(conversation.id))?.ids.includes(id)))
    .map(({ conversationIds, ...review }) => review) }));
}

const STREAMABLE_MEDIA_KINDS = new Set(['audio', 'image', 'video', 'document', 'sticker']);
const INLINE_MEDIA_KINDS = new Set(['audio', 'image', 'video', 'sticker']);
const LEAD_ACTIVE_APPOINTMENT_STATES = new Set([
  'pendiente',
  'info_enviada',
  'info_confirmada',
  'recordatorio_enviado',
  'recordatorio_confirmado',
  'cambio_solicitado',
  'reprogramada',
]);
const DEFAULT_MESSAGE_PAGE_LIMIT = 20;
const MAX_MESSAGE_PAGE_LIMIT = 50;

function messageChronologicalOrder(direction = 'ASC') {
  const normalizedDirection = String(direction).toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
  return [
    [db.Sequelize.fn('COALESCE', db.Sequelize.col('sent_at'), db.Sequelize.col('createdAt')), normalizedDirection],
    ['id', normalizedDirection],
  ];
}

function normalizeMediaMimeType(value, fallback = 'application/octet-stream') {
  return String(value || fallback).split(';')[0].trim().toLowerCase() || fallback;
}

function getDefaultMimeTypeForKind(kind) {
  switch (kind) {
    case 'audio':
      return 'audio/ogg';
    case 'image':
      return 'image/jpeg';
    case 'video':
      return 'video/mp4';
    default:
      return 'application/octet-stream';
  }
}

function extensionForMediaMimeType(mimeType, kind) {
  const normalized = normalizeMediaMimeType(mimeType, getDefaultMimeTypeForKind(kind));
  if (normalized.includes('jpeg') || normalized.includes('jpg')) return 'jpg';
  if (normalized.includes('png')) return 'png';
  if (normalized.includes('webp')) return 'webp';
  if (normalized.includes('gif')) return 'gif';
  if (normalized.includes('mpeg') || normalized.includes('mp3')) return 'mp3';
  if (normalized.includes('mp4')) return kind === 'audio' ? 'm4a' : 'mp4';
  if (normalized.includes('wav')) return 'wav';
  if (normalized.includes('webm')) return 'webm';
  if (normalized.includes('ogg') || normalized.includes('opus')) return 'ogg';
  if (normalized.includes('pdf')) return 'pdf';
  return kind || 'media';
}

function unavailableMediaError(kind) {
  const normalized = String(kind || '').toLowerCase();
  return normalized ? `${normalized}_unavailable` : 'media_unavailable';
}

function downloadFailedMediaError(kind) {
  const normalized = String(kind || '').toLowerCase();
  return normalized ? `${normalized}_download_failed` : 'media_download_failed';
}

function cleanText(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

async function attachContactRestrictions(conversations = []) {
  const rows = (conversations || []).map((conversation) => (
    typeof conversation?.toJSON === 'function' ? conversation.toJSON() : conversation
  ));
  const [restrictions, unwantedPatientIds] = await Promise.all([
    getActiveContactRestrictionsForConversations(rows),
    activeUnwantedPatientIds({ db, patientIds: rows.map(conversation => conversation?.patient_id) }),
  ]);
  return rows.map((conversation) => ({
    ...conversation,
    patient_unwanted: unwantedPatientIds.has(Number(conversation?.patient_id)),
    contact_restrictions: restrictions.get(Number(conversation?.id)) || {
      active: false,
      marketing_opt_out: false,
      care_communications_opt_out: false,
      whatsapp_number_invalid: false,
      items: [],
    },
  }));
}

function toPlain(value) {
  if (!value) return value;
  return typeof value.toJSON === 'function' ? value.toJSON() : value;
}

function parsePositiveInt(value) {
  const parsed = Number.parseInt(String(value || ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function buildQuickChatLeadAppointmentSummary(row) {
  const appointment = toPlain(row);
  if (!appointment?.id_cita) return null;

  const start = appointment.inicio ? new Date(appointment.inicio) : null;
  const patientName = [
    cleanText(appointment?.paciente?.nombre),
    cleanText(appointment?.paciente?.apellidos),
  ].filter(Boolean).join(' ').trim();

  return {
    id: Number(appointment.id_cita),
    fecha: start && Number.isFinite(start.getTime()) ? start.toISOString() : appointment.inicio || null,
    hora: start && Number.isFinite(start.getTime())
      ? start.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })
      : null,
    tipo_cita: cleanText(appointment.tipo_cita),
    estado: cleanText(appointment.estado),
    tratamiento: cleanText(appointment?.tratamiento?.nombre || appointment.titulo || appointment.motivo),
    clinica_id: parsePositiveInt(appointment.clinica_id),
    clinica_nombre: cleanText(appointment?.clinica?.nombre_clinica),
    paciente_id: parsePositiveInt(appointment.paciente_id),
    paciente_nombre: patientName || cleanText(appointment?.paciente?.nombre),
  };
}

function cleanScalar(value) {
  if (value === undefined || value === null) return '';
  if (['string', 'number', 'boolean'].includes(typeof value)) {
    return String(value).trim();
  }
  if (typeof value === 'object') {
    for (const key of ['value', 'raw_value', 'answer', 'text', 'phone', 'telefono', 'mobile', 'whatsapp']) {
      const nested = cleanScalar(value?.[key]);
      if (nested) return nested;
    }
  }
  return '';
}

function looksLikePhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 9 && digits.length <= 15;
}

const LEAD_PHONE_KEYS = ['phone', 'telefono', 'teléfono', 'tel', 'mobile', 'movil', 'móvil', 'whatsapp'];

function extractPhoneFromObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return '';
  }

  for (const [rawKey, rawValue] of Object.entries(value)) {
    const key = String(rawKey || '').toLocaleLowerCase('es-ES');
    if (!LEAD_PHONE_KEYS.some((candidate) => key.includes(candidate))) {
      continue;
    }
    const candidate = cleanScalar(rawValue);
    const normalized = whatsappService.normalizePhoneNumber(candidate);
    if (normalized || looksLikePhone(candidate)) {
      return normalized || candidate;
    }
  }

  return '';
}

async function resolveLeadWhatsappPhone(lead, { transaction = null } = {}) {
  const currentPhone = cleanScalar(lead?.telefono);
  const normalizedCurrentPhone = whatsappService.normalizePhoneNumber(currentPhone);
  if (normalizedCurrentPhone || looksLikePhone(currentPhone)) {
    return normalizedCurrentPhone || currentPhone;
  }

  if (!FormSubmissionEvent || !lead?.id) {
    return '';
  }

  const latestSubmission = await FormSubmissionEvent.findOne({
    where: { lead_intake_id: lead.id },
    attributes: ['fields_json', 'payload_json', 'submitted_at'],
    order: [
      ['submitted_at', 'DESC'],
      ['id', 'DESC'],
    ],
    raw: true,
    transaction,
  });

  const payloadLeadData = latestSubmission?.payload_json?.lead_data;
  const fallbackPhone = extractPhoneFromObject(payloadLeadData)
    || extractPhoneFromObject(latestSubmission?.fields_json)
    || extractPhoneFromObject(latestSubmission?.payload_json);

  if (fallbackPhone && typeof lead.update === 'function') {
    try {
      await lead.update({ telefono: fallbackPhone }, { transaction });
    } catch (err) {
      console.warn('No se pudo persistir teléfono de fallback del lead', {
        leadId: lead.id,
        error: err?.message || err,
      });
    }
  }

  return fallbackPhone;
}


function isTechnicalWhatsappFailureNotice(message) {
  if (!message || typeof message !== 'object') {
    return false;
  }
  const metadata = message.metadata && typeof message.metadata === 'object'
    ? message.metadata
    : {};
  const failureSource = cleanText(metadata.failure_source).toLowerCase();
  if (failureSource === 'automation_send_whatsapp_preflight') {
    return true;
  }
  const normalizedContent = cleanText(message.content)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return normalizedContent.startsWith('no se pudo enviar el whatsapp automatico')
    || normalizedContent.startsWith('no se pudo enviar este whatsapp automatico');
}

function isQuickChatHiddenMessage(message) {
  if (!message || typeof message !== 'object') {
    return false;
  }
  const metadata = message.metadata && typeof message.metadata === 'object'
    ? message.metadata
    : {};
  return metadata.qa_cleanup === true || metadata.hide_from_quickchat === true;
}

function filterQuickChatVisibleMessages(messages) {
  return Array.isArray(messages)
    ? messages.filter((message) => !isQuickChatHiddenMessage(message))
    : [];
}

function parsePositiveInteger(value, fallback = null) {
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveMessagePageRequest(query = {}) {
  const requestedLimit = parsePositiveInteger(query.limit, DEFAULT_MESSAGE_PAGE_LIMIT);
  const limit = Math.min(Math.max(requestedLimit || DEFAULT_MESSAGE_PAGE_LIMIT, 1), MAX_MESSAGE_PAGE_LIMIT);
  return {
    limit,
    beforeMessageId: parsePositiveInteger(query.before_message_id || query.beforeMessageId, null),
  };
}

async function getConversationMessagePage(conversation, query = {}, transaction = null, actorId = null) {
  const exact = Object.hasOwn(query, 'message_id');
  const requestedId = Number(query.message_id);
  const { limit, beforeMessageId } = exact
    ? { limit: 1, beforeMessageId: null }
    : resolveMessagePageRequest(query);
  const isSocial = ['instagram', 'messenger'].includes(conversation.channel);
  const where = { conversation_id: { [Op.in]: await contactIdentity.memberIds(conversation, { transaction }) } };
  if (exact) {
    where.id = Number.isSafeInteger(requestedId) && requestedId > 0 ? requestedId : 0;
  } else if (beforeMessageId && isSocial) {
    // A late import can have a larger ID than an already displayed live message.
    // Read the cursor's stored time in this query so the boundary uses MySQL's exact precision.
    where[Op.and] = db.Sequelize.literal(`
      (COALESCE(Message.sent_at, Message.createdAt), Message.id) < (
        SELECT COALESCE(anchor.sent_at, anchor.createdAt), anchor.id FROM Messages AS anchor
        WHERE anchor.id = :beforeMessageId AND anchor.conversation_id = :conversationId
      )`);
  } else if (beforeMessageId) {
    where.id = { [Op.lt]: beforeMessageId };
  }

  const rawMessages = await Message.findAll({
    where,
    order: isSocial ? messageChronologicalOrder('DESC') : [['id', 'DESC']],
    ...(beforeMessageId && isSocial ? { replacements: { beforeMessageId, conversationId: conversation.id } } : {}),
    limit: exact ? 1 : limit + 1,
    raw: true,
    transaction,
  });
  const hasMoreBefore = rawMessages.length > limit;
  const pageRowsDesc = hasMoreBefore ? rawMessages.slice(0, limit) : rawMessages;
  const oldestRawMessage = pageRowsDesc[pageRowsDesc.length - 1] || null;
  const visibleMessages = await hydrateTemplateMessagePreviews(
    filterQuickChatVisibleMessages(pageRowsDesc).reverse(),
    { clinicId: conversation.clinic_id }
  );

  const authored = await require('../services/conversationMessageAuthors.service').withAuthors(db, visibleMessages, transaction);
  return {
    messages: await capturePresentation.presentMessages(conversation.channel === 'whatsapp'
      ? require('../services/whatsappServiceWindow.service').withRecordedReplyRoles(authored) : authored, {
      db, actorId, clinicId: Number(conversation.clinic_id), transaction, canSeeLeads: canUserAccessFeature,
    }),
    messagesPage: {
      limit,
      has_more_before: hasMoreBefore,
      next_before_message_id: hasMoreBefore && oldestRawMessage?.id ? Number(oldestRawMessage.id) : null,
    },
  };
}

function parseJsonValue(value, fallback = {}) {
  if (!value) return fallback;
  if (typeof value === 'object') return value;
  if (typeof value !== 'string') return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function getTemplateBodyFromTemplate(template) {
  const components = Array.isArray(template?.components)
    ? template.components
    : [];
  const bodyComponent = components.find((component) => String(component?.type || '').toUpperCase() === 'BODY');
  return cleanText(bodyComponent?.text)
    || cleanText(template?.catalog?.body_text)
    || cleanText(template?.catalog?.body)
    || cleanText(template?.body_text)
    || cleanText(template?.body);
}

function resolveTemplateParam(templateParams, position) {
  if (!templateParams) return '';
  if (Array.isArray(templateParams)) {
    return cleanText(templateParams[Number(position) - 1]);
  }
  if (typeof templateParams === 'object') {
    return cleanText(templateParams[position])
      || cleanText(templateParams[Number(position)])
      || cleanText(templateParams[`{{${position}}}`]);
  }
  return '';
}

function renderTemplatePreview(body, templateParams) {
  return cleanText(body).replace(/\{\{\s*(\d+)\s*\}\}/g, (match, position) => (
    resolveTemplateParam(templateParams, String(position)) || match
  ));
}

async function hydrateTemplateMessagePreviews(messages, { clinicId = null } = {}) {
  if (!Array.isArray(messages) || !messages.length || !WhatsappTemplate) {
    return Array.isArray(messages) ? messages : [];
  }

  const templateRefs = [];
  for (const message of messages) {
    const type = cleanText(message?.message_type).toLowerCase();
    if (type !== 'template') continue;
    const metadata = parseJsonValue(message?.metadata, {});
    const existingPreview = cleanText(metadata.preview_text)
      || cleanText(metadata.previewText)
      || cleanText(metadata.message_preview)
      || cleanText(metadata.template_preview);
    const needsPreview = !cleanText(message?.content) && !existingPreview;
    const hasDisplayButtons = Array.isArray(metadata.template_buttons)
      || Array.isArray(metadata.templateButtons);
    if (!needsPreview && hasDisplayButtons) continue;
    if (!cleanText(message?.content) && existingPreview) {
      message.content = existingPreview;
      message.metadata = { ...metadata, preview_text: existingPreview };
    }
    const templateId = parsePositiveInteger(metadata.template_id || metadata.templateId, null);
    const templateName = cleanText(metadata.template_name || metadata.templateName);
    if (!templateId && !templateName) continue;
    templateRefs.push({
      message,
      metadata,
      templateId,
      templateName,
      templateLanguage: cleanText(metadata.template_language || metadata.templateLanguage).toLowerCase(),
      needsPreview,
    });
  }

  if (!templateRefs.length) {
    return messages;
  }

  const ids = [...new Set(templateRefs.map((item) => item.templateId).filter(Boolean))];
  const names = [...new Set(templateRefs.map((item) => item.templateName).filter(Boolean))];
  const scopeWhere = [];
  const numericClinicId = Number(clinicId);
  if (Number.isInteger(numericClinicId) && numericClinicId > 0) {
    scopeWhere.push({ clinic_id: numericClinicId });
  }
  scopeWhere.push({ clinic_id: null });

  const templates = await WhatsappTemplate.findAll({
    where: {
      [Op.or]: [
        ...(ids.length ? [{ id: { [Op.in]: ids } }] : []),
        ...(names.length ? [{
          name: { [Op.in]: names },
          [Op.or]: scopeWhere,
        }] : []),
      ],
    },
    attributes: ['id', 'name', 'language', 'clinic_id', 'components', 'catalog_template_id', 'is_active'],
    include: WhatsappTemplateCatalog
      ? [{ model: WhatsappTemplateCatalog, as: 'catalog', attributes: ['id', 'body_text', 'components'], required: false }]
      : [],
    order: [['is_active', 'DESC'], ['id', 'DESC']],
  });

  const byId = new Map();
  const byNameLanguage = new Map();
  const byName = new Map();
  for (const templateRow of templates) {
    const template = templateRow?.toJSON ? templateRow.toJSON() : templateRow;
    const plain = {
      ...template,
      components: parseJsonValue(template.components, []),
      catalog: parseJsonValue(template.catalog, {}),
    };
    const name = cleanText(plain.name);
    const language = cleanText(plain.language).toLowerCase();
    byId.set(Number(plain.id), plain);
    if (!name || (plain.clinic_id !== null && Number(plain.clinic_id) !== numericClinicId)) continue;
    if (!byName.has(name)) byName.set(name, plain);
    if (language) byNameLanguage.set(`${name}:${language}`, plain);
  }

  for (const ref of templateRefs) {
    const template = byId.get(Number(ref.templateId))
      || (ref.templateLanguage && byNameLanguage.get(`${ref.templateName}:${ref.templateLanguage}`))
      || byName.get(ref.templateName);
    if (!template) continue;
    const nextMetadata = {
      ...ref.metadata,
      template_buttons: extractWhatsappTemplateDisplayButtons(template),
    };
    if (ref.needsPreview) {
      const body = getTemplateBodyFromTemplate(template);
      const preview = renderTemplatePreview(body, ref.metadata.templateParams || ref.metadata.template_params);
      if (preview) {
        ref.message.content = preview;
        nextMetadata.preview_text = preview;
        nextMetadata.template_body = body;
      }
    }
    ref.message.metadata = nextMetadata;
  }

  return messages;
}

async function getUserClinics(userId) {
  const isAdmin = ADMIN_USER_IDS.includes(Number(userId));
  if (isAdmin) {
    const clinics = await Clinica.findAll({ attributes: ['id_clinica'], raw: true });
    return {
      clinicIds: clinics.map((c) => c.id_clinica),
      isAggregateAllowed: true,
      directorClinicIds: [],
      isPatientDirector: false,
    };
  }
  const memberships = await UsuarioClinica.findAll({
    where: { id_usuario: userId },
    attributes: ['id_clinica', 'rol_clinica'],
    raw: true,
  });
  const directorClinicIds = await patientDirectionService.getAssignedClinicIds(userId);
  const clinicIds = Array.from(new Set([
    ...memberships.map((m) => Number(m.id_clinica)),
    ...directorClinicIds.map(Number),
  ].filter(Number.isFinite)));
  const roles = memberships.map((m) => m.rol_clinica);
  const isPatientDirector = directorClinicIds.length > 0;
  const isAggregateAllowed = isPatientDirector || roles.some((r) => ROLE_AGGREGATE.includes(r));
  return { clinicIds, isAggregateAllowed, directorClinicIds, isPatientDirector };
}

const QUICKCHAT_POLICY_FEATURES = {
  read_patients: 'quickchat.read_patients',
  read_team: 'quickchat.read_team',
  read_leads: 'quickchat.read_leads',
};

const QUICKCHAT_CATEGORY_FEATURES = {
  patients: QUICKCHAT_POLICY_FEATURES.read_patients,
  team: QUICKCHAT_POLICY_FEATURES.read_team,
  leads: QUICKCHAT_POLICY_FEATURES.read_leads,
};

async function canReadQuickChatFeatureForAnyClinic(userId, featureKey, clinicIds) {
  for (const clinicId of clinicIds) {
    // Keep this sequential: it avoids a burst of policy queries for owners with many clinics.
    // The endpoint is called often by QuickChat while changing clinic context.
    // eslint-disable-next-line no-await-in-loop
    const allowed = await canUserAccessFeature({
      actorId: userId,
      featureKey,
      clinicId,
    });
    if (allowed) return true;
  }
  return false;
}

async function getQuickChatPolicyPermissions(userId, clinicIds, selectedClinicId = null) {
  const scopedClinicIds = selectedClinicId
    ? clinicIds.filter((id) => Number(id) === Number(selectedClinicId))
    : clinicIds;

  if (!scopedClinicIds.length) {
    return { read_patients: false, read_team: false, read_leads: false };
  }

  const [readPatients, readTeam, readLeads] = await Promise.all([
    canReadQuickChatFeatureForAnyClinic(userId, QUICKCHAT_POLICY_FEATURES.read_patients, scopedClinicIds),
    canReadQuickChatFeatureForAnyClinic(userId, QUICKCHAT_POLICY_FEATURES.read_team, scopedClinicIds),
    canReadQuickChatFeatureForAnyClinic(userId, QUICKCHAT_POLICY_FEATURES.read_leads, scopedClinicIds),
  ]);

  return {
    read_patients: readPatients,
    read_team: readTeam,
    read_leads: readLeads,
  };
}

function normalizeClinicIdList(values) {
  return Array.from(new Set(
    (Array.isArray(values) ? values : [values])
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value))
  ));
}

function clinicIdCondition(clinicIds) {
  const ids = normalizeClinicIdList(clinicIds);
  if (ids.length === 1) return ids[0];
  return { [Op.in]: ids };
}

function resolveConversationClinicScope({ clinicIds, isAggregateAllowed, requestedClinicId }) {
  if (requestedClinicId && requestedClinicId !== 'all') {
    const parsed = parseClinicIdsParam(requestedClinicId);
    if (!parsed || !ensureAccess({ clinicIds, isAggregateAllowed }, requestedClinicId)) {
      return { error: 'access_denied', clinicIds: [] };
    }
    return { clinicIds: normalizeClinicIdList(parsed) };
  }

  return { clinicIds: normalizeClinicIdList(clinicIds) };
}

function getQuickChatConversationCategory(conversation) {
  if (!conversation) return null;
  const plain = typeof conversation.toJSON === 'function' ? conversation.toJSON() : conversation;
  const channel = String(plain.channel || '').toLowerCase();
  const contactId = String(plain.contact_id || '').toLowerCase();
  if (channel === 'internal' || contactId === 'team') {
    return 'team';
  }
  if (plain.patient_id || plain.paciente) {
    return 'patients';
  }
  return 'leads';
}

function getQuickChatFeatureForCategory(category) {
  return QUICKCHAT_CATEGORY_FEATURES[category] || null;
}

async function getAllowedQuickChatClinicIdsByCategory(userId, clinicIds) {
  const result = { patients: [], team: [], leads: [] };
  const scopedClinicIds = normalizeClinicIdList(clinicIds);

  for (const clinicId of scopedClinicIds) {
    // Keep this per-clinic so clinic-level overrides remain authoritative in aggregate views.
    // eslint-disable-next-line no-await-in-loop
    const [readPatients, readTeam, readLeads] = await Promise.all([
      canUserAccessFeature({
        actorId: userId,
        featureKey: QUICKCHAT_POLICY_FEATURES.read_patients,
        clinicId,
      }),
      canUserAccessFeature({
        actorId: userId,
        featureKey: QUICKCHAT_POLICY_FEATURES.read_team,
        clinicId,
      }),
      canUserAccessFeature({
        actorId: userId,
        featureKey: QUICKCHAT_POLICY_FEATURES.read_leads,
        clinicId,
      }),
    ]);

    if (readPatients) result.patients.push(clinicId);
    if (readTeam) result.team.push(clinicId);
    if (readLeads) result.leads.push(clinicId);
  }

  return result;
}

function buildQuickChatCategoryWhere(allowedClinicIdsByCategory = {}) {
  const orClauses = [];
  const patientClinicIds = normalizeClinicIdList(allowedClinicIdsByCategory.patients || []);
  const teamClinicIds = normalizeClinicIdList(allowedClinicIdsByCategory.team || []);
  const leadClinicIds = normalizeClinicIdList(allowedClinicIdsByCategory.leads || []);

  if (patientClinicIds.length) {
    orClauses.push({
      [Op.and]: [
        { clinic_id: clinicIdCondition(patientClinicIds) },
        { channel: { [Op.ne]: 'internal' } },
        { patient_id: { [Op.not]: null } },
      ],
    });
  }

  if (teamClinicIds.length) {
    orClauses.push({
      [Op.and]: [
        { clinic_id: clinicIdCondition(teamClinicIds) },
        { channel: 'internal' },
      ],
    });
  }

  if (leadClinicIds.length) {
    orClauses.push({
      [Op.and]: [
        { clinic_id: clinicIdCondition(leadClinicIds) },
        { channel: { [Op.ne]: 'internal' } },
        { patient_id: null },
      ],
    });
  }

  if (!orClauses.length) return null;
  return { [Op.or]: orClauses };
}

function buildQuickChatCategorySql(allowedClinicIdsByCategory = {}, replacements = {}) {
  const clauses = [];
  const patientClinicIds = normalizeClinicIdList(allowedClinicIdsByCategory.patients || []);
  const teamClinicIds = normalizeClinicIdList(allowedClinicIdsByCategory.team || []);
  const leadClinicIds = normalizeClinicIdList(allowedClinicIdsByCategory.leads || []);

  if (patientClinicIds.length) {
    replacements.quickchatReadPatientsClinicIds = patientClinicIds;
    clauses.push("(c.clinic_id IN (:quickchatReadPatientsClinicIds) AND c.channel <> 'internal' AND c.patient_id IS NOT NULL)");
  }
  if (teamClinicIds.length) {
    replacements.quickchatReadTeamClinicIds = teamClinicIds;
    clauses.push("(c.clinic_id IN (:quickchatReadTeamClinicIds) AND c.channel = 'internal')");
  }
  if (leadClinicIds.length) {
    replacements.quickchatReadLeadsClinicIds = leadClinicIds;
    clauses.push("(c.clinic_id IN (:quickchatReadLeadsClinicIds) AND c.channel <> 'internal' AND c.patient_id IS NULL)");
  }

  return clauses.length ? `(${clauses.join(' OR ')})` : null;
}

async function canReadQuickChatConversation(userId, conversation) {
  const category = getQuickChatConversationCategory(conversation);
  const featureKey = getQuickChatFeatureForCategory(category);
  const clinicId = Number(conversation?.clinic_id);
  if (!featureKey || !Number.isFinite(clinicId)) {
    return false;
  }
  return canUserAccessFeature({ actorId: userId, featureKey, clinicId });
}

async function ensureQuickChatConversationReadAccess(userId, conversation) {
  const allowed = await canReadQuickChatConversation(userId, conversation);
  if (allowed) return true;

  const category = getQuickChatConversationCategory(conversation);
  const error = new Error('quickchat_category_forbidden');
  error.status = 403;
  error.details = {
    category,
    feature_key: getQuickChatFeatureForCategory(category),
    clinic_id: Number(conversation?.clinic_id) || null,
  };
  throw error;
}

function sendQuickChatCategoryForbidden(res, error = null) {
  return res.status(403).json({
    error: 'Acceso denegado a la categoría de QuickChat',
    details: error?.details || undefined,
  });
}

function parseClinicIdsParam(requestedClinicId) {
  if (requestedClinicId === null || requestedClinicId === undefined) return null;
  if (requestedClinicId === 'all') return 'all';
  const rawParts = String(requestedClinicId)
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (!rawParts.length) return null;
  const ids = rawParts.map((p) => Number(p)).filter((n) => Number.isFinite(n));
  if (ids.length !== rawParts.length) return null;
  return ids;
}

function ensureAccess({ clinicIds, isAggregateAllowed }, requestedClinicId) {
  if (!requestedClinicId) return false;
  const parsed = parseClinicIdsParam(requestedClinicId);
  if (parsed === 'all') return isAggregateAllowed;
  if (!parsed) return false;
  return parsed.every((id) => clinicIds.includes(id));
}

function applyAutomationProcessingState(target, pendingState) {
  target.automation_response_processing = pendingState?.isAutomationResponseProcessing === true;
  target.automation_response_processing_message_id = pendingState?.automationResponseProcessingMessageId || null;
  target.automation_processing_stage = pendingState?.automationProcessingStage || null;
  target.automation_processing_status = pendingState?.automationProcessingStatus || null;
  target.automation_processing_started_at = pendingState?.automationProcessingStartedAt || null;
  target.automation_processing_deadline_at = pendingState?.automationProcessingDeadlineAt || null;
  target.automation_action_appointment_id = pendingState?.automationActionAppointmentId || null;
  target.automation_action_appointment_status = pendingState?.automationActionAppointmentStatus || null;
  target.automation_intent = pendingState?.automationIntent || null;
  target.automation_possible_urgency = pendingState?.automationPossibleUrgency === true;
  target.automation_needs_response = pendingState?.automationNeedsResponse === true;
  target.automation_manual_action_required = pendingState?.automationManualActionRequired === true;
  return target;
}

async function resolveConversationWhatsappRoute(conversation, {
  userId, to = conversation.contact_id, previewOnly = false,
  isTemplate = false, allowTake = false, transaction = null,
} = {}) {
  const senderPolicy = await patientDirectionService.resolveOutboundPolicy({
    clinicId: conversation.clinic_id,
    phone: require('../lib/whatsapp-contact-identity').parseContact(to) ? null : to,
    conversationId: conversation.id,
    leadId: conversation.lead_id,
    patientId: conversation.patient_id,
    purpose: conversation.lead_id ? 'lead_capture' : 'general',
    actorUserId: userId,
    allowTake,
    previewOnly,
  });
  if (senderPolicy.requiresTakeConfirmation && !previewOnly) return senderPolicy;
  if (isTemplate) {
    // Dedicated director bindings are verified again by the dispatcher. Ordinary
    // patient care templates retain their existing clinical sender.
    if (!conversation.lead_id || senderPolicy.mode === 'patient_director') return senderPolicy;
    const clinicConfig = await resolveWhatsappTemplateSender({
      conversation, clinicConfig: senderPolicy.clinicConfig, transaction,
      getClinicConfig: options => whatsappService.getClinicConfig(conversation.clinic_id, options),
    });
    return { ...senderPolicy, clinicConfig };
  }
  const reply = await resolveWhatsappReplySender({
    conversation,
    clinicConfig: senderPolicy.clinicConfig,
    getSecondaryConfig: senderPolicy.mode === 'clinic_default' && !senderPolicy.assignment
      ? () => whatsappService.getClinicConfig(conversation.clinic_id, { secondaryOnly: true })
      : null,
    transaction,
  });
  return { ...senderPolicy, ...reply };
}

async function enrichConversationUnreadForUser(userId, conversationLike) {
  if (!conversationLike) {
    return conversationLike;
  }

  const plain =
    typeof conversationLike.toJSON === 'function'
      ? conversationLike.toJSON()
      : { ...conversationLike };

  const conversationId = Number(plain.id);
  if (!Number.isFinite(conversationId) || !userId) {
    return plain;
  }

  const serviceWindow = plain.channel === 'whatsapp' ? resolveConversationWhatsappRoute(plain, {
    userId, previewOnly: true,
  }).then(({ serviceWindow: window }) => window, error => {
    console.warn('No se pudo resolver la ventana de WhatsApp para QuickChat', {
      conversationId, clinicId: plain.clinic_id, error: error?.message || error,
    });
    return null;
  }) : null;
  const [pendingStates, [withLeadAppointment], window] = await Promise.all([
    contactIdentity.aggregatePending([plain], getPendingReplyStatesByConversationIds, userId),
    enrichQuickChatLeadAppointments([plain], userId),
    serviceWindow,
  ]);
  const projected = withLeadAppointment || plain;
  const pendingState = pendingStates.get(conversationId);
  projected.unread_count = pendingState?.unreadCount ?? 0;
  projected.pending_automation_attention = pendingState?.requiresAutomationAttention === true;
  projected.pending_automation_count = pendingState?.requiresAutomationAttention === true
    ? Math.max(1, Number(pendingState?.automationAttentionCount || 0))
    : 0;
  projected.pending_automation_message_id = pendingState?.requiresAutomationAttention === true
    ? (Number(pendingState?.automationAttentionMessageId || 0) || null)
    : null;
  applyAutomationProcessingState(projected, pendingState);
  if (plain.channel === 'whatsapp') {
    projected.last_inbound_at_any_sender = plain.last_inbound_at || null;
    projected.whatsapp_service_window_open = window?.open ?? false;
    projected.whatsapp_service_window_last_inbound_at = window?.lastInboundAt ?? null;
    projected.whatsapp_service_window_phone_number_id = window?.phoneNumberId ?? null;
  }
  const [hydrated] = await hydrateMarketingContactFallbacks([projected]);
  return hydrated || projected;
}

function normalizePhoneDigits(value) {
  return String(value || '').replace(/\D+/g, '').replace(/^00/, '');
}

function buildPhoneSearchCandidates(value) {
  const digits = normalizePhoneDigits(value);
  if (!digits) return [];

  const localDigits = digits.length > 9 && digits.startsWith('34')
    ? digits.slice(-9)
    : (digits.length > 9 ? digits.slice(-9) : digits);
  const candidates = new Set([
    digits,
    `+${digits}`,
    `00${digits}`,
  ]);

  if (localDigits) {
    candidates.add(localDigits);
    candidates.add(`+${localDigits}`);
    candidates.add(`00${localDigits}`);
  }

  if (localDigits.length === 9 && /^[6789]/.test(localDigits)) {
    candidates.add(`34${localDigits}`);
    candidates.add(`+34${localDigits}`);
    candidates.add(`0034${localDigits}`);
  }

  return Array.from(candidates).filter(Boolean);
}

function buildPhoneDigitCandidates(value) {
  return Array.from(new Set(
    buildPhoneSearchCandidates(value)
      .map((candidate) => normalizePhoneDigits(candidate))
      .filter(Boolean)
  ));
}

function isPhoneOnlySearch(value, digits) {
  if (!digits || digits.length < 7) return false;
  return !String(value || '').replace(/[+\d\s().-]/g, '').trim();
}

function sqlPhoneDigitsExpression(expression) {
  return `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(${expression}, ''), '+', ''), ' ', ''), '-', ''), '(', ''), ')', ''), '.', '')`;
}

function escapeLikePattern(value) {
  return String(value || '').replace(/[\\%_]/g, (match) => `\\${match}`);
}

function normalizeSearchQuery(value) {
  return String(value || '').trim().replace(/\s+/g, ' ');
}

function buildPhoneOnlyConversationSearchClause(searchQuery) {
  const phoneCandidates = buildPhoneSearchCandidates(searchQuery);
  const digitCandidates = buildPhoneDigitCandidates(searchQuery);
  const localDigits = normalizePhoneDigits(searchQuery).slice(-9);
  const phoneValuesSql = phoneCandidates.map((value) => db.sequelize.escape(value)).join(', ');
  const digitValuesSql = digitCandidates.map((value) => db.sequelize.escape(value)).join(', ');
  const localDigitsSql = localDigits ? db.sequelize.escape(localDigits) : null;
  const conversationPhoneDigits = "(CASE WHEN `Conversation`.`channel` <> 'whatsapp' OR `Conversation`.`contact_id` LIKE 'bsuid:%' THEN '' ELSE "+sqlPhoneDigitsExpression('`Conversation`.`contact_id`')+" END)";
  const patientPhoneDigits = sqlPhoneDigitsExpression('`paciente`.`telefono_movil`');
  const leadPhoneDigits = sqlPhoneDigitsExpression('`lead`.`telefono`');
  const externalConversationSql = "(`Conversation`.`channel`='whatsapp' AND `Conversation`.`patient_id` IS NULL AND `Conversation`.`lead_id` IS NULL)";

  const digitMatchSql = (expression) => {
    const clauses = [];
    if (digitValuesSql) {
      clauses.push(`${expression} IN (${digitValuesSql})`);
    }
    if (localDigitsSql && localDigits.length === 9) {
      clauses.push(`RIGHT(${expression}, 9) = ${localDigitsSql}`);
    }
    return clauses.length ? `(${clauses.join(' OR ')})` : '0 = 1';
  };

  const clauses = [
    ...(phoneCandidates.length ? [
      { channel:'whatsapp', contact_id: { [Op.in]: phoneCandidates } },
      { '$paciente.telefono_movil$': { [Op.in]: phoneCandidates } },
      { '$lead.telefono$': { [Op.in]: phoneCandidates } },
    ] : []),
    db.Sequelize.literal(digitMatchSql(conversationPhoneDigits)),
    db.Sequelize.literal(digitMatchSql(patientPhoneDigits)),
    db.Sequelize.literal(digitMatchSql(leadPhoneDigits)),
  ];

  if (phoneValuesSql) {
    clauses.push(db.Sequelize.literal(`
      (
        ${externalConversationSql}
        AND (
          \`Conversation\`.\`id\` IN (
            SELECT DISTINCT mpli.conversation_id
            FROM MarketingPatientListItems mpli
            WHERE mpli.conversation_id IS NOT NULL
              AND mpli.phone IN (${phoneValuesSql})
          )
          OR \`Conversation\`.\`contact_id\` IN (
            SELECT DISTINCT mpli.phone
            FROM MarketingPatientListItems mpli
            WHERE mpli.phone IS NOT NULL
              AND mpli.phone <> ''
              AND mpli.phone IN (${phoneValuesSql})
          )
        )
      )
    `));
  }

  return { [Op.or]: clauses };
}

function buildNameTokenPrefixClause(modelAlias, firstNameField, lastNameField, tokens) {
  if (!tokens.length) return null;
  return {
    [Op.and]: tokens.map((token) => ({
      [Op.or]: [
        { [`$${modelAlias}.${firstNameField}$`]: { [Op.like]: `${escapeLikePattern(token)}%` } },
        { [`$${modelAlias}.${lastNameField}$`]: { [Op.like]: `${escapeLikePattern(token)}%` } },
      ],
    })),
  };
}

function buildSingleFieldTokenContainsClause(modelAlias, fieldName, tokens) {
  if (!tokens.length) return null;
  return {
    [Op.and]: tokens.map((token) => ({
      [`$${modelAlias}.${fieldName}$`]: { [Op.like]: `%${escapeLikePattern(token)}%` },
    })),
  };
}

async function resolveExternalMarketingConversationMatches(searchQuery, clinicIds) {
  const normalized = normalizeSearchQuery(searchQuery);
  const scopedClinicIds = Array.from(new Set(
    (clinicIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)
  ));
  if (!normalized || !scopedClinicIds.length) {
    return { conversationIds: [], phones: [] };
  }

  const prefix = `${escapeLikePattern(normalized)}%`;
  // Some older imports have no clinic on the row. Use their list or explicitly
  // linked conversation to establish scope before applying the 100-result limit.
  const scopeSql = scopedClinicIds.join(',');
  const legacyLists = db.Sequelize.literal(`(SELECT l.id FROM MarketingPatientLists l
    WHERE l.clinica_id IN (${scopeSql}) OR (l.clinica_id IS NULL AND l.grupo_clinica_id IN
      (SELECT c.grupoClinicaId FROM Clinicas c WHERE c.id_clinica IN (${scopeSql}))))`);
  const linkedConversations = db.Sequelize.literal(`(SELECT c.id FROM Conversations c WHERE c.clinic_id IN (${scopeSql}))`);
  const rows = await MarketingPatientListItem.findAll({
    where: {
      [Op.and]: [{ [Op.or]: [
        { clinica_id: { [Op.in]: scopedClinicIds } },
        { clinica_id: null, [Op.or]: [
          { list_id: { [Op.in]: legacyLists } },
          { conversation_id: { [Op.in]: linkedConversations } },
        ] },
      ] }],
      [Op.or]: [
        { name: { [Op.like]: prefix } },
        { email: { [Op.like]: prefix } },
      ],
    },
    attributes: ['conversation_id', 'phone'],
    limit: 100,
    raw: true,
  });

  const conversationIds = new Set();
  const phones = new Set();
  rows.forEach((row) => {
    const conversationId = Number(row.conversation_id);
    if (Number.isInteger(conversationId) && conversationId > 0) {
      conversationIds.add(conversationId);
    }
    buildPhoneSearchCandidates(row.phone).forEach((phone) => phones.add(phone));
  });
  return {
    conversationIds: Array.from(conversationIds),
    phones: Array.from(phones),
  };
}

async function buildConversationSearchClause(searchQuery, { clinicIds = [] } = {}) {
  const normalized = normalizeSearchQuery(searchQuery);
  if (!normalized) {
    return null;
  }

  const normalizedDigits = normalizePhoneDigits(normalized);
  if (isPhoneOnlySearch(normalized, normalizedDigits)) {
    return buildPhoneOnlyConversationSearchClause(normalized);
  }

  const tokens = normalized
    .split(' ')
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length >= 2 || /^\d+$/.test(token))
    .slice(0, 6);
  const fullPrefix = `${escapeLikePattern(normalized.toLowerCase())}%`;
  const externalMatches = await resolveExternalMarketingConversationMatches(normalized, clinicIds);
  const clauses = [
    { contact_id: { [Op.like]: fullPrefix } },
    { '$paciente.nombre$': { [Op.like]: fullPrefix } },
    { '$paciente.apellidos$': { [Op.like]: fullPrefix } },
    { '$paciente.email$': { [Op.like]: fullPrefix } },
    { '$lead.nombre$': { [Op.like]: fullPrefix } },
    { '$lead.email$': { [Op.like]: fullPrefix } },
  ];

  const patientTokens = buildNameTokenPrefixClause('paciente', 'nombre', 'apellidos', tokens);
  if (patientTokens) clauses.push(patientTokens);
  const leadTokens = buildSingleFieldTokenContainsClause('lead', 'nombre', tokens);
  if (leadTokens) clauses.push(leadTokens);
  if (externalMatches.conversationIds.length) {
    clauses.push({ id: { [Op.in]: externalMatches.conversationIds } });
  }
  if (externalMatches.phones.length) {
    clauses.push({ channel:'whatsapp', contact_id: { [Op.in]: externalMatches.phones } });
  }

  return { [Op.or]: clauses };
}

function buildMarketingContactPhoneCandidates(value) {
  return buildPhoneSearchCandidates(value);
}

function parseCustomFields(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeTextSearchValue(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function marketingItemSearchScore(item, searchQuery) {
  const normalized = normalizeTextSearchValue(searchQuery);
  if (!normalized || !item) return 0;

  const fields = parseCustomFields(item.custom_fields);
  const haystack = normalizeTextSearchValue([
    item.name,
    item.phone,
    item.email,
    fields.nombre_completo,
    fields.nombre,
    fields.apellido,
    fields.apellidos,
  ].filter(Boolean).join(' '));
  const tokens = normalized.split(' ').filter((token) => token.length >= 2);
  if (!tokens.length) return haystack.includes(normalized) ? 100 : 0;
  return tokens.every((token) => haystack.includes(token)) ? 100 : 0;
}

function marketingContactMatchScore(item, conversation) {
  if (!item || !conversation) return 0;
  const conversationIdMatches = item.conversation_id && Number(item.conversation_id) === Number(conversation.id);
  const contactDigits = normalizePhoneDigits(conversation.contact_id);
  const itemDigits = normalizePhoneDigits(item.phone);
  const phoneMatches = !!contactDigits && !!itemDigits && (
    contactDigits === itemDigits
    || contactDigits.endsWith(itemDigits)
    || itemDigits.endsWith(contactDigits)
  );

  if (conversationIdMatches && phoneMatches) return 40;
  if (phoneMatches) return 30;
  if (conversationIdMatches && !itemDigits) return 20;
  if (conversationIdMatches) return 10;
  return 0;
}

async function hydrateMarketingContactFallbacks(conversations = [], options = {}) {
  if (!MarketingPatientListItem || !Array.isArray(conversations) || !conversations.length) {
    return conversations;
  }

  const plainRows = conversations.map((conversation) =>
    typeof conversation?.toJSON === 'function' ? conversation.toJSON() : { ...conversation }
  );
  const candidates = plainRows.filter((conversation) =>
    conversation
    && !conversation.paciente
    && !conversation.lead
    && !conversation.patient_id
    && !conversation.lead_id
    && conversation.channel === 'whatsapp'
    && conversation.contact_id
  );
  if (!candidates.length) return plainRows;

  const conversationIds = candidates
    .map((conversation) => Number(conversation.id))
    .filter((id) => Number.isInteger(id) && id > 0);
  const phoneCandidates = Array.from(new Set(
    candidates.flatMap((conversation) => buildMarketingContactPhoneCandidates(conversation.contact_id))
  ));

  const clauses = [];
  if (conversationIds.length) clauses.push({ conversation_id: { [Op.in]: conversationIds } });
  if (phoneCandidates.length) clauses.push({ phone: { [Op.in]: phoneCandidates } });
  if (!clauses.length) return plainRows;

  const items = await MarketingPatientListItem.findAll({
    where: { [Op.or]: clauses },
    attributes: ['id', 'list_id', 'conversation_id', 'name', 'phone', 'email', 'custom_fields', 'updated_at', 'created_at'],
    order: [['updated_at', 'DESC'], ['id', 'DESC']],
    raw: true,
  });
  if (!items.length) return plainRows;

  for (const conversation of plainRows) {
    if (
      conversation.paciente
      || conversation.lead
      || conversation.patient_id
      || conversation.lead_id
      || conversation.channel !== 'whatsapp'
      || !conversation.contact_id
    ) {
      continue;
    }
    let item = null;
    let bestScore = 0;
    for (const row of items) {
      const score = marketingContactMatchScore(row, conversation)
        + marketingItemSearchScore(row, options.searchQuery);
      if (score > bestScore) {
        item = row;
        bestScore = score;
      }
    }
    if (!item?.name) continue;
    const fields = parseCustomFields(item.custom_fields);
    const contactName = fields.nombre_completo || item.name;
    conversation.contact = {
      ...(conversation.contact || {}),
      name: contactName,
      phone: item.phone || conversation.contact_id,
      email: item.email || null,
      source: 'marketing_patient_list',
      list_id: item.list_id || null,
    };
  }

  return plainRows;
}

async function enrichQuickChatLeadAppointments(conversations = [], actorId = null) {
  const rows = Array.isArray(conversations)
    ? conversations.map((conversation) => toPlain(conversation))
    : [];
  if (!rows.length || !CitaPaciente) return rows;

  const leadIds = Array.from(new Set(
    rows
      .map((row) => parsePositiveInt(row?.lead?.id || row?.lead_id))
      .filter(Boolean)
  ));
  if (!leadIds.length) return rows;

  const explicitAppointmentIds = Array.from(new Set(
    rows
      .map((row) => parsePositiveInt(row?.lead?.call_outcome_appointment_id))
      .filter(Boolean)
  ));

  const include = [
    { model: Clinica, as: 'clinica', attributes: ['id_clinica', 'nombre_clinica'], required: false },
    { model: Paciente, as: 'paciente', attributes: ['id_paciente', 'nombre', 'apellidos'], required: false },
    db.Tratamiento
      ? { model: db.Tratamiento, as: 'tratamiento', attributes: ['id_tratamiento', 'nombre'], required: false }
      : null,
  ].filter(Boolean);

  const appointmentWhere = [
    { lead_intake_id: { [Op.in]: leadIds } },
  ];
  if (explicitAppointmentIds.length) {
    appointmentWhere.push({ id_cita: { [Op.in]: explicitAppointmentIds } });
  }

  const appointmentRows = await CitaPaciente.findAll({
    where: { [Op.or]: appointmentWhere },
    include,
    order: [['inicio', 'DESC'], ['id_cita', 'DESC']],
  });

  const explicitById = new Map();
  const latestActiveByLead = new Map();
  const latestRecentByLead = new Map();

  for (const appointmentRow of appointmentRows) {
    const appointment = toPlain(appointmentRow);
    const summary = buildQuickChatLeadAppointmentSummary(appointment);
    if (!summary) continue;

    const appointmentId = parsePositiveInt(appointment.id_cita);
    const leadId = parsePositiveInt(appointment.lead_intake_id);
    const state = cleanText(appointment.estado).toLowerCase();
    if (appointmentId && explicitAppointmentIds.includes(appointmentId)) {
      explicitById.set(appointmentId, summary);
    }
    if (leadId && !latestRecentByLead.has(leadId)) {
      latestRecentByLead.set(leadId, summary);
    }
    if (leadId && !latestActiveByLead.has(leadId) && LEAD_ACTIVE_APPOINTMENT_STATES.has(state)) {
      latestActiveByLead.set(leadId, summary);
    }
  }

  const enriched = rows.map((row) => {
    if (!row?.lead) return row;
    const leadId = parsePositiveInt(row.lead.id || row.lead_id);
    const explicitAppointmentId = parsePositiveInt(row.lead.call_outcome_appointment_id);
    const linkedAppointment = (explicitAppointmentId ? explicitById.get(explicitAppointmentId) : null)
      || (leadId ? latestActiveByLead.get(leadId) : null)
      || null;
    const recentAppointment = leadId ? latestRecentByLead.get(leadId) || null : null;
    return {
      ...row,
      lead: {
        ...Object.fromEntries(Object.entries(row.lead).filter(([field]) => !groupBookingFields.includes(field))),
        group_booking_candidate: groupBookingPolicy.eligibleLead({...row.lead,clinica_id:row.clinic_id}),
        linked_appointment: linkedAppointment,
        recent_appointment: recentAppointment,
      },
    };
  });
  const leadRows = enriched.filter(row => row.lead).map(row => ({...row.lead, clinica_id:row.clinic_id}));
  const protectedLeads = await groupBookingPolicy.protectLinkedAppointments(leadRows, actorId);
  const byId = new Map(protectedLeads.map(lead => [Number(lead.id), lead]));
  return enriched.map(row => row.lead ? {...row,lead:byId.get(Number(row.lead.id))} : row);
}

async function enrichLeadPatientAttention(conversations, actorId) {
  const ids = [...new Set(conversations.map(row => Number(row.lead_id)).filter(id => id > 0))];
  if (!ids.length) return conversations;
  const allowed = new Map();
  for (const row of conversations) {
    if (!allowed.has(Number(row.clinic_id))) allowed.set(Number(row.clinic_id),
      await canUserAccessFeature({ actorId, clinicId: row.clinic_id, featureKey: 'leads.sensitive.view' }));
  }
  const leads = await LeadIntake.findAll({ where: { id: { [Op.in]: ids },
    clinica_id: { [Op.in]: [...allowed].filter(([, value]) => value).map(([id]) => id) } }, raw: true });
  const contextual = await require('../services/leadPatientContext.service').enrich(leads);
  const enriched = await require('../services/leadPatientAttention.service').enrich(contextual, { actorId });
  const byId = new Map(enriched.map(lead => [Number(lead.id), lead]));
  return conversations.map(row => {
    const lead = byId.get(Number(row.lead_id));
    if (!lead || Number(row.clinic_id) !== Number(lead.clinica_id)) {
      const direction = row.patient_direction ? { ...row.patient_direction } : null;
      if (direction) delete direction.patient_context;
      return { ...row, patient_direction: direction };
    }
    return { ...row, patient_context: lead.patient_context, patient_attention: lead.patient_attention };
  });
}

async function enrichPatientDirectionAssignments(conversations = [], actorId = null, detail = false) {
  const rows = Array.isArray(conversations) ? conversations.map((row) => toPlain(row)) : [];
  const conversationIds = rows.map((row) => parsePositiveInt(row?.id)).filter(Boolean);
  if (!conversationIds.length) return rows;
  if (!db.PatientDirectionAssignment) return enrichLeadPatientAttention(await require('../services/temporaryPatientDirection.service').enrich(rows), actorId);
  const externalClinicIds = [...new Set(rows.filter(row => row.channel !== 'internal').map(row => Number(row.clinic_id)))];
  const assistantSessions = externalClinicIds.length && db.LeadAssistantSession
    ? conversationAttention.listSessions(db, conversationIds, externalClinicIds) : [];
  const [directorsByClinic, sessions, assignments] = await Promise.all([clinicPatientDirectors(db, externalClinicIds), assistantSessions, db.PatientDirectionAssignment.findAll({
    where: {
      conversation_id: { [Op.in]: conversationIds },
      status: { [Op.in]: patientDirectionService.ACTIVE_STATUSES },
    },
    include: [{
      model: db.Usuario,
      as: 'director',
      attributes: ['id_usuario', 'nombre', 'apellidos', 'avatar'],
      required: false,
    }],
    order: [['updated_at', 'DESC']],
  })]);
  const sessionsByThread = new Map(sessions.map(session => [session.clinic_id+':'+session.conversation_id,session]));
  const byConversation = new Map();
  for (const row of assignments) {
    if (!byConversation.has(Number(row.conversation_id))) {
      const plain = row.get({ plain: true });
      byConversation.set(Number(row.conversation_id), {
        id: plain.id,
        status: plain.status,
        director_user_id: plain.director_user_id,
        director_name: [plain.director?.nombre, plain.director?.apellidos].filter(Boolean).join(' '),
        director_avatar: plain.director?.avatar || null,
        first_appointment_id: plain.first_appointment_id || null,
        started_at: plain.started_at || null,
        start_reason: plain.start_reason || null,
        handoff_state: plain.handoff_state || null,
      });
    }
  }
  const projected = rows.map(row => {
    const session = row.channel !== 'internal' && sessionsByThread.get(row.clinic_id+':'+row.id);
    const directorId = directorsByClinic.get(Number(row.clinic_id));
    return { ...row, patient_direction:byConversation.get(Number(row.id)) || null,
      lead_assistant_state:session?.state || null,
      lead_assistant_director:session ? conversationAttention.directorBadge(session,directorId) : false,
      clinic_has_patient_director: !!directorId, clinic_patient_director_id: directorId || null };
  });
  const enriched = await enrichLeadPatientAttention(await require('../services/temporaryPatientDirection.service').enrich(projected), actorId);
  for (const row of enriched) {
    if (row.patient_direction && Number(row.patient_direction.director_user_id) !== row.clinic_patient_director_id) row.patient_direction = null;
  }
  if (detail && enriched[0]?.lead_assistant_state) {
    const attention = await conversationAttention.view(db,enriched[0],actorId);
    enriched[0].conversation_attention = attention;
    if (attention) {
      enriched[0].lead_assistant_state = attention.state;
      enriched[0].lead_assistant_director = attention.director;
    }
  }
  return enriched;
}

exports.listConversations = async (req, res) => {
  try {
    const userId = req.userData?.userId;
    const { clinic_id, filter, channel } = req.query;
    const searchQuery = String(req.query.q || req.query.search || '').trim();
    const patientId = req.query.patient_id ? Number(req.query.patient_id) : null;
    const leadId = req.query.lead_id ? Number(req.query.lead_id) : null;
    const inboxList = !searchQuery && !patientId && !leadId;
    const leadsOnly = inboxList && req.query.leads_only === '1';
    const hideUnansweredBulk = inboxList && (leadsOnly || req.query.hide_unanswered_bulk === '1');
    const limit = Math.min(100, Math.max(20, Number.parseInt(req.query.limit || '50', 10) || 50));
    const offset = Math.max(0, Number.parseInt(req.query.offset || '0', 10) || 0);

    const changedIds = parseChangedConversationIds(req.query.changed_ids);
    if (changedIds === null || (changedIds && (offset || patientId || leadId))) {
      return res.status(400).json({ error: 'Selección de conversaciones no válida' });
    }
    res.append('Access-Control-Expose-Headers', 'X-QuickChat-Partial, X-Next-Offset, X-Has-More, X-Total-Unread');
    if (changedIds) res.set('X-QuickChat-Partial', '1');

    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    if (!clinicIds.length) {
      return res.status(403).json({ error: 'Sin clínicas asignadas' });
    }

    const where = {};
    const scope = resolveConversationClinicScope({ clinicIds, isAggregateAllowed, requestedClinicId: clinic_id });
    if (scope.error || !scope.clinicIds.length) {
      return res.status(403).json({ error: 'Acceso denegado a la clínica' });
    }
    where.clinic_id = clinicIdCondition(scope.clinicIds);

    const allowedClinicIdsByCategory = await getAllowedQuickChatClinicIdsByCategory(userId, scope.clinicIds);
    const categoryWhere = buildQuickChatCategoryWhere(allowedClinicIdsByCategory);
    if (!categoryWhere) {
      res.set('X-Has-More', 'false');
      res.set('X-Next-Offset', String(offset));
      res.set('X-Total-Unread', '0');
      return res.json([]);
    }
    where[Op.and] = [categoryWhere];

    let patient = null;
    let lead = null;
    let canonicalConversationId = null;
    if (patientId) {
      patient = await Paciente.findByPk(patientId, {
        attributes: ['id_paciente', 'clinica_id', 'telefono_movil'],
        raw: true,
      });
      if (!patient) {
        return res.status(404).json({ error: 'Paciente no encontrado' });
      }
      const parsed = clinic_id && clinic_id !== 'all' ? parseClinicIdsParam(clinic_id) : null;
      const clinicToResolve =
        Array.isArray(parsed) && parsed.length
          ? parsed[0]
          : (clinicIds.includes(patient.clinica_id) ? patient.clinica_id : clinicIds[0]);
      const canonical = await findCanonicalWhatsappConversation({
        clinicId: clinicToResolve,
        contactId: patient.telefono_movil,
        patientId,
        createIfMissing: false,
      });
      canonicalConversationId = canonical?.id || null;
      if (clinic_id && clinic_id !== 'all') {
        if (!parsed || !ensureAccess({ clinicIds, isAggregateAllowed }, clinic_id)) {
          return res.status(403).json({ error: 'Acceso denegado a la clínica' });
        }
        where.clinic_id = parsed.length === 1 ? parsed[0] : { [Op.in]: parsed };
      } else if (!isAggregateAllowed) {
        where.clinic_id = { [Op.in]: clinicIds };
      }
    } else if (leadId) {
      lead = await LeadIntake.findByPk(leadId, {
        attributes: ['id', 'clinica_id', 'telefono'],
        raw: true,
      });
      if (!lead) {
        return res.status(404).json({ error: 'Lead no encontrado' });
      }
      const parsed = clinic_id && clinic_id !== 'all' ? parseClinicIdsParam(clinic_id) : null;
      const clinicToResolve =
        Array.isArray(parsed) && parsed.length
          ? parsed[0]
          : (clinicIds.includes(lead.clinica_id) ? lead.clinica_id : clinicIds[0]);
      const canonical = await findCanonicalWhatsappConversation({
        clinicId: clinicToResolve,
        contactId: lead.telefono,
        leadId,
        preserveExistingLead: true,
        createIfMissing: false,
      });
      canonicalConversationId = canonical?.id || null;
      if (clinic_id && clinic_id !== 'all') {
        if (!parsed || !ensureAccess({ clinicIds, isAggregateAllowed }, clinic_id)) {
          return res.status(403).json({ error: 'Acceso denegado a la clínica' });
        }
        where.clinic_id = parsed.length === 1 ? parsed[0] : { [Op.in]: parsed };
      } else if (!isAggregateAllowed) {
        where.clinic_id = { [Op.in]: clinicIds };
      }
    } else if (clinic_id && clinic_id !== 'all') {
      const parsed = parseClinicIdsParam(clinic_id);
      if (!parsed || !ensureAccess({ clinicIds, isAggregateAllowed }, clinic_id)) {
        return res.status(403).json({ error: 'Acceso denegado a la clínica' });
      }
      where.clinic_id = parsed.length === 1 ? parsed[0] : { [Op.in]: parsed };
    } else if (!isAggregateAllowed) {
      where.clinic_id = { [Op.in]: clinicIds };
    }

    if (channel) {
      where.channel = channel;
    }

    if (filter === 'leads') where.patient_id = null;
    if (!leadsOnly && (filter === 'leads' || filter === 'clinica')) {
      // La pestaña "Otros" agrupa leads y conversaciones externas de campañas.
      // Si ya existe paciente, debe vivir solo en la pestaña de pacientes.
      if (filter === 'clinica') where[Op.and].push({ channel: { [Op.ne]: 'internal' } });
      where[Op.or] = [
        ...(filter === 'clinica' ? [{ patient_id: { [Op.not]: null } }] : []),
        { lead_id: { [Op.not]: null } },
        {
          id: {
            [Op.in]: db.sequelize.literal(
              '(SELECT DISTINCT conversation_id FROM MarketingPatientListItems WHERE conversation_id IS NOT NULL)'
            ),
          },
        },
      ];
      if(await contactIdentity.enabled())where[Op.or].push({id:{[Op.in]:db.sequelize.literal(
        "(SELECT COALESCE(wl.canonical_id,wi.conversation_id) FROM WhatsappContactIdentities wi LEFT JOIN WhatsappConversationLinks wl ON wl.conversation_id=wi.conversation_id AND wl.clinic_id=wi.clinic_id WHERE wi.identity_type='bsuid')"
      )}});
    } else if (filter === 'redes') {
      where[Op.and].push({channel:{[Op.in]:['instagram','messenger']}});
    } else if (filter === 'pacientes') {
      where.patient_id = { [Op.not]: null };
    } else if (filter === 'equipo') {
      where.channel = 'internal';
    }

    if (canonicalConversationId) {
      where.id = canonicalConversationId;
    } else if (patientId) {
      where.patient_id = patientId;
    } else if (leadId) {
      where.lead_id = leadId;
    }

    if (searchQuery) {
      const searchClause = await buildConversationSearchClause(searchQuery, {
        clinicIds: scope.clinicIds,
      });
      const aliasMatch={social_alias:{[Op.like]:'%'+escapeLikePattern(searchQuery)+'%'}};
      const identityMatches=await contactIdentity.searchClause(searchQuery,scope.clinicIds);
      where[Op.and] = [...(where[Op.and] || []), {[Op.or]:[searchClause,aliasMatch,...(identityMatches?.length?[{id:{[Op.in]:identityMatches}}]:[])]}];
    }

    const linkedHistory = await contactIdentity.enabled();
    if (leadsOnly) {
      where[Op.and].push({ channel: { [Op.ne]: 'internal' } }, db.Sequelize.literal(quickChatHasLeadSql({ linkedHistory })));
    }
    if(linkedHistory)where[Op.and]=[...(where[Op.and]||[]),db.Sequelize.literal('NOT EXISTS (SELECT 1 FROM WhatsappConversationLinks wi WHERE wi.conversation_id=`Conversation`.`id` AND wi.clinic_id=`Conversation`.`clinic_id` AND wi.canonical_id<>wi.conversation_id)')];
    if (changedIds) {
      const ids = linkedHistory ? await contactIdentity.canonicalListIds(changedIds, scope.clinicIds) : changedIds;
      where[Op.and].push({ id: { [Op.in]: ids } });
    }
    const conversationsPlusOne = await Conversation.findAll({
      where,
      ...(hideUnansweredBulk ? {
        attributes: { include: [[db.Sequelize.literal(quickChatActivitySql({ linkedHistory })), 'quickchat_activity_at']] },
        having: db.Sequelize.literal('`quickchat_activity_at` IS NOT NULL'),
        subQuery: false,
      } : {}),
      order: [hideUnansweredBulk ? [db.Sequelize.literal('`quickchat_activity_at`'), 'DESC'] : ['last_message_at', 'DESC'],
        ['createdAt', 'DESC'], ['id', 'DESC']],
      limit: changedIds ? changedIds.length : limit + 1,
      offset,
      include: [
        { model: Paciente, as: 'paciente', attributes: ['id_paciente', 'public_id', 'nombre', 'apellidos', 'foto', 'telefono_movil', 'email'] },
        { model: LeadIntake, as: 'lead', attributes: ['id', 'nombre', 'telefono', 'email', 'status_lead', 'created_at', 'call_initiated', 'call_outcome_appointment_id', ...groupBookingFields] },
      ],
    });
    const hasMore = !changedIds && conversationsPlusOne.length > limit;
    const conversations = (hasMore ? conversationsPlusOne.slice(0, limit) : conversationsPlusOne).map(toPlain);

    // Both the previews and pending counts use the same authorized page and
    // historical opt-outs. A notice is resolved once by its exact message ID.
    const historyGroups = await contactIdentity.inboxHistoryGroups(conversations, linkedHistory);
    const historicalOptOutIds = hideUnansweredBulk ? await contactIdentity.inboxHistoricalOptOutIds(historyGroups) : null;
    const historyOptions = { hideUnansweredBulk, historyGroups, historicalOptOutIds };
    const [pendingStates, previews, restrictions, appointments, attention, contacts, routing] = await Promise.all([
      contactIdentity.aggregatePending(conversations, getPendingReplyStatesByConversationIds, userId, historyOptions),
      contactIdentity.recentMessages(historyGroups, historyOptions),
      attachContactRestrictions(conversations),
      enrichQuickChatLeadAppointments(conversations, userId),
      enrichPatientDirectionAssignments(conversations, userId),
      hydrateMarketingContactFallbacks(conversations, { searchQuery }),
      attachRoutingReviews(conversations, userId, historyGroups),
    ]);

    const previewsByClinic = new Map();
    for (const row of conversations) {
      const recent = filterQuickChatVisibleMessages(previews.get(Number(row.id)));
      previews.set(Number(row.id), recent);
      if (!previewsByClinic.has(row.clinic_id)) previewsByClinic.set(row.clinic_id, []);
      previewsByClinic.get(row.clinic_id).push(...recent);
    }
    await Promise.all([...previewsByClinic].map(([clinicId, messages]) => hydrateTemplateMessagePreviews(messages, { clinicId })));

    const projected = attention.map((row, i) => {
      const data = { ...row, lead: appointments[i].lead, contact: contacts[i].contact,
        patient_unwanted: restrictions[i].patient_unwanted, contact_restrictions: restrictions[i].contact_restrictions,
        routing_reviews: routing[i].routing_reviews };
      const recentMessages = previews.get(Number(data.id));
      data.lastMessage = capturePresentation.stripInternalCapture(recentMessages.find(message => !isTechnicalWhatsappFailureNotice(message))
        || recentMessages[0] || null);
      Object.assign(data, leadAssistantProcessing.presentation(recentMessages));
      if (hideUnansweredBulk) data.last_message_at = data.quickchat_activity_at;
      delete data.quickchat_activity_at;
      const pendingState = pendingStates.get(Number(data.id));
      data.unread_count = pendingState?.unreadCount ?? 0;
      data.pending_automation_attention = pendingState?.requiresAutomationAttention === true;
      data.pending_automation_count = pendingState?.requiresAutomationAttention === true
        ? Math.max(1, Number(pendingState?.automationAttentionCount || 0))
        : 0;
      data.pending_automation_message_id = pendingState?.requiresAutomationAttention === true
        ? (Number(pendingState?.automationAttentionMessageId || 0) || null)
        : null;
      applyAutomationProcessingState(data, pendingState);
      return data;
    });
    const payload = await contactIdentity.enrich(projected, { searchQuery });
    const totalUnread = payload.reduce((total, item) => {
      const unread = Number(item?.unread_count || 0);
      const automationPending = item?.pending_automation_attention
        ? Number(item?.pending_automation_count || 0)
        : 0;
      return total + Math.max(unread, automationPending, item.routing_reviews?.length || 0);
    }, 0);

    res.set('X-Has-More', hasMore ? 'true' : 'false');
    res.set('X-Next-Offset', String(offset + payload.length));
    res.set('X-Total-Unread', String(totalUnread || 0));
    return res.json(payload);
  } catch (err) {
    if (err.code === 'whatsapp_contact_identity_conflict') return res.status(409).json({ code: err.code, error: err.message });
    console.error('Error listConversations', err);
    return res.status(500).json({ error: 'Error obteniendo conversaciones' });
  }
};

exports.getPermissions = async (req, res) => {
  try {
    const userId = req.userData?.userId;
    const requestedClinic = req.query?.clinic_id;
    const { clinicIds, isAggregateAllowed, directorClinicIds } = await getUserClinics(userId);

    if (!clinicIds.length) {
      return res.status(403).json({
        selected_clinic_id: null,
        read_patients: false,
        read_team: false,
        read_leads: false,
        can_use_all_clinics: false,
        effective_role: 'unknown',
      });
    }

    let selectedClinicId = null;
    const parsed = parseClinicIdsParam(requestedClinic);
    if (Array.isArray(parsed) && parsed.length === 1) {
      selectedClinicId = parsed[0];
    }

    const memberships = await UsuarioClinica.findAll({
      where: { id_usuario: userId },
      attributes: ['id_clinica', 'rol_clinica'],
      raw: true,
    });
    const selectedMembership =
      memberships.find((m) => Number(m.id_clinica) === Number(selectedClinicId)) ||
      memberships[0] ||
      null;
    const assignedClinics = ADMIN_USER_IDS.includes(Number(userId))
      ? await patientDirectionService.getAssignedClinicIds(userId) : directorClinicIds;
    const selectedClinicBelongsToDirector = selectedClinicId
      ? assignedClinics.includes(Number(selectedClinicId)) : assignedClinics.length > 0;
    const effectiveRole = selectedClinicBelongsToDirector
      ? 'patient_director'
      : String(selectedMembership?.rol_clinica || 'unknown').toLowerCase();
    const policyPerms = await getQuickChatPolicyPermissions(userId, clinicIds, selectedClinicId);

    return res.json({
      selected_clinic_id: selectedClinicId,
      read_patients: policyPerms.read_patients,
      read_team: policyPerms.read_team,
      read_leads: policyPerms.read_leads,
      can_use_all_clinics: !!isAggregateAllowed,
      effective_role: effectiveRole,
      is_patient_director: selectedClinicBelongsToDirector,
      temporary_own_appointments_focus: false,
    });
  } catch (err) {
    console.error('Error getPermissions', err);
    return res.status(500).json({ error: 'Error obteniendo permisos de conversaciones' });
  }
};

exports.getConversationPermissions = exports.getPermissions;

exports.getMessages = async (req, res) => {
  try {
    const userId = req.userData?.userId;
    const conversationId = req.params.id;
    let conversation = await Conversation.findByPk(conversationId, {
      include: [
        { model: Paciente, as: 'paciente', attributes: ['id_paciente', 'public_id', 'nombre', 'apellidos', 'foto', 'telefono_movil', 'email'] },
        { model: LeadIntake, as: 'lead', attributes: ['id', 'nombre', 'telefono', 'email', 'status_lead', 'created_at', 'call_initiated', 'call_outcome_appointment_id', ...groupBookingFields] },
      ],
    });
    if (!conversation) {
      return res.status(404).json({ error: 'Conversación no encontrada' });
    }

    if (conversation.channel === 'whatsapp' && conversation.contact_id) {
      const canonical = await findCanonicalWhatsappConversation({
        clinicId: conversation.clinic_id,
        contactId: conversation.contact_id,
        patientId: conversation.patient_id || null,
        leadId: conversation.lead_id || null,
        createIfMissing: false,
        preserveExistingLead: true,
      });
      if (canonical?.id && Number(canonical.id) !== Number(conversation.id)) {
        conversation = await Conversation.findByPk(canonical.id, {
          include: [
            { model: Paciente, as: 'paciente', attributes: ['id_paciente', 'public_id', 'nombre', 'apellidos', 'foto', 'telefono_movil', 'email'] },
            { model: LeadIntake, as: 'lead', attributes: ['id', 'nombre', 'telefono', 'email', 'status_lead', 'created_at', 'call_initiated', 'call_outcome_appointment_id', ...groupBookingFields] },
          ],
        });
      }
    }

    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    if (!ensureAccess({ clinicIds, isAggregateAllowed }, conversation.clinic_id)) {
      return res.status(403).json({ error: 'Acceso denegado a la clínica' });
    }
    try {
      await ensureQuickChatConversationReadAccess(userId, conversation);
    } catch (accessError) {
      return sendQuickChatCategoryForbidden(res, accessError);
    }

    // The message page and the sidebar projections all use the same authorized
    // conversation. Read them together and keep the permission-checked lead DTO.
    const row = toPlain(conversation);
    const [unread, [restrictions], [attention], [routing], { messages, messagesPage }] = await Promise.all([
      enrichConversationUnreadForUser(userId, row),
      attachContactRestrictions([row]),
      enrichPatientDirectionAssignments([row], userId, true),
      attachRoutingReviews([row], userId),
      getConversationMessagePage(conversation, req.query || {}, null, userId),
    ]);
    const [identified] = await contactIdentity.enrich([{
      ...attention, ...unread, patient_unwanted: restrictions.patient_unwanted,
      contact_restrictions: restrictions.contact_restrictions, routing_reviews: routing.routing_reviews,
    }]);
    if (['instagram', 'whatsapp', 'messenger'].includes(conversation.channel)) {
      if (identified.lead_assistant_state === 'active') Object.assign(identified, leadAssistantProcessing.presentation(messages));
    }
    if (['instagram','messenger'].includes(conversation.channel)) {
      identified.social_replies=await require('../services/socialInbox.service').service().availability(conversation, messages, { historyView: true });
    }
    return res.json({ conversation: identified, messages, messages_page: messagesPage });
  } catch (err) {
    if (err.code === 'whatsapp_contact_identity_conflict') return res.status(409).json({ code: err.code, error: err.message });
    console.error('Error getMessages', err);
    return res.status(500).json({ error: 'Error obteniendo mensajes' });
  }
};

exports.streamMessageMedia = async (req, res) => {
  try {
    const userId = req.userData?.userId;
    const messageId = Number(req.params.messageId || req.params.message_id);
    if (!Number.isFinite(messageId) || messageId <= 0) {
      return res.status(400).json({ error: 'message_id_invalid' });
    }

    const message = await Message.findByPk(messageId, { raw: true });
    if (!message) {
      return res.status(404).json({ error: 'message_not_found' });
    }

    const conversation = await Conversation.findByPk(message.conversation_id, { raw: true });
    if (!conversation) {
      return res.status(404).json({ error: 'conversation_not_found' });
    }

    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    if (!ensureAccess({ clinicIds, isAggregateAllowed }, conversation.clinic_id)) {
      return res.status(403).json({ error: 'Acceso denegado a la clínica' });
    }
    try {
      await ensureQuickChatConversationReadAccess(userId, conversation);
    } catch (accessError) {
      return sendQuickChatCategoryForbidden(res, accessError);
    }

    const metadata = message.metadata || {};
    const media = metadata.media || {};
    const kind = String(media.kind || '').toLowerCase();
    const mediaId = String(media.id || '').trim();
    if (!STREAMABLE_MEDIA_KINDS.has(kind) || !mediaId) {
      return res.status(410).json({ error: unavailableMediaError(kind) });
    }

    const brokerMedia = (metadata.passive_recovery === true || require('../lib/quickchat-image').isReceipt(message))
      && !!require('../lib/whatsappAuthorizedBrokerClient').configuration();
    const clinicConfig = brokerMedia ? null : await whatsappService.getClinicConfig(conversation.clinic_id);
    if (!brokerMedia && !clinicConfig?.accessToken) {
      return res.status(410).json({ error: unavailableMediaError(kind) });
    }

    try {
      const { buffer, contentType, mediaInfo } = brokerMedia
        ? await require('../lib/whatsappAuthorizedBrokerClient').media(messageId)
        : await whatsappService.downloadMediaBuffer({
        mediaId,
        accessToken: clinicConfig.accessToken,
      });
      const mimeType = normalizeMediaMimeType(
        contentType || mediaInfo?.mime_type || media.mime_type,
        getDefaultMimeTypeForKind(kind)
      );
      const extension = extensionForMediaMimeType(mimeType, kind);
      const disposition = INLINE_MEDIA_KINDS.has(kind) ? 'inline' : 'attachment';
      res.set({
        'Content-Type': mimeType,
        'Content-Length': buffer.length,
        'Cache-Control': 'no-store',
        'Content-Disposition': `${disposition}; filename="whatsapp-${kind}-${messageId}.${extension}"`,
      });
      return res.send(buffer);
    } catch (downloadError) {
      const status = downloadError?.response?.status;
      if ([400, 401, 403, 404, 410].includes(Number(status))) {
        return res.status(410).json({ error: unavailableMediaError(kind) });
      }
      console.error('Error streamMessageMedia', downloadError?.message || downloadError);
      return res.status(502).json({ error: downloadFailedMediaError(kind) });
    }
  } catch (err) {
    console.error('Error streamMessageMedia', err);
    return res.status(500).json({ error: 'Error obteniendo media' });
  }
};

async function readConversationByPatient(req, res, wantsCurrentNumber) {
  try {
    const userId = req.userData?.userId;
    const patientId = req.params.patientId || req.params.patient_id;
    const requestedClinicId = Number(req.query.clinic_id || req.query.clinicId || 0) || null;
    const currentNumberFrom = req.query.current_number_from;
    if (wantsCurrentNumber && (!Number.isSafeInteger(requestedClinicId) || requestedClinicId <= 0
      || typeof currentNumberFrom !== 'string' || !/^[1-9][0-9]*$/.test(currentNumberFrom)
      || !Number.isSafeInteger(Number(currentNumberFrom)) || !Number.isSafeInteger(Number(patientId)) || Number(patientId) <= 0)) {
      return res.status(400).json({ error: 'quickchat_current_number_invalid_context' });
    }
    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    if (requestedClinicId && !ensureAccess({ clinicIds, isAggregateAllowed }, requestedClinicId)) {
      return res.status(403).json({ error: 'Acceso denegado a la clínica' });
    }
    let conversation, currentMessagePage;
    if (wantsCurrentNumber) {
      conversation = await db.sequelize.transaction({ readOnly: true, isolationLevel: 'REPEATABLE READ' }, async transaction => {
        const source = await Conversation.findOne({ where: {
          id: Number(currentNumberFrom), clinic_id: requestedClinicId, channel: 'whatsapp', patient_id: Number(patientId),
        }, raw: true, transaction });
        if (!source) throw Object.assign(new Error('conversation_not_found'), { status: 404 });
        await ensureQuickChatConversationReadAccess(userId, source);
        const patient = await Paciente.findByPk(patientId, {
          attributes: ['id_paciente', 'public_id', 'clinica_id', 'nombre', 'apellidos', 'foto', 'telefono_movil', 'email'],
          raw: true, transaction,
        });
        if (!patient) return null;
        const currentPhone = normalizePhoneE164(patient.telefono_movil);
        const previousPhone = normalizePhoneE164(source.contact_id);
        if (!currentPhone || !previousPhone || previousPhone === currentPhone) return null;
        if (Number(patient.clinica_id) !== requestedClinicId && !await db.PacienteClinica.findOne({
          where: { paciente_id: Number(patientId), clinica_id: requestedClinicId },
          attributes: ['clinica_id'], raw: true, transaction,
        })) return null;
        const current = await findCurrentConversation({ db, patient, clinicId: requestedClinicId, transaction,
          senderForClinic: clinicId => whatsappService.getClinicConfig(clinicId), identityService: contactIdentity });
        if (!current) return null;
        await ensureQuickChatConversationReadAccess(userId, current);
        currentMessagePage = await getConversationMessagePage(current, req.query, transaction, userId);
        if (!current.patient_id) return current;
        return { ...current.toJSON(), paciente: patient };
      });
    } else {
      const patient = await Paciente.findByPk(patientId, {
        attributes: ['id_paciente', 'clinica_id', 'telefono_movil'], raw: true,
      });
      conversation = patient ? await findCanonicalWhatsappConversation({
        clinicId: requestedClinicId || patient.clinica_id || null,
        contactId: patient.telefono_movil,
        patientId: Number(patientId),
        createIfMissing: false,
      }) : null;
    }

    if (!conversation) {
      return res.status(404).json(wantsCurrentNumber ? {
        error: 'quickchat_current_number_not_found', message: 'Aún no hay una conversación para el número actual en esta clínica.',
      } : { error: 'Conversación no encontrada' });
    }

    if (!ensureAccess({ clinicIds, isAggregateAllowed }, conversation.clinic_id)) {
      return res.status(403).json({ error: 'Acceso denegado a la clínica' });
    }
    try {
      await ensureQuickChatConversationReadAccess(userId, conversation);
    } catch (accessError) {
      return sendQuickChatCategoryForbidden(res, accessError);
    }

    const unreadConversationPayload = await enrichConversationUnreadForUser(userId, conversation);
    const [restrictedConversationPayload] = await attachContactRestrictions([unreadConversationPayload]);
    const [conversationPayload] = await enrichPatientDirectionAssignments([restrictedConversationPayload], userId, true);
    const { messages, messagesPage } = currentMessagePage || await getConversationMessagePage(conversation, req.query || {}, null, userId);
    const [identified] = await contactIdentity.enrich([conversationPayload]);
    return res.json({ conversation: identified, messages, messages_page: messagesPage });
  } catch (err) {
    if (err.status === 404 && err.message === 'conversation_not_found') return res.status(404).json({ error: err.message });
    if (err.message === 'quickchat_category_forbidden') return sendQuickChatCategoryForbidden(res, err);
    if (err.code === 'quickchat_current_number_unverified') return res.status(409).json({ code: err.code, message: err.message });
    if (err.message === 'whatsapp_identity_conflict') return res.status(409).json({ code: 'whatsapp_contact_identity_conflict',
      message: 'La conversación del número actual requiere revisión.' });
    if (err.code === 'whatsapp_contact_identity_conflict') return res.status(409).json({ code: err.code, error: err.message });
    console.error('Error getConversationByPatient', err);
    return res.status(500).json({ error: 'Error obteniendo conversación' });
  }
}

exports.getConversationByPatient = (req, res) => readConversationByPatient(req, res, false);
exports.getCurrentNumberConversationByPatient = (req, res) => readConversationByPatient(req, res, true);

exports.getConversationByLead = async (req, res) => {
  try {
    const userId = req.userData?.userId;
    const leadId = req.params.leadId || req.params.lead_id;
    const shouldCreate = ['1', 'true', 'yes'].includes(String(req.query.create_if_missing || req.query.create || '').toLowerCase());
    const requestedClinicId = Number(req.query.clinic_id || req.query.clinicId || 0);
    const lead = await LeadIntake.findByPk(leadId, {
      attributes: ['id', 'clinica_id', 'telefono'],
    });
    if (!lead) {
      return res.status(404).json({ error: 'Lead no encontrado' });
    }

    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    const leadClinicId = Number(lead.clinica_id || 0);
    const clinicToResolve = Number.isInteger(requestedClinicId) && requestedClinicId > 0
      ? requestedClinicId
      : leadClinicId;
    if (!Number.isInteger(clinicToResolve) || clinicToResolve <= 0) {
      return res.status(400).json({ error: 'clinic_id_required' });
    }
    if (leadClinicId && Number(clinicToResolve) !== leadClinicId) {
      return res.status(400).json({ error: 'lead_clinic_mismatch' });
    }
    if (!ensureAccess({ clinicIds, isAggregateAllowed }, clinicToResolve)) {
      return res.status(403).json({ error: 'Acceso denegado a la clínica' });
    }

    const contactPhone = await resolveLeadWhatsappPhone(lead);
    const whatsapp = await findCanonicalWhatsappConversation({
      clinicId: clinicToResolve,
      contactId: contactPhone,
      leadId: Number(leadId),
      preserveExistingLead: true,
      createIfMissing: shouldCreate,
    });

    const threads = [];
    if (!shouldCreate && leadClinicId === clinicToResolve) {
      const categories = buildQuickChatCategoryWhere(await getAllowedQuickChatClinicIdsByCategory(userId, [clinicToResolve]));
      if (categories) {
        const social = await Conversation.findAll({
          where: { clinic_id: clinicToResolve, lead_id: Number(leadId),
            channel: { [Op.in]: ['instagram', 'messenger'] }, [Op.and]: [categories] },
          attributes: ['id', 'channel', 'social_account_name', 'social_alias'],
          order: [['last_message_at', 'DESC'], ['id', 'DESC']], raw: true,
        });
        threads.push(...social);
      }
    }
    const readableWhatsapp = whatsapp && await canReadQuickChatConversation(userId, whatsapp);
    if (readableWhatsapp) threads.unshift({ id: whatsapp.id, channel: 'whatsapp' });
    const conversation = readableWhatsapp ? whatsapp : threads.length
      ? await Conversation.findByPk(threads[0].id) : whatsapp;
    if (!conversation) {
      return res.status(404).json({ error: 'Conversación no encontrada' });
    }

    if (!ensureAccess({ clinicIds, isAggregateAllowed }, conversation.clinic_id)) {
      return res.status(403).json({ error: 'Acceso denegado a la clínica' });
    }
    try {
      await ensureQuickChatConversationReadAccess(userId, conversation);
    } catch (accessError) {
      return sendQuickChatCategoryForbidden(res, accessError);
    }

    const unreadConversationPayload = await enrichConversationUnreadForUser(userId, conversation);
    const [restrictedConversationPayload] = await attachContactRestrictions([unreadConversationPayload]);
    const [conversationPayload] = await enrichPatientDirectionAssignments([restrictedConversationPayload], userId, true);
    const { messages, messagesPage } = await getConversationMessagePage(conversation, req.query || {}, null, userId);
    const [identified] = await contactIdentity.enrich([conversationPayload]);
    return res.json({ conversation: { ...identified, lead_threads: threads }, messages, messages_page: messagesPage });
  } catch (err) {
    if (err.code === 'whatsapp_contact_identity_conflict') return res.status(409).json({ code: err.code, error: err.message });
    console.error('Error getConversationByLead', err);
    return res.status(500).json({ error: 'Error obteniendo conversación' });
  }
};

exports.startPatientContact = async (req, res) => {
  let transaction = null;
  try {
    const userId = Number(req.userData?.userId);
    const clinicId = Number(req.body?.clinic_id || req.body?.clinicId || 0);
    const patientId = Number(req.body?.patient_id || req.body?.patientId || 0) || null;
    if (!Number.isInteger(clinicId) || clinicId <= 0) {
      return res.status(400).json({ error: 'clinic_id_required' });
    }

    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    if (!ensureAccess({ clinicIds, isAggregateAllowed }, clinicId)) {
      return res.status(403).json({ error: 'Acceso denegado a la clínica' });
    }
    const [canReadPatients, canEditPatients] = await Promise.all([
      canUserAccessFeature({ actorId: userId, featureKey: 'quickchat.read_patients', clinicId }),
      canUserAccessFeature({ actorId: userId, featureKey: 'patients.edit', clinicId }),
    ]);
    if (!canReadPatients || !canEditPatients) {
      return res.status(403).json({ error: 'patient_contact_forbidden' });
    }

    const clinic = await Clinica.findByPk(clinicId, {
      attributes: ['id_clinica', 'grupoClinicaId'],
      raw: true,
    });
    if (!clinic) {
      return res.status(404).json({ error: 'clinic_not_found' });
    }
    const duplicateScopeClinics = clinic.grupoClinicaId
      ? await Clinica.findAll({
          where: { grupoClinicaId: clinic.grupoClinicaId },
          attributes: ['id_clinica'],
          raw: true,
        })
      : [clinic];

    transaction = await db.sequelize.transaction();
    const result = await startPatientWhatsappConversation({
      patientId,
      phone: req.body?.phone || req.body?.telefono,
      firstName: req.body?.first_name || req.body?.nombre,
      lastName: req.body?.last_name || req.body?.apellidos,
      clinicId,
      duplicateScopeClinicIds: duplicateScopeClinics.map((item) => Number(item.id_clinica)),
      actorUserId: userId,
      authorizationConfirmed: req.body?.authorization_confirmed === true,
      source: normalizeOperationalSource(req.body?.source, 'quick_chat'),
      transaction,
    });

    const conversation = await Conversation.findByPk(result.conversation.id, {
      include: [{
        model: Paciente,
        as: 'paciente',
        attributes: ['id_paciente', 'public_id', 'nombre', 'apellidos', 'foto', 'telefono_movil', 'email'],
      }],
      transaction,
    });
    await ensureQuickChatConversationReadAccess(userId, conversation);
    await transaction.commit();
    transaction = null;

    let payload = typeof conversation?.toJSON === 'function'
      ? conversation.toJSON()
      : conversation;
    try {
      payload = await enrichConversationUnreadForUser(userId, conversation);
    } catch (enrichmentError) {
      console.warn('No se pudo enriquecer la conversación recién iniciada', {
        conversationId: conversation?.id,
        error: enrichmentError?.message || enrichmentError,
      });
    }
    return res.status(result.conversationCreated ? 201 : 200).json({
      conversation: payload,
      messages: [],
      patient: result.patient,
      patient_created: result.patientCreated,
      conversation_created: result.conversationCreated,
      authorization_recorded: result.authorizationRecorded,
    });
  } catch (err) {
    if (transaction && !transaction.finished) {
      await transaction.rollback();
    }
    if (err.code === 'WHATSAPP_CHANNEL_REFUSED') return res.status(409).json({ code: err.code, error: err.code, message: err.message });
    if (err.code === 'whatsapp_contact_identity_conflict') return res.status(409).json({ code: err.code, error: err.code, message: err.message });
    const status = Number(err?.status) || 500;
    const knownErrors = new Set([
      'patient_not_found',
      'patient_not_linked_to_clinic',
      'patient_exists_in_group',
      'patient_name_required',
      'patient_phone_required',
      'valid_phone_required',
      'whatsapp_contact_authorization_required',
    ]);
    if (knownErrors.has(err?.message)) {
      return res.status(status).json({
        error: err.message,
        message: err.message === 'patient_exists_in_group'
          ? 'Ya existe un paciente con este teléfono en otra clínica del grupo. Usa Crear paciente para revisarlo y asociarlo sin duplicar la ficha.'
          : undefined,
      });
    }
    console.error('Error startPatientContact', err);
    return res.status(500).json({ error: 'patient_contact_start_failed' });
  }
};

exports.markAsRead = async (req, res) => {
  try {
    const userId = req.userData?.userId;
    const conversationId = req.params.id;
    const conversation = await Conversation.findByPk(conversationId);
    if (!conversation) {
      return res.status(404).json({ error: 'Conversación no encontrada' });
    }

    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    if (!ensureAccess({ clinicIds, isAggregateAllowed }, conversation.clinic_id)) {
      return res.status(403).json({ error: 'Acceso denegado a la clínica' });
    }
    try {
      await ensureQuickChatConversationReadAccess(userId, conversation);
    } catch (accessError) {
      return sendQuickChatCategoryForbidden(res, accessError);
    }

    const readAt=new Date();
    for(const id of await contactIdentity.memberIds(conversation))await ConversationRead.upsert({conversation_id:id,user_id:userId,last_read_at:readAt});

    const io = getIO();
    if (io) {
      io.to(`user:${userId}`).emit('conversation:read', {
        id: conversation.id,
        unread_count: 0,
      });
    }

    return res.json({ success: true });
  } catch (err) {
    console.error('Error markAsRead', err);
    return res.status(500).json({ error: 'Error marcando conversación como leída' });
  }
};

exports.applyVerifiedWhatsappOptOut = async (req, res) => {
  const conversationId = Number(req.params.id);
  const inboundMessageId = Number(req.params.messageId);
  const actorUserId = Number(req.userData?.userId);
  if (![conversationId, inboundMessageId, actorUserId].every(value => Number.isSafeInteger(value) && value > 0)
    || Object.keys(req.body || {}).length || Object.keys(req.query || {}).length) {
    return res.status(400).json({ error: 'whatsapp_opt_out_request_invalid' });
  }
  try {
    const conversation = await Conversation.findByPk(conversationId);
    if (!conversation) return res.status(404).json({ error: 'conversation_not_found' });
    const clinicId = Number(conversation.clinic_id);
    const { clinicIds, isAggregateAllowed } = await getUserClinics(actorUserId);
    if (!ensureAccess({ clinicIds, isAggregateAllowed }, clinicId)
      || !await canReadQuickChatConversation(actorUserId, conversation)) {
      return sendQuickChatCategoryForbidden(res);
    }
    for (const featureKey of ['patients.view', 'patients.sensitive.view', 'patients.edit']) {
      if (!await canUserAccessFeature({ actorId: actorUserId, featureKey, clinicId })) {
        return res.status(403).json({ error: 'whatsapp_opt_out_patient_permission_required' });
      }
    }
    const result = await applyVerifiedStoredBulkWhatsappOptOut({ conversation, inboundMessageId, actorUserId });
    if (!result?.applied) return res.status(409).json({ error: result?.reason || 'bulk_opt_out_not_verified' });
    return res.json({ success: true, scope: result.scope, clinic_id: clinicId });
  } catch (error) {
    console.error('Error applying verified WhatsApp opt-out', { code: error?.code || 'internal_error' });
    return res.status(500).json({ error: 'bulk_opt_out_action_failed' });
  }
};

exports.resolveRoutingReview = async (req, res) => {
  if (!routingReview.enabled()) return res.status(404).json({ error: 'Funci\u00f3n no disponible' });
  const conversationId = Number(req.params.id);
  const clinicId = Number(req.body?.clinic_id);
  const revision = Number(req.body?.revision);
  const userId = Number(req.userData?.userId);
  const reviewId = req.params.reviewId;
  if (![conversationId, clinicId, revision, userId].every(n => Number.isSafeInteger(n) && n > 0)
    || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(reviewId || '')) return res.status(400).json({ error: 'Datos no v\u00e1lidos' });
  try {
    const authorize = await routingAuthorizer(userId);
    const result = await routingReview.withConnection(db.sequelize, c => routingReview.resolve(c,
      { conversationId, clinicId, revision, reviewId, userId, scopes: null, authorize }));
    return res.json(result);
  } catch (error) {
    const forbidden = error.code === 'routing_review_forbidden';
    const conflict = String(error.code || '').startsWith('routing_');
    return res.status(forbidden ? 403 : conflict ? 409 : 503).json({
      error: forbidden ? 'No tienes acceso a las dos conversaciones' : 'El caso ha cambiado. Actualiza la conversaci\u00f3n antes de continuar',
    });
  }
};

exports.takeLeadAssistantConversation = async (req, res) => {
  try {
    const actorId = Number(req.userData?.userId);
    const conversation = await Conversation.findByPk(req.params.id);
    if (!conversation) return res.status(404).json({ error: 'Conversación no encontrada' });
    const access = await getUserClinics(actorId);
    if (!ensureAccess(access, conversation.clinic_id) || !await canReadQuickChatConversation(actorId, conversation)) {
      return res.status(403).json({ error: 'Acceso denegado a la conversación' });
    }
    const action = req.body?.action || 'take';
    if (!['take','request','accept','reception','director'].includes(action) ||
        (action !== 'take' && typeof req.body?.revision !== 'string')) return res.status(400).json({error:'invalid_attention_action'});
    const attention = await require('../services/conversationAttention.service').act(db,conversation,actorId,action,req.body?.revision);
    return res.json({ state:attention.state, conversation_attention:attention });
  } catch (error) {
    if (error.status === 409) return res.status(409).json({error:error.code});
    console.error('takeLeadAssistantConversation', error.code || error.name);
    return res.status(500).json({ error: 'No se pudo tomar la conversación' });
  }
};

exports.resolveAutomationAttention = async (req, res) => {
  try {
    const userId = Number(req.userData?.userId);
    const conversationId = Number(req.params.id);
    const conversation = await Conversation.findByPk(conversationId);
    if (!conversation) {
      return res.status(404).json({ error: 'Conversación no encontrada' });
    }

    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    if (!ensureAccess({ clinicIds, isAggregateAllowed }, conversation.clinic_id)) {
      return res.status(403).json({ error: 'Acceso denegado a la clínica' });
    }
    try {
      await ensureQuickChatConversationReadAccess(userId, conversation);
    } catch (accessError) {
      return sendQuickChatCategoryForbidden(res, accessError);
    }

    const result={updated:0};const automationState={completed:false};
    for(const id of await contactIdentity.memberIds(conversation)) {
      const resolved=await resolveAutomationAttentionForConversation(id,userId,{allUsers:true,reason:'operator_action_completed'});
      result.updated+=Number(resolved.updated||0);
      const state=await completeManualAutomationStateForConversation(id);
      if(state.completed)Object.assign(automationState,state);
    }
    const io = getIO();
    if ((result.updated > 0 || automationState.completed) && io) {
      io.to(`clinic:${conversation.clinic_id}`).emit('conversation:updated', {
        id: String(conversation.id),
        pending_automation_attention: false,
        pending_automation_count: 0,
        pending_automation_message_id: null,
      });
    }
    return res.json({
      success: true,
      resolved: Number(result.updated || 0),
      automation_state_completed: automationState.completed,
      automation_state_reason: automationState.reason || null,
      pending_automation_attention: false,
      pending_automation_count: 0,
    });
  } catch (err) {
    console.error('Error resolveAutomationAttention', err);
    return res.status(500).json({ error: 'Error resolviendo la atención manual' });
  }
};

exports.postMessage = async (req, res) => {
  const transaction = await db.sequelize.transaction();
  let attachment = null;
  try {
    const userId = req.userData?.userId;
    const conversationId = req.params.id;
    const {
      message: requestedMessage,
      message_type = 'text',
      useTemplate = false,
      templateId,
      templateName,
      templateLanguage,
      templateParams: requestedTemplateParams,
      templateComponents: requestedTemplateComponents,
      adSharing,
      previewUrl = false,
      metadata = {},
      patientDirectionTakeConfirmed = false,
    } = req.body;
    let message = requestedMessage;
    let templateParams = requestedTemplateParams;
    let templateComponents = requestedTemplateComponents;
    let canonicalAdSharing = null;
    let promotionRequest = null;
    let outboundJobPayload = null;

    let conversation = await Conversation.findByPk(conversationId, { transaction });
    if (!conversation) {
      await transaction.rollback();
      return res.status(404).json({ error: 'Conversación no encontrada' });
    }

    if (conversation.channel === 'whatsapp' && conversation.contact_id) {
      const canonical = await findCanonicalWhatsappConversation({
        clinicId: conversation.clinic_id,
        contactId: conversation.contact_id,
        patientId: conversation.patient_id || null,
        leadId: conversation.lead_id || null,
        createIfMissing: false,
        transaction,
      });
      if (canonical?.id) {
        conversation = canonical;
      }
    }

    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    if (!ensureAccess({ clinicIds, isAggregateAllowed }, conversation.clinic_id)) {
      await transaction.rollback();
      return res.status(403).json({ error: 'Acceso denegado a la clínica' });
    }
    try {
      await ensureQuickChatConversationReadAccess(userId, conversation);
    } catch (accessError) {
      await transaction.rollback();
      return sendQuickChatCategoryForbidden(res, accessError);
    }

    const incidentRestricted = conversation.channel !== 'internal'
      && await require('../services/patientIncidents.service').unwantedRecipient({
        db, clinicId: conversation.clinic_id, patientId: conversation.patient_id, phone: conversation.channel === 'whatsapp' ? conversation.contact_id : null, transaction,
      });
    if (conversation.channel === 'whatsapp' && message_type !== 'reaction') {
      try {
        await require('../services/conversationAttention.service').assertManualSender(db,conversation,userId,transaction);
      } catch (error) {
        if (error.code !== 'attention_take_first') throw error;
        await transaction.rollback();
        return res.status(409).json({ code:error.code, conversation_attention:await require('../services/conversationAttention.service').view(db,conversation,userId),
          message:'Para escribir, toma la conversación o solicita el traspaso a quien la atiende.' });
      }
    }
    if (incidentRestricted && req.body?.patientIncidentAcknowledged !== true && !useTemplate && message_type !== 'template') {
      await transaction.rollback();
      return res.status(409).json({ code: 'patient_incident_confirmation_required',
        message: 'Este paciente está marcado como No deseado. Confirma que el mensaje es de atención.' });
    }

    if (['instagram','messenger'].includes(conversation.channel)) {
      const social=require('../services/socialInbox.service');
      await transaction.rollback();
      if (message_type!=='text'||useTemplate||req.body.attachment) return res.status(400).json({reason:'invalid_reply'});
      try {
        const result=await social.service().reply(conversation,{attemptId:req.body.attemptId,text:message,
          commentMessageId:req.body.commentMessageId??null,actorId:userId,
          assertSender:(thread,t)=>require('../services/conversationAttention.service').assertManualSender(db,thread,userId,t)});
        if (result.reason === 'attention_take_first') return res.status(409).json({...result,code:result.reason,
          conversation_attention:await require('../services/conversationAttention.service').view(db,conversation,userId)});
        return res.status(result.available===false?409:200).json(result);
      } catch { return res.status(503).json({reason:'provider_unavailable'}); }
    }
    if (message_type === 'image' || req.body.attachment !== undefined) {
      if (req.quickChatImageUpload !== true) {
        await transaction.rollback(); return res.status(400).json({ error: 'quickchat_image_endpoint_required' });
      }
      if (conversation.channel !== 'whatsapp' || message_type !== 'image' || useTemplate) {
        await transaction.rollback(); return res.status(400).json({ error: 'quickchat_image_channel_unsupported' });
      }
      attachment = require('../lib/quickchat-image').parse(req.body);
      // Serialize request identity per conversation. Repeating a request can
      // only return its existing message, never spend another delivery right.
      await Conversation.findByPk(conversation.id, { transaction, lock: transaction.LOCK.UPDATE });
      const existing = await Message.findOne({ where:
        require('../lib/quickchat-image').requestWhere(db.sequelize, conversation.id, attachment.requestId), transaction });
      if (existing) {
        await transaction.rollback();
        if (Number(existing.sender_id) !== Number(userId) || existing.metadata?.outbound_attachment?.sha256 !== attachment.image.sha256
          || String(existing.content || '') !== attachment.caption) return res.status(409).json({ error: 'quickchat_image_request_conflict' });
        return res.status(existing.status === 'failed' ? 409 : 200).json({ message: await require('../services/conversationMessageAuthors.service').withAuthor(db, existing), replayed: true,
          ...(existing.status === 'failed' ? { error: existing.metadata?.error || 'quickchat_image_previous_attempt_failed' } : {}) });
      }
    }
    const isTemplate = useTemplate || message_type === 'template';
    if (adSharing !== undefined && (conversation.channel !== 'whatsapp' || !isTemplate)) {
      await transaction.rollback(); return res.status(400).json({ error: 'ad_sharing_template_required' });
    }

    const io = getIO();
    let clinicConfig = null;
    let senderPolicy = null;
    let limitStatus = null;
    let to = null;
    let resolvedTemplate = null;
    let canonicalTemplateName = null;
    let canonicalTemplateLanguage = null;
    if (conversation.channel === 'whatsapp') {
      let preferredPhone = null;
      if (conversation.patient_id) {
        const patient = await Paciente.findByPk(conversation.patient_id, {
          attributes: ['telefono_movil'],
          transaction,
        });
        preferredPhone = patient?.telefono_movil || null;
      }
      if (!preferredPhone && conversation.lead_id) {
        const lead = await LeadIntake.findByPk(conversation.lead_id, {
          attributes: ['telefono'],
          transaction,
        });
        preferredPhone = lead?.telefono || null;
      }
      to = whatsappService.normalizePhoneNumber(preferredPhone)
        || whatsappService.normalizePhoneNumber(conversation.contact_id)
        || (require('../lib/whatsapp-contact-identity').parseContact(conversation.contact_id) ? conversation.contact_id : null);
      if (!to) {
        await transaction.rollback();
        return res.status(400).json({ error: 'contacto_sin_numero' });
      }
      if(!require('../lib/whatsapp-contact-identity').parseContact(to))await whatsappService.assertRecipientCanReceive({ to, clinicConfig: {clinicId:conversation.clinic_id} });
      if (conversation.contact_id !== to) {
        if (whatsappService.normalizePhoneNumber(conversation.contact_id) !== to) {
          await transaction.rollback();
          return res.status(409).json({ code: 'whatsapp_contact_identity_conflict',
            error: 'El teléfono de la ficha no coincide con este chat. Revisa a quién pertenece cada número antes de enviar.' });
        }
        conversation.contact_id = to;
        await conversation.save({ transaction });
      }
      senderPolicy = await resolveConversationWhatsappRoute(conversation, {
        userId,
        to,
        isTemplate,
        allowTake: patientDirectionTakeConfirmed === true,
        transaction,
      });
      if (senderPolicy.requiresTakeConfirmation) {
        await transaction.rollback();
        return res.status(409).json({
          error: 'patient_direction_take_confirmation_required',
          assignment_id: senderPolicy.assignment?.id || null,
          message: 'El Director de pacientes está atendiendo esta conversación. Confirma que quieres responder en su nombre.',
        });
      }
      if (patientDirectionTakeConfirmed === true && senderPolicy.assignment?.id) {
        await patientDirectionService.registerTake({
          assignmentId: senderPolicy.assignment.id,
          actorUserId: userId,
        });
      }
      clinicConfig = senderPolicy.clinicConfig;
      if(require('../lib/whatsapp-contact-identity').parseContact(to))await whatsappService.assertRecipientCanReceive({to,clinicConfig:{...clinicConfig,clinicId:conversation.clinic_id}});
      if (!isWhatsappRoutingConfigAvailable(clinicConfig)) {
        await transaction.rollback();
        return res.status(500).json({ error: 'whatsapp_config_missing' });
      }
      if (attachment && !clinicConfig.authorizedBroker) {
        await transaction.rollback(); return res.status(409).json({ error: 'whatsapp_image_transport_unavailable' });
      }
      if (!isTemplate) {
        const { serviceWindow } = senderPolicy;
        if (!serviceWindow.open) {
          await transaction.rollback();
          return res.status(400).json({
            error: 'session_closed',
            reason: 'sender_service_window_closed',
            phone_number_id: serviceWindow.phoneNumberId,
            last_inbound_at: serviceWindow.lastInboundAt,
          });
        }
      }
      if (isTemplate) {
        const safeTemplateId = Number(templateId || 0);
        const safeTemplateName = String(templateName || '').trim();
        const safeTemplateLanguage = String(templateLanguage || '').trim();
        if (!safeTemplateName && !(Number.isInteger(safeTemplateId) && safeTemplateId > 0)) {
          await transaction.rollback();
          return res.status(400).json({ error: 'whatsapp_template_reference_required' });
        }

        const effectiveWabaId = String(clinicConfig.wabaId || '').trim();
        const templateScopes = [
          { waba_id: null, clinic_id: conversation.clinic_id },
          ...(effectiveWabaId ? [{ waba_id: effectiveWabaId }] : []),
        ];
        const hasTemplateId = Number.isInteger(safeTemplateId) && safeTemplateId > 0;
        const templateWhere = {
          is_active: true,
          status: 'APPROVED',
          [Op.or]: templateScopes,
          ...(hasTemplateId ? { id: safeTemplateId } : { name: safeTemplateName }),
          ...(!hasTemplateId && safeTemplateLanguage ? { language: safeTemplateLanguage } : {}),
        };
        resolvedTemplate = await WhatsappTemplate.findOne({ where: templateWhere, transaction });
        if (!resolvedTemplate && hasTemplateId && conversation.lead_id && effectiveWabaId) {
          resolvedTemplate = await require('../services/whatsappTemplateScope.service').findOtherLineTemplateReference({
            id: safeTemplateId, clinicId: conversation.clinic_id, wabaId: effectiveWabaId, transaction,
          });
        }
        if (!resolvedTemplate) {
          await transaction.rollback();
          return res.status(404).json({ error: 'whatsapp_template_not_available' });
        }
        const requestedTemplateJson = resolvedTemplate.get
          ? resolvedTemplate.get({ plain: true })
          : resolvedTemplate;
        if (!canUserSelectWhatsappTemplate(requestedTemplateJson, userId)) {
          await transaction.rollback();
          return res.status(403).json({
            error: 'whatsapp_template_owner_forbidden',
            message: 'Esta plantilla pertenece a otro usuario.',
          });
        }
        if (isReviewWorkflowWhatsappTemplate(requestedTemplateJson)) {
          await transaction.rollback();
          return res.status(409).json({
            error: 'whatsapp_template_requires_workflow',
            message: 'Esta plantilla inicia un flujo de reseñas y debe enviarse desde Campañas.',
          });
        }
        resolvedTemplate = await require('../services/whatsappTemplateScope.service').resolveTemplateInWaba({
          template: resolvedTemplate, wabaId: effectiveWabaId, clinicId: conversation.clinic_id, transaction, userId,
        });
        if (!resolvedTemplate) {
          await transaction.rollback();
          return res.status(409).json({ error: 'whatsapp_template_waba_mismatch',
            message: 'La plantilla seleccionada no está disponible para la cuenta de WhatsApp del remitente. Actualiza las plantillas y vuelve a seleccionarla.' });
        }
        const templateJson = resolvedTemplate.get ? resolvedTemplate.get({ plain: true }) : resolvedTemplate;
        if (!canUserSelectWhatsappTemplate(templateJson, userId)) {
          await transaction.rollback();
          return res.status(403).json({ error: 'whatsapp_template_owner_forbidden' });
        }
        if (incidentRestricted && (String(templateJson.category).toUpperCase() === 'MARKETING' || adSharing)) {
          await transaction.rollback();
          return res.status(409).json({ code: 'PATIENT_INCIDENT_COMMERCIAL_BLOCK',
            message: 'Las comunicaciones comerciales están bloqueadas para este paciente.' });
        }
        if (incidentRestricted && req.body?.patientIncidentAcknowledged !== true) {
          await transaction.rollback();
          return res.status(409).json({ code: 'patient_incident_confirmation_required',
            message: 'Este paciente está marcado como No deseado. Confirma que el mensaje es de atención.' });
        }
        canonicalTemplateName = String(templateJson.name || '').trim();
        canonicalTemplateLanguage = String(templateJson.language || '').trim() || 'es';
        canonicalAdSharing = await require('../services/adSharingMessage.service').resolveAdSharingMessage({
          models: db, conversation, template: templateJson, input: adSharing, templateParams, userId,
          buildBody: params => whatsappService.buildTemplateComponents({ templateParams: params }),
          transaction,
          resolveLeadConversation: context => require('../services/adSharingMessage.service').resolveExistingPatientLeadConversation({
            ...context, getPatientContext: require('../services/leadPatientContext.service').get,
            resolvePhone: resolveLeadWhatsappPhone, findCanonical: findCanonicalWhatsappConversation,
          }),
        });
        const clinicId = Number(conversation.clinic_id), patientId = Number(conversation.patient_id) || null;
        const requestContext = { clinicId, patientId, conversationId: conversation.id, actorId: userId, phone: to,
          phoneId: clinicConfig.phoneNumberId, template: canonicalTemplateName, language: canonicalTemplateLanguage };
        promotionRequest = await require('../services/manualPromotionRequest.service').prepare({
          models: db, ctx: requestContext, inputs: [Number(templateJson.id), requestedMessage, requestedTemplateParams,
            requestedTemplateComponents, adSharing], confirmation: req.body.manualPromotionConfirmation, transaction,
          check: () => canonicalAdSharing
            ? require('../services/marketingOptOut.service').assertAutomationCommunicationAllowed({ clinicId, patientId, phone: to, scope: 'marketing' })
            : whatsappService.assertPrivacyCommercialAllowed({ to, type: 'template',
              template: { name: canonicalTemplateName, language: { code: canonicalTemplateLanguage } } },
              { ...clinicConfig, clinicId }, { conversation_id: conversation.id }),
        });
        if (promotionRequest?.existing) {
          await transaction.commit();
          return res.json({ message: await require('../services/conversationMessageAuthors.service').withAuthor(db, promotionRequest.existing), replayed: true });
        }
        if (canonicalAdSharing) {
          templateParams = canonicalAdSharing.templateParams;
          templateComponents = canonicalAdSharing.templateComponents;
          message = canonicalAdSharing.message;
        }
      }
      limitStatus = await whatsappService.checkOutboundLimit({
        clinicConfig,
        conversation,
      });
    }

    const [author] = await require('../services/conversationMessageAuthors.service').withAuthors(db, [{
      direction: 'outbound', message_type: isTemplate ? 'template' : message_type, sender_id: userId,
    }], transaction);
    const display = row => ({ ...(row.toJSON ? row.toJSON() : row), ...(author.sender_name ? { sender_name: author.sender_name } : {}) });
    const baseMetadata = {
      ...(attachment ? require('../lib/quickchat-image').metadata(attachment) : (metadata || {})),
      ...(templateParams ? { templateParams } : {}),
      ...(templateComponents ? { templateComponents } : {}),
      ...(resolvedTemplate?.id ? { template_id: Number(resolvedTemplate.id) } : {}),
      ...(resolvedTemplate ? {
        template_buttons: extractWhatsappTemplateDisplayButtons(resolvedTemplate),
      } : {}),
      ...(canonicalTemplateName ? { template_name: canonicalTemplateName } : {}),
      ...(canonicalTemplateLanguage ? { template_language: canonicalTemplateLanguage } : {}),
      ...(clinicConfig?.phoneNumberId
        ? { phoneNumberId: clinicConfig.phoneNumberId }
        : {}),
      ...(clinicConfig?.wabaId ? { wabaId: clinicConfig.wabaId } : {}),
      ...(senderPolicy?.metadata || {}),
      ...(canonicalAdSharing ? {
        ad_sharing: canonicalAdSharing.metadata,
        communication_scope: 'marketing',
        recipient_patient_id: Number(conversation.patient_id) || null,
      } : {}),
      ...(limitStatus?.limitedMode
        ? {
            limitedMode: true,
            limitSnapshot: {
              count: limitStatus.count,
              limit: limitStatus.limit,
            },
          }
        : {}),
    };

    // These records are issued by the server only after the operator confirms the contact's new request.
    delete baseMetadata.manual_promotion_request;
    if (promotionRequest?.proof) baseMetadata.manual_promotion_request = promotionRequest.proof;
    // Si el numero esta en modo limitado y se alcanzo el cupo, cortamos el envio
    if (limitStatus?.limitReached) {
      const limitMeta = {
        ...baseMetadata,
        limitReason: 'limit_reached',
        limitExceededAt: new Date().toISOString(),
      };
      const limitedMsg = await Message.create(
        {
          conversation_id: conversation.id,
          sender_id: userId || null,
          direction: 'outbound',
          content: attachment ? attachment.caption : message,
          message_type: attachment ? 'image' : isTemplate ? 'template' : 'text',
          status: 'failed',
          sent_at: new Date(),
          ...(promotionRequest?.deliveryKey ? { automation_delivery_key: promotionRequest.deliveryKey } : {}),
          metadata: limitMeta,
        },
        { transaction }
      );

      conversation.last_message_at = new Date();
      await conversation.save({ transaction });
      await transaction.commit();

      if (io) {
        const room = `clinic:${conversation.clinic_id}`;
        const payload = canonicalAdSharing ? require('../lib/socket-view-invalidation').invalidation('message:created', {
          id: limitedMsg.id,
          conversation_id: Number(conversation.id),
        }) : {
          id: limitedMsg.id,
          conversation_id: conversation.id,
          sender_id: limitedMsg.sender_id,
          content: limitedMsg.content,
          direction: limitedMsg.direction,
          message_type: limitedMsg.message_type,
          status: limitedMsg.status,
          sent_at: limitedMsg.sent_at,
        };
        io.to(room).emit('message:created', payload);
        io.to(room).emit('message:updated', {
          id: limitedMsg.id,
          conversation_id: conversation.id,
          status: 'failed',
          error: 'limit_reached',
          limit: {
            count: limitStatus.count,
            limit: limitStatus.limit,
          },
        });
      }

      return res.status(429).json({
        error: 'limit_reached',
        limit: limitStatus,
        message: display(limitedMsg),
      });
    }

    // Crear registro de mensaje en estado pending/sent
    const msg = await Message.create(
      {
        conversation_id: conversation.id,
        sender_id: userId || null,
        direction: 'outbound',
        content: attachment ? attachment.caption : message,
        message_type: attachment ? 'image' : isTemplate ? 'template' : 'text',
        status: conversation.channel === 'whatsapp' ? 'pending' : 'sent',
        sent_at: new Date(),
        ...(promotionRequest?.deliveryKey ? { automation_delivery_key: promotionRequest.deliveryKey } : {}),
        metadata: baseMetadata,
      },
      { transaction }
    );

    if (conversation.channel === 'whatsapp' && !attachment) {
      // Encolar solo despues del commit para evitar carreras con la transaccion
      outboundJobPayload = {
        messageId: msg.id,
        conversationId: conversation.id,
        ...(canonicalAdSharing ? { clinicId: Number(conversation.clinic_id) } : {}),
        to,
        body: message,
        previewUrl,
        useTemplate: isTemplate,
        templateName: canonicalTemplateName || templateName,
        templateLanguage: canonicalTemplateLanguage || templateLanguage,
        templateParams,
        templateComponents,
        clinicConfig,
      };
    }

    conversation.last_message_at = new Date();
    await conversation.save({ transaction });

    // No emitir conversation:updated aquí para evitar sobrescribir unread_count del usuario.

    await transaction.commit();

    // Ad headers are resolved by the authenticated message reader. The
    // realtime event only signals that a committed message can be fetched.
    if (io) {
      try {
        const rooms = new Set();
        if (conversation.clinic_id) rooms.add(`clinic:${conversation.clinic_id}`);
        if (conversation.assignee_id) rooms.add(`user:${conversation.assignee_id}`);
        const payload = canonicalAdSharing ? require('../lib/socket-view-invalidation').invalidation('message:created', {
          id: msg.id,
          conversation_id: Number(conversation.id),
        }) : {
          id: msg.id,
          conversation_id: String(conversation.id),
          sender_id: msg.sender_id,
          content: msg.content,
          direction: msg.direction,
          message_type: msg.message_type,
          status: msg.status,
          sent_at: msg.sent_at,
        };
        if (rooms.size === 0) {
          io.emit('message:created', payload);
        } else {
          rooms.forEach((room) => io.to(room).emit('message:created', payload));
        }
        if (process.env.CHAT_DEBUG === 'true') {
          console.log('[CHAT] Emit outbound message:created', { messageId: msg.id, rooms: Array.from(rooms) });
        }
      } catch (realtimeError) {
        console.warn('[CHAT] No se pudo emitir la creación del mensaje', { messageId: msg.id, code: realtimeError?.code });
      }
    }

    let outboundWhatsappQueued = false;
    if (attachment) {
      // Image bytes exist only in this request and the private broker RPC.
      // Never enqueue them, create an asset, or defer an uncertain send.
      try {
        msg.status = 'sending'; await msg.save();
        const response = await whatsappService.sendMessage({ to, body: attachment.caption, image: attachment.image,
          useTemplate: false, clinicConfig, healthContext: { source: 'quickchat_image', messageId: msg.id } });
        const wamid = response?.messages?.[0]?.id;
        if (!wamid || !response.media?.id) throw Object.assign(new Error('whatsapp_delivery_unknown'), { code: 'whatsapp_delivery_unknown', delivery_unknown: true });
        msg.status = 'pending';
        msg.metadata = { ...baseMetadata, wamid, provider_acceptance_at: new Date().toISOString(),
          provider_acceptance_status: response.messages[0].message_status || 'accepted',
          media: { ...baseMetadata.media, ...response.media }, transport_origin: 'clinicaclick' };
        msg.sent_at = null;
        await msg.save(); outboundWhatsappQueued = true;
      } catch (error) {
        msg.status = 'failed';
        msg.metadata = { ...baseMetadata, error: error.code || 'whatsapp_image_send_failed',
          ...(error.delivery_unknown || error.code === 'whatsapp_delivery_unknown' ? { delivery_unknown: true } : {}) };
        await msg.save();
      }
      if (io) io.to(`clinic:${conversation.clinic_id}`).emit('message:updated', {
        id: msg.id, conversation_id: String(conversation.id), status: msg.status, metadata: msg.metadata, message_type: 'image', content: msg.content,
      });
      if (msg.status === 'failed') return res.status(502).json({ error: msg.metadata.error, message: display(msg) });
    }
    if (outboundJobPayload) {
      try {
        await queues.outboundWhatsApp.add('send', outboundJobPayload);
        outboundWhatsappQueued = true;
      } catch (enqueueErr) {
        console.error('Error encolando outbound WhatsApp', enqueueErr);
        const errorMetadata = {
          ...(msg.metadata || {}),
          enqueue_error: enqueueErr?.message || 'enqueue_failed',
        };
        await Message.update(
          { status: 'failed', metadata: errorMetadata },
          { where: { id: msg.id } }
        );
        const io = getIO();
        if (io) {
          const room = `clinic:${conversation.clinic_id}`;
          io.to(room).emit('message:updated', {
            id: msg.id,
            conversation_id: conversation.id,
            status: 'failed',
          });
        }
        msg.status = 'failed';
        msg.metadata = errorMetadata;
      }
    }

    const contactedLeadId = canonicalAdSharing?.metadata?.lead_id || conversation.lead_id;
    if (outboundWhatsappQueued && contactedLeadId) {
      try {
        await registerLeadWhatsappContactAttempt({
          models: db,
          leadId: contactedLeadId,
          userId,
          isTemplate,
          body: message,
        });
      } catch (leadContactErr) {
        console.warn('No se pudo registrar intento WhatsApp del lead', {
          leadId: contactedLeadId,
          conversationId: conversation.id,
          error: leadContactErr?.message || leadContactErr,
        });
      }
    }

    const manualReplyAccepted = conversation.channel !== 'whatsapp' || outboundWhatsappQueued;
    if (manualReplyAccepted && msg.message_type !== 'event' && msg.status !== 'failed') {
      await require('../services/temporaryPatientDirection.service').observeConversation(conversation, { actorUserId: userId });
      try {
        await markBufferedResponseExecutionsForHumanReply({
          clinicId: conversation.clinic_id,
          conversationId: conversation.id,
          humanMessageId: msg.id,
          reason: 'manual_reply_sent_during_response_buffer',
        });
        const attentionResolution = await resolveAutomationAttentionForConversation(
          conversation.id,
          userId,
          {
            allUsers: true,
            reason: 'manual_reply_sent',
          }
        );
        const automationState = await completeAutomationStateAfterHumanReplyForConversation(
          conversation.id
        );
        if ((attentionResolution.updated > 0 || automationState.completed) && io) {
          io.to(`clinic:${conversation.clinic_id}`).emit('conversation:updated', {
            id: String(conversation.id),
            unread_count: 0,
            pending_automation_attention: false,
            pending_automation_count: 0,
            pending_automation_message_id: null,
            last_message: msg.content,
            last_message_at: conversation.last_message_at,
          });
        }
      } catch (attentionError) {
        console.warn('No se pudo cerrar la atención manual tras responder', {
          conversationId: conversation.id,
          messageId: msg.id,
          error: attentionError?.message || attentionError,
        });
      }
    }

    return res.json({ message: display(msg) });
  } catch (err) {
    if (!transaction.finished) await transaction.rollback();
    if (err.code === 'manual_promotion_confirmation_required' || err.code === 'manual_promotion_confirmation_changed') {
      return res.status(409).json({ code: err.code, ...(err.challenge ? { challenge: err.challenge } : {}) });
    }
    if (err.code === 'AUTOMATION_COMMUNICATIONS_RESTRICTED') {
      return res.status(409).json({ code: err.details?.reason_code || 'ad_sharing_marketing_refused',
        error: err.details?.reason_code || 'ad_sharing_marketing_refused' });
    }
    if (String(err.code || '').startsWith('quickchat_image_')) return res.status(err.status || 400).json({ error: err.code });
    if (String(err.code || '').startsWith('ad_sharing_')) return res.status(err.status || 409).json({ error: err.code });
    if (['WHATSAPP_CHANNEL_REFUSED', 'WHATSAPP_RECIPIENT_NUMBER_RESTRICTED'].includes(err.code)) return res.status(409).json({ code: err.code, error: err.code, message: err.message });
    if (err.code === 'whatsapp_contact_identity_conflict') return res.status(409).json({ code: err.code, error: err.message });
    console.error('Error postMessage', err);
    return res.status(500).json({ error: 'Error enviando mensaje' });
  } finally {
    if (attachment) attachment.image.base64 = '';
    if (req.body?.attachment) req.body.attachment.base64 = '';
    if (attachment && Buffer.isBuffer(req.rawBody)) req.rawBody.fill(0);
  }
};

exports.postImage = (req, res) => {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)
    || Object.keys(req.body).some(key => !['message','message_type','attachment','attachmentRequestId','patientDirectionTakeConfirmed','metadata'].includes(key))
    || typeof req.body.message !== 'string'
    || req.body.patientDirectionTakeConfirmed !== undefined && typeof req.body.patientDirectionTakeConfirmed !== 'boolean') {
    return res.status(400).json({ error: 'quickchat_image_invalid' });
  }
  req.quickChatImageUpload = true;
  req.body.message_type = 'image';
  return exports.postMessage(req, res);
};

exports.sendScheduledMessageNow = async (req, res) => {
  try {
    const userId = req.userData?.userId;
    const messageId = Number(req.params.messageId || req.params.message_id);
    if (!Number.isFinite(messageId) || messageId <= 0) {
      return res.status(400).json({ error: 'message_id_required' });
    }

    const msg = await Message.findByPk(messageId);
    if (!msg) {
      return res.status(404).json({ error: 'message_not_found' });
    }
    const conversation = await Conversation.findByPk(msg.conversation_id);
    if (!conversation) {
      return res.status(404).json({ error: 'conversation_not_found' });
    }

    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    if (!ensureAccess({ clinicIds, isAggregateAllowed }, conversation.clinic_id)) {
      return res.status(403).json({ error: 'Acceso denegado a la clínica' });
    }
    try {
      await ensureQuickChatConversationReadAccess(userId, conversation);
    } catch (accessError) {
      return sendQuickChatCategoryForbidden(res, accessError);
    }
    if (conversation.channel !== 'whatsapp' || msg.direction !== 'outbound') {
      return res.status(400).json({ error: 'not_whatsapp_outbound_message' });
    }

    const metadata = msg.metadata || {};
    const wasQueuedByQuietHours = metadata.queued_by_quiet_hours === true || metadata.queued_by_quiet_hours === 'true';
    if (!wasQueuedByQuietHours) {
      return res.status(400).json({ error: 'message_not_scheduled_by_quiet_hours' });
    }

    const status = String(msg.status || '').toLowerCase();
    if (['sent', 'delivered', 'read'].includes(status)) {
      return res.json({ success: true, already_sent: true, message: msg });
    }

    const clinicConfig = await whatsappService.getClinicConfig(conversation.clinic_id);
    if (!isWhatsappRoutingConfigAvailable(clinicConfig)) {
      return res.status(500).json({ error: 'whatsapp_config_missing' });
    }

    const to = whatsappService.normalizePhoneNumber(metadata.recipient)
      || whatsappService.normalizePhoneNumber(conversation.contact_id)
      || null;
    if (!to) {
      return res.status(400).json({ error: 'contacto_sin_numero' });
    }
    await whatsappService.assertRecipientCanReceive({ to, clinicConfig });

    const useTemplate = String(msg.message_type || '').toLowerCase() === 'template';
    const nextMetadata = {
      ...metadata,
      forced_send_at: new Date().toISOString(),
      forced_send_by: userId || null,
      scheduled_for_original: metadata.scheduled_for || null,
      scheduled_for: null,
      quiet_hours_forced_send: true,
    };
    msg.metadata = nextMetadata;
    await msg.save();

    await queues.outboundWhatsApp.add('send', {
      messageId: msg.id,
      conversationId: conversation.id,
      to,
      body: msg.content,
      useTemplate,
      templateName: metadata.template_name || metadata.templateName || null,
      templateLanguage: metadata.template_language || metadata.templateLanguage || 'es_ES',
      templateParams: metadata.template_params || metadata.templateParams || null,
      templateComponents: metadata.template_components || metadata.templateComponents || null,
      clinicConfig,
    });

    const io = getIO();
    if (io) {
      const payload = {
        id: msg.id,
        conversation_id: conversation.id,
        status: msg.status,
        metadata: nextMetadata,
      };
      const room = conversation.clinic_id ? `clinic:${conversation.clinic_id}` : null;
      if (room) io.to(room).emit('message:updated', payload);
      else io.emit('message:updated', payload);
    }

    return res.json({ success: true, message: msg });
  } catch (err) {
    if (['WHATSAPP_CHANNEL_REFUSED', 'WHATSAPP_RECIPIENT_NUMBER_RESTRICTED'].includes(err.code)) return res.status(409).json({ code: err.code, error: err.code, message: err.message });
    console.error('Error sendScheduledMessageNow', err);
    return res.status(500).json({ error: 'send_now_failed', message: err.message });
  }
};

exports.retryFailedTemplate = async (req, res) => {
  try {
    const userId = req.userData?.userId, messageId = Number(req.params.messageId);
    if (!Number.isSafeInteger(messageId) || messageId <= 0 || !req.body || Object.keys(req.body).length) {
      return res.status(400).json({ error: 'message_retry_request_invalid' });
    }
    const access = await getUserClinics(userId);
    const result = await require('../services/whatsappTemplateResend.service').resend({ messageId, userId,
      authorize: async conversation => {
        if (!ensureAccess(access, conversation.clinic_id)) throw Object.assign(Error('clinic_forbidden'), { code: 'clinic_forbidden', status: 403 });
        await ensureQuickChatConversationReadAccess(userId, conversation);
        await whatsappService.assertRecipientCanReceive({ to: conversation.contact_id, clinicConfig: { clinicId: conversation.clinic_id } });
      } });
    const io = getIO(), room = `clinic:${result.conversation.clinic_id}`;
    if (io) {
      io.to(room).emit('message:updated', { id: result.original.id, conversation_id: result.conversation.id,
        status: result.original.status, metadata: result.original.metadata });
      if (!result.reused) io.to(room).emit('message:created', result.message.toJSON());
    }
    return res.json({ message: result.message, original: { id: result.original.id, metadata: result.original.metadata }, reused: result.reused });
  } catch (error) {
    const code = error?.code;
    const messages = {
      whatsapp_template_retry_not_safe: 'No se puede reenviar: falta confirmar que el envío anterior falló.',
      whatsapp_template_not_available: 'La plantilla debe estar activa y aprobada en la cuenta de WhatsApp de origen.',
      WHATSAPP_SENDER_HEALTH_BLOCKED: 'Este WhatsApp sigue bloqueado. Resuelve el problema del número antes de reenviar.',
      AUTOMATION_COMMUNICATIONS_RESTRICTED: 'Este contacto tiene una baja o una cuarentena que impide el envío.',
      WHATSAPP_CHANNEL_REFUSED: 'Este paciente ha pedido no ser notificado por WhatsApp',
      whatsapp_appointment_already_confirmed: 'La cita ya está confirmada. No se enviará otra petición de confirmación.',
    };
    if (error?.status === 403) return res.status(403).json({ error: 'conversation_forbidden' });
    const status = code && (messages[code] || /^whatsapp_|^clinic_forbidden$|^conversation_not_found$|^message_not_found$/.test(code))
      ? error.status || error.statusCode || 409 : 500;
    return res.status(status).json({ error: status === 500 ? 'whatsapp_template_retry_unavailable' : code,
      message: messages[code] || 'No se pudo reenviar. Revisa la cita, el destinatario, la plantilla y el número de origen.' });
  }
};

exports.createInternalMessage = async (req, res) => {
  const transaction = await db.sequelize.transaction();
  try {
    const userId = req.userData?.userId;
    const { clinic_id, message } = req.body;
    if (!clinic_id) {
      await transaction.rollback();
      return res.status(400).json({ error: 'clinic_id requerido' });
    }

    const { clinicIds, isAggregateAllowed } = await getUserClinics(userId);
    if (!ensureAccess({ clinicIds, isAggregateAllowed }, clinic_id)) {
      await transaction.rollback();
      return res.status(403).json({ error: 'Acceso denegado a la clínica' });
    }
    try {
      await ensureQuickChatConversationReadAccess(userId, {
        clinic_id,
        channel: 'internal',
        contact_id: 'team',
      });
    } catch (accessError) {
      await transaction.rollback();
      return sendQuickChatCategoryForbidden(res, accessError);
    }

    const conversation =
      (await Conversation.findOne({
        where: { clinic_id, channel: 'internal', contact_id: 'team' },
        transaction,
      })) ||
      (await Conversation.create(
        {
          clinic_id,
          channel: 'internal',
          contact_id: 'team',
          last_message_at: new Date(),
        },
        { transaction }
      ));

    const msg = await Message.create(
      {
        conversation_id: conversation.id,
        sender_id: userId || null,
        direction: 'outbound',
        content: message,
        message_type: 'text',
        status: 'sent',
        sent_at: new Date(),
      },
      { transaction }
    );

    conversation.last_message_at = new Date();
    await conversation.save({ transaction });

    const authoredMessage = await require('../services/conversationMessageAuthors.service').withAuthor(db, msg, transaction);
    await transaction.commit();
    const io = getIO();
    if (io) {
      const room = `clinic:${conversation.clinic_id}`;
      io.to(room).emit('message:created', {
        id: msg.id,
        conversation_id: conversation.id,
        sender_id: msg.sender_id,
        content: msg.content,
        direction: msg.direction,
        message_type: msg.message_type,
        status: msg.status,
        sent_at: msg.sent_at,
      });
    }
    return res.json({ conversation, message: authoredMessage });
  } catch (err) {
    await transaction.rollback();
    console.error('Error createInternalMessage', err);
    return res.status(500).json({ error: 'Error en chat interno' });
  }
};

exports.__testing = {
  buildQuickChatCategorySql,
  buildQuickChatCategoryWhere,
  buildConversationSearchClause,
  buildPhoneSearchCandidates,
  getQuickChatConversationCategory,
  hydrateTemplateMessagePreviews,
  resolveMessagePageRequest,
  normalizeSearchQuery,
  normalizeTextSearchValue,
};

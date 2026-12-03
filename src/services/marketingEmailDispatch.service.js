'use strict';

const crypto = require('crypto');
const { Op, QueryTypes, Validator } = require('sequelize');
const db = require('../../models');
const emailDelivery = require('./emailDelivery.service');
const emailTemplates = require('./emailTemplates.service');
const emailProvider = require('./emailProvider.service');
const marketingEmail = require('./marketingEmail.service');
const jobRequests = require('./jobRequests.service');
const { resolveLastAttendedAppointmentDate } = require('../lib/marketing-template-variables');
const publicLinks = require('../lib/marketingEmailPublicLinks');
const engagement = require('../lib/marketing-email-engagement');
const { campaignWebsiteLinks } = require('../lib/marketing-email-campaign-links');
const channelSchedules = require('../lib/marketing-channel-schedules');
const { decorateEmailWhatsappLinks } = require('./marketingEmailWhatsappAttribution.service');
const qualityPolicy = require('../lib/marketing-quality-policy');

const JOB_TYPE = 'marketing_bulk_email_dispatch';
const DEFAULT_BATCH_SIZE = Math.max(1, Number.parseInt(process.env.MARKETING_EMAIL_BATCH_SIZE || '100', 10) || 100);
const DEFAULT_BATCH_DELAY_MS = Math.max(60 * 1000, Number.parseInt(process.env.MARKETING_EMAIL_BATCH_DELAY_MS || '120000', 10) || 120000);
const EMAIL_DELIVERY_TERMINAL = new Set(['sent', 'delivered', 'bounced', 'complained', 'suppressed', 'failed', 'rejected', 'cancelled']);

function fail(code, status, message) {
  const error = new Error(message || code);
  error.code = code;
  error.status = status;
  throw error;
}

function isMarketingEmailAddress(address) {
  return Validator.isEmail(String(address || '').trim(), { allow_utf8_local_part: false });
}

// Shared purpose gate derives the recipient's clinic from persisted campaign
// records, not the caller's group sender. Lazy require avoids the existing
// bulk-sends/email service dependency cycle.
async function assertReviewAllowed(list, item, forceReview = false) {
  return require('./marketingBulkSends.service').assertReviewRequestCommunicationAllowed({
    list, item, forceReview, channel: 'email',
  });
}
async function estimateCommercialEmailRestrictions(items, clinicIds) {
  const patientIds = [...new Set(items.filter(item => item.selected && isMarketingEmailAddress(item.email))
    .map(item => Number(item.paciente_id)).filter(Boolean))];
  if (!patientIds.length) return new Set();
  const [privacy, incidents] = await Promise.all([
    require('../lib/bs-privacy-commercial-preferences').commercialRefusals({ db, clinicIds, patientIds, channel: 'email' }),
    db.PatientOperationalEvent ? db.PatientOperationalEvent.findAll({ where: { patient_id: { [Op.in]: patientIds },
      event_type: 'patient.incident.unwanted' }, attributes: ['patient_id', 'metadata'], order: [['id', 'DESC']], raw: true }) : [],
  ]);
  const blocked = new Set(privacy.patientIds);
  const seen = new Set();
  for (const event of incidents) {
    const id = Number(event.patient_id);
    if (seen.has(id)) continue;
    seen.add(id);
    if (event.metadata?.active === true) blocked.add(id);
  }
  return blocked;
}

function denyUnverifiedReviewScope(message) {
  throw Object.assign(new Error(message || 'review_communication_scope_unverified'), {
    code: 'review_communication_scope_unverified', reason: 'review_communication_scope_unverified',
    status: 403, statusCode: 403, retryable: false,
  });
}

/** Called again at the actual email transport boundary, including old queued
 * messages which predate explicit purpose metadata. This is read-only. */
async function assertEmailReviewCanDispatch(message, { recipientEmail = null, transaction = null } = {}) {
  const current = message?.id ? await db.EmailMessage.findByPk(message.id, {
    attributes: ['id', 'clinica_id', 'paciente_id', 'stream', 'template_key', 'related_type', 'related_id', 'metadata'],
    transaction,
  }) : null;
  if (!current) fail('email_outbox_no_longer_available', 409, 'El mensaje de email ya no está disponible.');
  const metadata = current.metadata && typeof current.metadata === 'object' ? current.metadata : {};
  const eligibility = require('../lib/whatsappAppointmentEligibility');
  const communication = { metadata, templateName: current.template_key };
  const explicitReview = eligibility.nonOperationalClinicCommunication(communication);
  if (explicitReview) eligibility.assertClinicNonOperationalAllowed(Number(current.clinica_id), communication);
  const relatedCampaign = ['marketing_bulk_send', 'marketing_bulk_send_test'].includes(current.related_type);
  if (current.stream === 'marketing' || relatedCampaign || explicitReview) {
    await require('./patientIncidents.service').assertCommercialAllowed({
      db, clinicId: current.clinica_id, patientId: current.paciente_id, email: recipientEmail, transaction,
    });
  }
  const checkPrivacyRefusal = async (clinicId, patientId) => {
    if (!Number(clinicId)) return;
    await require('../lib/bs-privacy-commercial-preferences').assertCommercialAllowed({ db, clinicIds: [Number(clinicId)],
      patientIds: Number(patientId) > 0 ? [Number(patientId)] : null, email: recipientEmail, channel: 'email', transaction });
  };
  if (current.stream === 'marketing' || relatedCampaign) await checkPrivacyRefusal(current.clinica_id, current.paciente_id);
  // Other domains may legitimately use a list_id; it is not campaign authority
  // without the actual marketing stream/relation. Purpose-only review emails
  // have already passed the clinic-wide gate above.
  if (!relatedCampaign && current.stream !== 'marketing') return true;
  const relatedIds = relatedCampaign ? /^(\d+):(\d+)$/.exec(String(current.related_id || '')) : null;
  const listId = Number(relatedIds?.[1] || metadata.list_id || 0);
  if (!listId) {
    if (relatedCampaign) denyUnverifiedReviewScope('El email de campaña no conserva su lista de destinatarios.');
    return true;
  }
  const itemId = Number((current.related_type === 'marketing_bulk_send' ? relatedIds?.[2] : 0) || metadata.item_id || 0);
  const list = await db.MarketingPatientList.findByPk(listId, { transaction });
  const item = itemId ? await db.MarketingPatientListItem.findOne({ where: { id: itemId, list_id: listId }, transaction }) : null;
  // A deleted campaign/recipient cannot turn an unclassifiable old outbox into
  // ordinary marketing permission, including old campaign test messages.
  if (!list || itemId && !item) denyUnverifiedReviewScope('El email de campaña no conserva su lista o destinatario verificados.');
  await checkPrivacyRefusal(item?.clinica_id || list.clinica_id, item?.paciente_id || current.paciente_id);
  const decision = await assertReviewAllowed(list, item, explicitReview);
  if (decision.review) {
    eligibility.assertClinicNonOperationalAllowed(Number(current.clinica_id), {
      metadata: { communication_purpose: 'review_request' },
    });
    if (Number(current.clinica_id) !== decision.clinicId || metadata.list_id && Number(metadata.list_id) !== listId
      || current.related_type === 'marketing_bulk_send' && metadata.item_id && Number(metadata.item_id) !== itemId) {
      denyUnverifiedReviewScope('La clínica de la solicitud de reseña no coincide con su destinatario.');
    }
  }
  return true;
}

function plain(value) {
  return value?.get ? value.get({ plain: true }) : value;
}

function scopeKeyForList(list) {
  if (list.scope_type === 'group' && list.grupo_clinica_id) return `group:${list.grupo_clinica_id}`;
  if (list.clinica_id) return `clinic:${list.clinica_id}`;
  fail('marketing_email_scope_missing', 409, 'La campaña no tiene un ámbito válido para email.');
}

async function assetsForList(list) {
  const criteria = list.criteria || {};
  const senderId = Number(list.email_sender_identity_id || criteria.email_sender_identity_id || 0);
  const templateId = Number(list.email_template_id || criteria.email_template_id || 0);
  const scopeKey = scopeKeyForList(list);
  const [sender, template] = await Promise.all([
    db.EmailSenderIdentity.findOne({ where: { id: senderId, scope_key: scopeKey }, include: [{ model: db.EmailSendingDomain, as: 'domain' }] }),
    db.MarketingEmailTemplate.findOne({ where: { id: templateId, scope_key: scopeKey, status: 'ready' } }),
  ]);
  if (!sender || sender.status !== 'active' || sender.verification_status !== 'verified'
    || sender.domain?.verification_status !== 'verified' || sender.domain?.dkim_status !== 'verified') {
    fail('marketing_email_sender_not_ready', 409, 'El remitente de email o su firma DKIM todavía no están verificados.');
  }
  if (!template) fail('marketing_email_template_not_ready', 409, 'Selecciona una plantilla de email válida.');
  return { sender, template: marketingEmail.compileStoredTemplate(template), scopeKey };
}

async function assertReady(list, { validateRecipients = false } = {}) {
  const provider = emailProvider.publicConfig();
  if (provider.enabled !== true || provider.marketingEnabled !== true
    || (provider.provider === 'ses' && (provider.brokerEnabled !== true || provider.brokerConfigured !== true))) {
    fail('marketing_email_provider_not_ready', 503, 'El proveedor de email comercial todavía no está operativo.');
  }
  const assets = await assetsForList(list);
  const itemWhere = { list_id: list.id, status: 'ready', selected: true, email: { [Op.ne]: null } };
  const eligible = await db.MarketingPatientListItem.count({
    where: itemWhere,
  });
  if (!eligible) fail('marketing_email_no_recipients', 409, 'No hay destinatarios con email válido en esta campaña.');
  if (validateRecipients) {
    const rows = await db.MarketingPatientListItem.findAll({ where: itemWhere, order: [['id', 'ASC']] });
    const clinics = new Map();
    const missingCounts = new Map();
    for (const item of rows) {
      if (list.scope_type === 'group' && !item.clinica_id) {
        fail('marketing_email_recipient_clinic_missing', 409, 'Hay contactos sin una clínica asignada dentro del grupo.');
      }
      const clinicId = Number(item.clinica_id || list.clinica_id || 0);
      if (!clinics.has(clinicId)) clinics.set(clinicId, clinicId ? await db.Clinica.findByPk(clinicId) : null);
      const context = { ...templateContext({ list, item, clinic: clinics.get(clinicId) }), ...publicLinks.systemVariables() };
      const missing = emailTemplates.missingTemplateVariables(
        context,
        campaignSubject(list, assets.template),
        campaignPreheader(list, assets.template),
        assets.template.rendered_html,
        assets.template.rendered_text
      );
      for (const variable of missing) missingCounts.set(variable, (missingCounts.get(variable) || 0) + 1);
    }
    if (missingCounts.size) {
      const details = [...missingCounts.entries()].map(([variable, count]) => ({ variable, count }));
      const error = new Error(`Faltan datos para completar ${details.length} variable(s) de la plantilla de email.`);
      error.code = 'marketing_email_template_variables_missing';
      error.status = 409;
      error.details = { missing_variables: details };
      throw error;
    }
  }
  return { ...assets, eligible };
}

function emailStatus(item) {
  const value = plain(item)?.channel_status;
  return value && typeof value === 'object' ? value.email || {} : {};
}

function emailPending(item) {
  const status = String(emailStatus(item).status || 'pending').toLowerCase();
  return !['queued', 'sending', 'accepted', ...EMAIL_DELIVERY_TERMINAL].includes(status);
}

function emailDeliveryPending(item) {
  const status = String(emailStatus(item).status || 'pending').toLowerCase();
  return !EMAIL_DELIVERY_TERMINAL.has(status);
}

async function readEmailAudienceCounts(list) {
  const [counts] = await db.sequelize.query(`
    SELECT COUNT(*) AS total_to_send,
      SUM(status IN ('accepted', 'sent', 'delivered', 'bounced', 'complained') OR sent_at IS NOT NULL OR delivered_at IS NOT NULL) AS sent,
      SUM(status = 'delivered' OR delivered_at IS NOT NULL) AS delivered,
      SUM(status IN ('bounced', 'complained', 'failed', 'rejected', 'cancelled')) AS failed,
      SUM(status = 'suppressed') AS excluded,
      SUM(status IN ('', 'null', 'pending', 'ready', 'queued', 'sending') AND sent_at IS NULL AND delivered_at IS NULL) AS pending_send,
      SUM(status IN ('accepted', 'sent') AND delivered_at IS NULL) AS awaiting_delivery,
      SUM(status = 'bounced') AS bounced,
      SUM(status = 'rejected') AS rejected,
      SUM(status = 'complained') AS complained
    FROM (
      SELECT COALESCE(m.status, LOWER(JSON_UNQUOTE(JSON_EXTRACT(i.channel_status, '$.email.status'))), '') AS status,
        COALESCE(m.sent_at, NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(i.channel_status, '$.email.sent_at')), 'null'), '')) AS sent_at,
        COALESCE(m.delivered_at, NULLIF(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(i.channel_status, '$.email.delivered_at')), 'null'), '')) AS delivered_at
      FROM MarketingPatientListItems i
      LEFT JOIN EmailMessages m ON m.id = i.email_message_id AND m.related_type = 'marketing_bulk_send'
        AND m.related_id = CONCAT(i.list_id, ':', i.id) AND m.stream = 'marketing'
      WHERE i.list_id = :listId AND i.selected = 1 AND i.status = 'ready' AND i.email IS NOT NULL
    ) AS recipients
  `, { replacements: { listId: list.id }, type: QueryTypes.SELECT });
  return Object.fromEntries(Object.entries(counts || {}).map(([key, value]) => [key, Number(value || 0)]));
}

async function readEmailQualityCounts(list) {
  const [counts] = await db.sequelize.query(`
    SELECT COUNT(m.sent_at) AS sent,
      SUM(m.sent_at IS NOT NULL AND EXISTS (
        SELECT 1 FROM MarketingEmailUnsubscribes u WHERE u.list_id = i.list_id AND u.item_id = i.id
          AND u.scope_key = :scopeKey AND u.status = 'unsubscribed'
      )) AS opt_out,
      SUM(m.status IN ('queued', 'sending') AND m.sent_at IS NULL) AS in_flight
    FROM MarketingPatientListItems i
    JOIN EmailMessages m ON m.id = i.email_message_id AND m.related_type = 'marketing_bulk_send'
      AND m.related_id = CONCAT(i.list_id, ':', i.id) AND m.stream = 'marketing'
    WHERE i.list_id = :listId
  `, { replacements: { listId: list.id, scopeKey: scopeKeyForList(list) }, type: QueryTypes.SELECT });
  return { sent: Number(counts?.sent || 0), optOut: Number(counts?.opt_out || 0), inFlight: Number(counts?.in_flight || 0) };
}

function emailQualityDispatch(list) {
  const dispatch = list.email_dispatch || {};
  return { ...dispatch, started_at: dispatch.started_at || dispatch.queued_at,
    template_snapshot: { id: list.criteria?.email_template_id },
    sender_snapshot: { asset_id: list.criteria?.email_sender_identity_id } };
}

async function pauseEmailOnQuality(listId, jobId, decision, counts, policy) {
  return db.sequelize.transaction(async transaction => {
    const list = await db.MarketingPatientList.findByPk(listId, { transaction, lock: transaction.LOCK.UPDATE });
    const dispatch = list?.email_dispatch;
    if (!dispatch || !['queued', 'scheduled', 'waiting_next_batch', 'sending'].includes(dispatch.status)
      || dispatch.cancel_requested || (jobId && Number(dispatch.job_id) !== Number(jobId))) return false;
    const snapshot = { sent: counts.sent, opt_out_rate: counts.sent ? counts.optOut / counts.sent : 0 };
    const channels = list.criteria?.channels || [list.action_mode || list.channel || 'email'];
    const status = channelSchedules.campaignStatus(list, { email: 'paused' }, channels.includes('whatsapp') ? list.status : 'paused');
    await list.update({ status, email_dispatch: { ...dispatch, status: 'paused', paused_reason: decision.reason,
      next_allowed_at: null, paused_at: new Date().toISOString(), requires_admin_review: true, quality_warning: null,
      quality_exception: null, quality_snapshot: snapshot, max_opt_out_rate: policy.max_opt_out_rate } }, { transaction });
    await db.MarketingPatientContactEvent.create({ list_id: list.id, channel: 'email',
      event_type: 'mass_campaign_email_paused_quality', payload: { reason: decision.reason, ...snapshot }, occurred_at: new Date(),
    }, { transaction });
    return true;
  });
}

async function getEmailDispatchProgress(list) {
  const { total_to_send: total = 0, sent = 0, delivered = 0, failed = 0, excluded = 0, pending_send = 0 } = await readEmailAudienceCounts(list);
  return {
    ...list.email_dispatch,
    channel: 'email',
    total_to_send: total,
    sent,
    delivered,
    failed,
    excluded,
    pending_send,
    progress_percent: total ? Math.round(sent / total * 100) : 0,
  };
}

async function getEmailQueueProgress(lists) {
  const ids = lists.filter(list => list.email_dispatch?.status).map(list => Number(list.id));
  if (!ids.length) return new Map();
  const rows = await db.sequelize.query(`
    SELECT list_id, COUNT(*) AS total_to_send,
      SUM(status IN ('accepted','sent','delivered','bounced','complained') OR was_sent OR was_delivered) AS sent,
      SUM(status = 'delivered' OR was_delivered) AS delivered,
      SUM(status IN ('bounced','complained','failed','rejected','cancelled')) AS failed,
      SUM(status = 'suppressed') AS excluded,
      SUM(status IN ('','null','pending','ready','queued','sending') AND NOT was_sent AND NOT was_delivered) AS pending_send,
      SUM(tracked_delivery) AS tracked_delivered,
      SUM(tracked_delivery AND EXISTS (
        SELECT 1 FROM EmailProviderEvents e WHERE e.email_message_id = recipients.message_id AND e.event_type = 'open'
      )) AS opened_unique
    FROM (
      SELECT i.list_id, m.id AS message_id,
        COALESCE(m.status, LOWER(JSON_UNQUOTE(JSON_EXTRACT(i.channel_status, '$.email.status'))), '') AS status,
        (m.sent_at IS NOT NULL OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(i.channel_status, '$.email.sent_at')), '') NOT IN ('','null')) AS was_sent,
        (m.delivered_at IS NOT NULL OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(i.channel_status, '$.email.delivered_at')), '') NOT IN ('','null')) AS was_delivered,
        (m.delivered_at IS NOT NULL AND JSON_UNQUOTE(JSON_EXTRACT(m.metadata, '$.email_engagement')) = :version) AS tracked_delivery
      FROM MarketingPatientListItems i
      LEFT JOIN EmailMessages m ON m.id = i.email_message_id AND m.related_type = 'marketing_bulk_send'
        AND m.related_id = CONCAT(i.list_id, ':', i.id) AND m.stream = 'marketing'
      WHERE i.list_id IN (:ids) AND i.selected = 1 AND i.status = 'ready' AND i.email IS NOT NULL
    ) recipients GROUP BY list_id
  `, { replacements: { ids, version: engagement.VERSION }, type: QueryTypes.SELECT });
  return new Map(rows.map(({ list_id, ...counts }) => [Number(list_id),
    Object.fromEntries(Object.entries(counts).map(([field, value]) => [field, Number(value || 0)]))]));
}

async function getEmailCampaignReport(list) {
  const [[coverage], [unsubscribes], audience] = await Promise.all([
    db.sequelize.query(`
      SELECT COUNT(*) AS tracked_sent, SUM(m.delivered_at IS NOT NULL) AS tracked_delivered,
        SUM(m.delivered_at IS NOT NULL AND EXISTS (
          SELECT 1 FROM EmailProviderEvents e WHERE e.email_message_id = m.id AND e.event_type = 'open'
        )) AS opened_unique,
        SUM(EXISTS (
          SELECT 1 FROM EmailProviderEvents e WHERE e.email_message_id = m.id AND e.event_type = 'click'
        )) AS clicked_unique
      FROM MarketingPatientListItems i
      JOIN EmailMessages m ON m.id = i.email_message_id AND m.related_type = 'marketing_bulk_send'
        AND m.related_id = CONCAT(i.list_id, ':', i.id) AND m.stream = 'marketing'
      WHERE i.list_id = :listId AND m.sent_at IS NOT NULL
        AND JSON_UNQUOTE(JSON_EXTRACT(m.metadata, '$.email_engagement')) = :version
    `, { replacements: { listId: list.id, version: engagement.VERSION }, type: QueryTypes.SELECT }),
    db.sequelize.query(`
      SELECT COUNT(DISTINCT i.id) AS total
      FROM MarketingPatientListItems i
      JOIN MarketingEmailUnsubscribes u ON u.list_id = i.list_id AND u.item_id = i.id
        AND u.scope_key = :scopeKey
      WHERE i.list_id = :listId AND i.opt_out_at IS NOT NULL AND u.status = 'unsubscribed'
    `, { replacements: { listId: list.id, scopeKey: scopeKeyForList(list) }, type: QueryTypes.SELECT }),
    readEmailAudienceCounts(list),
  ]);
  const tracking = {
    available: Number(coverage?.tracked_sent || 0) > 0,
    tracked_sent: Number(coverage?.tracked_sent || 0),
    tracked_delivered: Number(coverage?.tracked_delivered || 0),
    opened_unique: Number(coverage?.opened_unique || 0),
    clicked_unique: Number(coverage?.clicked_unique || 0),
  };
  const links = tracking.available ? await db.sequelize.query(`
    SELECT JSON_UNQUOTE(JSON_EXTRACT(e.payload_summary, '$.click_url')) AS url,
      COUNT(*) AS clicks, COUNT(DISTINCT m.id) AS unique_clicks
    FROM MarketingPatientListItems i
    JOIN EmailMessages m ON m.id = i.email_message_id AND m.related_type = 'marketing_bulk_send'
      AND m.related_id = CONCAT(i.list_id, ':', i.id) AND m.stream = 'marketing'
    JOIN EmailProviderEvents e ON e.email_message_id = m.id AND e.event_type = 'click'
    WHERE i.list_id = :listId AND m.sent_at IS NOT NULL
      AND JSON_UNQUOTE(JSON_EXTRACT(m.metadata, '$.email_engagement')) = :version
      AND JSON_EXTRACT(e.payload_summary, '$.click_url') IS NOT NULL
    GROUP BY url
    ORDER BY clicks DESC, unique_clicks DESC, url ASC
    LIMIT 50
  `, { replacements: { listId: list.id, version: engagement.VERSION }, type: QueryTypes.SELECT }) : [];
  const { total_to_send: total, ...counts } = audience;
  return {
    totals: { ...counts, total, unsubscribed: Number(unsubscribes?.total || 0) },
    tracking,
    links: links.map(({ url, clicks, unique_clicks }) => ({ url, clicks: Number(clicks), unique_clicks: Number(unique_clicks) })),
  };
}

async function getEmailRecipientStates(listId, rows) {
  const ids = [...new Set(rows.map(row => Number(row.email_message_id)).filter(id => Number.isSafeInteger(id) && id > 0))];
  if (!ids.length) return new Map();
  const messages = await db.EmailMessage.findAll({
    where: { id: { [Op.in]: ids }, stream: 'marketing', related_type: 'marketing_bulk_send' },
    attributes: ['id', 'related_id', 'status', 'sent_at', 'delivered_at', 'bounced_at', 'complained_at', 'rejected_at', 'last_error_code'],
    raw: true,
  });
  const byId = new Map(messages.map(row => [Number(row.id), row]));
  const states = new Map();
  for (const item of rows) {
    const message = byId.get(Number(item.email_message_id));
    if (!message || message.related_id !== `${listId}:${item.id}`) continue;
    const existing = emailStatus(item);
    states.set(Number(item.id), {
      ...existing,
      status: message.status,
      sent_at: message.sent_at || existing.sent_at || null,
      delivered_at: message.delivered_at || existing.delivered_at || null,
      failed_at: message.bounced_at || message.complained_at || message.rejected_at || existing.failed_at || null,
      error_code: message.last_error_code || null,
    });
  }
  return states;
}

function mergeEmailStatus(item, patch) {
  const current = plain(item)?.channel_status;
  return { ...(current && typeof current === 'object' ? current : {}), email: { ...emailStatus(item), ...patch } };
}

async function cancelPendingJob(dispatch, reason) {
  if (!dispatch?.job_id || !db.JobRequest) return false;
  const [count] = await db.JobRequest.update({
    status: 'cancelled',
    next_run_at: null,
    error_message: reason,
  }, {
    where: {
      id: dispatch.job_id,
      status: { [Op.in]: ['pending', 'queued', 'waiting'] },
    },
  });
  return Number(count || 0) > 0;
}

async function setDispatchState(list, status, patch = {}) {
  const current = list.email_dispatch || {};
  const next = { ...current, ...patch, status };
  await list.update({ email_dispatch: next });
  return next;
}

async function cancelDispatch(list, { userId = null, reason = 'Cancelado por el usuario' } = {}) {
  const current = list.email_dispatch || {};
  if (!current.status || ['completed', 'cancelled'].includes(String(current.status))) return current;
  await cancelPendingJob(current, reason);
  return setDispatchState(list, 'cancelled', {
    cancel_requested: true,
    next_allowed_at: null,
    cancelled_at: new Date().toISOString(),
    cancelled_by: userId,
    cancel_reason: reason,
  });
}

async function pauseDispatch(list, { userId = null, reason = 'paused_by_user' } = {}) {
  const current = list.email_dispatch || {};
  if (!current.status || ['completed', 'cancelled', 'paused'].includes(String(current.status))) return current;
  await cancelPendingJob(current, 'Cola de email pausada manualmente');
  return setDispatchState(list, 'paused', {
    cancel_requested: false,
    next_allowed_at: null,
    paused_at: new Date().toISOString(),
    paused_by: userId,
    paused_reason: reason,
  });
}

async function resumeDispatch(list, { userId = null, canReviewQuality = false } = {}) {
  const current = list.email_dispatch || {};
  if (!['paused', 'cancelled', 'failed'].includes(String(current.status || ''))) return current;
  if (current.requires_admin_review) {
    if (!canReviewQuality || !Number(userId)) fail('email_quality_requires_admin', 403, 'Un administrador debe revisar las bajas antes de reanudar el email.');
    const result = await db.sequelize.transaction(async transaction => {
      const fresh = await db.MarketingPatientList.findByPk(list.id, { transaction, lock: transaction.LOCK.UPDATE });
      if (fresh?.email_dispatch?.status !== 'paused' || !fresh.email_dispatch.requires_admin_review) {
        return { dispatch: fresh?.email_dispatch || current, resumed: false };
      }
      const exception = qualityPolicy.approval(fresh, emailQualityDispatch(fresh), userId);
      if (!exception) fail('email_quality_snapshot_missing', 409, 'No se pudo verificar el motivo de la pausa.');
      const dispatch = await enqueueDispatch(fresh, { userId, resume: true, transaction, exception });
      return { dispatch, resumed: true };
    });
    await list.reload();
    if (result.resumed && result.dispatch.status === 'queued') await triggerEmailJob(result.dispatch.job_id);
    return result.dispatch;
  }
  await setDispatchState(list, 'ready', {
    cancel_requested: false,
    paused_reason: null,
    requires_admin_review: false,
    quality_warning: null,
    started_at: current.started_at || current.queued_at,
    next_allowed_at: null,
    resumed_at: new Date().toISOString(),
    resumed_by: userId,
    job_id: null,
  });
  await list.reload();
  return enqueueDispatch(list, { userId, resume: true });
}

async function triggerEmailJob(jobId) {
  try { await require('./jobScheduler.service').triggerImmediate(jobId); } catch (_) { /* scheduler polling remains the owner */ }
}

async function enqueueDispatch(list, { userId = null, scheduledAt = undefined, resume = false, transaction = null, exception = null } = {}) {
  const current = list.email_dispatch || {};
  if (['queued', 'sending', 'waiting_next_batch', 'scheduled'].includes(String(current.status || ''))) {
    return current;
  }
  if (scheduledAt === undefined) {
    const channels = Array.isArray(list.criteria?.channels) ? list.criteria.channels : ['email'];
    scheduledAt = channelSchedules.scheduledAtFor(channelSchedules.resolveSchedules(list.criteria || {}, {}, channels), 'email', { resume });
  }
  const nextRunAt = scheduledAt && new Date(scheduledAt).getTime() > Date.now() ? new Date(scheduledAt) : null;
  const job = await jobRequests.enqueueJobRequest({
    type: JOB_TYPE,
    payload: { list_id: list.id },
    priority: 'normal',
    status: nextRunAt ? 'waiting' : 'pending',
    origin: 'marketing_bulk_email',
    requestedBy: userId,
    maxAttempts: 1,
    nextRunAt,
  }, { transaction });
  const dispatch = {
    status: nextRunAt ? 'scheduled' : 'queued',
    job_id: job.id,
    batch_size: Number(current.batch_size || DEFAULT_BATCH_SIZE),
    delay_ms: Number(current.delay_ms || DEFAULT_BATCH_DELAY_MS),
    queued_at: new Date().toISOString(),
    started_at: current.started_at || current.queued_at || new Date().toISOString(),
    quality_exception: exception || current.quality_exception || null,
    ...(resume ? { resumed_at: new Date().toISOString(), resumed_by: userId } : {}),
    next_allowed_at: nextRunAt?.toISOString() || null,
    cancel_requested: false,
  };
  await list.update({ email_dispatch: dispatch }, { transaction });
  await db.MarketingPatientContactEvent.create({
    list_id: list.id,
    event_type: 'mass_campaign_email_dispatch_queued',
    channel: 'email',
    payload: { job_id: job.id, scheduled_at: nextRunAt?.toISOString() || null,
      ...(exception ? { reviewed_by: userId, baseline_sent: exception.baseline_sent, baseline_opt_out: exception.baseline_opt_out } : {}) },
    occurred_at: new Date(),
  }, { transaction });
  if (!nextRunAt && !transaction) await triggerEmailJob(job.id);
  return dispatch;
}

function clinicName(clinic) {
  return String(clinic?.nombre_clinica || clinic?.nombre || 'tu clínica').trim();
}

function templateContext({ list, item, clinic }) {
  const value = plain(item);
  const fields = value.custom_fields && typeof value.custom_fields === 'object' ? value.custom_fields : {};
  const fullName = (typeof fields.nombre_completo === 'string' && fields.nombre_completo.trim()) || String(value.name || '').trim();
  const nameParts = fullName.split(/\s+/).filter(Boolean);
  const firstName = (typeof fields.nombre === 'string' && fields.nombre.trim()) || nameParts[0] || '';
  const storedSurname = fields.apellido ?? fields.apellidos;
  const surname = typeof storedSurname === 'string' ? storedSurname.trim() : nameParts.slice(1).join(' ');
  const resolvedClinicName = clinicName(clinic);
  const reviewSenderName = String(
    list?.criteria?.review_sender_name
    || list?.criteria?.firma_resenas
    || ''
  ).trim();
  return {
    ...fields,
    nombre: firstName || 'Hola',
    nombre_paciente: firstName || 'Hola',
    apellido: surname,
    nombre_completo: fullName === firstName && surname ? `${firstName} ${surname}`.trim() : fullName,
    email: value.email,
    telefono: value.phone || '',
    clinica: resolvedClinicName,
    nombre_clinica: resolvedClinicName,
    firma_resenas: reviewSenderName,
    fecha_ultima_cita_asistida: resolveLastAttendedAppointmentDate(value),
  };
}

function campaignSubject(list, template) {
  return String(list.criteria?.email_subject || template.subject || '').trim();
}

function campaignPreheader(list, template) {
  return String(list.criteria?.email_preheader ?? template.preheader ?? '').trim();
}

function assertTemplateVariables(template, variables, list) {
  const missing = emailTemplates.missingTemplateVariables(
    { ...variables, ...publicLinks.systemVariables() },
    campaignSubject(list, template),
    campaignPreheader(list, template),
    template.rendered_html,
    template.rendered_text
  );
  if (!missing.length) return;
  const error = new Error(`Faltan datos para completar la plantilla de email: ${missing.join(', ')}.`);
  error.code = 'marketing_email_template_variables_missing';
  error.status = 409;
  error.details = { missing_variables: missing.map(variable => ({ variable, count: 1 })) };
  throw error;
}

function composeCampaignContext({ list, item, clinic, template, links = publicLinks.PREVIEW_LINKS }) {
  const variables = { ...templateContext({ list, item, clinic }), ...publicLinks.systemVariables(links) };
  assertTemplateVariables(template, variables, list);
  return {
    composer_version: 2,
    subject: emailTemplates.assertSafeSubject(emailTemplates.replaceVars(campaignSubject(list, template), variables)),
    preheader: emailTemplates.replaceVars(campaignPreheader(list, template), variables),
    body_html: emailTemplates.replaceVars(template.rendered_html, variables, { html: true }),
    body_text: emailTemplates.replaceVars(template.rendered_text, variables),
    ...links,
    show_clinicaclick_branding: template.design?.show_clinicaclick_branding !== false,
  };
}

function prepareMessageContext({ list, item, clinic, template, scopeKey, unsubscribeUrl, trackedLinks, campaignSites = [], attributeWhatsapp = false }) {
  return async ({ publicId, recipientHash, transaction }) => {
    const links = publicLinks.messageLinks({ publicId, recipientHash, scopeKey, unsubscribeUrl });
    const context = composeCampaignContext({ list, item, clinic, template, links });
    const website = campaignWebsiteLinks({ html: context.body_html, text: context.body_text }, {
      sites: campaignSites, campaignId: Number(list.id), campaignName: list.criteria?.campaign_name || list.name,
    });
    context.body_html = website.html;
    context.body_text = website.text;
    if (attributeWhatsapp) {
      const body = await decorateEmailWhatsappLinks({ db, body: { html: context.body_html, text: context.body_text },
        list, clinic, transaction });
      context.body_html = body.html;
      context.body_text = body.text;
    }
    const rendered = emailTemplates.renderMarketingCampaign(context);
    if (trackedLinks) {
      rendered.html = engagement.tagLinks(rendered.html, trackedLinks, [
        links.unsubscribe_url, links.browser_view_url, links.preferences_url,
      ], website.originals);
    }
    const group = scopeKey.startsWith('group:')
      ? await db.GrupoClinica.findByPk(Number(scopeKey.slice(6)), { transaction, attributes: ['nombre_grupo'] }) : null;
    const scopeLabel = group ? `Grupo ${group.nombre_grupo}` : (scopeKey.startsWith('group:') ? 'el grupo de clínicas' : clinicName(clinic));
    return {
      composer_version: 2,
      unsubscribe_url: links.unsubscribe_url,
      browser_view_url: links.browser_view_url,
      preferences_url: links.preferences_url,
      marketing_email_snapshot: publicLinks.sealSnapshot({ publicId, recipientHash, scopeKey, scopeLabel, expiresAt: links.expires_at, rendered }),
    };
  };
}

async function queueItem({ list, item, sender, template, scopeKey, loadCampaignSites }) {
  const reviewScope = await assertReviewAllowed(list, item);
  if (list.scope_type === 'group' && !item.clinica_id) {
    fail('marketing_email_recipient_clinic_missing', 409, 'El contacto no está asignado a una clínica del grupo.');
  }
  if (!isMarketingEmailAddress(item.email)) {
    await item.update({ channel_status: mergeEmailStatus(item, { status: 'suppressed', error_code: 'email_recipient_invalid' }) });
    return { skipped: true };
  }
  const recipientEmail = emailDelivery.normalizeEmail(item.email);
  const suppression = await emailDelivery.findActiveSuppression({
    emailHash: emailDelivery.hashEmail(recipientEmail),
    stream: 'marketing',
    clinicaId: item.clinica_id || list.clinica_id,
    groupId: list.grupo_clinica_id,
  });
  if (suppression) {
    await item.update({ channel_status: mergeEmailStatus(item, {
      status: 'suppressed',
      error_code: 'email_recipient_suppressed',
      ...(suppression.reason === 'bounce' ? { suppression_reason: 'bounce' } : {}),
    }) });
    return { skipped: true };
  }
  const unsubscribeUrl = await marketingEmail.issueUnsubscribe({
    scopeKey,
    clinicaId: item.clinica_id || list.clinica_id,
    groupId: list.grupo_clinica_id,
    listId: list.id,
    itemId: item.id,
    recipientEmail,
  });
  const clinic = item.clinica_id ? await db.Clinica.findByPk(item.clinica_id) : (list.clinica_id ? await db.Clinica.findByPk(list.clinica_id) : null);
  const variables = templateContext({ list, item, clinic });
  assertTemplateVariables(template, variables, list);
  const providerConfig = emailProvider.getConfig();
  const configurationSet = !reviewScope.review && providerConfig.provider === 'ses' && engagement.settings(
    emailProvider.mapStreamToConfigurationSet('marketing', providerConfig), process.env, list
  );
  const trackedLinks = configurationSet ? engagement.staticLinks(template.rendered_html) : null;
  const campaignSites = reviewScope.review ? [] : [...await loadCampaignSites(clinic), clinic?.url_web];
  const result = await emailDelivery.queueEmail({
    stream: 'marketing',
    templateKey: 'marketing.campaign',
    templateVersion: String(template.version || 1),
    configurationSet: configurationSet || undefined,
    subjectKey: `marketing.template.${template.id}`,
    recipientEmail,
    recipientKind: 'marketing_contact',
    clinicaId: item.clinica_id || list.clinica_id,
    pacienteId: item.paciente_id,
    relatedType: 'marketing_bulk_send',
    relatedId: `${list.id}:${item.id}`,
    dedupeKey: `marketing-email:${list.id}:${item.id}:${template.id}:${template.version}`,
    priority: 'normal',
    origin: 'marketing_bulk_email',
    fromEmail: `${sender.display_name} <${sender.email}>`,
    replyTo: sender.reply_to || sender.email,
    groupId: list.grupo_clinica_id || null,
    marketingConsent: true,
    templateContext: composeCampaignContext({ list, item, clinic, template, links: { ...publicLinks.PREVIEW_LINKS, unsubscribe_url: unsubscribeUrl } }),
    metadata: {
      ...(reviewScope.review ? { communication_purpose: 'review_request' } : {}),
      list_id: list.id,
      item_id: item.id,
      grupo_clinica_id: list.grupo_clinica_id || null,
      email_template_id: template.id,
      sender_identity_id: sender.id,
      contains_clinical_data: false,
      ...(trackedLinks ? {
        email_engagement: engagement.VERSION,
        engagement_links: Object.fromEntries([...trackedLinks.values()].map(({ id, url }) => [id, url])),
      } : {}),
    },
  }, { prepareTemplateContext: prepareMessageContext({
    list, item, clinic, template, scopeKey, unsubscribeUrl, trackedLinks,
    campaignSites, attributeWhatsapp: !reviewScope.review,
  }) });
  await item.update({
    email_message_id: result.emailMessage.id,
    channel_status: mergeEmailStatus(item, { status: 'queued', email_message_id: result.emailMessage.id, queued_at: new Date().toISOString() }),
  });
  return result;
}

async function runDispatchJob(payload = {}, jobRequest = null) {
  const listId = Number(payload.list_id || 0);
  if (!listId) throw new Error('marketing_bulk_email_dispatch requires payload.list_id');
  const list = await db.MarketingPatientList.findByPk(listId);
  if (!list || list.status === 'archived') return { status: 'completed', result: { skipped: true, reason: 'campaign_unavailable' } };
  const dispatch = list.email_dispatch || {};
  if (dispatch.cancel_requested === true || ['paused', 'cancelled'].includes(dispatch.status)
    || (jobRequest?.id && Number(dispatch.job_id) !== Number(jobRequest.id))) {
    return { status: 'completed', result: { list_id: list.id, interrupted: dispatch.status } };
  }
  const { sender, template, scopeKey } = await assertReady(list);
  const rows = await db.MarketingPatientListItem.findAll({
    where: { list_id: list.id, status: 'ready', selected: true, email: { [Op.ne]: null } },
    order: [['id', 'ASC']],
  });
  const pending = rows.filter(emailPending);
  if (!pending.length) {
    await list.reload();
    const latestDispatch = list.email_dispatch || {};
    if (latestDispatch.cancel_requested === true || ['paused', 'cancelled'].includes(String(latestDispatch.status || ''))) {
      return { status: 'completed', result: { list_id: list.id, interrupted: latestDispatch.status } };
    }
    const channels = Array.isArray(list.criteria?.channels) ? list.criteria.channels : [];
    const awaitingDelivery = rows.some(emailDeliveryPending);
    const completedAt = new Date();
    await list.update({
      status: channelSchedules.campaignStatus(list, { email: awaitingDelivery ? 'awaiting_delivery' : 'completed' }, channels.length === 1 && channels[0] === 'email' ? (awaitingDelivery ? 'sending' : 'completed') : list.status),
      ...(!awaitingDelivery ? { last_sent_at: completedAt } : {}),
      email_dispatch: {
        ...latestDispatch,
        status: awaitingDelivery ? 'awaiting_delivery' : 'completed',
        ...(!awaitingDelivery ? { completed_at: completedAt.toISOString() } : {}),
        next_allowed_at: null,
      },
    });
    return { status: 'completed', result: { completed: !awaitingDelivery, awaiting_delivery: awaitingDelivery, list_id: list.id } };
  }
  const batchSize = Math.max(1, Number(dispatch.batch_size || DEFAULT_BATCH_SIZE));
  const { channels: { email: policy } } = await require('./whatsappQueueQuality.service').current().read();
  const counts = await readEmailQualityCounts(list);
  const quality = qualityPolicy.evaluate({ list, dispatch: emailQualityDispatch(list), ...counts, batchSize,
    maxOptOutRate: policy.max_opt_out_rate, earlyWindow: policy.early_window, earlyLimit: policy.early_limit });
  if (quality.paused) {
    const paused = await pauseEmailOnQuality(list.id, jobRequest?.id, quality, counts, policy);
    return { status: 'completed', result: { list_id: list.id, paused, reason: quality.reason } };
  }
  const sampleRoom = quality.initial_remaining ? Math.max(0, quality.initial_remaining - counts.inFlight) : Infinity;
  if (!sampleRoom) {
    const next = new Date(Date.now() + Math.max(60 * 1000, Number(dispatch.delay_ms || DEFAULT_BATCH_DELAY_MS)));
    return { status: 'waiting', nextRunAt: next, nextAllowedAt: next, result: { list_id: list.id, waiting_for_initial_sample: true } };
  }
  const batch = pending.slice(0, Math.min(batchSize, sampleRoom));
  await list.reload();
  const beforeBatch = list.email_dispatch || {};
  if (beforeBatch.cancel_requested || ['paused', 'cancelled'].includes(beforeBatch.status)
    || (jobRequest?.id && Number(beforeBatch.job_id) !== Number(jobRequest.id))) {
    return { status: 'completed', result: { list_id: list.id, interrupted: beforeBatch.status } };
  }
  await list.update({ email_dispatch: { ...beforeBatch, status: 'sending', job_id: jobRequest?.id || beforeBatch.job_id,
    quality_warning: quality.warning } });
  const sitesByGroup = new Map();
  async function loadCampaignSites(clinic) {
    const groupId = list.grupo_clinica_id || clinic?.grupoClinicaId;
    if (!groupId) return [];
    if (!sitesByGroup.has(groupId)) {
      const clinics = await db.Clinica.findAll({ where: { grupoClinicaId: groupId, estado_clinica: true },
        attributes: ['url_web'], raw: true });
      sitesByGroup.set(groupId, clinics.map(row => row.url_web).filter(Boolean));
    }
    return sitesByGroup.get(groupId);
  }
  let queued = 0;
  let suppressed = 0;
  let failed = 0;
  for (const item of batch) {
    await list.reload();
    const liveDispatch = list.email_dispatch || {};
    if (liveDispatch.cancel_requested === true || ['paused', 'cancelled'].includes(String(liveDispatch.status || ''))) break;
    try {
      const result = await queueItem({ list, item, sender, template, scopeKey, loadCampaignSites });
      if (result.skipped) suppressed += 1;
      else queued += 1;
    } catch (error) {
      failed += 1;
      await item.update({ channel_status: mergeEmailStatus(item, { status: 'failed', error_code: error.code || 'email_queue_failed', failed_at: new Date().toISOString() }) });
    }
  }
  await db.MarketingPatientContactEvent.create({
    list_id: list.id,
    event_type: 'mass_campaign_email_batch_processed',
    channel: 'email',
    payload: { attempted: batch.length, queued, suppressed, failed },
    occurred_at: new Date(),
  });
  const remainingRows = await db.MarketingPatientListItem.findAll({
    where: { list_id: list.id, status: 'ready', selected: true, email: { [Op.ne]: null } },
    attributes: ['id', 'channel_status'],
  });
  const remaining = remainingRows.filter(emailPending).length;
  await list.reload();
  const liveDispatch = list.email_dispatch || {};
  if (liveDispatch.cancel_requested === true || ['paused', 'cancelled'].includes(String(liveDispatch.status || ''))) {
    return { status: 'completed', result: { list_id: list.id, queued, failed, remaining, interrupted: liveDispatch.status } };
  }
  if (!remaining) {
    const channels = Array.isArray(list.criteria?.channels) ? list.criteria.channels : [];
    const awaitingDelivery = remainingRows.some(emailDeliveryPending);
    const completedAt = new Date();
    await list.update({
      status: channelSchedules.campaignStatus(list, { email: awaitingDelivery ? 'awaiting_delivery' : 'completed' }, channels.length === 1 && channels[0] === 'email' ? (awaitingDelivery ? 'sending' : 'completed') : list.status),
      ...(!awaitingDelivery ? { last_sent_at: completedAt } : {}),
      email_dispatch: {
        ...liveDispatch,
        status: awaitingDelivery ? 'awaiting_delivery' : 'completed',
        ...(!awaitingDelivery ? { completed_at: completedAt.toISOString() } : {}),
        next_allowed_at: null,
      },
    });
    return { status: 'completed', result: { completed: !awaitingDelivery, awaiting_delivery: awaitingDelivery, list_id: list.id, queued, failed } };
  }
  const next = new Date(Date.now() + Math.max(60 * 1000, Number(dispatch.delay_ms || DEFAULT_BATCH_DELAY_MS)));
  await list.update({ email_dispatch: { ...liveDispatch, status: 'waiting_next_batch', next_allowed_at: next.toISOString() } });
  return { status: 'waiting', nextRunAt: next, nextAllowedAt: next, result: { list_id: list.id, queued, failed, remaining } };
}

function testConfiguration(list, body) {
  const stored = plain(list);
  const draft = { ...stored, criteria: { ...(stored.criteria || {}) } };
  for (const key of ['email_template_id', 'email_sender_identity_id']) {
    if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
    const id = Number(body[key]);
    if (!Number.isSafeInteger(id) || id <= 0 || !/^\d+$/.test(String(body[key]))) {
      fail('marketing_email_test_asset_invalid', 400, 'Selecciona una plantilla y un remitente válidos para la prueba.');
    }
    draft[key] = id;
    draft.criteria[key] = id;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'email_subject')) {
    if (body.email_subject !== null && typeof body.email_subject !== 'string') fail('email_subject_invalid', 400);
    const subject = String(body.email_subject || '').trim();
    emailTemplates.assertSafeSubject(subject);
    draft.criteria.email_subject = subject;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'email_preheader')) {
    if (body.email_preheader !== null && typeof body.email_preheader !== 'string') fail('email_preheader_invalid', 400);
    const preheader = String(body.email_preheader || '').trim();
    if (preheader.length > 255) fail('email_template_preheader_too_long', 400);
    draft.criteria.email_preheader = preheader;
  }
  return draft;
}

async function sendTest(list, body = {}) {
  // Draft-only overrides go through the same scoped asset lookup and recipient
  // gates, and never modify the persisted campaign or affect real dispatch.
  list = testConfiguration(list, body);
  const { sender, template, scopeKey } = await assertReady(list);
  const recipientEmail = emailDelivery.normalizeEmail(body.to || body.email);
  const item = body.item_id
    ? await db.MarketingPatientListItem.findOne({ where: { id: body.item_id, list_id: list.id } })
    : await db.MarketingPatientListItem.findOne({ where: { list_id: list.id, status: 'ready', selected: true }, order: [['id', 'ASC']] });
  if (!item) fail('marketing_email_test_item_missing', 409, 'La campaña necesita un contacto de ejemplo para completar variables.');
  const reviewScope = await assertReviewAllowed(list, item);
  const clinic = item.clinica_id ? await db.Clinica.findByPk(item.clinica_id) : (list.clinica_id ? await db.Clinica.findByPk(list.clinica_id) : null);
  const variables = templateContext({ list, item, clinic });
  assertTemplateVariables(template, variables, list);
  const unsubscribeUrl = await marketingEmail.issueUnsubscribe({ scopeKey, clinicaId: item.clinica_id || list.clinica_id,
    groupId: list.grupo_clinica_id, listId: list.id, itemId: null, recipientEmail });
  const result = await emailDelivery.queueEmail({
    stream: 'marketing', templateKey: 'marketing.campaign', templateVersion: String(template.version || 1),
    subjectKey: `marketing.template.${template.id}`, recipientEmail, recipientKind: 'marketing_test',
    clinicaId: item.clinica_id || list.clinica_id, relatedType: 'marketing_bulk_send_test', relatedId: `${list.id}:${Date.now()}`,
    dedupeKey: `marketing-email-test:${list.id}:${recipientEmail}:${crypto.randomUUID()}`,
    origin: 'marketing_bulk_email_test', fromEmail: `${sender.display_name} <${sender.email}>`, replyTo: sender.reply_to || sender.email,
    groupId: list.grupo_clinica_id || null,
    marketingConsent: true,
    templateContext: composeCampaignContext({ list, item, clinic, template, links: { ...publicLinks.PREVIEW_LINKS, unsubscribe_url: unsubscribeUrl } }),
    metadata: {
      ...(reviewScope.review ? { communication_purpose: 'review_request' } : {}),
      list_id: list.id,
      item_id: item.id,
      grupo_clinica_id: list.grupo_clinica_id || null,
      test: true,
      contains_clinical_data: false,
    },
  }, { prepareTemplateContext: prepareMessageContext({ list, item, clinic, template, scopeKey, unsubscribeUrl }) });
  return { success: true, channel: 'email', to: recipientEmail, email_message_id: result.emailMessage.public_id, status: result.emailMessage.status };
}

async function materializeEmailMessage(message, options = {}) {
  const metadata = message?.metadata || {};
  if (message?.related_type !== 'marketing_bulk_send' || !metadata.list_id || !metadata.item_id) {
    return { applied: false };
  }
  const transaction = options.transaction || null;
  const item = await db.MarketingPatientListItem.findOne({
    where: { id: Number(metadata.item_id), list_id: Number(metadata.list_id) },
    transaction,
  });
  if (!item) return { applied: false };
  const status = String(message.status || 'queued').toLowerCase();
  const current = emailStatus(item);
  const changed = String(current.status || '').toLowerCase() !== status
    || Number(current.email_message_id || 0) !== Number(message.id || 0)
    || String(current.provider_message_id || '') !== String(message.provider_message_id || '');
  if (changed) {
    await item.update({
      email_message_id: message.id,
      channel_status: mergeEmailStatus(item, {
        status,
        email_message_id: message.id,
        provider_message_id: message.provider_message_id || null,
        sent_at: message.sent_at || null,
        delivered_at: message.delivered_at || null,
        failed_at: message.bounced_at || message.complained_at || message.rejected_at || null,
        error_code: message.last_error_code || null,
      }),
    }, { transaction });
    await db.MarketingPatientContactEvent.create({
      list_id: item.list_id,
      item_id: item.id,
      paciente_id: item.paciente_id || null,
      event_type: `mass_campaign_email_${status}`,
      channel: 'email',
      payload: { email_message_id: message.id, provider_message_id: message.provider_message_id || null },
      occurred_at: new Date(),
    }, { transaction });
  }
  if (!options.deferCompletion) await reconcileEmailDispatchCompletion(item.list_id, { transaction });
  return { applied: changed, list_id: item.list_id, item_id: item.id, status };
}

async function reconcileEmailDispatchCompletion(listId, { transaction = null } = {}) {
  const list = await db.MarketingPatientList.findByPk(listId, { transaction });
  if (!list || ['paused', 'cancelled'].includes(String(list.email_dispatch?.status || '').toLowerCase())) return false;
  const rows = await db.MarketingPatientListItem.findAll({
    where: { list_id: list.id, status: 'ready', selected: true, email: { [Op.ne]: null } },
    attributes: ['id', 'channel_status'],
    transaction,
  });
  if (!rows.length || rows.some(emailDeliveryPending)) return false;
  const completedAt = new Date();
  const channels = Array.isArray(list.criteria?.channels) ? list.criteria.channels : [];
  await list.update({
    status: channelSchedules.campaignStatus(list, { email: 'completed' }, channels.length === 1 && channels[0] === 'email' ? 'completed' : list.status),
    last_sent_at: completedAt,
    email_dispatch: {
      ...(list.email_dispatch || {}),
      status: 'completed',
      completed_at: completedAt.toISOString(),
      next_allowed_at: null,
    },
  }, { transaction });
  return true;
}

module.exports = {
  estimateCommercialEmailRestrictions,
  assertEmailReviewCanDispatch,
  JOB_TYPE,
  assertReady,
  enqueueDispatch,
  cancelDispatch,
  pauseDispatch,
  resumeDispatch,
  getEmailDispatchProgress,
  getEmailQueueProgress,
  isMarketingEmailAddress,
  getEmailCampaignReport,
  getEmailRecipientStates,
  runDispatchJob,
  sendTest,
  materializeEmailMessage,
  reconcileEmailDispatchCompletion,
  __testing: {
    templateContext,
    testConfiguration,
    readEmailQualityCounts,
  },
};

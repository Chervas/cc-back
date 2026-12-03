'use strict';

const db = require('../../models');

const {
  ClinicMetaAsset,
  Clinica,
  WhatsappChannelBinding,
} = db;
const PAYMENT_MISSING_ERROR_CODE = 131042;
const PAYMENT_MISSING_MESSAGE = 'WhatsApp no ha podido cobrar este envío. Añade o revisa el método de pago de la cuenta en WhatsApp Manager antes de volver a intentarlo.';

function cleanString(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

const PURPOSE_LABELS = Object.freeze({
  bulk_campaigns: 'los envíos masivos',
  review_requests: 'las solicitudes de reseña',
  lead_first_contact: 'los primeros contactos automáticos a leads',
});

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function isFreePricing(pricing) {
  return pricing?.billable === false || cleanString(pricing?.type).toLowerCase().startsWith('free_');
}

function formatPurposeConsequences(purposes = [], unavailableAction = 'pause') {
  const labels = [...new Set((Array.isArray(purposes) ? purposes : [])
    .map((purpose) => PURPOSE_LABELS[cleanString(purpose).toLowerCase()])
    .filter(Boolean))];
  if (!labels.length) return 'No se enviarán mensajes automáticos que dependan de este número.';
  const joined = labels.length === 1
    ? labels[0]
    : `${labels.slice(0, -1).join(', ')} y ${labels[labels.length - 1]}`;
  return cleanString(unavailableAction).toLowerCase() === 'fallback_primary'
    ? `Mientras esté bloqueado, ${joined} se intentarán enviar por el WhatsApp principal configurado.`
    : `Mientras esté bloqueado, no se enviarán ${joined}.`;
}

function parseDateMs(value) {
  const ms = Date.parse(value || '');
  return Number.isNaN(ms) ? 0 : ms;
}

function normalizeObservedAt(value, fallback = new Date()) {
  let candidate = value;
  if (typeof candidate === 'string' && /^\d+$/.test(candidate.trim())) {
    candidate = Number(candidate.trim());
  }
  if (typeof candidate === 'number' && Number.isFinite(candidate)) {
    candidate = candidate < 1e12 ? candidate * 1000 : candidate;
  }
  const parsed = candidate instanceof Date ? candidate : new Date(candidate || fallback);
  return Number.isNaN(parsed.getTime()) ? fallback.toISOString() : parsed.toISOString();
}

function normalizeMetaPaymentHref(value) {
  const raw = cleanString(value);
  if (!raw) return null;
  const match = raw.match(/https:\/\/business\.facebook\.com\/[^\s"'<>]+/i);
  if (!match) return null;
  const candidate = match[0].replace(/[),.;]+$/, '');
  try {
    const url = new URL(candidate);
    const allowedPath = [
      '/billing_hub/',
      '/latest/billing_hub/',
      '/latest/whatsapp_manager/',
      '/wa/manage/',
    ].some((prefix) => url.pathname.startsWith(prefix));
    if (url.protocol !== 'https:' || url.hostname !== 'business.facebook.com' || !allowedPath) {
      return null;
    }
    return url.toString();
  } catch (_) {
    return null;
  }
}

function extractPaymentRemediationHref(error) {
  const pending = [error?.response?.data || error];
  const seen = new Set();
  let inspected = 0;
  while (pending.length && inspected < 80) {
    const value = pending.shift();
    inspected += 1;
    if (typeof value === 'string') {
      const href = normalizeMetaPaymentHref(value);
      if (href) return href;
      continue;
    }
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    for (const nested of Object.values(value)) pending.push(nested);
  }
  return null;
}

function buildWhatsappManagerHref({ wabaId = null, businessId = null } = {}) {
  const normalizedWabaId = cleanString(wabaId);
  const normalizedBusinessId = cleanString(businessId);
  if (!normalizedWabaId) return 'https://business.facebook.com/wa/manage/phone-numbers/';
  const url = new URL('https://business.facebook.com/latest/whatsapp_manager/phone_numbers/');
  url.searchParams.set('asset_id', normalizedWabaId);
  if (normalizedBusinessId) {
    url.searchParams.set('business_id', normalizedBusinessId);
    url.searchParams.set('global_scope_id', normalizedBusinessId);
  }
  return url.toString();
}

function hasMissingPaymentMarker(payment = {}) {
  return cleanString(payment.status).toLowerCase() === 'missing_payment_method'
    || Number(payment.last_error_code || 0) === PAYMENT_MISSING_ERROR_CODE;
}

function derivePaymentSnapshot(additionalData = {}) {
  const payment = additionalData?.payment && typeof additionalData.payment === 'object'
    ? additionalData.payment
    : {};
  const lastDetectedMs = parseDateMs(payment.last_detected_at);
  const lastSuccessMs = parseDateMs(payment.last_success_at);
  const marker = hasMissingPaymentMarker(payment);
  const clearedByLaterSuccess = marker && lastSuccessMs > 0 && (!lastDetectedMs || lastSuccessMs >= lastDetectedMs);
  const missing = marker && !clearedByLaterSuccess;
  const rawStatus = cleanString(payment.status) || null;

  return {
    status: missing ? 'missing_payment_method' : (rawStatus === 'missing_payment_method' ? 'active' : rawStatus),
    missing,
    last_error_code: missing ? payment.last_error_code || PAYMENT_MISSING_ERROR_CODE : null,
    last_error_message: missing ? PAYMENT_MISSING_MESSAGE : null,
    last_error_href: missing ? normalizeMetaPaymentHref(payment.last_error_href) : null,
    last_detected_at: missing ? payment.last_detected_at || null : null,
    last_success_at: payment.last_success_at || null,
  };
}

async function findWhatsappPhoneAssetForMetadata({ phoneId = null, wabaId = null, clinicId = null, transaction = null } = {}) {
  if (!ClinicMetaAsset) return null;
  const baseWhere = {
    assetType: 'whatsapp_phone_number',
    isActive: true,
  };
  const locking = transaction ? { transaction, lock: transaction.LOCK.UPDATE } : {};

  if (phoneId) {
    const asset = await ClinicMetaAsset.findOne({ where: { ...baseWhere, phoneNumberId: phoneId }, ...locking });
    if (asset) return asset;
  }

  if (wabaId) {
    const asset = await ClinicMetaAsset.findOne({ where: { ...baseWhere, wabaId }, ...locking });
    if (asset) return asset;
  }

  if (clinicId) {
    const asset = await ClinicMetaAsset.findOne({
      where: { ...baseWhere, clinicaId: clinicId },
      order: [['updatedAt', 'DESC']],
      ...locking,
    });
    if (asset) return asset;
  }

  return null;
}

async function clearMissingPaymentAfterSuccessfulStatus({ phoneId, wabaId, messageId, wamid, status, reason, observedAt }) {
  return db.sequelize.transaction(async (transaction) => {
    const asset = await ClinicMetaAsset.findOne({
      where: { assetType: 'whatsapp_phone_number', isActive: true, phoneNumberId: phoneId, wabaId },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!asset) return { cleared: false, reason: 'asset_not_found' };

    const additionalData = asObject(asset.additionalData);
    const payment = { ...asObject(additionalData.payment) };
    if (!hasMissingPaymentMarker(payment)) {
      const health = asObject(additionalData.whatsappHealth);
      const paymentStillBlocked = (health.blocking_reason_code || health.reason_code) === 'meta_error_131042_payment_missing';
      // The payment write can commit before the health projection finishes.
      // Resume that same observation without changing the saved evidence.
      if (paymentStillBlocked && Number(payment.last_success_message_id) === messageId && payment.last_success_wamid === wamid) {
        return { cleared: true, asset_id: asset.id };
      }
      return { cleared: false, reason: 'no_missing_marker' };
    }

    if (Number(payment.last_message_id || 0) >= messageId
      || parseDateMs(payment.last_detected_at) > parseDateMs(observedAt)) {
      return { cleared: false, reason: 'success_precedes_payment_failure' };
    }

    const recovered = {
      ...payment,
      status: 'active',
      last_success_at: observedAt,
      last_success_status: status,
      last_success_reason: reason,
      last_success_message_id: messageId,
      last_success_wamid: wamid,
      previous_missing_error_code: payment.last_error_code || null,
      previous_missing_detected_at: payment.last_detected_at || null,
    };
    delete recovered.last_error_code;
    delete recovered.last_error_message;
    delete recovered.last_error_href;
    delete recovered.last_detected_at;
    delete recovered.last_message_id;
    delete recovered.last_wamid;
    asset.additionalData = { ...additionalData, payment: recovered };
    await asset.save({ transaction });
    return { cleared: true, asset_id: asset.id };
  });
}

function extractProviderErrorCode(error) {
  const raw = error?.response?.data || error || {};
  const nested = raw?.error?.error
    || raw?.error
    || (Array.isArray(raw?.errors) ? raw.errors[0] : null)
    || raw;
  return Number(
    nested?.code
    || nested?.error_code
    || nested?.error_subcode
    || nested?.error_data?.code
    || 0
  ) || null;
}

async function paymentNotificationScopes(asset, fallbackClinicId = null) {
  const scopes = [];
  if (WhatsappChannelBinding && asset?.id) {
    const bindings = await WhatsappChannelBinding.findAll({
      where: { asset_id: asset.id, is_active: true },
      attributes: ['clinic_id', 'role', 'purposes', 'unavailable_action'],
      raw: true,
    });
    for (const binding of bindings) {
      const clinicId = Number(binding.clinic_id || 0) || null;
      if (!clinicId) continue;
      scopes.push({
        clinicId,
        role: cleanString(binding.role).toLowerCase() || 'primary',
        purposes: Array.isArray(binding.purposes) ? binding.purposes : [],
        unavailableAction: cleanString(binding.unavailable_action).toLowerCase() || 'pause',
      });
    }
  }
  const assetClinicId = Number(asset?.clinicaId || 0) || null;
  const fallback = Number(fallbackClinicId || 0) || assetClinicId;
  if (fallback && !scopes.some((scope) => scope.clinicId === fallback)) {
    scopes.push({ clinicId: fallback, role: 'primary', purposes: [], unavailableAction: 'pause' });
  }
  return scopes;
}

async function dispatchPaymentMissingNotifications({ asset, clinicId = null, messageId = null, wamid = null } = {}) {
  if (!asset) return { notified_scopes: 0 };
  const notificationService = require('./notifications.service');
  const scopes = await paymentNotificationScopes(asset, clinicId);
  const payment = derivePaymentSnapshot(asset.additionalData || {});
  const paymentHref = payment.last_error_href || buildWhatsappManagerHref({
    wabaId: asset.wabaId,
    businessId: asset.additionalData?.whatsappBusinessHealth?.business_id
      || asset.additionalData?.businessId
      || null,
  });
  for (const scope of scopes) {
    const clinic = Clinica
      ? await Clinica.findByPk(scope.clinicId, { attributes: ['nombre_clinica'], raw: true })
      : null;
    const consequence = formatPurposeConsequences(scope.purposes, scope.unavailableAction);
    await notificationService.dispatchEvent({
      event: 'whatsapp.payment_missing',
      clinicId: scope.clinicId,
      data: {
        clinicId: scope.clinicId,
        clinicName: cleanString(clinic?.nombre_clinica),
        phoneNumber: cleanString(
          asset.additionalData?.display_phone_number
          || asset.additionalData?.phone_number
          || asset.metaAssetName
        ),
        phoneNumberId: asset.phoneNumberId || null,
        wabaId: asset.wabaId || null,
        assetId: asset.id,
        channelRole: scope.role,
        affectedPurposes: scope.purposes,
        unavailableAction: scope.unavailableAction,
        consequence,
        messageId,
        wamid,
        errorCode: PAYMENT_MISSING_ERROR_CODE,
        errorMessage: PAYMENT_MISSING_MESSAGE,
        paymentHref,
        link: paymentHref,
        useRouter: false,
        actionLabel: 'Revisar pago',
        actionIcon: 'heroicons_outline:arrow-top-right-on-square',
      },
    });
  }
  return { notified_scopes: scopes.length };
}

async function markMissingPaymentFromProviderError({
  error,
  clinicId = null,
  phoneId = null,
  wabaId = null,
  messageId = null,
  wamid = null,
  source = 'whatsapp_provider_error',
  observedAt = null,
} = {}) {
  const errorCode = extractProviderErrorCode(error);
  if (errorCode !== PAYMENT_MISSING_ERROR_CODE) {
    return { marked: false, reason: 'not_missing_payment', error_code: errorCode };
  }
  return db.sequelize.transaction(async (transaction) => {
    const asset = await findWhatsappPhoneAssetForMetadata({ phoneId, wabaId, clinicId, transaction });
    if (!asset) return { marked: false, reason: 'asset_not_found', error_code: errorCode };

    const additionalData = asset.additionalData && typeof asset.additionalData === 'object'
      ? { ...asset.additionalData }
      : {};
    const payment = additionalData.payment && typeof additionalData.payment === 'object'
      ? { ...additionalData.payment }
      : {};
    const detectedAt = normalizeObservedAt(observedAt, new Date());
    const detectedAtMs = parseDateMs(detectedAt);
    const existingDetectedAt = parseDateMs(payment.last_detected_at);
    const lastSuccessAt = parseDateMs(payment.last_success_at);
    if (lastSuccessAt && detectedAtMs && detectedAtMs <= lastSuccessAt) {
      return {
        marked: false,
        reason: 'payment_failure_precedes_success',
        error_code: errorCode,
        asset_id: asset.id,
      };
    }
    const shouldReplaceFailure = !existingDetectedAt || detectedAtMs >= existingDetectedAt;
    const providerHref = extractPaymentRemediationHref(error);
    const businessId = additionalData.whatsappBusinessHealth?.business_id
      || additionalData.businessId
      || null;
    const existingHref = normalizeMetaPaymentHref(payment.last_error_href);
    const fallbackHref = buildWhatsappManagerHref({ wabaId: asset.wabaId, businessId });
    additionalData.payment = {
      ...payment,
      status: 'missing_payment_method',
      last_error_code: PAYMENT_MISSING_ERROR_CODE,
      last_error_message: PAYMENT_MISSING_MESSAGE,
      last_error_href: shouldReplaceFailure
        ? providerHref || existingHref || fallbackHref
        : existingHref || fallbackHref,
      ...(shouldReplaceFailure ? {
        last_detected_at: detectedAt,
        last_message_id: messageId || null,
        last_wamid: wamid || null,
        last_source: source,
      } : {}),
    };
    asset.additionalData = additionalData;
    await asset.save({ transaction });
    return { marked: true, asset_id: asset.id, error_code: errorCode };
  });
}

async function reconcileProviderStatus({
  status,
  message,
  clinicId = null,
  source = 'whatsapp_status',
} = {}) {
  const messageRow = message?.get ? message.get({ plain: true }) : asObject(message);
  const metadata = asObject(messageRow.metadata);
  const normalizedStatus = cleanString(status?.status || messageRow.status).toLowerCase();
  const phoneId = cleanString(
    metadata.phoneNumberId
    || metadata.phoneId
    || metadata.phone_number_id
  ) || null;
  const wabaId = cleanString(metadata.wabaId || metadata.waba_id) || null;
  const wamid = cleanString(metadata.wamid) || null;

  if (['sent', 'delivered', 'read'].includes(normalizedStatus)) {
    const messageId = Number(messageRow.id);
    const observedAt = normalizeObservedAt(status?.timestamp, new Date(0));
    // The coexistence importer also projects messages from the mobile app as
    // sent. Only a provider callback for a template submitted by our API can
    // release a billing block. Keep free service traffic out of that decision.
    const history = Array.isArray(metadata.wa_status_history) ? metadata.wa_status_history : [];
    if (messageRow.direction !== 'outbound' || messageRow.message_type !== 'template'
      || messageRow.status === 'failed' || metadata.historical === true
      || metadata.source_event === 'smb_message_echoes' || metadata.coexistence?.source_event === 'smb_message_echoes'
      || !Number.isSafeInteger(messageId) || messageId <= 0 || !phoneId || !wabaId || !wamid
      || cleanString(metadata.wa_response?.messages?.[0]?.id) !== wamid
      || (status?.id && cleanString(status.id) !== wamid)
      || !parseDateMs(observedAt) || parseDateMs(observedAt) > Date.now() + 60000
      || isFreePricing(status?.pricing) || history.some(receipt => isFreePricing(receipt?.pricing))) {
      return { handled: false, cleared: false, status: normalizedStatus, reason: 'payment_success_without_api_evidence' };
    }
    const cleared = await clearMissingPaymentAfterSuccessfulStatus({
      phoneId,
      wabaId,
      messageId,
      wamid,
      status: normalizedStatus,
      reason: source,
      observedAt,
    });
    if (cleared.cleared) {
      await require('./whatsappAccountHealth.service').recordObservationForAsset({
        assetId: cleared.asset_id,
        signal: { providerStatus: 'CONNECTED' },
        source: `${source}_payment_recovered`,
        explicitRecovery: true,
        dedupeIdentity: `message:${messageRow.id}:${normalizedStatus}:payment-recovered`,
        details: { messageId: messageRow.id },
      });
    }
    return { handled: cleared.cleared, status: normalizedStatus, ...cleared };
  }

  if (normalizedStatus !== 'failed') return { handled: false, reason: 'status_not_relevant' };
  const error = { errors: Array.isArray(status?.errors) ? status.errors : metadata.wa_error || [] };
  const marked = await markMissingPaymentFromProviderError({
    error,
    clinicId,
    phoneId,
    wabaId,
    messageId: messageRow.id,
    wamid,
    source,
    observedAt: status?.timestamp || messageRow.updatedAt || messageRow.createdAt || null,
  });
  if (!marked.marked) return { handled: false, ...marked };

  const asset = await ClinicMetaAsset.findByPk(marked.asset_id);
  await require('./whatsappAccountHealth.service').recordProviderFailure({
    clinicConfig: {
      originId: marked.asset_id,
      phoneNumberId: phoneId,
      wabaId,
      clinicaId: clinicId,
    },
    error,
    source,
    messageId: messageRow.id,
  });
  const notification = await dispatchPaymentMissingNotifications({
    asset,
    clinicId,
    messageId: messageRow.id,
    wamid,
  });
  return { handled: true, ...marked, ...notification };
}

module.exports = {
  PAYMENT_MISSING_ERROR_CODE,
  PAYMENT_MISSING_MESSAGE,
  buildWhatsappManagerHref,
  dispatchPaymentMissingNotifications,
  derivePaymentSnapshot,
  findWhatsappPhoneAssetForMetadata,
  formatPurposeConsequences,
  extractPaymentRemediationHref,
  markMissingPaymentFromProviderError,
  normalizeMetaPaymentHref,
  normalizeObservedAt,
  reconcileProviderStatus,
};

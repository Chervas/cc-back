'use strict';

const manualDisconnect = require('../lib/whatsappManualDisconnect');

const reason = 'meta_error_131042_payment_missing';

function paymentPause(dispatch = {}) {
  return dispatch.status === 'paused_config' && dispatch.paused_reason === reason
    && !dispatch.cancel_requested && !dispatch.stop_action && !dispatch.requires_admin_review
    && !dispatch.provider_pause && !['changes_required', 'cancelled'].includes(dispatch.admin_resolution?.decision);
}

function confirmedRecovery(asset, dispatch) {
  const data = asset?.additionalData || {};
  const payment = data.payment || {};
  const phone = dispatch.payment_pause_phone_id || dispatch.account_quality?.phone_number_id;
  const origin = dispatch.payment_pause_origin_id || dispatch.sender_origin_id;
  return paymentPause(dispatch) && !!asset?.isActive && !!origin && Number(origin) === Number(asset.id)
    && String(phone || '') === String(asset.phoneNumberId) && !data.routing_disabled
    && !manualDisconnect.current(asset) && !data.whatsappArchive?.archivedAt
    && data.whatsappHealth?.can_send === true && payment.status === 'active'
    && Number(payment.previous_missing_error_code) === 131042 && !payment.last_error_code
    && Number(payment.last_success_message_id) > 0 && !!payment.last_success_wamid
    && ['sent', 'delivered', 'read'].includes(payment.last_success_status)
    && Date.parse(payment.last_success_at) > Date.parse(dispatch.paused_at);
}

async function reconcile({
  db = require('../../models'),
  jobs = require('./jobRequests.service'),
  bulk = require('./marketingBulkSends.service'),
} = {}) {
  const candidates = await db.sequelize.query(`
    SELECT l.id, l.criteria->'$.dispatch' AS dispatch, j.payload
    FROM MarketingPatientLists l JOIN JobRequests j ON j.id=CAST(l.criteria->>'$.dispatch.job_id' AS UNSIGNED)
    WHERE l.objective_id='mass_sends' AND l.status IN ('paused','scheduled','sending','prepared')
      AND l.criteria->>'$.dispatch.status'='paused_config' AND l.criteria->>'$.dispatch.paused_reason'=:reason
      AND j.type='marketing_bulk_send_dispatch' AND j.status='completed'
      AND j.result_summary->>'$.result.reason'=:reason AND j.result_summary->>'$.result.paused'='true'
      AND CAST(j.result_summary->>'$.result.list_id' AS UNSIGNED)=l.id
      AND CAST(j.payload->>'$.list_id' AS UNSIGNED)=l.id ORDER BY l.id
  `, { replacements: { reason }, type: db.Sequelize.QueryTypes.SELECT });
  const result = { examined: candidates.length, resumed: 0, blocked: [], errors: [] };
  for (const { id, dispatch, payload } of candidates) {
    if (!payload?.scope || !jobs.matchesCurrentRuntimeNamespace(payload, { allowUnscoped: false }) || !paymentPause(dispatch)) continue;
    const origin = Number(dispatch.payment_pause_origin_id || dispatch.sender_origin_id);
    if (!Number.isSafeInteger(origin) || origin <= 0) continue;
    try {
      const asset = await db.ClinicMetaAsset.findByPk(origin, {
        attributes: ['id', 'phoneNumberId', 'wabaId', 'whatsappAuthorizationId', 'isActive', 'additionalData'],
      });
      if (!confirmedRecovery(asset, dispatch)) continue;
      const recovery = { assetId: origin, phoneId: asset.phoneNumberId, jobId: Number(dispatch.job_id) };
      const resumed = await bulk.resumeCampaignDispatch(payload.scope, id, { channel: 'whatsapp' }, null, recovery);
      if (!resumed.already_running) result.resumed++;
    } catch (error) {
      if ([403, 404, 409, 422, 429].includes(error.status)) {
        result.blocked.push({ list_id: id, reason: error.code || error.message });
      } else {
        result.errors.push({ list_id: id, code: error.code || error.name });
      }
    }
  }
  if (result.errors.length) throw Object.assign(Error('whatsapp_payment_queue_recovery_incomplete'), { details: result });
  return result;
}

module.exports = { reason, paymentPause, confirmedRecovery, reconcile };

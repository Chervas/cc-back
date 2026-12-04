'use strict';

const authorizedBroker = require('../lib/whatsappAuthorizedBrokerClient');

const manualDisconnect = require('../lib/whatsappManualDisconnect');

const validId = (value) => Number.isInteger(Number(value)) && Number(value) > 0;

async function read({ clinicId, phones, broker = authorizedBroker } = {}) {
  const safeClinicId = Number(clinicId);
  if (!validId(safeClinicId) || !Array.isArray(phones) || !phones.length) return new Map();

  let bindings;
  try {
    bindings = broker.bindingsForClinic(safeClinicId);
  } catch {
    return new Map();
  }
  const boundAssets = new Set(bindings.map((binding) => Number(binding.assetId)).filter(validId));
  const candidates = phones.filter((phone) => validId(phone?.id) && boundAssets.has(Number(phone.id)));
  const checked = await Promise.allSettled(candidates.map(async (phone) => ({
    assetId: Number(phone.id),
    status: await broker.permissionStatus(safeClinicId, Number(phone.id)),
  })));
  const statuses = new Map();
  for (const result of checked) {
    if (result.status === 'fulfilled' && ['connected', 'disconnected'].includes(result.value.status)) {
      statuses.set(result.value.assetId, result.value.status);
    }
  }
  return statuses;
}

// Identify replaced registrations for display. Routing and message history use asset IDs.
function supersededPhoneIds(phones) {
  const newestRegistered = new Map();
  const retired = [];
  for (const phone of phones) {
    const data = phone.additionalData || {};
    const owner = phone.assignmentScope === 'clinic' ? phone.clinicaId
      : phone.assignmentScope === 'group' ? phone.grupoClinicaId : null;
    const digits = String(phone.metaAssetName || '').replace(/[\s().-]/g, '').replace(/^(?:\+|00)/, '');
    if (!(Number(owner) > 0) || !/^[1-9]\d{8,14}$/.test(digits) || !phone.phoneNumberId
        || !phone.isActive || data.whatsappArchive?.archivedAt) continue;
    const key = `${phone.assignmentScope}:${owner}:${digits}`;
    const stop = manualDisconnect.current(phone);
    if (stop?.state === 'disconnected') {
      retired.push({ key, id: Number(phone.id) });
    }
    if (stop?.state !== 'pending' && phone.whatsappAuthorizationId && (!data.routing_disabled || stop?.state === 'disconnected')
        && (data.registration?.status === 'registered' || data.whatsappHealth?.last_healthy_at)) {
      newestRegistered.set(key, Math.max(newestRegistered.get(key) || 0, Number(phone.id)));
    }
  }
  return new Set(retired.filter(({ key, id }) => newestRegistered.get(key) > id).map(({ id }) => id));
}

module.exports = { read, supersededPhoneIds };

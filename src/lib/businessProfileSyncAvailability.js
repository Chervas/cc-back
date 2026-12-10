'use strict';

function profileBinding(location) {
  return [String(location.google_connection_id), String(location.location_id),
    location.broker_read_connection_ref ?? null, location.broker_read_asset_ref ?? null];
}

function profileUnavailable(location) {
  const raw = location.raw_payload;
  const observed = raw?.clinicaclick_unavailable_profile_binding;
  return location.sync_status === 'error' && Array.isArray(observed)
    && JSON.stringify(observed) === JSON.stringify(profileBinding(location));
}

function detailsUnavailable(error, managed) {
  return managed ? error.code === 'business_profile_location_unavailable'
    : error.response?.status === 404 && error.response?.data?.error?.status === 'NOT_FOUND';
}

function retryProfileMappings(job) {
  const errors = job?.result_summary?.report?.errors;
  if (!(Number(job?.attempts) > 1) || !Array.isArray(errors) || !errors.length) return null;
  const retryable = errors.filter(row => row?.requiresConnection !== true);
  if (retryable.some(row => !Number.isSafeInteger(row?.clinicaId) || row.clinicaId < 1
    || typeof row.locationId !== 'string' || !row.locationId)) return null;
  return retryable.map(({ clinicaId, locationId }) => ({ clinicId: clinicaId, locationId }));
}

module.exports = { profileBinding, profileUnavailable, detailsUnavailable, retryProfileMappings };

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

module.exports = { profileBinding, profileUnavailable };

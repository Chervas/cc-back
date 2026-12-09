'use strict';

// Only fixed technical outcomes leave the provider transport.
const CODES = Object.freeze({
  data_manager_action_propagating: 409,
  data_manager_terms_required: 409,
  data_manager_enhanced_leads_disabled: 409,
  data_manager_account_restricted: 409,
  data_manager_destination_invalid: 409,
  data_manager_destination_not_found: 409,
  data_manager_api_disabled: 503,
  data_manager_project_access_denied: 503,
  data_manager_validation_rejected: 409,
});
const reasonCodes = new Map([
  ['CONVERSION_ACTION_TOO_RECENTLY_CREATED', 'data_manager_action_propagating'],
  ['DESTINATION_ACCOUNT_ENHANCED_CONVERSIONS_TERMS_NOT_SIGNED', 'data_manager_terms_required'],
  ['TERMS_AND_CONDITIONS_NOT_SIGNED', 'data_manager_terms_required'],
  ['DESTINATION_ACCOUNT_NOT_ENABLED_ENHANCED_CONVERSIONS_FOR_LEADS', 'data_manager_enhanced_leads_disabled'],
  ['DESTINATION_ACCOUNT_DATA_POLICY_PROHIBITS_ENHANCED_CONVERSIONS', 'data_manager_account_restricted'],
  ['INVALID_DESTINATION', 'data_manager_destination_invalid'],
  ['INVALID_CONVERSION_ACTION_ID', 'data_manager_destination_invalid'],
  ['INVALID_CONVERSION_ACTION_TYPE', 'data_manager_destination_invalid'],
  ['OPERATING_ACCOUNT_LOGIN_ACCOUNT_MISMATCH', 'data_manager_destination_invalid'],
]);
const destinationField = /^destinations\[\d+\](?:\.(?:product_destination_id|productDestinationId))?$/;

function validationError(status, value) {
  const error = value?.error;
  if (!error || error.code !== status || ![400, 403, 404, 412, 429].includes(status)) return null;
  if (status === 429 && error.status === 'RESOURCE_EXHAUSTED') return 'rate_limited';
  const details = Array.isArray(error.details) ? error.details : [];
  const codes = new Set();
  for (const detail of details) {
    if (detail?.['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo') {
      if (detail.domain === 'datamanager.googleapis.com' && reasonCodes.has(detail.reason)) codes.add(reasonCodes.get(detail.reason));
      if (status === 403 && detail.domain === 'googleapis.com' && detail.metadata?.service === 'datamanager.googleapis.com') {
        if (detail.reason === 'SERVICE_DISABLED') codes.add('data_manager_api_disabled');
        if (detail.reason === 'USER_PROJECT_DENIED') codes.add('data_manager_project_access_denied');
      }
    }
    if (detail?.['@type'] === 'type.googleapis.com/google.rpc.BadRequest' && Array.isArray(detail.fieldViolations)) {
      for (const { reason, field } of detail.fieldViolations.filter(item => item && typeof item === 'object')) {
        codes.add(reason === 'NOT_FOUND' && typeof field === 'string' && destinationField.test(field)
          ? 'data_manager_destination_not_found' : reasonCodes.get(reason) || 'data_manager_validation_rejected');
      }
    }
  }
  if (codes.size === 1) return [...codes][0];
  if (codes.size > 1 || error.status === 'INVALID_ARGUMENT' || error.status === 'FAILED_PRECONDITION') {
    return 'data_manager_validation_rejected';
  }
  return null;
}

module.exports = { CODES, validationError };

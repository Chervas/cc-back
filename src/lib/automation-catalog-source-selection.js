'use strict';

const { REVIEW_AUTOMATION_ACTION } = require('./review-automation-config');
const { APPOINTMENT_CONFIRMATION_FOLLOWUP_FAMILY, templateFamilyKey } = require('./appointment-template-scope');

function isActive(template) {
  return template?.is_active === true || Number(template?.is_active) === 1;
}

function isReviewAutomation(template) {
  const nodes = Array.isArray(template?.nodes) ? template.nodes : [];
  return nodes.some((node) => String(node?.type || '') === REVIEW_AUTOMATION_ACTION);
}

function isManagedLeadAutomation(template) {
  return template?.trigger_config?.managed_feature === 'lead_auto_reply';
}

function selectCatalogSourceCandidates(templates) {
  const rows = Array.isArray(templates) ? templates : [];
  const active = rows.filter(isActive);
  if (active.length) return active;

  // Managed masters stay inactive because configuration and activation are local.
  return rows.filter((template) => isReviewAutomation(template) || isManagedLeadAutomation(template)
    || (['patient.mobile_verification_requested', 'patient.program_appointments_booked'].includes(template?.trigger_type)
      || template?.trigger_type === 'appointment_reminder_window' && templateFamilyKey(template) === APPOINTMENT_CONFIRMATION_FOLLOWUP_FAMILY)
      && (template.is_system === true || Number(template.is_system) === 1)
      && !template.clinic_id && !template.group_id);
}

module.exports = {
  isReviewAutomation,
  isManagedLeadAutomation,
  selectCatalogSourceCandidates,
};

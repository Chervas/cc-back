'use strict';

// Each action has a single resource type and an explicit set of actor sources.
// The shared contract is used by the application, the vault and the audit view.
const mutations = {
  'patient.created': ['patient', ['user']],
  'patient.updated': ['patient', ['user']],
  'patient.deleted': ['patient', ['user']],
  'patient.clinic_linked': ['patient', ['user']],
  'patient.contact_transferred': ['patient', ['user']],
  'appointment.created': ['appointment', ['user']],
  'appointment.status_changed': ['appointment', ['user']],
  'appointment.rescheduled': ['appointment', ['user']],
  'appointment.restored': ['appointment', ['user']],
  'appointment.note_updated': ['appointment', ['user']],
  'appointment.confirmation_undone': ['appointment', ['user']],
  'appointment.staff_changed': ['appointment', ['user']],
  'appointment.import_resolved': ['appointment', ['user']],
  'appointment.unlinked': ['appointment', ['user']],
  'appointment.linked': ['appointment', ['user']],
  'appointment.notice_queued': ['appointment', ['user']],
  'appointment.clinical_component_linked': ['appointment', ['user']],
  'appointment.deleted_with_patient': ['appointment', ['user']],
  'consent.signed': ['consent', ['user', 'consent_link', 'consent_tablet']],
  'consent.professional_signed': ['consent', ['user']],
  'consent.completed': ['consent', ['consent_link', 'consent_tablet']],
  'consent.revoked': ['consent', ['user']],
  'consent.deleted_with_patient': ['consent', ['user']],
  'consent.details_updated': ['consent', ['consent_link', 'consent_tablet']],
  'consent.external_attested': ['consent_attestation', ['user']],
  'consent.external_revoked': ['consent_attestation', ['user']],
  'consent.package_prepared': ['consent_package', ['user']],
  'consent.package_deleted_with_patient': ['consent_package', ['user']],
  'consent.package_simulated_dispatch': ['consent_package', ['user']],
  'consent.tablet_session_created': ['consent_package', ['user', 'consent_tablet']],
};
const accessAndConfiguration = {
  'consent.document_read': ['consent', ['user']],
  'consent.document_rendered': ['consent', ['user']],
  'consent.pdf_retrieved': ['consent', ['user']],
  'consent.package_opened': ['consent_package', ['consent_link', 'consent_tablet']],
  'consent.audit_exported': ['patient', ['user']],
  'consent.patient_documents_listed': ['patient', ['user']],
  'consent.external_attestations_listed': ['patient', ['user']],
  'consent.questionnaire_prepared': ['questionnaire', ['user']],
  'consent.questionnaire_submitted': ['questionnaire', ['consent_link', 'consent_tablet']],
  'consent.questionnaire_reviewed': ['questionnaire', ['user']],
  'consent.tablet_created': ['tablet_configuration', ['user']],
  'consent.tablet_password_reset': ['tablet_configuration', ['user']],
  'consent.tablet_scope_changed': ['tablet_configuration', ['user']],
  'consent.tablet_logged_in': ['tablet_configuration', ['consent_tablet']],
  'consent.global_template_created': ['consent_catalog', ['user']],
  'consent.global_template_updated': ['consent_catalog', ['user']],
  'consent.clinic_template_created': ['consent_template', ['user']],
  'consent.clinic_template_updated': ['consent_template', ['user']],
  'consent.treatment_requirements_changed': ['treatment_requirements', ['user']],
  'appointment.attendance_corrected': ['appointment', ['user']],
  'appointment.automation_status_changed': ['appointment', ['job']],
};
const availability = {
  'schedule.staff_hours_changed': ['staff_availability', ['user']],
  'schedule.staff_blocks_changed': ['staff_availability', ['user']],
  'schedule.staff_change_undone': ['staff_availability', ['user']],
  'schedule.staff_booking_settings_changed': ['staff_availability', ['user']],
  'schedule.clinic_hours_changed': ['clinic_availability', ['user']],
  'schedule.room_hours_changed': ['room_availability', ['user']],
  'schedule.room_block_added': ['room_block', ['user']],
  'schedule.room_block_removed': ['room_block', ['user']],
};
const definitions = Object.freeze({ ...mutations, ...accessAndConfiguration, ...availability });
const CLINICAL_CONFIGURATION_TYPES = Object.freeze(['tablet_configuration', 'consent_catalog', 'consent_template',
  'treatment_requirements', 'staff_availability', 'clinic_availability', 'room_availability', 'room_block']);
const versionForAction = action => Object.hasOwn(mutations, action) ? 34
  : Object.hasOwn(accessAndConfiguration, action) ? 35 : Object.hasOwn(availability, action) ? 36 : null;
const CLINICAL_ACTIONS = Object.freeze(Object.keys(definitions));

module.exports = { definitions, CLINICAL_ACTIONS, CLINICAL_CONFIGURATION_TYPES, versionForAction };

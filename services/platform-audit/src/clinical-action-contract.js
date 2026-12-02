'use strict';

// Each action has a single resource type and an explicit set of actor sources.
// The shared contract is used by the application, the vault and the audit view.
const definitions = Object.freeze({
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
});
const CLINICAL_ACTIONS = Object.freeze(Object.keys(definitions));

module.exports = { definitions, CLINICAL_ACTIONS };

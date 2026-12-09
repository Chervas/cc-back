'use strict';

const CATALOG = Object.freeze({
  lead: ['Lead - ClinicaClick', 'SUBMIT_LEAD_FORM'],
  contact: ['Contact - ClinicaClick', 'CONTACT'],
  qualified_lead: ['Qualified Lead - ClinicaClick', 'QUALIFIED_LEAD'],
  schedule: ['Schedule - ClinicaClick', 'BOOK_APPOINTMENT'],
  purchase: ['Purchase - ClinicaClick', 'PURCHASE'],
  callback_requested: ['Callback Requested - ClinicaClick', 'PHONE_CALL_LEAD'],
  whatsapp_received: ['WhatsApp Received - ClinicaClick', 'CONTACT'],
  appointment_attended: ['Appointment Attended - ClinicaClick', 'CONVERTED_LEAD'],
  treatment_completed: ['Treatment Completed - ClinicaClick', 'CONVERTED_LEAD'],
});
const EVENTS = Object.freeze(Object.keys(CATALOG));
const EXACT_ACTION_EVENTS = Object.freeze(['qualified_lead', 'callback_requested', 'whatsapp_received',
  'appointment_attended', 'treatment_completed']);
const ADDITIONAL_EVENTS = Object.freeze(EXACT_ACTION_EVENTS.filter(event => event !== 'qualified_lead'));
const NATIVE_LIFECYCLE_EVENTS = Object.freeze(['qualified_lead', 'schedule', 'appointment_attended', 'treatment_completed']);
const key = value => String(value || '').trim().toLowerCase().replace(/[_\s-]/g, '');
const eventName = value => EVENTS.find(event => key(event) === key(value));

const allowedBy = (policy, event) => policy.events.includes(event) || policy.additionalEvents?.includes(event) === true;

module.exports = { CATALOG, EVENTS, EXACT_ACTION_EVENTS, ADDITIONAL_EVENTS, NATIVE_LIFECYCLE_EVENTS, eventName, allowedBy };

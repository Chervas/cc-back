'use strict';

const { CRM_MILESTONE_SOURCE } = require('./campaignWorkspaceSignalPolicy.service');
const { enqueueMetaLeadLifecycleSignal } = require('./metaLeadLifecycleJob.service');
const { rememberCommittedMetaSignals, rememberCommittedGoogleSignals } = require('./leadLifecycleConversion.service');
const { WEB_LEAD_SOURCES } = require('../lib/meta-web-attribution');
const { isGoogleWebLead, enqueueGoogleWebMilestone } = require('./campaignWorkspaceWebSignalJob.service');
const { workspaceActivationAvailable } = require('../lib/campaignWorkspaceRollout');

const ACTIVE_APPOINTMENTS = new Set(['pendiente', 'info_enviada', 'info_confirmada',
  'recordatorio_enviado', 'recordatorio_confirmado', 'cambio_solicitado', 'reprogramada']);
const nativeGoogle = lead => lead?.source === 'google_ads' && lead.external_source === 'google_lead_form';
function enabled(lead, { env }) {
  if (!lead) return false;
  const available = provider => workspaceActivationAvailable({ scope_type: 'clinic', scope_id: lead.clinica_id }, env, provider)
    || lead.grupo_clinica_id && workspaceActivationAvailable({ scope_type: 'group', scope_id: lead.grupo_clinica_id }, env, provider);
  return Boolean((nativeGoogle(lead) || isGoogleWebLead(lead)) && available('google_ads')
    || WEB_LEAD_SOURCES.includes(lead.source) && available('meta_ads'));
}
const scopeChanged = () => { throw Object.assign(new Error('La cita o el interesado han cambiado. Actualiza la vista.'),
  { status: 409, code: 'meta_crm_scope_changed' }); };

async function enqueueMilestones({ lead, appointment, qualified, transaction, dependencies }) {
  const google = nativeGoogle(lead);
  const enqueue = google
    ? dependencies.enqueueGoogle || require('./googleLeadLifecycleJob.service').enqueueGoogleLeadLifecycleSignal
    : dependencies.enqueue || enqueueMetaLeadLifecycleSignal;
  const results = [];
  const googleWebResults = [];
  const occurredAt = appointment?.created_at || lead.updated_at || (dependencies.now || (() => new Date()))();
  const events = [
    ...(qualified ? [{ eventName: 'qualified_lead', eventId: `lead-${lead.id}-qualified` }] : []),
    ...(appointment ? [{ eventName: 'schedule', eventId: `appointment-${appointment.id_cita}` }] : []),
  ];
  for (const event of events) {
    const milestone = { ...event, occurredAt, crmEventSource: CRM_MILESTONE_SOURCE };
    if (google || WEB_LEAD_SOURCES.includes(lead.source)) {
      const result = await enqueue({ leadId: Number(lead.id), clinicId: Number(lead.clinica_id), ...milestone }, { ...dependencies, transaction });
      results.push({ eventId: event.eventId, result });
    }
    if (!google && isGoogleWebLead(lead)) {
      const result = await (dependencies.enqueueGoogleWeb || enqueueGoogleWebMilestone)({ lead, ...milestone }, { ...dependencies, transaction });
      googleWebResults.push({ eventId: event.eventId, result });
    }
  }
  // Post-commit hooks reuse the durable result without another enqueue or provider call.
  transaction.afterCommit(() => {
    (google ? rememberCommittedGoogleSignals : rememberCommittedMetaSignals)(lead, results);
    rememberCommittedGoogleSignals(lead, googleWebResults);
  });
  return [...results, ...googleWebResults];
}

async function persistLeadWithCrmSignals({ lead, changes, appointment = null, dependencies = {} }) {
  const atomic = enabled(lead, dependencies);
  const expectedClinic = Number(lead.clinica_id);
  const persist = async transaction => {
    const options = transaction ? { transaction } : undefined;
    if (transaction) {
      if (appointment) await appointment.reload({ transaction, lock: transaction.LOCK.UPDATE });
      await lead.reload({ transaction, lock: transaction.LOCK.UPDATE });
      if (Number(lead.clinica_id) !== expectedClinic) scopeChanged();
    }
    if (appointment) {
      if (Number(appointment.clinica_id) !== expectedClinic
        || appointment.lead_intake_id != null && Number(appointment.lead_intake_id) !== Number(lead.id)
        || !ACTIVE_APPOINTMENTS.has(String(appointment.estado || '').trim().toLowerCase())) scopeChanged();
      if (Number(appointment.lead_intake_id) !== Number(lead.id)) {
        await appointment.update({ lead_intake_id: lead.id,
          ...(lead.campana_id && !appointment.campana_id ? { campana_id: lead.campana_id } : {}) }, options);
      }
    }
    const previousStatus = String(lead.status_lead || '').trim().toLowerCase();
    await lead.update(changes, options);
    const qualified = !!appointment || changes.status_lead === 'cualificado' && previousStatus !== 'cualificado';
    const results = transaction && qualified
      ? await enqueueMilestones({ lead, appointment, qualified, transaction, dependencies }) : [];
    return { previousStatus, results };
  };
  if (!atomic) return persist(null);
  const models = dependencies.models || require('../../models');
  return models.sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, persist);
}

async function enqueueCreatedAppointmentCrmSignals({ lead, appointment, transaction, dependencies = {} }) {
  if (!enabled(lead, dependencies)) return [];
  if (!transaction?.afterCommit) throw new Error('meta_crm_transaction_required');
  const expectedClinic = Number(lead.clinica_id);
  await lead.reload({ transaction, lock: transaction.LOCK.UPDATE });
  if (Number(lead.clinica_id) !== expectedClinic || Number(appointment.clinica_id) !== expectedClinic
    || Number(appointment.lead_intake_id) !== Number(lead.id)) scopeChanged();
  return enqueueMilestones({ lead, appointment, qualified: true, transaction, dependencies });
}

module.exports = { persistLeadWithCrmSignals, enqueueCreatedAppointmentCrmSignals };

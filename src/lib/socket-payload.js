'use strict';
const { SOCKET_EVENTS, positive } = require('../../services/platform-audit/src/realtime-contract');
const fields = {
  message: 'id conversation_id content direction message_type status sent_at sender_id',
  conversation: 'id unread_count pending_automation_attention pending_automation_count pending_automation_message_id automation_response_processing automation_response_processing_message_id automation_processing_stage automation_processing_status automation_processing_started_at automation_processing_deadline_at automation_action_appointment_id automation_action_appointment_status automation_intent automation_possible_urgency automation_needs_response automation_manual_action_required last_message last_message_at',
  lead: 'type lead_id clinic_id group_id campaign_id source channel status_lead created_at emitted_at call_initiated call_initiated_at call_outcome call_outcome_at call_outcome_appointment_id',
  appointment: 'appointment_id clinic_id patient_id lead_intake_id doctor_id instalacion_id tratamiento_id estado inicio fin updated_at created_at',
  availability: 'clinic_id',
  flow_execution: 'execution_id template_version_id status current_node_id wait_until trigger_type trigger_entity_type trigger_entity_id clinic_id group_id updated_at kind',
  notification: 'id title description time link useRouter icon read category categoryLabel event level clinicaId',
};
function project(input, names) {
  const out = {};
  for (const key of names.split(' ')) {
    let value = input?.[key]; if (value instanceof Date) value = value.toISOString();
    if (value === undefined) continue;
    if (!(value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)
      || typeof value === 'string' && Buffer.byteLength(value) <= 32768)) throw Error('realtime_payload_invalid');
    out[key] = value;
  }
  return out;
}
function packetFor(event, payload) {
  if (!SOCKET_EVENTS.includes(event) || !payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const family = event.split(':')[0];
  if (family === 'message' && (payload.metadata?.qa_cleanup === true || payload.metadata?.hide_from_quickchat === true)) return null;
  const resourceType = { message: 'conversation', conversation: 'conversation', lead: 'lead', appointment: 'appointment', availability: 'calendar', flow_execution: 'execution', notification: 'notification' }[family];
  const resourceId = payload[{ message: 'conversation_id', conversation: 'id', lead: 'lead_id', appointment: 'appointment_id', availability: 'clinic_id', flow_execution: 'execution_id', notification: 'id' }[family]];
  if (!positive(resourceId)) return null;
  if (event === 'lead:created' && payload.director_alert === true) {
    if (!positive(payload.clinic_id)) return null;
    return {
      event,
      body: { type: 'created', lead_id: Number(resourceId), clinic_id: Number(payload.clinic_id), director_alert: true,
        ...(positive(payload.followup_id) ? { followup_id: Number(payload.followup_id) } : {}) },
      resource: { type: resourceType, id: String(resourceId) },
    };
  }
  const body = project(payload, fields[family]);
  if (event === 'lead:created' && positive(payload.followup_id)) body.followup_id = Number(payload.followup_id);
  if (event === 'conversation:updated' && positive(payload.lead_assistant_processing_message_id)
      && Number.isSafeInteger(payload.lead_assistant_processing_until) && payload.lead_assistant_processing_until >= 0) {
    body.lead_assistant_processing_message_id = Number(payload.lead_assistant_processing_message_id);
    body.lead_assistant_processing_until = payload.lead_assistant_processing_until;
  }
  if (family === 'message') {
    body.realtime_refresh = true;
    if (require('./quickchat-bulk-visibility').isBulkOutbound(payload)) body.bulk_outbound = true;
    body.metadata = {};
    for (const key of ['phoneNumberId', 'phoneId', 'phone_number_id', 'phone_id']) {
      const value = payload.metadata?.[key];
      if (typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value)) body.metadata[key] = value;
    }
  }
  // Arbitrary provider metadata, resume_text, errors and execution snapshots never cross to browsers.
  if (family === 'flow_execution') {
    body.last_error = null;
    if (payload.template) body.template = project(payload.template, 'id template_key version name trigger_type');
    if (event === 'flow_execution:log') body.log = { ...project(payload.log, 'id node_id node_type status started_at finished_at'), error_message: null, audit_snapshot: null };
  }
  if (family === 'notification') {
    if(event==='notification:updated' && payload.data?.accessRevoked===true){
      return {event,body:{id:String(resourceId),read:true,title:'',description:'',data:{accessRevoked:true}},resource:{type:resourceType,id:String(resourceId)}};
    }
    body.data = project(payload.data, 'quickChatConversationId quickChatMessageId appointmentId leadId');
    const clinicalReminder=body.event==='clinical.follow_up_due' && payload.data?.kind==='patient_follow_up_reminder'
      && typeof payload.data.follow_up_id==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(payload.data.follow_up_id)
      && positive(payload.data.clinic_id) && Number(payload.data.clinic_id)===Number(body.clinicaId) && positive(payload.data.patient_id);
    if(clinicalReminder){
      body.data={kind:'patient_follow_up_reminder',follow_up_id:payload.data.follow_up_id,clinic_id:Number(body.clinicaId),patient_id:Number(payload.data.patient_id),
        displayMode:'persistent_alert',requiresAcknowledgement:true,reminder_active:payload.data.reminder_active===true,contentFormat:'text'};
      body.link=`/recordatorios?clinica_id=${body.data.clinic_id}&reminder=${body.data.follow_up_id}`;body.useRouter=true;
    }
    const mobileReview = ['automation.persistent_alert', 'automation.system_notification'].includes(body.event)
      && payload.data?.trigger_type === 'patient.mobile_verification_requested'
      && positive(payload.data?.request_event_id) && positive(payload.data?.patientId) && positive(body.clinicaId);
    // Reception's recipient-undeliverable alert uses the existing persistent
    // overlay. Only this proven, closed presentation contract crosses live
    // sockets: never expose execution snapshots, provider errors or arbitrary
    // notification metadata. The clinic is derived from the scoped DTO, not
    // from caller-supplied navigation data.
    if (body.event === 'automation.persistent_alert'
      && payload.data?.kind === 'appointment_whatsapp_delivery_failed'
      && payload.data?.displayMode === 'persistent_alert'
      && payload.data?.requiresAcknowledgement === true
      && positive(body.clinicaId)) {
      body.data.kind = 'appointment_whatsapp_delivery_failed';
      body.data.displayMode = 'persistent_alert';
      body.data.requiresAcknowledgement = true;
      body.data.clinicId = Number(body.clinicaId);
    }
    if (body.event === 'crm.call_back_reminder'
      && payload.data?.kind === 'lead_callback_reminder'
      && payload.data?.displayMode === 'persistent_alert'
      && payload.data?.requiresAcknowledgement === true
      && positive(body.data.leadId) && positive(body.clinicaId)) {
      body.data.kind = 'lead_callback_reminder';
      body.data.displayMode = 'persistent_alert';
      body.data.requiresAcknowledgement = true;
      body.data.clinicId = Number(body.clinicaId);
    }
    if (mobileReview) {
      // This domain review opens its exact patient, never an inherited chat.
      // Reconstruct the local URL rather than permitting arbitrary query strings.
      body.data = {
        trigger_type: 'patient.mobile_verification_requested', request_event_id: Number(payload.data.request_event_id),
        patientId: Number(payload.data.patientId), clinicId: Number(body.clinicaId),
        displayMode: payload.data.displayMode === 'persistent_alert' ? 'persistent_alert' : 'inbox',
        requiresAcknowledgement: payload.data.requiresAcknowledgement === true, resolved: payload.data.resolved === true,
      };
      body.link = `/pacientes/detalle/${body.data.patientId}/datos-personales?clinic_id=${body.data.clinicId}`;
    } else if(!clinicalReminder) {
      // Navigation must remain local; arbitrary URLs can carry credentials or exfiltrate user context.
      body.link = typeof body.link === 'string' && /^\/(?!\/)[a-zA-Z0-9/_-]*$/.test(body.link) ? body.link : null;
    }
  }
  if (family === 'message' && !positive(body.id)) return null;
  if (Buffer.byteLength(JSON.stringify(body)) > 49152) throw Error('realtime_payload_invalid');
  return { event, body, resource: { type: resourceType, id: String(resourceId) } };
}
module.exports = { packetFor };

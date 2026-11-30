'use strict';

const { directionEligibilitySql } = require('../services/leadManualDirectionEligibility.service');

// Temporary presentation filter, NOT an access policy or a PatientDirection role.
// Retire when the Director de pacientes workflow replaces this account workaround.
const TEMPORARY_FOCUSED_ACCOUNT = Object.freeze({
  userId: 44,
  email: 'maria.gonzalez@modmarketing.net',
});
const TEMPORARY_DIRECTOR_CLINICS = Object.freeze([66, 72, 77]);

function temporaryQuickChatEligibilitySql() {
  const clinicIds = TEMPORARY_DIRECTOR_CLINICS.join(',');
  const decisionAllows = `COALESCE((SELECT
      JSON_UNQUOTE(JSON_EXTRACT(qc_decision.attribution_steps, '$.lead_patient_attention_v1.decision')) = 'director'
      AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(qc_decision.attribution_steps, '$.lead_patient_attention_v1.director_user_id')), '') = '${TEMPORARY_FOCUSED_ACCOUNT.userId}'
    FROM LeadAttributionAudits AS qc_decision
    WHERE qc_decision.lead_intake_id = \`Conversation\`.\`lead_id\`
      AND JSON_UNQUOTE(JSON_EXTRACT(qc_decision.attribution_steps, '$.type')) = 'lead_patient_attention_v1'
      AND JSON_EXTRACT(qc_decision.attribution_steps, '$.lead_patient_attention_v1.version') = 1
      AND JSON_UNQUOTE(JSON_EXTRACT(qc_decision.attribution_steps, '$.lead_patient_attention_v1.decision')) IN ('director','clinic')
      AND JSON_UNQUOTE(JSON_EXTRACT(qc_decision.attribution_steps, '$.lead_patient_attention_v1.request_kind')) IN ('commercial','patient_care')
    ORDER BY qc_decision.id DESC LIMIT 1), 1)`;
  // DISTINCT materializes the matching handoffs once per statement. Events
  // without a lead belong only to that conversation and request generation.
  const handedOff = `EXISTS (
    SELECT 1 FROM (
      SELECT DISTINCT qc_attention.conversation_id, qc_attention.sent_at,
        JSON_UNQUOTE(JSON_EXTRACT(qc_attention.metadata, '$.clinic_id')) AS marker_clinic,
        JSON_UNQUOTE(JSON_EXTRACT(qc_attention.metadata, '$.lead_intake_id')) AS marker_lead
      FROM Messages AS qc_attention
      WHERE qc_attention.message_type = 'event'
        AND qc_attention.automation_delivery_key LIKE 'temporary-patient-direction:%'
        AND JSON_UNQUOTE(JSON_EXTRACT(qc_attention.metadata, '$.source')) = 'temporary_patient_direction'
        AND JSON_UNQUOTE(JSON_EXTRACT(qc_attention.metadata, '$.director_user_id')) = ${TEMPORARY_FOCUSED_ACCOUNT.userId}
        AND JSON_UNQUOTE(JSON_EXTRACT(qc_attention.metadata, '$.kind')) = 'temporary_patient_direction_handoff'
    ) AS markers
    WHERE markers.marker_clinic = Conversation.clinic_id
      AND (markers.marker_lead = Conversation.lead_id
        OR (COALESCE(markers.marker_lead, 'null') = 'null'
          AND markers.conversation_id = Conversation.id
          AND (markers.sent_at IS NULL OR markers.sent_at >= qc_lead.created_at)))
  )`;
  // Navae WhatsApp visibility only; responsibility and clinic/category ACLs remain separate.
  return `(\`Conversation\`.\`clinic_id\` NOT IN (${clinicIds})
    OR \`Conversation\`.\`channel\` = 'internal'
    OR (\`Conversation\`.\`clinic_id\` = 77 AND \`Conversation\`.\`channel\` = 'whatsapp')
    OR EXISTS (SELECT 1 FROM LeadAssistantSessions qs
      JOIN Messages qm ON qm.id = qs.origin_message_id AND qm.conversation_id = qs.conversation_id AND qm.direction = 'inbound'
      WHERE qs.conversation_id = Conversation.id AND qs.clinic_id = Conversation.clinic_id
        AND ((qs.state = 'human'
          AND JSON_UNQUOTE(JSON_EXTRACT(qm.metadata, '$.conversationAttention.destination')) IN ('patient_director','designated_staff')
          AND JSON_CONTAINS(qm.metadata, '${TEMPORARY_FOCUSED_ACCOUNT.userId}', '$.conversationAttention.recipientIds') = 1)
        OR (qs.state = 'operator'
          AND JSON_CONTAINS(qm.metadata, '${TEMPORARY_FOCUSED_ACCOUNT.userId}', '$.assistantOperator.actorId') = 1)))
    OR (Conversation.lead_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM LeadIntakes AS qc_lead WHERE qc_lead.id = \`Conversation\`.\`lead_id\`
          AND qc_lead.clinica_id = \`Conversation\`.\`clinic_id\`
          AND (qc_lead.asignado_a IS NULL OR qc_lead.asignado_a = ${TEMPORARY_FOCUSED_ACCOUNT.userId})
          AND qc_lead.archived_at IS NULL AND qc_lead.status_lead NOT IN ('descartado','acudio_cita','convertido')
          AND ${decisionAllows}
          AND NOT ${handedOff}
          AND ${directionEligibilitySql('qc_lead')}
      )))`;
}

function isTemporaryQuickChatFocusUser(actor) {
  return Number(actor?.userId) === TEMPORARY_FOCUSED_ACCOUNT.userId
    && String(actor?.email || '').trim().toLowerCase() === TEMPORARY_FOCUSED_ACCOUNT.email;
}

function temporaryQuickChatFocusSql(actor) {
  if (!isTemporaryQuickChatFocusUser(actor)) return null;
  // Server-pinned values only. Reads remain guarded by normal clinic/category ACLs.
  return temporaryQuickChatEligibilitySql();
}

function temporaryQuickChatListSql(actor, { patientId, leadId } = {}) {
  // Explicit contact reads remain subject to the normal category/clinic guards,
  // but bypass the habitual-list filter so appointment cards can open any allowed chat.
  if (patientId || leadId) return null;
  return temporaryQuickChatFocusSql(actor);
}

async function attachTemporaryQuickChatEligibility(conversations, actor, CitaPaciente) {
  if (!isTemporaryQuickChatFocusUser(actor)) return conversations;
  const ids = conversations.filter(c => TEMPORARY_DIRECTOR_CLINICS.includes(Number(c.clinic_id))
    && c.channel !== 'internal').map(c => Number(c.id)).filter(id => Number.isSafeInteger(id) && id > 0);
  const [eligible] = ids.length ? await CitaPaciente.sequelize.query(
    `SELECT \`Conversation\`.\`id\`, ${temporaryQuickChatEligibilitySql()} AS eligible
      FROM \`Conversations\` AS \`Conversation\` WHERE \`Conversation\`.\`id\` IN (:ids)`,
    { replacements: { ids } }
  ) : [[]];
  const byId = new Map(eligible.map(row => [Number(row.id), Boolean(Number(row.eligible))]));
  return conversations.map(c => ({
    ...c,
    quickchat_list_eligible: !TEMPORARY_DIRECTOR_CLINICS.includes(Number(c.clinic_id)) || c.channel === 'internal'
      || byId.get(Number(c.id)) === true,
  }));
}

module.exports = {
  isTemporaryQuickChatFocusUser,
  TEMPORARY_FOCUSED_ACCOUNT,
  TEMPORARY_DIRECTOR_CLINICS,
  temporaryQuickChatEligibilitySql,
  temporaryQuickChatFocusSql,
  temporaryQuickChatListSql,
  attachTemporaryQuickChatEligibility,
};

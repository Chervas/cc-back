'use strict';

const field = (alias, key) => `COALESCE(JSON_UNQUOTE(JSON_EXTRACT(${alias}.metadata, '$.${key}')), '')`;

function bulkOutboundSql(alias) {
  return `(${alias}.direction = 'outbound' AND (${field(alias, 'source')} = 'marketing_bulk_sends'
    OR ${field(alias, 'communication_purpose')} = 'review_request'))`;
}

function optOutNoticeSql(alias) {
  return `(${alias}.direction = 'outbound' AND ${alias}.message_type = 'event'
    AND ${field(alias, 'source')} = 'marketing_opt_out'
    AND ${field(alias, 'reason')} IN ('marketing_opt_out', 'communication_opt_out'))`;
}

function optOutMarkerSql(alias) {
  return `(${field(alias, 'bulk_whatsapp_opt_out.applied')} = 'true'
    OR (${field(alias, 'marketing_opt_out.applied')} = 'true'
      AND ${field(alias, 'marketing_opt_out.intent')} = 'marketing_opt_out'))`;
}

function optOutReplySql(alias, { historical = true, historicalIds = null } = {}) {
  const scopedIds = historicalIds?.length ? `OR ${alias}.id IN (:historicalOptOutIds)` : '';
  // Old replies may only have their persisted internal notice. Match its exact
  // inbound ID in this chat; a blocked contact's next message is still activity.
  const notice = historical && historicalIds === null ? `OR EXISTS (SELECT 1 FROM Messages qc_opt_out
    WHERE qc_opt_out.conversation_id = ${alias}.conversation_id AND ${optOutNoticeSql('qc_opt_out')}
      AND ${field('qc_opt_out', 'inbound_message_id')} = CAST(${alias}.id AS CHAR))` : scopedIds;
  return `(${alias}.direction = 'inbound' AND (${optOutMarkerSql(alias)} ${notice}))`;
}

function filteredMessageSql(alias, options) {
  return `(${bulkOutboundSql(alias)} OR ${optOutNoticeSql(alias)} OR ${optOutReplySql(alias, options)})`;
}

function historicalOptOutIdsSql() {
  return `SELECT DISTINCT reply.id FROM Messages notice
    JOIN Messages reply ON reply.id = CAST(${field('notice', 'inbound_message_id')} AS UNSIGNED)
      AND reply.conversation_id = notice.conversation_id
      AND ${field('notice', 'inbound_message_id')} = CAST(reply.id AS CHAR)
    WHERE notice.conversation_id IN (?) AND ${optOutNoticeSql('notice')}
      AND reply.direction = 'inbound' AND NOT ${optOutMarkerSql('reply')}`;
}

function quickChatHasLeadSql({ linkedHistory = false } = {}) {
  const direct = 'Conversation.lead_id IS NOT NULL';
  if (!linkedHistory) return direct;
  return `(${direct} OR (Conversation.channel = 'whatsapp' AND EXISTS (
    SELECT 1 FROM WhatsappConversationLinks qcl
    JOIN Conversations qc_member ON qc_member.id = qcl.conversation_id AND qc_member.clinic_id = qcl.clinic_id
    WHERE qcl.canonical_id = Conversation.id AND qcl.clinic_id = Conversation.clinic_id
      AND qcl.conversation_id <> qcl.canonical_id AND qc_member.lead_id IS NOT NULL)))`;
}

function quickChatActivitySql({ linkedHistory = false } = {}) {
  const direct = 'FROM Messages qm WHERE qm.conversation_id = Conversation.id';
  const linked = `FROM WhatsappConversationLinks qcl JOIN Messages qm ON qm.conversation_id = qcl.conversation_id
    WHERE qcl.canonical_id = Conversation.id AND qcl.clinic_id = Conversation.clinic_id
      AND qcl.conversation_id <> Conversation.id`;
  const suppressed = `AND ${filteredMessageSql('qm', { historical: false })}`;
  const lastActivity = (from, historical) => `SELECT MAX(COALESCE(qm.sent_at, qm.createdAt)) activity_at ${from}
    AND qm.message_type <> 'event' AND NOT ${filteredMessageSql('qm', { historical })}
    AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(qm.metadata, '$.qa_cleanup')), '') <> 'true'
    AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(qm.metadata, '$.hide_from_quickchat')), '') <> 'true'`;
  const ordinaryActivity = 'COALESCE(Conversation.last_message_at, Conversation.createdAt)';
  // Only scan for a historical match on threads with an old, unmatched notice.
  // New notices have an exact indexed inbound ID and the persisted reply marker.
  const hasLegacyNotice = from => `EXISTS (SELECT 1 ${from} AND ${optOutNoticeSql('qm')}
    AND NOT EXISTS (SELECT 1 FROM Messages qc_ack
      WHERE qc_ack.id = CAST(${field('qm', 'inbound_message_id')} AS UNSIGNED)
        AND qc_ack.conversation_id = qm.conversation_id AND ${optOutMarkerSql('qc_ack')}))`;
  const latestVisibleActivity = (from, linkedFrom) => {
    const activity = historical => linkedFrom
      ? `(SELECT MAX(activity_at) FROM LATERAL (${lastActivity(from, historical)} UNION ALL ${lastActivity(linkedFrom, historical)}) qa)`
      : `(${lastActivity(from, historical)})`;
    const hasNotice = linkedFrom ? `${hasLegacyNotice(from)} OR ${hasLegacyNotice(linkedFrom)}` : hasLegacyNotice(from);
    return `CASE WHEN ${hasNotice} THEN ${activity(true)} ELSE ${activity(false)} END`;
  };
  const directActivity = `WHEN EXISTS (SELECT 1 ${direct} ${suppressed}) THEN ${latestVisibleActivity(direct)}`;
  // Most WhatsApp conversations have no aliases. Only canonical chats with
  // another physical history need the union across both sets of messages.
  const mergedActivity = linkedHistory ? `
    WHEN (Conversation.id, Conversation.clinic_id) IN (
      SELECT canonical_id, clinic_id FROM WhatsappConversationLinks WHERE canonical_id <> conversation_id
    ) THEN CASE WHEN EXISTS (SELECT 1 ${direct} ${suppressed}) OR EXISTS (SELECT 1 ${linked} ${suppressed})
      THEN ${latestVisibleActivity(direct, linked)}
      ELSE ${ordinaryActivity} END` : '';
  return `CASE WHEN Conversation.channel <> 'whatsapp' THEN ${ordinaryActivity}
    ${mergedActivity}
    ${directActivity} ELSE ${ordinaryActivity} END`;
}

// A partial read can only narrow the already authorized list.
function parseChangedConversationIds(value) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > 850) return null;
  const parts = value.split(',');
  if (parts.length > 50 || !parts.every(id => /^[1-9][0-9]*$/.test(id) && Number.isSafeInteger(Number(id)))) return null;
  return [...new Set(parts.map(Number))];
}

function isBulkOutbound(message) {
  return message?.direction === 'outbound' && (message.metadata?.source === 'marketing_bulk_sends'
    || message.metadata?.communication_purpose === 'review_request');
}

module.exports = {
  bulkOutboundSql, filteredMessageSql, optOutReplySql, historicalOptOutIdsSql, quickChatActivitySql, quickChatHasLeadSql, isBulkOutbound, parseChangedConversationIds,
};

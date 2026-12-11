'use strict';

const individual = new Set([
  'whatsapp_contact_identity_conflict', 'review_attribution_held', 'review_care_messages_held',
  'review_care_snapshot_invalid', 'review_care_source_attribution_changed', 'review_care_evidence_required',
]);

async function isolateRecipient(item, work) {
  try {
    return await work(item);
  } catch (error) {
    if (!individual.has(error?.code)) throw error;
    await item.update({dispatch_status:'skipped', last_error_code:error.code, last_error_message:error.message});
    return {sent:false, skipped:true, error_code:error.code};
  }
}

// Bulk validation normally needs one read. Split only when it positively identifies
// a bad patient snapshot, and persist the exclusion before allowing other rows through.
async function validateBatch(items, validate) {
  try {
    await validate(items);
    return items;
  } catch (error) {
    if (error?.code !== 'review_care_snapshot_invalid') throw error;
    const valid = [];
    for (const item of items) {
      const result = await isolateRecipient(item, async () => { await validate([item]); return true; });
      if (result === true) valid.push(item);
    }
    return valid;
  }
}
module.exports = { isolateRecipient, validateBatch };

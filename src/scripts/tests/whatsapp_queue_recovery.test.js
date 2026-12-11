'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { paymentPause, confirmedRecovery, reason } = require('../../services/whatsappPaymentQueueRecovery.service');
const { isolateRecipient, validateBatch } = require('../../lib/whatsapp-recipient-dispatch');
const config = require('../../lib/whatsapp-configuration-template');
const dispatch = {status:'paused_config',paused_reason:reason,sender_origin_id:4,account_quality:{phone_number_id:'101'},paused_at:'2026-01-03T00:00:00Z'};
const asset = {id:4,isActive:true,phoneNumberId:'101',wabaId:'201',additionalData:{whatsappHealth:{can_send:true},payment:{
  previous_missing_error_code:131042,status:'active',last_success_status:'delivered',last_success_message_id:11,last_success_wamid:'test',last_success_at:'2026-01-04T00:00:00Z'}}};
test('only a receipt after the payment pause on the same active sender can release it', () => {
  assert.ok(confirmedRecovery(asset,dispatch));
  for (const change of [{stop_action:'pause'},{cancel_requested:true},{requires_admin_review:true},{provider_pause:true},
    {admin_resolution:{decision:'changes_required'}},{status:'cancelled'},{paused_reason:'paused_by_user'}]) assert.equal(paymentPause({...dispatch,...change}),false);
  for (const change of [{paused_at:'2026-01-05'},{payment_pause_origin_id:5},{payment_pause_phone_id:'102'}]) assert.equal(confirmedRecovery(asset,{...dispatch,...change}),false);
  for (const change of [{status:'unknown'},{last_success_status:'accepted'},{last_success_wamid:null},{last_error_code:131042}]) {
    const data=structuredClone(asset);Object.assign(data.additionalData.payment,change);assert.equal(confirmedRecovery(data,dispatch),false);
  }
  assert.equal(confirmedRecovery({...asset,isActive:false},dispatch),false);
});
test('a recipient hold is recorded before the next recipient proceeds, infrastructure errors propagate', async()=>{
  const results=[], stored=[];const rows=[1,2].map(n=>({n,update:async patch=>stored.push({n,...patch})}));
  for (const item of rows) results.push(await isolateRecipient(item,async row=>{
    if(row.n===1) throw Object.assign(Error('hold'),{code:'review_attribution_held'});
    return {sent:true};
  }));
  assert.deepEqual(results.map(r=>!!r.sent),[false,true]);assert.equal(stored.length,1);assert.equal(stored[0].dispatch_status,'skipped');
  await assert.rejects(isolateRecipient(rows[1],async()=>{throw Object.assign(Error('unavailable'),{code:'review_care_source_attribution_unavailable'});}),/unavailable/);
  const valid=await validateBatch(rows,async batch=>{if(batch.includes(rows[0]))throw Object.assign(Error('changed'),{code:'review_care_snapshot_invalid'});});
  assert.deepEqual(valid,[rows[1]]);assert.equal(stored[1].last_error_code,'review_care_snapshot_invalid');
});
test('the obligatory Spanish template is global and has one clinic field with a Meta example',()=>{
  const t=config.definition; assert(config.required(t));assert(t.is_generic&&t.is_active);
  assert(!config.required({...t,locale:'ca'}));assert.deepEqual(t.variables.map(v=>v.name),['nombre_clinica']);
  assert.deepEqual(t.body_text.match(/{{\d+}}/g),['{{1}}']);assert.equal(t.components[0].text,t.body_text);assert(t.components[0].example.body_text[0][0]);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {prepare, permits} = require('../../services/manualPromotionRequest.service');
const {withAuthors} = require('../../services/conversationMessageAuthors.service');

function fixture() {
  const ctx = {clinicId:1, conversationId:4, actorId:3, patientId:9, phone:'34600000000', phoneId:'201', template:'promo', language:'es'};
  const error = Object.assign(Error('opt_out'), {code:'AUTOMATION_COMMUNICATIONS_RESTRICTED', details:{scope:'marketing',restriction_id:99}});
  const rows = [{id:99,scope:'marketing',opted_out_at:new Date(1000),updated_at:new Date(1000)}];
  let existing = null;
  const models = {Conversation:{findByPk:async()=>({id:4})}, Message:{findOne:async()=>existing}, MarketingContactOptOut:{findAll:async()=>rows}};
  const options = {models, ctx, inputs:['promo','A'], check:async()=>{throw error;}, transaction:{LOCK:{UPDATE:'UPDATE'}}};
  return {ctx, error, rows, models, options, store: m=>{existing=m;}};
}
async function challenge(options) {
  let token;
  await assert.rejects(prepare(options), error=>{
    token = error.challenge; return error.code==='manual_promotion_confirmation_required' && !!token;
  });
  return {requestedByContact:true, challenge:token};
}
test('only the single operator-confirmed request can pass a current general marketing opt-out', async t => {
  const key = process.env.JWT_SECRET; process.env.JWT_SECRET='synthetic-manual-promotion-test';
  t.after(()=>{if(key===undefined)delete process.env.JWT_SECRET;else process.env.JWT_SECRET=key;});
  const f=fixture(), confirmation=await challenge(f.options);
  const approved=await prepare({...f.options,confirmation});
  const message={id:20,conversation_id:4,sender_id:3,message_type:'template',direction:'outbound',automation_delivery_key:approved.deliveryKey,
    metadata:{manual_promotion_request:approved.proof}};
  const check=(patch={},ctx={})=>permits({models:f.models,ctx:{...f.ctx,...ctx},message:{...message,...patch},error:f.error});
  assert.equal(await check(),true);
  assert.equal(await check({automation_delivery_key:null}),false);
  assert.equal(await check({sender_id:2}),false);
  for (const ctx of [{template:'otro'},{language:'ca'},{phone:'34600000044'},{phoneId:'202'},{clinicId:2}]) assert.equal(await check({},ctx),false);
  assert.equal(await permits({models:f.models,message,ctx:f.ctx,error:f.error,now:Date.now()+86401000}),false);
  assert.equal(await permits({models:f.models,message,ctx:f.ctx,error:Object.assign(Error(),{code:'WHATSAPP_CHANNEL_REFUSED'})}),false);
  f.rows[0].updated_at=new Date(5000);
  assert.equal(await check(),false);
  await assert.rejects(prepare({...f.options, confirmation}),{code:'manual_promotion_confirmation_changed'});
  f.store(message);
  assert.equal((await prepare({...f.options, confirmation})).existing,message);
  await assert.rejects(prepare({...f.options, confirmation,inputs:['another promo']}),{code:'manual_promotion_confirmation_changed'});
  assert.equal(f.rows[0].scope,'marketing');
});
test('no consent challenge for channel refusals, safety blocks, signed refusals or unrestricted sends', async () => {
  const f=fixture();
  assert.equal(await prepare({...f.options,check:async()=>{}}),null);
  for (const details of [{scope:'whatsapp_channel',restriction_id:9},{scope:'marketing',reason_code:'lopd_commercial_refused'}]) {
    const error=Object.assign(Error('restricted'),{code:'AUTOMATION_COMMUNICATIONS_RESTRICTED',details});
    await assert.rejects(prepare({...f.options,check:async()=>{throw error;}}),e=>e===error);
  }
  f.rows.push({id:100,scope:'whatsapp_channel'});
  await assert.rejects(prepare(f.options),e=>e===f.error);
});
test('each history page resolves only human authors with a single lookup', async () => {
  let reads=0;
  const model={Usuario:{findAll:async({where,attributes})=>{
    reads++;assert.deepEqual(where.id_usuario,[7]);assert.deepEqual(attributes,['id_usuario','nombre','apellidos']);
    return [{id_usuario:7,nombre:'Mar',apellidos:'Prueba'}];
  }}};
  const m={sender_id:7,direction:'outbound',message_type:'text'};
  const automated=[{...m,metadata:{source:'automations_v2'}},{...m,metadata:{kind:'mass_campaign_send'}},
    {...m,message_type:'event'},{...m,direction:'inbound'},{...m,sender_id:null}];
  const result=await withAuthors(model,[m,{...m,message_type:'template'},...automated]);
  assert.deepEqual(result.map(r=>r.sender_name),['Mar Prueba','Mar Prueba',...automated.map(()=>undefined)]);
  await withAuthors(model,automated);
  assert.equal(reads,1);
});

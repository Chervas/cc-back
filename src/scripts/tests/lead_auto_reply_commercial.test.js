'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const { Op } = require('sequelize');
const policy = require('../../services/leadAutoReplyFormPolicy.service');
const templates = require('../../lib/lead-form-whatsapp-templates');
const { socialAdCreativeSnapshot } = require('../../lib/social-ad-creative-snapshot');

test('a recent call belonging to the same clinic and contact excludes a new-looking lead', async () => {
  const created = new Date('2026-10-30T10:00:00Z');
  const lead = {id:5,clinica_id:72,telefono:'+34600888999',external_source:'meta_leadgen',created_at:created,status_lead:'nuevo'};
  const db = {
    Sequelize:{Op},
    LeadIntake:{findAll:async ({where})=>{
      assert.equal(where.clinica_id,72);
      assert(where.telefono[Op.in].includes('+34600888999'));
      assert.equal(+where[Op.or][0].call_initiated_at[Op.between][0],+created-3600000);
      return [{id:2}];
    }},
  };
  assert.deepEqual(await policy.inspect(db,lead),{eligible:false,reason:'nearby_call'});
  assert.equal((await policy.inspect(db,{...lead,call_initiated:true})).reason,'call_origin');
  assert.equal((await policy.inspect(db,{...lead,consentimiento_canal:{whatsapp:false}})).eligible,false);
});

test('keeps the verified identity of the form advertisement as structured data', async()=>{
  const lead={id:6,clinica_id:72,source:'meta_ads',external_source:'meta_leadgen',external_id:'609655'};
  const identity={version:1,provider:'meta_ads',ad_id:'99955544433',clinic_id:72,verified_by:'meta_graph',
    account_id:'123456',campaign_id:'456789',page_id:'789111',form_id:'987000'};
  const rows = [{identity,native_lead_id:lead.external_id}];
  const db={LeadAttributionAudit:{findAll:async()=>rows}};
  assert.deepEqual(await policy.adReference(db,lead),
    {provider:'meta_ads',ad_id:'99955544433',account_id:'123456',campaign_id:'456789'});
  assert.equal(await policy.adReference(db,{...lead,clinica_id:73}),null);
  rows.push({identity:{...identity,ad_id:'77755544433'},native_lead_id:lead.external_id});
  assert.equal(await policy.adReference(db,lead),null);
});

test('the ad header uses synchronized originals or covers from the exact ad only', async () => {
  const now = new Date();
  const reference = { provider:'meta_ads', ad_id:'100003', account_id:'100001', campaign_id:'100002' };
  const image = 'https://scontent.fbcdn.net/real-ad.jpg';
  const payload = socialAdCreativeSnapshot({ accountId:reference.account_id, now,
    ad:{ id:reference.ad_id, campaign_id:reference.campaign_id, adset_id:'100004',
      creative:{ sharing:{ version:1, kind:'IMAGE', image_url:image, thumbnail_url:image,
        original_media_url:null, body:'Fixture', title:'Synthetic ad', video_id:null, source_issue:null, has_variants:false } } } });
  assert.ok(payload);
  let row = { parent_id:'100004', creative_payload:payload };
  const db = { sequelize:{ query:async (sql,{replacements})=>{
    assert.match(sql,/asset\.isActive=1/);
    assert.equal(replacements.clinicId,72);
    return [row && replacements.campaignId === reference.campaign_id ? [row] : []];
  } } };
  assert.equal(await policy.adImage(db,72,reference,now),image);
  assert.equal(await policy.adImage(db,72,{...reference,campaign_id:'100005'},now),null);
  row.creative_payload.creative.image_url = image+'?expires=1';
  assert.equal(await policy.adImage(db,72,reference,now),null);
  row.creative_payload = {
    ...payload, version:2, creative:{ ...payload.creative, version:2, image_url:null, kind:null,
      thumbnail_url:image, source_issue:'creative_relationship_ambiguous', has_variants:true, copies:[],alternatives:[] },
  };
  assert.equal(await policy.adImage(db,72,reference,now),image);
  assert.equal(await policy.adImage(db,72,{...reference,ad_id:'100010'},now),null);
  row = null;
  assert.equal(await policy.adImage(db,72,reference,now),null);
});

test('new night templates attach the exact ad and use the same four replies with or without media', async () => {
  const image = 'https://scontent.fbcdn.net/actual-form-ad.jpg';
  const body = [{type:'body',parameters:[{type:'text',text:'Ana'},{type:'text',text:'Clínica Centro'}]}];
  const [_, night, plain] = templates.catalogDefinitions();
  const expected = ['Sí, por aquí','Mejor mañana','Llamadme cuando podáis','No, ya no me interesa'];
  assert.deepEqual(night.components.at(-1).buttons.map(item=>item.text), expected);
  assert.deepEqual(plain.components.at(-1).buttons.map(item=>item.text), expected);
  const chosen = { ...night, name:night.name+'_v2', id:12 };
  const binding = { image, templateId:12, wabaId:'2002' };
  assert.throws(()=>templates.formTemplateComponents(chosen,body,binding,'2003'), /lead_form_ad_image_required/);
  assert.throws(()=>templates.formTemplateComponents(chosen,body,null,'2002'), /lead_form_ad_image_required/);
  const components = templates.formTemplateComponents(chosen,body,binding,'2002');
  assert.equal(components[0].parameters[0].image.link,image);
  assert.deepEqual(templates.formTemplateComponents(plain,body,null,'2002'),components.slice(1));
  const options = components.slice(2).map(item=>item.parameters[0].payload);
  assert.deepEqual(options,['lead_form:accept','lead_form:later','lead_form:callback','lead_form:decline']);
});

test('callback and decline are bound to the actual template sent in the same WhatsApp account', async () => {
  const service = require('../../services/leadFormWhatsappChoice.service');
  const night = templates.catalogDefinitions()[1];
  const outbound = { id:4, metadata:{ source:'automations_v2', template_name:night.name, template_usage:'lead_auto_reply',
    lead_intake_id:123, wabaId:'8001', phoneNumberId:'8002',
    template_components:[{type:'button', parameters:[{type:'payload',payload:'lead_form:decline'}]}] } };
  const db = {Sequelize:{Op},Message:{findOne:async({where})=>{
    assert.equal(where['metadata.wamid'],'wamid.synthetic');
    assert.equal(where.conversation_id,9);
    return outbound;
  }}};
  const entry = { messageId:5, text:'No, ya no me interesa', wabaId:'8001', accountId:'8002',
    replyTo:'wamid.synthetic', buttonPayload:'lead_form:decline' };
  const conversation = {id:9};
  const check = input => service.resolve(db,conversation,input);
  assert.deepEqual(await check(entry),{choice:'decline',quotedId:4,leadId:123});
  assert.equal(await check({...entry,buttonPayload:null}),null);
  assert.equal(await check({...entry,accountId:'8003'}),null);
  assert.equal(await check({...entry,replyTo:null}),null);
  outbound.metadata.template_components = [];
  assert.equal(await check(entry),null);
});

function loadService(models) {
  const file = require.resolve('../../services/leadAutoReply.service');
  const load = Module.createRequire(file);
  const subject = new Module(file);
  subject.filename = file;
  subject.require = dependency => {
    if (models && dependency === '../../models') return models;
    return ['./jobRequests.service','./jobScheduler.service'].includes(dependency) ? {} : load(dependency);
  };
  subject._compile(fs.readFileSync(file,'utf8'),file);
  return subject.exports;
}

test('commercial definitions are additive and leave legacy graphs readable',()=>{
  const {normalizeConfig,buildManagedNodes} = loadService();
  const commercial=normalizeConfig({response_scope:'commercial',sources:['write','call'],bulk_followup_template_id:9});
  assert.deepEqual(commercial.sources,['write']);
  assert.equal(commercial.bulk_followup_template_id,9);
  assert.equal(buildManagedNodes(commercial).some(node=>node.id==='N8'),false);
  assert.equal(buildManagedNodes(normalizeConfig({sources:['write','call']})).some(node=>node.id==='N8'),true);
});

test('batch progress follows transport status when V2 records a successful send step', async () => {
  const summary = {total:5,execution_ids:[1,2,3,4,5],skipped:0};
  const executions = [
    {context:{outputs:{N9:{status:'success',message_id:101}}}},
    {context:{outputs:{N9:{status:'success',message_id:102}}}},
    {context:{outputs:{N9:{status:'success',message_id:103}}}},
    {context:{outputs:{social_assistant:{status:'success',outcome:'sent'}}}},
    {context:{outputs:{N9:{status:'success',reason:'nearby_call'}}}},
  ].map(execution=>({status:'completed',...execution}));
  const messages = [{id:101,status:'delivered'},{id:102,status:'pending'},{id:103,status:'failed'}];
  const db = {
    Sequelize:{Op},
    Conversation:{},
    JobRequest:{findByPk:async()=>({id:5,type:'lead_auto_reply_backfill',status:'completed',payload:{clinic_id:72},result_summary:summary})},
    FlowExecutionV2:{findAll:async ({where})=>{
      assert.equal(where.clinic_id,72);
      return executions;
    }},
    Message:{findAll:async ({where,include})=>{
      assert.deepEqual(where.id[Op.in],[101,102,103]);
      assert.equal(where.direction,'outbound');
      assert.equal(include[0].where.clinic_id,72);
      return messages;
    }},
  };
  const {getPendingBatchProgress} = loadService(db);
  const progress = ()=>getPendingBatchProgress({clinicId:72,jobId:5});
  const first=await progress();
  assert.deepEqual([first.sent,first.failed,first.skipped,first.pending,first.complete],[2,1,1,1,false]);
  messages[1].status='sent';
  const second=await progress();
  assert.deepEqual([second.sent,second.failed,second.skipped,second.pending,second.complete],[3,1,1,0,true]);
});

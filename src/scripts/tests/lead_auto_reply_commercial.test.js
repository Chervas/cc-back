'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const { Op } = require('sequelize');
const policy = require('../../services/leadAutoReplyFormPolicy.service');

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

test('only the advertising identity verified for this clinic is shown in a form template', async()=>{
  const lead={id:6,clinica_id:72,external_source:'meta_leadgen'};
  const identity={ad_id:'99955544433',clinic_id:72,verified_by:'meta_graph'};
  const db={LeadAttributionAudit:{findOne:async()=>({attribution_steps:{advertising_identity:identity}})}};
  assert.equal(await policy.adReference(db,lead),'https://www.facebook.com/ads/library/?id=99955544433');
  assert.equal(await policy.adReference(db,{...lead,clinica_id:73}),null);
  identity.ad_name='Un anuncio acreditado';
  assert.equal(await policy.adReference(db,lead),'Un anuncio acreditado');
});

test('commercial definitions are additive and leave legacy graphs readable',()=>{
  const file = require.resolve('../../services/leadAutoReply.service');
  const load = Module.createRequire(file);
  const subject = new Module(file);
  subject.filename = file;
  subject.require = dependency => ['./jobRequests.service','./jobScheduler.service'].includes(dependency) ? {} : load(dependency);
  subject._compile(fs.readFileSync(file,'utf8'),file);
  const {normalizeConfig,buildManagedNodes} = subject.exports;
  const commercial=normalizeConfig({response_scope:'commercial',sources:['write','call'],bulk_followup_template_id:9});
  assert.deepEqual(commercial.sources,['write']);
  assert.equal(commercial.bulk_followup_template_id,9);
  assert.equal(buildManagedNodes(commercial).some(node=>node.id==='N8'),false);
  assert.equal(buildManagedNodes(normalizeConfig({sources:['write','call']})).some(node=>node.id==='N8'),true);
});

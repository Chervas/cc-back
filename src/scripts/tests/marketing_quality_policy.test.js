'use strict';const test=require('node:test'),assert=require('node:assert/strict');const {approval,evaluate}=require('../../lib/marketing-quality-policy');
const list={id:1,clinica_id:31},dispatch={job_id:9,whatsapp_template_id:7,sender_snapshot:{asset_id:4,phone_number_id:'sender-a'},paused_reason:'opt_out_rate_high',quality_snapshot:{sent:77,opt_out_rate:3/77}};
const run=(d=dispatch,sent=77,optOut=3,limit=.03)=>evaluate({list,dispatch:d,sent,optOut,batchSize:1,maxOptOutRate:limit});
test('one global limit controls existing queues rather than their frozen per-queue limits',()=>{assert(run({...dispatch,max_opt_out_rate:.8}).paused);assert(!run(dispatch,77,3,.05).paused);});
test('individual authorization acknowledges only the reviewed baseline; new opt-outs are checked again',()=>{const d={...dispatch,quality_exception:approval(list,dispatch,10)};assert(!run(d).paused);assert(!run(d,87,3).paused);assert(run(d,78,4).warning);assert(run(d,79,5).paused);assert.equal(run(d).exception_applied,true);});
test('an exception is bound to clinic, queue, sender and template, never to provider holds',()=>{const a=approval(list,dispatch,10);for(const patch of [{started_at:'2026-11-01T18:00:00Z'},{whatsapp_template_id:8},{sender_snapshot:{asset_id:5}}])assert(run({...dispatch,...patch,quality_exception:a}).paused);assert(evaluate({list:{...list,id:2},dispatch:{...dispatch,quality_exception:a},sent:77,optOut:3,batchSize:1,maxOptOutRate:.03}).paused);assert.equal(approval(list,{...dispatch,paused_reason:'payment_blocked'},10),null);});
test('malformed or stale baselines cannot waive quality',()=>{assert(run({...dispatch,quality_exception:{version:1}}).paused);assert(!run(dispatch,0,0).paused);const a=approval(list,dispatch,10);assert(run({...dispatch,quality_exception:{...a,authorized_by:null}}).paused);});

test('one early opt-out warns, two pause, and the steady rate uses the configured batch', () => {
  const check = (sent, optOut, overrides = {}) => evaluate({ list, sent, optOut, batchSize:100, maxOptOutRate:.05, ...overrides });
  assert.equal(check(0,0).initial_remaining,10);
  assert.deepEqual(check(5,1).warning,{sent:5,opt_outs:1,window:10,pause_at:2});
  assert.equal(check(10,2).reason,'early_warmup_opt_out');
  assert(!check(10,1).paused);
  assert(!check(100,5).paused);
  assert.equal(check(100,6).reason,'opt_out_rate_high');
  assert(!check(2,2,{earlyWindow:0}).paused);
  assert(check(2,1,{earlyWindow:3,earlyLimit:1}).paused);
});

test('native resume may replace the runtime job without losing the authorization for this queue',()=>{const a=approval(list,dispatch,10);assert(!run({...dispatch,job_id:999,status:'queued',paused_reason:null,quality_exception:a}).paused);});

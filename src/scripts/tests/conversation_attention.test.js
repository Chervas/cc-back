'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { present } = require('../../services/conversationAttention.service');
const { events } = require('../../services/socialInboxEvents');
const { dmDeadline, startsFromDirectAd } = require('../../services/instagramMessagingWindow.service');
const { windowCheck } = require('../../services/socialInbox.service');
const names = new Map([[1,'Dirección'],[2,'Recepción'],[3,'Carmen']]);
const people = {director:1, reception:[2], designated:null};
const view = (state, data, actor, manager=true) => present({state,origin_message_id:13},data,people,names,actor,manager);

test('one current owner and role-specific interventions',()=>{
  const owner={assistantOperator:{actorId:1}};
  assert.deepEqual(view('active',{},1).actions,['take']);
  assert.deepEqual(view('active',{},3,false).actions,[]);
  assert.equal(view('operator',owner,1).mine,true);
  assert.equal(view('operator',owner,2).name,'Dirección');
  assert.deepEqual(view('operator',owner,2).actions,['request']);
  assert.deepEqual(view('operator',owner,1).actions,['reception']);
  assert.deepEqual(view('operator',{...owner,conversationAttention:{requester:2}},1).actions,['accept']);
  assert.deepEqual(view('operator',{},2).actions,['take']);
  assert.deepEqual(view('human',{conversationAttention:{destination:'patient_director',reason:'patient'}},2).actions,[]);
  assert.deepEqual(view('human',{conversationAttention:{destination:'reception',reason:'help'}},2).actions,['take']);
  assert.deepEqual(view('unassigned',{conversationAttention:{destination:'unassigned'}},3,false).actions,[]);
  assert.equal(view('active',owner,1).mine,false);
});

test('Instagram windows use a verified click-to-direct start and never extend it on another reply', async()=>{
  const DAY=86400000, at=Date.now()-4*DAY;
  const thread={id:5,channel:'instagram',social_account_id:'100',contact_id:'200',last_inbound_at:null};
  const envelope=(ref,other={})=>({object:'instagram',entry:[{id:'100',messaging:[{sender:{id:'200'},recipient:{id:'100'},timestamp:at,message:{mid:'first',text:'Hola',referral:ref},...other}]}]});
  const referral={source:'ADS',type:'OPEN_THREAD',ad_id:'300'};
  const [e]=events(envelope(referral));
  assert.equal(e.directAdId,'300');assert.equal(events(envelope(referral),{history:true})[0].directAdId,undefined);
  assert.equal(events(envelope({...referral,source:'SHORTLINK'}))[0].directAdId,undefined);
  assert.equal(events(envelope(referral,{sender:{id:'100'},recipient:{id:'200'}}))[0].directAdId,undefined);
  const db={Sequelize:require('sequelize'),Message:{findOne:async()=>({metadata:{social:{...e,startedFromDirectAd:true}}})}};
  assert.equal(await startsFromDirectAd(db,thread,e),true);
  thread.last_inbound_at=new Date(at);
  assert.equal(await startsFromDirectAd(db,thread,{...e,at:new Date(at+3*DAY).toISOString()}),false);
  assert.equal(await dmDeadline(db,thread,at+6*DAY),at+7*DAY);
  assert.equal(windowCheck(thread,null,at+7*DAY,await dmDeadline(db,thread,at+7*DAY)).reason,'dm_window_closed');
  db.Message.findOne=async()=>null;
  assert.equal(await dmDeadline(db,thread,at+2*DAY),at+DAY);
  assert.equal(windowCheck(thread,null,at+DAY).reason,'dm_window_closed');
  const comment={conversation_id:5,metadata:{social:{...e,type:'comment'}}};
  assert.equal(windowCheck(thread,comment,at+7*DAY-1).available,true);
  assert.equal(windowCheck(thread,comment,at+7*DAY).reason,'comment_window_closed');
});

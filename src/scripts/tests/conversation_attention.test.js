'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { present, attentionParticipants, directorBadge } = require('../../services/conversationAttention.service');
const { events } = require('../../services/socialInboxEvents');
const { dmDeadline, startsFromDirectAd } = require('../../services/instagramMessagingWindow.service');
const { windowCheck } = require('../../services/socialInbox.service');
const people = {director:1, reception:[2], designated:null};
const names = attentionParticipants([{id_usuario:1,nombre:'Dirección'},{id_usuario:2,nombre:'Recepción'},{id_usuario:3,nombre:'Carmen'}],people,7);
const view = (state, data, actor, manager=true) => present({state,origin_message_id:13},data,people,names,actor,manager);

test('one current owner and role-specific interventions',()=>{
  const owner={assistantOperator:{actorId:1}};
  assert.deepEqual(view('active',{},1).actions,['take']);
  assert.deepEqual(view('active',{},3,false).actions,[]);
  assert.equal(view('operator',owner,1).mine,true);
  assert.equal(view('operator',owner,2).name,'Dirección');
  assert.deepEqual(view('operator',owner,2).actions,['take']);
  assert.deepEqual(view('operator',owner,1).actions,['reception']);
  assert.deepEqual(view('operator',{...owner,conversationAttention:{requester:2}},1).actions,['reception']);
  assert.deepEqual(view('operator',{},2).actions,['take']);
  assert.deepEqual(view('human',{conversationAttention:{destination:'patient_director',reason:'patient'}},2).actions,['take']);
  assert.deepEqual(view('human',{conversationAttention:{destination:'reception',reason:'help'}},2).actions,['take']);
  assert.deepEqual(view('unassigned',{conversationAttention:{destination:'unassigned'}},3,false).actions,[]);
  assert.equal(view('active',owner,1).mine,false);
});

test('two people named Alex can identify the actual holder; an old pending receipt never adds an approval action', () => {
  const staff = {director:35, reception:[20], designated:null};
  const users = attentionParticipants([{id_usuario:1,nombre:'Alex'}, {id_usuario:35,nombre:'Alex'}, {id_usuario:20,nombre:'Luz'}], staff);
  const project = (owner, actor, canManage = true) => present({state:'operator',origin_message_id:9},
    {assistantOperator:{actorId:owner},conversationAttention:{requester:35}}, staff, users, actor, canManage);
  assert.deepEqual(project(1,35).actions,['take']);
  assert.deepEqual(project(1,1).actions,['director']);
  assert.equal(project(1,35).nameRole,'admin');
  assert.deepEqual(project(35,20,false).actions,[]);
  assert.equal(project(35,35).mine,true);
  assert.equal(project(35,1).nameRole,'director');
  assert.equal(project(35,1).director,true);
});

test('people sharing both a name and a role can still be told apart', () => {
  const users = attentionParticipants([{id_usuario:21,nombre:'Alex',apellidos:'Río'},
    {id_usuario:22,nombre:'Alex',apellidos:'Sol'}, {id_usuario:23,nombre:'Alex',apellidos:'Sol'},
    {id_usuario:24,nombre:'Luz'}],{director:null,reception:[21,22,23],designated:null},7);
  assert.deepEqual(users.get(21),{name:'Alex Río',role:'reception',qualifier:'reception'});
  assert.equal(users.get(22).name,'Alex Sol #22');
  assert.equal(users.get(23).name,'Alex Sol #23');
  assert.equal(users.get(24).qualifier,null);
});

test('list and detail color only the actual clinic director or named recipient', () => {
  const people = {director:44, reception:[2], designated:3};
  const participants = attentionParticipants([44,2,3].map(id => ({id_usuario:id,nombre:'Person '+id})),people);
  for (const [state,destination,id,expected] of [
    ['human','patient_director',44,true], ['human','designated_staff',44,true], ['human','designated_staff',3,false],
    ['human','reception',44,false], ['human','patient_director',null,false], ['unassigned','unassigned',null,false],
    ['operator',null,44,true], ['operator',null,2,false], ['active',null,44,false],
  ]) {
    const record = {state,destination,operatorId:id,recipientId:id};
    const detail = present({state,origin_message_id:17}, {assistantOperator:{actorId:id},
      conversationAttention:{destination,recipientIds:id ? [id] : []}},people,participants,2,true);
    assert.equal(directorBadge(record,44),expected);
    assert.equal(detail.director,expected);
    assert.equal(directorBadge(record,null),false);
  }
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

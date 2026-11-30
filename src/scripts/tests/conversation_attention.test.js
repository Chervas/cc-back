'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { present, attentionParticipants } = require('../../services/conversationAttention.service');
const { TEMPORARY_FOCUSED_ACCOUNT, TEMPORARY_DIRECTOR_CLINICS } = require('../../lib/temporary-quickchat-focus');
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
  assert.deepEqual(view('operator',owner,2).actions,['request']);
  assert.deepEqual(view('operator',owner,1).actions,['reception']);
  assert.deepEqual(view('operator',{...owner,conversationAttention:{requester:2}},1).actions,['accept']);
  assert.deepEqual(view('operator',{},2).actions,['take']);
  assert.deepEqual(view('human',{conversationAttention:{destination:'patient_director',reason:'patient'}},2).actions,[]);
  assert.deepEqual(view('human',{conversationAttention:{destination:'reception',reason:'help'}},2).actions,['take']);
  assert.deepEqual(view('unassigned',{conversationAttention:{destination:'unassigned'}},3,false).actions,[]);
  assert.equal(view('active',owner,1).mine,false);
});

test('two accounts with the same display name see one owner until that owner accepts', () => {
  const staff = { director: 35, reception: [20], designated: null };
  const users = attentionParticipants([{id_usuario:1,nombre:'Alex'}, {id_usuario:35,nombre:'Alex'}, {id_usuario:20,nombre:'Luz'}],staff,7);
  const project = (data, actor, manage = true) => present({state:'operator',origin_message_id:9},data,staff,users,actor,manage);
  const requested = {assistantOperator:{actorId:1},conversationAttention:{requester:35,revision:1}};
  const owner = project(requested,1), applicant = project(requested,35), observer = project(requested,20,false);
  assert.equal(owner.mine,true);
  assert.equal(owner.requestedByRole,'director');
  assert.deepEqual(owner.actions,['accept']);
  assert.equal(applicant.name,'Alex');
  assert.equal(applicant.nameRole,'admin');
  assert.equal(applicant.director,false);
  assert.equal(applicant.requestMine,true);
  assert.deepEqual(applicant.actions,[]);
  assert.equal(observer.mine,false); assert.equal(observer.requestMine,false);
  assert.equal(observer.requestedByRole,'director'); assert.deepEqual(observer.actions,[]);
  const accepted = {assistantOperator:{actorId:35},conversationAttention:{requester:null,revision:2}};
  assert.equal(project(accepted,35).mine,true);
  assert.equal(project(accepted,1).director,true);
  assert.equal(project(accepted,1).nameRole,'director');
  assert.equal(project(accepted,1).requestedBy,null);
  assert.deepEqual(project(accepted,1).actions,['request']);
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

test('the director badge follows the named recipient, including a verified temporary director', () => {
  const { userId, email } = TEMPORARY_FOCUSED_ACCOUNT;
  const staff = {director:null,reception:[],designated:userId};
  const row = {id_usuario:userId,nombre:'Alex',email_usuario:email};
  const project = (clinic, staffRow) => present({state:'human',origin_message_id:9},
    {conversationAttention:{destination:'designated_staff',recipientIds:[userId]}},staff,
    attentionParticipants([staffRow],staff,clinic),userId,true);
  assert.equal(project(TEMPORARY_DIRECTOR_CLINICS[0],row).director,true);
  for (const state of [project(9,row),project(TEMPORARY_DIRECTOR_CLINICS[0],{...row,email_usuario:'test@example.invalid'})]) {
    assert.equal(state.name,'Alex'); assert.equal(state.director,false); assert.deepEqual(state.actions,['take']);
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

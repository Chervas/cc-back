'use strict';

const assert = require('node:assert/strict');
const D = require('sequelize');
const { withIsolatedCampaignMysql } = require('./fixtures/isolated_campaign_mysql.fixture');

withIsolatedCampaignMysql(async ({ sql, models, report }) => {
  process.env.JWT_SECRET = 'fictitious-local-mysql-test';
  models.Conversation = sql.define('Conversation', { id: { type:D.INTEGER, primaryKey:true } }, { tableName:'Conversations' });
  models.Message = require('../../../models/message')(sql,D);
  models.MarketingContactOptOut = require('../../../models/marketingcontactoptout')(sql,D);
  await sql.sync();
  const ctx = { actorId:3, conversationId:4, clinicId:1, phone:'34600000000', phoneId:'201', template:'promo',language:'es' };
  await models.Conversation.create({id:ctx.conversationId});
  const refusal = await models.MarketingContactOptOut.create({clinica_id:1,phone_digits:ctx.phone,scope:'marketing',status:'active'});
  const request = require('../../services/manualPromotionRequest.service');
  const scope = require('../../services/marketingOptOut.service');
  const check = () => scope.assertStoredCommunicationAllowed({clinicId:1,phone:ctx.phone,scope:'marketing'});
  const options = {models,ctx,inputs:['a test promo'],check};
  let confirmation;
  await assert.rejects(sql.transaction(transaction => request.prepare({...options,transaction})), error=>{
    confirmation={challenge:error.challenge,requestedByContact:true};
    return error.code==='manual_promotion_confirmation_required' && !!error.challenge;
  });
  assert.equal(await models.Message.count(),0);
  const post = () => sql.transaction(async transaction => {
    const prepared=await request.prepare({...options,confirmation,transaction});
    if (prepared.existing) return prepared.existing;
    return models.Message.create({conversation_id:4,sender_id:3,direction:'outbound',message_type:'template',
      status:'pending',automation_delivery_key:prepared.deliveryKey,metadata:{manual_promotion_request:prepared.proof}}, {transaction});
  });
  const submitted=await Promise.all([post(),post(),post()]);
  assert.equal(new Set(submitted.map(row=>row.id)).size,1);
  assert.equal(await models.Message.count(),1);
  const message=submitted[0], args={clinicId:1,phone:ctx.phone,scope:'marketing',
    manualRequest:{message,phoneId:'201',template:'promo',language:'es'}};
  await scope.assertStoredCommunicationAllowed(args);
  await scope.assertAutomationCommunicationAllowed(args);
  await assert.rejects(check(),{code:'AUTOMATION_COMMUNICATIONS_RESTRICTED'});
  await assert.rejects(scope.assertStoredCommunicationAllowed({...args,manualRequest:{...args.manualRequest,phoneId:'202'}}),{code:'AUTOMATION_COMMUNICATIONS_RESTRICTED'});
  await refusal.update({inbound_message_id:19,opted_out_at:new Date(Date.now()+1000)});
  await assert.rejects(scope.assertAutomationCommunicationAllowed(args),{code:'AUTOMATION_COMMUNICATIONS_RESTRICTED'});
  assert.equal((await refusal.reload()).status,'active');
  report.checks.push('Scoped confirmation with three concurrent submissions, normal worker and transport restrictions, renewed refusal and no provider calls.');
}).catch(e=>{console.error(e);process.exitCode=1;});

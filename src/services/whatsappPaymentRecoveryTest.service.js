'use strict';

const { normalizePhoneDigits, normalizePhoneE164 } = require('../lib/phone');
const paymentProbe = require('../lib/whatsapp-payment-recovery-probe');
const { buildWhatsappTemplateVariableContract } = require('../lib/whatsapp-template-contract');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const TEST_SENDER = 'Clinicaclick (prueba, ignora este mensaje)';
const { family: CONFIGURATION_TEMPLATE_FAMILY } = require('../lib/whatsapp-configuration-template');
const fail = (code, status = 409, details = {}) => { throw Object.assign(Error(code), { code, status, statusCode:status, details }); };
const plain = value => value?.get ? value.get({plain:true}) : value;
const object = value => value && typeof value === 'object' ? value : {};

function createService({ db = require('../../models'), bulk = require('./marketingBulkSends.service'),
  broker = require('../lib/whatsappAuthorizedBrokerClient'), health = require('./whatsappAccountHealth.service'),
  payment = require('./whatsappPaymentStatus.service'), manual = require('../lib/whatsappManualDisconnect'),
  evidence = require('./whatsappConfigurationTestEvidence.service'),
  authorize, now = () => new Date() } = {}) {
  async function context({ clinicId, phoneNumberId, userId }) {
    if (!Number.isSafeInteger(clinicId) || clinicId <= 0 || !/^[1-9][0-9]{0,31}$/.test(String(phoneNumberId || ''))
      || !Number.isSafeInteger(userId) || userId <= 0) fail('payment_test_scope_required',400);
    if (!authorize || !await authorize({clinicId,userId})) fail('payment_test_forbidden',403);
    const asset = await db.ClinicMetaAsset.findOne({where:{assetType:'whatsapp_phone_number',phoneNumberId,isActive:true}});
    const clinic = await db.Clinica.findByPk(clinicId,{attributes:['id_clinica','grupoClinicaId','nombre_clinica'],raw:true});
    if (!asset || !clinic || !(asset.assignmentScope === 'clinic' && Number(asset.clinicaId) === clinicId
      || asset.assignmentScope === 'group' && Number(asset.grupoClinicaId) === Number(clinic.grupoClinicaId) && Number(clinic.grupoClinicaId)>0)) fail('payment_test_phone_not_found',404);
    const binding = await broker.binding(clinicId,Number(asset.id),asset);
    const sendingEnabled = binding?.sendEnabled === true && !asset.additionalData?.routing_disabled && !manual.current(asset,binding);
    const snapshot = health.summarizeAssetHealth(asset);
    const paymentSnapshot = payment.derivePaymentSnapshot(asset.additionalData || {});
    let availability = paymentProbe.availability({asset,health:snapshot,now:now()});
    if (!sendingEnabled) availability = {allowed:false,reason:'payment_probe_sender_unavailable'};
    const configurationTest = await evidence.createService({db,now}).read(asset,binding);
    const mode = paymentSnapshot.status === 'missing_payment_method' || paymentSnapshot.status === 'active' ? 'recovery' : 'configuration';
    const dedicatedCatalog = await db.WhatsappTemplateCatalog?.findOne({where:{family_key:CONFIGURATION_TEMPLATE_FAMILY,locale:'es',is_active:true},raw:true});
    let template = dedicatedCatalog ? await db.WhatsappTemplate.findOne({where:{waba_id:asset.wabaId,
      catalog_template_id:dedicatedCatalog.id,language:'es',status:'APPROVED',is_active:true},order:[['id','DESC']]}) : null;
    const dedicated = !!template;
    if (!template) template = await db.WhatsappTemplate.findOne({where:{waba_id:asset.wabaId,catalog_template_id:114,language:'es',status:'APPROVED',is_active:true},order:[['id','DESC']]});
    const components = Array.isArray(template?.components) ? template.components : [];
    const body = components.find(part => String(part.type).toUpperCase() === 'BODY')?.text;
    const variables = buildWhatsappTemplateVariableContract(plain(template));
    const compatible = !!body && components.length === 1
      && variables.map(variable => variable.name).join(',') === (dedicated ? 'nombre_clinica' : 'nombre_paciente,usuario_nombre,nombre_clinica')
      && [...body.matchAll(/\{\{\s*([0-9]+)\s*\}\}/g)].map(match => match[1]).join(',') === (dedicated ? '1' : '1,2,3');
    if (!compatible) availability = {allowed:false,reason:'payment_probe_template_unavailable'};
    const params = dedicated ? [clinic.nombre_clinica] : ['Prueba',TEST_SENDER,clinic.nombre_clinica];
    const preview = compatible ? body.replace(/\{\{\s*([0-9]+)\s*\}\}/g,(_,index) => params[Number(index)-1]) : null;
    return { asset,clinic,template,availability,paymentSnapshot,health:snapshot,preview,mode,configurationTest,sendingEnabled };
  }
  async function previous(input, asset, latest = false, state = null) {
    if (!input.requestId && !latest) return null;
    if (input.requestId && (typeof input.requestId !== 'string' || !UUID.test(input.requestId))) fail('payment_test_request_invalid',400);
    const list = await db.MarketingPatientList.findOne({where:{clinica_id:input.clinicId,created_by:input.userId,
      source:'whatsapp_payment_recovery_test',...(input.requestId ? {'criteria.request_id':input.requestId}
        : {'criteria.sender_origin_id':Number(asset.id),'criteria.phone_number_id':asset.phoneNumberId,
          'criteria.waba_id':asset.wabaId,'criteria.authorization_id':asset.whatsappAuthorizationId || null,
          'criteria.payment_test_mode':state.mode})},order:[['id','DESC']]});
    if (!list) return null;
    if (Number(list.criteria?.sender_origin_id) !== Number(asset.id) || list.criteria?.phone_number_id !== asset.phoneNumberId
      || list.criteria?.waba_id !== asset.wabaId
      || Object.hasOwn(list.criteria || {},'authorization_id') && list.criteria.authorization_id !== (asset.whatsappAuthorizationId || null)
      || !Object.hasOwn(list.criteria || {},'authorization_id') && asset.whatsappAuthorizationId) fail('payment_test_binding_changed');
    if (input.to && normalizePhoneDigits(input.to) !== list.criteria?.probe_to) fail('payment_test_request_conflict');
    const message = await db.Message.findOne({where:{'metadata.list_id':list.id,'metadata.kind':'mass_campaign_test'},order:[['id','DESC']]});
    if (message && (Number(message.metadata?.sender_origin_id) !== Number(asset.id)
      || message.metadata?.phoneNumberId !== asset.phoneNumberId || message.metadata?.wabaId !== asset.wabaId)) fail('payment_test_binding_changed');
    if (!input.requestId && state?.mode === 'recovery' && ['delivered','read','failed'].includes(message?.status)) {
      const payment = asset.additionalData?.payment || {};
      const failureId = Number(payment.last_message_id), testId = Number(message.id);
      const failureAt = Date.parse(payment.last_detected_at || '');
      const terminalAt = Date.parse(message.updatedAt || message.createdAt || '');
      const idsKnown = Number.isSafeInteger(failureId) && failureId > 0 && Number.isSafeInteger(testId) && testId > 0;
      // A later normal-send rejection starts a new recovery cycle. Keep the
      // current failed attempt and uncertain outcomes pinned to their UUID.
      const laterFailure = idsKnown ? failureId > testId
        : Number.isFinite(failureAt) && Number.isFinite(terminalAt) && failureAt > terminalAt;
      if (laterFailure) return null;
    }
    return {list,message};
  }
  function result(state, previousTest = null, noMessage = false) {
    const message = plain(previousTest?.message);
    const metadata = object(message?.metadata);
    const error = Array.isArray(metadata.wa_error) ? metadata.wa_error[0] : metadata.error?.error || metadata.error;
    const mode = previousTest?.list.criteria?.payment_test_mode || state.mode;
    const waiting = metadata.dispatch_wait;
    return { success:true,available:state.availability,health:state.health,payment_status:state.paymentSnapshot.status,
      mode,configuration_test:state.configurationTest,
      delivery_confirmed:state.configurationTest.verified === true
        && (!previousTest || Number(state.configurationTest.app_message_id) === Number(message?.id)),
      recovered:mode === 'recovery' && state.paymentSnapshot.status === 'active' && state.health.can_send === true,
      sender: { asset_id:Number(state.asset.id),waba_id:state.asset.wabaId,authorization_id:state.asset.whatsappAuthorizationId || null,
        sending_enabled:state.sendingEnabled,phone_number_id:state.asset.phoneNumberId, phone:state.asset.additionalData?.display_phone_number || state.asset.metaAssetName,
        name:state.asset.waVerifiedName || state.clinic.nombre_clinica },
      preview:state.preview,template_name:state.template?.name || null,template_category:state.template?.category || null,
      ...(previousTest ? {request_id:previousTest.list.criteria.request_id,app_message_id:message?.id || null,
        message_status:message?.status || (noMessage ? 'not_sent' : 'unknown'),error_code:Number(error?.code) || null,
        ...(['waiting','reconciling'].includes(waiting?.state) && message?.status === 'pending'
          ? { transport_state: waiting.state, next_attempt_at: waiting.next_attempt_at || null } : {})} : {}) };
  }
  const lockName = assetId => `cc-wa-payment-test:${Number(assetId)}`;

  async function get(input) {
    const state = await context(input);
    let stored = await previous(input,state.asset,true,state);
    let noMessage = false;
    if (stored && !stored.message) {
      const [rows] = await db.sequelize.query('SELECT IS_FREE_LOCK(:lock) AS idle', { replacements: { lock: lockName(state.asset.id) } });
      if (Number(rows[0]?.idle) === 1) {
        stored = await previous({ ...input, requestId: stored.list.criteria.request_id }, state.asset);
        noMessage = !!stored && !stored.message;
      }
    }
    const output = result(state, stored, noMessage);
    if (!input.requestId && output.available.allowed && !output.delivery_confirmed && !output.recovered) {
      const user = await db.Usuario?.findByPk(input.userId, { attributes: ['telefono'], raw: true });
      const suggested = normalizePhoneE164(user?.telefono);
      if (/^\+[1-9][0-9]{9,14}$/.test(suggested || '')) output.suggested_to = suggested;
    }
    return output;
  }
  async function send(input) {
    if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) fail('payment_test_request_invalid',400);
    const to = normalizePhoneDigits(input.to);
    if (typeof input.to !== 'string' || input.to.length > 32 || !/^[+0-9 ()-]+$/.test(input.to)
      || !to || !/^\d{10,15}$/.test(to)) fail('payment_test_phone_invalid',400);
    const prepare = async () => {
      try { return await context(input); }
      catch (error) {
        if (error?.code === 'rate_limited') fail('payment_test_rate_limited', 429, { retry_after_seconds: 60 });
        throw error;
      }
    };
    const initial = await prepare();
    return db.sequelize.transaction(async transaction => {
      const lock = lockName(initial.asset.id);
      const [rows] = await db.sequelize.query('SELECT GET_LOCK(:lock,0) AS acquired',{replacements:{lock},transaction});
      if (Number(rows[0]?.acquired) !== 1) fail('payment_test_in_progress');
      try {
        const state = await prepare();
        const existing = await previous(input,state.asset);
        if (existing) return result(state,existing,!existing.message);
        if (!state.availability.allowed) fail(state.availability.reason,409,state.availability);
        const scope = {scope:'clinic',clinicIds:[input.clinicId]};
        const list = await db.MarketingPatientList.create({name:'Comprobacion de pago WhatsApp',objective_id:'mass_sends',
          source:'whatsapp_payment_recovery_test',status:'archived',scope_type:'clinic',clinica_id:input.clinicId,
          created_by:input.userId,channel:'whatsapp',counters:{total:0,ready:0},criteria:{record_kind:'campaign',
            whatsapp_payment_recovery_test:true,request_id:input.requestId,probe_to:to,sender_origin_id:Number(state.asset.id),
            payment_test_mode:state.mode,authorization_id:state.asset.whatsappAuthorizationId || null,
            phone_number_id:state.asset.phoneNumberId,waba_id:state.asset.wabaId,whatsapp_template_id:state.template.id,
            template_usage:'manual_patient_contact',template_commercial:false,sender_name:TEST_SENDER}});
        const item = await db.MarketingPatientListItem.create({list_id:list.id,clinica_id:input.clinicId,paciente_id:null,
          name:'Prueba de conexion',phone:null,status:'test_sample',selected:false,custom_fields:{
            nombre:'Prueba',nombre_paciente:'Prueba',
            usuario_nombre:TEST_SENDER,nombre_remitente:TEST_SENDER,nombre_clinica:state.clinic.nombre_clinica}});
        try {
          await bulk.sendTest(scope,list.id,{to,item_id:item.id,clinic_id:input.clinicId,sender_origin_id:Number(state.asset.id),
            whatsapp_template_id:state.template.id,template_usage:'manual_patient_contact',payment_recovery_probe:true},
          {allowDiagnosticPaymentTest:true});
        } catch (error) {
          const stored = await previous(input,state.asset);
          if (!stored) throw error;
          if (!stored.message) return result(state, stored, true);
        }
        const current = await context(input);
        return result(current,await previous(input,current.asset));
      } finally { await db.sequelize.query('SELECT RELEASE_LOCK(:lock)',{replacements:{lock},transaction}); }
    });
  }
  return {get,send};
}

module.exports = {createService};

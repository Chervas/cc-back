'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  applyRecoveryPolicy,
  deriveHealthCandidate,
  deriveAssetSignal,
  effectiveComplianceStatus,
  effectiveStoredHealth,
  extractProviderErrorCode,
  normalizeWabaOperationalSnapshot,
} = require('../../lib/whatsapp-account-health');
const db = require('../../../models');
const whatsappAccountHealthService = require('../../services/whatsappAccountHealth.service');
const whatsappPaymentStatusService = require('../../services/whatsappPaymentStatus.service');
const whatsappService = require('../../services/whatsapp.service');

function patchProperty(object, key, value) {
  const previous = object[key];
  object[key] = value;
  return () => { object[key] = previous; };
}

test('unavailable Graph object blocks only its phone without pretending Meta reported DISCONNECTED', () => {
  const asset = { additionalData:{registration:{status:'registered',phoneStatus:'CONNECTED'}} };
  const health = deriveHealthCandidate(deriveAssetSignal(asset,{phoneUnavailable:true}));
  assert.equal(health.state,'disconnected'); assert.equal(health.can_send,false);
  assert.equal(health.reason_code,'provider_phone_unavailable'); assert.equal(health.provider_status,null);
  asset.additionalData.whatsappHealth = {...health,observed_at:new Date().toISOString()};
  const persisted = effectiveStoredHealth(asset);
  assert.equal(persisted.state,'disconnected'); assert.equal(persisted.provider_status,null);
  assert.equal(deriveHealthCandidate(deriveAssetSignal({additionalData:asset.additionalData})).state,'disconnected');
  assert.equal(deriveHealthCandidate(deriveAssetSignal(asset,{providerStatus:'CONNECTED'})).state,'healthy');
});

test('cached CONNECTED never counts as recovery from lost phone access, including after the first fresh observation', () => {
  const asset = {isActive:true,additionalData:{registration:{status:'registered',phoneStatus:'CONNECTED'},
    whatsappHealth:{state:'disconnected',can_send:false,reason_code:'provider_phone_unavailable'}}};
  const derive = signal => deriveHealthCandidate(deriveAssetSignal(asset,signal));
  for (let i=0;i<3;i++) assert.equal(derive().state,'disconnected');
  const first = applyRecoveryPolicy({previousState:'disconnected',previousReason:'provider_phone_unavailable',
    candidate:derive({providerStatus:'CONNECTED'})});
  assert.equal(first.recovery_pending,true);
  asset.additionalData.whatsappHealth = first.health;
  assert.equal(derive().state,'disconnected');
  assert.equal(derive().provider_status,null);
  const second = applyRecoveryPolicy({previousState:'disconnected',previousReason:'provider_phone_unavailable',
    previousRecoveryCount:first.recovery_count,candidate:derive({providerStatus:'CONNECTED'})});
  assert.equal(second.health.state,'healthy');
  assert.equal(second.health.can_send,true);
  assert.equal(second.recovery_pending,false);
  assert.equal(derive({providerStatus:'BANNED'}).state,'blocked');
});

test('a profile observation cannot block a replacement authorization after a concurrent reconnect', async () => {
  const asset = {id:400,assetType:'whatsapp_phone_number',whatsappAuthorizationId:'new',phoneNumberId:'401',wabaId:'301',
    save:() => assert.fail('Changed identity must not be saved')};
  const restores = [patchProperty(db.ClinicMetaAsset,'findByPk',async () => asset),
    patchProperty(db.sequelize,'transaction',async callback => callback({LOCK:{UPDATE:'UPDATE'}}))];
  try {
    const result = await whatsappAccountHealthService.recordObservationForAsset({assetId:400,signal:{phoneUnavailable:true},
      expectedIdentity:{whatsappAuthorizationId:'old',phoneNumberId:'401',wabaId:'301'}});
    assert.equal(result,null);
  } finally { restores.reverse().forEach(restore=>restore()); }
});

test('BANNED y 131031 prevalecen sobre registro y calidad GREEN', () => {
  const banned = deriveHealthCandidate({
    providerStatus: 'BANNED',
    registrationStatus: 'registered',
    complianceStatus: 'active',
    qualityRating: 'GREEN',
  });
  assert.equal(banned.state, 'blocked');
  assert.equal(banned.can_send, false);
  assert.equal(banned.reason_code, 'provider_status_banned');

  const locked = deriveHealthCandidate({
    providerStatus: 'CONNECTED',
    registrationStatus: 'registered',
    qualityRating: 'GREEN',
    providerErrorCode: 131031,
  });
  assert.equal(locked.state, 'blocked');
  assert.equal(locked.reason_code, 'meta_error_131031_account_locked');
  assert.equal(extractProviderErrorCode({ errors: [{ code: 131031 }] }), 131031);
});

test('el error 131042 pausa el remitente y explica las consecuencias por propósito', () => {
  const paymentBlocked = deriveHealthCandidate({
    providerStatus: 'CONNECTED',
    registrationStatus: 'registered',
    providerErrorCode: 131042,
  });
  assert.equal(paymentBlocked.state, 'blocked');
  assert.equal(paymentBlocked.can_send, false);
  assert.equal(paymentBlocked.reason_code, 'meta_error_131042_payment_missing');
  assert.match(
    whatsappPaymentStatusService.formatPurposeConsequences(
      ['lead_first_contact', 'review_requests'],
      'pause'
    ),
    /no se enviarán los primeros contactos automáticos a leads y las solicitudes de reseña/i
  );
  assert.match(
    whatsappPaymentStatusService.formatPurposeConsequences(['bulk_campaigns'], 'fallback_primary'),
    /WhatsApp principal/i
  );
  assert.equal(
    whatsappPaymentStatusService.extractPaymentRemediationHref({
      errors: [{
        code: 131042,
        error_data: {
          details: 'Visit https://business.facebook.com/billing_hub/accounts/details/?business_id=294&asset_id=100 to resolve it.',
        },
      }],
    }),
    'https://business.facebook.com/billing_hub/accounts/details/?business_id=294&asset_id=100'
  );
  assert.equal(
    whatsappPaymentStatusService.normalizeMetaPaymentHref('https://attacker.example/billing_hub/accounts/details/'),
    null
  );
});

test('la recuperación de pago solo admite una prueba manual reciente y respeta el cooldown', () => {
  const now = new Date('2026-09-24T10:00:00.000Z');
  const asset = {
    id: 396,
    additionalData: {
      payment: {
        status: 'missing_payment_method',
        last_error_code: 131042,
        last_detected_at: '2026-09-24T09:30:00.000Z',
      },
    },
  };
  const health = {
    state: 'blocked',
    reason_code: 'meta_error_131042_payment_missing',
    provider_status: 'CONNECTED',
  };
  const message = {
    id: 1200,
    direction: 'outbound',
    status: 'pending',
    createdAt: '2026-09-24T09:59:00.000Z',
    metadata: {
      kind: 'mass_campaign_test',
      sender_origin_id: 396,
      payment_recovery_probe: true,
    },
  };

  const eligible = whatsappAccountHealthService.__testing.paymentRecoveryProbeEligibility({
    asset,
    health,
    message,
    now,
  });
  assert.equal(eligible.allowed, true);

  asset.additionalData.payment.last_probe_at = '2026-09-24T09:50:00.000Z';
  const cooldown = whatsappAccountHealthService.__testing.paymentRecoveryProbeEligibility({
    asset,
    health,
    message,
    now,
  });
  assert.equal(cooldown.allowed, false);
  assert.equal(cooldown.reason, 'payment_probe_cooldown');
  assert.equal(cooldown.retry_after_seconds, 1200);

  delete asset.additionalData.payment.last_probe_at;
  message.metadata.kind = 'flow_send_whatsapp';
  const automation = whatsappAccountHealthService.__testing.paymentRecoveryProbeEligibility({
    asset,
    health,
    message,
    now,
  });
  assert.equal(automation.allowed, false);
  assert.equal(automation.reason, 'payment_probe_message_ineligible');
});

test('healthy configuration diagnostics claim a durable cooldown while ordinary sends and invalid sources cannot claim it', async () => {
  let saves=0,events=0;
  const now=new Date(),asset={id:411,assetType:'whatsapp_phone_number',isActive:true,quality_rating:'GREEN',
    whatsappAuthorizationId:'11111111-1111-4111-8111-111111111111',phoneNumberId:'123456',wabaId:'TESTONLY-WABA',
    additionalData:{registration:{status:'registered',phoneStatus:'CONNECTED'},whatsappHealth:{state:'healthy',can_send:true,
      reason_code:'provider_connected',provider_status:'CONNECTED',observed_at:now.toISOString()}},
    changed(){},async save(){saves++;}};
  const message={id:1200,direction:'outbound',status:'pending',createdAt:new Date(now.getTime()-1000),metadata:{
    kind:'mass_campaign_test',sender_origin_id:411,payment_recovery_probe:true}};
  const restores=[patchProperty(db.ClinicMetaAsset,'findOne',async()=>asset),patchProperty(db.ClinicMetaAsset,'findByPk',async()=>asset),
    patchProperty(db.Message,'findByPk',async()=>message),
    patchProperty(db.WhatsappAccountHealthEvent,'findOrCreate',async()=>{events++;return[null,true];}),
    patchProperty(db.sequelize,'transaction',async fn=>fn({LOCK:{UPDATE:'UPDATE'}}))];
  try{
    assert.equal((await whatsappAccountHealthService.assertCanSend({clinicConfig:{originId:411},messageId:1200})).allowed,true);
    assert.equal(saves,0);
    await assert.rejects(whatsappAccountHealthService.assertCanSend({clinicConfig:{originId:411},messageId:1200,
      allowPaymentRecoveryProbe:true,source:'flow_send_whatsapp'}),{code:'payment_probe_source_invalid'});
    assert.equal(saves,0);
    const result=await whatsappAccountHealthService.assertCanSend({clinicConfig:{originId:411},messageId:1200,
      allowPaymentRecoveryProbe:true,source:'marketing_bulk_send_test_payment_recovery_probe'});
    assert.equal(result.allowed,true);assert.equal(saves,1);assert.equal(events,1);
    assert.equal(asset.additionalData.payment.last_probe_message_id,1200);
    assert.equal(asset.additionalData.payment.status,undefined);
    await assert.rejects(whatsappAccountHealthService.assertCanSend({clinicConfig:{originId:411},messageId:1200,
      allowPaymentRecoveryProbe:true,source:'marketing_bulk_send_test_payment_recovery_probe'}),{code:'payment_probe_cooldown'});
    assert.equal(saves,1);assert.equal(events,1);
  }finally{restores.reverse().forEach(fn=>fn());}
});

test('131042 persiste el bloqueo, notifica el ámbito secundario y una entrega posterior lo recupera', async () => {
  const notificationsService = require('../../services/notifications.service');
  const asset = {
    id: 396,
    clinicaId: null,
    phoneNumberId: '1373925869132435',
    wabaId: '1005040135934907',
    metaAssetName: '+34 600 000 002',
    additionalData: {},
    saves: 0,
    async save() { this.saves += 1; return this; },
  };
  const dispatched = [];
  const failures = [];
  const recoveries = [];
  const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  const restorers = [
    patchProperty(db.sequelize, 'transaction', async (work) => work(transaction)),
    patchProperty(db.ClinicMetaAsset, 'findOne', async (options) => {
      assert.equal(options.transaction, transaction);
      assert.equal(options.lock, transaction.LOCK.UPDATE);
      const { phoneNumberId, wabaId } = options.where;
      return phoneNumberId === asset.phoneNumberId && (!wabaId || wabaId === asset.wabaId) ? asset : null;
    }),
    patchProperty(db.ClinicMetaAsset, 'findByPk', async () => asset),
    patchProperty(db.WhatsappChannelBinding, 'findAll', async () => [{
      clinic_id: 56,
      role: 'secondary',
      purposes: ['lead_first_contact', 'review_requests'],
      unavailable_action: 'pause',
    }]),
    patchProperty(db.Clinica, 'findByPk', async () => ({ nombre_clinica: 'Clínica de prueba' })),
    patchProperty(notificationsService, 'dispatchEvent', async (payload) => {
      dispatched.push(payload);
      return { dispatched: true };
    }),
    patchProperty(whatsappAccountHealthService, 'recordProviderFailure', async (payload) => {
      failures.push(payload);
      return { state: 'blocked' };
    }),
    patchProperty(whatsappAccountHealthService, 'recordObservationForAsset', async (payload) => {
      recoveries.push(payload);
      return { state: 'healthy' };
    }),
  ];

  const message = {
    id: 991,
    direction: 'outbound',
    message_type: 'template',
    status: 'failed',
    updatedAt: '2026-09-23T15:15:05.000Z',
    metadata: {
      phoneNumberId: asset.phoneNumberId,
      wabaId: asset.wabaId,
      wamid: 'wamid.TEST_PAYMENT',
      wa_response: { messages: [{ id: 'wamid.TEST_PAYMENT' }] },
    },
  };

  try {
    const failed = await whatsappPaymentStatusService.reconcileProviderStatus({
      status: {
        status: 'failed',
        errors: [{
          code: 131042,
          error_data: {
            details: 'Visit https://business.facebook.com/billing_hub/accounts/details/?business_id=294&asset_id=100 to resolve it.',
          },
        }],
      },
      message,
      clinicId: 56,
      source: 'test_secure_status',
    });
    assert.equal(failed.handled, true);
    assert.equal(asset.additionalData.payment.status, 'missing_payment_method');
    assert.equal(asset.additionalData.payment.last_detected_at, '2026-09-23T15:15:05.000Z');
    assert.match(asset.additionalData.payment.last_error_href, /^https:\/\/business\.facebook\.com\/billing_hub\//);
    assert.equal(failures.length, 1);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].data.paymentHref, asset.additionalData.payment.last_error_href);
    assert.equal(dispatched[0].data.channelRole, 'secondary');
    assert.match(dispatched[0].data.consequence, /primeros contactos automáticos a leads/i);
    assert.match(dispatched[0].data.consequence, /solicitudes de reseña/i);

    const currentPaymentHref = asset.additionalData.payment.last_error_href;
    await whatsappPaymentStatusService.markMissingPaymentFromProviderError({
      error: {
        errors: [{
          code: 131042,
          error_data: {
            details: 'Visit https://business.facebook.com/latest/whatsapp_manager/phone_numbers/?asset_id=older to resolve it.',
          },
        }],
      },
      phoneId: asset.phoneNumberId,
      wabaId: asset.wabaId,
      messageId: 900,
      observedAt: '2026-09-23T08:00:13.000Z',
    });
    assert.equal(asset.additionalData.payment.last_detected_at, '2026-09-23T15:15:05.000Z');
    assert.equal(asset.additionalData.payment.last_message_id, 991);
    assert.equal(asset.additionalData.payment.last_error_href, currentPaymentHref);

    const successfulReceipt = { id: 'wamid.TEST_PAYMENT', status: 'delivered', timestamp: '2026-09-23T15:20:00.000Z' };
    const candidate = { ...message, id: 992, status: 'delivered' };
    const reconcile = (row, status = successfulReceipt) => whatsappPaymentStatusService.reconcileProviderStatus({
      status, message: row, clinicId: 56, source: 'test_secure_status',
    });
    for (const [row, receipt, reason] of [
      [{ ...candidate, id: 990 }, successfulReceipt, 'success_precedes_payment_failure'],
      [candidate, { ...successfulReceipt, timestamp: '2026-09-23T15:14:00.000Z' }, 'success_precedes_payment_failure'],
      [{ ...candidate, message_type: 'text', status: 'sent', metadata: { phone_number_id: asset.phoneNumberId,
        waba_id: asset.wabaId, wamid: 'wamid.TEST_ECHO', source_event: 'smb_message_echoes', passive_recovery: true } },
      { status: 'sent' }, 'payment_success_without_api_evidence'],
      [{ ...candidate, metadata: { ...candidate.metadata, coexistence: { source_event: 'smb_message_echoes' } } },
      successfulReceipt, 'payment_success_without_api_evidence'],
      [{ ...candidate, message_type: 'text' }, successfulReceipt, 'payment_success_without_api_evidence'],
      [{ ...candidate, metadata: { ...candidate.metadata, wa_response: null } }, successfulReceipt, 'payment_success_without_api_evidence'],
      [candidate, { ...successfulReceipt, timestamp: null }, 'payment_success_without_api_evidence'],
      [candidate, { ...successfulReceipt, id: 'wamid.OTHER' }, 'payment_success_without_api_evidence'],
      [candidate, { ...successfulReceipt, pricing: { billable: false } }, 'payment_success_without_api_evidence'],
      [{ ...candidate, metadata: { ...candidate.metadata, wa_status_history: [{ pricing: { type: 'free_customer_service' } }] } },
      successfulReceipt, 'payment_success_without_api_evidence'],
      [{ ...candidate, metadata: { ...candidate.metadata, wabaId: 'other-waba' } }, successfulReceipt, 'asset_not_found'],
      [{ ...candidate, metadata: { ...candidate.metadata, phoneNumberId: 'other-phone' } }, successfulReceipt, 'asset_not_found'],
    ]) {
      const skipped = await reconcile(row, receipt);
      assert.equal(skipped.cleared, false);
      assert.equal(skipped.reason, reason);
    }
    assert.equal(asset.additionalData.payment.status, 'missing_payment_method');
    assert.equal(recoveries.length, 0);

    const delivered = await reconcile(candidate);
    assert.equal(delivered.cleared, true);
    assert.equal(asset.additionalData.payment.status, 'active');
    assert.equal(asset.additionalData.payment.last_success_at, '2026-09-23T15:20:00.000Z');
    assert.equal((await reconcile(candidate)).reason, 'no_missing_marker');
    assert.equal(recoveries.length, 1);
    assert.equal(recoveries[0].explicitRecovery, true);

    asset.additionalData.whatsappHealth = { state: 'blocked', reason_code: 'meta_error_131042_payment_missing' };
    const savedCount = asset.saves;
    const resumed = await reconcile(candidate);
    assert.equal(resumed.cleared, true);
    assert.equal(asset.saves, savedCount);
    assert.equal(recoveries[1].dedupeIdentity, recoveries[0].dedupeIdentity);

    message.id = 900;
    message.status = 'failed';
    message.updatedAt = '2026-09-23T08:00:13.000Z';
    const historicalFailure = await whatsappPaymentStatusService.reconcileProviderStatus({
      status: { status: 'failed', errors: [{ code: 131042 }] },
      message,
      clinicId: 56,
      source: 'test_secure_status',
    });
    assert.equal(historicalFailure.handled, false);
    assert.equal(historicalFailure.reason, 'payment_failure_precedes_success');
    assert.equal(asset.additionalData.payment.status, 'active');
    assert.equal(failures.length, 1);
    assert.equal(dispatched.length, 1);
  } finally {
    restorers.reverse().forEach((restore) => restore());
  }
});

test('CONNECTED prevalece sobre un estado local not_registered obsoleto', () => {
  const connected = deriveHealthCandidate({
    providerStatus: 'CONNECTED',
    registrationStatus: 'not_registered',
    complianceStatus: 'active',
    qualityRating: 'GREEN',
  });
  assert.equal(connected.state, 'healthy');
  assert.equal(connected.can_send, true);
  assert.equal(connected.reason_code, 'provider_connected');
});

test('calidad RED degrada pero no bloquea por sí sola', () => {
  const health = deriveHealthCandidate({
    providerStatus: 'CONNECTED',
    registrationStatus: 'registered',
    qualityRating: 'RED',
  });
  assert.equal(health.state, 'degraded');
  assert.equal(health.can_send, true);
  assert.equal(health.reason_code, 'quality_red');
});

test('la revisión rechazada o la salud WABA bloqueada abren el cortacircuitos', () => {
  const rejected = deriveHealthCandidate({
    providerStatus: 'CONNECTED',
    registrationStatus: 'registered',
    accountReviewStatus: 'REJECTED',
  });
  assert.equal(rejected.state, 'blocked');
  assert.equal(rejected.can_send, false);
  assert.equal(rejected.reason_code, 'waba_account_review_rejected');

  const providerBlocked = deriveHealthCandidate({
    providerStatus: 'CONNECTED',
    registrationStatus: 'registered',
    wabaCanSendMessage: 'BLOCKED',
  });
  assert.equal(providerBlocked.state, 'blocked');
  assert.equal(providerBlocked.reason_code, 'waba_health_blocked');
});

test('la verificación empresarial pendiente degrada sin bloquear el número', () => {
  const health = deriveHealthCandidate({
    providerStatus: 'CONNECTED',
    registrationStatus: 'registered',
    businessVerificationStatus: 'pending',
  });
  assert.equal(health.state, 'degraded');
  assert.equal(health.can_send, true);
  assert.equal(health.reason_code, 'business_verification_pending');
});

test('una suscripción webhook ausente degrada la monitorización sin bloquear envíos', () => {
  const health = deriveHealthCandidate({
    providerStatus: 'CONNECTED',
    registrationStatus: 'registered',
    qualityRating: 'GREEN',
    webhookSubscriptionStatus: 'missing',
  });
  assert.equal(health.state, 'degraded');
  assert.equal(health.can_send, true);
  assert.equal(health.reason_code, 'webhook_subscription_missing');
});

test('normaliza los estados de verificación empresarial recibidos por webhook', () => {
  assert.equal(
    whatsappAccountHealthService.__testing.normalizeBusinessVerificationStatus('BUSINESS_REJECTED'),
    'rejected'
  );
  assert.equal(
    whatsappAccountHealthService.__testing.normalizeBusinessVerificationStatus('BUSINESS_VERIFIED'),
    'verified'
  );
});

test('el snapshot WABA conserva solo estado operativo saneado', () => {
  const snapshot = normalizeWabaOperationalSnapshot({
    name: 'Cuenta de prueba',
    account_review_status: 'approved',
    business_verification_status: 'verified',
    health_status: {
      can_send_message: 'available',
      entities: [{
        entity_type: 'business',
        id: 'business-1',
        can_send_message: 'limited',
        errors: [{
          error_code: '141010',
          error_description: 'Verification required',
          possible_solution: 'Complete verification',
          ignored_secret: 'must-not-be-copied',
        }],
      }],
    },
  }, new Date('2026-08-31T12:00:00.000Z'));

  assert.equal(snapshot.account_review_status, 'APPROVED');
  assert.equal(snapshot.business_verification_status, 'verified');
  assert.equal(snapshot.can_send_message, 'AVAILABLE');
  assert.equal(snapshot.business_id, 'business-1');
  assert.equal(snapshot.entities[0].entity_type, 'BUSINESS');
  assert.equal(snapshot.entities[0].errors[0].error_code, 141010);
  assert.equal('ignored_secret' in snapshot.entities[0].errors[0], false);
});

test('una restricción explícita y una desconexión abren el cortacircuitos', () => {
  assert.deepEqual(
    deriveHealthCandidate({ providerEvent: 'ACCOUNT_RESTRICTION' }).state,
    'blocked'
  );
  assert.deepEqual(
    deriveHealthCandidate({ providerEvent: 'PARTNER_REMOVED' }).state,
    'disconnected'
  );
  const inactive = deriveHealthCandidate({
    assetActive: false,
    providerStatus: 'CONNECTED',
    registrationStatus: 'registered',
  });
  assert.equal(inactive.state, 'disconnected');
  assert.equal(inactive.can_send, false);
  assert.equal(inactive.reason_code, 'asset_inactive');
});

test('las restricciones temporales vencidas dejan de bloquear sin borrar su historial', () => {
  const compliance = {
    event: 'ACCOUNT_RESTRICTION',
    status: 'restricted',
    restrictions: [{
      restriction_type: 'RESTRICTED_BIZ_INITIATED_MESSAGING',
      expiration: '2026-09-05T21:21:20.000Z',
      active: true,
    }],
  };
  const now = new Date('2026-09-08T08:00:00.000Z');
  assert.equal(effectiveComplianceStatus(compliance, now), 'active');

  const signal = deriveAssetSignal({
    isActive: true,
    quality_rating: 'GREEN',
    additionalData: {
      registration: { status: 'registered', phoneStatus: 'CONNECTED' },
      whatsappCompliance: compliance,
    },
  }, { now });
  assert.equal(signal.complianceStatus, 'active');
  assert.equal(deriveHealthCandidate(signal).state, 'healthy');
});

test('una restricción temporal vigente continúa bloqueando', () => {
  const compliance = {
    event: 'ACCOUNT_RESTRICTION',
    status: 'restricted',
    restrictions: [{
      restriction_type: 'RESTRICTED_BIZ_INITIATED_MESSAGING',
      expiration: '2026-09-09T21:21:20.000Z',
      active: true,
    }],
  };
  assert.equal(
    effectiveComplianceStatus(compliance, new Date('2026-09-08T08:00:00.000Z')),
    'restricted'
  );
});

test('la recuperación por sondeo exige dos CONNECTED consecutivos', () => {
  const connected = deriveHealthCandidate({
    providerStatus: 'CONNECTED',
    registrationStatus: 'registered',
    qualityRating: 'GREEN',
  });
  const first = applyRecoveryPolicy({
    previousState: 'blocked',
    previousRecoveryCount: 0,
    candidate: connected,
  });
  assert.equal(first.recovery_pending, true);
  assert.equal(first.recovery_count, 1);
  assert.equal(first.health.state, 'blocked');
  assert.equal(first.health.can_send, false);

  const second = applyRecoveryPolicy({
    previousState: 'blocked',
    previousRecoveryCount: first.recovery_count,
    candidate: connected,
  });
  assert.equal(second.recovery_pending, false);
  assert.equal(second.health.state, 'healthy');
  assert.equal(second.health.can_send, true);

  const webhook = applyRecoveryPolicy({
    previousState: 'blocked',
    candidate: connected,
    explicitRecovery: true,
  });
  assert.equal(webhook.health.state, 'healthy');
});

test('ACCOUNT_OFFBOARDED no se recupera mediante sondeos CONNECTED', () => {
  const connected = deriveHealthCandidate({
    providerStatus: 'CONNECTED',
    registrationStatus: 'registered',
    qualityRating: 'GREEN',
  });
  const polled = applyRecoveryPolicy({
    previousState: 'disconnected',
    previousRecoveryCount: 1,
    previousReason: 'account_event_account_offboarded',
    candidate: connected,
  });
  assert.equal(polled.explicit_recovery_required, true);
  assert.equal(polled.recovery_pending, false);
  assert.equal(polled.health.state, 'disconnected');
  assert.equal(polled.health.can_send, false);
  assert.equal(polled.health.reason_code, 'account_event_account_offboarded');

  const reconnected = applyRecoveryPolicy({
    previousState: 'disconnected',
    previousReason: 'account_event_account_offboarded',
    candidate: connected,
    explicitRecovery: true,
  });
  assert.equal(reconnected.health.state, 'healthy');
  assert.equal(reconnected.health.can_send, true);
});

test('una baja explícita reemplaza causas bloqueantes antiguas en la proyección', async () => {
  const asset = {
    id: 374,
    assetType: 'whatsapp_phone_number',
    isActive: true,
    quality_rating: 'GREEN',
    additionalData: {
      registration: { status: 'registered', phoneStatus: 'CONNECTED' },
      whatsappHealth: {
        state: 'healthy',
        can_send: true,
        reason_code: 'provider_connected',
        blocking_reason_code: 'waba_account_review_rejected',
        observed_at: '2026-09-07T09:03:26.000Z',
        recovery_connected_observations: 0,
      },
    },
    changed() {},
    async save() {},
  };
  const restores = [
    patchProperty(db.ClinicMetaAsset, 'findByPk', async () => asset),
    patchProperty(db.WhatsappAccountHealthEvent, 'findOrCreate', async () => [null, false]),
    patchProperty(db.sequelize, 'transaction', async (callback) => callback({ LOCK: { UPDATE: 'UPDATE' } })),
  ];

  try {
    await whatsappAccountHealthService.recordObservationForAsset({
      assetId: asset.id,
      signal: { providerEvent: 'ACCOUNT_OFFBOARDED' },
      source: 'unit_test_webhook',
      observedAt: new Date('2026-09-07T09:06:48.000Z'),
    });
    assert.equal(
      asset.additionalData.whatsappHealth.blocking_reason_code,
      'account_event_account_offboarded'
    );

    const polled = await whatsappAccountHealthService.recordObservationForAsset({
      assetId: asset.id,
      signal: {
        providerStatus: 'CONNECTED',
        registrationStatus: 'registered',
        qualityRating: 'GREEN',
      },
      source: 'unit_test_poll',
      observedAt: new Date('2026-09-07T09:13:09.000Z'),
    });
    assert.equal(polled.health.state, 'disconnected');
    assert.equal(polled.health.can_send, false);
    assert.equal(polled.health.reason_code, 'account_event_account_offboarded');
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('las alertas de pago conservan causa, emisor y ambito de clinica durante bloqueo y recuperacion', async () => {
  const systemNotifications = require('../../services/systemNotifications.service');
  const asset = {
    id: 393, assetType: 'whatsapp_phone_number', isActive: true, assignmentScope: 'clinic',
    clinicaId: 66, grupoClinicaId: 29, metaAssetName: '+34 618 12 77 29', wabaId: '358450834017696',
    additionalData: {
      registration: { status: 'registered', phoneStatus: 'CONNECTED' },
      payment: {
        last_error_href: 'https://business.facebook.com/latest/billing_hub/accounts/details/?asset_id=358450834017696&business_id=1765761600270544&external_flow_id=' + 'x'.repeat(400),
      },
      whatsappHealth: { state: 'healthy', reason_code: 'provider_connected', can_send: true },
    },
    changed() {}, async save() {}, get() { return this; },
  };
  const queued = [];
  const restores = [
    patchProperty(db.ClinicMetaAsset, 'findByPk', async () => asset),
    patchProperty(db.Clinica, 'findByPk', async () => ({ nombre_clinica: 'BS Capilar' })),
    patchProperty(db.GrupoClinica, 'findByPk', async () => ({ nombre_grupo: 'BS Medical & Capilar' })),
    patchProperty(db.WhatsappAccountHealthEvent, 'findOrCreate', async () => [null, true]),
    patchProperty(db.sequelize, 'transaction', async callback => callback({ LOCK: { UPDATE: 'UPDATE' } })),
    patchProperty(systemNotifications, 'queueNotification', async input => { queued.push(input); return input; }),
  ];
  try {
    await whatsappAccountHealthService.recordObservationForAsset({
      assetId: 393, signal: { providerErrorCode: 131042 }, source: 'secure_inbox_status',
    });
    assert.equal(queued.length, 1);
    assert.equal(queued[0].payload.title, 'WhatsApp bloqueado en BS Capilar');
    assert.match(queued[0].payload.detail, /131042/);
    assert.match(queued[0].payload.action, /billing_hub\/accounts\/details/);
    assert.doesNotMatch(queued[0].payload.action, /external_flow_id/);
    assert(queued[0].payload.action.length <= 220);
    assert.equal(queued[0].metadata.provider_error_code, 131042);
    asset.additionalData.payment.last_success_status = 'delivered';
    await whatsappAccountHealthService.recordObservationForAsset({
      assetId: 393, signal: { providerStatus: 'CONNECTED' }, source: 'secure_inbox_status_payment_recovered', explicitRecovery: true,
    });
    assert.equal(queued.length, 2);
    assert.equal(queued[1].metadata.previous_reason_code, 'meta_error_131042_payment_missing');
    assert.match(queued[1].payload.detail, /mensaje posterior al error de pago/);
    asset.assignmentScope = 'group';
    await whatsappAccountHealthService.recordObservationForAsset({
      assetId: 393, signal: { providerErrorCode: 131042 }, source: 'secure_inbox_status',
    });
    assert.equal(queued[2].payload.title, 'WhatsApp bloqueado en BS Medical & Capilar');
  } finally { restores.reverse().forEach(restore => restore()); }
});

test('voluntary disconnection retains technical observations without operational failure emails', async () => {
  const systemNotifications = require('../../services/systemNotifications.service');
  const asset = { id: 400, assetType: 'whatsapp_phone_number', isActive: true,
    phoneNumberId: 'test-phone', wabaId: 'test-waba', whatsappAuthorizationId: 'test-authorization',
    additionalData: { whatsappManualDisconnect: { state: 'disconnected', phoneId: 'test-phone',
      wabaId: 'test-waba', localAuthorizationId: 'test-authorization' },
      whatsappHealth: { state: 'healthy', can_send: true } },
    changed() {}, async save() {}, get() { return this; } };
  const queued = [];
  const restores = [patchProperty(db.ClinicMetaAsset, 'findByPk', async () => asset),
    patchProperty(db.WhatsappAccountHealthEvent, 'findOrCreate', async () => [null, true]),
    patchProperty(db.sequelize, 'transaction', async callback => callback({ LOCK: { UPDATE: 'UPDATE' } })),
    patchProperty(systemNotifications, 'queueNotification', async input => { queued.push(input); })];
  try {
    const result = await whatsappAccountHealthService.recordObservationForAsset({ assetId: 400,
      signal: { phoneUnavailable: true }, source: 'test_late_provider_observation' });
    assert.equal(result.event_created, true);
    assert.equal(result.health.can_send, false);
    assert.equal(asset.additionalData.whatsappManualDisconnect.state, 'disconnected');
    assert.equal(queued.length, 0);
  } finally { restores.reverse().forEach(restore => restore()); }
});

test('una proyección saludable antigua no oculta un BANNED persistido', () => {
  const now = new Date('2026-08-31T12:00:00.000Z');
  const health = effectiveStoredHealth({
    updatedAt: now,
    quality_rating: 'GREEN',
    additionalData: {
      registration: { status: 'registered', phoneStatus: 'BANNED', lastAttemptAt: now.toISOString() },
      whatsappHealth: {
        state: 'healthy',
        can_send: true,
        reason_code: 'provider_connected',
        observed_at: now.toISOString(),
      },
    },
  }, { now, staleMinutes: 30 });
  assert.equal(health.state, 'blocked');
  assert.equal(health.can_send, false);
});

test('marca como stale una observación operativa fuera de ventana sin bloquear', () => {
  const health = effectiveStoredHealth({
    quality_rating: 'GREEN',
    additionalData: {
      registration: { status: 'registered', phoneStatus: 'CONNECTED' },
      whatsappHealth: {
        state: 'healthy',
        can_send: true,
        observed_at: '2026-08-31T10:00:00.000Z',
      },
    },
  }, { now: new Date('2026-08-31T12:00:00.000Z'), staleMinutes: 30 });
  assert.equal(health.state, 'stale');
  assert.equal(health.can_send, true);
  assert.equal(health.reason_code, 'monitoring_stale');
});

test('una lectura Meta reciente evita stale aunque la proyección sea anterior', () => {
  const health = effectiveStoredHealth({
    quality_rating: 'GREEN',
    additionalData: {
      registration: {
        status: 'registered',
        phoneStatus: 'CONNECTED',
        lastAttemptAt: '2026-08-31T11:58:00.000Z',
      },
      whatsappHealth: {
        state: 'healthy',
        can_send: true,
        observed_at: '2026-08-31T10:00:00.000Z',
      },
    },
  }, { now: new Date('2026-08-31T12:00:00.000Z'), staleMinutes: 30 });
  assert.equal(health.state, 'healthy');
  assert.equal(health.is_stale, false);
  assert.equal(health.observed_at, '2026-08-31T11:58:00.000Z');
  assert.equal(health.source, 'stored_provider_snapshot');
});

test('sendMessage no llama al proveedor cuando el cortacircuitos bloquea', async () => {
  let providerCalled = false;
  const error = new Error('whatsapp_sender_health_blocked');
  error.code = 'WHATSAPP_SENDER_HEALTH_BLOCKED';
  const restores = [
    patchProperty(whatsappAccountHealthService, 'assertCanSend', async () => { throw error; }),
    patchProperty(whatsappService, 'sendTextMessage', async () => {
      providerCalled = true;
      return {};
    }),
  ];
  try {
    await assert.rejects(
      whatsappService.sendMessage({ to: '+34111111111', body: 'test', clinicConfig: {} }),
      { code: 'WHATSAPP_SENDER_HEALTH_BLOCKED' }
    );
    assert.equal(providerCalled, false);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('un intento detenido no cuenta como observación de recuperación', async () => {
  let transactionCalls = 0;
  let assetSaves = 0;
  const asset = {
    id: 374,
    assetType: 'whatsapp_phone_number',
    isActive: true,
    quality_rating: 'GREEN',
    additionalData: {
      registration: {
        status: 'registered',
        phoneStatus: 'CONNECTED',
      },
      whatsappHealth: {
        state: 'blocked',
        can_send: false,
        reason_code: 'meta_error_131031_account_locked',
        observed_at: new Date().toISOString(),
        recovery_connected_observations: 0,
      },
    },
    async save() { assetSaves += 1; },
  };
  const restores = [
    patchProperty(db.ClinicMetaAsset, 'findOne', async () => asset),
    patchProperty(db.ClinicMetaAsset, 'findByPk', async () => asset),
    patchProperty(db.WhatsappAccountHealthEvent, 'findOrCreate', async () => [null, false]),
    patchProperty(db.sequelize, 'transaction', async (callback) => {
      transactionCalls += 1;
      return callback({ LOCK: { UPDATE: 'UPDATE' } });
    }),
  ];
  try {
    await assert.rejects(
      whatsappAccountHealthService.assertCanSend({
        clinicConfig: { originId: asset.id },
        source: 'unit_test_preflight',
        messageId: 99,
      }),
      { code: 'WHATSAPP_SENDER_HEALTH_BLOCKED' }
    );
    assert.equal(transactionCalls, 1);
    assert.equal(assetSaves, 0);
    assert.equal(asset.additionalData.whatsappHealth.recovery_connected_observations, 0);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('sendMessage registra 131031 antes de propagar el error', async () => {
  let recorded = null;
  const providerError = {
    response: { data: { error: { code: 131031, message: 'Business Account locked' } } },
  };
  const restores = [
    patchProperty(whatsappAccountHealthService, 'assertCanSend', async () => ({ allowed: true })),
    patchProperty(whatsappAccountHealthService, 'recordProviderFailure', async (payload) => {
      recorded = payload;
      return { recorded: true };
    }),
    patchProperty(whatsappService, 'sendTextMessage', async () => { throw providerError; }),
  ];
  try {
    await assert.rejects(whatsappService.sendMessage({
      to: '+34111111111',
      body: 'test',
      clinicConfig: { originId: 10 },
      healthContext: { source: 'unit_test', messageId: 99 },
    }));
    assert.equal(recorded.error, providerError);
    assert.equal(recorded.messageId, 99);
    assert.equal(recorded.source, 'unit_test');
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('resume episodios de bloqueo sin contar señales repetidas como reincidencia', () => {
  const summary = whatsappAccountHealthService.__testing.summarizeEventHistory([
    { event_type: 'state_observed', previous_state: null, state: 'healthy', observed_at: '2026-08-31T10:00:00.000Z' },
    { event_type: 'state_transition', previous_state: 'healthy', state: 'blocked', observed_at: '2026-08-31T11:00:00.000Z' },
    { event_type: 'state_signal', previous_state: 'blocked', state: 'blocked', observed_at: '2026-08-31T11:10:00.000Z' },
    { event_type: 'recovery_observed', previous_state: 'blocked', state: 'blocked', observed_at: '2026-08-31T12:00:00.000Z' },
    { event_type: 'state_transition', previous_state: 'blocked', state: 'healthy', observed_at: '2026-08-31T13:00:00.000Z' },
    { event_type: 'state_transition', previous_state: 'healthy', state: 'disconnected', observed_at: '2026-08-31T14:00:00.000Z' },
    { event_type: 'send_blocked', previous_state: 'disconnected', state: 'disconnected', observed_at: '2026-08-31T14:05:00.000Z' },
  ]);

  assert.deepEqual(summary, {
    event_count: 7,
    block_count: 2,
    recovery_count: 1,
    blocked_send_count: 1,
    recurrence_detected: true,
    history_started_at: '2026-08-31T10:00:00.000Z',
    first_blocked_at: '2026-08-31T11:00:00.000Z',
    last_blocked_at: '2026-08-31T14:00:00.000Z',
    last_recovered_at: '2026-08-31T13:00:00.000Z',
  });
});

test('pagina el historial por fecha e id y devuelve el resumen completo', async () => {
  const pageRows = [
    { id: 7, event_type: 'state_transition', source: 'whatsapp_phone_sync', previous_state: 'blocked', state: 'healthy', observed_at: new Date('2026-08-31T13:00:00.000Z') },
    { id: 6, event_type: 'recovery_observed', source: 'whatsapp_phone_sync', previous_state: 'blocked', state: 'blocked', observed_at: new Date('2026-08-31T12:00:00.000Z') },
    { id: 5, event_type: 'state_transition', source: 'whatsapp_phone_sync', previous_state: 'healthy', state: 'blocked', observed_at: new Date('2026-08-31T11:00:00.000Z') },
  ];
  const summaryRows = pageRows.map(({ event_type, previous_state, state, observed_at }) => ({
    event_type,
    previous_state,
    state,
    observed_at,
  }));
  const restores = [
    patchProperty(db.ClinicMetaAsset, 'findByPk', async () => ({ id: 374, assetType: 'whatsapp_phone_number' })),
    patchProperty(db.WhatsappAccountHealthEvent, 'findAll', async (options) => (
      options.attributes.includes('details') ? pageRows : summaryRows
    )),
  ];
  try {
    const result = await whatsappAccountHealthService.listAccountEventHistory({
      assetId: 374,
      limit: 2,
    });
    assert.equal(result.events.length, 2);
    assert.equal(result.pagination.has_more, true);
    assert.deepEqual(result.pagination.next_cursor, {
      before_observed_at: '2026-08-31T12:00:00.000Z',
      before_id: 6,
    });
    assert.equal(result.summary.block_count, 1);
    assert.equal(result.summary.recovery_count, 1);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

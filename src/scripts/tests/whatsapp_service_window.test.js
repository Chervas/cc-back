'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  evaluateWhatsappServiceWindow,
  extractWhatsappPhoneNumberId,
  resolveWhatsappReplySender,
  resolveWhatsappTemplateSender,
} = require('../../services/whatsappServiceWindow.service');

const NOW = '2026-07-27T16:30:00.000Z';
const CURRENT_PHONE = '107845898629239';
const PREVIOUS_PHONE = '1128272900359750';

function inbound({ at, phoneNumberId, metadata = {} }) {
  return {
    direction: 'inbound',
    sent_at: at,
    metadata: phoneNumberId
      ? { ...metadata, phoneId: phoneNumberId }
      : metadata,
  };
}

test('abre la ventana cuando el paciente respondió al número remitente activo', () => {
  const result = evaluateWhatsappServiceWindow({
    activePhoneNumberId: CURRENT_PHONE,
    conversationLastInboundAt: '2026-07-27T16:04:00.000Z',
    now: NOW,
    messages: [
      inbound({ at: '2026-07-27T16:04:00.000Z', phoneNumberId: CURRENT_PHONE }),
    ],
  });

  assert.equal(result.open, true);
  assert.equal(result.phoneNumberId, CURRENT_PHONE);
  assert.equal(result.matchedBy, 'message_phone_number_id');
  assert.equal(result.legacyFallbackUsed, false);
});

test('no reutiliza para el número nuevo una respuesta recibida por el número anterior', () => {
  const result = evaluateWhatsappServiceWindow({
    activePhoneNumberId: CURRENT_PHONE,
    conversationLastInboundAt: '2026-07-27T16:04:00.000Z',
    now: NOW,
    messages: [
      inbound({ at: '2026-07-27T16:04:00.000Z', phoneNumberId: PREVIOUS_PHONE }),
    ],
  });

  assert.equal(result.open, false);
  assert.equal(result.phoneNumberId, CURRENT_PHONE);
  assert.equal(result.lastInboundAt, null);
  assert.equal(result.matchedBy, 'different_phone_number_id');
  assert.equal(result.legacyFallbackUsed, false);
});

test('mantiene compatibilidad con mensajes históricos que no guardaban el remitente', () => {
  const result = evaluateWhatsappServiceWindow({
    activePhoneNumberId: CURRENT_PHONE,
    conversationLastInboundAt: '2026-07-27T16:04:00.000Z',
    now: NOW,
    messages: [
      inbound({ at: '2026-07-27T16:04:00.000Z' }),
    ],
  });

  assert.equal(result.open, true);
  assert.equal(result.matchedBy, 'legacy_conversation_timestamp');
  assert.equal(result.legacyFallbackUsed, true);
});

test('cierra la ventana cuando la respuesta del remitente activo supera 24 horas', () => {
  const result = evaluateWhatsappServiceWindow({
    activePhoneNumberId: CURRENT_PHONE,
    conversationLastInboundAt: '2026-07-26T16:29:59.000Z',
    now: NOW,
    messages: [
      inbound({ at: '2026-07-26T16:29:59.000Z', phoneNumberId: CURRENT_PHONE }),
    ],
  });

  assert.equal(result.open, false);
  assert.equal(result.matchedBy, 'no_recent_inbound');
});

test('reconoce las claves de remitente usadas por webhook y transportes', () => {
  assert.equal(extractWhatsappPhoneNumberId({ phoneId: CURRENT_PHONE }), CURRENT_PHONE);
  assert.equal(extractWhatsappPhoneNumberId({ phoneNumberId: CURRENT_PHONE }), CURRENT_PHONE);
  assert.equal(extractWhatsappPhoneNumberId({ phone_number_id: CURRENT_PHONE }), CURRENT_PHONE);
  assert.equal(
    extractWhatsappPhoneNumberId(JSON.stringify({ phone_id: CURRENT_PHONE })),
    CURRENT_PHONE
  );
});

test('la respuesta manual utiliza el secundario que recibió el último mensaje', async t => {
  const identity = require('../../services/whatsappContactIdentity.service');
  t.mock.method(identity, 'windowContext', async () => ({ ids: [32], allowLegacy: false }));
  const primary = { phoneNumberId: CURRENT_PHONE, accessToken: 'test' };
  const secondary = { phoneNumberId: PREVIOUS_PHONE, accessToken: 'test' };
  const last = inbound({ at: '2026-07-27T16:04:00.000Z', phoneNumberId: PREVIOUS_PHONE });
  const earlier = inbound({ at: '2026-07-27T16:00:00.000Z', phoneNumberId: CURRENT_PHONE });
  const options = {
    conversation: { id: 32 },
    now: NOW,
    clinicConfig: primary,
    getSecondaryConfig: async () => secondary,
    messageModel: { findAll: async () => [last, earlier] },
  };
  const resolved = await resolveWhatsappReplySender(options);
  assert.equal(resolved.clinicConfig, secondary);
  assert.equal(resolved.serviceWindow.open, true);

  const blocked = await resolveWhatsappReplySender({
    ...options,
    getSecondaryConfig: async () => ({ ...secondary, routingUnavailable: true }),
  });
  assert.equal(blocked.clinicConfig.phoneNumberId, PREVIOUS_PHONE);
  assert.equal(blocked.serviceWindow.open, false);

  const unrelated = await resolveWhatsappReplySender({
    ...options,
    getSecondaryConfig: async () => ({ ...secondary, phoneNumberId: 'other' }),
    messageModel: { findAll: async () => [last] },
  });
  assert.equal(unrelated.clinicConfig, primary);
  assert.equal(unrelated.serviceWindow.open, false);

  const principalReply = await resolveWhatsappReplySender({
    ...options,
    getSecondaryConfig: async () => assert.fail('se debe mantener el principal'),
    messageModel: { findAll: async () => [inbound({ at: NOW, phoneNumberId: CURRENT_PHONE }), last] },
  });
  assert.equal(principalReply.clinicConfig, primary);
  assert.equal(principalReply.serviceWindow.open, true);
});

test('la marca de línea sigue solo respuestas enlazadas al mismo número y conversación', () => {
  const {withRecordedReplyRoles} = require('../../services/whatsappServiceWindow.service');
  const row = (id, metadata, conversation_id=40) => ({id,conversation_id,metadata});
  const rows = [
    row(1,{wamid:'ad',phoneId:'second',whatsapp_channel_role:'secondary'}),
    row(2,{wamid:'in',phone_number_id:'second',context:{id:'ad'}}),
    row(3,{phoneNumberId:'second',leadAssistantReply:{messageId:2}}),
    row(4,{phoneId:'primary',context:{id:'ad'}}),
    row(5,{phoneId:'second',context:{id:'ad'}},41),
    row(6,{phoneId:'second'}),
  ];
  assert.deepEqual(withRecordedReplyRoles(rows).map(r=>r.metadata.whatsapp_channel_role),
    ['secondary','secondary','secondary',undefined,undefined,undefined]);
  assert.equal(rows[2].metadata.whatsapp_channel_role,undefined);
});

test('la plantilla comparte la ruta de primeros contactos y conserva cada línea histórica fuera de ventana', async t => {
  const identity = require('../../services/whatsappContactIdentity.service');
  const db = require('../../../models');
  const transaction = {};
  const notBefore = new Date('2026-07-01T00:00:00Z');
  t.mock.method(identity, 'windowContext', async (conversation, options) => {
    assert.equal(conversation.id, 17);
    assert.equal(options.transaction, transaction);
    return { ids: [17, 32], notBefore };
  });
  let last = null;
  t.mock.method(db.sequelize, 'query', async (sql, options) => {
    assert.deepEqual(options.replacements, { ids: [17, 32], notBefore });
    assert.equal(options.transaction, transaction);
    assert.match(sql, /status <> 'failed'/);
    assert.match(sql, /ORDER BY \(direction = 'inbound'\) DESC/);
    return last ? [{ phone: last }] : [];
  });
  const primary = { phoneNumberId: CURRENT_PHONE }, secondary = { phoneNumberId: PREVIOUS_PHONE };
  const options = {
    conversation: { id: 17, lead_id: 8 }, clinicConfig: primary, transaction,
    getClinicConfig: async choice => choice.secondaryOnly || choice.purpose === 'lead_first_contact' ? secondary : primary,
  };
  assert.equal(await resolveWhatsappTemplateSender(options), secondary);
  assert.equal(await resolveWhatsappTemplateSender({ ...options, conversation: { id: 17 } }), primary);
  last = CURRENT_PHONE;
  assert.equal(await resolveWhatsappTemplateSender(options), primary);
  last = PREVIOUS_PHONE;
  assert.equal(await resolveWhatsappTemplateSender(options), secondary);
  const stopped = { ...secondary, routingUnavailable: true };
  assert.equal(await resolveWhatsappTemplateSender({ ...options, getClinicConfig: async () => stopped }), stopped);
  last = 'disconnected-or-foreign';
  assert.equal(await resolveWhatsappTemplateSender(options), null);
  assert.equal(await resolveWhatsappTemplateSender({ ...options, getClinicConfig: async () => null }), null);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Op } = require('sequelize');
const { processTurn } = require('../../services/leadAssistantBooking.service');

test('an explicitly linked service uses the same clinical entry rule in the assistant as in reception', async () => {
  const clinic = { id_clinica: 100, nombre_clinica: 'Clínica ficticia', configuracion: {} };
  const study = { id_tratamiento: 10, nombre: 'Estudio Corporal de prueba', codigo: 'STUDY', origen: 'clinica',
    clinica_id: 100, activo: true, clinical_config: { booking_entry: { kind: 'study', assessment_treatment_id: 11 } } };
  const assessment = { id_tratamiento: 11, nombre: 'Consulta de entrada ficticia', origen: 'clinica', clinica_id: 100,
    activo: true, clinical_config: { booking_entry: { kind: 'assessment' } } };
  let history = 'none';
  const db = {
    Sequelize: { Op },
    Clinica: { findByPk: async () => clinic },
    Tratamiento: { findAll: async () => [study, assessment], findByPk: async id => id === 11 ? assessment : study },
    CitaPaciente: { findOne: async (query) => query.attributes.length === 1
      ? history === 'completed' ? { id_cita: 5 } : null
      : history === 'reserved' ? { id_cita: 5, inicio: '2030-01-08T10:00:00Z' } : null },
  };
  const inspected = [];
  const propose = async () => {
    const preview = { booking: null, calendar: 'clinic' };
    const reply = await processTurn({ db, thread: { clinic_id: 100, channel: 'instagram', patient_id: 12 },
      scope: { originMessageId: 1, messageId: 2, version: 3 }, entry: { type: 'dm', text: 'Quiero reservar el estudio corporal de prueba para el 2030-01-08', messageId: 2 },
      execution: { created_by: 7 }, fields: { booking: 'Servicio de agenda: STUDY', promotions: '' },
      offer: null, preview, availability: async () => true, mayBook: async () => true, blockReason: async () => null,
      findSlots: async (request) => {
        inspected.push(request.treatment.id);
        return [{ start: '2030-01-08T09:00:00Z', local: '2030-01-08T10:00', doctorId: 3, receipt: 'owned-qa' }];
      },
      book: () => assert.fail('Message preview must never reserve or dispatch'),
      now: new Date('2030-01-06T12:00:00Z'),
    });
    return { reply, booking: preview.booking };
  };
  const first = await propose();
  assert.equal(first.booking?.treatment.id, 11);
  assert.match(first.reply.reply, /primera valoración/i);
  assert.equal(first.booking.requestedTreatmentId, 10);
  history = 'reserved';
  const pending = await propose();
  assert.equal(pending.reply.review, true);
  assert.equal(pending.booking, null);
  history = 'completed';
  const direct = await propose();
  assert.equal(direct.booking?.treatment.id, 10);
  assert.deepEqual(inspected, [11, 10]);
});

'use strict';

const crypto = require('node:crypto');
const { DEFAULT_EARLY_WINDOW, DEFAULT_EARLY_LIMIT } = require('../lib/marketing-quality-policy');

function defaultWhatsappRate() {
  const rate = Number(process.env.MARKETING_BULK_SEND_MAX_OPT_OUT_RATE || .03);
  return Number.isFinite(rate) && rate > 0 && rate <= 1 ? rate : .03;
}

function readChannel(settings, channel) {
  const saved = settings.queue_quality?.[channel] || {};
  const rate = Number(channel === 'whatsapp' ? settings.max_opt_out_rate : saved.max_opt_out_rate);
  const earlyWindow = Number.isSafeInteger(saved.early_window) && saved.early_window >= 0 && saved.early_window <= 100
    ? saved.early_window : DEFAULT_EARLY_WINDOW;
  const earlyLimit = Number.isSafeInteger(saved.early_limit) && saved.early_limit > 0 && saved.early_limit <= (earlyWindow || 100)
    ? saved.early_limit : Math.min(DEFAULT_EARLY_LIMIT, earlyWindow || 100);
  return { max_opt_out_rate: rate > 0 && rate <= 1 ? rate : channel === 'whatsapp' ? defaultWhatsappRate() : .05,
    early_window: earlyWindow, early_limit: earlyLimit };
}

function snapshot(row) {
  const settings = row?.settings || {};
  const channels = { whatsapp: readChannel(settings, 'whatsapp'), email: readChannel(settings, 'email') };
  const revision = settings.quality_policy_revision || crypto.createHash('sha256')
    .update(JSON.stringify([row?.id || null, row?.updated_at || row?.updatedAt || null, channels])).digest('hex');
  return { ...channels.whatsapp, channels, revision, configured: !!row, updated_by: row?.updated_by || null,
    updated_at: row?.updated_at || row?.updatedAt || null };
}

function reject(message, status = 400) {
  return Object.assign(Error(message), { status });
}

function createService({ db }) {
  const { MarketingBulkSendSetting: Settings, WhatsappDeliveryEvent: Events, sequelize } = db;
  const stale = () => reject('La configuración ha cambiado. Recárgala antes de guardar.', 409);
  return {
    async read() { return snapshot(await Settings.findOne({ where: { scope_key: 'global' } })); },
    async update({ channel = 'whatsapp', rate, earlyWindow, earlyLimit, revision, actorId }) {
      if (!['whatsapp', 'email'].includes(channel)) throw reject('Canal no válido.');
      if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < .001 || rate > 1) {
        throw reject('El límite de bajas debe estar entre 0,1 % y 100 %.');
      }
      if (earlyWindow !== undefined && (!Number.isSafeInteger(earlyWindow) || earlyWindow < 0 || earlyWindow > 100)) {
        throw reject('La muestra inicial debe tener entre 0 y 100 envíos.');
      }
      if (earlyLimit !== undefined && (!Number.isSafeInteger(earlyLimit) || earlyLimit < 1 || earlyLimit > 100)) {
        throw reject('El número de bajas iniciales debe estar entre 1 y 100.');
      }
      if (!Number.isSafeInteger(Number(actorId)) || Number(actorId) <= 0) throw reject('Administrador requerido.', 403);
      return sequelize.transaction(async transaction => {
        let row = await Settings.findOne({ where: { scope_key: 'global' }, transaction, lock: transaction.LOCK.UPDATE });
        const before = snapshot(row);
        if (revision !== before.revision) throw stale();
        const previous = before.channels[channel];
        const next = { max_opt_out_rate: rate, early_window: earlyWindow ?? previous.early_window,
          early_limit: earlyLimit ?? previous.early_limit };
        if (next.early_window && next.early_limit > next.early_window) {
          throw reject('El número de bajas para pausar no puede superar la muestra inicial.');
        }
        if (Object.keys(next).every(key => next[key] === previous[key])) return before;
        if (!row) row = await Settings.create({ scope_key: 'global', settings: {}, updated_by: Number(actorId) }, { transaction });
        const policyRevision = crypto.randomBytes(32).toString('hex');
        await row.update({ settings: { ...row.settings,
          ...(channel === 'whatsapp' ? { max_opt_out_rate: rate } : {}),
          queue_quality: { ...row.settings?.queue_quality, [channel]: next }, quality_policy_revision: policyRevision,
        }, updated_by: Number(actorId) }, { transaction });
        await Events.create({
          dedupe_key: crypto.createHash('sha256').update('global:marketing-quality:' + policyRevision).digest('hex'),
          source: 'admin_monitoring', event_type: 'global_quality_policy_updated', severity: 'info', occurred_at: new Date(),
          payload: { channel, before: previous, after: next, actor_id: Number(actorId) },
        }, { transaction });
        return snapshot(row);
      }).catch(error => {
        if (['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT', 'ER_DUP_ENTRY'].includes(error?.parent?.code)
          || error.name === 'SequelizeUniqueConstraintError') throw stale();
        throw error;
      });
    },
  };
}

let instance;
module.exports = { snapshot, createService, current: () => instance || (instance = createService({ db: require('../../models') })) };

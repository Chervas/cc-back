'use strict';

const CHANNELS = ['whatsapp', 'social'];
function key(clinicId, channel, campaignWeb = false) {
  if (!Number.isSafeInteger(clinicId) || clinicId < 1 || !CHANNELS.includes(channel)
    || (campaignWeb && channel !== 'whatsapp')) {
    throw Object.assign(new Error('lead_capture_scope_invalid'), { status: 400 });
  }
  return `inbound_lead_capture_${channel}__clinic_${clinicId}${campaignWeb ? '__campaign_web' : ''}`;
}
function current(db, clinicId, channel, transaction, campaignWeb = false) {
  return db.AutomationFlowTemplateV2.findOne({
    where: {
      clinic_id: clinicId,
      template_key: key(clinicId, channel, campaignWeb),
      published_at: { [db.Sequelize.Op.ne]: null },
    },
    order: [['version', 'DESC']],
    transaction,
  });
}
function status(channel, row) {
  return {
    channel,
    active: !!row?.is_active,
    effective_from: row?.trigger_config?.effective_from || null,
    template_id: row?.id || null,
    template_key: row?.template_key || null,
    public_id: row?.public_id || null,
    version: row?.version || null,
  };
}
async function setFlow(db, clinicId, channel, actorId, active, campaignWeb) {
  const templateKey = key(clinicId, channel, campaignWeb);
  if (typeof active !== 'boolean' || !Number.isSafeInteger(actorId) || actorId <= 0)
    throw Object.assign(new Error('lead_capture_config_invalid'), { status: 400 });
  return db.sequelize.transaction(async (transaction) => {
    const clinic = await db.Clinica.findByPk(clinicId, {
      attributes: ['id_clinica', 'grupoClinicaId'],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!clinic) throw Object.assign(new Error('clinic_not_found'), { status: 404 });
    const groupId = clinic.grupoClinicaId || null;
    const old = await current(db, clinicId, channel, transaction, campaignWeb);
    if (old && !!old.is_active === active && (!campaignWeb || old.group_id === groupId)) return old;
    const now = new Date();
    const config = {
      managed_feature: 'inbound_lead_capture',
      channel,
      ...(campaignWeb ? { campaign_web: true } : {}),
      channel_scope: 'selected',
      channels: channel === 'whatsapp' ? ['whatsapp'] : ['instagram', 'messenger'],
      effective_from: now.toISOString(),
    };
    const name = campaignWeb ? 'Recibir interesados de campañas web por WhatsApp'
      : channel === 'whatsapp' ? 'Crear lead cuando pidan información por WhatsApp' : 'Crear lead cuando pidan información en redes';
    const nodes = [
      {
        id: 'N1',
        type: 'trigger/message_received',
        config,
        outputs: { on_success: 'N2' },
        position: { x: 260, y: 100 },
      },
      {
        id: 'N2',
        type: 'action/inbound_lead_capture',
        config: {},
        outputs: { on_success: 'N3' },
        position: { x: 260, y: 260 },
      },
      { id: 'N3', type: 'control/end', config: {}, outputs: {}, position: { x: 260, y: 420 } },
    ];
    if (old?.is_active) await old.update({ is_active: false }, { transaction });
    return db.AutomationFlowTemplateV2.create(
      {
        public_id: `flw_inbound_lead_capture_${channel}_${clinicId}${campaignWeb ? '_campaign_web' : ''}`,
        template_key: templateKey,
        version: (old?.version || 0) + 1,
        engine_version: 'v2',
        name,
        trigger_type: 'message_received',
        trigger_config: config,
        is_active: active,
        is_system: false,
        clinic_id: clinicId,
        group_id: groupId,
        entry_node_id: 'N1',
        nodes,
        created_by: actorId,
        published_by: actorId,
        published_at: now,
      },
      { transaction },
    );
  });
}
async function save(db, clinicId, channel, actorId, active) {
  return status(channel, await setFlow(db, clinicId, channel, actorId, active, false));
}
function ensureCampaignWeb(db, clinicId, actorId) {
  return setFlow(db, clinicId, 'whatsapp', actorId, true, true);
}
function effective(flow, at) {
  const since = Date.parse(flow?.trigger_config?.effective_from);
  return (
    !!flow?.is_active &&
    flow.trigger_config?.managed_feature === 'inbound_lead_capture' &&
    flow.trigger_config.campaign_web !== true &&
    Number.isFinite(since) &&
    at >= since
  );
}
module.exports = { CHANNELS, key, current, status, save, effective, ensureCampaignWeb };

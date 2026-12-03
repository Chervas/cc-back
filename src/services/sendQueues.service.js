'use strict';

const db = require('../../models');
const { isGlobalAdmin, STAFF_ROLES } = require('../lib/role-helpers');
const { resolveClinicScope } = require('../lib/clinicScope');
const { hasMarketingClinicScopeAccess } = require('../lib/marketingScopeAccess');

const { Op } = db.Sequelize;
const ACTIVE_MEMBERSHIP_WHERE = {
  [Op.or]: [{ estado_invitacion: 'aceptada' }, { estado_invitacion: null }],
};

function toInt(value) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function numberValue(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function statusGroup(status) {
  const normalized = String(status || '').trim().toLowerCase();
  if (['failed', 'rejected', 'bounced', 'complained', 'suppressed', 'dead_letter'].includes(normalized)) return 'error';
  if (
    normalized.startsWith('paused')
    || ['pause_requested', 'waiting_approval', 'waiting_template_approval', 'blocked', 'held_meta', 'paused_review'].includes(normalized)
  ) return 'paused';
  if (['completed', 'delivered', 'sent', 'cancelled', 'archived'].includes(normalized)) return 'history';
  return 'active';
}

function statusPresentation(status) {
  const normalized = String(status || '').trim().toLowerCase();
  const presentations = {
    queued: {
      label: 'En cola',
      explanation: 'La cola está preparada y comenzará cuando le corresponda según su horario y dosificación.',
    },
    sending: {
      label: 'Enviando',
      explanation: 'Clinicaclick está enviando la tanda actual.',
    },
    scheduled: {
      label: 'Programada',
      explanation: 'La cola comenzará en la fecha indicada.',
    },
    waiting: {
      label: 'En espera',
      explanation: 'La cola espera a que llegue el momento del siguiente envío.',
    },
    waiting_next_batch: {
      label: 'Esperando siguiente tanda',
      explanation: 'La tanda actual ha terminado y la cola espera el intervalo configurado antes de continuar.',
    },
    waiting_template_approval: {
      label: 'Esperando aprobación de WhatsApp',
      explanation: 'La cola no enviará hasta que WhatsApp apruebe la plantilla necesaria.',
    },
    waiting_approval: {
      label: 'Pendiente de aprobación',
      explanation: 'La cola necesita una aprobación antes de poder comenzar.',
    },
    awaiting_delivery: {
      label: 'Esperando confirmación de WhatsApp',
      explanation: 'WhatsApp ha aceptado los mensajes. Clinicaclick espera sus confirmaciones de entrega o error antes de cerrar la cola.',
    },
    held_meta: {
      label: 'En revisión por WhatsApp',
      explanation: 'WhatsApp ha detenido temporalmente el envío mientras revisa la plantilla o la calidad del número.',
    },
    pause_requested: {
      label: 'Pausando',
      explanation: 'La pausa está solicitada y se aplicará antes de iniciar una nueva tanda.',
    },
    paused: {
      label: 'Pausada',
      explanation: 'La cola está pausada y no realizará nuevos envíos.',
    },
    paused_quality: {
      label: 'Pausada por calidad',
      explanation: 'La cola está pausada para proteger la calidad del número de WhatsApp.',
    },
    paused_limit: {
      label: 'Pausada por límite',
      explanation: 'La cola está pausada porque se ha alcanzado un límite de envío.',
    },
    paused_template: {
      label: 'Pausada por plantilla',
      explanation: 'La cola necesita una plantilla válida y aprobada antes de continuar.',
    },
    paused_config: {
      label: 'Pausada por configuración',
      explanation: 'La cola necesita completar su configuración antes de continuar.',
    },
    paused_review: {
      label: 'Pendiente de revisión',
      explanation: 'La cola necesita una revisión manual antes de poder continuar.',
    },
    blocked: {
      label: 'Bloqueada',
      explanation: 'La cola no puede continuar hasta que se resuelva el motivo indicado.',
    },
    failed: {
      label: 'Error',
      explanation: 'La cola se ha detenido por un error. Revisa el detalle antes de reanudarla.',
    },
    rejected: {
      label: 'Rechazado',
      explanation: 'El proveedor ha rechazado este envío.',
    },
    bounced: {
      label: 'Correo devuelto',
      explanation: 'El servidor de destino ha devuelto el correo.',
    },
    complained: {
      label: 'Marcado como no deseado',
      explanation: 'La persona destinataria ha marcado el correo como no deseado.',
    },
    suppressed: {
      label: 'Suprimido',
      explanation: 'El envío se ha detenido para proteger la reputación del remitente.',
    },
    dead_letter: {
      label: 'Error definitivo',
      explanation: 'El envío agotó sus reintentos y necesita revisión manual.',
    },
    completed: {
      label: 'Finalizada',
      explanation: 'La cola ha terminado y no quedan mensajes pendientes.',
    },
    delivered: {
      label: 'Entregado',
      explanation: 'El proveedor ha confirmado la entrega del mensaje.',
    },
    sent: {
      label: 'Enviado',
      explanation: 'El mensaje fue enviado correctamente.',
    },
    cancelled: {
      label: 'Cancelada',
      explanation: 'La cola fue cancelada y no realizará más envíos.',
    },
    archived: {
      label: 'Archivada',
      explanation: 'La cola está cerrada y archivada.',
    },
  };
  return presentations[normalized] || {
    label: normalized ? normalized.replace(/_/g, ' ') : 'Sin estado',
    explanation: null,
  };
}

function normalizeSearchText(...values) {
  return values
    .filter((value) => value !== null && value !== undefined)
    .join(' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function marketingQueuePresentation(row = {}, dispatch = {}) {
  const criteria = row.criteria || {};
  const objectiveId = String(row.objective_id || '').trim().toLowerCase();
  const searchable = normalizeSearchText(
    dispatch.context,
    dispatch.label,
    row.name,
    row.source,
  );
  const isReviewRequest = [true, 1, '1', 'true'].includes(criteria.review_request)
    || searchable.includes('review_request')
    || searchable.includes('resena');

  if (isReviewRequest) {
    return {
      type: 'review_request',
      type_label: 'Solicitud de reseña',
      configuration_url: '/marketing/objetivos?objective=get_reviews',
      configuration_label: 'Abrir reseñas',
    };
  }
  if (objectiveId === 'mass_sends') {
    const campaignId = Number(row.id || 0);
    return {
      type: 'mass_send',
      type_label: 'Envío masivo',
      configuration_url: campaignId > 0
        ? `/marketing/herramientas/envios-masivos?campaign=${encodeURIComponent(campaignId)}`
        : '/marketing/herramientas/envios-masivos',
      configuration_label: 'Abrir envíos masivos',
    };
  }
  if (objectiveId === 'reactivate_patients') {
    return {
      type: 'patient_reactivation',
      type_label: 'Reactivación de pacientes',
      configuration_url: '/marketing/objetivos?objective=reactivate_patients',
      configuration_label: 'Abrir reactivación',
    };
  }
  return {
    type: 'marketing_campaign',
    type_label: 'Campaña',
    configuration_url: objectiveId
      ? `/marketing/objetivos?objective=${encodeURIComponent(objectiveId)}`
      : '/marketing/objetivos',
    configuration_label: 'Abrir campaña',
  };
}

function latestDate(...values) {
  const dates = values
    .filter(Boolean)
    .map((value) => new Date(value))
    .filter((value) => Number.isFinite(value.getTime()))
    .sort((left, right) => right.getTime() - left.getTime());
  return dates[0]?.toISOString() || null;
}

function formatDuration(milliseconds) {
  const minutes = Math.max(1, Math.round(numberValue(milliseconds) / 60000));
  if (minutes % (24 * 60) === 0) {
    const days = minutes / (24 * 60);
    return `${days} ${days === 1 ? 'día' : 'días'}`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} ${hours === 1 ? 'hora' : 'horas'}`;
  }
  return `${minutes} ${minutes === 1 ? 'minuto' : 'minutos'}`;
}

function describeDispatchCadence(dispatch = {}) {
  const configuredBatch = Math.max(1, numberValue(dispatch.batch_size, 1));
  const { batchSize: effectiveBatch, delayMs: effectiveDelay } = require('../lib/review-queue-presentation').effectiveDispatchCadence(dispatch);
  if (!effectiveDelay) {
    return { cadence: `${effectiveBatch} ${effectiveBatch === 1 ? 'mensaje' : 'mensajes'} por tanda`, cadence_note: null };
  }
  const cadence = `Hasta ${effectiveBatch} ${effectiveBatch === 1 ? 'mensaje' : 'mensajes'} por tanda · siguiente tanda tras ${formatDuration(effectiveDelay)}`;
  const cadenceNote = effectiveBatch < configuredBatch
    ? `La tanda configurada es de ${configuredBatch}; se ha reducido temporalmente a ${effectiveBatch} para proteger el número.`
    : null;
  return { cadence, cadence_note: cadenceNote };
}

function humanizeQueueReason(reason) {
  const normalized = String(reason || '').trim();
  if (!normalized) return null;
  const labels = {
    outside_business_hours: 'Esperando al próximo horario de atención.',
    meta_error_131042_payment_missing:'Pausada por un rechazo de pago de Meta. Revisa el método de pago del emisor.',
    payment_recovery_pending:'Pausada hasta confirmar la recuperación del pago del emisor.',
    whatsapp_sender_health_blocked:'Pausada porque el emisor no está operativo. Revisa su diagnóstico en Monitorización.',
    paused_by_user: 'Pausada manualmente.',
    cancelled_by_user: 'Cancelada manualmente.',
    legacy_messaging_limit_review: 'Detenida hasta revisar el límite de envío anterior.',
    read_rate_low: 'Pausada porque la tasa de lectura es baja.',
    early_warmup_opt_out: 'Pausada por una baja durante el calentamiento del número.',
    opt_out_rate_high: 'Pausada porque varias personas han solicitado la baja.',
    template_not_approved: 'La plantilla de WhatsApp todavía no está aprobada.',
    template_quality_assessment: 'WhatsApp está evaluando la calidad de la plantilla.',
  };
  return labels[normalized] || normalized.replace(/_/g, ' ');
}

async function accessibleClinics(userId) {
  const clinicRows = await db.Clinica.findAll({
    attributes: ['id_clinica', 'nombre_clinica', 'grupoClinicaId'],
    order: [['nombre_clinica', 'ASC']],
    raw: true,
  });
  if (isGlobalAdmin(Number(userId))) return clinicRows;
  const memberships = await db.UsuarioClinica.findAll({
    where: {
      id_usuario: Number(userId),
      rol_clinica: { [Op.in]: STAFF_ROLES },
      ...ACTIVE_MEMBERSHIP_WHERE,
    },
    attributes: ['id_clinica'],
    raw: true,
  });
  const allowed = new Set(memberships.map((row) => Number(row.id_clinica)));
  return clinicRows.filter((clinic) => allowed.has(Number(clinic.id_clinica)));
}

function listClinicIds(row) {
  return Array.from(new Set([
    toInt(row?.clinica_id),
    ...(Array.isArray(row?.clinic_ids) ? row.clinic_ids.map(toInt) : []),
  ].filter(Boolean)));
}

async function marketingQueues({ clinicIds, clinicNameById, clinicsByGroupId, reviewOnly = false, includeHistory = false, queueId = null }) {
  if (!clinicIds.length) return [];
  const groupIds = Array.from(clinicsByGroupId.keys());
  const lists = await db.MarketingPatientList.findAll({
    where: {
      ...(queueId ? { id:Number(String(queueId).split(':')[1]) } : {}),
      ...(reviewOnly ? { [Op.and]: [db.Sequelize.literal(`objective_id='mass_sends' ${includeHistory ? '' : "AND status<>'archived'"} AND
        (JSON_UNQUOTE(JSON_EXTRACT(criteria,'$.review_request')) IN ('true','1')
          OR JSON_UNQUOTE(JSON_EXTRACT(criteria,'$.template_usage'))='solicitud_resena')`)] } : {}),
      [Op.or]: [
        { clinica_id: { [Op.in]: clinicIds } },
        ...(groupIds.length ? [{ grupo_clinica_id: { [Op.in]: groupIds }, ...(reviewOnly ? { clinica_id: null } : {}) }] : []),
      ],
    },
    order: [['updated_at', 'DESC']],
    ...(reviewOnly ? {} : { limit: 250 }),
    raw: true,
  });
  const { projectDispatchJobs, canResumeIdentityConflict } = require('./marketingBulkSends.service');
  const rows = await projectDispatchJobs(lists);
  const rowIds = rows.map((row) => Number(row.id)).filter(Number.isInteger);
  const needsEmailStats = !reviewOnly || rows.some(r=>Array.isArray(r.criteria?.channels)?r.criteria.channels.includes('email'):r.channel==='email');
  const directScopeListIds=rows.filter(r=>clinicIds.includes(Number(r.clinica_id))).map(r=>Number(r.id));
  const itemStats = rowIds.length
    ? await db.sequelize.query(
        `
          SELECT
            list_id,
            SUM(CASE WHEN selected = 1 AND status = 'ready' THEN 1 ELSE 0 END) AS eligible,
            SUM(CASE WHEN dispatch_status IN ('sent','delivered','read','replied','failed') THEN 1 ELSE 0 END) AS processed,
            SUM(CASE WHEN selected = 1 AND status = 'ready' AND (dispatch_status IS NULL OR dispatch_status IN ('pending','queued','sending','accepted','held_quality')) THEN 1 ELSE 0 END) AS pending,
            SUM(CASE WHEN dispatch_status = 'failed' OR failed_at IS NOT NULL THEN 1 ELSE 0 END) AS failed,
            SUM(CASE WHEN dispatch_status IN ('read','replied') OR read_at IS NOT NULL THEN 1 ELSE 0 END) AS whatsapp_read,
          ${needsEmailStats ? `
            SUM(CASE WHEN selected = 1 AND status = 'ready' AND email IS NOT NULL THEN 1 ELSE 0 END) AS email_eligible,
            SUM(CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(channel_status, '$.email.status')) IN ('sent','delivered','bounced','complained','suppressed','failed','rejected','cancelled') THEN 1 ELSE 0 END) AS email_processed,
            SUM(CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(channel_status, '$.email.status')) IN ('bounced','complained','failed','rejected') THEN 1 ELSE 0 END) AS email_failed,
            SUM(CASE WHEN selected = 1 AND status = 'ready' AND email IS NOT NULL AND (channel_status IS NULL OR JSON_UNQUOTE(JSON_EXTRACT(channel_status, '$.email.status')) IS NULL OR JSON_UNQUOTE(JSON_EXTRACT(channel_status, '$.email.status')) IN ('pending','ready','queued','sending','accepted')) THEN 1 ELSE 0 END) AS email_pending,
            MAX(JSON_UNQUOTE(JSON_EXTRACT(channel_status, '$.email.sent_at'))) AS email_last_sent_at,
          ` : '0 email_eligible,0 email_processed,0 email_failed,0 email_pending,NULL email_last_sent_at,'}
            MAX(sent_at) AS last_sent_at
          FROM MarketingPatientListItems
          WHERE list_id IN (:rowIds)
          ${reviewOnly ? `AND (clinica_id IN (:clinicIds) OR (clinica_id IS NULL AND list_id IN (:directScopeListIds)))` : ''}
          GROUP BY list_id
        `,
        { replacements: { rowIds, clinicIds, directScopeListIds:directScopeListIds.length?directScopeListIds:[0] }, type: db.Sequelize.QueryTypes.SELECT },
      )
    : [];
  const itemStatsByListId = new Map(itemStats.map((item) => [Number(item.list_id), item]));

  return rows.flatMap((row) => {
    const directClinicIds = listClinicIds(row).filter((id) => clinicIds.includes(id));
    const directReviewOwner = reviewOnly && toInt(row.clinica_id) && (!Array.isArray(row.clinic_ids)||row.clinic_ids.every(id=>Number(id)===Number(row.clinica_id)));
    const groupClinicIds = directReviewOwner ? [] : clinicsByGroupId.get(toInt(row.grupo_clinica_id)) || [];
    const scopedClinicIds = Array.from(new Set([...directClinicIds, ...groupClinicIds]));
    if (!scopedClinicIds.length) return [];
    const whatsappDispatch = row.criteria?.dispatch || {};
    const emailDispatch = row.email_dispatch || {};
    const channels = Array.isArray(row.criteria?.channels) ? row.criteria.channels : [row.channel || 'whatsapp'];
    const activeStatuses = new Set(['queued', 'sending', 'scheduled', 'waiting', 'waiting_next_batch', 'awaiting_delivery', 'paused', 'failed']);
    const whatsappStatus = String(whatsappDispatch.status || '').toLowerCase();
    const emailStatus = String(emailDispatch.status || '').toLowerCase();
    const preferEmail = channels.includes('email') && (!channels.includes('whatsapp')
      || (!activeStatuses.has(whatsappStatus) && activeStatuses.has(emailStatus)));
    const dispatch = preferEmail ? { ...emailDispatch, context: 'email', label: 'Envío masivo por email' } : whatsappDispatch;
    const effectiveStatus = reviewOnly && row.status === 'archived' ? 'archived' : String(dispatch.status || row.status || '').toLowerCase();
    const visibleStatuses = new Set([
      'queued', 'sending', 'scheduled', 'waiting', 'waiting_next_batch',
      'waiting_template_approval', 'held_meta', 'awaiting_delivery',
      'paused', 'paused_quality', 'paused_limit', 'paused_template', 'paused_config', 'paused_review',
      'failed', 'completed', 'cancelled',
    ]);
    if (reviewOnly && includeHistory) visibleStatuses.add('archived');
    if (!visibleStatuses.has(effectiveStatus)) return [];
    const counters = row.counters || {};
    const stats = itemStatsByListId.get(Number(row.id)) || {};
    const eligible = numberValue(stats.eligible, counters.ready_total ?? counters.selected ?? counters.total);
    const whatsappTotal = channels.includes('whatsapp') ? eligible : 0;
    const emailTotal = channels.includes('email') ? numberValue(stats.email_eligible, 0) : 0;
    const whatsappProcessed = channels.includes('whatsapp') ? numberValue(stats.processed, counters.sent ?? counters.processed) : 0;
    const emailProcessed = channels.includes('email') ? numberValue(stats.email_processed, 0) : 0;
    const whatsappFailed = channels.includes('whatsapp') ? numberValue(stats.failed, counters.failed ?? counters.errors) : 0;
    const emailFailed = channels.includes('email') ? numberValue(stats.email_failed, 0) : 0;
    const whatsappPending = channels.includes('whatsapp') ? numberValue(stats.pending, Math.max(0, whatsappTotal - whatsappProcessed)) : 0;
    const emailPending = channels.includes('email') ? numberValue(stats.email_pending, Math.max(0, emailTotal - emailProcessed)) : 0;
    const total = whatsappTotal + emailTotal;
    const processed = whatsappProcessed + emailProcessed;
    const failed = whatsappFailed + emailFailed;
    const pending = whatsappPending + emailPending;
    const group = statusGroup(effectiveStatus);
    const failedIdentity = !preferEmail && canResumeIdentityConflict(dispatch);
    const statusCopy = preferEmail && effectiveStatus === 'awaiting_delivery'
      ? {
          label: 'Entregando emails',
          explanation: 'Los emails ya están en la cola segura. Clinicaclick espera la aceptación o el error del proveedor antes de cerrarla.',
        }
      : failedIdentity ? {
          label: 'Envío interrumpido',
          explanation: 'El teléfono de un destinatario no coincidía con su conversación. Al reanudar se excluirán los destinatarios con ese conflicto.',
        } : statusPresentation(effectiveStatus);
    const cadence = describeDispatchCadence(dispatch);
    const presentation = marketingQueuePresentation(row, dispatch);
    const templateSnapshot = dispatch.template_snapshot || row.template_snapshot || {};
    const businessHours = dispatch.business_hours || {};
    const actionScope = directReviewOwner ? String(row.clinica_id) : toInt(row.grupo_clinica_id)
      ? `group:${toInt(row.grupo_clinica_id)}`
      : scopedClinicIds.join(',');
    const adminDecision = String(dispatch.admin_resolution?.decision || '').toLowerCase();
    const cannotResume = ['pause_requested', 'held_meta', 'paused_review', 'awaiting_delivery'].includes(effectiveStatus)
      || ['cancelled', 'changes_required'].includes(adminDecision);
    return [{
      id: `marketing:${row.id}`,
      source_id: row.id,
      source_type: 'marketing_list',
      ...presentation,
      type_label: channels.length > 1 ? `${presentation.type_label} · WhatsApp + email` : presentation.type_label,
      title: dispatch.label || row.name || 'Envío de marketing',
      channel: channels.length > 1 ? 'multichannel' : String(channels[0] || 'whatsapp').toLowerCase(),
      status: effectiveStatus,
      status_group: group,
      status_label: statusCopy.label,
      status_explanation: statusCopy.explanation,
      clinic_ids: scopedClinicIds,
      clinic_name: scopedClinicIds.length === 1 ? clinicNameById.get(scopedClinicIds[0]) : `${scopedClinicIds.length} clínicas`,
      total,
      processed: group === 'history' ? total : Math.min(total, processed),
      pending: group === 'history' ? 0 : pending,
      failed,
      read_rate: whatsappProcessed > whatsappFailed
        ? Math.min(100, Math.round(100 * numberValue(stats.whatsapp_read, counters.read) / (whatsappProcessed - whatsappFailed))) : null,
      channel_stats: {
        whatsapp: { total: whatsappTotal, processed: whatsappProcessed, pending: whatsappPending, failed: whatsappFailed, status: whatsappStatus || null },
        email: { total: emailTotal, processed: emailProcessed, pending: emailPending, failed: emailFailed, status: emailStatus || null },
      },
      next_at: dispatch.next_allowed_at || null,
      cadence: cadence.cadence,
      cadence_note: cadence.cadence_note,
      batch_size: require('../lib/review-queue-presentation').effectiveDispatchCadence(dispatch).batchSize,
      configured_batch_size: numberValue(dispatch.batch_size, 1),
      schedule: (reviewOnly ? describeReviewSchedule(businessHours) : null) || businessHours.label || (
        businessHours.start_time && businessHours.end_time
          ? `${businessHours.start_time}-${businessHours.end_time}`
          : null
      ),
      template_name: templateSnapshot.display_name || templateSnapshot.name || null,
      message_preview: templateSnapshot.body || null,
      sender: dispatch.account_quality?.phone_number_id || null,
      sender_label: dispatch.sender_display_name || dispatch.sender_phone_number || dispatch.account_quality?.display_phone_number || null,
      ...(reviewOnly ? {
        title: row.name || dispatch.label || 'Solicitud de reseñas',
        pause_reason: dispatch.paused_reason || dispatch.last_error || null,
        attention: require('../lib/review-queue-presentation').queueAttention(dispatch,effectiveStatus,{failedIdentity}),
        delivery_plan: require('../lib/review-queue-presentation').deliveryPlan(dispatch,{pending,status:effectiveStatus}),
        processed: Math.min(total, processed),
        started: !!(latestDate(row.last_sent_at, stats.last_sent_at, stats.email_last_sent_at)
          || processed > 0 || effectiveStatus === 'sending' && dispatch.started_at),
        started_at: dispatch.started_at || null,
        review_source: row.criteria?.review_audience_mode || row.criteria?.review_source || 'configured',
        review_sender_name: row.criteria?.review_sender_name || null,
        review_display_name: row.criteria?.review_display_clinic_name || clinicNameById.get(scopedClinicIds[0]) || null,
        profile_name: row.criteria?.review_profile_alias_location_name || row.criteria?.review_display_clinic_name || clinicNameById.get(scopedClinicIds[0]) || null,
        sender_label: dispatch.sender_snapshot?.label || dispatch.sender_display_name || dispatch.sender_phone_number || null,
        message_image_url: [row.criteria?.review_team_photo_url, templateSnapshot.header_image_url, templateSnapshot.image_url, templateSnapshot.media_url]
          .find(url => typeof url === 'string' && /^https:\/\//i.test(url)) || null,
        excluded: Math.max(0, numberValue(counters.total, total) - total),
        schedule_source: businessHours.source || dispatch.time_mode || null,
      } : {}),
      error: failedIdentity ? statusCopy.explanation : humanizeQueueReason(dispatch.paused_reason || dispatch.last_error || row.safety_gates?.reason),
      can_pause: group === 'active' && pending > 0,
      can_resume: (group === 'paused' || failedIdentity) && pending > 0 && !cannotResume,
      action_scope: actionScope,
      created_at: row.created_at,
      last_sent_at: latestDate(row.last_sent_at, stats.last_sent_at, stats.email_last_sent_at),
      updated_at: row.updated_at,
    }];
  });
}

function describeReviewSchedule(hours = {}) {
  const days = values => {
    const list = [...new Set(values.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 7))].sort((a,b)=>a-b);
    if (list.join(',') === '1,2,3,4,5') return 'L-V';
    if (list.length === 7) return 'L-D';
    return list.map(n => ['','L','M','X','J','V','S','D'][n]).join(', ');
  };
  const configured = days(Array.isArray(hours.allowed_weekdays) ? hours.allowed_weekdays : []);
  if (hours.label) return [configured,hours.label].filter(Boolean).join(' · ');
  const intervals = hours.intervals_by_weekday || hours.intervalsByWeekday;
  if (intervals && typeof intervals === 'object') {
    const groups = new Map();
    for (const [day,list] of Object.entries(intervals)) {
      const text = (Array.isArray(list) ? list : []).map(i => {
        const start = i?.start_time || i?.start, end = i?.end_time || i?.end;
        return start && end ? `${start}-${end}` : '';
      }).filter(Boolean).join(' / ');
      if (text) groups.set(text,[...(groups.get(text)||[]),day]);
    }
    if (groups.size) return [...groups].map(([time,weekdays]) => `${days(weekdays)} ${time}`).join(' · ');
  }
  return hours.start_time && hours.end_time ? [configured,`${hours.start_time}-${hours.end_time}`].filter(Boolean).join(' · ') : null;
}

function summarizeLeadBackfillQueue({ summary = {}, related = [], jobStatus = 'completed', now = new Date() } = {}) {
  let sent = 0;
  let failed = 0;
  let terminalSkipped = 0;
  let waiting = 0;
  const sentDates = [];
  const nextDates = [];

  for (const execution of related) {
    const status = String(execution?.status || '').toLowerCase();
    const sendOutput = execution?.context?.outputs?.N9 || execution?.context?.outputs?.N7 || {};
    if (sendOutput.message_id) {
      sent += 1;
      const sentAt = sendOutput.at || sendOutput.sent_at || execution?.updated_at || execution?.updatedAt;
      if (sentAt) sentDates.push(sentAt);
    } else if (['failed', 'dead_letter'].includes(status) || execution?.last_error || String(sendOutput.status || '').toLowerCase() === 'error') {
      failed += 1;
    } else if (['completed', 'cancelled'].includes(status)) {
      terminalSkipped += 1;
    } else {
      waiting += 1;
    }
    if (execution?.wait_until) {
      const candidate = new Date(execution.wait_until);
      if (Number.isFinite(candidate.getTime()) && candidate.getTime() >= now.getTime()) nextDates.push(candidate);
    }
  }

  nextDates.sort((left, right) => left.getTime() - right.getTime());
  const declaredQueued = numberValue(summary.queued, 0);
  const total = Math.max(related.length, declaredQueued);
  const processed = Math.min(total, sent + failed + terminalSkipped);
  const pending = Math.max(waiting, total - processed);
  const candidateTotal = Math.max(total, numberValue(summary.candidate_total, numberValue(summary.total, total)));
  const skipped = Math.max(0, numberValue(summary.skipped, 0)) + terminalSkipped;
  const effectiveStatus = pending > 0
    ? 'waiting'
    : failed > 0 && sent === 0
      ? 'failed'
      : String(jobStatus || 'completed');

  return {
    candidateTotal,
    effectiveStatus,
    failed,
    lastSentAt: latestDate(...sentDates),
    nextAt: nextDates[0]?.toISOString() || null,
    pending,
    processed,
    sent,
    skipped,
    excludedCall: Math.max(0, numberValue(summary.excluded_call_total, 0)),
    terminalSkipped,
    total,
    waiting,
  };
}

async function leadBackfillQueues({ clinicIds, clinicNameById }) {
  if (!clinicIds.length) return [];
  const jobs = await db.JobRequest.findAll({
    where: { type: 'lead_auto_reply_backfill' },
    order: [['created_at', 'DESC']],
    limit: 100,
    raw: true,
  });
  const scopedJobs = jobs.filter((job) => clinicIds.includes(toInt(job.payload?.clinic_id)));
  const executionIds = scopedJobs.flatMap((job) => {
    const summary = job.result_summary?.result || job.result_summary || {};
    return Array.isArray(summary.execution_ids) ? summary.execution_ids.map(toInt).filter(Boolean) : [];
  });
  const executions = executionIds.length
    ? await db.FlowExecutionV2.findAll({
        where: { id: { [Op.in]: executionIds } },
        attributes: ['id', 'status', 'wait_until', 'context', 'last_error', 'created_at', 'updated_at'],
        raw: true,
      })
    : [];
  const executionById = new Map(executions.map((execution) => [Number(execution.id), execution]));

  return scopedJobs.map((job) => {
    const summary = job.result_summary?.result || job.result_summary || {};
    const ids = Array.isArray(summary.execution_ids) ? summary.execution_ids.map(toInt).filter(Boolean) : [];
    const related = ids.map((id) => executionById.get(id)).filter(Boolean);
    const queue = summarizeLeadBackfillQueue({ summary, related, jobStatus: job.status });
    const effectiveStatus = queue.effectiveStatus;
    const group = statusGroup(effectiveStatus);
    const statusCopy = statusPresentation(effectiveStatus);
    const clinicId = toInt(job.payload?.clinic_id);
    return {
      id: `lead:${job.id}`,
      source_id: job.id,
      source_type: 'lead_backfill',
      type: 'lead_first_contact',
      type_label: 'Primer contacto con leads',
      configuration_url: '/marketing/leads',
      configuration_label: 'Abrir configuración de leads',
      title: 'Primer contacto con leads que ya estaban pendientes',
      channel: 'whatsapp',
      status: effectiveStatus,
      status_group: group,
      status_label: statusCopy.label,
      status_explanation: statusCopy.explanation,
      clinic_ids: clinicId ? [clinicId] : [],
      clinic_name: clinicNameById.get(clinicId) || null,
      total: queue.total,
      candidate_total: queue.candidateTotal,
      queued: queue.total,
      sent: queue.sent,
      skipped: queue.skipped,
      excluded_call_count: queue.excludedCall,
      skipped_reasons: summary.skipped_reasons || {},
      processed: group === 'history' ? queue.total : queue.processed,
      pending: group === 'history' ? 0 : queue.pending,
      failed: queue.failed,
      next_at: queue.nextAt,
      cadence: 'Un envío cada 30 minutos por número emisor',
      cadence_note: 'Solo se dosifican así los leads que ya estaban pendientes al activar la automatización.',
      message_preview: 'Primer mensaje automático de contacto configurado en la automatización de leads.',
      template_name: null,
      schedule: 'Dentro del horario de atención de la clínica',
      can_pause: false,
      can_resume: false,
      action_scope: clinicId ? String(clinicId) : null,
      sender: null,
      error: job.error_message || related.find((execution) => execution.last_error)?.last_error || null,
      created_at: job.created_at,
      last_sent_at: queue.lastSentAt,
      updated_at: job.updated_at,
    };
  });
}

async function emailQueues({ clinicIds, clinicNameById }) {
  if (!clinicIds.length) return [];
  const rows = await db.EmailMessage.findAll({
    where: {
      clinica_id: { [Op.in]: clinicIds },
      status: { [Op.in]: ['queued', 'sending', 'failed', 'rejected', 'bounced', 'complained', 'suppressed'] },
      [Op.or]: [
        { related_type: null },
        { related_type: { [Op.ne]: 'marketing_bulk_send' } },
      ],
    },
    order: [['updated_at', 'DESC']],
    limit: 100,
    raw: true,
  });
  return rows.map((row) => {
    const group = statusGroup(row.status);
    const statusCopy = statusPresentation(row.status);
    const isMarketing = String(row.stream || '').toLowerCase() === 'marketing';
    return {
      id: `email:${row.id}`,
      source_id: row.id,
      source_type: 'email',
      type: isMarketing ? 'marketing_email' : 'transactional_email',
      type_label: isMarketing ? 'Correo comercial' : 'Correo transaccional',
      configuration_url: null,
      configuration_label: null,
      title: row.subject_key || row.template_key || 'Correo electrónico',
      channel: 'email',
      status: row.status,
      status_group: group,
      status_label: statusCopy.label,
      status_explanation: statusCopy.explanation,
      clinic_ids: [Number(row.clinica_id)],
      clinic_name: clinicNameById.get(Number(row.clinica_id)) || null,
      total: 1,
      processed: ['queued', 'sending'].includes(String(row.status)) ? 0 : 1,
      pending: ['queued', 'sending'].includes(String(row.status)) ? 1 : 0,
      failed: group === 'error' ? 1 : 0,
      next_at: row.queued_at || null,
      cadence: null,
      cadence_note: null,
      message_preview: row.subject_key || row.template_key || null,
      template_name: row.template_key || null,
      schedule: null,
      can_pause: false,
      can_resume: false,
      action_scope: String(row.clinica_id),
      sender: row.from_email || null,
      error: row.last_error_message || row.last_error_code || null,
      created_at: row.created_at,
      last_sent_at: row.sent_at || null,
      updated_at: row.updated_at,
    };
  });
}

async function resolveScopedClinics({ userId, scopeRaw }) {
  const clinics = await accessibleClinics(userId);
  const normalizedScope = String(scopeRaw || '').trim();
  if (!normalizedScope || normalizedScope.toLowerCase() === 'all') return clinics;
  const requested = await resolveClinicScope(normalizedScope, { allowAll: false });
  if (!requested.isValid || requested.notFound) {
    const error = new Error('El ámbito de clínicas seleccionado no es válido.');
    error.status = 400;
    throw error;
  }
  const requestedIds = new Set(requested.clinicIds.map(Number));
  return clinics.filter((clinic) => requestedIds.has(Number(clinic.id_clinica)));
}

async function whatsappTransportQueues({ clinicIds, clinicNameById }) {
  if (!clinicIds.length) return [];
  const [rows] = await db.sequelize.query(`SELECT c.clinic_id,
    JSON_UNQUOTE(JSON_EXTRACT(m.metadata,'$.dispatch_wait.lane')) lane,
    JSON_UNQUOTE(JSON_EXTRACT(m.metadata,'$.dispatch_wait.state')) dispatch_state,
    JSON_UNQUOTE(JSON_EXTRACT(m.metadata,'$.dispatch_wait.reason')) reason,
    COUNT(*) total, SUM(m.status IN ('sent','delivered','read')) sent,
    SUM(m.status IN ('delivered','read')) delivered, SUM(m.status='failed') failed,
    MIN(j.next_run_at) next_at, MIN(j.created_at) created_at, MAX(j.updated_at) updated_at
    FROM JobRequests j JOIN (SELECT MAX(id) latest_id FROM JobRequests
      WHERE type='whatsapp_authorized_dispatch_retry' AND created_at>=:since
        AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.__runtime_namespace'))=:namespace
      GROUP BY JSON_UNQUOTE(JSON_EXTRACT(payload,'$.message_id'))) latest ON latest.latest_id=j.id
    JOIN Messages m ON m.id=CAST(JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.message_id')) AS UNSIGNED)
    JOIN Conversations c ON c.id=m.conversation_id
    WHERE j.type='whatsapp_authorized_dispatch_retry' AND c.clinic_id IN (:clinicIds)
      AND j.created_at>=:since AND JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.__runtime_namespace'))=:namespace
    GROUP BY c.clinic_id,lane,dispatch_state,reason`, { replacements: { clinicIds,
    since: new Date(Date.now() - 7 * 86400000), namespace: require('./jobRequests.service').getCurrentRuntimeNamespace() } });
  const reasons = { whatsapp_capacity_minute: 'Presupuesto tecnico por minuto ocupado', rate_limited: 'Capacidad del broker ocupada',
    whatsapp_capacity_fairness: 'Turno reservado a otra clinica que ya estaba esperando',
    whatsapp_capacity_concurrency: 'Operaciones simultaneas ocupadas', whatsapp_broker_draining: 'Broker reiniciandose',
    broker_unavailable: 'Broker temporalmente no disponible', audit_unavailable: 'Esperando la entrega de la auditoria protegida',
    whatsapp_delivery_unknown: 'Conciliando una respuesta de transporte perdida' };
  return rows.map((row, index) => {
    const state = row.dispatch_state, review = ['review', 'expired'].includes(state) || Number(row.failed) > 0;
    const done = Number(row.delivered) === Number(row.total);
    return { id: `whatsapp-transport:${row.clinic_id}:${index}`, source_type: 'whatsapp_transport', type: 'whatsapp_dispatch',
      type_label: row.lane === 'commercial' ? 'Envios comerciales' : 'Citas y respuestas',
      title: row.lane === 'commercial' ? 'Transporte WhatsApp comercial' : 'Transporte WhatsApp asistencial', channel: 'whatsapp',
      status: review ? 'failed' : done ? 'delivered' : state === 'accepted' ? 'awaiting_delivery' : 'waiting',
      status_group: review ? 'error' : done ? 'history' : 'active',
      status_label: review ? 'Requiere revision' : done ? 'Entregados' : state === 'accepted' ? 'Aceptados; esperando entrega' : state === 'reconciling' ? 'Conciliando resultado' : 'Esperando capacidad',
      status_explanation: review ? 'No se reenviaran automaticamente. Revisa el motivo antes de actuar.'
        : state === 'accepted' ? 'Meta ha aceptado el envio; el trabajo terminado no acredita entrega al paciente.'
          : `${reasons[row.reason] || 'Transporte pendiente'}. Reanudacion automatica con el mismo mensaje; sin repetir la IA.`,
      clinic_ids: [Number(row.clinic_id)], clinic_name: clinicNameById.get(Number(row.clinic_id)),
      total: Number(row.total), sent: Number(row.sent), processed: Number(row.delivered), failed: Number(row.failed),
      pending: Math.max(0, Number(row.total) - Number(row.delivered) - Number(row.failed)), next_at: row.next_at,
      cadence: row.lane === 'commercial' ? 'Prioridad comercial; capacidad limitada por clinica' : 'Prioridad asistencial',
      configuration_url: '/ajustes?panel=jobs-monitoring&tab=whatsapp', configuration_label: 'Abrir monitorizacion WhatsApp',
      can_pause: false, can_resume: false, created_at: row.created_at, updated_at: row.updated_at };
  });
}

async function listSendQueues({ userId, scopeRaw }) {
  const clinics = await resolveScopedClinics({ userId, scopeRaw });
  const clinicIds = clinics.map((clinic) => Number(clinic.id_clinica));
  const clinicNameById = new Map(clinics.map((clinic) => [Number(clinic.id_clinica), clinic.nombre_clinica]));
  const clinicsByGroupId = new Map();
  for (const clinic of clinics) {
    const groupId = toInt(clinic.grupoClinicaId);
    if (!groupId) continue;
    clinicsByGroupId.set(groupId, [
      ...(clinicsByGroupId.get(groupId) || []),
      Number(clinic.id_clinica),
    ]);
  }
  const [marketing, leads, email, whatsappTransport] = await Promise.all([
    marketingQueues({ clinicIds, clinicNameById, clinicsByGroupId }),
    leadBackfillQueues({ clinicIds, clinicNameById }),
    emailQueues({ clinicIds, clinicNameById }),
    whatsappTransportQueues({ clinicIds, clinicNameById }),
  ]);
  const items = [...leads, ...marketing, ...email, ...whatsappTransport]
    .sort((left, right) => new Date(right.updated_at || 0).getTime() - new Date(left.updated_at || 0).getTime());
  return {
    items,
    clinics: clinics.map((clinic) => ({ id: clinic.id_clinica, name: clinic.nombre_clinica })),
    scope: {
      requested: String(scopeRaw || 'all'),
      clinic_ids: clinicIds,
      label: clinics.length === 1
        ? clinics[0].nombre_clinica
        : `${clinics.length} clínicas`,
    },
    summary: {
      total: items.length,
      active: items.filter((item) => item.status_group === 'active').length,
      paused: items.filter((item) => item.status_group === 'paused').length,
      error: items.filter((item) => item.status_group === 'error').length,
      history: items.filter((item) => item.status_group === 'history').length,
      pending_messages: items.filter(item => item.source_type !== 'whatsapp_transport').reduce((sum, item) => sum + numberValue(item.pending), 0),
      transport_pending_messages: whatsappTransport.reduce((sum, item) => sum + numberValue(item.pending), 0),
    },
  };
}

async function mutateSendQueue({ userId, queueId, action }) {
  const match = /^marketing:(\d+)$/.exec(String(queueId || '').trim());
  if (!match) {
    const error = new Error('Esta cola todavía no admite pausa manual.');
    error.status = 409;
    throw error;
  }
  const list = await db.MarketingPatientList.findByPk(Number(match[1]));
  if (!list) {
    const error = new Error('Cola de envío no encontrada.');
    error.status = 404;
    throw error;
  }
  const directReviewOwner=toInt(list.clinica_id)&&list.objective_id==='mass_sends'&&(list.criteria?.review_request===true||list.criteria?.template_usage==='solicitud_resena')&&(!Array.isArray(list.clinic_ids)||list.clinic_ids.every(id=>Number(id)===Number(list.clinica_id)));
  const actionScopeRaw = directReviewOwner ? String(list.clinica_id) : toInt(list.grupo_clinica_id)
    ? `group:${toInt(list.grupo_clinica_id)}`
    : [toInt(list.clinica_id), ...(Array.isArray(list.clinic_ids) ? list.clinic_ids.map(toInt) : [])]
        .filter(Boolean)
        .join(',');
  const scope = await resolveClinicScope(actionScopeRaw, { allowAll: false });
  if (!scope.isValid || !(await hasMarketingClinicScopeAccess({
    userId,
    clinicIds: scope.clinicIds,
    access: 'write',
  }))) {
    const error = new Error('No tienes permiso para modificar esta cola.');
    error.status = 403;
    throw error;
  }
  const marketingBulkSendsService = require('./marketingBulkSends.service');
  if (action === 'pause') {
    return marketingBulkSendsService.pauseCampaignDispatch(
      scope,
      list.id,
      { reason: 'paused_by_user' },
      userId,
    );
  }
  if (action === 'resume') {
    return marketingBulkSendsService.resumeCampaignDispatch(
      scope,
      list.id,
      {},
      { userId },
    );
  }
  const error = new Error('Acción de cola no válida.');
  error.status = 400;
  throw error;
}

module.exports = {
  // Same campaign projection as Settings > queues, with no extra producer,
  // patient previews or provider reads for the review dashboard.
  async listReviewQueues({ userId, scopeRaw, includeHistory = false, queueId = null }) {
    const clinics = await resolveScopedClinics({ userId, scopeRaw });
    const clinicIds = clinics.map(c => Number(c.id_clinica));
    const clinicNameById = new Map(clinics.map(c => [Number(c.id_clinica), c.nombre_clinica]));
    const clinicsByGroupId = new Map();
    for (const clinic of clinics) {
      const key = toInt(clinic.grupoClinicaId);
      if (key) clinicsByGroupId.set(key, [...(clinicsByGroupId.get(key) || []), Number(clinic.id_clinica)]);
    }
    const group = String(scopeRaw).startsWith('group:');
    return (await marketingQueues({ clinicIds, clinicNameById, clinicsByGroupId, reviewOnly: true, includeHistory, queueId }))
      .filter(row => row.type === 'review_request' && (row.status_group !== 'history'
        || includeHistory || !group && row.status === 'completed' && +new Date(row.updated_at) >= Date.now() - 72 * 3600000));
  },
  listSendQueues,
  mutateSendQueue,
  statusGroup,
  statusPresentation,
  describeDispatchCadence,
  describeReviewSchedule,
  humanizeQueueReason,
  marketingQueuePresentation,
  summarizeLeadBackfillQueue,
};

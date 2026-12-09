'use strict';

const { cpl, freshObservation } = require('./campaignWorkspaceReport.service');
const { workspaceSignalDecision, CRM_MILESTONE_SOURCE } = require('./campaignWorkspaceSignalPolicy.service');
const { campaignSupportsCapiEvent } = require('./campaignWorkspaceCapiPreparation.service');
const { campaignIncluded } = require('./campaignWorkspaceSettings.service');

const INDICATORS = [
  ['no-leads', 'Campañas sin nuevos leads', 'user-group', 'Dos últimos días completos'],
  ['cost', 'Coste por lead', 'banknotes', 'Periodo seleccionado frente al anterior'],
  ['delivery', 'Anuncios que no se publican', 'megaphone', 'Último estado sincronizado'],
  ['reception', 'Conexiones y recepción', 'link', 'Última comprobación del destino'],
  ['privacy', 'Privacidad y consentimiento', 'shield-check', 'Comprobación firmada de la web'],
  ['signals', 'Conversiones a Google y Meta', 'arrow-path', 'Entregas de las últimas 24 horas'],
];
const money = (value, currency) => new Intl.NumberFormat('es-ES', {
  ...(currency ? { style: 'currency', currency } : {}), maximumFractionDigits: 2,
}).format(value);
const inactiveAdStates = new Set(['PAUSED', 'ADSET_PAUSED', 'CAMPAIGN_PAUSED', 'ARCHIVED', 'DELETED', 'REMOVED',
  'PENDING_REVIEW', 'IN_PROCESS', 'WITH_ISSUES', 'PENDING_BILLING_INFO', 'PREAPPROVED', 'PENDING', 'NOT_ELIGIBLE']);
const deliveryState = ad => ad.rejected ? 'rejected' : /^(ACTIVE|ENABLED)$/i.test(ad.status || '') ? 'active'
  : ad.status === 'LIMITED' ? 'limited' : inactiveAdStates.has(ad.status) ? 'inactive' : null;
const receptionRetryTime = new Intl.DateTimeFormat('es-ES', {
  timeZone: 'Europe/Madrid', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});

// Describe the saved scope only. Current delivery evidence still verifies the provider grant and destination.
function savedSignalConfiguration(campaign, clinic, settings) {
  if (!campaign.assigned || !clinic) return null;
  const scopedSettings = [settings.get(`clinic:${campaign.clinicId}`), settings.get(`group:${clinic.grupoClinicaId}`)];
  const owners = scopedSettings.filter(setting => setting?.activation);
  const draft = scopedSettings[0] || scopedSettings[1];
  if (!owners.length && !campaign.paused && draft?.preferences?.mode === 'measurement'
    && draft.preferences.signals?.enabled === true && campaignIncluded(campaign, draft)) return 'awaiting_activation';
  if (!owners.length || owners.some(setting => setting.activation.schema_version !== 2)) return null;
  if (owners.every(setting => setting.activation.status === 'active' && setting.activation.signals?.enabled === false
    && setting.preferences?.signals?.enabled !== true)) return 'reception_only';
  const { CAPI, signalTarget } = require('./campaignWorkspaceSignalAuthorization.service');
  const matches = row => row?.provider === campaign.provider && row.account_id === campaign.account_id;
  const accountsByOwner = owners.map(setting => {
    const destinations = setting.activation.signals?.authorization?.destinations;
    return Array.isArray(destinations) ? destinations.filter(matches) : [];
  });
  const capi = accountsByOwner.some(accounts => accounts.some(account => account.transport === CAPI));
  const events = owners[0].activation.signals?.events || [];
  if (!Array.isArray(events)) return 'pending';
  // The broker accepts website and native CRM events on different acquisition paths.
  const applicableEvents = capi ? events.filter(event => campaignSupportsCapiEvent(campaign, event)) : events;
  const configured = applicableEvents.filter(eventName => {
    let firstTarget;
    return owners.every((setting, index) => {
      const { signals } = setting.activation;
      const decision = workspaceSignalDecision({ setting, provider: campaign.provider, accountId: campaign.account_id,
        campaignId: campaign.campaign_id, eventName, crmEventSource: CRM_MILESTONE_SOURCE });
      if (!decision.applicable || !decision.allowed || signals.authorization?.schema_version !== 1
        || !Array.isArray(signals.authorization.clinic_ids) || !signals.authorization.clinic_ids.includes(campaign.clinicId)
        || !Array.isArray(signals.authorization.destinations)) return false;
      const accounts = accountsByOwner[index];
      if (accounts.length !== 1) return false;
      if (campaign.groupClinicIds?.length && setting.scope_type === 'group'
        && !accounts[0].shared_web_campaigns?.some(row => row.campaign_id === campaign.campaign_id
          && row.clinics.some(site => site.clinic_id === campaign.clinicId))) return false;
      const target = signalTarget(accounts[0], campaign.clinicId, eventName, signals.events, campaign.campaign_id);
      if (!target) return false;
      firstTarget ||= target;
      return firstTarget.destinationId === target.destinationId && firstTarget.capiRevision === target.capiRevision;
    });
  });
  if (!configured.length) return 'pending';
  return capi && configured.length < applicableEvents.length ? 'partial' : 'authorized';
}

function savedCampaignSignalConfiguration(campaign, clinics, settings) {
  if (!campaign.groupClinicIds?.length) return savedSignalConfiguration(campaign, clinics.get(campaign.clinicId), settings);
  const states = campaign.groupClinicIds.map(clinicId => savedSignalConfiguration({ ...campaign, clinicId, assigned: true },
    clinics.get(clinicId), settings));
  if (states.every(state => state === states[0])) return states[0];
  return states.includes('authorized') ? 'partial' : 'pending';
}

function buildWorkspaceHealth(report, evidence = new Map(), now = new Date(), { selectedClinics = [], settings = [] } = {}) {
  const findings = [];
  const clinics = new Map(selectedClinics.map(clinic => [Number(clinic.id_clinica), clinic]));
  const settingsByOwner = new Map(settings.map(setting => [`${setting.scope_type}:${setting.scope_id}`, setting]));
  const signalSetup = { authorized: 0, partial: 0, pending: 0, awaiting_activation: 0, reception_only: 0 };
  let deferredReception = 0;
  let firstReceptionRetry = Infinity;
  const coverage = new Map(INDICATORS.map(([id]) => [id, { evaluated: new Set(), total: new Set(), pending: new Set(), checks: [] }]));
  const add = (row, category, title, detail, nextStep, key, severity = 'warning', extra = {}) => {
    const id = `${category}:${key || row.campaign.id}`;
    const existing = findings.find(finding => finding.id === id);
    if (existing) {
      if (!existing.campaignIds.includes(row.campaign.id)) existing.campaignIds.push(row.campaign.id);
      return;
    }
    findings.push({ id, category, title, detail, nextStep, severity, campaign: row.campaign, campaignIds: [row.campaign.id],
      technical: ['reception', 'privacy', 'signals'].includes(category),
      window: INDICATORS.find(([key]) => key === category)[3],
      source: ['cost', 'no-leads'].includes(category) ? 'Inversión sincronizada y registros del CRM' : 'Comprobaciones persistidas',
      ...extra,
    });
  };
  for (const row of report.rows) {
    const observed = { ...(evidence.get(row.campaign.id) || {}) };
    // Historical receipts cannot override a newer failed or unfinished provider check, including web-only campaigns.
    if (['meta_ads', 'google_ads'].includes(row.campaign.provider) && row.campaign.destinationCheck?.status) {
      const google = row.campaign.provider === 'google_ads';
      const provider = google ? 'Google' : 'Meta';
      const { status, error, retryAt } = row.campaign.destinationCheck;
      const denied = error === `workspace_${google ? 'google' : 'meta'}_permissions_required`;
      const deferredUntil = Date.parse(retryAt);
      if (!google && row.campaign.assigned && !row.campaign.paused && status === 'failed' && error === 'workspace_meta_rate_limited'
        && deferredUntil > +now && deferredUntil - +now <= 24 * 3600000) {
        deferredReception++;
        firstReceptionRetry = Math.min(firstReceptionRetry, deferredUntil);
      }
      observed.reception = { checked: true, ready: false, configured: false,
        state: denied ? 'action_required' : 'unverified', title: `Revisa el acceso a ${provider}`,
        detail: `No se ha podido confirmar el acceso a ${provider}. Los resultados guardados se conservan, pero la recepción necesita una nueva comprobación.`,
        key: denied ? `${google ? 'google' : 'meta'}-account:${row.campaign.account_id}` : row.campaign.id };
      row.receptionReady = false;
    }
    for (const pending of observed.optimization || []) add(row, pending.action === 'pause_underperforming_ads' ? 'delivery' : 'cost',
      'Hay un ajuste sin confirmar', `${pending.actionLabel}. Todavía no se ha confirmado el resultado en la plataforma.`,
      'Revisa el historial del ajuste. No se repetirá el envío; otros ajustes esperan esta revisión.', `optimization:${pending.id}`, 'warning',
      { technical: true, optimizationRunId: pending.id, source: 'Registro de ajustes de Optimiza', window: 'Última comprobación del ajuste' });
    const fresh = freshObservation(row.coverage.updatedAt, now)
      && row.coverage.latestMetricDate === report.period.end;
    const eligible = !row.campaign.paused && row.campaign.assigned;
    for (const [id] of INDICATORS) {
      if (['cost', 'no-leads', 'delivery'].includes(id) && !eligible) continue;
      if (id === 'privacy' && row.campaign.destination === 'native') continue;
      coverage.get(id).total.add(row.campaign.id);
    }
    if (eligible && fresh) {
      coverage.get('no-leads').evaluated.add(row.campaign.id);
      if (row.coverage.recentSpend > 0 && row.coverage.recentLeads === 0) add(row, 'no-leads',
        'Inversión sin interesados en 2 días', `${money(row.coverage.recentSpend, row.campaign.currency)} invertidos y 0 interesados atribuidos en los últimos dos días completos.`,
        'Comprueba que los anuncios publiquen y que el formulario llegue a Interesados.');
    }
    if (eligible && fresh && ['stable', 'attention'].includes(row.performance)) {
      coverage.get('cost').evaluated.add(row.campaign.id);
      if (row.performance === 'attention') add(row, 'cost', 'Ha subido el coste por lead',
        `${money(cpl(row.current), row.campaign.currency)} por interesado frente a ${money(cpl(row.previous), row.campaign.currency)} en el periodo anterior.`,
        'Compara los anuncios y los destinos antes de ajustar la campaña. No se modifica nada automáticamente.');
    }
    const freshAds = row.ads.filter(ad => freshObservation(ad.lastSeenAt, now));
    if (eligible && /^(ACTIVE|ENABLED)$/i.test(row.campaign.status || '')) {
      const complete = row.ads.length && freshAds.length === row.ads.length && freshAds.every(ad => deliveryState(ad));
      if (complete) coverage.get('delivery').evaluated.add(row.campaign.id);
      // A fresh rejection remains an incident even when the rest of the inventory is not yet verified.
      const rejected = freshAds.filter(ad => ad.rejected);
      if (rejected.length) add(row, 'delivery', `${rejected.length} ${rejected.length === 1 ? 'anuncio rechazado' : 'anuncios rechazados'}`, rejected.map(ad => ad.title).join(', '),
        'Consulta el motivo en la plataforma y corrige el anuncio o solicita una revisión.', null, 'critical');
      else if (complete && !freshAds.some(ad => ['active', 'limited'].includes(deliveryState(ad)))) add(row, 'delivery',
        'Los anuncios sincronizados no están activos',
        `La campaña figura activa, pero ${freshAds.length === 1 ? 'su anuncio no está activo' : `sus ${freshAds.length} anuncios no están activos`} en la última sincronización.`,
        'Revisa los estados de los anuncios y sus grupos. Pueden estar en pausa, en revisión o pendientes de resolver una incidencia.');
      const limited = freshAds.filter(ad => deliveryState(ad) === 'limited');
      if (limited.length) add(row, 'delivery', 'Hay anuncios con publicación limitada',
        limited.map(ad => ad.title).join(', '),
        'Google permite publicar estos anuncios con limitaciones. Consulta los motivos antes de modificar su contenido.',
        `limited:${row.campaign.id}`);
    }
    if (!row.campaign.assigned && !row.campaign.groupClinicIds?.length) add(row, 'reception', 'Falta asignar la campaña a una clínica',
      'La cuenta es compartida. Sus leads y resultados no se han atribuido a ninguna sede.',
      'Confirma a qué clínica pertenece la campaña.', null, 'critical');
    if (observed.reception?.checked && observed.reception.state !== 'unverified') {
      coverage.get('reception').evaluated.add(row.campaign.id);
      row.receptionReady = observed.reception.ready === true && row.campaign.assigned;
      if (observed.reception.state === 'pending_confirmation') coverage.get('reception').pending.add(row.campaign.id);
      else if (!observed.reception.ready) add(row, 'reception', observed.reception.title || 'Revisa la recepción de interesados',
        observed.reception.detail, 'Completa la preparación del destino y vuelve a comprobarlo.', observed.reception.key, 'critical');
    }
    if (observed.privacy?.checked && row.campaign.destination !== 'native') {
      coverage.get('privacy').evaluated.add(row.campaign.id);
      if (!observed.privacy.ready) add(row, 'privacy', 'Falta comprobar el consentimiento de la web',
        observed.privacy.detail, 'Revisa el aviso de privacidad y ejecuta una nueva comprobación.', observed.privacy.key);
    }
    if (observed.signals?.checked) {
      const signals = observed.signals;
      coverage.get('signals').evaluated.add(row.campaign.id);
      if (Number.isSafeInteger(signals.received)) {
        coverage.get('signals').checks.push({ provider: row.campaign.provider, received: signals.received,
          processed: signals.processed || 0, processing: signals.processing || 0,
          failed: signals.failed || 0, skipped: signals.skipped || 0, warnings: signals.warnings || 0,
          pending: Math.max(0, (signals.pending || 0) - (signals.failed || 0) - (signals.skipped || 0)) });
      }
      const waitingForGoogle = row.campaign.provider === 'google_ads' && signals.processing > 0 && !signals.pending && !signals.warnings;
      if (!signals.ready && !waitingForGoogle) add(row, 'signals', 'Hay envíos que necesitan revisión', signals.detail,
        'Revisa los registros de entrega antes de cambiar las conversiones.', signals.key);
    }
    const saved = savedCampaignSignalConfiguration(row.campaign, clinics, settingsByOwner);
    if (saved) signalSetup[saved]++;
  }
  findings.sort((a, b) => Number(b.technical) - Number(a.technical) || Number(a.severity !== 'critical') - Number(b.severity !== 'critical'));
  const blocks = INDICATORS.map(([id, title, icon, window]) => {
    const { evaluated, total, pending, checks } = coverage.get(id);
    const issues = findings.filter(finding => finding.category === id);
    const campaignIds = [...new Set(issues.flatMap(finding => finding.campaignIds))];
    const missing = total.size - evaluated.size;
    const conversionBlock = id === 'signals' && total.size > 0;
    const pendingAuthorization = conversionBlock && (signalSetup.pending > 0 || signalSetup.partial > 0 || signalSetup.awaiting_activation > 0);
    const googleChecks = conversionBlock ? checks.filter(row => row.provider === 'google_ads') : [];
    const processingInGoogle = googleChecks.some(row => row.processing > 0);
    const confirmedReceipts = checks.some(row => row.received > 0);
    let status = issues.length ? `${campaignIds.length} ${campaignIds.length === 1 ? 'campaña afectada' : 'campañas afectadas'}`
      : !total.size ? 'No aplica' : !evaluated.size ? id === 'cost' ? 'Sin comparativa' : 'Sin comprobar' : missing ? 'Datos parciales' : pending.size ? 'Pendiente de recepción' : 'OK';
    let summary = issues[0]?.title || (!total.size ? 'No hay campañas aplicables a este indicador.'
      : missing ? id === 'cost' ? 'Faltan datos suficientes para comparar con el periodo anterior.'
        : `Faltan comprobaciones actuales de ${missing} ${missing === 1 ? 'campaña' : 'campañas'}.`
        : pending.size ? 'Configuración preparada, aún sin recepción reciente en todos los destinos.' : 'Sin incidencias en las campañas comprobadas.');
    if (id === 'reception' && deferredReception && !issues.length) {
      status = 'Comprobación aplazada';
      summary = deferredReception === 1 ? 'Meta ha aplazado la comprobación de una campaña.'
        : `Meta ha aplazado la comprobación de ${deferredReception} campañas.`;
    }
    if (conversionBlock && !issues.length) {
      if (signalSetup.pending) {
        status = 'Medición pendiente';
        summary = signalSetup.pending === 1 ? 'Falta revisar la autorización de envío de una campaña.'
          : `Falta revisar la autorización de envío de ${signalSetup.pending} campañas.`;
      } else if (signalSetup.partial) {
        status = 'Autorización parcial';
        summary = signalSetup.partial === 1 ? 'Quedan conversiones por autorizar en una campaña.'
          : `Quedan conversiones por autorizar en ${signalSetup.partial} campañas.`;
      } else if (signalSetup.awaiting_activation) {
        status = 'Envío por activar';
        summary = 'Revisa qué resultados enviará ClinicaClick y activa el envío.';
      } else if (signalSetup.reception_only === total.size && !evaluated.size) {
        status = 'Solo recepción';
        summary = 'La configuración guarda la recepción de interesados en ClinicaClick.';
      } else if (!confirmedReceipts && (signalSetup.authorized || evaluated.size)) {
        status = 'Sin entregas comprobadas';
        summary = 'Aquí verás los envíos cuando Google o Meta los confirmen.';
      } else if (processingInGoogle) {
        status = 'Procesando en Google';
        summary = 'Google ha recibido los envíos y aún está procesando algunos.';
      } else if (!missing && confirmedReceipts) {
        status = 'Entrega comprobada';
        summary = 'Las plataformas han confirmado envíos en las últimas 24 horas.';
      }
    }
    return {
      id, title, icon, window, findings: issues, campaignIds,
      tone: issues.length ? issues.some(issue => issue.severity === 'critical') ? 'critical' : 'warning'
        : !total.size || missing || pending.size || pendingAuthorization || processingInGoogle || conversionBlock && !confirmedReceipts ? 'neutral' : 'good',
      status, summary,
      coverage: `Comprobadas: ${evaluated.size} de ${total.size} campañas`,
      ...(id === 'cost' && report.currency && cpl(report.current) !== null
        ? { currentCost: money(cpl(report.current), report.currency) } : {}),
      ...(conversionBlock ? { measurementNeedsReview: pendingAuthorization } : {}),
      checks: [
        ...(conversionBlock ? [
          { label: 'Autorización de envío', value: signalSetup.authorized ? `${signalSetup.authorized} de ${total.size} campañas`
            : signalSetup.partial ? 'Parcial' : signalSetup.awaiting_activation ? 'Por activar'
              : signalSetup.reception_only === total.size ? 'Solo recepción' : 'Pendiente de comprobar', tone: 'neutral' },
        ] : []),
        ...(id === 'reception' && deferredReception ? [
          { label: 'Campañas aplazadas por Meta', value: String(deferredReception), tone: 'neutral' },
          { label: 'Primera comprobación posible', value: `${receptionRetryTime.format(firstReceptionRetry)} (Madrid)`, tone: 'neutral' },
        ] : []),
        { label: conversionBlock ? 'Campañas con envíos revisados' : 'Cobertura', value: `${evaluated.size} de ${total.size}`, tone: missing || !total.size ? 'neutral' : 'good' },
        ...(conversionBlock && signalSetup.partial
          ? [{ label: 'Campañas con autorización parcial', value: String(signalSetup.partial), tone: 'neutral' }] : []),
        ...(pending.size ? [{ label: 'Pendientes de recibir', value: String(pending.size), tone: 'neutral' }] : []),
        ...(id === 'signals' && checks.length ? [
          ...[['meta_ads', 'Meta'], ['google_ads', 'Google']].filter(([provider]) => checks.some(row => row.provider === provider))
            .map(([provider, label]) => ({ label: `Recibidos por ${label}`,
              value: String(checks.filter(row => row.provider === provider).reduce((sum, row) => sum + row.received, 0)), tone: 'neutral' })),
          ...(googleChecks.length ? [
            { label: 'Procesados por Google', value: String(googleChecks.reduce((sum, row) => sum + row.processed, 0)), tone: 'neutral' },
            { label: 'Procesando en Google', value: String(googleChecks.reduce((sum, row) => sum + row.processing, 0)), tone: 'neutral' },
          ] : []),
          { label: 'Con avisos', value: String(checks.reduce((sum, row) => sum + row.warnings, 0)), tone: checks.some(row => row.warnings) ? 'warning' : 'neutral' },
          ...(checks.some(row => row.failed) ? [{ label: 'Rechazados', value: String(checks.reduce((sum, row) => sum + row.failed, 0)), tone: 'warning' }] : []),
          ...(checks.some(row => row.skipped) ? [{ label: 'Omitidos', value: String(checks.reduce((sum, row) => sum + row.skipped, 0)), tone: 'warning' }] : []),
          { label: 'Sin confirmar', value: String(checks.reduce((sum, row) => sum + row.pending, 0)), tone: checks.some(row => row.pending) ? 'warning' : 'neutral' },
        ] : []),
      ],
    };
  });
  return { ...report, findings, healthBlocks: blocks, technicalCount: findings.filter(finding => finding.technical).length,
    performanceCount: findings.filter(finding => !finding.technical).length,
    insufficientCount: report.rows.filter(row => row.performance === 'insufficient').length,
    affectedCount: new Set(findings.flatMap(finding => finding.campaignIds)).size };
}

module.exports = { buildWorkspaceHealth };

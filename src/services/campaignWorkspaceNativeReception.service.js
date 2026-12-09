'use strict';

const { Op, Sequelize } = require('sequelize');
const { metaAdvertisingIdentity } = require('./leadAdvertisingIdentity.service');
const { graphId } = require('./campaignWorkspaceMetaDestination.service');
const { JOB_TYPE, ACTIVE_PAGE_JOBS, pageFingerprint, legacyPageFingerprint, pageProof,
  canAutomaticallyCheckPage, pageReceptionRetryAt } = require('./campaignWorkspaceMetaPage.service');
const { areDestinationsCurrent } = require('./campaignWorkspaceLandingChecks.service');

const RECEIPT_WINDOW = 7 * 86400000;
const DESTINATION_WINDOW = 86400000;
const scopeKey = row => row.assignmentScope === 'group' ? `group:${row.grupoClinicaId}` : `clinic:${row.clinicaId}`;
const covers = (row, clinic) => row.assignmentScope === 'clinic' ? Number(row.clinicaId) === Number(clinic.id_clinica)
  : row.assignmentScope === 'group' && Number(row.grupoClinicaId) === Number(clinic.grupoClinicaId);

function nativeForms(detection) {
  if (detection?.source !== 'workspace_meta_graph' || detection.version !== 1 || !Array.isArray(detection.forms)) return [];
  return detection.forms.filter(form => graphId(form.form_id)).map(form => ({
    id: form.form_id, pageId: graphId(form.page_id), name: typeof form.name === 'string' ? form.name.slice(0, 255) : null,
    status: form.status || null, metadataAccessible: form.metadata_accessible === true,
  }));
}

const nativeCampaigns = campaigns => campaigns.filter(campaign => campaign.provider === 'meta_ads' && campaign.assigned && campaign.nativeForms?.length);
const usesAccount = (account, campaign) => [campaign.account_id, `act_${campaign.account_id}`].includes(account.metaAssetId);

async function loadNativePageStates({ models, campaigns, selectedClinics, scope = null, now, transaction, reader }) {
  const eligible = nativeCampaigns(campaigns);
  if (!eligible.length) return new Map();
  const pages = await models.ClinicMetaAsset.findAll({ where: { isActive: true, assetType: 'facebook_page',
    metaAssetId: { [Op.in]: [...new Set(eligible.flatMap(campaign => campaign.nativeForms.map(form => form.pageId).filter(Boolean)))] },
  }, attributes: ['id', 'metaAssetId', 'metaAssetName', 'metaConnectionId', 'assignmentScope', 'clinicaId', 'grupoClinicaId'], raw: true, transaction });
  const accounts = await models.ClinicMetaAsset.findAll({ where: { isActive: true, assetType: 'ad_account',
    metaAssetId: { [Op.in]: [...new Set(eligible.flatMap(campaign => [campaign.account_id, `act_${campaign.account_id}`]))] } },
  attributes: ['id', 'metaAssetId', 'metaConnectionId', 'assignmentScope', 'clinicaId', 'grupoClinicaId'], raw: true, transaction });
  const source = reader || require('./metaMarketingLeadReader.service').forModels(models);
  const pairs = new Map();
  for (const page of pages) for (const account of accounts) {
    if (Number(page.metaConnectionId) !== Number(account.metaConnectionId)) continue;
    if (!eligible.some(campaign => {
      const clinic = selectedClinics.find(row => Number(row.id_clinica) === campaign.clinicId);
      return clinic && usesAccount(account, campaign) && covers(account, clinic) && covers(page, clinic)
        && campaign.nativeForms.some(form => form.pageId === page.metaAssetId);
    })) continue;
    try {
      const pair = await source.preparePair(Number(page.id), Number(account.id), { transaction });
      const authority = await source.assertPair(pair, { transaction });
      pairs.set(`${page.id}:${account.id}`, { page: { ...page, bindingFingerprint: authority.receptionFingerprint || authority.fingerprint,
        legacyBindingFingerprint: authority.fingerprint, accountAssetId: Number(account.id) }, account, authority });
    } catch { /* A disabled or revoked capability never proves readiness. */ }
  }
  // An unrelated tenant's job cannot displace this pair's proof. After a
  // grant change, only jobs for the current fingerprint count.
  for (const value of pairs.values()) {
    const fingerprint = pageFingerprint(value.page);
    value.fingerprint = fingerprint;
    const findJob = match => models.JobRequest.findOne({ where: { type: JOB_TYPE,
      payload: { asset_id: Number(value.page.id), account_asset_id: Number(value.account.id), fingerprint: match },
      [Op.or]: [{ updated_at: { [Op.gte]: new Date(+now - DESTINATION_WINDOW) } }, { status: { [Op.in]: ACTIVE_PAGE_JOBS } }],
    }, attributes: ['id', 'status', 'next_run_at', 'result_summary', 'error_message'], raw: true, transaction, order: [['id', 'DESC']] });
    const legacy = legacyPageFingerprint(value.page);
    const [currentJob, legacyJob] = await Promise.all([findJob(fingerprint), legacy !== fingerprint ? findJob(legacy) : null]);
    value.job = !currentJob || Number(legacyJob?.id) > Number(currentJob.id) ? legacyJob : currentJob;
  }
  return new Map(eligible.map(campaign => {
    const clinic = selectedClinics.find(row => Number(row.id_clinica) === campaign.clinicId);
    const matches = clinic ? [...pairs.values()].filter(value => usesAccount(value.account, campaign) && covers(value.account, clinic)
      && covers(value.page, clinic) && value.authority.account.clinicIds.includes(campaign.clinicId)
      && value.authority.page.clinicIds.includes(campaign.clinicId)) : [];
    const ownerKey = scope?.groupId ? `group:${scope.groupId}` : `clinic:${campaign.clinicId}`;
    const forms = campaign.nativeForms.map(form => {
      const pagesForForm = matches.filter(value => value.page.metaAssetId === form.pageId);
      const preferred = pagesForForm.filter(value => scopeKey(value.page) === ownerKey);
      const options = preferred.length ? preferred : pagesForForm;
      return { form, pair: options.length === 1 ? options[0] : null };
    });
    return [campaign.id, { forms, accountReady: matches.length > 0 }];
  }));
}

function automaticPageTargets(campaign, pageState, now, env = process.env) {
  if (!pageState || !canAutomaticallyCheckPage(campaign, now, env)) return [];
  const targets = new Map();
  for (const { form, pair } of pageState.forms) {
    if (!form.metadataAccessible || !pair || pair.authority.page.appId !== env.META_APP_ID
      || (pair.job && !ACTIVE_PAGE_JOBS.includes(pair.job.status))) continue;
    targets.set(pair.fingerprint, { pageId: form.pageId, fingerprint: pair.fingerprint,
      accountAssetId: Number(pair.account.id), job: pair.job });
  }
  return [...targets.values()];
}

async function loadNativeFormEvidence({ models, campaigns, selectedClinics, scope = null, now = new Date(), transaction = null, reader }) {
  const eligible = nativeCampaigns(campaigns);
  if (!eligible.length) return new Map();
  const clinicIds = [...new Set(eligible.map(campaign => campaign.clinicId))];
  const pages = await loadNativePageStates({ models, campaigns: eligible, selectedClinics, scope, now, transaction, reader });
  const since = new Date(+now - RECEIPT_WINDOW);
  // The required CRM join enforces clinic ownership. Never retrieve contact fields or custom form answers.
  const audits = await models.LeadAttributionAudit.findAll({ where: { created_at: { [Op.between]: [since, now] } },
    attributes: ['lead_intake_id', [Sequelize.json('attribution_steps.advertising_identity'), 'identity'],
      [Sequelize.json('attribution_steps.meta_native_received_at'), 'received_at'],
      [Sequelize.json('attribution_steps.meta_historical_recovery'), 'historical_recovery']],
    include: [{ model: models.LeadIntake, as: 'leadIntake', required: true, attributes: ['clinica_id'],
      where: { clinica_id: { [Op.in]: clinicIds }, external_source: 'meta_leadgen' } }], raw: true, transaction });
  const receipts = new Map();
  const recoveries = new Map();
  const identitiesByLead = new Map();
  const recoveredLeads = new Set();
  for (const audit of audits) {
    if (audit.historical_recovery != null && audit.lead_intake_id) recoveredLeads.add(String(audit.lead_intake_id));
    const identity = metaAdvertisingIdentity(audit.identity, Number(audit['leadIntake.clinica_id']));
    if (!identity || !audit.lead_intake_id) continue;
    const key = String(audit.lead_intake_id);
    if (!identitiesByLead.has(key)) identitiesByLead.set(key, new Set());
    identitiesByLead.get(key).add(JSON.stringify(identity));
  }
  for (const audit of audits) {
    if (identitiesByLead.get(String(audit.lead_intake_id))?.size !== 1) continue;
    const clinicId = Number(audit['leadIntake.clinica_id']);
    let value = audit.identity;
    try { if (typeof value === 'string') value = JSON.parse(value); } catch { continue; }
    const identity = metaAdvertisingIdentity(value, clinicId);
    const received = +new Date(audit.received_at);
    if (!identity || !Number.isFinite(received) || received > +now || received < +since) continue;
    const key = [clinicId, identity.account_id, identity.campaign_id, identity.page_id, identity.form_id].join(':');
    const observations = recoveredLeads.has(String(audit.lead_intake_id)) ? recoveries : receipts;
    observations.set(key, Math.max(observations.get(key) || 0, received));
  }
  return new Map(eligible.map(campaign => {
    const pageState = pages.get(campaign.id);
    const checkPending = !!campaign.destinationCheck?.status;
    const accessRequired = campaign.destinationCheck?.error === 'workspace_meta_permissions_required';
    const forms = pageState.forms.map(({ form, pair }) => {
      const page = pair?.page;
      const job = pair?.job;
      const proof = !checkPending && page && job?.status === 'completed'
        && job.result_summary?.proof?.job_id === Number(job.id)
        && pageProof({ ...page, brokerProof: job.result_summary.proof }, now, pair.authority.page.appId);
      const pageWaiting = !!job && job.status !== 'completed';
      const retryAt = pageReceptionRetryAt(job, now);
      const key = [campaign.clinicId, campaign.account_id, campaign.campaign_id, form.pageId, form.id].join(':');
      const received = receipts.get(key), recovered = recoveries.get(key);
      return { ...form, pageName: page?.metaAssetName || null, connected: !!page, receivedAt: received ? new Date(received).toISOString() : null,
        ...(recovered ? { recoveredAt: new Date(recovered).toISOString() } : {}),
        ...(retryAt ? { pageCheckRetryAt: retryAt } : {}),
        pageScope: page ? scopeKey(page) : null, canCheckPage: !checkPending && !!page, subscription: proof || null,
        state: accessRequired || !form.metadataAccessible || proof?.state === 'access_required'
          || job?.error_message === 'workspace_meta_permissions_required' ? 'access_required'
          : !form.pageId ? 'page_unknown' : !page ? 'page_required' : proof?.state === 'subscription_required' ? 'subscription_required'
          : checkPending || pageWaiting ? 'waiting' : received && proof?.state === 'verified' ? 'receiving'
          : proof?.state === 'verified' ? 'prepared' : 'waiting' };
    });
    const fresh = areDestinationsCurrent(campaign, now);
    const { accountReady } = pageState;
    const ready = !!accountReady && fresh && forms.length > 0 && forms.every(form => form.state === 'receiving');
    const configured = !!accountReady && fresh && forms.length > 0 && forms.every(form => ['prepared', 'receiving'].includes(form.state));
    const actionRequired = !accountReady || forms.some(form => ['access_required', 'page_required', 'page_unknown', 'subscription_required'].includes(form.state));
    const lastReceivedAt = forms.map(form => form.receivedAt).filter(Boolean).sort().at(-1);
    const retryAt = actionRequired ? null : forms.map(form => form.pageCheckRetryAt).filter(Boolean).sort()[0];
    const nativePageCheckPending = automaticPageTargets(campaign, pageState, now).some(({ job }) => !pageReceptionRetryAt(job, now));
    return [campaign.id, { forms, nativePageCheckPending,
      ...(lastReceivedAt || retryAt ? { metaFormReception: { lastReceivedAt: lastReceivedAt || null, retryAt: retryAt || null } } : {}),
      reception: { checked: true, ready, configured,
      state: ready ? 'verified' : configured ? 'pending_confirmation' : actionRequired ? 'action_required' : 'unverified',
      checkedAt: ready ? forms.map(form => form.receivedAt).sort()[0] : null,
      detail: accessRequired ? 'Meta ha rechazado el acceso. Revisa la conexión antes de volver a comprobar la recepción.'
        : !accountReady ? 'Falta revisar el acceso a la cuenta publicitaria de esta campaña.'
        : !fresh ? 'Falta actualizar la comprobación de los destinos de esta campaña.'
        : forms.some(form => form.state === 'access_required') ? 'Meta no ha permitido comprobar todos los formularios. Revisa los permisos de la conexión.'
        : forms.some(form => !form.connected) ? 'Hay formularios cuya página no está conectada para recibir interesados.'
        : forms.some(form => form.state === 'subscription_required') ? 'Falta habilitar el envío de formularios de esta página a ClinicaClick.'
        : configured && !ready && forms.some(form => form.recoveredAt && !form.receivedAt)
          ? 'Ya hay interesados recuperados. La recepción automática se confirmará cuando llegue un interesado nuevo de cada formulario pendiente.'
        : forms.every(form => ['prepared', 'receiving'].includes(form.state)) && !ready ? 'La conexión está preparada. La recepción se confirmará cuando llegue un interesado de cada formulario.'
        : !ready ? 'Falta confirmar una recepción reciente de cada formulario en Interesados (leads).'
        : 'Se han recibido interesados de todos los formularios anunciados durante los últimos siete días.',
    } }];
  }));
}

module.exports = { nativeForms, loadNativeFormEvidence, loadNativePageStates, automaticPageTargets };

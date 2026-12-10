'use strict';

const { Op, json, where } = require('sequelize');
const { accountId, accountAliases, ownsCampaignAccount, mappingIdentity, reportPeriod, visibleCampaigns, aggregateReport, leadCampaign, TIME_ZONE, withFreshGoogleCampaignStates } = require('./campaignWorkspaceReport.service');
const { formatDateLocal } = require('../lib/availability-calendar');
const { jsonObject: patientContextObject, readContextSnapshot, readAttentionKind, unknownContext, plain,
  LEAD_PATIENT_CONTEXT_TYPE, LEAD_PATIENT_ATTENTION_TYPE } = require('../lib/lead-patient-context');
const { loadLandingInstallations, areDestinationsCurrent, landingPages, pendingLandingChecks } = require('./campaignWorkspaceLandingChecks.service');
const { buildWorkspaceHealth } = require('./campaignWorkspaceHealth.service');
const { campaignIncluded } = require('./campaignWorkspaceSettings.service');
const { loadWebReceiptEvidence, combineReceptionEvidence } = require('./campaignWorkspaceReception.service');
const { loadWhatsappLandingSetup, selectedCampaignWebWhatsapp } = require('./campaignWorkspaceWhatsappReception.service');
const { loadBudgetCampaignAttribution } = require('./campaignEconomicAttribution.service');
const { attachLeadAdvertisingIdentities } = require('./leadAdvertisingIdentity.service');
const { loadNativeFormEvidence } = require('./campaignWorkspaceNativeReception.service');
const { loadGoogleNativeEvidence } = require('./campaignWorkspaceGoogleReception.service');
const { loadMetaSignalEvidence } = require('./campaignWorkspaceSignalEvidence.service');
const { loadGoogleSignalEvidence } = require('./campaignWorkspaceGoogleSignalEvidence.service');
const { deriveMetaCampaignSpendFacts } = require('./campaignWorkspaceMetaSpend.service');
const { attachMetaSpendCurrencies } = require('./campaignWorkspaceMetaCurrency.service');
const { groupWebsiteRoutes, attachGroupWebsiteLeadRoutes } = require('./campaignWorkspaceGroupWeb.service');

const LEAD_FIELDS = ['id', 'clinica_id', 'grupo_clinica_id', 'source', 'channel', 'utm_source', 'utm_campaign', 'source_detail',
  'google_ads_customer_id', 'google_ads_campaign_id', 'external_source', 'external_id', 'event_id', 'landing_url', 'page_url', 'created_at'];
const GOOGLE_MAPPING_FIELDS = ['id', 'customerId', 'descriptiveName', 'currencyCode', 'clinicaId', 'grupoClinicaId', 'assignmentScope', 'lastSyncedAt'];
const META_MAPPING_FIELDS = ['id', 'metaAssetId', 'metaAssetName', 'clinicaId', 'grupoClinicaId', 'assignmentScope', 'ad_account_refreshed_at', 'additionalData'];

const PATIENT_CONTEXT_EXPLANATION = 'Los leads comerciales suman nuevos contactos, pacientes existentes, posibles pacientes y desconocidos. Las gestiones de paciente (patient_care) se muestran aparte y se excluyen de leads y citas comerciales. Sin snapshot histórico, la relación es desconocida; una nueva solicitud comercial de un paciente existente no es un nuevo contacto. La atribución conserva el vínculo lead → cita → presupuesto.';
const CONTEXT_SEGMENTS = Object.freeze({ new_contact: 'new_contacts', existing_patient: 'existing_patients',
  possible_patient: 'possible_patients', unknown: 'unknown' });
const emptyPatientContextBreakdown = () => ({ new_contacts: 0, existing_patients: 0, possible_patients: 0, unknown: 0, patient_care: 0 });

function reportingPatientContext(lead) {
  const value = patientContextObject(lead.patient_context);
  // The core's legacy preview can contain a derived relationship. It is useful
  // for attention, but is never a frozen acquisition fact for reporting.
  const snapshot = value?.persisted === false ? null : readContextSnapshot({ version: 1, ...value });
  const attention = patientContextObject(lead.patient_attention);
  const relationship = snapshot?.relationship || 'unknown';
  const requestKind = readAttentionKind({ version: 1, ...attention })
    || snapshot?.request_kind || 'commercial';
  return { relationship, request_kind: requestKind };
}

const isCommercialLead = lead => reportingPatientContext(lead).request_kind !== 'patient_care';

function patientContextBreakdown(leads) {
  const result = emptyPatientContextBreakdown();
  const seen = new Set();
  for (const lead of leads) {
    const key = `${lead.clinica_id}:${lead.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const context = reportingPatientContext(lead);
    result[context.request_kind === 'patient_care' ? 'patient_care' : CONTEXT_SEGMENTS[context.relationship]]++;
  }
  return result;
}

// Read only the two server-owned audit keys, never form payloads or a patient's current history.
// Missing snapshots remain unknown even if the lead now has a linked patient.
async function loadReportingPatientContexts({ models, leads, transaction = null }) {
  const result = leads.map(lead => ({ ...plain(lead) }));
  if (!result.length || !models.LeadAttributionAudit) return result;
  const byId = new Map(result.map(lead => [String(lead.id), []]));
  const ids = [...byId.keys()];
  for (let offset = 0; offset < ids.length; offset += 500) {
    const rows = await models.LeadAttributionAudit.findAll({ where: {
      lead_intake_id: { [Op.in]: ids.slice(offset, offset + 500) },
      [Op.and]: [where(json('attribution_steps.type'), { [Op.in]: [LEAD_PATIENT_CONTEXT_TYPE, LEAD_PATIENT_ATTENTION_TYPE] })],
    }, attributes: ['id', 'lead_intake_id', [json('attribution_steps.type'), 'context_type'],
      [json(`attribution_steps.${LEAD_PATIENT_CONTEXT_TYPE}`), 'patient_context'],
      [json(`attribution_steps.${LEAD_PATIENT_ATTENTION_TYPE}`), 'patient_attention']],
    order: [['id', 'ASC']], raw: true, transaction });
    for (const row of rows) byId.get(String(row.lead_intake_id))?.push(row);
  }
  for (const lead of result) {
    const rows = byId.get(String(lead.id));
    // Match core's immutable first snapshot. Repeated audit receipts never
    // reclassify an acquisition from today's patient state.
    const snapshots = rows.filter(row => row.context_type === LEAD_PATIENT_CONTEXT_TYPE).sort((a, b) => Number(a.id) - Number(b.id));
    if (snapshots.length) lead.patient_context = readContextSnapshot(snapshots[0].patient_context)
      || unknownContext('snapshot_invalid', null, true);
    const decisions = rows.filter(row => row.context_type === LEAD_PATIENT_ATTENTION_TYPE)
      .map(row => ({ id: Number(row.id), value: patientContextObject(row.patient_attention) }))
      .filter(({ value }) => readAttentionKind(value)
        && (value.clinic_id == null || Number(value.clinic_id) === Number(lead.clinica_id)))
      .sort((a, b) => b.id - a.id || Number(b.value.request_kind === 'patient_care') - Number(a.value.request_kind === 'patient_care'));
    if (decisions.length) lead.patient_attention = decisions[0].value;
  }
  return result;
}

function aggregateCommercialWorkspace(input) {
  const { leads, campaigns, period } = input;
  const report = aggregateReport({ ...input, leads: leads.filter(isCommercialLead) });
  const periodLeads = { current: [], previous: [] };
  const campaignLeads = new Map(campaigns.map(campaign => [campaign.id, { current: [], previous: [] }]));
  for (const lead of leads) {
    const date = new Date(lead.created_at);
    if (!Number.isFinite(+date)) continue;
    const day = formatDateLocal(date, TIME_ZONE);
    if (day < period.previousStart || day > period.end) continue;
    const target = day < period.start ? 'previous' : 'current';
    const key = leadCampaign(lead, campaigns);
    if (!key) continue;
    campaignLeads.get(key)[target].push(lead);
    periodLeads[target].push(lead);
  }
  for (const target of ['current', 'previous']) {
    report[target].patient_context_breakdown = patientContextBreakdown(periodLeads[target]);
    for (const row of report.rows) row[target].patient_context_breakdown = patientContextBreakdown(campaignLeads.get(row.campaign.id)[target]);
  }
  report.patient_context_breakdown = report.current.patient_context_breakdown;
  report.previous_patient_context_breakdown = report.previous.patient_context_breakdown;
  report.patient_context_explanation = PATIENT_CONTEXT_EXPLANATION;
  for (const row of report.rows) row.patient_context_explanation = PATIENT_CONTEXT_EXPLANATION;
  return report;
}

async function loadWorkspaceInventory({ models, scope, transaction = null, accountReference = null, includeReportInventory = false }) {
  if (!scope.clinicIds?.length) throw Object.assign(new Error('empty_scope'), { status: 400 });
  const selectedClinics = await models.Clinica.findAll({ where: { id_clinica: { [Op.in]: scope.clinicIds } },
    attributes: ['id_clinica', 'grupoClinicaId', 'nombre_clinica', 'estado_clinica'], raw: true, transaction });
  const groups = [...new Set(selectedClinics.map(row => row.grupoClinicaId).filter(Boolean))];
  const groupMembers = groups.length ? await models.Clinica.findAll({ where: { grupoClinicaId: { [Op.in]: groups } },
    attributes: ['id_clinica', 'grupoClinicaId'], raw: true, transaction }) : [];
  const authorizedGroups = groups.filter(id => groupMembers.filter(row => row.grupoClinicaId === id)
    .every(row => scope.clinicIds.includes(Number(row.id_clinica))));
  const assetScope = { isActive: true, [Op.or]: [
    { assignmentScope: 'clinic', clinicaId: { [Op.in]: scope.clinicIds } },
    ...(groups.length ? [{ assignmentScope: 'group', grupoClinicaId: { [Op.in]: groups } }] : []),
  ] };
  const aliases = accountReference ? accountAliases(accountReference.provider, accountReference.account_id) : null;
  const google = accountReference?.provider === 'meta_ads' ? [] : await models.ClinicGoogleAdsAccount.findAll({
    where: { ...assetScope, ...(aliases ? { customerId: { [Op.in]: aliases } } : {}) }, attributes: GOOGLE_MAPPING_FIELDS, raw: true, transaction });
  const meta = accountReference?.provider === 'google_ads' ? [] : await models.ClinicMetaAsset.findAll({
    where: { ...assetScope, assetType: 'ad_account', ...(aliases ? { metaAssetId: { [Op.in]: aliases } } : {}) }, attributes: META_MAPPING_FIELDS, raw: true, transaction });
  const googleStoredIds = [...new Set(google.flatMap(row => accountAliases('google_ads', row.customerId)))];
  const metaStoredIds = [...new Set(meta.flatMap(row => [row.metaAssetId, accountId(row.metaAssetId), `act_${accountId(row.metaAssetId)}`]))];
  // Read all owners of these accounts; no names, tokens or data from those other clinics leave this service.
  const googleOwners = googleStoredIds.length ? await models.ClinicGoogleAdsAccount.findAll({
    where: { isActive: true, customerId: { [Op.in]: googleStoredIds } }, attributes: GOOGLE_MAPPING_FIELDS, raw: true, transaction,
  }) : [];
  const metaOwners = metaStoredIds.length ? await models.ClinicMetaAsset.findAll({
    where: { isActive: true, assetType: 'ad_account', metaAssetId: { [Op.in]: metaStoredIds } }, attributes: META_MAPPING_FIELDS, raw: true, transaction,
  }) : [];
  const mappings = [...googleOwners.map(row => mappingIdentity(row, 'google_ads')), ...metaOwners.map(row => mappingIdentity(row, 'meta_ads'))];
  const refs = [
    ...(googleStoredIds.length ? [{ provider: 'google_ads', customer_id: { [Op.in]: googleStoredIds } }] : []),
    ...(metaStoredIds.length ? [{ provider: 'meta_ads', customer_id: { [Op.in]: metaStoredIds } }] : []),
  ];
  const inventory = refs.length ? await models.ExternalCampaignInventory.findAll({ where: { [Op.or]: refs }, raw: true, transaction }) : [];
  if (googleStoredIds.length) {
    const googleInventory = await models.GoogleAdsAdInventory.findAll({ where: { customerId: { [Op.in]: googleStoredIds }, present: true },
      attributes: ['customerId', 'campaignId', 'campaignName', 'campaignStatus', 'observedAt'], order: [['observedAt', 'DESC']], raw: true, transaction });
    const seen = new Set();
    // Ad inventory also observes its parent campaign. As with Meta, prefer the newest provider observation.
    for (const row of googleInventory) {
      const key = `${accountId(row.customerId)}:${row.campaignId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const cached = inventory.find(item => item.provider === 'google_ads' && accountId(item.customer_id) === accountId(row.customerId)
        && item.campaign_id === row.campaignId);
      const snapshot = { campaign_name: row.campaignName, status: row.campaignStatus, last_seen_at: row.observedAt };
      if (cached) {
        if (+new Date(row.observedAt) > +new Date(cached.last_seen_at || 0)) Object.assign(cached, snapshot);
      } else inventory.push({ provider: 'google_ads', customer_id: row.customerId, campaign_id: row.campaignId, ...snapshot });
    }
  }
  // Meta's existing synchronizer persists entities, not ExternalCampaignInventory.
  if (metaStoredIds.length) {
    const metaInventory = await models.SocialAdsEntity.findAll({ where: { level: 'campaign', ad_account_id: { [Op.in]: metaStoredIds } },
      attributes: ['ad_account_id', 'entity_id', 'name', 'effective_status', 'status', 'updated_at', 'objective'], raw: true, transaction });
    for (const row of metaInventory) {
      const cached = inventory.find(item => item.provider === 'meta_ads' && accountId(item.customer_id) === accountId(row.ad_account_id)
        && item.campaign_id === row.entity_id);
      const snapshot = { campaign_name: row.name, status: row.effective_status || row.status, last_seen_at: row.updated_at };
      if (row.objective) {
        if (cached) cached.channel_type = row.objective;
        else snapshot.channel_type = row.objective;
      }
      // Destination checks must not freeze status/name ahead of the nightly entity synchronizer.
      if (cached) {
        if (+new Date(row.updated_at) >= +new Date(cached.last_seen_at || 0)) Object.assign(cached, snapshot);
      } else inventory.push({ provider: 'meta_ads', customer_id: row.ad_account_id, campaign_id: row.entity_id, ...snapshot });
    }
  }
  const assignments = refs.length ? await models.ExternalCampaignAssignment.findAll({ where: { [Op.or]: refs },
    attributes: ['provider', 'customer_id', 'campaign_id', 'clinica_id', 'status'], raw: true, transaction }) : [];
  const campaigns = visibleCampaigns({ scope: { ...scope, memberGroupIds: groups, authorizedGroupIds: authorizedGroups }, inventory, assignments, mappings });
  for (const campaign of campaigns) campaign.currency = campaign.provider === 'google_ads'
    ? google.find(row => accountId(row.customerId) === campaign.account_id)?.currencyCode || null
    : meta.find(row => accountId(row.metaAssetId) === campaign.account_id)?.additionalData?.currency || null;
  const accounts = workspaceAccounts(google, meta).map(account => {
    const owners = mappings.filter(mapping => mapping.provider === account.provider && mapping.accountId === account.id);
    return { ...account, shared: owners.some(owner => owner.groupId) || new Set(owners.map(owner => owner.clinicId)).size > 1,
      sharedOutsideScope: !ownsCampaignAccount({ ...scope, authorizedGroupIds: authorizedGroups }, owners) };
  });
  return { selectedClinics, groups, authorizedGroups, google, meta, campaigns, accounts,
    ...(accountReference || includeReportInventory ? { inventory } : {}) };
}

function workspaceAccounts(google, meta) {
  return [
    ...google.map(row => ({ provider: 'google_ads', id: accountId(row.customerId), name: row.descriptiveName || row.customerId,
      currency: row.currencyCode || null, lastSyncedAt: row.lastSyncedAt || null })),
    ...meta.map(row => ({ provider: 'meta_ads', id: accountId(row.metaAssetId), name: row.metaAssetName || row.metaAssetId,
      currency: row.additionalData?.currency || null, lastSyncedAt: row.ad_account_refreshed_at || null })),
  ].filter((row, index, list) => list.findIndex(other => row.provider === other.provider && row.id === other.id) === index);
}

function selectedByWorkspace(campaign, inventory, settings, scope) {
  const clinicSetting = settings.find(row => row.scope_type === 'clinic' && Number(row.scope_id) === campaign.clinicId);
  if (clinicSetting) return campaignIncluded(campaign, clinicSetting);
  const clinicGroup = inventory.selectedClinics.find(clinic => Number(clinic.id_clinica) === campaign.clinicId)?.grupoClinicaId;
  const accountMappings = campaign.provider === 'google_ads' ? inventory.google : inventory.meta;
  const accountGroups = accountMappings.filter(row => row.assignmentScope === 'group'
    && accountId(row.customerId || row.metaAssetId) === campaign.account_id
    && inventory.authorizedGroups.includes(row.grupoClinicaId)).map(row => Number(row.grupoClinicaId));
  const candidates = clinicGroup ? [Number(clinicGroup)] : scope.groupId ? [Number(scope.groupId)] : accountGroups;
  // Aggregates retain the same account selections as each constituent workspace.
  return !candidates.length || candidates.some(id => campaignIncluded(campaign,
    settings.find(row => row.scope_type === 'group' && Number(row.scope_id) === id)));
}

async function loadCampaignWorkspace({ models, scope, days, now = new Date() }) {
  const period = reportPeriod(days, now);
  const inventory = await loadWorkspaceInventory({ models, scope, includeReportInventory: !!scope.groupId });
  const { selectedClinics, groups, campaigns: availableCampaigns } = inventory;
  const settings = await models.CampaignWorkspaceSetting.findAll({ where: { [Op.or]: [
    { scope_type: 'clinic', scope_id: { [Op.in]: scope.clinicIds } },
    ...(groups.length ? [{ scope_type: 'group', scope_id: { [Op.in]: groups } }] : []),
  ] }, raw: true });
  const installations = await loadLandingInstallations({ models, selectedClinics, groups });
  const groupRoutes = groupWebsiteRoutes({ scope, inventory, settings, installations, now });
  let campaigns = availableCampaigns.filter(campaign => groupRoutes.has(campaign.id)
    || selectedByWorkspace(campaign, inventory, settings, scope)).map(campaign => groupRoutes.has(campaign.id)
    ? { ...campaign, groupClinicIds: groupRoutes.get(campaign.id).clinicIds } : campaign);
  const googleCampaigns = campaigns.filter(c => c.provider === 'google_ads');
  const metaCampaigns = campaigns.filter(c => c.provider === 'meta_ads');
  const dateWhere = { [Op.between]: [period.previousStart, period.end] };
  const googleWhere = googleCampaigns.map(c => ({ customerId: c.account_id, campaignId: c.campaign_id }));
  const metaWhere = metaCampaigns.map(c => ({ ad_account_id: { [Op.in]: [c.account_id, `act_${c.account_id}`] }, entity_id: c.campaign_id }));
  const facts = [];
  if (googleWhere.length) {
    const rows = await models.GoogleAdsInsightsDaily.findAll({ where: { [Op.or]: googleWhere, date: dateWhere },
      attributes: ['customerId', 'campaignId', 'campaignStatus', 'date', 'adGroupId', 'network', 'device', 'costMicros', 'conversions', 'clicks', 'impressions', 'updated_at'],
      order: [['updated_at', 'DESC']], raw: true });
    campaigns = withFreshGoogleCampaignStates(campaigns, rows, now);
    for (const row of rows) facts.push({ provider: 'google_ads', account_id: row.customerId, campaign_id: row.campaignId,
      date: row.date, segment: [row.adGroupId || '', row.network || '', row.device || ''], spend: Number(row.costMicros) / 1e6,
      providerConversions: Number(row.conversions), clicks: row.clicks, impressions: row.impressions, updatedAt: row.updated_at });
  }
  if (metaWhere.length) {
    const rows = await models.SocialAdsInsightsDaily.findAll({ where: { [Op.or]: metaWhere, level: 'campaign', date: dateWhere },
      attributes: ['ad_account_id', 'entity_id', 'date', 'publisher_platform', 'platform_position', 'spend', 'clicks', 'impressions', 'updated_at'],
      order: [['updated_at', 'DESC']], raw: true });
    for (const row of rows) facts.push({ provider: 'meta_ads', account_id: row.ad_account_id, campaign_id: row.entity_id,
      date: row.date, segment: [row.publisher_platform || '', row.platform_position || ''], spend: Number(row.spend),
      clicks: row.clicks, impressions: row.impressions, updatedAt: row.updated_at });
  }
  const timeWhere = { [Op.gte]: period.from, [Op.lt]: period.until };
  let leads = await models.LeadIntake.findAll({ where: { clinica_id: { [Op.in]: scope.clinicIds }, created_at: timeWhere },
    attributes: LEAD_FIELDS, raw: true });
  const appointments = await models.CitaPaciente.findAll({ where: { clinica_id: { [Op.in]: scope.clinicIds },
    lead_intake_id: { [Op.ne]: null }, created_at: timeWhere },
    attributes: ['id_cita', 'clinica_id', 'lead_intake_id', 'created_at', 'estado', 'es_provisional'], raw: true });
  const loadedLeads = new Set(leads.map(row => Number(row.id)));
  const olderLeadIds = [...new Set(appointments.map(row => Number(row.lead_intake_id)).filter(id => !loadedLeads.has(id)))];
  if (olderLeadIds.length) leads.push(...await models.LeadIntake.findAll({ where: { id: { [Op.in]: olderLeadIds },
    clinica_id: { [Op.in]: scope.clinicIds } }, attributes: LEAD_FIELDS, raw: true }));
  const ads = await loadWorkspaceAds({ models, googleWhere, metaCampaigns, dateWhere });
  // Current Meta sync stores ad-level snapshots. Reuse only the scoped hierarchy
  // already loaded above; native campaign snapshots take precedence per day.
  facts.push(...deriveMetaCampaignSpendFacts({ campaigns, facts, ads }));
  await attachMetaSpendCurrencies({ models, scope, inventory, campaigns, facts });
  await attachLeadAdvertisingIdentities({ models, leads });
  await attachGroupWebsiteLeadRoutes({ models, leads, routes: groupRoutes });
  leads = await loadReportingPatientContexts({ models, leads });
  // The budget reader still follows its explicit lead/appointment chain. A care lead
  // cannot supply a commercial origin, including when the lead predates the report.
  const commercialModels = { ...models, LeadIntake: { findAll: async options =>
    (await loadReportingPatientContexts({ models, leads: await models.LeadIntake.findAll(options) })).filter(isCommercialLead) } };
  const budgetAttribution = await loadBudgetCampaignAttribution({ models: commercialModels, campaigns, ads, period, groupRoutes });
  const metrics = aggregateCommercialWorkspace({ campaigns, facts, leads, appointments, ads, budgetAttribution, period, now });
  const evidence = await loadWebEvidence({ models, campaigns, selectedClinics, groups, scope, now, installations });
  const signals = await loadMetaSignalEvidence({ models, campaigns, selectedClinics, now });
  for (const [campaignId, delivery] of signals) evidence.set(campaignId, { ...evidence.get(campaignId), signals: delivery });
  const googleSignals = await loadGoogleSignalEvidence({ models, campaigns, selectedClinics, now });
  for (const [campaignId, delivery] of googleSignals) evidence.set(campaignId, { ...evidence.get(campaignId), signals: delivery });
  const optimization = await require('./campaignWorkspaceOptimizationHistory.service').loadOptimizationIncidentEvidence({ models, campaigns });
  for (const [campaignId, pending] of optimization) evidence.set(campaignId, { ...evidence.get(campaignId), optimization: pending });
  const report = buildWorkspaceHealth(metrics, evidence, now, { selectedClinics, settings });
  const recommendations = require('./campaignWorkspaceRecommendations.service').buildAdCostRecommendations({ report, facts, ads, leads: leads.filter(isCommercialLead), evidence, now });
  report.recommendations = recommendations;
  for (const block of report.healthBlocks) block.recommendations = recommendations.filter(item => item.category === block.id);
  return { success: true, version: 1, scope: { clinicIds: scope.clinicIds, groupId: scope.groupId || null },
    generatedAt: now.toISOString(), report,
    accounts: inventory.accounts,
  };
}

async function loadWebEvidence({ models, campaigns, selectedClinics, groups, scope = null, now, transaction = null, installations: loadedInstallations }) {
  const installations = loadedInstallations || await loadLandingInstallations({ models, selectedClinics, groups, transaction });
  const captureByClinic = new Map([...installations].map(([clinicId, { record }]) => [clinicId, {
    forms: record?.config?.features?.form_intercept_enabled === true,
    phone: record?.config?.features?.tel_modal_enabled === true,
  }]));
  const pagesByCampaign = new Map(campaigns.filter(campaign => campaign.assigned && ['web', 'mixed'].includes(campaign.destination))
    .map(campaign => [campaign.id, landingPages(campaign, installations.get(campaign.clinicId), now)]));
  const receipts = await loadWebReceiptEvidence({ models, campaigns, captureByClinic, pagesByCampaign, now, transaction });
  const evidence = await loadNativeFormEvidence({ models, campaigns, selectedClinics, scope, now, transaction });
  for (const [id, value] of await loadGoogleNativeEvidence({ models, campaigns, selectedClinics, scope, now, transaction })) evidence.set(id, value);
  const whatsappByClinic = new Map();
  for (const campaign of campaigns) {
    if (!campaign.assigned || !['web', 'mixed'].includes(campaign.destination)) continue;
    const installation = installations.get(campaign.clinicId);
    if (!installation) continue;
    const { record, revision } = installation;
    const receipt = receipts.get(campaign.id);
    const pages = pagesByCampaign.get(campaign.id);
    const destinationsVerified = areDestinationsCurrent(campaign, now);
    const ready = destinationsVerified && pages.length > 0 && pages.every(page => page.status === 'verified');
    const capture = captureByClinic.get(campaign.clinicId);
    const received = new Set(receipt?.receivedKeys || []);
    const bookingFormsReceived = new Set(receipt?.bookingFormReceiptKeys || []);
    const formCaptureDisabled = ({ serverForm, contactActions }) => capture?.forms === false && !serverForm
      && (contactActions?.form === true || contactActions?.booking === 'form_detected');
    const standardCapture = ({ serverForm, contactActions }) => serverForm
      || (capture?.forms && (!contactActions || contactActions.form || contactActions.booking === 'form_detected'))
      || (capture?.phone && (!contactActions || contactActions.phone));
    const remainingPages = pages.filter(page => !received.has(page.id) && !standardCapture(page));
    const needsCapture = new Set(remainingPages.map(page => page.id));
    let whatsappCanCover = false;
    let whatsappActive = false;
    if (ready && remainingPages.length && remainingPages.every(page => page.whatsappDestinationKeys?.length)) {
      const clinicId = campaign.clinicId;
      if (!whatsappByClinic.has(clinicId)) {
        const clinic = selectedClinics.find(row => Number(row.id_clinica) === clinicId);
        whatsappByClinic.set(clinicId, clinic ? await loadWhatsappLandingSetup({ models, clinic, now, transaction }) : null);
      }
      const setup = whatsappByClinic.get(clinicId);
      whatsappCanCover = !!setup && remainingPages.every(page => page.whatsappDestinationKeys.some(key => setup.keys.has(key)));
      const clinic = selectedClinics.find(row => Number(row.id_clinica) === clinicId);
      const scopedCapture = whatsappCanCover && !setup.active && record.assignment_scope === 'clinic'
        && Number(record.clinic_id) === clinicId && record.config?.features?.consent_mode_enabled === true
        && campaign.destination === 'web' && !campaign.paused
        && selectedCampaignWebWhatsapp(setup.settings, clinicId, Number(clinic.grupoClinicaId), campaign, campaign.sharedWebsite)
        && remainingPages.every(page => page.whatsappDestinationKeys.some(key => setup.campaignKeys.has(key)));
      whatsappActive = whatsappCanCover && (setup.active || scopedCapture);
    }
    const configured = ready && (!needsCapture.size || whatsappActive);
    const detectedForm = pages.some(page => page.contactActions?.form || page.contactActions?.booking === 'form_detected');
    const privacyDetail = pages.some(page => page.consentCacheStale)
      ? 'El aviso de cookies de alguna página sigue en una versión anterior. Limpia la caché de esa web y comprueba la página.'
      : detectedForm
      ? 'El formulario está detectado. Revisa el aviso de privacidad de las páginas señaladas.'
      : 'Revisa el aviso de privacidad de las páginas señaladas.';
    const key = record ? `intake:${record.id}` : campaign.id;
    const detail = pages.some(page => page.status === 'installation_missing')
      ? 'Hay páginas de tus anuncios que todavía no tienen una web conectada en esta clínica.'
      : pages.some(page => page.status === 'capture_missing')
        ? 'Falta el seguimiento de ClinicaClick en alguna página de tus anuncios.'
        : pages.some(page => ['consent_unverified', 'legal_unverified'].includes(page.status))
          ? privacyDetail
          : 'Falta comprobar algunas páginas de tus anuncios.';
    const webReception = !configured
      ? { checked: true, ready: false, configured: false, state: !destinationsVerified ? 'unverified' : 'action_required',
        ...(whatsappCanCover ? { whatsappCaptureRequired: true } : {}),
        detail: !destinationsVerified ? 'Falta completar la comprobación de todos los destinos anunciados.' : !ready ? detail
          : whatsappCanCover ? 'La página enlaza a un WhatsApp de la clínica. Activa la captación para que las solicitudes de información lleguen a Interesados.'
            : remainingPages.some(formCaptureDisabled) ? 'Hay formularios detectados con la captura de ClinicaClick desactivada.'
              : 'Activa la captura de formularios o el modal de llamada en esta web.',
        key: !destinationsVerified ? campaign.id : key }
      : { ...receipt, checked: true, ready: receipt?.ready === true, configured: true,
        state: receipt?.ready ? 'verified' : 'pending_confirmation',
        detail: receipt?.ready ? receipt.detail : 'El seguimiento está preparado. Aún falta confirmar que llegan contactos de todas las páginas de los anuncios.' };
    const native = evidence.get(campaign.id);
    evidence.set(campaign.id, {
      ...native,
      configurationScope: record ? { scope_type: record.assignment_scope, scope_id: Number(record.assignment_scope === 'group' ? record.group_id : record.clinic_id) } : null,
      installationRevision: record ? [Number(record.id), revision] : null,
      webCheckPending: pendingLandingChecks(campaign, installation, now),
      webPages: pages.map(page => {
        const { url, id, status, contactActions, consentCacheStale, formProbe } = page;
        const reception = !needsCapture.has(id) || whatsappActive ? 'awaiting_contact'
          : whatsappCanCover ? 'whatsapp_capture_required' : 'web_capture_required';
        return { url, status, ...(contactActions ? { contactActions } : {}), received: received.has(id),
          ...(bookingFormsReceived.has(id) ? { bookingFormReceived: true } : {}),
          ...(ready && !received.has(id) ? { reception } : {}), ...(consentCacheStale ? { consentCacheStale } : {}),
          ...(formCaptureDisabled(page) ? { formCaptureDisabled: true } : {}),
          ...(formProbe ? { formProbe } : {}), attributed: receipt?.attributedKeys?.includes(id) === true };
      }),
      privacy: { checked: true, ready, detail, key },
      // Setup and a received lead are separate evidence; mixed campaigns need both channels.
      webReception,
      ...(campaign.destination === 'mixed' ? { nativeReception: native?.reception || null } : {}),
      reception: campaign.destination === 'mixed' ? combineReceptionEvidence([webReception, native?.reception]) : webReception,
    });
  }
  return evidence;
}

async function loadWorkspaceAds({ models, googleWhere, metaCampaigns, dateWhere }) {
  const ads = [];
  if (googleWhere.length) {
    ads.push(...await require('./googleAdWorkspaceRead.service').loadGoogleWorkspaceAds({ models, googleWhere, dateWhere }));
  }
  if (!metaCampaigns.length) return ads;
  const adsets = await models.SocialAdsEntity.findAll({ where: { level: 'adset', [Op.or]: metaCampaigns.map(c => ({
    ad_account_id: { [Op.in]: [c.account_id, `act_${c.account_id}`] }, parent_id: c.campaign_id,
  })) }, attributes: ['entity_id', 'parent_id', 'ad_account_id'], raw: true });
  if (!adsets.length) return ads;
  const entities = await models.SocialAdsEntity.findAll({ where: { level: 'ad', [Op.or]: adsets.map(row => ({
    ad_account_id: row.ad_account_id, parent_id: row.entity_id,
  })) }, attributes: ['entity_id', 'parent_id', 'name', 'ad_account_id', 'effective_status', 'status', 'updated_at'], raw: true });
  const byId = new Map(entities.map(row => [`${accountId(row.ad_account_id)}:${row.entity_id}`, row]));
  const byAdset = new Map(adsets.map(row => [`${accountId(row.ad_account_id)}:${row.entity_id}`, row.parent_id]));
  for (const entity of entities) ads.push({ provider: 'meta_ads', account_id: entity.ad_account_id,
    campaign_id: byAdset.get(`${accountId(entity.ad_account_id)}:${entity.parent_id}`), id: entity.entity_id, groupId: entity.parent_id,
    title: entity.name, status: entity.effective_status || entity.status, updatedAt: entity.updated_at, inventory: true });
  const rows = entities.length ? await models.SocialAdsInsightsDaily.findAll({ where: { level: 'ad', date: dateWhere,
    [Op.or]: entities.map(row => ({ entity_id: row.entity_id, ad_account_id: row.ad_account_id })) },
    attributes: ['ad_account_id', 'entity_id', 'date', 'publisher_platform', 'platform_position', 'spend', 'clicks', 'impressions', 'updated_at'],
    order: [['updated_at', 'DESC']], raw: true }) : [];
  for (const row of rows) {
    const entity = byId.get(`${accountId(row.ad_account_id)}:${row.entity_id}`);
    ads.push({ provider: 'meta_ads', account_id: row.ad_account_id,
      campaign_id: byAdset.get(`${accountId(row.ad_account_id)}:${entity.parent_id}`), id: entity.entity_id,
      groupId: entity.parent_id, title: entity.name, status: entity.effective_status || entity.status, date: row.date,
      segment: [row.publisher_platform || '', row.platform_position || ''], spend: Number(row.spend),
      clicks: row.clicks, impressions: row.impressions, updatedAt: entity.updated_at, metricsUpdatedAt: row.updated_at });
  }
  return ads;
}

module.exports = { loadCampaignWorkspace, loadWorkspaceInventory, loadWorkspaceAds, loadWebEvidence, selectedByWorkspace, workspaceAccounts,
  loadReportingPatientContexts, reportingPatientContext, isCommercialLead, patientContextBreakdown,
  PATIENT_CONTEXT_EXPLANATION, aggregateCommercialWorkspace };

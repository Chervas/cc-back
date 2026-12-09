'use strict';
const { createHash } = require('node:crypto');
const { Op } = require('sequelize');
const { loadGoogleAdsLegacyConnection } = require('./googleAdsLegacyConnection.service');
const { assertGoogleAdsGrantTransport } = require('./googleAdsGrantTransport.service');

const { loadSignalRoutingScope, resolveWorkspaceSignalRoute } = require('./campaignWorkspaceSignalRouting.service');
const { resolveWorkspaceWebSignalContext } = require('./campaignWorkspaceWebSignalContext.service');
const { workspaceSignalDecision } = require('./campaignWorkspaceSignalPolicy.service');
const { extractGoogleLeadIdentity, googleCampaignClinicId } = require('../lib/google-lead-routing');
const { resolveEffectiveTrackingConfig } = require('./effectiveMarketingAssets.service');
const { googleWorkspaceRouteDeliveryContext } = require('./googleWorkspaceDeliveryContext.service');
const { ensureGoogleConnectionAccessToken, GOOGLE_ADS_SCOPE, GOOGLE_DATA_MANAGER_SCOPE } = require('./googleAdsScopedRuntime.service');
const { eventName: canonicalEventName } = require('../../services/integrations-broker/src/google-conversion-events');
const { GOOGLE_EVENTS: WORKSPACE_ONLY_EVENTS } = require('./campaignWorkspacePreferences.service');
const { confirmsGroupWebsiteClinic } = require('./campaignWorkspaceGroupWeb.service');
const { loadSharedGoogleReceipt } = require('./campaignWorkspaceSharedGoogleReceipt.service');

const READ_RECEIPT = Symbol('read_google_delivery_receipt');
const fail = code => { throw Object.assign(new Error(code), { code }); };
const reason = error => /^workspace_[a-z_]+$/.test(error.code || '') ? error.code : 'workspace_signal_authorization_unavailable';

function googleWebAuthorizationKey({ route, web, config, sharedReceipt }) {
  return createHash('sha256').update(JSON.stringify([route.destinationKey, web.fingerprint,
    route.authorization.policyRefs, config, ...(sharedReceipt ? [sharedReceipt] : [])])).digest('hex');
}

async function assertGoogleCampaignClinic({ models, clinic, accountId, campaignId }) {
  const clinicId = Number(clinic.id_clinica);
  const aliases = require('./campaignWorkspaceReport.service').accountAliases('google_ads', accountId);
  const [accounts, assignments] = await Promise.all([
    models.ClinicGoogleAdsAccount.findAll({ where: { customerId: { [Op.in]: aliases }, isActive: true },
      attributes: ['assignmentScope', 'clinicaId', 'grupoClinicaId'], raw: true }),
    campaignId ? models.ExternalCampaignAssignment.findAll({ where: { provider: 'google_ads',
      customer_id: { [Op.in]: aliases }, campaign_id: campaignId }, attributes: ['status', 'clinica_id'], raw: true }) : [],
  ]);
  const assignedClinicId = googleCampaignClinicId(accounts, assignments);
  if (!assignedClinicId) fail('workspace_google_campaign_clinic_required');
  const groupId = Number(clinic.grupoClinicaId);
  const coversClinic = accounts.some(row => row.assignmentScope === 'clinic' && Number(row.clinicaId) === clinicId
    || row.assignmentScope === 'group' && groupId > 0 && Number(row.grupoClinicaId) === groupId);
  if (assignedClinicId !== clinicId || !coversClinic) fail('workspace_google_campaign_clinic_mismatch');
}

async function assertSharedGoogleCampaignClinic({ models, clinic, accountId, campaignId, recordId, lead, now,
  readReceipt = loadSharedGoogleReceipt, verifyClinic = confirmsGroupWebsiteClinic }) {
  if (!lead || Number(lead.clinica_id) !== Number(clinic.id_clinica)
    || Number(lead.grupo_clinica_id) !== Number(clinic.grupoClinicaId)) fail('workspace_google_group_receipt_required');
  const { customerId, campaignId: originalCampaignId } = extractGoogleLeadIdentity(lead);
  if (customerId !== accountId || originalCampaignId !== campaignId) fail('workspace_google_group_receipt_required');
  const receipt = await readReceipt({ models, lead, recordId });
  if (!receipt) fail('workspace_google_group_receipt_required');
  const identity = { provider: 'google_ads', account_id: accountId, campaign_id: campaignId };
  if (!await verifyClinic({ models, identity, clinic, page: receipt.landing, recordId, now,
    loadInventory: require('./campaignWorkspace.service').loadWorkspaceInventory })) fail('workspace_google_group_destination_changed');
  return receipt.signature;
}

async function resolveWorkspaceGoogleWebContext({ models, clinicId, recordId, customData = {}, eventName, crmEventSource = null,
  now = new Date(), routingScope = null, verifyRoute, webRecords = null, originalLead = null, purpose = null,
  verifyCampaignClinic = assertGoogleCampaignClinic, verifySharedCampaignClinic = assertSharedGoogleCampaignClinic,
  readConnection = id => loadGoogleAdsLegacyConnection(models, id) }) {
  const scope = routingScope || await loadSignalRoutingScope({ models, clinicId });
  const mandates = scope.settings.filter(row => row.activation && row.activation.schema_version !== 1);
  if (!mandates.length) return null;
  const identity = extractGoogleLeadIdentity(customData);
  const candidates = [...new Set(mandates.flatMap(row => row.accounts || [])
    .filter(row => row.provider === 'google_ads').map(row => row.account_id))];
  const eligible = identity.customerId ? [identity.customerId] : candidates.filter(accountId => mandates.every(setting =>
    workspaceSignalDecision({ setting, provider: 'google_ads', accountId, campaignId: identity.campaignId, eventName, crmEventSource }).allowed));
  if (eligible.length !== 1) fail('workspace_signal_account_ambiguous');
  const route = await resolveWorkspaceSignalRoute({ models, provider: 'google_ads', clinicId, accountId: eligible[0],
    campaignId: identity.campaignId, eventName, crmEventSource, now, loadScope: async () => scope, verify: verifyRoute });
  if (!route) fail('workspace_signal_authorization_unavailable');
  const campaignContext = { models, clinic: scope.clinic, accountId: eligible[0], campaignId: identity.campaignId };
  const sharedSites = mandates.find(setting => setting.scope_type === 'group')?.activation?.signals?.authorization?.destinations
    ?.find(account => account.provider === 'google_ads' && account.account_id === eligible[0])?.shared_web_campaigns;
  const shared = sharedSites?.find(row => row.campaign_id === identity.campaignId);
  let sharedReceipt = null;
  if (shared) {
    if (shared.clinics.filter(row => row.clinic_id === clinicId && row.record_id === Number(recordId)).length !== 1) {
      fail('workspace_google_group_site_not_authorized');
    }
    if (purpose === READ_RECEIPT) {
      const { loadWorkspaceInventory } = require('./campaignWorkspace.service');
      const identity = { provider: 'google_ads', account_id: campaignContext.accountId, campaign_id: campaignContext.campaignId };
      if (!await confirmsGroupWebsiteClinic({ models, clinic: scope.clinic, identity, recordId: Number(recordId), now,
        loadInventory: loadWorkspaceInventory })) fail('workspace_google_group_destination_changed');
    } else {
      sharedReceipt = await verifySharedCampaignClinic({ ...campaignContext, recordId: Number(recordId), lead: originalLead, now });
    }
  } else {
    await verifyCampaignClinic(campaignContext);
  }
  const web = await resolveWorkspaceWebSignalContext({ models, clinic: scope.clinic, recordId, records: webRecords });
  if (route.brokerGrant) {
    await assertGoogleAdsGrantTransport(route.brokerGrant, { clinicId });
  } else {
    const connection = await readConnection(route.connectionId);
    if (!connection?.accessToken || (!Number.isFinite(+new Date(connection.expiresAt))
      || +new Date(connection.expiresAt) <= +now) && !connection.refreshToken) fail('workspace_google_permissions_required');
  }
  const tracking = resolveEffectiveTrackingConfig({ assignment_scope: web.record.assignment_scope,
    clinic_id: clinicId, group_id: web.groupId }, web.records).google_ads;
  const key = canonicalEventName(eventName);
  // Preserve the documented user-data policy, never the old web conversion target or fan-out.
  const config = { enabled: true, customer_id: eligible[0], user_data_enabled: tracking.user_data_enabled === true,
    enhanced_conversions: tracking.enhanced_conversions, phone_country_code: tracking.phone_country_code,
    events: { [key]: { enabled: true, conversion_action_id: route.destinationId,
      user_data_enabled: tracking.events?.[key]?.user_data_enabled === true } } };
  return { route, web, config: structuredClone(config), accountId: eligible[0], campaignId: identity.campaignId,
    isSharedWebsite: !!shared, sharedReceipt };
}

function resolveWorkspaceGoogleDeliveryReceipt(input) {
  return resolveWorkspaceGoogleWebContext({ ...input, purpose: READ_RECEIPT });
}

async function maybeUploadCampaignGoogleConversion(options = {}) {
  const dependencies = options.dependencies || {};
  const models = dependencies.models || require('../../models');
  const now = () => typeof dependencies.now === 'function' ? dependencies.now() : dependencies.now || new Date();
  const upload = dependencies.upload || require('./googleAdsConversionUpload.service').maybeUploadGoogleConversion;
  const expected = dependencies.expectedAuthorizationKey;
  const eventName = canonicalEventName(options.eventName);
  const existingUpload = () => expected || WORKSPACE_ONLY_EVENTS.includes(eventName)
    ? { sent: false, reason: 'workspace_web_signal_authorization_changed' }
    : upload({ ...options, dependencies: { ...dependencies, auditModel: dependencies.auditModel || models.GoogleAdsConversionUploadAttempt } });
  if (!eventName) return existingUpload();
  let context;
  try {
    if (!Number.isSafeInteger(options.clinicId) || options.clinicId < 1) {
      if (options.cfgRecord?.assignment_scope === 'group') {
        const setting = await models.CampaignWorkspaceSetting.findOne({
          where: { scope_type: 'group', scope_id: Number(options.cfgRecord.group_id) }, raw: true,
        });
        if (setting?.activation && setting.activation.schema_version !== 1) fail('workspace_clinic_required');
      }
      return existingUpload();
    }
    context = await resolveWorkspaceGoogleWebContext({ models, clinicId: options.clinicId, recordId: options.cfgRecord?.id,
      customData: options.customData, eventName: options.eventName, crmEventSource: options.crmEventSource, now: now(),
      originalLead: dependencies.originalLead });
  } catch (error) {
    if (/^workspace_/.test(error.code || '')) return { sent: false, reason: reason(error) };
    throw error;
  }
  if (expected && (!context || googleWebAuthorizationKey(context) !== expected)) {
    return { sent: false, reason: 'workspace_web_signal_authorization_changed' };
  }
  if (!context) return existingUpload();
  if (dependencies.legacyCapture) return { sent: false, reason: 'workspace_web_signal_authorization_changed' };
  const { route, web, config, campaignId } = context;
  const binding = () => googleWorkspaceRouteDeliveryContext({ context, campaignId });
  return upload({ ...options, cfgRecord: web.record, signalPolicyRecord: null, googleAdsConfig: config, eventName,
    groupId: web.groupId, assignmentScope: web.record.assignment_scope,
    dependencies: { ...dependencies,
      auditModel: dependencies.auditModel || models.GoogleAdsConversionUploadAttempt,
      googleDeliveryContext: binding,
      resolveWorkspaceSignalPolicy: async () => {
        try {
          const currentLead = await dependencies.validateSource?.();
          const fresh = await resolveWorkspaceGoogleWebContext({ models, clinicId: options.clinicId, recordId: web.record.id,
            customData: options.customData, eventName, crmEventSource: options.crmEventSource, now: now(), originalLead: currentLead });
          if (!fresh || fresh.route.destinationKey !== route.destinationKey || fresh.web.fingerprint !== web.fingerprint
            || fresh.sharedReceipt !== context.sharedReceipt
            || JSON.stringify(fresh.config) !== JSON.stringify(config)
            || JSON.stringify(fresh.route.authorization.policyRefs) !== JSON.stringify(route.authorization.policyRefs)) fail('workspace_signal_connection_changed');
          return fresh.route.authorization;
        } catch (error) { return { applicable: true, allowed: false, reason: reason(error) }; }
      },
      resolveRuntime: async () => {
        if (route.brokerGrant) return { ...await assertGoogleAdsGrantTransport(route.brokerGrant, { clinicId: options.clinicId }),
          connectionSource: 'workspace_mandate' };
        const connection = await loadGoogleAdsLegacyConnection(models, route.connectionId);
        if (!connection) fail('workspace_google_permissions_required');
        const token = await (dependencies.ensureToken || ensureGoogleConnectionAccessToken)(connection,
          { requiredScopes: [GOOGLE_ADS_SCOPE, GOOGLE_DATA_MANAGER_SCOPE] });
        return { connection, accessToken: token.accessToken, loginCustomerId: route.loginCustomerId, connectionSource: 'workspace_mandate' };
      },
    } });
}

module.exports = { resolveWorkspaceGoogleWebContext, googleWebAuthorizationKey, maybeUploadCampaignGoogleConversion,
  resolveWorkspaceGoogleDeliveryReceipt, assertGoogleCampaignClinic, assertSharedGoogleCampaignClinic };

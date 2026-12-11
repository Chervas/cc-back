'use strict';

/**
 * Catálogo canónico de tareas periódicas.
 *
 * node-cron solo decide cuándo crear el JobRequest. La ejecución, los
 * reintentos y la recuperación tras reinicio pertenecen al scheduler durable.
 */
const SCHEDULED_JOB_DEFINITIONS = Object.freeze({
  metaMarketingBusiness: Object.freeze({
    type:'meta_marketing_business_reconciliation',priority:'high',executorMethod:'executeMetaMarketingBusiness',
    enabledEnv:'META_MARKETING_BUSINESS_ENABLED',timezone:'Europe/Madrid',usesIntegrationLease:false,reportedFailureRetryable:false,maxAttempts:1,
  }),
  metaMarketingCredentialMaintenance: Object.freeze({
    type:'meta_marketing_credential_maintenance',priority:'high',executorMethod:'executeMetaMarketingCredentialMaintenance',
    enabledEnv:'META_MARKETING_BUSINESS_MAINTENANCE_ENABLED',timezone:'Europe/Madrid',usesIntegrationLease:false,reportedFailureRetryable:false,maxAttempts:1,
  }),
  metaMarketingCredentialRenewal: Object.freeze({
    type: 'meta_marketing_credential_renewal_reconciliation', priority: 'high', executorMethod: 'executeMetaMarketingCredentialRenewal',
    enabledEnv: 'META_MARKETING_CREDENTIAL_RENEWAL_ENABLED', timezone: 'Europe/Madrid',
    usesIntegrationLease: false, reportedFailureRetryable: false, maxAttempts: 1,
  }),
  metaMarketingEnrollment: Object.freeze({
    type: 'meta_marketing_enrollment_reconciliation', priority: 'high', executorMethod: 'executeMetaMarketingEnrollment',
    enabledEnv: 'META_MARKETING_ENROLLMENT_WORKER_ENABLED', timezone: 'Europe/Madrid',
    usesIntegrationLease: false, reportedFailureRetryable: false, maxAttempts: 1,
  }),
  googleAdsEnrollment: Object.freeze({
    type: 'google_ads_broker_enrollment', priority: 'high', executorMethod: 'executeGoogleAdsEnrollment',
    enabledEnv: 'GOOGLE_ADS_ENROLLMENT_WORKER_ENABLED', timezone: 'Europe/Madrid',
    usesIntegrationLease: false, reportedFailureRetryable: false, maxAttempts: 1,
  }),
  metaMarketingRevocations: Object.freeze({
    type: 'meta_marketing_broker_revocations', priority: 'high', executorMethod: 'executeMetaMarketingRevocations',
    enabledEnv: 'META_MARKETING_REVOCATION_WORKER_ENABLED', timezone: 'Europe/Madrid',
    usesIntegrationLease: false, reportedFailureRetryable: false, maxAttempts: 1,
  }),
  metaMarketingOAuth: Object.freeze({
    type: 'meta_marketing_oauth_reconciliation', priority: 'high', executorMethod: 'executeMetaMarketingOAuth',
    enabledEnv: 'META_MARKETING_OAUTH_WORKER_ENABLED', timezone: 'Europe/Madrid',
    usesIntegrationLease: false, reportedFailureRetryable: false, maxAttempts: 1,
  }),
  googleAdsRevocations: Object.freeze({
    type: 'google_ads_broker_revocations', priority: 'high', executorMethod: 'executeGoogleAdsRevocations',
    enabledEnv: 'GOOGLE_ADS_REVOCATION_WORKER_ENABLED', timezone: 'Europe/Madrid',
    usesIntegrationLease: false, reportedFailureRetryable: false, maxAttempts: 1,
  }),
  googlePropertyRevocations: Object.freeze({
    type: 'google_property_broker_revocations', priority: 'high', executorMethod: 'executeGooglePropertyRevocations',
    enabledEnv: 'GOOGLE_PROPERTY_REVOCATION_WORKER_ENABLED', timezone: 'Europe/Madrid',
    usesIntegrationLease: false, reportedFailureRetryable: false, maxAttempts: 1,
  }),
  googleFirstAdmissionRecovery: Object.freeze({
    type:'google_first_admission_recovery',priority:'high',executorMethod:'executeGoogleFirstAdmissionRecovery',
    enabledEnv:'GOOGLE_OAUTH_FIRST_RECOVERY_WORKER_ENABLED',timezone:'Europe/Madrid',
    usesIntegrationLease:false,reportedFailureRetryable:false,maxAttempts:1,
  }),
  googleOAuthReconciliation: Object.freeze({
    type: 'google_oauth_broker_reconciliation', priority: 'high', executorMethod: 'executeGoogleOAuthReconciliation',
    enabledEnv: 'GOOGLE_OAUTH_BROKER_WORKER_ENABLED', timezone: 'Europe/Madrid',
    usesIntegrationLease: false, reportedFailureRetryable: false, maxAttempts: 1,
  }),
  businessProfileRevocations: Object.freeze({
    type: 'business_profile_broker_revocations', priority: 'high', executorMethod: 'executeBusinessProfileRevocations',
    enabledEnv: 'GOOGLE_BUSINESS_PROFILE_REVOCATION_WORKER_ENABLED', timezone: 'Europe/Madrid',
    usesIntegrationLease: false, reportedFailureRetryable: false, maxAttempts: 1,
  }),
  platformAuditReconciliation: Object.freeze({
    type: 'platform_audit_reconciliation', priority: 'normal', executorMethod: 'executePlatformAuditReconciliation',
    enabledEnv: 'PLATFORM_AUDIT_RECONCILIATION_ENABLED', timezone: 'Europe/Madrid',
    usesIntegrationLease: false, reportedFailureRetryable: false, maxAttempts: 1,
  }),
  authSessionExpiry: Object.freeze({
    type: 'auth_session_expiry', priority: 'normal', executorMethod: 'executeAuthSessionExpiry',
    enabledEnv: 'AUTH_SESSION_EXPIRY_ENABLED', timezone: 'Europe/Madrid',
    usesIntegrationLease: false, reportedFailureRetryable: false, maxAttempts: 1,
  }),
  platformAuditDelivery: Object.freeze({
    type: 'platform_audit_delivery', priority: 'normal', executorMethod: 'executePlatformAuditDelivery',
    enabledEnv: 'PLATFORM_AUDIT_DELIVERY_ENABLED', timezone: 'Europe/Madrid',
    usesIntegrationLease: false, reportedFailureRetryable: false, maxAttempts: 1,
  }),
  platformAuditMonitor: Object.freeze({
    type: 'platform_audit_monitor', priority: 'normal', executorMethod: 'executePlatformAuditMonitor',
    enabledEnv: 'PLATFORM_AUDIT_MONITOR_ENABLED', timezone: 'Europe/Madrid',
    usesIntegrationLease: false, reportedFailureRetryable: false, maxAttempts: 1,
  }),
  awsInfrastructureCosts: Object.freeze({
    type: 'aws_infrastructure_costs_refresh', priority: 'low', executorMethod: 'executeAwsInfrastructureCosts',
    enabledEnv: 'AWS_INFRA_COSTS_ENABLED', timezone: 'Europe/Madrid',
    usesIntegrationLease: false, reportedFailureRetryable: false,
  }),
  infrastructureNotifications: Object.freeze({
    type: 'infrastructure_notifications_ingest', priority: 'normal', executorMethod: 'executeInfrastructureNotifications',
    enabledEnv: 'INFRASTRUCTURE_NOTIFICATIONS_ENABLED', runtimeNamespaces: Object.freeze(['staging']),
    timezone: 'Europe/Madrid', usesIntegrationLease: false, reportedFailureRetryable: false, maxAttempts: 1,
  }),
  metricsSync: Object.freeze({ type: 'meta_metrics_daily', priority: 'normal', executorMethod: 'executeMetricsSync' }),
  tokenValidation: Object.freeze({ type: 'meta_token_validation', priority: 'normal', executorMethod: 'executeTokenValidation' }),
  dataCleanup: Object.freeze({ type: 'system_data_cleanup', priority: 'low', executorMethod: 'executeDataCleanup' }),
  pm2LogRetention: Object.freeze({
    type: 'system_pm2_log_retention',
    priority: 'low',
    executorMethod: 'executePm2LogRetention',
  }),
  healthCheck: Object.freeze({ type: 'system_health_check', priority: 'low', executorMethod: 'executeHealthCheck' }),
  systemNotificationCheck: Object.freeze({
    type: 'system_notification_check',
    priority: 'low',
    executorMethod: 'executeSystemNotificationCheck',
    usesIntegrationLease: false,
  }),
  adsSync: Object.freeze({ type: 'meta_ads_recent', priority: 'normal', executorMethod: 'executeAdsSync' }),
  adsSyncMidday: Object.freeze({
    type: 'meta_ads_midday',
    priority: 'normal',
    executorMethod: 'executeAdsSync',
    payloadDefaults: Object.freeze({ windowLabel: 'midday' }),
  }),
  adsBackfill: Object.freeze({ type: 'meta_ads_backfill', priority: 'low', executorMethod: 'executeAdsBackfill' }),
  googleAdsSync: Object.freeze({ type: 'google_ads_recent', priority: 'normal', executorMethod: 'executeGoogleAdsSync' }),
  googleAdsBackfill: Object.freeze({ type: 'google_ads_backfill', priority: 'low', executorMethod: 'executeGoogleAdsBackfill' }),
  googleNativeLeadSync: Object.freeze({
    type: 'campaign_google_leads_poll', priority: 'high', executorMethod: 'executeGoogleNativeLeadSync',
    enabledEnv: 'CAMPAIGN_GOOGLE_LEAD_SYNC_ENABLED', usesIntegrationLease: false,
  }),
  googleDataManagerDiagnostics: Object.freeze({
    type: 'google_data_manager_diagnostics',
    priority: 'normal',
    executorMethod: 'executeGoogleDataManagerDiagnostics',
    attachJobRequestId: true,
  }),
  googleConversionGoalPolicyAudit: Object.freeze({
    type: 'google_conversion_goal_policy_audit',
    priority: 'low',
    executorMethod: 'executeGoogleConversionGoalPolicyAudit',
    // Un drift detectado ya queda auditado/notificado; no es un fallo técnico.
    reportedFailureRetryable: false,
  }),
  campaignOptimizationEvaluation: Object.freeze({
    type: 'campaign_optimization_evaluation',
    priority: 'low',
    executorMethod: 'executeCampaignOptimizationEvaluation',
  }),
  campaignWorkspaceOptimizationRecovery: Object.freeze({
    type: 'campaign_workspace_optimization_recover', priority: 'low', executorMethod: 'executeCampaignWorkspaceOptimizationRecovery',
    enabledEnv: 'CAMPAIGN_WORKSPACE_OPTIMIZATION_ENABLED', usesIntegrationLease: false,
  }),
  campaignWorkspaceOptimizationEvaluation: Object.freeze({
    type: 'campaign_workspace_optimization_evaluations', priority: 'low', executorMethod: 'executeCampaignWorkspaceOptimizationEvaluation',
    enabledEnv: 'CAMPAIGN_WORKSPACE_OPTIMIZATION_ENABLED', usesIntegrationLease: false, attachJobRequestId: true,
  }),
  campaignWorkspaceDestinationRefresh: Object.freeze({
    type: 'campaign_workspace_destinations_refresh', priority: 'low', executorMethod: 'executeCampaignWorkspaceDestinationRefresh',
    enabledEnv: 'CAMPAIGN_WORKSPACE_DESTINATION_REFRESH_ENABLED', usesIntegrationLease: false,
    enabledWhen: env => {
      const { googleSelfServiceRefreshEnabled, scopedDestinationRefreshTargets } = require('../lib/campaignWorkspaceRollout');
      return googleSelfServiceRefreshEnabled(env) || scopedDestinationRefreshTargets(env).length > 0;
    },
    attachJobRequestId: true,
  }),
  webDomainReconciliation: Object.freeze({
    type: 'marketing_web_domain_reconciliation',
    priority: 'low',
    executorMethod: 'executeWebDomainReconciliation',
    attachJobRequestId: true,
  }),
  webPublicationHealthMonitor: Object.freeze({
    type: 'marketing_web_publication_health_monitor',
    priority: 'low',
    executorMethod: 'executeWebPublicationHealthMonitor',
    attachJobRequestId: true,
    // Una URL caída es el resultado del monitor. El siguiente ciclo periódico
    // volverá a comprobarla; no se reintenta agresivamente el lote completo.
    reportedFailureRetryable: false,
  }),
  campaignDestinationDriftAudit: Object.freeze({
    type: 'marketing_campaign.destination_drift_audit.v1',
    priority: 'low',
    executorMethod: 'executeCampaignDestinationDriftAudit',
    // Detectar un cambio externo es resultado de negocio, no un fallo que deba
    // provocar reintentos agresivos ni autoreparaciones silenciosas.
    reportedFailureRetryable: false,
  }),
  searchConsoleRetention: Object.freeze({
    type: 'search_console_retention', priority: 'low', executorMethod: 'executeSearchConsoleRetention',
    enabledEnv: 'SC_ANALYTICS_RETENTION_WORKER_ENABLED', runtimeNamespaces: Object.freeze(['staging']),
    timezone: 'Europe/Madrid', usesIntegrationLease: false, reportedFailureRetryable: false, maxAttempts: 1, attachJobRequestId: true,
  }),
  webSync: Object.freeze({ type: 'web_recent', priority: 'normal', executorMethod: 'executeWebSync' }),
  webBackfill: Object.freeze({ type: 'web_backfill', priority: 'low', executorMethod: 'executeWebBackfill' }),
  analyticsSync: Object.freeze({ type: 'analytics_recent', priority: 'normal', executorMethod: 'executeAnalyticsSync' }),
  analyticsBackfill: Object.freeze({ type: 'analytics_backfill', priority: 'low', executorMethod: 'executeAnalyticsBackfill' }),
  businessProfileSync: Object.freeze({ type: 'business_profile_recent', priority: 'normal', executorMethod: 'executeBusinessProfileSync' }),
  businessProfileReviewsSync: Object.freeze({
    type: 'business_profile_reviews_recent',
    priority: 'normal',
    executorMethod: 'executeBusinessProfileReviewsSync',
  }),
  businessProfileBackfill: Object.freeze({
    type: 'business_profile_backfill',
    priority: 'low',
    executorMethod: 'executeBusinessProfileBackfill',
  }),
  marketingReportsCacheRefresh: Object.freeze({
    type: 'marketing_reports_cache_refresh',
    priority: 'low',
    executorMethod: 'executeMarketingReportsCacheRefresh',
  }),
  competitionSync: Object.freeze({
    type: 'competition_refresh',
    priority: 'low',
    executorMethod: 'executeCompetitionSync',
    attachJobRequestId: true,
    // Solo el disparo periódico/manual del job global debe pedir BigQuery.
    // Los competition_refresh creados al añadir un competidor conservan el
    // fast-path puntual y no deben heredar este modo desde el ejecutor.
    scheduledPayloadDefaults: Object.freeze({ googleTransparencyMode: 'official_global' }),
  }),
  webEventsAggregate: Object.freeze({ type: 'web_events_aggregate', priority: 'normal', executorMethod: 'executeWebEventsAggregate' }),
  whatsappTemplatesSync: Object.freeze({
    type: 'whatsapp_templates_sync',
    priority: 'normal',
    executorMethod: 'executeWhatsappTemplatesSync',
  }),
  whatsappTemplateAccountSync: Object.freeze({
    type: 'whatsapp_template_account_sync',
    priority: 'normal',
    executorMethod: 'executeWhatsappTemplateAccountSync',
  }),
  whatsappPaymentQueueRecovery: Object.freeze({
    type: 'whatsapp_payment_queue_recovery',
    priority: 'normal',
    executorMethod: 'executeWhatsappPaymentQueueRecovery',
  }),
  whatsappPhonesSync: Object.freeze({
    type: 'whatsapp_phones_sync',
    priority: 'normal',
    executorMethod: 'executeWhatsappPhonesSync',
  }),
  automationHealthCheck: Object.freeze({
    type: 'automation_health_check',
    priority: 'low',
    executorMethod: 'executeAutomationHealthCheck',
    reportedFailureRetryable: false,
  }),
  opsGlobalDiscovery: Object.freeze({
    type: 'ops_global_discovery',
    priority: 'low',
    executorMethod: 'executeOpsGlobalDiscovery',
    enabledEnv: 'OPS_BRIDGE_ENABLED',
    // Los cinco bridges migran desde el crontab del host, que operaba en UTC.
    // Mantener su zona evita desplazar ejecuciones durante el cutover o por DST.
    timezone: 'UTC',
  }),
  opsSummary: Object.freeze({
    type: 'ops_summary',
    priority: 'low',
    executorMethod: 'executeOpsSummary',
    enabledEnv: 'OPS_BRIDGE_ENABLED',
    timezone: 'UTC',
  }),
  opsGoogleBusinessProfileDaily: Object.freeze({
    type: 'ops_google_business_profile_daily',
    priority: 'low',
    executorMethod: 'executeOpsGoogleBusinessProfile',
    enabledEnv: 'OPS_BRIDGE_ENABLED',
    payloadDefaults: Object.freeze({ onlyRequested: false }),
    timezone: 'UTC',
  }),
  opsSearchConsoleDaily: Object.freeze({
    type: 'ops_search_console_daily',
    priority: 'low',
    executorMethod: 'executeOpsSearchConsole',
    enabledEnv: 'OPS_BRIDGE_ENABLED',
    timezone: 'UTC',
  }),
  opsGoogleBusinessProfileRequested: Object.freeze({
    type: 'ops_google_business_profile_requested',
    priority: 'low',
    executorMethod: 'executeOpsGoogleBusinessProfile',
    enabledEnv: 'OPS_BRIDGE_ENABLED',
    payloadDefaults: Object.freeze({ onlyRequested: true }),
    timezone: 'UTC',
  }),
});

const getScheduledJobDefinition = (jobName) => SCHEDULED_JOB_DEFINITIONS[jobName] || null;

// Integraciones dirigidas que se crean a demanda pero comparten los mismos
// clientes, límites y flags mutables que los barridos periódicos.
const TARGETED_INTEGRATION_JOB_TYPES = Object.freeze([
  'meta_ads_backfill_for_sites',
  'web_backfill_for_sites',
  'analytics_backfill_properties',
  'business_profile_backfill_locations',
  'marketing_competition_heatmap_refresh',
  'marketing_ai_visibility_run',
  // Explicit, user-triggered AI drafts. Provider calls share the serialized
  // background lane and never publish the generated content automatically.
  'web_content_generation',
  // Mutates Google conversion goals. It must share the serialized provider
  // lane and distributed lease with sync/backfill jobs.
  'guided_campaign_goal_policy_apply',
  // Existing-account adjustments share the provider lane; their own mandate and gates remain mandatory.
  'campaign_workspace_optimization_apply',
  'campaign_workspace_optimization_check',
  'campaign_workspace_optimization_evaluate',
  'campaign_workspace_destination_check',
  'campaign_workspace_google_first_check',
  'campaign_workspace_meta_first_check',
  // Provider destination mutations and their compensating rollback must use
  // the same distributed integration lease as Google Ads sync/mutations.
  'marketing_campaign.destination_apply.v1',
  'marketing_campaign.destination_rollback.v1',
  // Piloto creates and compensates Google Search resources in one serialized
  // provider lane. The execution service still denies both while its explicit
  // environment feature flag is off.
  'managed_campaign.google_search_create.v1',
  'managed_campaign.google_search_activate.v1',
  'managed_campaign.google_search_rollback.v1',
  'whatsapp_template_sync_delayed',
  'campaign_google_leads_sync',
  'campaign_web_signal',
]);

const BACKGROUND_INTEGRATION_JOB_TYPES = Object.freeze([
  ...Object.values(SCHEDULED_JOB_DEFINITIONS)
    .filter((definition) => definition.usesIntegrationLease !== false)
    .map((definition) => definition.type),
  ...TARGETED_INTEGRATION_JOB_TYPES,
]);

module.exports = {
  SCHEDULED_JOB_DEFINITIONS,
  TARGETED_INTEGRATION_JOB_TYPES,
  BACKGROUND_INTEGRATION_JOB_TYPES,
  getScheduledJobDefinition,
};

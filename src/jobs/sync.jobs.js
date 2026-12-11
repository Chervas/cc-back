/**
 * Sistema de Jobs Cron para Sincronización de Métricas de Redes Sociales
 * ClinicaClick - Versión con Configuraciones .ENV
 * 
 * Este archivo contiene la implementación de jobs automatizados para:
 * - Sincronización diaria de métricas de Meta (Facebook/Instagram)
 * - Validación periódica de tokens de acceso
 * - Limpieza de datos antiguos
 * - Verificación de salud del sistema
 * 
 * @author Manus AI
 * @version 1.0.0 - ENV CONFIG
 * @date 2025-07-27
 */

const cron = require('node-cron');
const scAdmission = require('../lib/searchConsoleIngestionAdmission').application;
const axios = require('axios');
const crypto = require('crypto');
const metaAdsContinuation = require('../lib/metaAdsSyncContinuation');
const SYNC_PROVIDER_HTTP_TIMEOUT_MS = Math.max(
  1000,
  Number(process.env.SYNC_PROVIDER_HTTP_TIMEOUT_MS || 30000) || 30000
);
// Los jobs de integración comparten un carril secuencial. Un socket sin
// límite bloquearía todos los proveedores. La instancia es local para no
// alterar el timeout de otros controladores del backend.
const syncHttp = axios.create({ timeout: SYNC_PROVIDER_HTTP_TIMEOUT_MS });
const { Op, fn, col } = require('sequelize');
// Unificar lógica: reutilizar las funciones del controlador
const { 
  syncAdAccountMetrics,
  syncFacebookPageMetrics: controllerSyncFacebookPageMetrics,
  syncInstagramMetrics: controllerSyncInstagramMetrics
} = require('../controllers/metasync.controller');
const META_API_BASE_URL = process.env.META_API_BASE_URL || 'https://graph.facebook.com/v23.0';
const url = `${META_API_BASE_URL}/...`;
const { metaGet } = require('../lib/metaClient');
const { buildClinicMatcher } = require('../lib/clinicAttribution');
const { googleAdsRequest, getGoogleAdsUsageStatus, resumeGoogleAdsUsage, ensureGoogleAdsConfig, normalizeCustomerId, formatCustomerId } = require('../lib/googleAdsClient');
const { ensureGoogleConnectionAccessToken: ensureGoogleAdsConnectionAccessToken } = require('../services/googleAdsScopedRuntime.service');
const {
  buildCampaignLevelMetricsQuery,
  prepareCampaignLevelFallbackRows,
  shouldMarkGoogleAdsAccountSynced,
  selectGoogleAdsSyncAccounts,
  googleAdsSyncWindow,
  finishGoogleAdsSync,
  updateGoogleAdsSyncMetadata,
} = require('../lib/googleAdsSyncHelpers');
const {
  buildGoogleDestinationDetections,
} = require('../lib/googleAdsCampaignMeasurementDiagnosis');
const { saveObservedGoogleDestination } = require('../services/campaignWorkspaceGoogleDestination.service');
const googleAdCache = require('../services/googleAdCache.service');
const googleCampaignMetricsCache = require('../services/googleCampaignMetricsCache.service');
const { googleAdsSearchRows } = require('../lib/googleAdsSearchRows');
const { guardGoogleAdsLegacyRequest } = require('../services/googleAdsLegacyConnection.service');
const googleAdsBroker = require('../services/googleAdsBroker.service');
const notificationService = require('../services/notifications.service');
const { enqueueSyncForAllWabas } = require('../services/whatsappTemplates.service');
const { enqueueSyncPhonesForAllWabas } = require('../services/whatsappPhones.service');
const marketingCompetitionService = require('../services/marketingCompetition.service');
const marketingAiVisibilityService = require('../services/marketingAiVisibility.service');
const marketingReportOverviewCacheService = require('../services/marketingReportOverviewCache.service');
const webEventsService = require('../services/webEvents.service');
const webContentMediaService = require('../services/webContentMedia.service');
const webContentGenerationService = require('../services/webContentGeneration.service');
const webDomainsService = require('../services/webDomains.service');
const webPublicationHealthMonitorService = require('../services/webPublicationHealthMonitor.service');
const googleReviewMatchService = require('../services/googleReviewMatch.service');
const businessProfileBroker = require('../services/businessProfileBroker.service');
const businessProfileCache = require('../services/businessProfileCache.service');
const { profileBinding, profileUnavailable, detailsUnavailable } = require('../lib/businessProfileSyncAvailability');
const googleLegacyCredentials = require('../services/googleLegacyCredentials.service');
const searchConsoleBroker = require('../services/searchConsoleBroker.service');
const scIngest = require('../lib/searchConsoleIngest');
const analyticsBroker = require('../services/analyticsBroker.service');
const jobRequestsService = require('../services/jobRequests.service');
const systemNotificationsService = require('../services/systemNotifications.service');
const {
  SCHEDULED_JOB_DEFINITIONS,
  getScheduledJobDefinition,
} = require('../config/scheduledJobCatalog');
const { reconcileGoogleDataManagerDiagnostics } = require('../services/googleDataManagerDiagnostics.service');
const {
  resolveGoogleDataManagerDiagnosticsCadence,
} = require('../services/googleDataManagerDiagnosticsCadence.service');
const {
  reconcileEnhancedConversionsInternalActivation,
  reconcileEnhancedConversionAccountRollouts,
  reconcileVisitorChoicePersonalizationCapabilities,
  reconcileVerifiedConnectOnlyStrategyActivationReadiness,
} = require('../controllers/campaignOnboarding.controller');
const {
  executePersistedGoalPolicyAudit,
} = require('../services/googleAdsClinicaclickGoalPolicy.service');
const {
  evaluateDuePolicies: evaluateDueCampaignOptimizationPolicies,
} = require('../services/campaignOptimizationEvaluation.service');
const { runPm2LogRetention } = require('../services/pm2LogRetention.service');
const { runOpsBridge } = require('../services/opsBridgeRunner.service');

const GOOGLE_BUSINESS_PERFORMANCE_API = 'https://businessprofileperformance.googleapis.com/v1';
const GOOGLE_MY_BUSINESS_API = 'https://mybusiness.googleapis.com/v4';
const GOOGLE_BUSINESS_INFORMATION_API = 'https://mybusinessbusinessinformation.googleapis.com/v1';
const GOOGLE_BUSINESS_VERIFICATIONS_API = 'https://mybusinessverifications.googleapis.com/v1';
const GOOGLE_BUSINESS_LOCATION_READ_MASK = [
  'name',
  'title',
  'storeCode',
  'phoneNumbers',
  'categories',
  'storefrontAddress',
  'latlng',
  'websiteUri',
  'metadata',
  'openInfo',
  'regularHours',
  'specialHours',
  'moreHours',
  'serviceArea',
  'serviceItems',
  'labels'
].join(',');
const GOOGLE_BUSINESS_DAILY_METRICS = [
  'BUSINESS_IMPRESSIONS_DESKTOP_MAPS',
  'BUSINESS_IMPRESSIONS_DESKTOP_SEARCH',
  'BUSINESS_IMPRESSIONS_MOBILE_MAPS',
  'BUSINESS_IMPRESSIONS_MOBILE_SEARCH',
  'BUSINESS_DIRECTION_REQUESTS',
  'CALL_CLICKS',
  'WEBSITE_CLICKS',
  'BUSINESS_CONVERSATIONS',
  'BUSINESS_BOOKINGS'
];

function googleBusinessMetricPointValue(point = {}) {
  const raw = point?.value && typeof point.value === 'object'
    ? point.value.value
    : point?.value;
  if (raw === null || raw === undefined || raw === '') return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

// Importar modelos
const {
  ClinicMetaAsset,
  ClinicAnalyticsProperty,
  ClinicBusinessLocation,
  SocialStatsDaily,
  SocialPosts,
  SocialPostStatDaily,
  SyncLog,
  TokenValidations,
  MetaConnection,
  SocialAdsEntity,
  SocialAdsInsightsDaily,
  GoogleConnection,
  ClinicGoogleAdsAccount,
  GoogleAdsInsightsDaily,
  ExternalCampaignInventory,
  ExternalCampaignAssignment,
  Clinica,
  GrupoClinica,
  WebGaDaily,
  WebGaDimensionDaily,
  WebScQueryDaily,
  BusinessProfileDailyMetric,
  BusinessProfileReview,
  BusinessProfilePost,
  AdAttributionIssue,
  FlowExecutionV2,
  FlowExecutionLogV2,
  AutomationFlowTemplateV2,
  JobRequest,
  sequelize
} = require('../../models');

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DEFAULT_SEARCH_CONSOLE_BULK_CHUNK_SIZE = 500;

function reviewedCampaignAssignmentDirective(assignment) {
  if (!assignment) return null;
  if (assignment.status === 'archived') {
    return {
      tombstoned: true,
      clinicaId: null,
      source: 'reviewed_campaign_archived',
      matchValue: null,
    };
  }
  const clinicaId = Number.parseInt(String(assignment.clinica_id || ''), 10);
  if (assignment.status === 'active' && Number.isInteger(clinicaId) && clinicaId > 0) {
    return {
      tombstoned: false,
      clinicaId,
      source: 'reviewed_campaign',
      matchValue: assignment.match_kind || 'manual',
    };
  }
  return null;
}

function resolveSearchConsoleBulkChunkSize() {
  const configured = Number(process.env.SEARCH_CONSOLE_BULK_CHUNK_SIZE || 0);
  return Number.isInteger(configured) && configured > 0
    ? configured
    : DEFAULT_SEARCH_CONSOLE_BULK_CHUNK_SIZE;
}

function parseDateInput(value, label) {
  if (!value) {
    return null;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  date.setUTCHours(0, 0, 0, 0);
  return date;
}

const cleanGoogleAccessToken = (value) => String(value || '').trim();

async function ensureGoogleConnectionAccessToken(connection, options = {}) {
  if (!connection) throw new Error('GoogleConnection no encontrada');
  const credentials = options.credentials || googleLegacyCredentials;
  await credentials.assert(connection);

  const nowMs = Number(options.nowMs ?? Date.now());
  const httpClient = options.httpClient || syncHttp;
  const env = options.env || process.env;
  let accessToken = cleanGoogleAccessToken(connection.accessToken);
  const expiresAtMs = connection.expiresAt
    ? new Date(connection.expiresAt).getTime()
    : Number.NaN;
  const hasUsableExpiry = Number.isFinite(expiresAtMs) && expiresAtMs > 0;
  const mustRefresh = !accessToken
    || !hasUsableExpiry
    || expiresAtMs < nowMs + 60000;

  if (mustRefresh) {
    const refreshToken = cleanGoogleAccessToken(connection.refreshToken);
    if (!refreshToken) {
      throw new Error('La conexión de Google necesita renovarse pero no tiene refreshToken');
    }
    const clientId = cleanGoogleAccessToken(env.GOOGLE_CLIENT_ID);
    const clientSecret = cleanGoogleAccessToken(env.GOOGLE_CLIENT_SECRET);
    if (!clientId || !clientSecret) {
      throw new Error('Faltan GOOGLE_CLIENT_ID o GOOGLE_CLIENT_SECRET para renovar la conexión de Google');
    }

    const params = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'refresh_token',
      refresh_token: refreshToken
    });
    const response = await credentials.request(connection, () => httpClient.post(
      'https://oauth2.googleapis.com/token',
      params.toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    ));
    accessToken = cleanGoogleAccessToken(response.data?.access_token);
    if (!accessToken) {
      throw new Error('Google OAuth no devolvió un access_token válido al renovar la conexión');
    }
    const parsedExpiresIn = Number(response.data?.expires_in);
    const expiresIn = Number.isFinite(parsedExpiresIn) && parsedExpiresIn > 0
      ? parsedExpiresIn
      : 3600;
    await credentials.saveRefresh(connection, {
      accessToken,
      expiresAt: new Date(nowMs + expiresIn * 1000)
    });
  }

  accessToken = cleanGoogleAccessToken(accessToken);
  if (!accessToken) {
    throw new Error('La conexión de Google no dispone de un access_token válido');
  }
  await credentials.assert(connection);
  return accessToken;
}

function countBusinessProfileFailedLocations(report = {}) {
  const locationKeys = new Set();
  let jobLevelFailures = 0;
  for (const [index, entry] of (Array.isArray(report.errors) ? report.errors : []).entries()) {
    const locationId = String(entry?.locationId || '').trim();
    const clinicId = String(entry?.clinicaId || '').trim();
    if (locationId || clinicId) {
      locationKeys.add(`${clinicId}:${locationId}`);
    } else {
      jobLevelFailures += 1;
      locationKeys.add(`job:${index}`);
    }
  }
  return {
    failedLocations: locationKeys.size,
    jobLevelFailures
  };
}

function buildBusinessProfileRetryResult({ label, report, syncLogId, fallbackMessage = null }) {
  const { failedLocations, jobLevelFailures } = countBusinessProfileFailedLocations(report);
  report.failedLocations = failedLocations;
  const totalLocations = Number(report.locations || 0);
  const errorMessage = fallbackMessage || (
    jobLevelFailures > 0 && failedLocations === jobLevelFailures
      ? `${label}: fallo técnico antes de completar la sincronización`
      : `${label}: ${failedLocations} de ${totalLocations} ubicaciones terminaron con errores`
  );
  return {
    status: 'failed',
    retryable: report.errors.some(error => error.requiresConnection !== true),
    error_message: errorMessage,
    processed: Number(report.processed || 0),
    report,
    syncLogId: syncLogId || null
  };
}

function ensureAscending(start, end) {
  if (start && end && start.getTime() > end.getTime()) {
    return [end, start];
  }
  return [start, end];
}

function diffInDaysInclusive(start, end) {
  if (!start || !end) {
    return null;
  }
  return Math.floor((end.getTime() - start.getTime()) / MS_PER_DAY) + 1;
}

function parseGoogleReasons(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter(Boolean).map((value) => String(value));
  return [String(raw)];
}

function evaluateGooglePublishingIssue(campaign) {
  const campaignStatus = String(campaign?.status || '').trim().toUpperCase();
  // Una campaña pausada por decisión del anunciante no es una incidencia de
  // publicación de la cuenta. Solo diagnosticamos campañas que deberían servir.
  if (campaignStatus && campaignStatus !== 'ENABLED') return null;
  const servingStatus = String(campaign?.servingStatus || campaign?.serving_status || '').trim().toUpperCase();
  const primaryStatus = String(campaign?.primaryStatus || campaign?.primary_status || '').trim().toUpperCase();
  const reasons = parseGoogleReasons(campaign?.primaryStatusReasons || campaign?.primary_status_reasons || null)
    .map((value) => value.toUpperCase());

  if (reasons.some((value) => value.includes('BILLING') || value.includes('PAYMENT'))) {
    return {
      priority: 100,
      status: 'Saldo pendiente o problema de facturación',
      reason: 'Google Ads indica que la campaña no se está publicando por un bloqueo de billing o pago pendiente.',
      reasons,
    };
  }

  if (['SUSPENDED', 'ENDED', 'DISABLED'].includes(servingStatus) || primaryStatus === 'NOT_ELIGIBLE') {
    return {
      priority: 50,
      status: primaryStatus || servingStatus || 'No publicando',
      reason: reasons.length ? reasons.join(', ') : 'La campaña no está publicando actualmente.',
      reasons,
    };
  }

  return null;
}

class MetaSyncJobs {
  constructor() {
    this.jobs = new Map();
    this.isInitialized = false;
    this.isRunning = false;
    this.isGatewayRuntime = String(process.env.RUNTIME_ROLE || '').trim().toLowerCase() === 'gateway';
    
    this._webBackfillMode = false;
    this._analyticsBackfillMode = false;
    this._localBackfillMode = false;
    this._groupAssignmentCache = new Map();
    
    // Descripciones por job (usadas por el monitor/UX)
    this.jobDescriptions = {
      googleAdsEnrollment: 'Concilia altas Google Ads ya solicitadas y sus cancelaciones; conserva las cuentas actuales hasta guardar la asignación.',
      platformAuditDelivery: 'Entrega eventos de auditoría pendientes y conserva las confirmaciones externas verificadas.',
      businessProfileRevocations: 'Confirma revocaciones de accesos a fichas Google ya solicitadas; no consulta al proveedor ni envía mensajes.',
      metaMarketingRevocations: 'Confirma bloqueos Meta Ads/páginas/Instagram ya solicitados; no llama al proveedor ni afecta WhatsApp.',
      metaMarketingOAuth: 'Concilia candidatos OAuth Meta y cancelaciones aceptadas, sin recanjear códigos ni activar activos.',
      metaMarketingEnrollment: 'Concilia selecciones Meta confirmadas y retiradas mediante su diario, sin reactivar campañas ni repetir activaciones inciertas.',
      metaMarketingBusiness: 'Concilia la autorización empresarial y la transferencia confirmada de sus mismos activos.',
      metaMarketingCredentialMaintenance: 'Mantiene credenciales empresariales antes de su vencimiento con versiones y reintentos limitados.',
      metaMarketingCredentialRenewal: 'Concilia renovaciones de credenciales solicitadas por el usuario, sin cambiar activos ni repetir códigos OAuth.',
      googleAdsRevocations: 'Confirma bloqueos Ads solicitados mediante el broker; no llama a Google ni modifica campañas.',
      googlePropertyRevocations: 'Confirma bloqueos SC/GA ya solicitados mediante el broker; no llama a Google ni envía conversiones.',
      googleFirstAdmissionRecovery: 'Concilia una primera autorización de Analytics sin repetir su activación.',
      googleOAuthReconciliation: 'Concilia reautorizaciones Google solicitadas y confirma su activación mediante el broker.',
      authSessionExpiry: 'Registra las expiraciones observadas de sesiones persistentes; no elimina evidencias.',
      platformAuditReconciliation: 'Comprueba entregas de auditoría dudosas mediante el lector separado.',
      platformAuditMonitor: 'Comprueba la entrega de auditoría y guarda avisos para los administradores técnicos.',
      metricsSync: 'Sincroniza orgánico (Facebook/Instagram): seguidores, posts y agregados diarios por asset.',
      adsSync: 'Sincroniza Ads (Marketing API) con ventana reciente: entidades, insights diarios y actions.',
      adsSyncMidday: 'Refrescado parcial de Ads al mediodía para capturar datos en curso (48 h).',
      adsBackfill: 'Backfill semanal de Ads con ventana extendida para consolidar atribución y cierres.',
      googleAdsSync: 'Actualiza cada noche la caché de Google Ads para el periodo actual y su comparativa (al menos 60 días por defecto), una vez por cuenta compartida. Concilia campañas y grupos antes de reemplazar métricas, conserva la atribución revisada y registra fallos parciales. No modifica anuncios ni conversiones.',
      googleNativeLeadSync: 'Recupera por API los formularios nativos de Google de las cuentas seleccionadas cada cinco minutos, con siete días de solapamiento y deduplicación. No modifica webhooks, anuncios ni conversiones; no depende de la caché nocturna de informes.',
      googleAdsBackfill: 'Backfill de Google Ads para nuevas cuentas o rangos extendidos.',
      googleDataManagerDiagnostics: 'Concilia Data Manager, la capacidad visitor_choice de todas las webs y el gate interno de Conversiones mejoradas.',
      googleConversionGoalPolicyAudit: 'Audita sin autoreparar la medición de Mide y entiende y la policy de goals/campañas opt-in de ClinicaClick.',
      campaignOptimizationEvaluation: 'Evalúa diariamente las políticas persistidas y, en Mejora, encola las transiciones ya autorizadas para que un worker separado las aplique con preflight y readback.',
      campaignWorkspaceOptimizationRecovery: 'Recupera intentos de Optimiza cada quince minutos. Los cambios ya reservados solo se vuelven a consultar, nunca a enviar. Reintentos acotados, permisos actuales y revisión manual de resultados inciertos; no modifica la recepción de formularios.',
      campaignWorkspaceOptimizationEvaluation: 'Evalúa cada noche las acciones expresamente autorizadas en Optimiza. Pausas: dos periodos de 14 días con muestra suficiente y CPL doble frente a otro anuncio activo del grupo. Puja CPC/bid cap: reduce 5 % si el CPL sube 50 %. Presupuesto diario: baja 5 % si CPL sube 50 % o sube 5 % si CPL baja 25 % y utiliza al menos 90 % del presupuesto; siempre con previsión mensual conjunta dentro del límite. Puja/presupuesto exigen muestra suficiente y 14 días sin otros ajustes. No modifica CPA/ROAS sin evidencia propia ni crea anuncios, señales o cobros. Gates cerrados; permisos rechazados requieren comprobación explícita.',
      campaignWorkspaceDestinationRefresh: 'Actualiza cada noche los destinos y formularios de las campañas seleccionadas. También reanuda las comprobaciones de envío en Google y Meta con los permisos vigentes.',
      webDomainReconciliation: 'Revalida DNS, alta SaaS y TLS de dominios web pendientes; los dominios listos se revisan a diario.',
      webPublicationHealthMonitor: 'Comprueba por lotes que cada publicación activa sigue sirviendo por HTTPS el marcador exacto de su artefacto, sin autoreparar.',
      campaignDestinationDriftAudit: 'Relee diariamente los destinos activos aprobados y avisa si Google Ads ya no apunta a la landing esperada, sin autoreparar.',
      webSync: 'Sincroniza Search Console (serie diaria) y PSI reciente para clínicas mapeadas.',
      webBackfill: 'Backfill histórico de Search Console (12–16 meses) para cache y rapidez.',
      analyticsSync: 'Sincroniza métricas de Google Analytics 4 (sesiones, usuarios, fuentes, audiencias).',
      analyticsBackfill: 'Backfill extendido de Analytics para nuevos mapeos o reprocesos.',
      businessProfileSync: 'Sincroniza Perfil de Empresa Google: rendimiento local, reseñas y publicaciones.',
      businessProfileReviewsSync: 'Refresca solo reseñas recientes de Perfil de Empresa Google y lanza conciliación con campañas.',
      businessProfileBackfill: 'Backfill de Perfil de Empresa Google para nuevas fichas o reprocesos.',
      marketingReportsCacheRefresh: 'Materializa cada noche los snapshots persistentes de Mi clínica para que los reloads sirvan caché backend fresca durante 24 h. Excluye el mapa local, que conserva refresco semanal y bajo demanda al entrar en Competencia.',
      competitionSync: 'Actualiza semanalmente los competidores introducidos manualmente y sus anuncios públicos; el descubrimiento y ranking local solo se ejecutan si existe un proveedor con licencia y los gates contractuales están activos.',
      webEventsAggregate: 'Agrega WebEvents propios en tablas diarias para informes sin recalcular desde el front.',
      whatsappTemplatesSync: 'Sincroniza estados de plantillas WhatsApp para todos los WABA activos.',
      whatsappTemplateAccountSync: 'Concilia cambios de estado de plantillas recibidos de Meta sin procesar mensajes de pacientes.',
      whatsappPaymentQueueRecovery: 'Reanuda las colas pausadas por pago tras una confirmación del mismo remitente.',
      whatsappPhonesSync: 'Sincroniza números WhatsApp (existencia/estado) para evitar datos desactualizados.',
      automationHealthCheck: 'Barrido funcional de automatizaciones críticas: flujos fallidos, jobs vencidos y ejecuciones atascadas.',
      opsGlobalDiscovery: 'Descubre y actualiza en OPS las cuentas y campañas accesibles de Google Ads y Meta.',
      opsSummary: 'Publica en OPS el resumen operativo de clientes, campañas, social, local y web.',
      opsGoogleBusinessProfileDaily: 'Publica diariamente en OPS fichas, reseñas y publicaciones de Perfil de Empresa.',
      opsSearchConsoleDaily: 'Publica diariamente en OPS las métricas recientes de Search Console.',
      opsGoogleBusinessProfileRequested: 'Atiende en OPS las sincronizaciones de Perfil de Empresa solicitadas por un operador.',
      tokenValidation: 'Valida tokens (usuario/página) y registra estado/errores recientes.',
      dataCleanup: 'Limpia registros antiguos según retenciones configuradas (logs, validaciones, métricas).',
      pm2LogRetention: 'Rota los logs PM2 activos y elimina ficheros técnicos que superan la retención configurada.',
      healthCheck: 'Comprueba salud de BD, disponibilidad de Meta API y actividad reciente.',
      systemNotificationCheck: 'Evalúa alertas operativas y encola sus canales configurados mediante JobRequests durables.'
    };

    // Configuración desde variables de entorno
    this.config = {
      schedules: {
        googleAdsEnrollment: '* * * * *',
        platformAuditDelivery: '* * * * *',
        businessProfileRevocations: '* * * * *',
        metaMarketingRevocations: '* * * * *',
        metaMarketingOAuth: '* * * * *',
        metaMarketingEnrollment: '* * * * *',
        metaMarketingBusiness: '* * * * *',
        metaMarketingCredentialMaintenance: '* * * * *',
        metaMarketingCredentialRenewal: '* * * * *',
        googleAdsRevocations: '* * * * *',
        googlePropertyRevocations: '* * * * *',
        googleFirstAdmissionRecovery: '* * * * *',
        googleOAuthReconciliation: '* * * * *',
        authSessionExpiry: '*/5 * * * *',
        platformAuditReconciliation: '*/5 * * * *',
        platformAuditMonitor: '*/5 * * * *',
        awsInfrastructureCosts: '40 3 * * *',
        infrastructureNotifications: '* * * * *',
        searchConsoleRetention: '10 3 1 * *',
        metricsSync: process.env.JOBS_METRICS_SCHEDULE || '0 2 * * *',
        tokenValidation: process.env.JOBS_TOKEN_VALIDATION_SCHEDULE || '0 */6 * * *',
        dataCleanup: process.env.JOBS_CLEANUP_SCHEDULE || '0 3 * * 0',
        pm2LogRetention: process.env.JOBS_PM2_LOG_RETENTION_SCHEDULE || '17 3 * * *',
        healthCheck: process.env.JOBS_HEALTH_CHECK_SCHEDULE || '0 * * * *',
        systemNotificationCheck: process.env.JOBS_SYSTEM_NOTIFICATION_CHECK_SCHEDULE || '*/5 * * * *',
        adsSync: process.env.JOBS_ADS_SCHEDULE || '30 0 * * *',
        adsSyncMidday: process.env.JOBS_ADS_MIDDAY_SCHEDULE || '0 12 * * *',
        adsBackfill: process.env.JOBS_ADS_BACKFILL_SCHEDULE || '0 4 * * 0',
        googleAdsSync: process.env.JOBS_GOOGLE_ADS_SCHEDULE || '20 0 * * *',
        googleNativeLeadSync: process.env.JOBS_GOOGLE_NATIVE_LEADS_SCHEDULE || '*/5 * * * *',
        googleAdsBackfill: process.env.JOBS_GOOGLE_ADS_BACKFILL_SCHEDULE || '30 5 * * 0',
        googleDataManagerDiagnostics: process.env.JOBS_GOOGLE_DATA_MANAGER_DIAGNOSTICS_SCHEDULE || '*/30 * * * *',
        googleConversionGoalPolicyAudit: process.env.JOBS_GOOGLE_CONVERSION_GOAL_POLICY_AUDIT_SCHEDULE || '17 2 * * *',
        campaignOptimizationEvaluation: process.env.JOBS_CAMPAIGN_OPTIMIZATION_EVALUATION_SCHEDULE || '35 2 * * *',
        campaignWorkspaceOptimizationRecovery: process.env.JOBS_CAMPAIGN_WORKSPACE_OPTIMIZATION_RECOVERY_SCHEDULE || '*/15 * * * *',
        campaignWorkspaceOptimizationEvaluation: process.env.JOBS_CAMPAIGN_WORKSPACE_OPTIMIZATION_EVALUATION_SCHEDULE || '45 3 * * *',
        campaignWorkspaceDestinationRefresh: process.env.JOBS_CAMPAIGN_WORKSPACE_DESTINATIONS_SCHEDULE || '15 3 * * *',
        webDomainReconciliation: process.env.JOBS_MARKETING_WEB_DOMAIN_RECONCILIATION_SCHEDULE || '7,22,37,52 * * * *',
        webPublicationHealthMonitor: process.env.JOBS_MARKETING_WEB_PUBLICATION_HEALTH_SCHEDULE || '11 * * * *',
        campaignDestinationDriftAudit: process.env.JOBS_CAMPAIGN_DESTINATION_DRIFT_AUDIT_SCHEDULE || '5 3 * * *',
        webSync: process.env.JOBS_WEB_SCHEDULE || '15 4 * * *',
        webBackfill: process.env.JOBS_WEB_BACKFILL_SCHEDULE || '30 4 * * 0',
        analyticsSync: process.env.JOBS_ANALYTICS_SCHEDULE || '45 4 * * *',
        analyticsBackfill: process.env.JOBS_ANALYTICS_BACKFILL_SCHEDULE || '0 5 * * 0',
        businessProfileSync: process.env.JOBS_BUSINESS_PROFILE_SCHEDULE || '10 5 * * *',
        businessProfileReviewsSync: process.env.JOBS_BUSINESS_PROFILE_REVIEWS_SCHEDULE || '*/15 * * * *',
        businessProfileBackfill: process.env.JOBS_BUSINESS_PROFILE_BACKFILL_SCHEDULE || '20 5 * * 0',
        marketingReportsCacheRefresh: process.env.JOBS_MARKETING_REPORTS_CACHE_SCHEDULE || '30 6 * * *',
        competitionSync: process.env.JOBS_COMPETITION_SCHEDULE || '0 6 * * 1',
        webEventsAggregate: process.env.JOBS_WEB_EVENTS_AGGREGATE_SCHEDULE || '*/15 * * * *',
        whatsappTemplatesSync: process.env.JOBS_WHATSAPP_TEMPLATES_SCHEDULE || '*/20 * * * *',
        whatsappTemplateAccountSync: process.env.JOBS_WHATSAPP_TEMPLATE_ACCOUNT_SCHEDULE || '*/2 * * * *',
        whatsappPaymentQueueRecovery: '*/5 * * * *',
        whatsappPhonesSync: process.env.JOBS_WHATSAPP_PHONES_SCHEDULE || '0 * * * *',
        automationHealthCheck: process.env.JOBS_AUTOMATION_HEALTH_CHECK_SCHEDULE || '0 10,16 * * *',
        opsGlobalDiscovery: process.env.JOBS_OPS_GLOBAL_DISCOVERY_SCHEDULE || '17 */4 * * *',
        opsSummary: process.env.JOBS_OPS_SUMMARY_SCHEDULE || '31 */6 * * *',
        opsGoogleBusinessProfileDaily: process.env.JOBS_OPS_GBP_DAILY_SCHEDULE || '43 6 * * *',
        opsSearchConsoleDaily: process.env.JOBS_OPS_SEARCH_CONSOLE_SCHEDULE || '12 7 * * *',
        opsGoogleBusinessProfileRequested: process.env.JOBS_OPS_GBP_REQUESTED_SCHEDULE || '18,48 * * * *'
      },
      timezone: process.env.JOBS_TIMEZONE || 'Europe/Madrid',
      autoStart: process.env.JOBS_AUTO_START === 'true',
      ads: {
        initialDays: parseInt(process.env.ADS_SYNC_INITIAL_DAYS || '30', 10),
        recentDays: parseInt(process.env.ADS_SYNC_RECENT_DAYS || '7', 10),
        middayDays: parseInt(process.env.ADS_SYNC_MIDDAY_DAYS || '2', 10),
        backfillDays: parseInt(process.env.ADS_SYNC_BACKFILL_DAYS || '28', 10),
        betweenAccountsSleepMs: parseInt(process.env.ADS_SYNC_BETWEEN_ACCOUNTS_SLEEP_MS || '60000', 10)
      },
      googleAds: {
        initialDays: parseInt(process.env.GOOGLE_ADS_SYNC_INITIAL_DAYS || '30', 10),
        recentDays: parseInt(process.env.GOOGLE_ADS_SYNC_RECENT_DAYS || '7', 10),
        backfillDays: parseInt(process.env.GOOGLE_ADS_BACKFILL_DAYS || '180', 10),
        chunkDays: parseInt(process.env.GOOGLE_ADS_SYNC_CHUNK_DAYS || '7', 10),
        betweenAccountsSleepMs: parseInt(process.env.GOOGLE_ADS_SYNC_BETWEEN_ACCOUNTS_SLEEP_MS || '2000', 10)
      },
      web: {
        recentDays: parseInt(process.env.WEB_SYNC_RECENT_DAYS || '30', 10),
        backfillDays: parseInt(process.env.WEB_BACKFILL_DAYS || '480', 10), // ~16 meses
        betweenClinicsSleepMs: parseInt(process.env.WEB_SYNC_BETWEEN_CLINICS_SLEEP_MS || '0', 10),
        psiEnabled: (process.env.WEB_PSI_ENABLED || 'true') !== 'false',
        psiOnBackfill: (process.env.WEB_PSI_ON_BACKFILL || 'false') === 'true',
        psiMinHoursBetweenRuns: parseInt(process.env.WEB_PSI_MIN_HOURS_BETWEEN_RUNS || '24', 10)
      },
      analytics: {
        recentDays: parseInt(process.env.ANALYTICS_SYNC_RECENT_DAYS || '90', 10),
        backfillDays: parseInt(process.env.ANALYTICS_BACKFILL_DAYS || '540', 10),
        betweenClinicsSleepMs: parseInt(process.env.ANALYTICS_SYNC_BETWEEN_CLINICS_SLEEP_MS || '0', 10),
        batchSize: parseInt(process.env.ANALYTICS_SYNC_BATCH_SIZE || '4', 10)
      },
      local: {
        recentDays: parseInt(process.env.LOCAL_SYNC_RECENT_DAYS || '30', 10),
        backfillDays: parseInt(process.env.LOCAL_BACKFILL_DAYS || '180', 10),
        betweenLocationsSleepMs: parseInt(process.env.LOCAL_SYNC_BETWEEN_LOCATIONS_SLEEP_MS || '250', 10),
        reviewSyncMaxPages: parseInt(process.env.LOCAL_REVIEWS_SYNC_MAX_PAGES || '5', 10)
      },
      dataRetention: {
        syncLogs: parseInt(process.env.JOBS_SYNC_LOGS_RETENTION) || 90,
        tokenValidations: parseInt(process.env.JOBS_TOKEN_VALIDATIONS_RETENTION) || 30,
        socialStats: parseInt(process.env.JOBS_SOCIAL_STATS_RETENTION) || 730,
        pm2Logs: parseInt(process.env.PM2_LOG_RETENTION_DAYS) || 60
      },
      retries: {
        maxAttempts: parseInt(process.env.JOBS_MAX_RETRIES) || 3,
        delayMs: parseInt(process.env.JOBS_RETRY_DELAY) || 5000
      }
    };

    if (!this.isGatewayRuntime) {
      console.log('🔧 Configuración de Jobs cargada desde .env:');
      console.log(`  - Timezone: ${this.config.timezone}`);
      console.log(`  - Auto Start: ${this.config.autoStart}`);
      console.log('  - Horarios:');
      for (const [name, schedule] of Object.entries(this.config.schedules)) {
        console.log(`    ${name}: ${schedule}`);
      }
    }
    this._webBackfillMode = false;
    this._analyticsBackfillMode = false;
  }

  /**
   * Inicializa el sistema de jobs
   */
  async initialize() {
    if (this.isInitialized) {
      console.log('⚠️ Sistema de jobs ya está inicializado');
      return { status: 'already_initialized' };
    }

    try {
      console.log('🚀 Inicializando Sistema de Jobs Cron...');
      
      // node-cron solo dispara la creación durable. Ningún callback periódico
      // ejecuta negocio directamente: todos pasan por JobRequest + scheduler.
      for (const jobName of Object.keys(SCHEDULED_JOB_DEFINITIONS)) {
        const schedule = this.config.schedules[jobName];
        if (!schedule) {
          throw new Error(`Falta schedule para el job periódico '${jobName}'`);
        }
        const timezone = SCHEDULED_JOB_DEFINITIONS[jobName].timezone || this.config.timezone;
        this.registerJob(jobName, schedule, () => this.enqueueScheduledJob(jobName), timezone);
      }

      this.isInitialized = true;
      
      console.log('✅ Sistema de Jobs Cron inicializado correctamente');
      console.log(`📊 Jobs registrados: ${this.jobs.size}`);
      console.log(`🌍 Timezone configurado: ${this.config.timezone}`);
      console.log('\n📅 Próximas ejecuciones programadas:');
      
      for (const [name, schedule] of Object.entries(this.config.schedules)) {
        console.log(`  ${name}: ${schedule}`);
      }

      return {
        status: 'initialized',
        jobsCount: this.jobs.size,
        jobs: Object.fromEntries(this.jobs),
        config: {
          timezone: this.config.timezone,
          autoStart: this.config.autoStart
        }
      };
    } catch (error) {
      console.error('❌ Error al inicializar sistema de jobs:', error);
      throw error;
    }
  }

  /**
   * Registra un job con su programación
   */
  registerJob(name, schedule, handler, timezone = this.config.timezone) {
    const job = cron.schedule(schedule, async () => {
      await this.executeWithRetry(name, handler);
    }, {
      scheduled: false,
      timezone
    });
    // node-cron v4 starts tasks created with schedule() immediately. Keep the
    // explicit lifecycle controlled by start()/stop() so non-leader runtimes do
    // not enqueue duplicated jobs just by registering them.
    if (typeof job.stop === 'function') {
      job.stop();
    }

    this.jobs.set(name, {
      job,
      schedule,
      timezone,
      handler,
      lastExecution: null,
      lastEnqueuedAt: null,
      lastEnqueueAttempt: null,
      lastJobRequestId: null,
      status: 'registered',
      description: this.jobDescriptions[name] || ''
    });

    console.log(`📝 Job '${name}' registrado con programación: ${schedule} (${timezone})`);
  }

  /**
   * Materializa el disparo cron como JobRequest durable.
   *
   * Si el ciclo anterior sigue pending/running/waiting en este mismo runtime,
   * se conserva ese job y no se crea un barrido paralelo.
   */
  async enqueueScheduledJob(jobName, options = {}) {
    const definition = getScheduledJobDefinition(jobName);
    if (!definition) {
      throw new Error(`Job periódico '${jobName}' no definido en el catálogo`);
    }
    if (definition.enabledEnv && process.env[definition.enabledEnv] !== 'true' && !definition.enabledWhen?.(process.env)) {
      return { status: 'disabled', queued: false, job_type: definition.type };
    }
    if (definition.runtimeNamespaces && !definition.runtimeNamespaces.includes(jobRequestsService.getCurrentRuntimeNamespace())) {
      return { status: 'disabled', queued: false, job_type: definition.type };
    }

    if (scAdmission.claimExclusions(require('../../models').sequelize).includes(definition.type)) {
      return { status: 'paused', queued: false, job_type: definition.type, reason: 'search_console_ingestion_paused' };
    }

    const suppliedPayload = options.payload
      && typeof options.payload === 'object'
      && !Array.isArray(options.payload)
      ? options.payload
      : {};
    const payload = {
      ...(definition.payloadDefaults || {}),
      ...(definition.scheduledPayloadDefaults || {}),
      ...suppliedPayload,
    };

    const result = await jobRequestsService.enqueueUniqueJobRequest({
      type: definition.type,
      payload,
      priority: options.priority || definition.priority || 'normal',
      origin: options.origin || `cron:${jobName}`,
      maxAttempts: Number(
        options.maxAttempts
        || definition.maxAttempts
        || this.config.retries.maxAttempts
        || 3
      ),
      nextRunAt: options.nextRunAt || null,
    });

    return {
      status: result.created ? 'enqueued' : 'already_queued',
      queued: result.created,
      already_queued: !result.created,
      job_request_id: result.job.id,
      job_type: definition.type,
      runtime_namespace: result.job.payload?.__runtime_namespace || null,
    };
  }

  /**
   * Inicia todos los jobs
   */
  start() {
    if (!this.isInitialized) {
      throw new Error('Sistema de jobs no está inicializado');
    }

    if (this.isRunning) {
      console.log('⚠️ Los jobs ya están en ejecución');
      return { status: 'already_running' };
    }

    console.log('\n🚀 Iniciando todos los jobs...');
    
    for (const [name, jobData] of this.jobs) {
      jobData.job.start();
      jobData.status = 'running';
      console.log(`▶️ Job '${name}' iniciado`);
    }

    this.isRunning = true;
    console.log('🚀 Todos los jobs han sido iniciados');
    
    return {
      status: 'started',
      jobsCount: this.jobs.size
    };
  }

  /**
   * Inicia solo los cron cuyo ownership pertenece a este runtime.
   */
  startSelected(jobNames = []) {
    if (!this.isInitialized) {
      throw new Error('Sistema de jobs no está inicializado');
    }

    const selected = [...new Set(jobNames.map((name) => String(name || '').trim()).filter(Boolean))];
    const unknown = selected.filter((name) => !this.jobs.has(name));
    if (unknown.length) {
      throw new Error(`Jobs cron desconocidos: ${unknown.join(', ')}`);
    }

    let started = 0;
    for (const name of selected) {
      const jobData = this.jobs.get(name);
      if (jobData.status === 'running') continue;
      jobData.job.start();
      jobData.status = 'running';
      started += 1;
      console.log(`▶️ Job selectivo '${name}' iniciado`);
    }
    this.isRunning = [...this.jobs.values()].some((jobData) => jobData.status === 'running');
    return {
      status: started > 0 ? 'started' : 'already_running',
      jobsCount: selected.length,
      startedJobsCount: started,
      jobs: selected,
    };
  }

  /**
   * Detiene todos los jobs
   */
  stop() {
    if (!this.isRunning) {
      console.log('⚠️ Los jobs no están en ejecución');
      return { status: 'already_stopped' };
    }

    console.log('🛑 Deteniendo todos los jobs...');
    
    for (const [name, jobData] of this.jobs) {
      jobData.job.stop();
      jobData.status = 'stopped';
      console.log(`⏹️ Job '${name}' detenido`);
    }

    this.isRunning = false;
    console.log('🛑 Todos los jobs han sido detenidos');
    
    return {
      status: 'stopped',
      jobsCount: this.jobs.size
    };
  }

  /**
   * Reinicia el sistema de jobs
   */
  restart() {
    console.log('🔄 Reiniciando sistema de jobs...');
    this.stop();
    return this.start();
  }

  /**
   * Ejecuta un job con sistema de reintentos
   */
  async executeWithRetry(jobName, handler) {
    const maxAttempts = this.config.retries.maxAttempts;
    const delay = this.config.retries.delayMs;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        console.log(`🔄 Ejecutando job '${jobName}' (intento ${attempt}/${maxAttempts})`);
        
        const result = await handler();
        
        // El callback cron solo materializa un JobRequest. La finalización real
        // se observa en JobRequests/SyncLogs, no en el monitor de node-cron.
        const jobData = this.jobs.get(jobName);
        if (jobData) {
          if (['webSync','webBackfill'].includes(jobName) && result?.status === 'paused') {
            jobData.lastEnqueueAttempt = new Date(); jobData.status = 'paused'; jobData.lastError = null;
            return result;
          }
          if (result?.job_request_id) {
            jobData.lastEnqueuedAt = new Date();
            jobData.lastJobRequestId = result.job_request_id;
            jobData.status = result.queued ? 'enqueued' : 'already_queued';
          } else {
            jobData.lastExecution = new Date();
            jobData.status = 'completed';
          }
          jobData.lastError = null;
        }

        console.log(
          result?.job_request_id
            ? `📥 Job '${jobName}' ${result.queued ? 'encolado' : 'ya estaba encolado'} (${result.job_request_id})`
            : `✅ Job '${jobName}' completado exitosamente`
        );
        return result;
        
      } catch (error) {
        console.error(`❌ Error en job '${jobName}' (intento ${attempt}/${maxAttempts}):`, error.message);
        
        if (attempt === maxAttempts) {
          // Actualizar estado del job como fallido
          const jobData = this.jobs.get(jobName);
          if (jobData) {
            if (getScheduledJobDefinition(jobName)) {
              jobData.lastEnqueueAttempt = new Date();
            } else {
              jobData.lastExecution = new Date();
            }
            jobData.status = 'failed';
            jobData.lastError = error.message;
          }
          
          throw error;
        }
        
        // Esperar antes del siguiente intento
        await new Promise(resolve => setTimeout(resolve, delay * attempt));
      }
    }
  }

  // =====================
  // Enrichment helpers
  // =====================
  async _updateAdAccountStatus(asset, accessToken) {
    try {
      if (asset.assetType !== 'ad_account') return;
      const accountId = asset.metaAssetId.startsWith('act_') ? asset.metaAssetId : `act_${asset.metaAssetId}`;
      const resp = await metaGet(accountId, {
        // disable_reasons no existe en AdAccount -> provocaba 400 (#100)
        params: { fields: 'account_status,disable_reason,spend_cap,amount_spent' },
        accessToken
      });
      const d = resp.data || {};
      const disable = d.disable_reason ?? null;
      await asset.update({
        ad_account_status: d.account_status ?? null,
        ad_account_disable_reason: disable ?? null,
        ad_account_spend_cap: d.spend_cap ?? null,
        ad_account_amount_spent: d.amount_spent ?? null,
        ad_account_refreshed_at: new Date()
      });
    } catch (e) {
      const st = e?.response?.status;
      const er = e?.response?.data?.error || {};
      console.warn('updateAdAccountStatus error', { status: st, code: er.code, subcode: er.error_subcode, message: er.message, fbtrace_id: er.fbtrace_id });
    }
  }

  async _enrichAdsetDeliveryReasons(asset, accessToken, endDate) {
    try {
      const accountId = asset.metaAssetId.startsWith('act_') ? asset.metaAssetId : `act_${asset.metaAssetId}`;
      // Encontrar adsets activos sin impresiones en últimas 48h
      const e = (d)=> d.toISOString().slice(0,10);
      const end = new Date(endDate); end.setHours(0,0,0,0);
      const start48 = new Date(end); start48.setDate(start48.getDate() - 1);
      const [rows] = await SocialAdsInsightsDaily.sequelize.query(`
        SELECT se.entity_id as adset_id
        FROM SocialAdsEntities se
        LEFT JOIN (
          SELECT entity_id, SUM(impressions) impr
          FROM SocialAdsInsightsDaily
          WHERE ad_account_id = :acc AND level='adset' AND date BETWEEN :s AND :e
          GROUP BY entity_id
        ) x ON x.entity_id = se.entity_id
        WHERE se.ad_account_id = :acc AND se.level='adset'
          AND UPPER(IFNULL(se.status,'')) NOT IN ('PAUSED','ARCHIVED','DELETED','INACTIVE')
          AND UPPER(IFNULL(se.effective_status,'')) NOT IN ('PAUSED','ARCHIVED','DELETED','INACTIVE')
          AND IFNULL(x.impr,0)=0
        ORDER BY se.updated_at DESC
        LIMIT 10;`, { replacements: { acc: accountId, s: e(start48), e: e(end) } });

      const cap = Math.min(rows.length || 0, 10);
      for (let i=0; i<cap; i++) {
        const adsetId = String(rows[i].adset_id);
        try {
          // Nota: delivery_info no existe en AdSet → provocaba 400. Pedimos sólo issues_info + effective_status
          const resp = await metaGet(adsetId, { params: { fields: 'issues_info,effective_status' }, accessToken });
          const data = resp.data || {};
          const arr = Array.isArray(data.issues_info) ? data.issues_info : [];
          const texts = arr.map(x => x?.description || x?.message || x?.title || x?.summary).filter(Boolean);
          const reason = texts.length ? Array.from(new Set(texts)).slice(0,3).join(' · ') : null;
          await SocialAdsEntity.update({ delivery_reason_text: reason || null, delivery_status: data.effective_status || null, delivery_checked_at: new Date() }, { where: { level: 'adset', entity_id: adsetId } });
        } catch (enrichErr) {
          const st = enrichErr?.response?.status;
          const er = enrichErr?.response?.data?.error || {};
          console.warn('enrichAdset error', { adsetId, status: st, code: er.code, subcode: er.error_subcode, message: er.message, fbtrace_id: er.fbtrace_id });
        }
      }
    } catch (e) {
      console.warn('enrichAdsetDeliveryReasons error:', e.message);
    }
  }

  async _fetchGroupWithClinics(groupId) {
    if (!groupId) {
      return null;
    }

    const cacheKey = String(groupId);
    if (this._groupAssignmentCache.has(cacheKey)) {
      return this._groupAssignmentCache.get(cacheKey);
    }

    const group = await GrupoClinica.findByPk(groupId, {
      include: [{
        model: Clinica,
        as: 'clinicas',
        attributes: ['id_clinica', 'nombre_clinica', 'grupoClinicaId']
      }]
    });

    const plain = group ? group.get({ plain: true }) : null;
    this._groupAssignmentCache.set(cacheKey, plain);
    return plain;
  }

  async _buildMetaAssignmentContext(asset) {
    const groupId = asset.grupoClinicaId || asset.clinica?.grupoClinicaId || null;

    if (groupId) {
      const group = await this._fetchGroupWithClinics(groupId);
      if (group) {
        const clinics = Array.isArray(group.clinicas) ? group.clinicas : [];
        const delimiter = group.ads_assignment_delimiter || '**';
        const matcher = clinics.length ? buildClinicMatcher(clinics, { delimiter, requireDelimiter: true }) : null;
        const adsMode = (group.ads_assignment_mode || '').toLowerCase();

        if (adsMode === 'automatic') {
          return {
            mode: 'group-auto',
            groupId: group.id_grupo,
            delimiter,
            matcher,
            clinics,
            clinicaId: asset.clinicaId || null
          };
        }

        if (asset.assignmentScope === 'group') {
          return {
            mode: 'group-manual',
            groupId: group.id_grupo,
            delimiter,
            matcher,
            clinics,
            clinicaId: asset.clinicaId || null
          };
        }
      }
    }
    return {
      mode: 'manual',
      clinicaId: asset.clinicaId || null,
      groupId,
      clinics: asset.clinica ? [asset.clinica] : []
    };
  }

  /**
   * Ejecuta job manualmente
   */
  async runJob(jobName) {
    if (!this.jobs.has(jobName)) {
      throw new Error(`Job '${jobName}' no encontrado`);
    }

    const jobData = this.jobs.get(jobName);
    console.log(`🔄 Ejecutando job '${jobName}' manualmente...`);
    
    try {
      const result = await jobData.handler();

      if (['webSync','webBackfill'].includes(jobName) && result?.status === 'paused') {
        jobData.lastEnqueueAttempt = new Date(); jobData.status = 'paused'; jobData.lastError = null;
        return result;
      }
      if (result?.job_request_id) {
        jobData.lastEnqueuedAt = new Date();
        jobData.lastJobRequestId = result.job_request_id;
        jobData.status = result.queued ? 'enqueued' : 'already_queued';
        jobData.lastError = null;
        console.log(
          `📥 Job '${jobName}' ${result.queued ? 'encolado' : 'ya estaba encolado'} (${result.job_request_id})`
        );
      } else {
        jobData.lastExecution = new Date();
        jobData.status = 'completed';
        jobData.lastError = null;
        console.log(`✅ Job '${jobName}' ejecutado correctamente`);
      }
      return result;
      
    } catch (error) {
      if (getScheduledJobDefinition(jobName)) {
        jobData.lastEnqueueAttempt = new Date();
      } else {
        jobData.lastExecution = new Date();
      }
      jobData.status = 'failed';
      jobData.lastError = error.message;
      
      console.error(`❌ Error al ejecutar job '${jobName}':`, error);
      throw error;
    }
  }

  /**
   * Job: Sincronización de métricas de Meta
   */
  async executeMetricsSync() {
  console.log('📊 Ejecutando sincronización de métricas...');
  
  const syncLog = await SyncLog.create({
    job_type: 'metrics_sync',
    status: 'running',
    start_time: new Date(),
    records_processed: 0
  });

  try {
    let totalProcessed = 0;
    let processedAssets = 0;
    const errors = [];

    // Obtener todos los assets activos (FB Page + IG Business) con conexión válida
    const activeAssets = await ClinicMetaAsset.findAll({
      where: {
        isActive: true,
        assetType: { [Op.in]: ['facebook_page', 'instagram_business'] }
      },
      include: [{
        model: MetaConnection,
        as: 'metaConnection',
        required: true,
        where: {
          accessToken: { [Op.ne]: null },
          expiresAt: { [Op.gt]: new Date() }
        }
      }]
    });

    console.log(`📋 Assets activos encontrados: ${activeAssets.length}`);

    for (const [idx, asset] of activeAssets.entries()) {
      try {
        const processed = await this.syncAssetMetrics(asset);
        totalProcessed += processed;
        processedAssets += 1;
        console.log(`✅ Asset ${asset.metaAssetName}: ${processed} métricas sincronizadas`);
        // Progreso + estado de uso API
        try {
          const { getUsageStatus } = require('../lib/metaClient');
          const u = await getUsageStatus();
          await syncLog.update({
            records_processed: totalProcessed,
            status_report: JSON.stringify({
              totalAssets: activeAssets.length,
              processedAssets: idx + 1,
              usagePct: u.usagePct || 0,
              waiting: (u.nextAllowedAt || 0) > Date.now()
            })
          });
        } catch {}
      } catch (error) {
        console.error(`❌ Error sincronizando asset ${asset.metaAssetName}:`, error.message);
        errors.push(`${asset.metaAssetName}: ${error.message}`);
      }
    }

    const totalFailure = activeAssets.length > 0
      && processedAssets === 0
      && errors.length > 0;
    const report = {
      assets: activeAssets.length,
      processedAssets,
      totalMetrics: totalProcessed,
      errors
    };

    // SyncLogs solo admite completed/failed; el detalle parcial queda en el
    // reporte y JobRequest lo expone como completed_with_errors.
    await syncLog.update({
      status: totalFailure ? 'failed' : 'completed',
      end_time: new Date(),
      records_processed: totalProcessed,
      error_message: totalFailure ? 'Fallaron todos los assets elegibles' : null,
      status_report: report
    });

    console.log(`✅ Sincronización completada: ${totalProcessed} métricas procesadas`);
    return {
      status: totalFailure ? 'failed' : 'completed',
      retryable: totalFailure ? true : undefined,
      assets: activeAssets.length,
      processed: processedAssets,
      metricsProcessed: totalProcessed,
      errors,
      report
    };

  } catch (error) {
    console.error('❌ Error en sincronización de métricas:', error);
    
    await syncLog.update({
      status: 'failed',
      end_time: new Date(),
      error_message: error.message
    });

    throw error;
  }
  }

  /**
   * Job: Sincronización diaria de Ads (ventana reciente)
   */
  async executeAdsSync(options = {}, executionContext) {
    if (process.env.META_MARKETING_ADS_SYNC_ENABLED !== 'true' || process.env.META_MARKETING_BROKER_ENABLED !== 'true') {
      return { status: 'completed', skipped: true, reason: 'meta_ads_sync_disabled', processed: 0 };
    }
    require('../services/metaMarketingAdsReader.service').validateJobFilters(options);
    const windowLabel = options.windowLabel || 'default';
    console.log(`📢 Ejecutando adsSync (${windowLabel})...`);

    this._groupAssignmentCache.clear();

    const syncLog = await SyncLog.create({
      job_type: windowLabel === 'midday' ? 'ads_sync_midday' : 'ads_sync',
      status: 'running',
      start_time: new Date(),
      records_processed: 0
    });

    const report = { accounts: 0, processed: 0, errors: [], totals: { entities: 0, insightsRows: 0, actionsRows: 0, linkedPromotions: 0 } };
    try {
      let activeAdAccounts = await ClinicMetaAsset.findAll({
        where: { isActive: true, assetType: 'ad_account' },
        attributes: ['id', 'metaConnectionId', 'assetType', 'metaAssetId', 'metaAssetName', 'assignmentScope', 'clinicaId', 'grupoClinicaId', 'isActive'],
        include: [{ model: Clinica, as: 'clinica', attributes: ['id_clinica', 'nombre_clinica', 'grupoClinicaId'] }]
      });

      if (Array.isArray(options.clinicIds) && options.clinicIds.length) {
        const allowedClinicIds = options.clinicIds
          .map((id) => Number(id))
          .filter(Number.isFinite);
        activeAdAccounts = activeAdAccounts.filter((asset) => {
          const clinicId = Number(asset.clinicaId ?? asset.clinica?.id_clinica);
          return allowedClinicIds.includes(clinicId);
        });
      }

      if (Array.isArray(options.groupIds) && options.groupIds.length) {
        const allowedGroupIds = options.groupIds
          .map((id) => Number(id))
          .filter(Number.isFinite);
        if (allowedGroupIds.length) {
          activeAdAccounts = activeAdAccounts.filter((asset) => {
            const groupId = Number(asset.grupoClinicaId ?? asset.clinica?.grupoClinicaId);
            if (!Number.isFinite(groupId)) {
              return false;
            }
            return allowedGroupIds.includes(groupId);
          });
        }
      }

      if (options.accountIds) {
        const requested = new Set(options.accountIds);
        activeAdAccounts = activeAdAccounts.filter(asset => requested.has(String(asset.metaAssetId).replace(/^act_/, '')));
      }

      const registry = await require('../../models').MetaMarketingBrokerBinding.findAll({
        attributes: ['mapping_id'], where: { state: 'active' }, raw: true, logging: false
      });
      const activeBindings = new Set(registry.map(row => Number(row.mapping_id)));
      report.notEnrolled = activeAdAccounts.filter(asset => !activeBindings.has(Number(asset.id))).length;
      const seenAccounts = new Set();
      activeAdAccounts = activeAdAccounts.filter(asset => {
        if (!activeBindings.has(Number(asset.id))) return false;
        const key = String(asset.metaConnectionId) + ':' + String(asset.metaAssetId).replace(/^act_/, '');
        if (seenAccounts.has(key)) return false;
        seenAccounts.add(key); return true;
      });
      activeAdAccounts.sort((a, b) => Number(a.id) - Number(b.id));
      const progress = metaAdsContinuation.createRun({ context: executionContext,
        type: windowLabel === 'midday' ? 'meta_ads_midday' : 'meta_ads_recent', options,
        adsConfig: { ...this.config.ads, timeZone: this.config.timezone }, assets: activeAdAccounts });
      console.log(`🧾 Cuentas Ads con binding activo: ${activeAdAccounts.length}`);
      report.accounts = activeAdAccounts.length;
      if (!activeAdAccounts.length) {
        await syncLog.update({
          status: 'completed',
          end_time: new Date(),
          records_processed: 0,
          status_report: { ...report, skipped: true, reason: report.notEnrolled ? 'meta_ads_not_enrolled' : 'meta_ads_no_accounts' }
        });
        console.log('ℹ️ adsSync sin cuentas tras aplicar filtros.');
        return { status: 'completed', skipped: true, reason: report.notEnrolled ? 'meta_ads_not_enrolled' : 'meta_ads_no_accounts', ...report };
      }

      const defaultEnd = metaAdsContinuation.calendarEnd({ now: Date.now(), timeZone: this.config.timezone,
        includeToday: windowLabel === 'midday' });

      const parsedEnd = parseDateInput(options.endDate, 'endDate') || defaultEnd;
      const parsedStart = parseDateInput(options.startDate, 'startDate');
      const customWindowDays = Number(options.windowDays || options.days);

      if (!progress.windows) {
        const windows = [];
        for (const asset of activeAdAccounts) {
          let start = parsedStart && new Date(parsedStart), end = new Date(parsedEnd);
          if (!start) {
            let days = Number.isFinite(customWindowDays) && customWindowDays > 0 ? Math.floor(customWindowDays)
              : windowLabel === 'midday' ? Math.max(2, this.config.ads.middayDays || 2) : this.config.ads.recentDays;
            if (!(Number.isFinite(customWindowDays) && customWindowDays > 0) && windowLabel !== 'midday') {
              const prev = await SyncLog.count({ where: { clinica_id: asset.clinicaId ?? null, asset_id: asset.id,
                job_type: { [Op.in]: ['ads_sync', 'ads_backfill'] }, status: 'completed',
                'status_report.metaAdsAccountDigest': metaAdsContinuation.accountDigest(asset) }, logging: false });
              if (!prev) days = this.config.ads.initialDays;
            }
            start = new Date(end); start.setUTCDate(start.getUTCDate() - (Math.max(1, days) - 1));
          }
          [start, end] = ensureAscending(start, end);
          windows.push({ mappingId: Number(asset.id), startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) });
        }
        progress.initialize(windows);
      }

      for (const [idx, asset] of activeAdAccounts.entries()) {
        try {
          const adsSource = await require('../services/metaMarketingAdsReader.service')
            .forModels(require('../../models')).sourceForAsset(asset.id);
          await adsSource.assert();
          if (progress.isCompleted(asset.id)) { report.resumedSkipped = (report.resumedSkipped || 0) + 1; continue; }
          const fixedWindow = progress.windowFor(asset.id);
          const start = new Date(fixedWindow.startDate + 'T00:00:00.000Z'), end = new Date(fixedWindow.endDate + 'T00:00:00.000Z');

          console.log(`▶️ AdsSync ${asset.metaAssetName} (${asset.metaAssetId}) ${start.toISOString().slice(0,10)}..${end.toISOString().slice(0,10)}`);
          const assignment = await this._buildMetaAssignmentContext(asset);
          const result = await syncAdAccountMetrics(asset, null, start, end, { assignment, adsSource });
          if (result?.status !== 'completed') throw Object.assign(Error('meta_ads_sync_failed'), { code: 'meta_ads_sync_failed' });
          await adsSource.assert();
          await SyncLog.create({ job_type: windowLabel === 'midday' ? 'ads_sync_midday' : 'ads_sync', status: 'completed',
            asset_id: asset.id, asset_type: 'ad_account', clinica_id: asset.clinicaId ?? null,
            start_time: syncLog.start_time || new Date(), end_time: new Date(),
            records_processed: Number(result.insightsRows || 0) + Number(result.actionsRows || 0),
            status_report: { metaAdsAccountDigest: metaAdsContinuation.accountDigest(asset), ...fixedWindow } });
          progress.complete(asset.id);
          report.deliveryReasonsRefreshed = false;
          report.processed += 1;
          if (result) {
            report.totals.entities += result.entities || 0;
            report.totals.insightsRows += result.insightsRows || 0;
            report.totals.actionsRows += result.actionsRows || 0;
            report.totals.linkedPromotions += result.linkedPromotions || 0;
          }
          // Progreso + estado de uso
          try {
            const u = adsSource.usage();
            await syncLog.update({
              records_processed: report.processed,
              status_report: JSON.stringify({
                accounts: report.accounts,
                processed: report.processed,
                totals: report.totals,
                usagePct: u.usagePct || 0,
                waiting: (u.nextAllowedAt || 0) > Date.now()
              })
            });
          } catch {}
          // Espera entre cuentas para repartir carga
          if (this.config.ads.betweenAccountsSleepMs > 0) {
            await new Promise(r => setTimeout(r, this.config.ads.betweenAccountsSleepMs));
          }
        } catch (err) {
          const failure = require('../services/metaMarketingAdsReader.service').safeError(err, 'meta_ads_sync_failed');
          report.errors.push({ assetId: asset.id, name: asset.metaAssetName, error: failure.code });
          const waitUntil = progress.waitUntil(failure, Date.now());
          if (waitUntil) {
            report.nextRunAt = waitUntil;
            report.reason = failure.code;
            break; // Resume the remaining accounts from the durable checkpoint.
          }
        }
      }

      const status = report.errors.length ? 'failed' : 'completed';
      await syncLog.update({
        status,
        end_time: new Date(),
        records_processed: report.processed,
        error_message: report.errors.length ? report.errors.map(row => row.error).join(',') : null,
        status_report: report
      });
      console.log('✅ adsSync completado', report);
      return { status: report.nextRunAt ? 'waiting' : status, retryable: false, nextAllowedAt: report.nextRunAt?.getTime(), ...report, ...(report.nextRunAt ? progress.result() : {}) };
    } catch (error) {
      await syncLog.update({ status: 'failed', end_time: new Date(), error_message: error.message, status_report: report });
      console.error('❌ Error en adsSync:', error);
      throw error;
    }
  }

  /**
   * Job: Backfill semanal de Ads (ventana más larga)
   */
  async executeAdsBackfill(options = {}, executionContext) {
    if (process.env.META_MARKETING_ADS_SYNC_ENABLED !== 'true' || process.env.META_MARKETING_BROKER_ENABLED !== 'true') {
      return { status: 'completed', skipped: true, reason: 'meta_ads_sync_disabled', processed: 0 };
    }
    require('../services/metaMarketingAdsReader.service').validateJobFilters(options);
    console.log('📢 Ejecutando adsBackfill (ventana extendida)...');
    this._groupAssignmentCache.clear();
    const syncLog = await SyncLog.create({
      job_type: 'ads_backfill',
      status: 'running',
      start_time: new Date(),
      records_processed: 0
    });

    const report = { accounts: 0, processed: 0, errors: [], totals: { entities: 0, insightsRows: 0, actionsRows: 0, linkedPromotions: 0 }, dateRange: null, windowDays: null };
    try {
      let activeAdAccounts = await ClinicMetaAsset.findAll({
        where: { isActive: true, assetType: 'ad_account' },
        attributes: ['id', 'metaConnectionId', 'assetType', 'metaAssetId', 'metaAssetName', 'assignmentScope', 'clinicaId', 'grupoClinicaId', 'isActive'],
        include: [{ model: Clinica, as: 'clinica', attributes: ['id_clinica', 'nombre_clinica', 'grupoClinicaId'] }]
      });

      if (Array.isArray(options.clinicIds) && options.clinicIds.length) {
        const allowedClinicIds = options.clinicIds.map((id) => Number(id)).filter(Number.isFinite);
        if (allowedClinicIds.length) {
          activeAdAccounts = activeAdAccounts.filter((asset) => {
            const clinicId = Number(asset.clinicaId ?? asset.clinica?.id_clinica);
            return allowedClinicIds.includes(clinicId);
          });
        }
      }

      if (Array.isArray(options.groupIds) && options.groupIds.length) {
        const allowedGroupIds = options.groupIds.map((id) => Number(id)).filter(Number.isFinite);
        if (allowedGroupIds.length) {
          activeAdAccounts = activeAdAccounts.filter((asset) => {
            const groupId = Number(asset.grupoClinicaId ?? asset.clinica?.grupoClinicaId);
            if (!Number.isFinite(groupId)) {
              return false;
            }
            return allowedGroupIds.includes(groupId);
          });
        }
      }

      const registry = await require('../../models').MetaMarketingBrokerBinding.findAll({
        attributes: ['mapping_id'], where: { state: 'active' }, raw: true, logging: false
      });
      const activeBindings = new Set(registry.map(row => Number(row.mapping_id)));
      report.notEnrolled = activeAdAccounts.filter(asset => !activeBindings.has(Number(asset.id))).length;
      const seenAccounts = new Set();
      activeAdAccounts = activeAdAccounts.filter(asset => {
        if (!activeBindings.has(Number(asset.id))) return false;
        const key = String(asset.metaConnectionId) + ':' + String(asset.metaAssetId).replace(/^act_/, '');
        if (seenAccounts.has(key)) return false;
        seenAccounts.add(key); return true;
      });
      activeAdAccounts.sort((a, b) => Number(a.id) - Number(b.id));
      const progress = metaAdsContinuation.createRun({ context: executionContext,
        type: 'meta_ads_backfill', options, adsConfig: { ...this.config.ads, timeZone: this.config.timezone }, assets: activeAdAccounts });
      console.log(`🧾 Cuentas Ads con binding activo: ${activeAdAccounts.length}`);
      report.accounts = activeAdAccounts.length;
      if (!activeAdAccounts.length) {
        await syncLog.update({ status: 'completed', end_time: new Date(), records_processed: 0,
          status_report: { ...report, skipped: true, reason: report.notEnrolled ? 'meta_ads_not_enrolled' : 'meta_ads_no_accounts' } });
        return { status: 'completed', skipped: true, reason: report.notEnrolled ? 'meta_ads_not_enrolled' : 'meta_ads_no_accounts', ...report };
      }

      // Ventana: últimos M días hasta ayer
      const defaultEnd = metaAdsContinuation.calendarEnd({ now: Date.now(), timeZone: this.config.timezone });

      let end = parseDateInput(options.endDate, 'endDate') || defaultEnd;
      let start = parseDateInput(options.startDate, 'startDate');
      let windowDays = Number(options.windowDays || options.days);
      if (!Number.isFinite(windowDays) || windowDays <= 0) {
        windowDays = this.config.ads.backfillDays;
      } else {
        windowDays = Math.floor(windowDays);
      }

      if (!start) {
        start = new Date(end);
        start.setUTCDate(start.getUTCDate() - (Math.max(1, windowDays) - 1));
      }

      [start, end] = ensureAscending(start, end);
      if (!progress.windows) progress.initialize(activeAdAccounts.map(asset => ({ mappingId: Number(asset.id),
        startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) })));
      if (progress.windows.length) {
        start = new Date(progress.windows[0].startDate + 'T00:00:00.000Z');
        end = new Date(progress.windows[0].endDate + 'T00:00:00.000Z');
      }

      report.windowDays = diffInDaysInclusive(start, end);
      report.dateRange = {
        start: start.toISOString().slice(0, 10),
        end: end.toISOString().slice(0, 10)
      };

      for (const asset of activeAdAccounts) {
        try {
          const adsSource = await require('../services/metaMarketingAdsReader.service')
            .forModels(require('../../models')).sourceForAsset(asset.id);
          await adsSource.assert();
          if (progress.isCompleted(asset.id)) { report.resumedSkipped = (report.resumedSkipped || 0) + 1; continue; }
          const fixedWindow = progress.windowFor(asset.id);
          const assetStart = new Date(fixedWindow.startDate + 'T00:00:00.000Z');
          const assetEnd = new Date(fixedWindow.endDate + 'T00:00:00.000Z');
          console.log(`▶️ AdsBackfill ${asset.metaAssetName} (${asset.metaAssetId}) ${assetStart.toISOString().slice(0,10)}..${assetEnd.toISOString().slice(0,10)}`);
          const assignment = await this._buildMetaAssignmentContext(asset);
          const result = await syncAdAccountMetrics(asset, null, assetStart, assetEnd, { assignment, adsSource });
          if (result?.status !== 'completed') throw Object.assign(Error('meta_ads_sync_failed'), { code: 'meta_ads_sync_failed' });
          await adsSource.assert();
          await SyncLog.create({ job_type: 'ads_backfill', status: 'completed', asset_id: asset.id, asset_type: 'ad_account',
            clinica_id: asset.clinicaId ?? null, start_time: syncLog.start_time || new Date(), end_time: new Date(),
            records_processed: Number(result.insightsRows || 0) + Number(result.actionsRows || 0),
            status_report: { metaAdsAccountDigest: metaAdsContinuation.accountDigest(asset), ...fixedWindow } });
          progress.complete(asset.id);
          report.deliveryReasonsRefreshed = false;
          report.processed += 1;
          if (result) {
            report.totals.entities += result.entities || 0;
            report.totals.insightsRows += result.insightsRows || 0;
            report.totals.actionsRows += result.actionsRows || 0;
            report.totals.linkedPromotions += result.linkedPromotions || 0;
          }
          if (this.config.ads.betweenAccountsSleepMs > 0) {
            await new Promise(r => setTimeout(r, this.config.ads.betweenAccountsSleepMs));
          }
        } catch (err) {
          const failure = require('../services/metaMarketingAdsReader.service').safeError(err, 'meta_ads_sync_failed');
          report.errors.push({ assetId: asset.id, name: asset.metaAssetName, error: failure.code });
          const waitUntil = progress.waitUntil(failure, Date.now());
          if (waitUntil) {
            report.nextRunAt = waitUntil;
            report.reason = failure.code;
            break; // Resume the remaining accounts from the durable checkpoint.
          }
        }
      }

      const status = report.errors.length ? 'failed' : 'completed';
      await syncLog.update({
        status,
        end_time: new Date(),
        records_processed: report.processed,
        error_message: report.errors.length ? report.errors.map(row => row.error).join(',') : null,
        status_report: report
      });
      console.log('✅ adsBackfill completado', report);
      return { status: report.nextRunAt ? 'waiting' : status, retryable: false, nextAllowedAt: report.nextRunAt?.getTime(), ...report, ...(report.nextRunAt ? progress.result() : {}) };
    } catch (error) {
      await syncLog.update({ status: 'failed', end_time: new Date(), error_message: error.message, status_report: report });
      console.error('❌ Error en adsBackfill:', error);
      throw error;
    }
  }

  // ===== Web jobs (Search Console + PSI) =====
  async executeWebSync(options = {}) {
    return scAdmission.run(require('../../models').sequelize, () => this._admittedexecuteWebSync(options));
  }

  async _admittedexecuteWebSync(options = {}) {
    const cut = require('../lib/searchConsoleLegacyDetailCut').captureCutPolicy(process.env);
    const { clinicId = null, siteUrls = null, siteMappings = null } = options;
    const { ClinicWebAsset, WebScDaily, WebScDailyAgg, WebPsiSnapshot, WebIndexCoverageDaily, WebScQueryDaily } = require('../../models');
    const SyncLog = require('../../models').SyncLog;
    console.log('🌐 Ejecutando webSync (Search Console + PSI)…');
    const syncLog = await SyncLog.create({ job_type: 'web_sync', status: 'running', start_time: new Date(), records_processed: 0 });
    try {
      const where = { isActive: true };
      if (clinicId) {
        where.clinicaId = clinicId;
      }
      if (siteMappings && Array.isArray(siteMappings) && siteMappings.length) {
        const orConditions = siteMappings
          .map((entry) => {
            const cond = {};
            if (entry?.clinicId || entry?.clinicaId) {
              cond.clinicaId = entry.clinicId ?? entry.clinicaId;
            }
            if (entry?.siteUrl) {
              cond.siteUrl = entry.siteUrl;
            }
            return Object.keys(cond).length ? cond : null;
          })
          .filter(Boolean);
        if (orConditions.length) {
          where[Op.or] = orConditions;
        }
      } else if (siteUrls && Array.isArray(siteUrls) && siteUrls.length) {
        where.siteUrl = { [Op.in]: siteUrls };
      }

      const assets = await ClinicWebAsset.findAll({ where, raw: true });
      if (!assets.length) {
        await syncLog.update({ status: 'completed', end_time: new Date(), records_processed: 0 });
        console.log('ℹ️ webSync sin activos para los criterios indicados', { clinicId, siteUrls, siteMappingsLength: siteMappings?.length || 0 });
        return { status: 'completed', processed: 0 };
      }
      const byClinic = new Map();
      for (const a of assets) {
        if (!byClinic.has(a.clinicaId)) byClinic.set(a.clinicaId, []);
        byClinic.get(a.clinicaId).push(a);
      }
      const report = {
        sites: assets.length,
        clinics: byClinic.size,
        processed: 0,
        errors: [],
        rowLimits: [],
        ingestion: {
          downloads: 0, reusedDownloads: 0, splitIntervals: 0, reusedIncompleteIntervals: 0, completedIntervals: 0, failedIntervals: 0,
          received: 0, inserted: 0, updated: 0, unchanged: 0, written: 0,
          candidateWritesBefore: 0, actualWritesAfter: 0, compactCoverage: [],
          storageWriteEnabled: process.env.SC_ANALYTICS_WRITE_ENABLED === 'true',
          legacyDetailCutEnabled: cut.enabled, legacyDetailRowsSkipped: 0,
          recentDays: this.config.web.recentDays,
          initialCoverageVerified: process.env.WEB_BACKFILL_INITIAL_COVERAGE_VERIFIED === 'true'
        }
      };
      const end = new Date(); end.setHours(0,0,0,0);
      const start = new Date(end); start.setDate(start.getDate() - (this.config.web.recentDays-1));
      let processed = 0;
      const fmt = (d)=>d.toISOString().slice(0,10);
      const tokenByConnectionId = new Map();
      const accessTokenForMapping = async (asset) => {
        const brokerContext = await searchConsoleBroker.prepare(asset);
        if (brokerContext) return { brokerContext };
        const connectionId = Number(asset?.googleConnectionId);
        if (!Number.isInteger(connectionId) || connectionId <= 0) {
          throw new Error(`Mapping Search Console ${asset?.id || 'unknown'} sin googleConnectionId válido`);
        }
        if (tokenByConnectionId.has(connectionId)) {
          const cached = await tokenByConnectionId.get(connectionId);
          await googleLegacyCredentials.assert(cached.connection);
          return cached;
        }
        const tokenPromise = this._ensureGoogleAccessToken(connectionId);
        tokenByConnectionId.set(connectionId, tokenPromise);
        try {
          return await tokenPromise;
        } catch (error) {
          tokenByConnectionId.delete(connectionId);
          throw error;
        }
      };
      const readSearchConsole = scIngest.createDownloadReader({
        read: (...args) => this._readSearchConsole(...args),
        validate: (...args) => this._assertSearchConsoleMapping(...args),
        onDownload: () => { report.ingestion.downloads++; },
        onReuse: () => { report.ingestion.reusedDownloads++; }
      });
      const readQueryIntervals = scIngest.createQueryIntervalReader({
        read: readSearchConsole, validate: (...args) => this._assertSearchConsoleMapping(...args),
        onSplit: () => { report.ingestion.splitIntervals++; },
        onIncompleteReuse: () => { report.ingestion.reusedIncompleteIntervals++; },
        onReuse: () => { report.ingestion.reusedDownloads++; }
      });
      const analyticsStore = report.ingestion.storageWriteEnabled
        ? require('../services/searchConsoleAnalytics.service') : null;
      const finalRangeByMapping = new Map();
      const compactTotalsAcks = new Map();
      for (const [clinicaId, arr] of byClinic.entries()) {
        try {
          const authorizedMappings = [];
          let clinicSucceeded = false;
          for (const asset of arr) {
            try {
              authorizedMappings.push({
                asset,
                credentials: await accessTokenForMapping(asset)
              });
            } catch (error) {
              report.errors.push({
                clinicaId,
                siteUrl: asset.siteUrl,
                phase: 'authorization',
                message: googleLegacyCredentials.safe(error)
              });
            }
          }

          // Timeseries por siteUrl (guardar por clínica+site+fecha)
          for (const { asset: a, credentials } of authorizedMappings) {
            try {
              const resp = await readSearchConsole(a, credentials, 'timeseries', { startDate: fmt(start), endDate: fmt(end) });
              clinicSucceeded = true;
              const rows = resp.data?.rows || [];
              for (const r of rows) {
                const date = r.keys?.[0]; if (!date) continue;
                const payload = {
                  clinica_id: clinicaId,
                  site_url: a.siteUrl,
                  date,
                  clicks: r.clicks||0,
                  impressions: r.impressions||0,
                  ctr: r.ctr||0,
                  position: r.position||null
                };
                await scAdmission.assertHeld();
                const [rec, created] = await WebScDaily.findOrCreate({ where: { clinica_id: clinicaId, site_url: a.siteUrl, date }, defaults: payload });
                if (!created && !scIngest.metricsEqual(rec, payload)) { await scAdmission.assertHeld(); await rec.update(payload); }
              }
              if (analyticsStore) {
                // A successful final-data request through today is not evidence
                // that today's data exists. No returned date means no new
                // coverage; never replace an existing interval with assumed zero.
                const observed = rows.map(row => row.keys?.[0]).filter(date =>
                  typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= fmt(start) && date <= fmt(end)).sort();
                const firstFinalDate = observed[0];
                const lastFinalDate = observed.at(-1);
                if (lastFinalDate) {
                  await scAdmission.assertHeld();
                  const totalsAck = await analyticsStore.writeTotalsInterval({ mapping: a, siteUrl: a.siteUrl,
                    startDate: firstFinalDate, endDate: lastFinalDate,
                    rows: rows.filter(row => row.keys?.[0] >= firstFinalDate && row.keys?.[0] <= lastFinalDate), complete: true, rowLimitReached: false,
                    validate: () => this._assertSearchConsoleMapping(a, credentials) });
                  if (cut.enabled) compactTotalsAcks.set(a.id, cut.record(totalsAck, { siteUrl: a.siteUrl,
                    startDate: firstFinalDate, endDate: lastFinalDate, kind: 'totals' }));
                  finalRangeByMapping.set(a.id, { start: firstFinalDate, end: lastFinalDate });
                }
                report.ingestion.compactCoverage.push({ siteUrl: a.siteUrl, start: fmt(start),
                  requestedEnd: fmt(end), firstObservedFinalDate: firstFinalDate || null, lastObservedFinalDate: lastFinalDate || null });
              }
            } catch (error) {
              report.errors.push({
                clinicaId,
                siteUrl: a.siteUrl,
                phase: 'timeseries',
                message: googleLegacyCredentials.safe(error)
              });
            }
          }

          // Finish every property in a <=3-day, month-bounded range before publishing
          // the legacy clinic aggregate. A failed/truncated property must not
          // overwrite a complete aggregate with a partial one.
          for (const rg of scIngest.queryRanges(fmt(start), fmt(end))) {
            const compactDetailAcks = new Map();
            const queryDailyMap = new Map();
            const topByDate = new Map();
            let intervalComplete = authorizedMappings.length === arr.length;
            for (const { asset: a, credentials } of authorizedMappings) {
              try {
                const intervals = await readQueryIntervals(a, credentials, rg);
                if (cut.enabled) for (const interval of intervals) cut.assertRowDates(interval.rows, finalRangeByMapping.get(a.id));
                for (const interval of intervals) {
                  scIngest.mergeQueryRows({ rows: interval.rows, clinicId: clinicaId, siteUrl: a.siteUrl,
                    queryDailyMap, topByDate, range: interval });
                }
                if (analyticsStore) {
                  for (const interval of intervals) {
                    const rowsQ = interval.rows;
                    const finalRange = finalRangeByMapping.get(a.id);
                    if (finalRange && interval.s <= finalRange.end && interval.e >= finalRange.start) {
                      const compactEnd = interval.e < finalRange.end ? interval.e : finalRange.end;
                      const compactStart = interval.s > finalRange.start ? interval.s : finalRange.start;
                      await scAdmission.assertHeld();
                      const detailAck = await analyticsStore.writeInterval({ mapping: a, siteUrl: a.siteUrl, startDate: compactStart, endDate: compactEnd,
                        rows: rowsQ.filter(row => row.keys?.[0] >= compactStart && row.keys?.[0] <= compactEnd), complete: true, rowLimitReached: false,
                        validate: () => this._assertSearchConsoleMapping(a, credentials) });
                      if (cut.enabled) {
                        if (!compactDetailAcks.has(a.id)) compactDetailAcks.set(a.id, []);
                        compactDetailAcks.get(a.id).push(cut.record(detailAck, { siteUrl: a.siteUrl,
                          startDate: compactStart, endDate: compactEnd, kind: 'detail' }));
                      }
                    }
                  }
                }
              } catch (error) {
                intervalComplete = false;
                if (error?.code === 'search_console_interval_truncated') {
                  report.rowLimits.push({ clinicaId, siteUrl: a.siteUrl, start: error.range?.s || rg.s,
                    end: error.range?.e || rg.e, limit: 25000 });
                }
                report.errors.push({ clinicaId, siteUrl: a.siteUrl, phase: 'queries', start: rg.s, end: rg.e,
                  message: ['search_console_interval_truncated', 'search_console_interval_budget_exceeded',
                    'search_console_response_invalid', 'search_console_response_range_invalid', 'search_console_range_invalid'].includes(error?.code)
                    ? error.code : googleLegacyCredentials.safe(error) });
              }
            }
            if (!intervalComplete) { report.ingestion.failedIntervals++; continue; }
            const bulkPayload = scIngest.queryPayload(queryDailyMap);
            // One transaction covers all write batches and the Top3/Top10
            // summary. A retry therefore sees either the old or complete range.
            const publish = async transaction => {
              cut.assertCurrent();
              for (const { asset, credentials } of authorizedMappings) await this._assertSearchConsoleMapping(asset, credentials);
              if (cut.enabled) await cut.beforePublish({ assets: arr,
                allAssets: await ClinicWebAsset.findAll({ where: { isActive: true, clinicaId }, raw: true, logging: false }),
                clinicId: clinicaId, range: rg, rows: bulkPayload, finalRanges: finalRangeByMapping,
                totalsAcks: compactTotalsAcks, detailAcks: compactDetailAcks,
                confirm: proof => analyticsStore.confirmPublication(proof, { transaction,
                  validate: async () => { for (const { asset, credentials } of authorizedMappings) await this._assertSearchConsoleMapping(asset, credentials); return true; } }) });
              await scAdmission.assertHeld();
              const stats = !cut.enabled && bulkPayload.length ? await scIngest.persistChangedRows({
                model: WebScQueryDaily, rows: bulkPayload, transaction,
                keyFields: ['clinica_id', 'date', 'query_hash', 'page_url_hash'],
                chunkSize: resolveSearchConsoleBulkChunkSize()
              }) : { received: cut.enabled ? bulkPayload.length : 0, inserted: 0, updated: 0, unchanged: 0, written: 0 };
              await scAdmission.assertHeld();
              for (const [date, sets] of topByDate.entries()) {
                const defaults = { clinica_id: clinicaId, date, queries_top10: sets.set10.size, queries_top3: sets.set3.size };
                await scAdmission.assertHeld();
                const [agg, created] = await WebScDailyAgg.findOrCreate({
                  where: { clinica_id: clinicaId, date }, defaults, transaction
                });
                if (!created && !scIngest.metricsEqual(agg, defaults, { queries_top10: 0, queries_top3: 0 })) {
                  await scAdmission.assertHeld();
                  await agg.update(defaults, { transaction });
                }
              }
              for (const { asset, credentials } of authorizedMappings) await this._assertSearchConsoleMapping(asset, credentials);
              cut.assertCurrent();
              return stats;
            };
            try {
              const stats = await require('../../models').sequelize.transaction(publish);
              for (const key of ['received', 'inserted', 'updated', 'unchanged', 'written']) report.ingestion[key] += stats[key];
              report.ingestion.candidateWritesBefore += stats.received;
              report.ingestion.actualWritesAfter += stats.written;
              if (cut.enabled) report.ingestion.legacyDetailRowsSkipped += bulkPayload.length;
              report.ingestion.completedIntervals++;
              clinicSucceeded = true;
            } catch (error) {
              report.ingestion.failedIntervals++;
              report.errors.push({ clinicaId, phase: 'publish', start: rg.s, end: rg.e, message: googleLegacyCredentials.safe(error) });
            }
          }

          // PSI + checks técnicos persistidos (solo si habilitado, no backfill, y con API key)
          try {
            const isBackfill = !!this._webBackfillMode;
            const psiAllowed = this.config.web.psiEnabled && !isBackfill && !!process.env.GOOGLE_PSI_API_KEY;
            if (psiAllowed) {
              // Debounce por clínica: si hay snapshot < N horas, saltar
              const minH = Math.max(0, this.config.web.psiMinHoursBetweenRuns || 0);
              const last = await WebPsiSnapshot.findOne({ where: { clinica_id: clinicaId }, order: [['fetched_at','DESC']] });
              const now = Date.now();
              const tooSoon = last && (now - new Date(last.fetched_at).getTime()) < (minH*3600*1000);
              if (!tooSoon) {
                const psiAsset = arr.find(s=>s.siteUrl.startsWith('http')) || arr[0];
                const siteUrl = psiAsset.siteUrl.startsWith('http')
                  ? psiAsset.siteUrl
                  : ('https://' + psiAsset.siteUrl.replace('sc-domain:',''));
                const params = { url: siteUrl, strategy: 'mobile', category: ['performance','accessibility'], key: process.env.GOOGLE_PSI_API_KEY };
                const psi = await syncHttp.get('https://www.googleapis.com/pagespeedonline/v5/runPagespeed', { params });
                const lr = psi.data?.lighthouseResult || {};
                let https_ok = null, https_status = null, sitemap_found = null, sitemap_url = null, sitemap_status = null;
                try {
                  const origin = new URL(siteUrl).origin;
                  const r = await syncHttp.get(origin, { timeout: 3500, maxRedirects: 2, validateStatus: ()=>true });
                  https_status = r.status; https_ok = (r.status>=200 && r.status<400);
                } catch {}
                try {
                  const origin = new URL(siteUrl).origin;
                  const cands = [`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`];
                  for (const u of cands) {
                    try { const h = await syncHttp.head(u, { timeout: 2500, validateStatus: ()=>true }); if (h.status>=200 && h.status<400) { sitemap_found=true; sitemap_url=u; sitemap_status=h.status; break; } } catch {}
                  }
                  if (sitemap_found !== true) sitemap_found = false;
                } catch {}
                // Index status (1 URL via URL Inspection API)
                let indexed_ok = null;
                try {
                  const credentials = await accessTokenForMapping(psiAsset);
                  const respI = await this._readSearchConsole(psiAsset, credentials, 'inspection', {});
                  const verdict = respI.data?.inspectionResult?.indexStatusResult?.verdict || '';
                  const coverageState = respI.data?.inspectionResult?.indexStatusResult?.coverageState || '';
                  indexed_ok = (String(verdict).toUpperCase() === 'PASS') || /indexed/i.test(String(coverageState));
                } catch {}

                const sn = {
                  clinica_id: clinicaId, url: siteUrl, fetched_at: new Date(),
                  performance: Math.round((lr.categories?.performance?.score||0)*100),
                  accessibility: Math.round((lr.categories?.accessibility?.score||0)*100),
                  lcp_ms: lr.audits?.['largest-contentful-paint']?.numericValue || null,
                  cls: lr.audits?.['cumulative-layout-shift']?.numericValue || null,
                  inp_ms: lr.audits?.['interaction-to-next-paint']?.numericValue || null,
                  https_ok, https_status, sitemap_found, sitemap_url, sitemap_status,
                  indexed_ok
                };
                await WebPsiSnapshot.create(sn);
              }
            }
          } catch (e) { console.warn('PSI error:', googleLegacyCredentials.safe(e)); }

          // (Cobertura eliminada)

          if (clinicSucceeded) processed++;
          report.processed = processed;
          await syncLog.update({ records_processed: processed });
          if (this.config.web.betweenClinicsSleepMs>0) await new Promise(r=>setTimeout(r,this.config.web.betweenClinicsSleepMs));
        } catch (err) {
          console.error('❌ webSync clínica error:', clinicaId, googleLegacyCredentials.safe(err));
          report.errors.push({ clinicaId, message: googleLegacyCredentials.safe(err) });
        }
      }
      const totalFailure = report.errors.length > 0;
      await syncLog.update({
        status: totalFailure ? 'failed' : 'completed',
        end_time:new Date(),
        records_processed: processed,
        error_message: totalFailure ? 'Hay mappings o intervalos web incompletos; reintentar' : null,
        status_report: report
      });
      console.log('✅ webSync completado:', processed);
      return {
        status: totalFailure ? 'failed' : 'completed',
        retryable: totalFailure ? true : undefined,
        processed,
        report
      };
    } catch (e) {
      const reason = googleLegacyCredentials.safe(e);
      await syncLog.update({ status:'failed', end_time:new Date(), error_message: reason });
      console.error('❌ Error en webSync:', reason);
      throw Object.assign(new Error(reason), { code: reason });
    }
  }

  async executeWebBackfill() {
    return scAdmission.run(require('../../models').sequelize, () => this._admittedexecuteWebBackfill());
  }

  async _admittedexecuteWebBackfill() {
    const prev = this.config.web.recentDays;
    const prevMode = this._webBackfillMode;
    this.config.web.recentDays = scIngest.backfillDays(this.config.web, process.env);
    this._webBackfillMode = true;
    try {
      return await this.executeWebSync();
    } finally {
      this._webBackfillMode = prevMode;
      this.config.web.recentDays = prev;
    }
  }

  async executeAnalyticsSync(options = {}) {
    const { clinicId = null, propertyIds = null, propertyNames = null, startDate = null, endDate = null } = options;
    const jobType = this._analyticsBackfillMode ? 'analytics_backfill' : 'analytics_sync';
    const syncLog = await SyncLog.create({ job_type: jobType, status: 'running', start_time: new Date(), records_processed: 0 });
    try {
      const where = { isActive: true };
      if (clinicId) { where.clinicaId = clinicId; }
      const ids = Array.isArray(propertyIds) && propertyIds.length ? propertyIds.map((id) => Number(id)).filter(Boolean) : null;
      if (ids && ids.length) { where.id = { [Op.in]: ids }; }
      const names = Array.isArray(propertyNames) && propertyNames.length ? propertyNames.filter(Boolean) : null;
      if (names && names.length) {
        if (where.id) {
          where[Op.or] = [{ id: where.id[Op.in] }, { propertyName: { [Op.in]: names } }];
          delete where.id;
        } else {
          where.propertyName = { [Op.in]: names };
        }
      }
      const properties = await ClinicAnalyticsProperty.findAll({ where });
      if (!properties.length) {
        await syncLog.update({ status: 'completed', end_time: new Date(), records_processed: 0, status_report: { properties: 0 } });
        console.log('ℹ️ analyticsSync sin propiedades coincidentes', { clinicId, propertyIds: ids, propertyNames: names });
        return { status: 'completed', processed: 0 };
      }
      const end = this._coerceDate(endDate) || new Date();
      end.setHours(0, 0, 0, 0);
      const spanDays = Math.max(1, this.config.analytics.recentDays || 1);
      const start = this._coerceDate(startDate) || new Date(end);
      start.setDate(start.getDate() - (spanDays - 1));
      const startStr = this._formatDate(start);
      const endStr = this._formatDate(end);
      const report = {
        properties: properties.length,
        processedProperties: 0,
        start: startStr,
        end: endStr,
        rows: 0,
        dimensionRows: 0,
        dataQuality: [],
        errors: []
      };
      let processed = 0;
      for (const property of properties) {
        try {
          const analyticsContext = await analyticsBroker.prepare(property);
          const credentials = analyticsContext ? { analyticsContext } : await this._ensureGoogleAccessToken(property.googleConnectionId);
          const counts = await this._syncGaProperty(property, credentials, startStr, endStr);
          report.processedProperties += 1;
          processed += counts.rows || 0;
          report.rows += counts.rows || 0;
          report.dimensionRows += counts.dimensionRows || 0;
          report.dataQuality.push(...(counts.dataQuality || []).map(value => ({ propertyId: property.id, ...value })));
        } catch (err) {
          console.error('❌ analyticsSync property error:', property.id, analyticsBroker.safe(err));
          report.errors.push({ propertyId: property.id, clinicaId: property.clinicaId, message: analyticsBroker.safe(err) });
        }
        if (this.config.analytics.betweenClinicsSleepMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.config.analytics.betweenClinicsSleepMs));
        }
      }
      const status = report.processedProperties === 0 && report.errors.length > 0 ? 'failed' : 'completed';
      await syncLog.update({ status, end_time: new Date(), records_processed: processed, status_report: report });
      console.log('✅ analyticsSync completado', report);
      return { status, processed, report };
    } catch (error) {
      await syncLog.update({ status: 'failed', end_time: new Date(), error_message: analyticsBroker.safe(error) });
      console.error('❌ Error en analyticsSync:', analyticsBroker.safe(error));
      const reason = analyticsBroker.safe(error);
      throw Object.assign(new Error(reason), { code: reason });
    }
  }

  async executeAnalyticsBackfill() {
    const prev = this.config.analytics.recentDays;
    const prevMode = this._analyticsBackfillMode;
    this.config.analytics.recentDays = this.config.analytics.backfillDays;
    this._analyticsBackfillMode = true;
    try {
      return await this.executeAnalyticsSync();
    } finally {
      this._analyticsBackfillMode = prevMode;
      this.config.analytics.recentDays = prev;
    }
  }

  async executeWhatsappTemplatesSync() {
    console.log('💬 Ejecutando sincronización de plantillas WhatsApp...');
    const syncLog = await SyncLog.create({
      job_type: 'whatsapp_templates_sync',
      status: 'running',
      start_time: new Date(),
      records_processed: 0
    });

    try {
      const queueResult = await enqueueSyncForAllWabas({ onlyPending: true });
      await syncLog.update({
        status: 'completed',
        end_time: new Date(),
        records_processed: 0,
        status_report: queueResult || { queued: true }
      });
      console.log('✅ Plantillas WhatsApp encoladas para sincronización');
      return { status: 'completed', ...(queueResult || { queued: true }) };
    } catch (error) {
      await syncLog.update({ status: 'failed', end_time: new Date(), error_message: error.message });
      console.error('❌ Error sincronizando plantillas WhatsApp:', error);
      throw error;
    }
  }

  async executeWhatsappTemplateAccountSync() {
    return enqueueSyncForAllWabas({ onlyAccountEvents: true });
  }

  async executeWhatsappPaymentQueueRecovery() {
    return require('../services/whatsappPaymentQueueRecovery.service').reconcile();
  }

  async executeWhatsappPhonesSync(payload = {}) {
    if (payload.mode === 'authorized') {
      return { status: 'completed', ...await require('../services/whatsappAuthorizedPhoneSync.service').run(payload) };
    }
    console.log('📱 Ejecutando sincronización de números WhatsApp...');
    const syncLog = await SyncLog.create({
      job_type: 'whatsapp_phones_sync',
      status: 'running',
      start_time: new Date(),
      records_processed: 0,
    });

    try {
      const result = await enqueueSyncPhonesForAllWabas({ mode: 'full' });
      await syncLog.update({
        status: 'completed',
        end_time: new Date(),
        records_processed: result?.queued || 0,
        status_report: result || { queued: 0 },
      });
      console.log(`✅ Números WhatsApp encolados para sincronización: ${result?.queued || 0}`);
      return { status: 'completed', ...(result || { queued: 0 }) };
    } catch (error) {
      await syncLog.update({
        status: 'failed',
        end_time: new Date(),
        error_message: error.message,
      });
      console.error('❌ Error sincronizando números WhatsApp:', error);
      throw error;
    }
  }

  async executeAnalyticsBackfillForProperties(propertyMappings = []) {
    if (!Array.isArray(propertyMappings) || propertyMappings.length === 0) {
      throw new Error('propertyMappings must contain at least one { clinicId, propertyId|propertyName }');
    }
    const mappingsByClinic = new Map();
    propertyMappings.forEach((item) => {
      const clinicId = item?.clinicId ?? item?.clinicaId;
      if (!clinicId) return;
      if (!mappingsByClinic.has(clinicId)) {
        mappingsByClinic.set(clinicId, { ids: [], names: [] });
      }
      const group = mappingsByClinic.get(clinicId);
      if (item?.propertyId) { group.ids.push(Number(item.propertyId)); }
      if (item?.propertyName) { group.names.push(String(item.propertyName)); }
    });
    if (!mappingsByClinic.size) {
      throw new Error('propertyMappings must include clinicId for every targeted property');
    }
    const prev = this.config.analytics.recentDays;
    const prevMode = this._analyticsBackfillMode;
    this.config.analytics.recentDays = this.config.analytics.backfillDays;
    this._analyticsBackfillMode = true;
    try {
      const aggregate = {
        status: 'completed',
        processed: 0,
        report: { properties: 0, processedProperties: 0, rows: 0, dimensionRows: 0, dataQuality: [], errors: [] }
      };
      for (const [clinicId, mapping] of mappingsByClinic.entries()) {
        const result = await this.executeAnalyticsSync({
          propertyIds: mapping.ids,
          propertyNames: mapping.names,
          clinicId
        });
        const report = result?.report || {};
        aggregate.processed += Number(result?.processed || 0);
        aggregate.report.properties += Number(report.properties || 0);
        aggregate.report.processedProperties += Number(report.processedProperties || 0);
        aggregate.report.rows += Number(report.rows || result?.processed || 0);
        aggregate.report.dimensionRows += Number(report.dimensionRows || 0);
        aggregate.report.dataQuality.push(...(Array.isArray(report.dataQuality) ? report.dataQuality : []));
        aggregate.report.errors.push(...(Array.isArray(report.errors) ? report.errors : []));
      }
      if (aggregate.report.processedProperties === 0 && aggregate.report.errors.length > 0) aggregate.status = 'failed';
      return aggregate;
    } finally {
      this._analyticsBackfillMode = prevMode;
      this.config.analytics.recentDays = prev;
    }
  }

  async _mergeBusinessProfileLocation(location, rawPatch = {}, columnPatch = {}, options = {}) {
    const mappingId = Number(location?.id);
    if (!Number.isInteger(mappingId) || mappingId <= 0) {
      throw new Error('Ubicación Google Business Profile sin mapping persistente');
    }
    const merge = async (transaction) => {
      const locked = await ClinicBusinessLocation.findByPk(mappingId, {
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!locked) throw new Error('Ubicación Google Business Profile no encontrada');
      let currentRaw = locked.raw_payload;
      if (typeof currentRaw === 'string') {
        try {
          currentRaw = JSON.parse(currentRaw);
        } catch (_) {
          currentRaw = {};
        }
      }
      if (!currentRaw || typeof currentRaw !== 'object' || Array.isArray(currentRaw)) currentRaw = {};
      await locked.update({
        ...columnPatch,
        raw_payload: { ...currentRaw, ...(rawPatch || {}) },
      }, { transaction });
    };
    if (options.transaction) await merge(options.transaction);
    else await sequelize.transaction(merge);
    await location.reload(options.transaction ? { transaction: options.transaction } : {});
    return location;
  }

  _beginBusinessProfileObservation(location, accessToken, family) {
    const validate = businessProfileBroker.managed(location, accessToken)
      ? transaction => businessProfileBroker.assertRead(location, accessToken, { transaction, lock: transaction.LOCK.UPDATE })
      : null;
    return businessProfileCache.begin(location, family, validate);
  }

  async executeBusinessProfileSync(options = {}) {
    const {
      clinicId = null,
      locationIds = null,
      startDate = null,
      endDate = null,
      mappings = null,
      retryMappings = null,
    } = options;
    const jobType = this._localBackfillMode ? 'business_profile_backfill' : 'business_profile_sync';
    const syncLog = await SyncLog.create({ job_type: jobType, status: 'running', start_time: new Date(), records_processed: 0 });
    const report = { locations: 0, processed: 0, metricRows: 0, reviews: 0, posts: 0, media: 0, errors: [] };

    try {
      const where = { is_active: true };
      if (clinicId) {
        where.clinica_id = clinicId;
      }
      if (Array.isArray(locationIds) && locationIds.length) {
        where.location_id = { [Op.in]: locationIds.map((id) => String(id)).filter(Boolean) };
      }
      const locationConditions = [mappings, retryMappings].filter(Array.isArray).map(items => ({
        [Op.or]: items
          .filter(row => Number.isSafeInteger(row?.clinicId) && row.clinicId > 0 && typeof row.locationId === 'string' && row.locationId)
          .map(({ clinicId, locationId }) => ({ clinica_id: clinicId, location_id: locationId })),
      }));
      if (locationConditions.length) where[Op.and] = locationConditions;

      const locations = await ClinicBusinessLocation.findAll({
        where,
        order: [['last_synced_at', 'ASC'], ['id', 'ASC']],
      });
      report.locations = locations.length;
      const tokenByConnection = new Map();

      if (!locations.length) {
        await syncLog.update({ status: 'completed', end_time: new Date(), records_processed: 0, status_report: structuredClone(report) });
        console.log('ℹ️ businessProfileSync sin ubicaciones activas', { clinicId, locationIds });
        return { status: 'completed', processed: 0, report, syncLogId: syncLog.id };
      }

      const defaultEnd = new Date();
      defaultEnd.setHours(0, 0, 0, 0);
      defaultEnd.setDate(defaultEnd.getDate() - 1);
      const end = this._coerceDate(endDate) || defaultEnd;
      end.setHours(0, 0, 0, 0);
      const spanDays = Math.max(1, this._localBackfillMode ? this.config.local.backfillDays : this.config.local.recentDays);
      const start = this._coerceDate(startDate) || new Date(end);
      start.setDate(start.getDate() - (spanDays - 1));
      const startStr = this._formatDate(start);
      const endStr = this._formatDate(end);
      report.start = startStr;
      report.end = endStr;

      for (const location of locations) {
        try {
          const accessToken = await businessProfileBroker.prepare(location,
            id => this._ensureGoogleAccessToken(id), tokenByConnection);
          const sectionErrors = [];
          let details = null;
          try {
            details = await this._syncBusinessProfileLocationDetails(location, accessToken);
          } catch (sectionError) {
            if (detailsUnavailable(sectionError, businessProfileBroker.managed(location, accessToken))) {
              report.errors.push({ locationId: location.location_id, clinicaId: location.clinica_id,
                section: 'details', requiresConnection: true, message: 'Google no devuelve la ficha vinculada.' });
              continue;
            }
            sectionErrors.push({ section: 'details', message: sectionError.response?.data?.error?.message || sectionError.message });
          }
          try {
            await this._syncBusinessProfileVoiceOfMerchantState(location, accessToken);
          } catch (sectionError) {
            sectionErrors.push({ section: 'verification', message: sectionError.response?.data?.error?.message || sectionError.message });
          }
          const synchronize = async (section, call) => {
            try { return await call(); }
            catch (error) {
              sectionErrors.push({ section, message: error.response?.data?.error?.message || error.message });
              return null;
            }
          };
          const metricRows = await synchronize('metrics', () => this._syncBusinessProfileMetrics(location, accessToken, start, end));
          const reviews = await synchronize('reviews', () => this._syncBusinessProfileReviews(location, accessToken));
          const posts = await synchronize('posts', () => this._syncBusinessProfilePosts(location, accessToken));
          let media = null;
          try {
            media = await this._syncBusinessProfileMedia(location, accessToken);
          } catch (sectionError) {
            sectionErrors.push({ section: 'media', message: sectionError.response?.data?.error?.message || sectionError.message });
          }

          const synchronized = [details, metricRows, reviews, posts, media].some(result => result !== null);
          const coreSynchronized = [metricRows, reviews, posts].every(result => result !== null);
          if (coreSynchronized) report.processed += 1;
          report.metricRows += Number(metricRows || 0);
          report.reviews += Number(reviews || 0);
          report.posts += Number(posts || 0);
          report.media += Number(media || 0);
          for (const sectionError of sectionErrors) {
            report.errors.push({
              locationId: location.location_id,
              clinicaId: location.clinica_id,
              ...sectionError,
            });
            console.warn('⚠️ businessProfileSync sección parcial:', location.location_id, sectionError.section, sectionError.message);
          }
          const completedAt = new Date();
          await this._mergeBusinessProfileLocation(location, {
            ...(details ? { clinicaclick_details_synced_at: completedAt.toISOString() } : {}),
            ...(metricRows !== null ? { clinicaclick_metrics_synced_at: completedAt.toISOString() } : {}),
            ...(reviews !== null ? { clinicaclick_reviews_synced_at: completedAt.toISOString() } : {}),
            ...(posts !== null ? { clinicaclick_posts_synced_at: completedAt.toISOString() } : {}),
            ...(media !== null ? { clinicaclick_content_synced_at: completedAt.toISOString() } : {})
          }, {
            ...(synchronized ? { last_synced_at: completedAt } : {}),
            sync_status: !synchronized ? 'error' : sectionErrors.length ? 'partial' : 'completed'
          });
          if (coreSynchronized) await syncLog.update({ records_processed: report.processed, status_report: structuredClone(report) });

          if (this.config.local.betweenLocationsSleepMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, this.config.local.betweenLocationsSleepMs));
          }
        } catch (err) {
          const message = err.response?.data?.error?.message || err.message;
          report.errors.push({ locationId: location.location_id, clinicaId: location.clinica_id, message });
          console.error('❌ businessProfileSync location error:', location.location_id, message);
          try {
            await location.update({ sync_status: 'error' });
          } catch (_) {}
        }
      }

      if (report.errors.length) {
        const failure = buildBusinessProfileRetryResult({
          label: 'businessProfileSync',
          report,
          syncLogId: syncLog.id
        });
        await syncLog.update({
          status: 'failed',
          end_time: new Date(),
          records_processed: report.processed,
          error_message: failure.error_message,
          status_report: structuredClone(report)
        });
        console.error('❌ businessProfileSync finalizó con ubicaciones incompletas', report);
        return failure;
      }

      await syncLog.update({ status: 'completed', end_time: new Date(), records_processed: report.processed, status_report: structuredClone(report) });
      console.log('✅ businessProfileSync completado', report);
      return { status: 'completed', processed: report.processed, report, syncLogId: syncLog.id };
    } catch (error) {
      const message = error.response?.data?.error?.message || error.message;
      report.errors.push({ scope: 'job', message });
      const failure = buildBusinessProfileRetryResult({
        label: 'businessProfileSync',
        report,
        syncLogId: syncLog.id,
        fallbackMessage: `businessProfileSync: ${message}`
      });
      await syncLog.update({
        status: 'failed',
        end_time: new Date(),
        records_processed: report.processed,
        error_message: failure.error_message,
        status_report: structuredClone(report)
      });
      console.error('❌ Error en businessProfileSync:', error);
      return failure;
    }
  }

  async executeBusinessProfileReviewsSync(options = {}) {
    const {
      clinicId = null,
      locationIds = null,
      retryMappings = null,
      maxPages = this.config.local.reviewSyncMaxPages
    } = options;
    const syncLog = await SyncLog.create({ job_type: 'business_profile_reviews_sync', status: 'running', start_time: new Date(), records_processed: 0 });
    const report = { locations: 0, processed: 0, reviews: 0, errors: [], maxPages: Math.max(1, Number(maxPages || 1) || 1) };

    try {
      const where = { is_active: true };
      if (clinicId) {
        where.clinica_id = clinicId;
      }
      if (Array.isArray(locationIds) && locationIds.length) {
        where.location_id = { [Op.in]: locationIds.map((id) => String(id)).filter(Boolean) };
      }
      if (Array.isArray(retryMappings)) {
        where[Op.or] = retryMappings.map(({ clinicId, locationId }) => ({ clinica_id: clinicId, location_id: locationId }));
      }

      const locations = await ClinicBusinessLocation.findAll({ where });
      report.locations = locations.length;
      const tokenByConnection = new Map();

      if (!locations.length) {
        await syncLog.update({ status: 'completed', end_time: new Date(), records_processed: 0, status_report: structuredClone(report) });
        console.log('ℹ️ businessProfileReviewsSync sin ubicaciones activas', { clinicId, locationIds });
        return { status: 'completed', processed: 0, report, syncLogId: syncLog.id };
      }

      for (const location of locations) {
        if (profileUnavailable(location)) {
          report.errors.push({ locationId: location.location_id, clinicaId: location.clinica_id,
            section: 'reviews', requiresConnection: true, message: 'Revisa la conexión de esta ficha con Google.' });
          continue;
        }
        try {
          const accessToken = await businessProfileBroker.prepare(location,
            id => this._ensureGoogleAccessToken(id), tokenByConnection);
          const reviews = await this._syncBusinessProfileReviews(location, accessToken, {
            maxPages: report.maxPages,
            enqueueOnlyNewReviews: true
          });

          report.processed += 1;
          report.reviews += reviews;
          await this._mergeBusinessProfileLocation(location, {
            clinicaclick_reviews_synced_at: new Date().toISOString(),
            clinicaclick_reviews_sync_status: 'completed',
            clinicaclick_reviews_sync_error: null
          });
          await syncLog.update({ records_processed: report.processed, status_report: structuredClone(report) });

          if (this.config.local.betweenLocationsSleepMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, this.config.local.betweenLocationsSleepMs));
          }
        } catch (err) {
          const message = err.response?.data?.error?.message || err.message;
          report.errors.push({ locationId: location.location_id, clinicaId: location.clinica_id, message });
          console.error('❌ businessProfileReviewsSync location error:', location.location_id, message);
          try {
            await this._mergeBusinessProfileLocation(location, {
              clinicaclick_reviews_sync_status: 'error',
              clinicaclick_reviews_sync_error: message,
              clinicaclick_reviews_sync_failed_at: new Date().toISOString()
            });
          } catch (_) {}
        }
      }

      if (report.errors.length) {
        const failure = buildBusinessProfileRetryResult({
          label: 'businessProfileReviewsSync',
          report,
          syncLogId: syncLog.id
        });
        await syncLog.update({
          status: 'failed',
          end_time: new Date(),
          records_processed: report.processed,
          error_message: failure.error_message,
          status_report: structuredClone(report)
        });
        console.error('❌ businessProfileReviewsSync finalizó con ubicaciones incompletas', report);
        return failure;
      }

      await syncLog.update({ status: 'completed', end_time: new Date(), records_processed: report.processed, status_report: structuredClone(report) });
      console.log('✅ businessProfileReviewsSync completado', report);
      return { status: 'completed', processed: report.processed, report, syncLogId: syncLog.id };
    } catch (error) {
      const message = error.response?.data?.error?.message || error.message;
      report.errors.push({ scope: 'job', message });
      const failure = buildBusinessProfileRetryResult({
        label: 'businessProfileReviewsSync',
        report,
        syncLogId: syncLog.id,
        fallbackMessage: `businessProfileReviewsSync: ${message}`
      });
      await syncLog.update({
        status: 'failed',
        end_time: new Date(),
        records_processed: report.processed,
        error_message: failure.error_message,
        status_report: structuredClone(report)
      });
      console.error('❌ Error en businessProfileReviewsSync:', error);
      return failure;
    }
  }

  async executeBusinessProfileBackfill(options = {}) {
    const prevMode = this._localBackfillMode;
    this._localBackfillMode = true;
    try {
      return await this.executeBusinessProfileSync(options);
    } finally {
      this._localBackfillMode = prevMode;
    }
  }

  async executeBusinessProfileBackfillForLocations(locationMappings = [], retryMappings = null) {
    if (!Array.isArray(locationMappings) || locationMappings.length === 0) {
      throw new Error('locationMappings must contain at least one { clinicId, locationId }');
    }
    const mappingsByClinic = new Map();
    locationMappings.forEach((item) => {
      const clinicId = item?.clinicId ?? item?.clinicaId;
      const locationId = String(item?.locationId || '').trim();
      if (!clinicId || !locationId) return;
      if (!mappingsByClinic.has(clinicId)) mappingsByClinic.set(clinicId, new Set());
      mappingsByClinic.get(clinicId).add(locationId);
    });
    if (!mappingsByClinic.size) {
      throw new Error('locationMappings must include clinicId and locationId');
    }

    const aggregate = {
      status: 'completed',
      processed: 0,
      report: {
        locations: 0,
        processed: 0,
        metricRows: 0,
        reviews: 0,
        posts: 0,
        media: 0,
        errors: [],
        failedMappings: [],
        syncLogIds: [],
        failedSyncLogIds: []
      }
    };
    const failedMappings = new Map();
    let mustRetry = false;
    const retryKeys = retryMappings && new Set(retryMappings.map(({ clinicId, locationId }) => `${clinicId}:${locationId}`));
    for (const [clinicId, locationIds] of mappingsByClinic.entries()) {
      const requestedLocationIds = [...locationIds].filter(locationId => !retryKeys || retryKeys.has(`${clinicId}:${locationId}`));
      if (!requestedLocationIds.length) continue;
      let result;
      try {
        result = await this.executeBusinessProfileBackfill({
          clinicId,
          locationIds: requestedLocationIds
        });
      } catch (error) {
        result = {
          status: 'failed',
          retryable: true,
          error_message: error.message,
          report: {
            locations: requestedLocationIds.length,
            processed: 0,
            errors: [{ clinicaId: clinicId, message: error.message }]
          }
        };
      }
      const report = result?.report || {};
      const resultErrors = Array.isArray(report.errors) ? report.errors : [];
      aggregate.processed += Number(result?.processed || report.processed || 0);
      aggregate.report.locations += Number(report.locations || 0);
      aggregate.report.processed += Number(report.processed || result?.processed || 0);
      aggregate.report.metricRows += Number(report.metricRows || 0);
      aggregate.report.reviews += Number(report.reviews || 0);
      aggregate.report.posts += Number(report.posts || 0);
      aggregate.report.media += Number(report.media || 0);
      aggregate.report.errors.push(...resultErrors);
      if (result?.syncLogId) aggregate.report.syncLogIds.push(result.syncLogId);

      const groupFailed = result?.status === 'failed'
        || result?.retryable === true
        || resultErrors.length > 0;
      if (!groupFailed) continue;
      mustRetry ||= result.retryable !== false;
      if (result?.syncLogId) aggregate.report.failedSyncLogIds.push(result.syncLogId);

      const explicitFailedIds = new Set(resultErrors
        .map((entry) => String(entry?.locationId || '').trim())
        .filter(Boolean));
      const idsToReport = explicitFailedIds.size
        ? [...explicitFailedIds]
        : requestedLocationIds;
      for (const locationId of idsToReport) {
        const key = `${clinicId}:${locationId}`;
        failedMappings.set(key, {
          clinicId: Number(clinicId),
          locationId
        });
      }
    }

    aggregate.report.failedMappings = [...failedMappings.values()];
    if (failedMappings.size) {
      aggregate.status = 'failed';
      aggregate.retryable = mustRetry;
      aggregate.error_message = `businessProfileBackfillForLocations: ${aggregate.report.failedMappings.length} mappings terminaron con errores`;
      aggregate.syncLogId = aggregate.report.failedSyncLogIds[0]
        || aggregate.report.syncLogIds[0]
        || null;
    }
    return aggregate;
  }

  async executeCompetitionSync(options = {}) {
    const officialGlobalRequested = options.googleTransparencyMode === 'official_global';
    const officialRunKey = officialGlobalRequested
      ? (options.googleTransparencyRunKey || marketingCompetitionService.officialWeeklyRunKey())
      : null;
    const syncJobType = officialGlobalRequested
      ? 'competition_google_ads_weekly'
      : 'competition_sync';
    const previousOfficialRun = officialGlobalRequested
      ? await SyncLog.findOne({
        where: { job_type: syncJobType, status: 'completed' },
        order: [['id', 'DESC']],
      })
      : null;
    const syncLog = await SyncLog.create({
      job_type: syncJobType,
      status: 'running',
      start_time: new Date(),
      records_processed: 0
    });

    try {
      const jobRequestId = Number(options.jobRequestId || options.job_request_id || 0);
      if (Number.isInteger(jobRequestId) && jobRequestId > 0) {
        await jobRequestsService.setSyncLog(jobRequestId, syncLog.id);
      }
      const explicitClinicIds = Array.from(new Set([
        ...(Array.isArray(options.clinicIds) ? options.clinicIds : []),
        ...(Array.isArray(options.clinic_ids) ? options.clinic_ids : []),
        options.clinicId,
        options.clinicaId,
      ]
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value > 0)))
        .sort((left, right) => left - right);
      const groupId = Number(options.groupId || options.group_id || 0) || null;
      const scope = {
        isAll: !groupId && explicitClinicIds.length === 0,
        scope: groupId
          ? 'group'
          : (explicitClinicIds.length > 1 ? 'multi' : (explicitClinicIds.length === 1 ? 'clinic' : 'all')),
        clinicIds: explicitClinicIds,
        groupId,
        original: groupId
          ? `group:${groupId}`
          : (explicitClinicIds.length ? explicitClinicIds.join(',') : 'all')
      };

      const previousOfficialReport = previousOfficialRun?.status_report?.provider
        ?.google_ads_transparency?.official;
      if (
        officialGlobalRequested
        && previousOfficialReport?.status === 'completed'
        && previousOfficialReport?.run_key === officialRunKey
      ) {
        const report = {
          status: 'skipped',
          reason: 'official_weekly_run_already_completed',
          run_key: officialRunKey,
          previous_sync_log_id: previousOfficialRun.id,
        };
        await syncLog.update({
          status: 'completed',
          end_time: new Date(),
          records_processed: 0,
          status_report: report,
        });
        return { status: 'completed', processed: 0, report };
      }

      const result = await marketingCompetitionService.refreshCompetition(scope, {
        competitorIds: options.competitorIds || options.competitor_ids || null,
        googleTransparencyMode: options.googleTransparencyMode || 'fast',
        googleTransparencyRunKey: officialRunKey,
      });
      const report = result.report || {};
      await syncLog.update({
        status: report.errors?.length ? 'completed' : 'completed',
        end_time: new Date(),
        records_processed: report.processed || 0,
        status_report: report
      });
      console.log('✅ competitionSync completado', report);
      return { status: 'completed', processed: report.processed || 0, report };
    } catch (error) {
      await syncLog.update({
        status: 'failed',
        end_time: new Date(),
        error_message: error.message
      });
      console.error('❌ Error en competitionSync:', error);
      throw error;
    }
  }

  async executeGoogleDataManagerDiagnostics(options = {}) {
    const syncLog = await SyncLog.create({
      job_type: 'google_data_manager_diagnostics',
      status: 'running',
      start_time: new Date(),
      records_processed: 0
    });
    try {
      const jobRequestId = Number(options.jobRequestId || options.job_request_id || 0);
      if (Number.isInteger(jobRequestId) && jobRequestId > 0) {
        await jobRequestsService.setSyncLog(jobRequestId, syncLog.id);
      }
      const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
      const cadence = await resolveGoogleDataManagerDiagnosticsCadence({
        syncLogId: syncLog.id,
        SyncLogModel: SyncLog,
        now,
        forceControlPlane: options.force_control_plane === true || options.forceControlPlane === true,
        controlPlaneRequestedAt: options.control_plane_requested_at || options.controlPlaneRequestedAt || null,
      });
      const skippedControlPlanePhase = () => ({
        status: 'skipped',
        reason: 'adaptive_cadence_not_due',
        next_due_at: cadence.next_control_plane_at,
        updated: false,
        idempotent: true,
        errors: [],
        external_mutation_performed: false,
        google_ads_mutated: false,
      });

      let visitorChoicePersonalization = skippedControlPlanePhase();
      let internalActivation = {
        ...skippedControlPlanePhase(),
        ready: false,
      };
      let accountRollouts = skippedControlPlanePhase();
      if (cadence.control_plane_executed) {
        try {
          visitorChoicePersonalization = await reconcileVisitorChoicePersonalizationCapabilities({ now });
        } catch (error) {
          visitorChoicePersonalization = {
            status: 'error',
            scanned: 0,
            activated: 0,
            already_active: 0,
            errors: [{ reason: error.code || 'PERSONALIZATION_CAPABILITY_RECONCILIATION_ERROR' }],
            idempotent: false,
            grants_consent: false,
            external_mutation_performed: false,
            google_ads_mutated: false
          };
        }
        try {
          internalActivation = await reconcileEnhancedConversionsInternalActivation({ now });
        } catch (error) {
          internalActivation = {
            status: 'error',
            updated: false,
            idempotent: false,
            ready: false,
            error: {
              code: error.code || 'INTERNAL_ACTIVATION_RECONCILIATION_ERROR',
              message: 'Falló la reconciliación interna de Conversiones mejoradas'
            },
            external_mutation_performed: false,
            google_ads_mutated: false
          };
        }
        try {
          accountRollouts = await reconcileEnhancedConversionAccountRollouts({ now });
        } catch (error) {
          accountRollouts = { status: 'error', reason: error.code || 'enhanced_account_rollout_error' };
        }
      }
      let strategyReadinessReconciliation = {
        status: 'skipped',
        reason: cadence.control_plane_executed
          ? 'enhanced_activation_not_ready'
          : 'adaptive_cadence_not_due',
        next_due_at: cadence.next_control_plane_at,
        updated: false,
        idempotent: true,
        reconciled: 0,
        validate_only: true,
        external_mutation_performed: false,
        google_ads_mutated: false
      };
      let strategyReadinessError = null;
      if (
        cadence.control_plane_executed
        && ['activated', 'already_active'].includes(internalActivation.status)
        && internalActivation.ready === true
      ) {
        try {
          strategyReadinessReconciliation = await reconcileVerifiedConnectOnlyStrategyActivationReadiness({
            enhancedActivation: internalActivation,
            now
          });
        } catch (error) {
          strategyReadinessError = error;
          strategyReadinessReconciliation = {
            status: 'error',
            updated: false,
            idempotent: false,
            reconciled: 0,
            validate_only: true,
            error: {
              code: error.code || 'CONNECT_ONLY_STRATEGY_READINESS_RECONCILIATION_ERROR',
              message: 'Falló la reconciliación de readiness de las estrategias Mide y entiende'
            },
            external_mutation_performed: false,
            google_ads_mutated: false
          };
        }
      }
      const diagnostics = await reconcileGoogleDataManagerDiagnostics(options);
      const report = {
        ...diagnostics,
        cadence,
        visitor_choice_personalization_reconciliation: visitorChoicePersonalization,
        internal_enhanced_conversion_activation: internalActivation,
        enhanced_conversion_account_rollouts: accountRollouts,
        connect_only_strategy_readiness_reconciliation: strategyReadinessReconciliation
      };
      const jobStatus = (
        (report.errors > 0 && report.checked === report.errors)
        || visitorChoicePersonalization.status === 'error'
        || visitorChoicePersonalization.errors?.length > 0
        || internalActivation.status === 'error'
        || ['error', 'completed_with_errors'].includes(accountRollouts.status)
        || strategyReadinessReconciliation.status === 'error'
      ) ? 'failed' : 'completed';
      await syncLog.update({
        status: jobStatus,
        end_time: new Date(),
        records_processed: report.checked || 0,
        status_report: report
      });
      if (strategyReadinessError) {
        strategyReadinessError.code = strategyReadinessError.code
          || 'CONNECT_ONLY_STRATEGY_READINESS_RECONCILIATION_ERROR';
        strategyReadinessError.strategy_readiness_report = strategyReadinessReconciliation;
        throw strategyReadinessError;
      }
      return {
        status: jobStatus,
        processed: report.checked || 0,
        report,
        syncLogId: syncLog.id,
      };
    } catch (error) {
      await syncLog.update({
        status: 'failed',
        end_time: new Date(),
        error_message: error.message
      });
      throw error;
    }
  }

  async executeGoogleConversionGoalPolicyAudit() {
    return executePersistedGoalPolicyAudit();
  }

  async executeCampaignOptimizationEvaluation(options = {}) {
    const report = await evaluateDueCampaignOptimizationPolicies({
      now: options.now || new Date(),
    });
    const transitionQueue = await require('../services/guidedCampaignOptimizationJobs.service')
      .reconcileReadyGuidedLifecycleTransitions({
        candidates: report.ready_guided_transitions || [],
      });
    return {
      status: (
        (report.failed > 0 && report.evaluated === 0 && report.idempotent === 0)
        || transitionQueue.failed > 0
      )
        ? 'failed'
        : 'completed',
      processed: report.evaluated,
      report: { ...report, guided_transition_queue: transitionQueue },
      // La evaluación no muta Google. Las decisiones listas se delegan a
      // JobRequest duradero y cada worker exige preview+readback saludable.
      provider_mutation: null,
    };
  }

  async executeCampaignWorkspaceOptimizationRecovery() {
    return require('../services/campaignWorkspaceOptimizationExecution.service').recoverOptimizationRuns();
  }

  async executeCampaignWorkspaceDestinationRefresh(options = {}) {
    const { jobRequestId, ...payload } = options;
    return require('../services/campaignWorkspaceDestinationRefresh.service').enqueueDestinationRefreshes(payload, { jobRequestId });
  }

  async executeCampaignWorkspaceOptimizationEvaluation(options = {}) {
    const { jobRequestId, ...payload } = options;
    return require('../services/campaignWorkspaceOptimizationEvaluation.service').enqueueOptimizationEvaluations(payload, { jobRequestId });
  }

  async executeWebDomainReconciliation(options = {}) {
    return webDomainsService.reconcileDomains({
      jobRequestId: options.jobRequestId || null,
    });
  }

  async executeWebPublicationHealthMonitor(options = {}) {
    return webPublicationHealthMonitorService.runWebPublicationHealthMonitor({
      batchSize: options.batch_size || options.batchSize,
      jobRequestId: options.jobRequestId || null,
    });
  }

  async executeCampaignDestinationDriftAudit(options = {}) {
    return require('../services/campaignDestinationBindings.service').auditActiveDestinations(options);
  }

  async executeWebEventsAggregate(options = {}) {
    const syncLog = await SyncLog.create({
      job_type: 'web_events_aggregate',
      status: 'running',
      start_time: new Date(),
      records_processed: 0
    });

    try {
      const aggregate = await webEventsService.aggregateWebEvents(options);
      const cleanup = options.skipCleanup ? { deleted: 0, skipped: true } : await webEventsService.cleanupWebEvents();
      const report = { aggregate, cleanup };
      await syncLog.update({
        status: 'completed',
        end_time: new Date(),
        records_processed: aggregate.processed || 0,
        status_report: report
      });
      console.log('✅ webEventsAggregate completado', report);
      return { status: 'completed', processed: aggregate.processed || 0, report };
    } catch (error) {
      await syncLog.update({
        status: 'failed',
        end_time: new Date(),
        error_message: error.message
      });
      console.error('❌ Error en webEventsAggregate:', error);
      throw error;
    }
  }

  async _syncBusinessProfileMetrics(location, accessToken, start, end) {
    const locationName = this._normalizeBusinessProfilePerformanceLocation(location.location_id);
    if (!locationName) {
      throw new Error('Ubicación Google Business Profile sin location_id válido');
    }

    const params = this._buildBusinessProfileMetricParams(start, end);
    const response = businessProfileBroker.managed(location, accessToken)
      ? await businessProfileBroker.read(location, accessToken, 'metrics', { startDate: this._formatDate(start), endDate: this._formatDate(end) })
      : await syncHttp.get(
      `${GOOGLE_BUSINESS_PERFORMANCE_API}/${locationName}:fetchMultiDailyMetricsTimeSeries`,
      { params, headers: { Authorization: `Bearer ${accessToken}` } }
    );
    const containers = response.data?.multiDailyMetricTimeSeries
      || response.data?.multi_daily_metric_time_series
      || [];
    let rows = 0;

    for (const container of containers) {
      const seriesList = container.dailyMetricTimeSeries
        || container.daily_metric_time_series
        || [];
      for (const series of seriesList) {
        const metric = series.dailyMetric || series.daily_metric;
        if (!metric) {
          continue;
        }
        const datedValues = series.timeSeries?.datedValues
          || series.time_series?.dated_values
          || [];
        for (const point of datedValues) {
          const date = this._formatGoogleDateObject(point.date);
          if (!date) {
            continue;
          }
          // Performance API incluye a veces la fecha mas reciente sin un valor
          // consolidado. Ausencia no significa cero: guardarla como 0 dibujaba
          // una caida falsa en todas las fichas durante la ventana de reporte.
          const value = googleBusinessMetricPointValue(point);
          if (value === null) {
            continue;
          }
          const payload = {
            clinica_id: location.clinica_id,
            business_location_id: location.id,
            metric_type: metric,
            metric_subtype: this._stringifyMetricSubtype(series.dailySubEntityType || series.daily_sub_entity_type),
            date,
            value
          };
          if(businessProfileBroker.managed(location,accessToken))await sequelize.transaction(async transaction=>{
            await businessProfileBroker.assertRead(location,accessToken,{transaction,lock:transaction.LOCK.UPDATE});
            await this._upsertBusinessProfileDailyMetric(payload,{transaction});
          });
          else await this._upsertBusinessProfileDailyMetric(payload);
          rows += 1;
        }
      }
    }

    return rows;
  }

  async _syncBusinessProfileReviews(location, accessToken, options = {}) {
    const resourceBase = this._buildBusinessProfileV4LocationPath(location);
    if (!resourceBase) {
      throw new Error('Ubicación Google Business Profile sin accountName para sincronizar reseñas');
    }

    const observation = await this._beginBusinessProfileObservation(location, accessToken, 'reviews');
    const observationStartedAt = new Date();
    await this._expireOldBusinessProfileReviews(location);

    const maxPages = Math.max(1, Number(options.maxPages || 0) || Number.MAX_SAFE_INTEGER);
    const enqueueOnlyNewReviews = options.enqueueOnlyNewReviews === true;
    let nextPageToken = null;
    let processed = 0;
    let page = 0;
    const seenReviewNames = new Set();
    let expectedReviewCount = null;
    do {
      page += 1;
      const response = businessProfileBroker.managed(location, accessToken)
        ? await businessProfileBroker.read(location, accessToken, 'reviews', { pageToken: nextPageToken })
        : await syncHttp.get(`${GOOGLE_MY_BUSINESS_API}/${resourceBase}/reviews`, {
        params: { pageSize: 50, pageToken: nextPageToken || undefined },
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const reviews = response.data?.reviews || [];
      const observedAt = new Date();
      if (page === 1) {
        const providerTotal = Number(response.data?.totalReviewCount);
        if (Number.isInteger(providerTotal) && providerTotal >= 0) expectedReviewCount = providerTotal;
      }
      const reviewNames = reviews
        .map((review) => review.name || review.reviewId || null)
        .filter(Boolean);
      reviewNames.forEach((name) => seenReviewNames.add(String(name)));
      const { payloads, newReviewNames, pageHasChanges } = await businessProfileCache.commit(observation, async transaction => {
        if (page === 1) {
          const snapshot = require('../services/reviewScoreTrend.service').providerScoreSnapshot(location, response.data, observedAt);
          if (snapshot) await BusinessProfileDailyMetric.upsert(snapshot, { transaction });
        }
        const existingRows = reviewNames.length
          ? await BusinessProfileReview.findAll({ where: { review_name: { [Op.in]: reviewNames } }, transaction, lock: transaction.LOCK.UPDATE })
          : [];
        const existingByName = new Map(existingRows.map((row) => [String(row.review_name), row]));
        const payloads = [];
        const newReviewNames = [];
        let pageHasChanges = false;
        for (const review of reviews) {
          const reviewName = review.name || review.reviewId || null;
          if (!reviewName) {
            continue;
          }
          const starRating = this._normalizeGoogleStarRating(review.starRating);
          const reply = review.reviewReply || null;
          const payload = {
            clinica_id: location.clinica_id,
            business_location_id: location.id,
            review_name: reviewName,
            reviewer_name: review.reviewer?.displayName || review.reviewer?.name || null,
            reviewer_profile_photo_url: review.reviewer?.profilePhotoUrl || null,
            star_rating: starRating,
            comment: review.comment || null,
            create_time: review.createTime ? new Date(review.createTime) : null,
            update_time: review.updateTime ? new Date(review.updateTime) : null,
            review_state: review.reviewState || null,
            is_new: review.createTime ? (Date.now() - new Date(review.createTime).getTime()) <= 30 * MS_PER_DAY : false,
            is_negative: starRating > 0 && starRating <= 3,
            reply_comment: reply?.comment || null,
            reply_update_time: reply?.updateTime ? new Date(reply.updateTime) : null,
            has_reply: Boolean(reply?.comment),
            raw_payload: review
          };
          const existing = existingByName.get(String(reviewName));
          if(existing){
            if(!await require('../services/businessProfileBindingGeneration.service').preserveObservationOrigin({models:require('../../models'),mapping:location,existing,transaction}))continue;
            payload.clinica_id=existing.clinica_id;payload.business_location_id=existing.business_location_id;
          }
          payload.first_seen_at = existing?.first_seen_at || existing?.created_at || observedAt;
          payload.last_seen_at = observedAt;
          payload.google_missing_at = null;
          let shouldUpsert = false;
          if (!existing) {
            newReviewNames.push(reviewName);
            pageHasChanges = true;
            shouldUpsert = true;
          } else {
            const existingUpdatedAt = existing.update_time ? new Date(existing.update_time).getTime() : 0;
            const incomingUpdatedAt = payload.update_time ? new Date(payload.update_time).getTime() : 0;
            const existingReplyAt = existing.reply_update_time ? new Date(existing.reply_update_time).getTime() : 0;
            const incomingReplyAt = payload.reply_update_time ? new Date(payload.reply_update_time).getTime() : 0;
            // MySQL DATETIME in this schema drops provider milliseconds. A
            // sub-second difference must not make every 15-minute sync walk the
            // complete review history again.
            const timestampToleranceMs = 1000;
            if (
              incomingUpdatedAt > existingUpdatedAt + timestampToleranceMs
              || incomingReplyAt > existingReplyAt + timestampToleranceMs
              || Boolean(existing.has_reply) !== payload.has_reply
              || Number(existing.star_rating || 0) !== payload.star_rating
            ) {
              pageHasChanges = true;
              shouldUpsert = true;
            }
          }
          if (shouldUpsert) payloads.push(payload);
        }

        if (payloads.length) {
          await BusinessProfileReview.bulkCreate(payloads, {
            transaction,
            updateOnDuplicate: [
              'reviewer_name',
              'reviewer_profile_photo_url',
              'star_rating',
              'comment',
              'create_time',
              'update_time',
              'review_state',
              'is_new',
              'is_negative',
              'reply_comment',
              'reply_update_time',
              'has_reply',
              'raw_payload',
              'first_seen_at',
              'last_seen_at',
              'google_missing_at',
              'updated_at'
            ]
          });
        }
        // Observe unchanged reviews too, without treating them as new matches or
        // changing their content clock. Reappearing reviews retain their history.
        if (reviewNames.length) await BusinessProfileReview.update({
          first_seen_at: fn('COALESCE', col('first_seen_at'), col('created_at')),
          last_seen_at: observedAt,
          google_missing_at: null,
        }, { where: { business_location_id: location.id, review_name: { [Op.in]: reviewNames } }, transaction, silent: true });
        return { payloads, newReviewNames, pageHasChanges };
      });
      processed += payloads.length;

      const namesToEnqueue = enqueueOnlyNewReviews
        ? newReviewNames
        : payloads.filter(item=>Number(item.business_location_id)===Number(location.id)).map((item) => item.review_name).filter(Boolean);
      const rowsToEnqueue = namesToEnqueue.length
        ? await BusinessProfileReview.findAll({ where: { review_name: { [Op.in]: namesToEnqueue } } })
        : [];
      for (const reviewRow of rowsToEnqueue) {
        try {
          await googleReviewMatchService.enqueueBusinessProfileReviewMatch(reviewRow.id, {
            origin: enqueueOnlyNewReviews ? 'business_profile_reviews_sync' : 'business_profile_sync',
            priority: 'low'
          });
        } catch (error) {
          console.warn('⚠️ No se pudo encolar matching de reseña Google:', error.message);
        }
      }
      nextPageToken = response.data?.nextPageToken || null;
      if (enqueueOnlyNewReviews && !pageHasChanges) {
        nextPageToken = null;
      }
    } while (nextPageToken && page < maxPages);

    // Only a complete, count-consistent observation can establish absence.
    // Incremental/partial scans and provider failures never archive reviews.
    if (
      !enqueueOnlyNewReviews
      && !nextPageToken
      && expectedReviewCount !== null
      && seenReviewNames.size === expectedReviewCount
    ) {
      let afterId = 0, more = true;
      while (more) {
        const batch = await businessProfileCache.commit(observation, async transaction => {
          const observationIds=businessProfileBroker.managed(location,accessToken)
            ?await require('../services/businessProfileBindingGeneration.service').observationMappingIds({models:require('../../models'),mapping:location,transaction}):[Number(location.id)];
          const storedRows = await BusinessProfileReview.findAll({
            where: { business_location_id: { [Op.in]:observationIds }, id: { [Op.gt]: afterId } },
            attributes: ['id', 'review_name', 'google_missing_at'], order: [['id', 'ASC']], limit: 500,
            raw: true, transaction, lock: transaction.LOCK.UPDATE,
          });
          const staleIds = storedRows.filter(row => !row.google_missing_at && !seenReviewNames.has(String(row.review_name)))
            .map(row => Number(row.id));
          if (staleIds.length) await BusinessProfileReview.update({ google_missing_at: new Date() }, {
            where: { id: { [Op.in]: staleIds }, google_missing_at: null }, transaction, silent: true,
          });
          return { lastId: Number(storedRows.at(-1)?.id || afterId), more: storedRows.length === 500 };
        });
        afterId = batch.lastId; more = batch.more;
      }
      await businessProfileCache.commit(observation, transaction => this._mergeBusinessProfileLocation(location, {
        clinicaclick_reviews_complete_synced_at: observationStartedAt.toISOString(),
        clinicaclick_reviews_complete_count: expectedReviewCount,
      }, {}, { transaction }));
    }

    return processed;
  }

  async _expireOldBusinessProfileReviews(location, now = new Date()) {
    const businessLocationId = Number(location?.id);
    if (!Number.isInteger(businessLocationId) || businessLocationId <= 0) return 0;
    const cutoff = new Date(new Date(now).getTime() - 30 * MS_PER_DAY);
    const [affectedRows] = await BusinessProfileReview.update({ is_new: false }, {
      where: {
        business_location_id: businessLocationId,
        is_new: true,
        create_time: { [Op.lt]: cutoff }
      }
    });
    return Number(affectedRows || 0);
  }

  async _syncBusinessProfilePosts(location, accessToken) {
    const resourceBase = this._buildBusinessProfileV4LocationPath(location);
    if (!resourceBase) {
      throw new Error('Ubicación Google Business Profile sin accountName para sincronizar publicaciones');
    }

    let nextPageToken = null;
    let processed = 0;
    do {
      const response = businessProfileBroker.managed(location, accessToken)
        ? await businessProfileBroker.read(location, accessToken, 'posts', { pageToken: nextPageToken })
        : await syncHttp.get(`${GOOGLE_MY_BUSINESS_API}/${resourceBase}/localPosts`, {
        params: { pageSize: 100, pageToken: nextPageToken || undefined },
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const posts = response.data?.localPosts || [];
      for (const post of posts) {
        const postName = post.name || null;
        if (!postName) {
          continue;
        }
        const media = Array.isArray(post.media) && post.media.length ? post.media[0] : null;
        const payload = {
          clinica_id: location.clinica_id,
          business_location_id: location.id,
          post_name: postName,
          summary: post.summary || null,
          topic_type: post.topicType || null,
          call_to_action_type: post.callToAction?.actionType || null,
          call_to_action_url: post.callToAction?.url || null,
          media_url: media?.googleUrl || media?.sourceUrl || null,
          create_time: post.createTime ? new Date(post.createTime) : null,
          update_time: post.updateTime ? new Date(post.updateTime) : null,
          event_start_time: post.event?.schedule?.startDate ? this._dateFromGoogleDateObject(post.event.schedule.startDate) : null,
          event_end_time: post.event?.schedule?.endDate ? this._dateFromGoogleDateObject(post.event.schedule.endDate) : null,
          visibility_state: post.state || post.visibilityState || null,
          raw_payload: post
        };
        await sequelize.transaction(async transaction=>{
          if(businessProfileBroker.managed(location,accessToken))await businessProfileBroker.assertRead(location,accessToken,{transaction,lock:transaction.LOCK.UPDATE});
          const existing = await BusinessProfilePost.findOne({ where: { post_name: postName },transaction,lock:transaction.LOCK.UPDATE });
          if (existing) {
            if(!await require('../services/businessProfileBindingGeneration.service').preserveObservationOrigin({models:require('../../models'),mapping:location,existing,transaction}))return;
            const {clinica_id:_clinic,business_location_id:_location,...observed}=payload;
            await existing.update(observed,{transaction});
          } else await BusinessProfilePost.create(payload,{transaction});
        });
        processed += 1;
      }
      nextPageToken = response.data?.nextPageToken || null;
    } while (nextPageToken);

    return processed;
  }

  async _syncBusinessProfileMedia(location, accessToken) {
    const resourceBase = this._buildBusinessProfileV4LocationPath(location);
    if (!resourceBase) {
      throw new Error('Ubicación Google Business Profile sin accountName para sincronizar fotos');
    }

    const observation = await this._beginBusinessProfileObservation(location, accessToken, 'media');
    const mediaItems = [];
    let nextPageToken = null;
    do {
      const response = businessProfileBroker.managed(location, accessToken)
        ? await businessProfileBroker.read(location, accessToken, 'media', { pageToken: nextPageToken })
        : await syncHttp.get(`${GOOGLE_MY_BUSINESS_API}/${resourceBase}/media`, {
        params: { pageSize: 100, pageToken: nextPageToken || undefined },
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      mediaItems.push(...(Array.isArray(response.data?.mediaItems) ? response.data.mediaItems : []));
      nextPageToken = response.data?.nextPageToken || null;
    } while (nextPageToken);

    await businessProfileCache.commit(observation, transaction => this._mergeBusinessProfileLocation(location, {
      clinicaclick_media_items: mediaItems,
      clinicaclick_content_synced_at: new Date().toISOString()
    }, {}, { transaction }));
    return mediaItems.length;
  }

  async _syncBusinessProfileLocationDetails(location, accessToken) {
    const observation = await this._beginBusinessProfileObservation(location, accessToken, 'details');
    let rawPayload = location.raw_payload;
    if (typeof rawPayload === 'string') {
      try {
        rawPayload = JSON.parse(rawPayload);
      } catch (_) {
        rawPayload = {};
      }
    }
    if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) rawPayload = {};
    const accountName = location.broker_read_asset_ref
      ? `accounts/${businessProfileBroker.binding(location).assetRef.split(':')[1]}`
      : rawPayload.accountName || rawPayload.account_name || null;
    const locationName = this._normalizeBusinessProfilePerformanceLocation(location.location_id);
    const locationId = locationName ? locationName.split('/').pop() : null;
    if (!accountName || !locationId) {
      throw new Error('Ubicación Google Business Profile sin accountName para sincronizar detalles');
    }

    const managed = businessProfileBroker.managed(location, accessToken);
    let response;
    try {
      response = managed
        ? await businessProfileBroker.read(location, accessToken, 'details', {})
        : await syncHttp.get(`${GOOGLE_BUSINESS_INFORMATION_API}/locations/${locationId}`, {
          params: { readMask: GOOGLE_BUSINESS_LOCATION_READ_MASK },
          headers: { Authorization: `Bearer ${accessToken}` }
        });
    } catch (error) {
      if (detailsUnavailable(error, managed)) {
        await businessProfileCache.commit(observation, transaction => this._mergeBusinessProfileLocation(location, {
          clinicaclick_unavailable_profile_binding: profileBinding(location),
        }, { sync_status: 'error' }, { transaction }));
      }
      throw error;
    }
    const details = response.data || {};
    const primaryCategory = details.primaryCategory?.displayName
      || details.categories?.primaryCategory?.displayName
      || details.primaryCategory?.name
      || details.categories?.primaryCategory?.name
      || location.primary_category
      || null;

    await businessProfileCache.commit(observation, transaction => this._mergeBusinessProfileLocation(location, {
      ...details,
      accountName,
      accountDisplayName: rawPayload.accountDisplayName || rawPayload.account_display_name || null,
      clinicaclick_unavailable_profile_binding: null,
    }, {
      location_name: details.title || details.locationName || location.location_name || null,
      store_code: details.storeCode || location.store_code || null,
      primary_category: primaryCategory,
      is_verified: typeof details.metadata?.hasVoiceOfMerchant === 'boolean'
        ? details.metadata.hasVoiceOfMerchant
        : (details.metadata?.verificationState
          ? String(details.metadata.verificationState).toUpperCase() === 'VERIFIED'
          : location.is_verified),
      is_suspended: Array.isArray(details.metadata?.suspensionReasons)
        ? details.metadata.suspensionReasons.length > 0
        : location.is_suspended
    }, { transaction }));

    return details;
  }

  async _syncBusinessProfileVoiceOfMerchantState(location, accessToken) {
    const locationName = this._normalizeBusinessProfilePerformanceLocation(location.location_id);
    if (!locationName) {
      throw new Error('Ubicación Google Business Profile sin location_id para consultar verificación');
    }
    const response = businessProfileBroker.managed(location, accessToken)
      ? await businessProfileBroker.read(location, accessToken, 'verification', {})
      : await syncHttp.get(
      `${GOOGLE_BUSINESS_VERIFICATIONS_API}/${locationName}/VoiceOfMerchantState`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    const state = response.data && typeof response.data === 'object' ? response.data : {};
    const recommendationReason = state.complyWithGuidelines?.recommendationReason || null;
    const columnPatch = {};
    if (typeof state.hasVoiceOfMerchant === 'boolean') {
      columnPatch.is_verified = state.hasVoiceOfMerchant;
    }
    if (recommendationReason === 'BUSINESS_LOCATION_SUSPENDED') {
      columnPatch.is_suspended = true;
    } else if (state.hasVoiceOfMerchant === true) {
      columnPatch.is_suspended = false;
    }
    await this._mergeBusinessProfileLocation(location, {
      clinicaclick_voice_of_merchant_state: state,
      clinicaclick_verification_synced_at: new Date().toISOString(),
    }, columnPatch);
    return state;
  }

  _buildBusinessProfileMetricParams(start, end) {
    const params = new URLSearchParams();
    for (const metric of GOOGLE_BUSINESS_DAILY_METRICS) {
      params.append('dailyMetrics', metric);
    }
    this._appendGoogleDateParams(params, 'daily_range.start_date', start);
    this._appendGoogleDateParams(params, 'daily_range.end_date', end);
    return params;
  }

  _appendGoogleDateParams(params, prefix, date) {
    const d = date instanceof Date ? new Date(date.getTime()) : new Date(date);
    params.append(`${prefix}.year`, String(d.getFullYear()));
    params.append(`${prefix}.month`, String(d.getMonth() + 1));
    params.append(`${prefix}.day`, String(d.getDate()));
  }

  async _upsertBusinessProfileDailyMetric(payload,options={}) {
    await BusinessProfileDailyMetric.upsert({
      ...payload,
      metric_subtype: payload.metric_subtype || ''
    },options);
  }

  _normalizeBusinessProfilePerformanceLocation(value) {
    const raw = String(value || '').trim();
    if (!raw) {
      return null;
    }
    const match = raw.match(/(?:^|\/)locations\/([^/]+)$/);
    const id = match ? match[1] : raw.replace(/^locations\//, '');
    return id ? `locations/${id}` : null;
  }

  _buildBusinessProfileV4LocationPath(location) {
    if (location.broker_read_asset_ref) {
      const [, accountId, locationId] = businessProfileBroker.binding(location).assetRef.split(':');
      return `accounts/${accountId}/locations/${locationId}`;
    }
    const rawPayload = location.raw_payload && typeof location.raw_payload === 'object'
      ? location.raw_payload
      : {};
    const accountName = rawPayload.accountName || rawPayload.account_name || null;
    const locationName = this._normalizeBusinessProfilePerformanceLocation(location.location_id);
    const locationId = locationName ? locationName.split('/').pop() : null;
    if (!accountName || !locationId) {
      return null;
    }
    return `${accountName}/locations/${locationId}`;
  }

  _formatGoogleDateObject(value) {
    if (!value) {
      return null;
    }
    const year = Number(value.year);
    const month = Number(value.month);
    const day = Number(value.day);
    if (!year || !month || !day) {
      return null;
    }
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  _dateFromGoogleDateObject(value) {
    const date = this._formatGoogleDateObject(value);
    return date ? new Date(date) : null;
  }

  _stringifyMetricSubtype(value) {
    if (!value) {
      return '';
    }
    if (typeof value === 'string') {
      return value;
    }
    try {
      return JSON.stringify(value);
    } catch (_) {
      return '';
    }
  }

  _normalizeGoogleStarRating(value) {
    const raw = String(value || '').trim().toUpperCase();
    const map = {
      ONE: 1,
      TWO: 2,
      THREE: 3,
      FOUR: 4,
      FIVE: 5
    };
    if (map[raw]) {
      return map[raw];
    }
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : 0;
  }

  async _assertSearchConsoleMapping(asset, credentials) {
    const fresh = await searchConsoleBroker.prepare(asset);
    if (!!fresh !== !!credentials.brokerContext) throw Object.assign(new Error('broker_binding_invalid'), { code: 'broker_binding_invalid' });
    if (!credentials.brokerContext) await googleLegacyCredentials.assert(credentials.connection);
  }

  async _readSearchConsole(asset, credentials, family, payload, { beforeExecute } = {}) {
    // Revalidate the independent registry even for a previously prepared token.
    await this._assertSearchConsoleMapping(asset, credentials);
    if (credentials.brokerContext) return searchConsoleBroker.read(asset, credentials.brokerContext, family, payload, { beforeExecute });
    return googleLegacyCredentials.request(credentials.connection, async () => {
      if (family === 'inspection') {
        const siteUrl = asset.siteUrl;
        const inspectionUrl = siteUrl.startsWith('http') ? siteUrl : 'https://' + siteUrl.replace('sc-domain:', '');
        return syncHttp.post('https://searchconsole.googleapis.com/v1/urlInspection/index:inspect', { siteUrl, inspectionUrl },
          { headers: { Authorization: `Bearer ${credentials.accessToken}` } });
      }
      if (!['timeseries', 'queries'].includes(family)) throw new Error('search_console_operation_invalid');
      const url = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(asset.siteUrl)}/searchAnalytics/query`;
      const budget = await beforeExecute?.();
      return syncHttp.post(url, { ...payload, dimensions: family === 'timeseries' ? ['date'] : ['date', 'query', 'page'], rowLimit: 25000 },
        { headers: { Authorization: `Bearer ${credentials.accessToken}` }, ...(budget ? { timeout: Math.min(SYNC_PROVIDER_HTTP_TIMEOUT_MS, budget.timeoutMs) } : {}) });
    });
  }

  async _ensureGoogleAccessToken(connectionId) {
    if (!connectionId) { throw new Error('Sin googleConnectionId en propiedad Analytics'); }
    const conn = await googleLegacyCredentials.load(connectionId);
    if (!conn) { throw new Error('GoogleConnection no encontrada'); }
    const accessToken = await ensureGoogleConnectionAccessToken(conn);
    return { accessToken, connection: conn };
  }

  async _runGaReport(credentials, property, body, family) {
    const fresh = await analyticsBroker.prepare(property);
    if (!!fresh !== !!credentials.analyticsContext) throw Object.assign(new Error('broker_binding_invalid'), { code: 'broker_binding_invalid' });
    if (credentials.analyticsContext) return analyticsBroker.read(property, credentials.analyticsContext, family,
      { startDate: body.dateRanges[0].startDate, endDate: body.dateRanges[0].endDate });
    const propertyName = property.propertyName;
    if (!propertyName) { throw new Error('Propiedad GA sin propertyName'); }
    const url = `https://analyticsdata.googleapis.com/v1beta/${propertyName}:runReport`;
    const resp = await googleLegacyCredentials.request(credentials.connection, () => syncHttp.post(url, body, { headers: { Authorization: `Bearer ${credentials.accessToken}` } }));
    return resp.data || {};
  }

  async _syncGaProperty(property, credentials, start, end) {
    const propertyName = property.propertyName;
    if (!propertyName) { throw new Error('Propiedad GA sin propertyName'); }
    const metrics = ['sessions', 'activeUsers', 'newUsers', 'conversions', 'totalRevenue'];
    const baseRequest = {
      dateRanges: [{ startDate: start, endDate: end }],
      dimensions: [{ name: 'date' }],
      metrics: metrics.map((name) => ({ name })),
      limit: 100000
    };
    const mainReport = await this._runGaReport(credentials, property, baseRequest, 'daily');
    const dataQuality = [];
    const noteReport = (family, response) => {
      if (credentials.analyticsContext && dataQuality.length && (response.metadata.currencyCode !== dataQuality[0].currencyCode
        || response.metadata.timeZone !== dataQuality[0].timeZone)) throw Object.assign(new Error('broker_response_invalid'), { code: 'broker_response_invalid' });
      if (credentials.analyticsContext) dataQuality.push({ family, rowCount: response.rowCount, returnedRows: response.rows.length,
        rowLimitReached: response.rowLimitReached, ...response.metadata });
    };
    noteReport('daily', mainReport);
    const rows = mainReport.rows || [];
    let inserted = 0;
    for (const row of rows) {
      const dateKey = this._normalizeGaDate(row.dimensionValues?.[0]?.value);
      if (!dateKey) { continue; }
      const metricValues = row.metricValues || [];
      const getMetric = (idx, fallback = 0) => {
        const entry = metricValues[idx];
        if (!entry || entry.value === undefined || entry.value === null || entry.value === '') { return fallback; }
        return Number(entry.value);
      };
      await WebGaDaily.upsert({
        clinica_id: property.clinicaId,
        property_id: property.id,
        date: dateKey,
        sessions: Math.round(getMetric(0, 0)),
        active_users: Math.round(getMetric(1, 0)),
        new_users: Math.round(getMetric(2, 0)),
        conversions: Math.round(getMetric(3, 0)),
        total_revenue: metricValues[4]?.value !== undefined ? Number(metricValues[4].value) : null
      });
      inserted += 1;
    }
    const dimensionDefs = [
      { type: 'channel', dimension: 'sessionDefaultChannelGroup' },
      { type: 'source_medium', dimension: 'sessionSourceMedium' },
      { type: 'device', dimension: 'deviceCategory' },
      { type: 'country', dimension: 'country' },
      { type: 'city', dimension: 'city' },
      { type: 'language', dimension: 'language' },
      { type: 'gender', dimension: 'userGender' },
      { type: 'age', dimension: 'userAgeBracket' }
    ];
    let dimensionRows = 0;
    for (const def of dimensionDefs) {
      try {
        const body = {
          dateRanges: [{ startDate: start, endDate: end }],
          dimensions: [{ name: 'date' }, { name: def.dimension }],
          metrics: metrics.map((name) => ({ name })),
          limit: 100000,
          orderBys: [{ dimension: { dimensionName: 'date' } }]
        };
        const resp = await this._runGaReport(credentials, property, body, def.type);
        noteReport(def.type, resp);
        const dRows = resp.rows || [];
        for (const row of dRows) {
          const dateKey = this._normalizeGaDate(row.dimensionValues?.[0]?.value);
          if (!dateKey) { continue; }
          const dimensionValue = row.dimensionValues?.[1]?.value || '(not set)';
          const metricValues = row.metricValues || [];
          const getMetric = (idx, fallback = 0) => {
            const entry = metricValues[idx];
            if (!entry || entry.value === undefined || entry.value === null || entry.value === '') { return fallback; }
            return Number(entry.value);
          };
          await WebGaDimensionDaily.upsert({
            clinica_id: property.clinicaId,
            property_id: property.id,
            date: dateKey,
            dimension_type: def.type,
            dimension_value: dimensionValue,
            sessions: Math.round(getMetric(0, 0)),
            active_users: Math.round(getMetric(1, 0)),
            conversions: Math.round(getMetric(3, 0)),
            total_revenue: metricValues[4]?.value !== undefined ? Number(metricValues[4].value) : null
          });
          dimensionRows += 1;
        }
      } catch (err) {
        const reason = analyticsBroker.safe(err);
        if (credentials.analyticsContext || reason.startsWith('broker_') || reason === 'analytics_read_failed'
          || ['google_oauth_legacy_closed', 'google_connection_changed', 'google_connection_missing'].includes(reason)) throw err;
        console.warn(`⚠️ GA dimension ${def.type} error`, reason);
      }
    }
    return { rows: inserted, dimensionRows, dataQuality };
  }

  _coerceDate(value) {
    if (!value) { return null; }
    if (value instanceof Date) { return new Date(value.getTime()); }
    if (typeof value === 'string') {
      const normalized = /^\d{8}$/.test(value) ? `${value.slice(0,4)}-${value.slice(4,6)}-${value.slice(6,8)}` : value;
      const dt = new Date(normalized);
      if (!isNaN(dt.getTime())) { return dt; }
    }
    return null;
  }

  _formatDate(date) {
    const d = date instanceof Date ? new Date(date.getTime()) : new Date(date);
    d.setHours(0, 0, 0, 0);
    const y = d.getFullYear();
    const m = `${d.getMonth() + 1}`.padStart(2, '0');
    const day = `${d.getDate()}`.padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  _normalizeGaDate(value) {
    if (!value) { return null; }
    if (/^\d{8}$/.test(value)) {
      return `${value.slice(0,4)}-${value.slice(4,6)}-${value.slice(6,8)}`;
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return value;
    }
    try {
      const d = new Date(value);
      if (!isNaN(d.getTime())) {
        return this._formatDate(d);
      }
    } catch (err) {
      return null;
    }
    return null;
  }

  async executeWebBackfillForSites(siteMappings = []) {
    return scAdmission.run(require('../../models').sequelize, () => this._admittedexecuteWebBackfillForSites(siteMappings));
  }

  async _admittedexecuteWebBackfillForSites(siteMappings = []) {
    if (!Array.isArray(siteMappings) || siteMappings.length === 0) {
      throw new Error('siteMappings must contain at least one { clinicId, siteUrl } pair');
    }
    const prev = this.config.web.recentDays;
    const prevMode = this._webBackfillMode;
    this.config.web.recentDays = scIngest.backfillDays(this.config.web, process.env);
    this._webBackfillMode = true;
    try {
      return await this.executeWebSync({ siteMappings });
    } finally {
      this._webBackfillMode = prevMode;
      this.config.web.recentDays = prev;
    }
  }


  //  Usar la variable extraída:
async syncAssetMetrics(asset) {
  let processed = 0;

  // Token preferente: pageAccessToken y fallback al de usuario
  const accessToken = asset.pageAccessToken || asset.metaConnection?.accessToken;
  if (!accessToken) {
    throw new Error(`Asset ${asset.id} sin token disponible (page/user)`);
  }

  // Ventana de sincronización: últimos N días hasta ayer (por defecto 7)
  const days = parseInt(process.env.METRICS_SYNC_DAYS || '7', 10);
  const end = new Date();
  end.setHours(0,0,0,0); // día cerrado
  end.setDate(end.getDate() - 1); // hasta ayer
  const start = new Date(end);
  start.setDate(start.getDate() - (Math.max(1, days) - 1));

  switch (asset.assetType) {
    case 'facebook_page': {
      try {
        const result = await controllerSyncFacebookPageMetrics(asset, accessToken, start, end);
        processed = typeof result === 'number' ? result : (result?.recordsProcessed || 0);
      } catch (e) {
        console.error(`❌ Error en sync (FB Page) para asset ${asset.id}:`, e.message);
        throw e;
      }
      break;
    }
    case 'instagram_business': {
      try {
        const result = await controllerSyncInstagramMetrics(asset, accessToken, start, end);
        processed = typeof result === 'number' ? result : (result?.recordsProcessed || 0);
      } catch (e) {
        console.error(`❌ Error en sync (IG Business) para asset ${asset.id}:`, e.message);
        throw e;
      }
      break;
    }
    case 'ad_account':
      console.log(`ℹ️ Ad Account ${asset.metaAssetName}: Métricas de anuncios gestionadas en jobs de Ads.`);
      processed = 0;
      break;
    default:
      console.log(`⚠️ Tipo de asset no soportado: ${asset.assetType}`);
      processed = 0;
  }

  return processed;
}

/**
 * Sincronizar métricas de Facebook Page
 * FUNCIÓN COMPLETA Y CORREGIDA - REEMPLAZAR COMPLETAMENTE
 */
async syncFacebookPageMetrics(asset) {
  console.log(`📘 Sincronizando métricas de Facebook: ${asset.metaAssetName}`);

  try {
    // Obtener número total de seguidores actuales
    const response = await metaGet(`${asset.metaAssetId}`, {
      params: { fields: 'fan_count' },
      accessToken: asset.pageAccessToken,
      source: 'scheduled_metrics',
      operation: 'facebook_page_fan_count',
    });

    const fanCount = response.data?.fan_count;
    if (fanCount === undefined) {
      throw new Error('Respuesta de API inválida al obtener fan_count');
    }

    const date = new Date();
    date.setHours(0, 0, 0, 0);

    const prevDate = new Date(date);
    prevDate.setDate(prevDate.getDate() - 1);

    const prevStats = await SocialStatsDaily.findOne({
      where: {
        clinica_id: asset.clinicaId,
        asset_id: asset.id,
        date: prevDate
      }
    });

    const followersDay = fanCount - (prevStats ? prevStats.followers : 0);

    await SocialStatsDaily.upsert({
      clinica_id: asset.clinicaId,
      asset_id: asset.id,
      asset_type: 'facebook_page',
      date: date.toISOString().split('T')[0],
      followers: fanCount,
      followers_day: followersDay
    });

    console.log(`✅ Facebook ${asset.metaAssetName}: métricas guardadas`);
    return 1;

  } catch (error) {
    console.error(`❌ Error sincronizando Facebook ${asset.metaAssetName}:`, error.message);
    console.error(`🔍 DEBUG: Error completo:`, error.response?.data || error);
    throw error;
  }
}




  /**
   * Sincroniza métricas de Instagram Business
   */
  async syncInstagramMetrics(asset) {
  console.log(`📷 Sincronizando métricas de Instagram: ${asset.metaAssetName}`);

  try {
    const until = Math.floor(Date.now() / 1000);
    const since = until - 30 * 24 * 60 * 60; // últimos 30 días

    // Variación diaria de seguidores
    const followersDayResp = await metaGet(`${asset.metaAssetId}/insights`, {
      params: { metric: 'follower_count', period: 'day', since, until },
      accessToken: asset.pageAccessToken,
      source: 'scheduled_metrics',
      operation: 'instagram_follower_count',
    });

    const statsByDate = {};
    const followerValues = followersDayResp.data?.data?.[0]?.values || [];
    for (const value of followerValues) {
      const date = new Date(value.end_time);
      date.setHours(0, 0, 0, 0);
      const dateStr = date.toISOString().split('T')[0];

      statsByDate[dateStr] = {
        asset_id: asset.id,
        clinica_id: asset.clinicaId,
        asset_type: 'instagram_business',
        date: dateStr,
        followers_day: value.value || 0
      };
    }

    // Total actual de seguidores
    const followersTotalResp = await metaGet(`${asset.metaAssetId}`, {
      params: { fields: 'followers_count' },
      accessToken: asset.pageAccessToken,
      source: 'scheduled_metrics',
      operation: 'instagram_followers_total',
    });

    const currentFollowers = followersTotalResp.data?.followers_count || 0;

    // Reconstruir followers (solo si hay serie follower_count)
    const followerDates = Object.keys(statsByDate).sort();
    if (followerDates.length > 0) {
      let runningTotal = currentFollowers;
      for (let i = followerDates.length - 1; i >= 0; i--) {
        const dateStr = followerDates[i];
        statsByDate[dateStr].followers = runningTotal;
        runningTotal -= statsByDate[dateStr].followers_day || 0;
      }
    }

    // Alcance diario a nivel de cuenta (IG User Insights)
    try {
      const reachResp = await metaGet(`${asset.metaAssetId}/insights`, {
        params: { metric: 'reach', period: 'day', since, until },
        accessToken: asset.pageAccessToken,
        source: 'scheduled_metrics',
        operation: 'instagram_reach',
      });
      const reachValues = reachResp.data?.data?.[0]?.values || [];
      for (const r of reachValues) {
        const d = new Date(r.end_time);
        d.setHours(0, 0, 0, 0);
        const dStr = d.toISOString().split('T')[0];
        if (!statsByDate[dStr]) {
          statsByDate[dStr] = {
            asset_id: asset.id,
            clinica_id: asset.clinicaId,
            asset_type: 'instagram_business',
            date: dStr
          };
        }
        statsByDate[dStr].reach = r.value || 0;
      }
      console.log(`✅ Instagram ${asset.metaAssetName}: reach diario obtenido (${reachValues.length} días)`);
    } catch (e) {
      if (e?.code === 'META_RATE_LIMIT_PAUSED' || e?.metaRateLimited) throw e;
      console.warn(`⚠️ IG reach (user insights) no disponible:`, e.response?.data || e.message);
    }

    let processed = 0;
    const allDates = Object.keys(statsByDate).sort();
    for (const dateStr of allDates) {
      await SocialStatsDaily.upsert(statsByDate[dateStr]);
      processed++;
    }

    console.log(`✅ Instagram ${asset.metaAssetName}: ${processed} métricas guardadas (followers/alcance)`);
    return processed;

  } catch (error) {
    console.error(`❌ Error sincronizando Instagram ${asset.metaAssetName}:`, error.message);
    throw error;
  }
}

  /**
   * Job: Validación de tokens de acceso
   */
  async executeTokenValidation() {
    console.log('🔐 Iniciando validación de tokens de acceso...');
    
    const syncLog = await SyncLog.create({
      job_type: 'token_validation',
      status: 'running',
      start_time: new Date(),
      records_processed: 0
    });

    try {
      // Obtener todos los assets con tokens de página
      const assets = await ClinicMetaAsset.findAll({
        where: {
          pageAccessToken: { [Op.not]: null }
        }
      });

      console.log(`🔍 Validando ${assets.length} tokens...`);
      
      let validCount = 0;
      let invalidCount = 0;

      for (const asset of assets) {
        try {
          const isValid = await this.validateToken(asset.pageAccessToken, asset.metaAssetId);
          
          // Registrar resultado de validación en TokenValidations (por conexión)
          try {
            await TokenValidations.create({
              connection_id: asset.metaConnectionId,
              validation_date: new Date(),
              status: isValid ? 'valid' : 'invalid',
              error_message: isValid ? null : `Asset ${asset.id}: token de página inválido o expirado`
            });
          } catch (logErr) {
            console.error('❌ Error registrando validación de token:', logErr.message);
          }

          if (isValid) {
            validCount++;
          } else {
            invalidCount++;
            console.log(`⚠️ Token inválido para asset ${asset.id}`);
          }
          
          // Delay entre validaciones
          await new Promise(resolve => setTimeout(resolve, 1000));
          
        } catch (error) {
          if (error?.code === 'META_RATE_LIMIT_PAUSED' || error?.metaRateLimited) throw error;
          console.error(`❌ Error validando token para asset ${asset.id}:`, error.message);
          invalidCount++;
        }
      }

      // Actualizar log
      await syncLog.update({
        status: 'completed',
        end_time: new Date(),
        records_processed: assets.length,
        error_message: invalidCount > 0 ? `${invalidCount} tokens inválidos` : null
      });

      console.log(`✅ Validación completada: ${validCount} válidos, ${invalidCount} inválidos`);
      
      return {
        status: 'completed',
        valid: validCount,
        invalid: invalidCount
      };

    } catch (error) {
      await syncLog.update({
        status: 'failed',
        end_time: new Date(),
        error_message: error.message
      });

      throw error;
    }
  }

  /**
   * Valida un token de acceso específico
   */
  async validateToken(token, assetId) {
    try {
      const response = await metaGet(`${assetId}`, {
        params: { fields: 'id,name' },
        accessToken: token,
        timeout: 10000,
        source: 'scheduled_token_validation',
        operation: 'validate_asset_token',
      });

      return response.status === 200 && response.data.id;
      
    } catch (error) {
      if (error?.code === 'META_RATE_LIMIT_PAUSED' || error?.metaRateLimited) throw error;
      console.error(`❌ Token inválido para asset ${assetId}:`, error.message);
      return false;
    }
  }

  /**
   * Job: Limpieza de datos antiguos
   */
  async executeDataCleanup() {
    console.log('🧹 Iniciando limpieza de datos antiguos...');
    
    const syncLog = await SyncLog.create({
      job_type: 'data_cleanup',
      status: 'running',
      start_time: new Date(),
      records_processed: 0
    });

    try {
      let totalDeleted = 0;
      
      // Limpiar logs de sincronización antiguos
      const syncLogsDeleted = await this.cleanupSyncLogs();
      totalDeleted += syncLogsDeleted;
      
      // Limpiar validaciones de tokens antiguas
      const tokenValidationsDeleted = await this.cleanupTokenValidations();
      totalDeleted += tokenValidationsDeleted;
      
      // Limpiar métricas sociales muy antiguas (opcional)
      const socialStatsDeleted = await this.cleanupOldSocialStats();
      totalDeleted += socialStatsDeleted;

      // Elimina únicamente snapshots locales ya caducados. Las filas frescas
      // (7 días) y stale válidas (hasta 14 días) permanecen reutilizables.
      const competitionHeatmapsDeleted = await marketingCompetitionService.cleanupLocalHeatmapCache();
      totalDeleted += competitionHeatmapsDeleted;

      // Las consultas de visibilidad IA solo conservan el resultado local
      // durante su ventana declarada (30 dias por defecto). El proveedor se
      // invoca siempre con store=false; esta limpieza evita un histórico
      // indefinido también dentro de ClinicaClick.
      const aiVisibilityRunsDeleted = await marketingAiVisibilityService.cleanupExpiredRuns();
      totalDeleted += aiVisibilityRunsDeleted;

      // Snapshots materializados de Mi clínica: se regeneran a diario tras las
      // sincronizaciones nocturnas. La limpieza retira periodos antiguos o
      // versiones de informe ya sustituidas, pero no toca el mapa local.
      const marketingReportSnapshotsDeleted = await marketingReportOverviewCacheService.cleanupOverviewCache();
      totalDeleted += marketingReportSnapshotsDeleted;

      // Los borradores generados no aceptados conservan su procedencia durante
      // una ventana finita. La aceptación crea una entrada CMS independiente;
      // nunca se borra contenido aceptado desde esta limpieza.
      const webContentGenerationsDeleted = await webContentGenerationService.cleanupExpiredGenerations();
      totalDeleted += webContentGenerationsDeleted;

      // Las imágenes del editor se suben primero en cuarentena. El mismo
      // barrido durable y serializado retira del storage las que nunca llegaron
      // a registrarse, sin crear un cron paralelo ni exponer su object_key.
      const webEditorMediaCleanup = await webContentMediaService.cleanupExpiredQuarantinedMedia();
      totalDeleted += webEditorMediaCleanup.archived;
      if (webEditorMediaCleanup.failed.length > 0) {
        const error = new Error(
          `web_editor_media_cleanup_failed:${webEditorMediaCleanup.failed.length}`
        );
        error.details = { failed: webEditorMediaCleanup.failed };
        throw error;
      }

      // Actualizar log
      await syncLog.update({
        status: 'completed',
        end_time: new Date(),
        records_processed: totalDeleted
      });

      console.log(`✅ Limpieza completada: ${totalDeleted} registros eliminados`);
      
      return {
        status: 'completed',
        deleted: totalDeleted,
        breakdown: {
          syncLogs: syncLogsDeleted,
          tokenValidations: tokenValidationsDeleted,
          socialStats: socialStatsDeleted,
          competitionHeatmaps: competitionHeatmapsDeleted,
          aiVisibilityRuns: aiVisibilityRunsDeleted,
          marketingReportSnapshots: marketingReportSnapshotsDeleted,
          webContentGenerations: webContentGenerationsDeleted,
          webEditorMedia: webEditorMediaCleanup.archived,
          webEditorMediaFailed: webEditorMediaCleanup.failed.length
        }
      };

    } catch (error) {
      await syncLog.update({
        status: 'failed',
        end_time: new Date(),
        error_message: error.message
      });

      throw error;
    }
  }

  /**
   * Job: rotación y retención de logs técnicos PM2.
   * La programación solo crea el JobRequest; esta ejecución queda serializada
   * y auditada por el mismo orquestador durable que el resto de integraciones.
   */
  async executePm2LogRetention(payload = {}) {
    console.log('🧹 Iniciando rotación y retención de logs PM2...');
    const report = await runPm2LogRetention({
      retentionDays: payload.retentionDays || this.config.dataRetention.pm2Logs,
      directory: payload.directory || undefined,
      dryRun: payload.dryRun === true,
    });
    console.log(
      `✅ Logs PM2: ${report.files_rotated} rotados y ${report.files_deleted} eliminados `
      + `(retención ${report.retention_days} días)`
    );
    return report;
  }

  async executeOpsGlobalDiscovery() {
    return runOpsBridge({ scriptName: 'push_ops_global_discovery.js' });
  }

  async executeOpsSummary() {
    return runOpsBridge({ scriptName: 'push_ops_summary.js' });
  }

  async executeOpsGoogleBusinessProfile(payload = {}) {
    const onlyRequested = payload.onlyRequested === true;
    return runOpsBridge({
      scriptName: 'push_ops_google_business_profile.js',
      env: onlyRequested
        ? {
          OPS_GBP_ONLY_REQUESTED: true,
          OPS_GBP_LOCATION_LIMIT: 5,
          OPS_GBP_CONNECTION_EMAIL: 'carlos.hervas@modmarketing.net',
          OPS_GBP_REVIEW_MAX_PAGES: 4,
          OPS_GBP_POST_MAX_PAGES: 2,
        }
        : {
          OPS_GBP_DISCOVER_OFFICIAL_LOCATIONS: true,
          OPS_GBP_DISCOVER_LIMIT: 300,
          OPS_GBP_CONNECTION_EMAIL: 'carlos.hervas@modmarketing.net',
          OPS_GBP_REVIEW_MAX_PAGES: 4,
          OPS_GBP_POST_MAX_PAGES: 2,
          OPS_GBP_LOCATION_LIMIT: 50,
        },
    });
  }

  async executeOpsSearchConsole() {
    return runOpsBridge({
      scriptName: 'push_ops_search_console.js',
      env: {
        OPS_SEARCH_CONSOLE_CONNECTION_EMAIL: 'carlos.hervas@modmarketing.net',
        OPS_SEARCH_CONSOLE_SITE_LIMIT: 100,
        SEARCH_CONSOLE_ROW_LIMIT: 500,
        SEARCH_CONSOLE_LOOKBACK_DAYS: 7,
      },
    });
  }

  async executeCompetitionHeatmapRefresh(payload = {}) {
    return marketingCompetitionService.executeLocalRankingHeatmapRefresh(payload);
  }

  async executeMarketingReportsCacheRefresh(payload = {}) {
    const { __testing: reportsTesting } = require('../controllers/marketingReports.controller');
    return marketingReportOverviewCacheService.refreshOverviewSnapshots({
      ...payload,
      buildOverviewPayload: reportsTesting.buildOverviewPayload,
      buildRange: reportsTesting.buildRange,
      prepareOverviewSnapshot: reportsTesting.prepareOverviewSnapshot,
    });
  }

  /**
   * Limpia logs de sincronización antiguos
   */
  async cleanupSyncLogs() {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - this.config.dataRetention.syncLogs);
    
    const deleted = await SyncLog.destroy({
      where: {
        created_at: { [Op.lt]: cutoffDate }
      }
    });

    console.log(`🗑️ Eliminados ${deleted} logs de sincronización antiguos (>${this.config.dataRetention.syncLogs} días)`);
    return deleted;
  }

  /**
   * Limpia validaciones de tokens antiguas
   */
  async cleanupTokenValidations() {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - this.config.dataRetention.tokenValidations);
    
    const deleted = await TokenValidations.destroy({
      where: {
        validation_date: { [Op.lt]: cutoffDate }
      }
    });

    console.log(`🗑️ Eliminadas ${deleted} validaciones de tokens antiguas (>${this.config.dataRetention.tokenValidations} días)`);
    return deleted;
  }

  /**
   * Limpia métricas sociales muy antiguas
   */
  async cleanupOldSocialStats() {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - this.config.dataRetention.socialStats);
    
    const deleted = await SocialStatsDaily.destroy({
      where: {
        created_at: { [Op.lt]: cutoffDate }
      }
    });

    console.log(`🗑️ Eliminadas ${deleted} métricas sociales antiguas (>${this.config.dataRetention.socialStats} días)`);
    return deleted;
  }

  /**
   * Job: Barrido funcional de automatizaciones críticas
   */
async executeAutomationHealthCheck() {
  console.log('🧭 Ejecutando barrido de salud de automatizaciones...');

  const syncLog = await SyncLog.create({
    job_type: 'automation_health_check',
    status: 'running',
    start_time: new Date(),
    records_processed: 0
  });

  const now = new Date();
  const runtimeNamespace = process.env.JOB_RUNTIME_NAMESPACE || process.env.RUNTIME_NAMESPACE || (process.env.PORT ? `port:${process.env.PORT}` : null);
  const lookbackHours = Math.max(1, parseInt(process.env.JOBS_AUTOMATION_HEALTH_LOOKBACK_HOURS || '24', 10));
  const staleRunningMinutes = Math.max(5, parseInt(process.env.JOBS_AUTOMATION_HEALTH_STALE_RUNNING_MINUTES || '30', 10));
  const overdueGraceMinutes = Math.max(5, parseInt(process.env.JOBS_AUTOMATION_HEALTH_OVERDUE_GRACE_MINUTES || '15', 10));
  const fallbackSince = new Date(now.getTime() - lookbackHours * 60 * 60 * 1000);
  let since = fallbackSince;
  let sinceSource = 'configured_lookback';
  let previousSweepId = null;
  const staleBefore = new Date(now.getTime() - staleRunningMinutes * 60 * 1000);
  const overdueBefore = new Date(now.getTime() - overdueGraceMinutes * 60 * 1000);
  const automationJobTypes = ['automations_v2_execute', 'appointment_automation_schedule_fire'];

  const parseReport = (value) => {
    if (!value) return {};
    if (typeof value === 'object') return value;
    try {
      return JSON.parse(value);
    } catch {
      return {};
    }
  };

  const issues = [];
  const addIssue = (issue) => {
    issues.push({
      severity: issue.severity || 'critical',
      type: issue.type,
      title: issue.title,
      detail: issue.detail,
      data: issue.data || {}
    });
  };

  const buildExecutionData = (execution) => {
    const failedLog = Array.isArray(execution.logs) ? execution.logs[0] : null;
    return {
      execution_id: execution.id,
      status: execution.status,
      clinic_id: execution.clinic_id,
      clinic_name: execution.clinic?.nombre_clinica || null,
      template_version_id: execution.template_version_id,
      template_name: execution.templateVersion?.name || null,
      template_key: execution.templateVersion?.template_key || null,
      template_version: execution.templateVersion?.version || null,
      trigger_type: execution.trigger_type,
      trigger_entity_type: execution.trigger_entity_type,
      trigger_entity_id: execution.trigger_entity_id,
      current_node_id: execution.current_node_id,
      wait_until: execution.wait_until,
      updated_at: execution.updated_at,
      last_error: execution.last_error || failedLog?.error_message || null,
      failed_node_id: failedLog?.node_id || null,
      failed_node_type: failedLog?.node_type || null
    };
  };

  const buildJobData = (job) => ({
    job_request_id: job.id,
    type: job.type,
    status: job.status,
    priority: job.priority,
    origin: job.origin,
    attempts: job.attempts,
    max_attempts: job.max_attempts,
    next_run_at: job.next_run_at,
    completed_at: job.completed_at,
    updated_at: job.updated_at,
    error_message: job.error_message,
    result_summary: job.result_summary || null,
    payload: job.payload || {}
  });

  try {
    const previousSweepCandidates = await SyncLog.findAll({
      where: {
        job_type: 'automation_health_check',
        id: { [Op.ne]: syncLog.id },
        start_time: { [Op.lt]: now }
      },
      order: [['start_time', 'DESC']],
      limit: 20
    });
    const previousSweep = previousSweepCandidates.find((candidate) => {
      const report = parseReport(candidate.status_report);
      return report.runtime_namespace && runtimeNamespace && report.runtime_namespace === runtimeNamespace;
    });
    if (previousSweep?.start_time) {
      const previousStart = new Date(previousSweep.start_time);
      if (!Number.isNaN(previousStart.getTime()) && previousStart > fallbackSince) {
        since = previousStart;
        sinceSource = 'previous_sweep';
        previousSweepId = previousSweep.id;
      }
    }

    const failedExecutions = await FlowExecutionV2.findAll({
      where: {
        status: { [Op.in]: ['failed', 'dead_letter'] },
        updated_at: { [Op.gte]: since }
      },
      include: [
        { model: AutomationFlowTemplateV2, as: 'templateVersion', attributes: ['id', 'name', 'template_key', 'version', 'trigger_type'] },
        { model: Clinica, as: 'clinic', attributes: ['id_clinica', 'nombre_clinica'] },
        {
          model: FlowExecutionLogV2,
          as: 'logs',
          required: false,
          separate: true,
          where: { status: 'error' },
          attributes: ['id', 'node_id', 'node_type', 'error_message', 'started_at', 'finished_at'],
          order: [['id', 'DESC']],
          limit: 1
        }
      ],
      order: [['updated_at', 'DESC']],
      limit: 50
    });

    failedExecutions.forEach((execution) => {
      const data = buildExecutionData(execution);
      addIssue({
        type: 'flow_execution_failed',
        title: `Flujo fallido: ${data.template_name || data.template_key || `#${data.template_version_id}`}`,
        detail: data.last_error || 'La ejecución quedó marcada como fallida sin detalle.',
        data
      });
    });

    const staleRunningExecutions = await FlowExecutionV2.findAll({
      where: {
        status: 'running',
        updated_at: { [Op.between]: [since, staleBefore] }
      },
      include: [
        { model: AutomationFlowTemplateV2, as: 'templateVersion', attributes: ['id', 'name', 'template_key', 'version', 'trigger_type'] },
        { model: Clinica, as: 'clinic', attributes: ['id_clinica', 'nombre_clinica'] }
      ],
      order: [['updated_at', 'ASC']],
      limit: 50
    });

    staleRunningExecutions.forEach((execution) => {
      const data = buildExecutionData(execution);
      addIssue({
        type: 'flow_execution_stale_running',
        title: `Ejecución atascada: ${data.template_name || data.template_key || `#${data.template_version_id}`}`,
        detail: `La ejecución sigue en running desde hace más de ${staleRunningMinutes} minutos.`,
        data
      });
    });

    const overdueWaitingExecutions = await FlowExecutionV2.findAll({
      where: {
        status: 'waiting',
        wait_until: { [Op.lt]: overdueBefore },
        updated_at: { [Op.gte]: since }
      },
      include: [
        { model: AutomationFlowTemplateV2, as: 'templateVersion', attributes: ['id', 'name', 'template_key', 'version', 'trigger_type'] },
        { model: Clinica, as: 'clinic', attributes: ['id_clinica', 'nombre_clinica'] }
      ],
      order: [['wait_until', 'ASC']],
      limit: 50
    });

    overdueWaitingExecutions.forEach((execution) => {
      const data = buildExecutionData(execution);
      addIssue({
        type: 'flow_execution_overdue_wait',
        title: `Espera vencida sin reanudar: ${data.template_name || data.template_key || `#${data.template_version_id}`}`,
        detail: `La ejecución debía reanudarse hace más de ${overdueGraceMinutes} minutos.`,
        data
      });
    });

    const failedJobs = await JobRequest.findAll({
      where: {
        type: { [Op.in]: automationJobTypes },
        status: 'failed',
        updated_at: { [Op.gte]: since }
      },
      order: [['updated_at', 'DESC']],
      limit: 50
    });

    failedJobs.forEach((job) => {
      const data = buildJobData(job);
      addIssue({
        type: 'automation_job_failed',
        title: `Job de automatización fallido: ${job.type}`,
        detail: job.error_message || 'La solicitud de job quedó fallida sin detalle.',
        data
      });
    });

    const overdueJobs = await JobRequest.findAll({
      where: {
        type: { [Op.in]: automationJobTypes },
        status: { [Op.in]: ['pending', 'waiting', 'running'] },
        next_run_at: { [Op.lt]: overdueBefore },
        updated_at: { [Op.gte]: since }
      },
      order: [['next_run_at', 'ASC']],
      limit: 50
    });

    overdueJobs.forEach((job) => {
      const data = buildJobData(job);
      addIssue({
        type: 'automation_job_overdue',
        title: `Job de automatización vencido: ${job.type}`,
        detail: `La solicitud debía ejecutarse hace más de ${overdueGraceMinutes} minutos y sigue en ${job.status}.`,
        data
      });
    });

    const recentScheduleJobs = await JobRequest.findAll({
      where: {
        type: 'appointment_automation_schedule_fire',
        status: 'completed',
        completed_at: { [Op.gte]: since }
      },
      order: [['completed_at', 'DESC']],
      limit: 200
    });

    recentScheduleJobs
      .filter((job) => {
        const summary = job.result_summary || {};
        return summary?.result?.reason === 'invalid_schedule' || summary?.reason === 'invalid_schedule';
      })
      .forEach((job) => {
        const data = buildJobData(job);
        addIssue({
          type: 'appointment_schedule_invalid',
          title: 'Recordatorio programado descartado por horario inválido',
          detail: 'Un job de recordatorio de cita terminó como completado, pero el motor lo descartó por invalid_schedule.',
          data
        });
      });

    const inboxBindings = require('../lib/whatsappAuthorizedBrokerClient').configuration()?.bindings || [];
    if (inboxBindings.some(b => b.sendEnabled)) {
      const inboxHealth = require('../lib/whatsappInboxHealth');
      inboxHealth.issues(inboxHealth.read(), inboxBindings.filter(b => b.sendEnabled).map(b => b.clinicId), now.getTime()).forEach(addIssue);
    }

    const counts = issues.reduce((acc, issue) => {
      acc[issue.type] = (acc[issue.type] || 0) + 1;
      return acc;
    }, {});
    const criticalCount = issues.filter((issue) => issue.severity === 'critical').length;
    const report = {
      checked_at: now.toISOString(),
      runtime_namespace: runtimeNamespace,
      since: since.toISOString(),
      since_source: sinceSource,
      previous_sweep_id: previousSweepId,
      lookback_hours: lookbackHours,
      stale_running_minutes: staleRunningMinutes,
      overdue_grace_minutes: overdueGraceMinutes,
      issue_count: issues.length,
      critical_count: criticalCount,
      counts,
      issues: issues.slice(0, 75)
    };

    const hasCriticalIssues = criticalCount > 0;
    const errorMessage = hasCriticalIssues
      ? `Se detectaron ${criticalCount} incidencias críticas de automatizaciones.`
      : null;

    await syncLog.update({
      status: hasCriticalIssues ? 'failed' : 'completed',
      end_time: new Date(),
      records_processed: issues.length,
      error_message: errorMessage,
      status_report: report
    });

    if (hasCriticalIssues) {
      await notificationService.dispatchEvent({
        event: 'jobs.automation_health_issue',
        data: {
          jobName: 'Barrido de automatizaciones',
          error: errorMessage,
          issueCount: criticalCount,
          counts,
          firstIssue: issues[0] || null
        }
      });
      console.warn('⚠️ Barrido de automatizaciones con incidencias:', report);
      return { status: 'failed', retryable: false, ...report };
    }

    console.log('✅ Barrido de automatizaciones sin incidencias críticas');
    return { status: 'completed', ...report };
  } catch (error) {
    console.error('❌ Error ejecutando barrido de automatizaciones:', error);
    await syncLog.update({
      status: 'failed',
      end_time: new Date(),
      error_message: error.message,
      status_report: {
        checked_at: now.toISOString(),
        error: error.message
      }
    });
    await notificationService.dispatchEvent({
      event: 'jobs.failed',
      data: {
        jobName: 'automationHealthCheck',
        error: error.message
      }
    });
    throw error;
  }
}

  /**
 * Job: Verificación de salud del sistema
 */
async executeHealthCheck() {
  console.log('🏥 Ejecutando verificación de salud del sistema...');
  
  const syncLog = await SyncLog.create({
    job_type: 'health_check',
    status: 'running',
    start_time: new Date(),
    records_processed: 0
  });

  try {
    const healthStatus = {
      database: false,
      metaApi: false,
      activeConnections: 0,
      validTokens: 0,
      recentActivity: false
    };

    // Verificar conectividad de base de datos
    try {
      await SyncLog.findOne({ limit: 1 });
      healthStatus.database = true;
      console.log('✅ Base de datos: Conectada');
    } catch (error) {
      console.error('❌ Base de datos: Error de conexión');
      throw new Error('Database connection failed');
    }

    // Verificar conexiones activas
    try {
      const activeConnections = await MetaConnection.count({
        where: {
          accessToken: { [Op.ne]: null },
          expiresAt: { [Op.gt]: new Date() }  // No expirado
        }
      });
      healthStatus.activeConnections = activeConnections;
      console.log(`✅ Conexiones activas: ${activeConnections}`); 
    } catch (error) {
      console.error('❌ Error verificando conexiones activas:', error);
    }

    // Verificar disponibilidad de Meta API (prueba simple)
    // ✅ CORRECTO (usar token real):
    try {
      const connection = await MetaConnection.findOne({
        where: {
          accessToken: { [Op.ne]: null },
          expiresAt: { [Op.gt]: new Date() }
        },
        order: [['updatedAt', 'DESC'], ['id', 'DESC']]
      });

      if (connection) {
        try {
          const testResponse = await metaGet('me', {
            accessToken: connection.accessToken,
            timeout: 5000,
            source: 'system_health_check',
            operation: 'meta_me',
          });
          if (testResponse.status === 200) {
            healthStatus.metaApi = true;
          }
        } catch (providerError) {
          if (providerError?.code === 'META_RATE_LIMIT_PAUSED' || providerError?.metaRateLimited) {
            healthStatus.metaApiDeferred = true;
            healthStatus.metaApiPauseUntil = providerError.pauseUntil || null;
          } else {
            console.warn('⚠️ Error Meta health:', providerError.message);
          }
        }
        if (healthStatus.metaApiDeferred) {
          console.log('⏸️ Meta API: health aplazado por cooldown compartido');
        } else if (healthStatus.metaApi) {
          console.log('✅ Meta API: Disponible');
        } else {
          console.log('❌ Meta API: La conexión activa no respondió correctamente');
        }
      } else {
        healthStatus.metaApi = false;
        console.log('❌ Meta API: Sin tokens válidos');
      }
    } catch (error) {
      console.error('❌ Meta API: Error -', error.message);
      healthStatus.metaApi = false;
    }

    // Verificar tokens válidos
    // Verificar tokens válidos (incluir tokens de página permanentes)
try {
  // Contar tokens de página permanentes (más importantes)
  const pageTokens = await ClinicMetaAsset.count({
    where: {
      pageAccessToken: { [Op.ne]: null },
      isActive: true
    }
  });

  // Contar validaciones recientes de tokens de usuario
  const recentValidations = await TokenValidations.count({
    where: {
      status: 'valid',
      validation_date: { [Op.gte]: new Date(Date.now() - 24 * 60 * 60 * 1000) }
    }
  });

  // Total de tokens válidos (página + validaciones recientes)
  const totalValidTokens = pageTokens + recentValidations;
  
  healthStatus.validTokens = totalValidTokens;
  console.log(`✅ Tokens válidos: ${totalValidTokens} (${pageTokens} de página + ${recentValidations} validaciones)`);
} catch (error) {
  console.error('❌ Error verificando tokens válidos:', error);
  healthStatus.validTokens = 0;
}

    // Verificar actividad reciente
    try {
      const recentLogs = await SyncLog.findAll({
        where: {
          created_at: { [Op.gte]: new Date(Date.now() - 24 * 60 * 60 * 1000) }
        },
        limit: 1
      });
      healthStatus.recentActivity = recentLogs.length > 0;
      console.log(`✅ Actividad reciente: ${healthStatus.recentActivity ? 'Sí' : 'No'}`);
    } catch (error) {
      console.error('❌ Error verificando actividad reciente:', error);
    }

    // ✅ CORREGIDO: Usar status_report para health status
    await syncLog.update({
      status: 'completed',
      end_time: new Date(),
      records_processed: 1,
      status_report: healthStatus  // ✅ Usar el nuevo campo
    });

    console.log('✅ Verificación de salud completada');
    
    return {
      status: 'completed',
      health: healthStatus
    };

  } catch (error) {
    console.error('❌ Error en verificación de salud:', error);
    
    // ✅ CORREGIDO: error_message solo para errores reales
    await syncLog.update({
      status: 'failed',
      end_time: new Date(),
      error_message: error.message  // ✅ Solo errores reales aquí
    });

    throw error;
  }
}

  async executeSystemNotificationCheck(payload = {}) {
    return systemNotificationsService.runActiveChecks({ force: payload.force === true });
  }

  async executeSearchConsoleRetention(payload = {}) {
    return require('../services/searchConsoleRetention.service').runJob(payload);
  }

  async executeAwsInfrastructureCosts() {
    return require('../services/awsInfrastructureCosts.service').runDaily();
  }

  async executeInfrastructureNotifications() {
    return require('../services/infrastructureNotifications.service').runJob();
  }

  async executePlatformAuditDelivery() {
    return require('../services/platformAudit.delivery').run();
  }
  async executeBusinessProfileRevocations() {
    return require('../services/businessProfileRevocation.service').run();
  }
  async executeMetaMarketingRevocations() {
    return require('../services/metaMarketingRevocation.service').run();
  }
  async executeMetaMarketingOAuth() {
    return require('../services/metaMarketingOAuth.service').run();
  }
  async executeMetaMarketingEnrollment() {
    return require('../services/metaMarketingEnrollment.service').run();
  }
  async executeMetaMarketingCredentialRenewal() {
    return require('../services/metaMarketingCredentialRenewal.service').run();
  }
  async executeMetaMarketingBusiness() {
    return require('../services/metaMarketingBusiness.service').run();
  }
  async executeMetaMarketingCredentialMaintenance() {
    return require('../services/metaMarketingCredentialMaintenance.service').run();
  }
  async executeGoogleAdsRevocations() {
    return require('../services/googleAdsRevocation.service').run();
  }
  async executeGoogleAdsEnrollment() {
    return require('../services/googleAdsEnrollment.service').run();
  }
  async executeGooglePropertyRevocations() {
    return require('../services/googlePropertyRevocation.service').run();
  }
  async executeGoogleFirstAdmissionRecovery() {
    return require('../services/googleOAuthAdmissionRecovery.service').run();
  }
  async executeGoogleOAuthReconciliation() {
    return require('../services/googleOAuthBroker.service').run();
  }

  async executeAuthSessionExpiry() {
    if (process.env.AUTH_SESSION_EXPIRY_ENABLED !== 'true') return { disabled: true };
    const result = await require('../services/accessSession.service').expire();
    if (process.env.AUTH_DELEGATION_ENABLED !== 'true') return result;
    return { ...result, delegated: await require('../services/delegatedSession.service').expire() };
  }

  async executePlatformAuditReconciliation() {
    return require('../services/platformAudit.reconciliation').run();
  }

  async executePlatformAuditMonitor() {
    return require('../services/platformAudit.monitor').run();
  }

  

  /**
   * Obtiene el estado actual del sistema
   */
  getStatus() {
    return {
      initialized: this.isInitialized,
      running: this.isRunning,
      jobsCount: this.jobs.size,
      config: {
        timezone: this.config.timezone,
        autoStart: this.config.autoStart,
        schedules: this.config.schedules
      },
      jobs: Object.fromEntries(
        Array.from(this.jobs.entries()).map(([name, data]) => [
          name,
          {
            schedule: data.schedule,
            timezone: data.timezone || this.config.timezone,
            status: data.status,
            lastExecution: data.lastExecution,
            lastEnqueuedAt: data.lastEnqueuedAt,
            lastEnqueueAttempt: data.lastEnqueueAttempt,
            lastJobRequestId: data.lastJobRequestId,
            lastError: data.lastError,
            description: this.jobDescriptions[name] || ''
          }
        ])
      )
    };
  }

  /**
   * Obtiene la configuración actual
   */
  getConfiguration() {
    return {
      schedules: this.config.schedules,
      timezone: this.config.timezone,
      autoStart: this.config.autoStart,
      dataRetention: this.config.dataRetention,
      retries: this.config.retries,
      jobDescriptions: this.jobDescriptions,
      validationNotes: 'Validación: /debug_token para tokens de usuario; tokens de página permanentes se contabilizan. Retenciones y recuentos diarios en SyncLogs. Rate-limit controlado por cabeceras X-*Usage con pausa hasta la siguiente hora si se supera el umbral.'
    };
  }

  async _deferGoogleAdsExecution({
    syncLog,
    report,
    retryAt,
    reason = 'provider_paused',
    code = null,
  }) {
    const parsedRetryAt = new Date(retryAt);
    const nextAllowedAt = Number.isNaN(parsedRetryAt.getTime())
      ? new Date(Date.now() + 15 * 60 * 1000)
      : parsedRetryAt;
    const waitingReport = {
      ...report,
      waiting: true,
      deferred: true,
      waiting_reason: reason,
      waiting_code: code,
      next_allowed_at: nextAllowedAt.toISOString(),
    };

    // SyncLogs no admite waiting. Este intento terminó correctamente como
    // diferido; JobRequest es quien conserva waiting + next_run_at.
    await syncLog.update({
      status: 'completed',
      end_time: new Date(),
      records_processed: Number(report?.processed || 0),
      status_report: waitingReport,
    });

    return {
      status: 'waiting',
      ...waitingReport,
      nextAllowedAt,
    };
  }

  async executeGoogleNativeLeadSync() {
    return require('../services/googleLeadReception.service').enqueueGoogleLeadSyncs();
  }

  /**
   * Job: Sincronización reciente de Google Ads
   */
  async executeGoogleAdsSync(options = {}) {
    console.log('📢 Ejecutando googleAdsSync (ventana reciente)...');
    const syncLog = await SyncLog.create({
      job_type: 'google_ads_sync',
      status: 'running',
      start_time: new Date(),
      records_processed: 0
    });

    const report = { accounts: 0, processed: 0, rows: 0, errors: [], notes: [], skipped: 0, windowDays: options.windowDays || this.config.googleAds.recentDays, dateRange: null };
    try {
      let accounts = await ClinicGoogleAdsAccount.findAll({
        where: {
          isActive: true,
          [Op.or]: [
            { managerLinkStatus: 'ACTIVE' },
            { loginCustomerId: { [Op.ne]: null } }
          ]
        },
        include: [
          { model: GoogleConnection, as: 'googleConnection', attributes: ['id', 'googleUserId'] },
          { model: Clinica, as: 'clinica', attributes: ['id_clinica', 'nombre_clinica', 'grupoClinicaId'] }
        ]
      });

      const selection = selectGoogleAdsSyncAccounts(accounts, options);
      accounts = selection.accounts;
      report.accounts = accounts.length + selection.errors.length;
      report.duplicateMappings = selection.duplicateMappings;
      report.errors.push(...selection.errors);
      if (!accounts.length) {
        console.log('ℹ️ googleAdsSync sin cuentas activas.');
        return finishGoogleAdsSync(syncLog, report);
      }


      const usageStatus = await getGoogleAdsUsageStatus();
      if (usageStatus.pauseUntil && usageStatus.pauseUntil > Date.now()) {
        const waitSeconds = Math.ceil((usageStatus.pauseUntil - Date.now()) / 1000);
        console.warn(`⏸️ Google Ads en pausa hasta ${new Date(usageStatus.pauseUntil).toISOString()} (faltan ${waitSeconds}s)`);
        return this._deferGoogleAdsExecution({
          syncLog,
          report,
          retryAt: usageStatus.pauseUntil,
          reason: 'usage_pause_active',
          code: 'GOOGLE_ADS_PAUSED',
        });
      }

      for (const account of accounts) {
        try {
          const window = googleAdsSyncWindow(options, account, Math.max(60, this.config.googleAds.recentDays));
          const { start, end } = window;
          report.windowDays = window.days;
          report.dateRange = { start, end };
          (report.windows ||= []).push({ customerId: normalizeCustomerId(account.customerId), ...window });
          const brokerContext = await googleAdsBroker.prepare(account);
          const token = brokerContext ? undefined : await this._getGoogleAccessToken(account.googleConnection);

          const stats = await this._syncGoogleAdsAccount(account, {
            brokerContext,
            start,
            end,
            chunkDays: options.chunkDays || this.config.googleAds.chunkDays,
            accessToken: token,
            report
          });
          if (stats?.skipped) {
            report.skipped += 1;
            continue;
          }
          if (!shouldMarkGoogleAdsAccountSynced(stats)) {
            report.skipped += 1;
            report.notes.push(`Cuenta ${formatCustomerId(account.customerId)} sin inventario o métricas persistidas; lastSyncedAt no se actualiza.`);
            continue;
          }
          if (brokerContext) {
            await sequelize.transaction(async transaction => {
              await googleAdsBroker.assert(account, brokerContext, { transaction });
              await updateGoogleAdsSyncMetadata(ClinicGoogleAdsAccount, account, { lastSyncedAt: new Date() }, { transaction });
            });
          } else await updateGoogleAdsSyncMetadata(ClinicGoogleAdsAccount, account, { lastSyncedAt: new Date() });
          report.processed += 1;
          report.rows += stats.rows || 0;

          if (this.config.googleAds.betweenAccountsSleepMs > 0) {
            await new Promise(r => setTimeout(r, this.config.googleAds.betweenAccountsSleepMs));
          }
        } catch (err) {
          const details = err?.response?.data?.error || err?.response?.data;
         if (err?.code === 'GOOGLE_ADS_QUOTA_REACHED' || err?.code === 'GOOGLE_ADS_PAUSED') {
           console.warn('⏸️ googleAdsSync detenido por cuota:', err.message);
           report.errors.push({ customerId: account.customerId, error: err.message, code: err.code, details });
            await notificationService.dispatchEvent({
              event: 'ads.sync_error',
              clinicId: account.clinicaId || account.clinica?.id_clinica || null,
              data: {
                clinicName: account.clinica?.nombre_clinica,
                accountName: account.descriptiveName,
                customerId: account.customerId,
                error: err.message,
                details
              }
            });
            return this._deferGoogleAdsExecution({
              syncLog,
              report,
              retryAt: err.retryAt,
              reason: 'quota_or_usage_pause',
              code: err.code,
            });
          }
          console.error('❌ Error en googleAdsSync para cuenta:', account.customerId, err.message, details);
          report.errors.push({ customerId: account.customerId, error: err.message, details, progress: err.syncProgress });
          await notificationService.dispatchEvent({
            event: 'ads.sync_error',
            clinicId: account.clinicaId || account.clinica?.id_clinica || null,
            data: {
              clinicName: account.clinica?.nombre_clinica,
              accountName: account.descriptiveName,
              customerId: account.customerId,
              error: err.message,
              details
            }
          });
        }
      }

      return finishGoogleAdsSync(syncLog, report);
    } catch (error) {
      await syncLog.update({ status: 'failed', end_time: new Date(), error_message: error.message, status_report: report });
      console.error('❌ Error en googleAdsSync:', error);
      await notificationService.dispatchEvent({
        event: 'jobs.failed',
        data: {
          jobName: 'googleAdsSync',
          error: error.message
        }
      });
      throw error;
    }
  }

  /**
   * Job: Backfill extendido de Google Ads
   */
  async executeGoogleAdsBackfill(options = {}) {
    console.log('📢 Ejecutando googleAdsBackfill (ventana extendida)...');
    const syncLog = await SyncLog.create({
      job_type: 'google_ads_backfill',
      status: 'running',
      start_time: new Date(),
      records_processed: 0
    });

    const report = { accounts: 0, processed: 0, rows: 0, errors: [], notes: [], skipped: 0, windowDays: options.windowDays || this.config.googleAds.backfillDays, dateRange: null };
    try {
      let accounts = await ClinicGoogleAdsAccount.findAll({
        where: {
          isActive: true,
          [Op.or]: [
            { managerLinkStatus: 'ACTIVE' },
            { loginCustomerId: { [Op.ne]: null } }
          ]
        },
        include: [
          { model: GoogleConnection, as: 'googleConnection', attributes: ['id', 'googleUserId'] },
          { model: Clinica, as: 'clinica', attributes: ['id_clinica', 'nombre_clinica', 'grupoClinicaId'] }
        ]
      });
      const selection = selectGoogleAdsSyncAccounts(accounts, options);
      accounts = selection.accounts;
      report.accounts = accounts.length + selection.errors.length;
      report.duplicateMappings = selection.duplicateMappings;
      report.errors.push(...selection.errors);
      if (!accounts.length) {
        console.log('ℹ️ googleAdsBackfill sin cuentas activas.');
        return finishGoogleAdsSync(syncLog, report);
      }


      for (const account of accounts) {
        try {
          const window = googleAdsSyncWindow(options, account, this.config.googleAds.backfillDays);
          const { start, end } = window;
          report.windowDays = window.days;
          report.dateRange = { start, end };
          (report.windows ||= []).push({ customerId: normalizeCustomerId(account.customerId), ...window });
          const brokerContext = await googleAdsBroker.prepare(account);
          const token = brokerContext ? undefined : await this._getGoogleAccessToken(account.googleConnection);

          const stats = await this._syncGoogleAdsAccount(account, {
            brokerContext,
            start,
            end,
            chunkDays: options.chunkDays || this.config.googleAds.chunkDays,
            accessToken: token,
            report
          });
          if (stats?.skipped) {
            report.skipped += 1;
            continue;
          }
          if (!shouldMarkGoogleAdsAccountSynced(stats)) {
            report.skipped += 1;
            report.notes.push(`Cuenta ${formatCustomerId(account.customerId)} sin inventario o métricas persistidas; lastSyncedAt no se actualiza.`);
            continue;
          }
          if (brokerContext) {
            await sequelize.transaction(async transaction => {
              await googleAdsBroker.assert(account, brokerContext, { transaction });
              await updateGoogleAdsSyncMetadata(ClinicGoogleAdsAccount, account, { lastSyncedAt: new Date() }, { transaction });
            });
          } else await updateGoogleAdsSyncMetadata(ClinicGoogleAdsAccount, account, { lastSyncedAt: new Date() });
          report.processed += 1;
          report.rows += stats.rows || 0;

          if (this.config.googleAds.betweenAccountsSleepMs > 0) {
            await new Promise(r => setTimeout(r, this.config.googleAds.betweenAccountsSleepMs));
          }
        } catch (err) {
          const details = err?.response?.data?.error || err?.response?.data;
          if (err?.code === 'GOOGLE_ADS_QUOTA_REACHED' || err?.code === 'GOOGLE_ADS_PAUSED') {
            console.warn('⏸️ googleAdsBackfill detenido por cuota:', err.message);
            report.errors.push({ customerId: account.customerId, error: err.message, code: err.code, details });
            return this._deferGoogleAdsExecution({
              syncLog,
              report,
              retryAt: err.retryAt,
              reason: 'quota_or_usage_pause',
              code: err.code,
            });
          }
          console.error('❌ Error en googleAdsBackfill para cuenta:', account.customerId, err.message, details);
          report.errors.push({ customerId: account.customerId, error: err.message, details, progress: err.syncProgress });
        }
      }

      return finishGoogleAdsSync(syncLog, report);
    } catch (error) {
      await syncLog.update({ status: 'failed', end_time: new Date(), error_message: error.message, status_report: report });
      console.error('❌ Error en googleAdsBackfill:', error);
      throw error;
    }
  }

  async _getGoogleAccessToken(conn) {
    if (!conn) {
      throw new Error('No existe conexión Google asociada');
    }
    const connection = await googleLegacyCredentials.load(conn.id, { includeScopes: true, expectedSubject: conn.googleUserId });
    const token = await ensureGoogleAdsConnectionAccessToken(connection, { axiosClient: syncHttp, credentials: googleLegacyCredentials });
    return token.accessToken;
  }

  async _syncGoogleAdsAccount(account, { start, end, chunkDays = 7, accessToken, report, brokerContext }) {
    const request = brokerContext ? undefined : guardGoogleAdsLegacyRequest(account.googleConnection, googleAdsRequest);
    const assertRead = transaction => brokerContext ? googleAdsBroker.assert(account, brokerContext, { transaction })
      : googleLegacyCredentials.assert(account.googleConnection);
    const readTyped = brokerContext ? (family, payload, budget) => googleAdsBroker.read(account, brokerContext, family, payload,
      { ...budget, retryRateLimited: true }) : undefined;
    await assertRead();
    const effectiveLoginCustomerId = brokerContext ? null
      : normalizeCustomerId(account.loginCustomerId || account.managerCustomerId || ensureGoogleAdsConfig().managerId);
    if (!brokerContext && !effectiveLoginCustomerId) throw new Error('google_ads_missing_login_customer');
    const models = require('../../models');
    const days = googleAdCache.daysBetween(start, end);
    let persistedMetricsRows = 0; let persistedInventoryRows = 0;
    let adCache = null;
    try {
      // Bounded snapshots reconcile Search and PMax before replacing any metric rows.
      for (let offset = 0; offset < days.length; offset += 60) {
        const slice = days.slice(offset, offset + 60);
        const snapshot = await googleCampaignMetricsCache.collectGoogleCampaignMetrics({
          account, accessToken, loginCustomerId: effectiveLoginCustomerId, start: slice[0], end: slice.at(-1),
          readTyped,
          read: options => googleAdsSearchRows({ ...options, request }),
        });
        await assertRead();
        const saved = await googleCampaignMetricsCache.persistGoogleCampaignMetrics({
          models, account, snapshot, useGroupAttribution: true,
          ...(brokerContext ? { beforeReplace: ({ transaction }) => assertRead(transaction) } : {}),
        });
        persistedMetricsRows += saved.rows;
      }
      const publishing = await this._syncGoogleAdsPublishingState(account, {
        accessToken, effectiveLoginCustomerId, report, request, readTyped, assertRead,
      });
      persistedInventoryRows = publishing.rows;
      adCache = await googleAdCache.syncGoogleAdCache({ models, account, accessToken,
        loginCustomerId: effectiveLoginCustomerId, start, end, chunkDays, ensureHistory: true,
        readTyped, ...(brokerContext ? { beforeReplace: ({ transaction }) => assertRead(transaction) } : {}),
        request: (method, route, options) => request(method, route, {
          ...options, apiVersion: googleCampaignMetricsCache.API_VERSION,
        }),
      });
      await assertRead();
      if (publishing.destinationError) throw publishing.destinationError;
      report?.notes?.push?.(`Google Ads anuncios: ${adCache.inventoryRows} inventariados, ${adCache.metricRows} filas diarias, ${adCache.days || 0} fechas completas${adCache.skipped ? ' (otra captura mas reciente)' : ''}.`);
      return { complete: true, rows: persistedMetricsRows + adCache.metricRows,
        persistedMetricsRows, persistedInventoryRows, adCache, metricVariant: 'reconciled' };
    } catch (error) {
      error.syncProgress = { persistedMetricsRows, persistedInventoryRows,
        ...(adCache ? { adCache: { inventoryRows: adCache.inventoryRows, metricRows: adCache.metricRows,
          days: adCache.days, skipped: Boolean(adCache.skipped) } } : {}) };
      throw error;
    }
  }

  async _syncGoogleAdsPublishingState(account, { accessToken, effectiveLoginCustomerId, report,
    request, readTyped, assertRead = () => googleLegacyCredentials.assert(account.googleConnection) }) {
    if (!readTyped) request ||= guardGoogleAdsLegacyRequest(account.googleConnection, googleAdsRequest);
    const customerId = normalizeCustomerId(account.customerId);
    const query = [
      'SELECT',
      '  campaign.id,',
      '  campaign.name,',
      '  campaign.status,',
      '  campaign.serving_status,',
      '  campaign.primary_status,',
      '  campaign.primary_status_reasons,',
      '  campaign.advertising_channel_type,',
      '  campaign.final_url_suffix,',
      '  campaign.asset_automation_settings',
      'FROM campaign',
      "WHERE campaign.status != 'REMOVED'"
    ].join('\n');

    let selectedIssue = null;
    let persistedInventoryRows = 0;
    const campaignRows = readTyped ? await readTyped('publishing_campaigns', {}) : await googleAdsSearchRows({ customerId, accessToken,
      loginCustomerId: effectiveLoginCustomerId, apiVersion: googleCampaignMetricsCache.API_VERSION,
      query: `${query} LIMIT 5001`, request });
    if (campaignRows.length > 5000 || campaignRows.some(row => !/^[1-9]\d*$/.test(String(row?.campaign?.id || '')))) {
      throw new Error('google_ads_inventory_incomplete');
    }
    const persistInventory = async transaction => {
      if (readTyped) await assertRead(transaction);
      let rows = 0;
      for (const row of campaignRows) {
        const campaign = row?.campaign || {};
        if (ExternalCampaignInventory && campaign.id) {
          await ExternalCampaignInventory.upsert({
            provider: 'google_ads',
            customer_id: customerId,
            account_name: account.descriptiveName || null,
            campaign_id: String(campaign.id),
            campaign_name: campaign.name || null,
            status: campaign.status || null,
            channel_type: campaign.advertisingChannelType || campaign.advertising_channel_type || null,
            source: 'provider_sync',
            last_seen_at: new Date()
          }, { transaction });
          rows += 1;
        }
        const issue = evaluateGooglePublishingIssue(campaign);
        if (!issue) {
          continue;
        }
        if (!selectedIssue || issue.priority > selectedIssue.priority) {
          selectedIssue = {
            ...issue,
            campaignId: campaign.id ? String(campaign.id) : null,
            campaignName: campaign.name || null
          };
        }
      }
      return rows;
    };
    persistedInventoryRows = readTyped ? await sequelize.transaction(persistInventory) : await persistInventory();

    let destinationError = null;
    try {
      await this._syncGoogleAdsCampaignDestinations(account, {
        accessToken,
        effectiveLoginCustomerId,
        campaignRows,
        request,
        readTyped, assertRead,
      });
    } catch (error) {
      // Finish the independent ad cache, but do not label the whole account complete.
      destinationError = error;
      report?.notes?.push?.(
        `Google Ads destination audit ${formatCustomerId(customerId)}: ${error.message || error}`
      );
    }

    await assertRead();
    const persistPublishing = async transaction => {
      if (readTyped) await assertRead(transaction);
      await updateGoogleAdsSyncMetadata(ClinicGoogleAdsAccount, account, {
        publishingStatus: selectedIssue?.status || null,
        publishingReason: selectedIssue?.reason || null,
        publishingReasons: selectedIssue?.reasons ? JSON.stringify(selectedIssue.reasons) : null,
        publishingCampaignId: selectedIssue?.campaignId || null,
        publishingCampaignName: selectedIssue?.campaignName || null,
        publishingSyncedAt: new Date()
      }, { transaction });
    };
    if (readTyped) await sequelize.transaction(persistPublishing); else await persistPublishing();

    if (selectedIssue && report && Array.isArray(report.notes)) {
      report.notes.push(`Google Ads publishing issue ${account.customerId}: ${selectedIssue.status}`);
    }

    return { rows: persistedInventoryRows, destinationError };
  }

  async _syncGoogleAdsCampaignDestinations(account, {
    accessToken,
    effectiveLoginCustomerId,
    campaignRows = [],
    request, readTyped, assertRead,
  }) {
    if (!ExternalCampaignInventory || !campaignRows.length) return 0;
    if (!readTyped) request ||= guardGoogleAdsLegacyRequest(account.googleConnection, googleAdsRequest);
    const customerId = normalizeCustomerId(account.customerId);
    const end = new Date();
    const start = new Date(end.getTime() - (29 * MS_PER_DAY));
    const query = [
      'SELECT',
      '  campaign.id,',
      '  campaign.name,',
      '  landing_page_view.unexpanded_final_url,',
      '  metrics.clicks',
      'FROM landing_page_view',
      `WHERE segments.date BETWEEN '${start.toISOString().slice(0, 10)}' AND '${end.toISOString().slice(0, 10)}'`,
    ].join('\n');

    const landingRows = readTyped ? await readTyped('landing_pages', { startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) })
      : await googleAdsSearchRows({ customerId, accessToken,
      loginCustomerId: effectiveLoginCustomerId, apiVersion: googleCampaignMetricsCache.API_VERSION,
      query, request });

    const detections = buildGoogleDestinationDetections({
      campaignRows,
      landingRows,
      checkedAt: new Date(),
    });
    let updated = 0;
    for (const [campaignId, detection] of detections.entries()) {
      updated += await saveObservedGoogleDestination({
        models: { sequelize, ExternalCampaignInventory },
        reference: { account_id: customerId, campaign_id: campaignId },
        detection,
        ...(readTyped ? { beforeWrite: ({ transaction }) => assertRead(transaction) } : {}),
      });
    }
    return updated;
  }

  async _fetchCampaignLevelMetrics({
    account,
    assignment,
    groupId,
    defaultClinicId,
    accessToken,
    effectiveLoginCustomerId,
    startDate,
    endDate,
    processedCampaignDates,
    report
  }) {
    const customerId = normalizeCustomerId(account.customerId);
    const query = buildCampaignLevelMetricsQuery(startDate, endDate);

    let fallbackRows = 0;
    let pageToken = null;
    do {
      const resp = await guardGoogleAdsLegacyRequest(account.googleConnection, googleAdsRequest)('POST', `customers/${customerId}/googleAds:search`, {
        accessToken,
        loginCustomerId: effectiveLoginCustomerId,
        data: { query, pageToken }
      });
      const results = prepareCampaignLevelFallbackRows(
        resp?.results || [],
        processedCampaignDates
      );

      if (results.length) {
        fallbackRows += await this._persistGoogleAdsResults({
          account,
          assignment,
          groupId,
          defaultClinicId,
          results,
          report
        });
      }

      pageToken = resp?.nextPageToken || resp?.next_page_token || null;
    } while (pageToken);

    return fallbackRows;
  }
  async _persistGoogleAdsResults({ account, assignment, groupId, defaultClinicId, results, report }) {
    if (!Array.isArray(results) || !results.length) {
      return 0;
    }

    const matcher = assignment && assignment.matcher ? assignment.matcher : null;
    const groupClinicaId = groupId || account.grupoClinicaId || (account.clinica ? account.clinica.grupoClinicaId : null) || null;
    const customerId = normalizeCustomerId(account.customerId);
    const resultCampaignIds = Array.from(new Set(results
      .map((row) => String(row?.campaign?.id || '').trim())
      .filter(Boolean)));
    const reviewedAssignments = ExternalCampaignAssignment && resultCampaignIds.length
      ? await ExternalCampaignAssignment.findAll({
          where: {
            provider: 'google_ads',
            customer_id: customerId,
            campaign_id: { [Op.in]: resultCampaignIds },
            status: { [Op.in]: ['active', 'archived'] }
          },
          attributes: ['campaign_id', 'clinica_id', 'match_kind', 'match_confidence', 'status'],
          raw: true
        })
      : [];
    const reviewedAssignmentByCampaign = new Map(reviewedAssignments.map((row) => [
      String(row.campaign_id),
      row
    ]));
    const campaignAssignments = new Map();
    const adGroupAssignments = new Map();
    const recordedIssues = new Set();
    const resolvedIssues = new Set();
    let persistedRows = 0;

    const recordAttributionIssue = async ({ entityLevel, entityId, campaignId = null, campaignName = null, adGroupName = null, tokens = [], candidates = [] }) => {
      if (!matcher || assignment.mode !== 'group-auto') {
        return;
      }
      const key = `${entityLevel}:${entityId}`;
      if (recordedIssues.has(key)) {
        return;
      }
      recordedIssues.add(key);

      const payload = {
        provider: 'google',
        ad_account_id: null,
        customer_id: customerId,
        entity_level: entityLevel,
        entity_id: String(entityId),
        campaign_id: campaignId ? String(campaignId) : null,
        campaign_name: campaignName || null,
        adset_name: adGroupName || null,
        detected_tokens: Array.isArray(tokens) && tokens.length ? tokens.map(t => t.raw) : null,
        match_candidates: Array.isArray(candidates) && candidates.length ? candidates.map(item => ({
          clinicId: item?.clinic?.id || null,
          clinicName: item?.clinic?.displayName || null,
          token: item?.token?.raw || null
        })) : null,
        grupo_clinica_id: groupClinicaId || null,
        clinica_id: null,
        status: 'open',
        last_seen_at: new Date()
      };

      const [issue, created] = await AdAttributionIssue.findOrCreate({
        where: {
          provider: 'google',
          entity_level: entityLevel,
          entity_id: String(entityId)
        },
        defaults: payload
      });

      if (!created) {
        await issue.update({
          ...payload,
          resolved_at: null
        });
      }
    };

    const resolveAttributionIssue = async (entityLevel, entityId, clinicaId = null) => {
      if (assignment.mode !== 'group-auto') {
        return;
      }
      const key = `${entityLevel}:${entityId}`;
      if (resolvedIssues.has(key)) {
        return;
      }
      resolvedIssues.add(key);
      await AdAttributionIssue.update({
        status: 'resolved',
        resolved_at: new Date(),
        clinica_id: clinicaId || null
      }, {
        where: {
          provider: 'google',
          entity_level: entityLevel,
          entity_id: String(entityId)
        }
      });
    };

    const getCampaignAssignment = async (campaignId, campaignName) => {
      const key = campaignId ? String(campaignId) : null;
      if (!key) {
        return { clinicaId: null, source: null, matchValue: null };
      }
      if (campaignAssignments.has(key)) {
        return campaignAssignments.get(key);
      }
      const reviewedResult = reviewedCampaignAssignmentDirective(reviewedAssignmentByCampaign.get(key));
      if (reviewedResult) {
        campaignAssignments.set(key, reviewedResult);
        if (!reviewedResult.tombstoned) {
          await resolveAttributionIssue('campaign', key, reviewedResult.clinicaId);
        }
        return reviewedResult;
      }
      let assignmentResult = { clinicaId: null, source: null, matchValue: null };
      if (matcher && assignment.mode === 'group-auto') {
        const matchResult = matcher.matchFromText(campaignName || '', {
          level: 'campaign',
          campaignId
        });
        if (matchResult.match) {
          assignmentResult = {
            clinicaId: matchResult.match.clinic.id,
            source: 'campaign',
            matchValue: matchResult.match.token?.raw || null
          };
          await resolveAttributionIssue('campaign', key, assignmentResult.clinicaId);
        } else if ((matchResult.tokens && matchResult.tokens.length) || (matchResult.candidates && matchResult.candidates.length)) {
          await recordAttributionIssue({
            entityLevel: 'campaign',
            entityId: key,
            campaignId,
            campaignName,
            tokens: matchResult.tokens,
            candidates: matchResult.candidates
          });
        }
      }
      campaignAssignments.set(key, assignmentResult);
      return assignmentResult;
    };

    const getAdGroupAssignment = async (adGroupId, adGroupName, campaignId, campaignName) => {
      const key = adGroupId ? String(adGroupId) : null;
      if (!key) {
        return { clinicaId: null, source: null, matchValue: null };
      }
      if (adGroupAssignments.has(key)) {
        return adGroupAssignments.get(key);
      }
      let assignmentResult = { clinicaId: null, source: null, matchValue: null };
      if (matcher && assignment.mode === 'group-auto') {
        const matchResult = matcher.matchFromText(adGroupName || '', {
          level: 'ad_group',
          adGroupId,
          campaignId
        });
        if (matchResult.match) {
          assignmentResult = {
            clinicaId: matchResult.match.clinic.id,
            source: 'ad_group',
            matchValue: matchResult.match.token?.raw || null
          };
          await resolveAttributionIssue('ad_group', key, assignmentResult.clinicaId);
        } else if ((matchResult.tokens && matchResult.tokens.length) || (matchResult.candidates && matchResult.candidates.length)) {
          await recordAttributionIssue({
            entityLevel: 'ad_group',
            entityId: key,
            campaignId,
            campaignName,
            adGroupName,
            tokens: matchResult.tokens,
            candidates: matchResult.candidates
          });
        }
      }
      if (!assignmentResult.clinicaId && campaignId) {
        const campaignAssignment = await getCampaignAssignment(campaignId, campaignName);
        if (campaignAssignment && campaignAssignment.clinicaId) {
          assignmentResult = {
            clinicaId: campaignAssignment.clinicaId,
            source: campaignAssignment.source || 'campaign',
            matchValue: campaignAssignment.matchValue || null
          };
        }
      }
      adGroupAssignments.set(key, assignmentResult);
      return assignmentResult;
    };

    const decimalToMicros = (value) => {
      if (value === null || typeof value === 'undefined') return 0;
      const numeric = typeof value === 'string' ? parseFloat(value) : Number(value);
      if (!Number.isFinite(numeric)) return 0;
      return Math.round(numeric * 1_000_000);
    };

    for (const row of results) {
      const campaign = row.campaign || {};
      const adGroup = row.adGroup || row.ad_group || {};
      const metrics = row.metrics || {};
      const segments = row.segments || {};
      const date = segments.date;
      if (!date || !campaign.id) {
        continue;
      }
      const campaignId = String(campaign.id);
      const campaignName = campaign.name || null;
      const adGroupId = adGroup.id ? String(adGroup.id) : null;
      const adGroupName = adGroup.name || null;

      let targetClinicId = null;
      let matchSource = null;
      let matchValue = null;
      const reviewedDirective = reviewedCampaignAssignmentDirective(
        reviewedAssignmentByCampaign.get(campaignId)
      );

      if (reviewedDirective) {
        // A human-reviewed campaign decision is authoritative. Active mappings
        // and archive tombstones both win over account defaults and
        // campaign/ad-group fuzzy matching on every rerun.
        targetClinicId = reviewedDirective.clinicaId;
        matchSource = reviewedDirective.source;
        matchValue = reviewedDirective.matchValue;
        if (!reviewedDirective.tombstoned) {
          await resolveAttributionIssue('campaign', campaignId, targetClinicId);
        }
      } else if (assignment.mode === 'manual') {
        targetClinicId = defaultClinicId || null;
        matchSource = targetClinicId ? 'manual' : null;
      } else if (assignment.mode === 'group-manual') {
        matchSource = 'group-manual';
      } else if (assignment.mode === 'group-auto' && matcher) {
        if (adGroupId) {
          const adGroupAssignment = await getAdGroupAssignment(adGroupId, adGroupName, campaignId, campaignName);
          if (adGroupAssignment && adGroupAssignment.clinicaId) {
            targetClinicId = adGroupAssignment.clinicaId;
            matchSource = adGroupAssignment.source || 'ad_group';
            matchValue = adGroupAssignment.matchValue || null;
          }
        }
        if (!targetClinicId) {
          const campaignAssignment = await getCampaignAssignment(campaignId, campaignName);
          if (campaignAssignment && campaignAssignment.clinicaId) {
            targetClinicId = campaignAssignment.clinicaId;
            matchSource = campaignAssignment.source || 'campaign';
            matchValue = campaignAssignment.matchValue || null;
          }
        }
      }

      if (!reviewedDirective
        && !targetClinicId
        && assignment.mode === 'manual'
        && defaultClinicId) {
        targetClinicId = defaultClinicId;
        matchSource = 'manual';
      }

      try {
        await GoogleAdsInsightsDaily.upsert({
          clinicGoogleAdsAccountId: account.id,
          clinicaId: targetClinicId || null,
          grupoClinicaId: groupClinicaId || null,
          customerId,
          campaignId,
          campaignName,
          campaignStatus: campaign.status || null,
          campaignServingStatus: campaign.servingStatus || campaign.serving_status || null,
          campaignPrimaryStatus: campaign.primaryStatus || campaign.primary_status || null,
          campaignPrimaryStatusReasons: (() => {
            const reasons = campaign.primaryStatusReasons || campaign.primary_status_reasons || null;
            return reasons ? JSON.stringify(reasons) : null;
          })(),
          adGroupId,
          adGroupName: adGroupName || null,
          date,
          network: segments.adNetworkType || segments.ad_network_type || null,
          device: segments.device || null,
          impressions: Number(metrics.impressions || 0),
          clicks: Number(metrics.clicks || 0),
          costMicros: Number(metrics.costMicros || metrics.cost_micros || 0),
          conversions: Number(metrics.conversions || 0),
          conversionsValue: Number(metrics.conversionsValue || metrics.conversions_value || 0),
          allConversions: Number(metrics.allConversions || metrics.all_conversions || 0),
          allConversionsValue: Number(metrics.allConversionsValue || metrics.all_conversions_value || 0),
          ctr: Number(metrics.ctr || 0),
          averageCpcMicros: decimalToMicros(metrics.averageCpc || metrics.average_cpc),
          averageCpmMicros: decimalToMicros(metrics.averageCpm || metrics.average_cpm),
          averageCostMicros: decimalToMicros(metrics.averageCost || metrics.average_cost),
          conversionsFromInteractionsRate: Number(metrics.conversionsFromInteractionsRate || metrics.conversions_from_interactions_rate || 0),
          clinicMatchSource: matchSource || null,
          clinicMatchValue: matchValue || null
        });
        persistedRows += 1;
      } catch (err) {
        console.error('❌ Error guardando fila Google Ads', {
          customerId: account.customerId,
          campaignId: campaign.id,
          adGroupId,
          date,
          error: err.message
        });
      }
    }
    return persistedRows;
  }
}

// Crear instancia singleton
const metaSyncJobs = new MetaSyncJobs();

module.exports = {
  metaSyncJobs,
  MetaSyncJobs,
  __test: {
    reviewedCampaignAssignmentDirective,
    ensureGoogleConnectionAccessToken,
    buildBusinessProfileRetryResult,
    googleBusinessMetricPointValue,
  }
};

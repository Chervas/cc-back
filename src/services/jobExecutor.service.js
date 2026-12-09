const { metaSyncJobs } = require('../jobs/sync.jobs');
const db = require('../../models');
const flowEngineV2Service = require('./flowEngineV2.service');
const {
  formatInboundAnalysisItem,
  formatInboundResponseText,
  isRevokedMessage,
} = require('../lib/automation-conversation-context');
const {
  findHumanReplyAfterMessage,
} = require('./conversationPendingReply.service');
const {
  markBufferedResponseExecutionsForHumanReply,
} = require('./automationHumanIntervention.service');
const whatsappCoexistenceService = require('./whatsappCoexistence.service');
const whatsappTemplatesService = require('./whatsappTemplates.service');
const marketingBulkSendsService = require('./marketingBulkSends.service');
const googleReviewMatchService = require('./googleReviewMatch.service');
const intakeQuickChatOutboxService = require('./intakeQuickChatOutbox.service');
const marketingAiVisibilityService = require('./marketingAiVisibility.service');
const webContentGenerationService = require('./webContentGeneration.service');
const emailDeliveryService = require('./emailDelivery.service');
const systemNotificationsService = require('./systemNotifications.service');
const { buildNotificationContent } = require('./notifications.service');
const { emitNotificationCreated } = require('./notificationsRealtime.service');
const {
  SCHEDULED_JOB_DEFINITIONS,
} = require('../config/scheduledJobCatalog');
const {
  isBackgroundIntegrationJob,
  normalizeJobType,
  shouldUseExecutionTimeout,
} = require('../lib/jobExecutionTimeoutPolicy');

const DEFAULT_TIMEOUT_MS = Number(process.env.JOB_EXECUTOR_MAX_RUNTIME_MS || 30 * 60 * 1000);
const { createJobClaim } = require('./jobClaim.service');
const DEFAULT_WAITING_BACKOFF_MS = Number(process.env.JOB_SCHEDULER_WAITING_BACKOFF_MS || 15 * 60 * 1000);
const DEFAULT_FLOW_WAITING_BACKOFF_MS = Number(process.env.FLOW_V2_WAITING_BACKOFF_MS || 60 * 1000);

const FlowExecutionV2 = db.FlowExecutionV2;
const LeadIntake = db.LeadIntake;
const Notification = db.Notification;
const Clinica = db.Clinica;

function inboundResponseMessageIds(payload = {}, waitingMeta = {}) {
  return Array.from(new Set([
    ...(Array.isArray(payload.inbound_message_ids) ? payload.inbound_message_ids : []),
    ...(Array.isArray(waitingMeta.pending_response_message_ids) ? waitingMeta.pending_response_message_ids : []),
    payload.inbound_message_id,
    waitingMeta.last_inbound_message_id,
  ].map(Number).filter((id) => Number.isInteger(id) && id > 0)));
}

function resolveInboundResponseConversationId(execution, payload = {}, waitingMeta = {}) {
  const candidates = [
    execution?.context?.conversation?.id,
    execution?.context?.trigger?.data?.conversation_id,
    execution?.trigger_entity_type === 'conversation' ? execution?.trigger_entity_id : null,
    waitingMeta.inbound_conversation_id,
    payload.inbound_conversation_id,
  ].map(Number).filter((id) => Number.isInteger(id) && id > 0);
  const unique = Array.from(new Set(candidates));
  if (unique.length > 1) {
    throw new Error('inbound_response_conversation_scope_mismatch');
  }
  return unique[0] || null;
}

async function loadInboundResponseFromMessageIds(payload = {}, waitingMeta = {}, expectedConversationId = null) {
  const conversationId = Number(expectedConversationId);
  if (!Number.isInteger(conversationId) || conversationId <= 0) return null;
  const ids = inboundResponseMessageIds(payload, waitingMeta);
  if (!ids.length || !db.Message) return null;
  const rows = await db.Message.findAll({
    where: {
      id: { [db.Sequelize.Op.in]: ids },
      conversation_id: conversationId,
      direction: 'inbound',
    },
    attributes: ['id', 'content', 'message_type', 'metadata', 'sent_at', 'createdAt'],
    order: [['sent_at', 'ASC'], ['createdAt', 'ASC'], ['id', 'ASC']],
    raw: true,
  });
  if (!rows.length) return null;
  const activeRows = rows.filter((row) => !isRevokedMessage(row));
  const responseText = activeRows
    .map(formatInboundResponseText)
    .filter(Boolean)
    .join('\n');
  const responseItems = activeRows
    .map(formatInboundAnalysisItem)
    .filter(Boolean);
  const last = activeRows[activeRows.length - 1] || null;
  const lastMediaMessage = [...activeRows].reverse().find((row) => row?.metadata?.media?.kind);
  const media = lastMediaMessage?.metadata?.media && typeof lastMediaMessage.metadata.media === 'object'
    ? lastMediaMessage.metadata.media
    : {};
  return {
    responseText,
    responseItems,
    inboundMessageId: last?.id || null,
    loadedMessageIds: rows.map((row) => Number(row.id)),
    analyzedMessageIds: activeRows.map((row) => Number(row.id)),
    revokedMessageIds: rows.filter(isRevokedMessage).map((row) => Number(row.id)),
    responseMediaKind: media.kind || null,
    responseMediaId: media.id || null,
    responseMediaMimeType: media.mime_type || null,
  };
}

async function runAutomationFlowV2Job(payload = {}, _job, jobClaim) {
  const executionId = Number(payload.execution_id || payload.executionId || 0);
  if (!Number.isInteger(executionId) || executionId <= 0) {
    throw new Error('automations_v2_execute requires payload.execution_id');
  }

  const execution = await FlowExecutionV2.findByPk(executionId);
  if (!execution) {
    return {
      status: 'completed',
      result: {
        execution_id: executionId,
        skipped: true,
        reason: 'execution_not_found',
      },
    };
  }

  if (['completed', 'failed', 'dead_letter', 'cancelled'].includes(execution.status)) {
    // A stop can win the race with the worker's acknowledgement of a SQL
    // commit. Record that confirmed capture without reopening the terminal run.
    if (execution.status === 'cancelled' && execution.last_error === 'automation_deactivated'
      && execution.idempotency_key?.startsWith('inbound_capture:')) {
      const template = await db.AutomationFlowTemplateV2.findByPk(execution.template_version_id);
      await flowEngineV2Service.reconcileCommittedCapture(execution, template, jobClaim);
    }
    return {
      status: 'completed',
      result: {
        execution_id: execution.id,
        already_terminal: true,
        execution_status: execution.status,
      },
    };
  }

  const options = { jobClaim };
  const waitingMeta = execution?.waiting_meta && typeof execution.waiting_meta === 'object'
    ? execution.waiting_meta
    : {};
  const waitingResumeMode = typeof waitingMeta.resume_mode === 'string'
    ? waitingMeta.resume_mode.trim().toLowerCase()
    : '';

  if (execution.status === 'waiting' && waitingMeta.kind === 'inbound_lead_capture_retry') {
    options.resumeMode = 'retry_current_node';
  } else if (payload.resume_mode === 'response' || payload.resume_mode === 'timeout' || payload.resume_mode === 'form_submission') {
    options.resumeMode = payload.resume_mode;
  } else if (execution.status === 'waiting') {
    if (
      waitingResumeMode === 'response'
      || waitingResumeMode === 'timeout'
      || waitingResumeMode === 'form_submission'
      || waitingResumeMode === 'retry_current_node'
    ) {
      options.resumeMode = waitingResumeMode;
    } else {
      options.resumeMode = 'timeout';
    }
  }

  const expectedConversationId = resolveInboundResponseConversationId(execution, payload, waitingMeta);
  const expectedInboundMessageIds = inboundResponseMessageIds(payload, waitingMeta);
  const bufferedInbound = options.resumeMode === 'response'
    ? await loadInboundResponseFromMessageIds(payload, waitingMeta, expectedConversationId)
    : null;
  options.responseBatchLoaded = Boolean(bufferedInbound);
  if (
    options.resumeMode === 'response'
    && expectedInboundMessageIds.length
    && (
      !bufferedInbound
      || bufferedInbound.loadedMessageIds.length !== expectedInboundMessageIds.length
    )
  ) {
    throw new Error('inbound_response_message_scope_mismatch');
  }
  if (options.resumeMode === 'response' && bufferedInbound?.loadedMessageIds?.length) {
    const firstInboundMessageId = bufferedInbound.loadedMessageIds[0];
    const humanReply = await findHumanReplyAfterMessage(expectedConversationId, firstInboundMessageId);
    if (humanReply) {
      await markBufferedResponseExecutionsForHumanReply({
        clinicId: execution.clinic_id,
        conversationId: expectedConversationId,
        humanMessageId: humanReply.id,
        executionId: execution.id,
        reason: 'human_reply_detected_before_response_resume',
      });
      options.stopBeforeSideEffects = true;
      options.humanTakeoverMessageId = humanReply.id;
    }
  }
  if (payload.response_text !== undefined) {
    options.responseText = payload.response_text;
  } else if (bufferedInbound) {
    options.responseText = bufferedInbound.responseText;
  } else if (options.resumeMode === 'response' && waitingMeta.pending_response_text !== undefined) {
    options.responseText = waitingMeta.pending_response_text;
  }
  if (Array.isArray(payload.response_items)) {
    options.responseItems = payload.response_items;
  } else if (bufferedInbound) {
    options.responseItems = bufferedInbound.responseItems;
  }

  if (bufferedInbound) {
    options.inboundMessageId = bufferedInbound.inboundMessageId;
  } else if (payload.inbound_message_id !== undefined) {
    options.inboundMessageId = payload.inbound_message_id;
  }
  if (bufferedInbound) {
    options.responseMediaKind = bufferedInbound.responseMediaKind;
  } else if (payload.response_media_kind !== undefined) {
    options.responseMediaKind = payload.response_media_kind;
  }
  if (bufferedInbound) {
    options.responseMediaId = bufferedInbound.responseMediaId;
  } else if (payload.response_media_id !== undefined) {
    options.responseMediaId = payload.response_media_id;
  }
  if (bufferedInbound) {
    options.responseMediaMimeType = bufferedInbound.responseMediaMimeType;
  } else if (payload.response_media_mime_type !== undefined) {
    options.responseMediaMimeType = payload.response_media_mime_type;
  }

  if (payload.form_submission !== undefined) {
    options.formSubmission = payload.form_submission;
  } else if (options.resumeMode === 'form_submission') {
    const pendingForm = waitingMeta.pending_form_submission;
    if (pendingForm && typeof pendingForm === 'object') {
      options.formSubmission = pendingForm;
    }
  }

  const updated = await flowEngineV2Service.runExecution(execution.id, options);

  if (updated.status === 'waiting') {
    if (updated.waiting_meta?.kind === 'whatsapp_dispatch' && _job?.id) {
      await jobClaim?.assert({});
      await _job.update({ max_attempts: Math.max(Number(_job.max_attempts || 0), 4096), priority: 'low' });
    }
    const receiptWait = require('../lib/businessProfileReceiptWait');
    if (receiptWait.needsReview(updated)) {
      return { status: 'failed', retryable: false, nextRunAt: null,
        error: Object.assign(new Error(receiptWait.REVIEW_ERROR), { code: receiptWait.REVIEW_ERROR }),
        result: { execution_id: updated.id, execution_status: updated.status,
          current_node_id: updated.current_node_id, manual_review_required: true } };
    }
    return {
      status: 'waiting',
      nextAllowedAt: updated.wait_until || new Date(Date.now() + DEFAULT_FLOW_WAITING_BACKOFF_MS),
      result: {
        execution_id: updated.id,
        execution_status: updated.status,
        current_node_id: updated.current_node_id,
        wait_until: updated.wait_until,
      },
    };
  }

  if (updated.status === 'failed' || updated.status === 'dead_letter') {
    return {
      status: 'failed',
      ...(updated.templateVersion?.trigger_config?.managed_feature === 'inbound_lead_capture'
        && require('./inboundLeadCaptureRecovery.service').captureNode(updated) ? { retryable: false } : {}),
      nextRunAt: null,
      error: new Error(updated.last_error || `flow_execution_${updated.status}`),
      result: {
        execution_id: updated.id,
        execution_status: updated.status,
        last_error: updated.last_error || null,
      },
    };
  }

  return {
    status: 'completed',
    result: {
      execution_id: updated.id,
      execution_status: updated.status,
      current_node_id: updated.current_node_id,
    },
  };
}

async function runWhatsappTemplateCreateJob(payload = {}, jobRequest = null) {
  if (payload.mode === 'reconcile_clinic_custom') {
    return { status: 'completed', result: await whatsappTemplatesService.reconcileClinicCustomTemplates(payload) };
  }
  if (['propagate_catalog_item', 'propagate_catalog_target'].includes(payload.mode)) {
    return whatsappTemplatesService.runCatalogPropagationJob(payload, jobRequest);
  }
  const wabaId = String(payload.wabaId || payload.waba_id || '').trim();
  if (!wabaId) {
    throw new Error('whatsapp_template_create requires payload.wabaId');
  }

  if (String(payload.mode || '').trim() === 'resubmit_stale_pending') {
    const result = await whatsappTemplatesService.runStalePendingTemplateResubmission(payload);
    return {
      status: 'completed',
      result: {
        wabaId,
        mode: 'resubmit_stale_pending',
        ...result,
      },
    };
  }

  const clinicId = payload.clinicId ?? payload.clinic_id ?? null;
  const groupId = payload.groupId ?? payload.group_id ?? null;
  const assignmentScope = payload.assignmentScope || payload.assignment_scope || 'unassigned';

  const provisioning = await whatsappTemplatesService.createTemplatesFromCatalog({
    wabaId,
    clinicId,
    groupId,
    assignmentScope,
    ...(payload.catalogTemplateIds !== undefined ? { catalogTemplateIds: payload.catalogTemplateIds } : {}),
  });

  return {
    status: 'completed',
    result: {
      wabaId,
      clinicId,
      groupId,
      assignmentScope,
      ...(provisioning ? { provisioning } : {}),
    },
  };
}

async function runLeadCallbackReminderJob(payload = {}, jobRequest = null) {
  const leadId = Number(payload.lead_id || 0);
  if (!Number.isInteger(leadId) || leadId <= 0) {
    throw new Error('lead_callback_reminder_notify requires payload.lead_id');
  }

  const lead = await LeadIntake.findByPk(leadId, {
    attributes: [
      'id',
      'clinica_id',
      'nombre',
      'callback_reminder_at',
      'callback_reminder_reason',
      'callback_reminder_notes',
      'callback_reminder_created_by',
      'callback_reminder_job_id',
      'callback_reminder_notified_at',
    ],
    raw: true,
  });

  if (!lead) {
    return {
      status: 'completed',
      result: { skipped: true, reason: 'lead_not_found', lead_id: leadId },
    };
  }

  const expectedJobId = Number(lead.callback_reminder_job_id || 0);
  if (jobRequest?.id && expectedJobId && expectedJobId !== Number(jobRequest.id)) {
    return {
      status: 'completed',
      result: { skipped: true, reason: 'stale_job', lead_id: leadId },
    };
  }

  if (!lead.callback_reminder_at) {
    return {
      status: 'completed',
      result: { skipped: true, reason: 'reminder_cleared', lead_id: leadId },
    };
  }

  const reminderAt = new Date(lead.callback_reminder_at);
  if (!Number.isFinite(reminderAt.getTime())) {
    return {
      status: 'completed',
      result: { skipped: true, reason: 'invalid_reminder_at', lead_id: leadId },
    };
  }

  if (reminderAt.getTime() > Date.now()) {
    return {
      status: 'waiting',
      nextAllowedAt: reminderAt,
      result: { waiting: true, lead_id: leadId },
    };
  }

  const userId = Number(lead.callback_reminder_created_by || payload.user_id || 0);
  if (!Number.isInteger(userId) || userId <= 0) {
    return {
      status: 'completed',
      result: { skipped: true, reason: 'missing_target_user', lead_id: leadId },
    };
  }

  const clinic = lead.clinica_id
    ? await Clinica.findByPk(lead.clinica_id, { attributes: ['id_clinica', 'nombre_clinica'], raw: true })
    : null;
  const reminderAtLabel = new Intl.DateTimeFormat('es-ES', {
    timeZone: 'Europe/Madrid',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(reminderAt);
  const content = buildNotificationContent('crm.call_back_reminder', {
    leadName: lead.nombre || 'Lead',
    clinicName: clinic?.nombre_clinica || null,
    reason: lead.callback_reminder_reason || null,
    reminderAtLabel,
  });

  const notification = await Notification.create({
    userId,
    role: '',
    subrole: '',
    category: 'crm',
    event: 'crm.call_back_reminder',
    title: content.title,
    message: content.message,
    icon: content.icon,
    level: content.level,
    clinicaId: lead.clinica_id || null,
    data: {
      link: '/marketing/leads',
      useRouter: true,
      kind: 'lead_callback_reminder',
      displayMode: 'persistent_alert',
      requiresAcknowledgement: true,
      leadId: lead.id,
      clinicId: lead.clinica_id || null,
      reminderAt: reminderAt.toISOString(),
      reason: lead.callback_reminder_reason || null,
      notes: lead.callback_reminder_notes || null,
    },
  });
  emitNotificationCreated(notification);

  await LeadIntake.update({
    callback_reminder_job_id: null,
    callback_reminder_notified_at: new Date(),
  }, {
    where: { id: lead.id },
  });

  return {
    status: 'completed',
    result: {
      lead_id: lead.id,
      notified_user_id: userId,
    },
  };
}

async function runAppointmentAutomationScheduleJob(payload = {}, jobClaim) {
  const appointmentId = Number(payload.appointment_id || 0);
  if (!Number.isInteger(appointmentId) || appointmentId <= 0) {
    throw new Error('appointment_automation_schedule_fire requires payload.appointment_id');
  }

  // Carga diferida para evitar circularidad con appointmentAutomationV2Runtime -> jobScheduler -> jobExecutor.
  const appointmentAutomationV2Runtime = require('./appointmentAutomationV2Runtime.service');
  const result = await appointmentAutomationV2Runtime.fireScheduledTrigger(payload, { jobClaim });

  if (result?.waiting && result?.scheduled_for) {
    return {
      status: 'waiting',
      nextAllowedAt: new Date(result.scheduled_for),
      result,
    };
  }

  return {
    status: 'completed',
    result,
  };
}

function buildScheduledJobHandlers() {
  return Object.values(SCHEDULED_JOB_DEFINITIONS).reduce((handlers, definition) => {
    handlers[definition.type] = async (payload = {}, jobRequest = null) => {
      const executor = metaSyncJobs[definition.executorMethod];
      if (typeof executor !== 'function') {
        throw new Error(
          `Scheduled job '${definition.type}' references missing executor '${definition.executorMethod}'`
        );
      }
      const executorPayload = {
        ...(definition.payloadDefaults || {}),
        ...(payload || {}),
      };
      if (definition.attachJobRequestId && jobRequest?.id) {
        executorPayload.jobRequestId = jobRequest.id;
      }
      if (['business_profile_recent', 'business_profile_backfill'].includes(definition.type)
        && Number(jobRequest?.attempts) > 1) {
        const failures = jobRequest.result_summary?.report?.errors;
        if (Array.isArray(failures) && failures.length && failures.every(row =>
          Number.isSafeInteger(row.clinicaId) && row.clinicaId > 0 && typeof row.locationId === 'string' && row.locationId)) {
          executorPayload.retryMappings = failures.map(({ clinicaId, locationId }) => ({ clinicId: clinicaId, locationId }));
        }
      }
      const result = ['meta_ads_recent', 'meta_ads_midday', 'meta_ads_backfill'].includes(definition.type)
        ? await executor.call(metaSyncJobs, executorPayload,
          jobRequest ? require('../lib/metaAdsSyncContinuation').contextForJob(jobRequest) : undefined)
        : await executor.call(metaSyncJobs, executorPayload);
      if (
        result?.status === 'failed'
        && result.retryable === undefined
        && definition.reportedFailureRetryable === false
      ) {
        return { ...result, retryable: false };
      }
      return result;
    };
    return handlers;
  }, {});
}

const JOB_HANDLERS = {
  ...buildScheduledJobHandlers(),
  email_send: async (payload = {}, jobRequest = null) => (
    emailDeliveryService.runEmailSendJob(payload, jobRequest)
  ),
  system_notification_dispatch: async (payload = {}, jobRequest = null) => (
    systemNotificationsService.runDispatchJob(payload, jobRequest)
  ),
  meta_ads_backfill_for_sites: async (payload = {}) => {
    const mappings = Array.isArray(payload.mappings) ? payload.mappings : [];
    const clinicIds = Array.from(new Set([
      ...(Array.isArray(payload.clinicIds) ? payload.clinicIds : []),
      ...mappings.map((item) => item?.clinicId ?? item?.clinicaId),
    ].map(Number).filter(Number.isFinite)));
    if (!clinicIds.length) {
      throw new Error('meta_ads_backfill_for_sites requires mappings or clinicIds');
    }
    return metaSyncJobs.executeAdsBackfill({ ...payload, clinicIds });
  },
  web_backfill_for_sites: async (payload = {}) => metaSyncJobs.executeWebBackfillForSites(payload.siteMappings || payload.mappings || []),
  analytics_backfill_properties: async (payload = {}) => metaSyncJobs.executeAnalyticsBackfillForProperties(payload.mappings || []),
  business_profile_backfill_locations: async (payload = {}) => metaSyncJobs.executeBusinessProfileBackfillForLocations(payload.mappings || []),
  marketing_competition_heatmap_refresh: async (payload = {}) => metaSyncJobs.executeCompetitionHeatmapRefresh(payload),
  marketing_ai_visibility_run: async (payload = {}) => marketingAiVisibilityService.executeRun(payload),
  web_content_generation: async (payload = {}, jobRequest = null) => (
    webContentGenerationService.executeGeneration(payload, { jobRequest })
  ),
  'marketing_web.landing_published.v1': async (payload = {}) => {
    const result = await require('./campaignDestinationBindings.service').consumeLandingPublishedEvent(payload);
    return { status: 'completed', result };
  },
  'marketing_web.destination_ready.v1': async (payload = {}) => (
    require('./campaignDestinationBindings.service').runDestinationReadyEventJob(payload)
  ),
  'marketing_campaign.destination_apply.v1': async (payload = {}) => (
    require('./campaignDestinationBindings.service').runDestinationApplyJob(payload)
  ),
  'marketing_campaign.destination_rollback.v1': async (payload = {}) => (
    require('./campaignDestinationBindings.service').runDestinationRollbackJob(payload)
  ),
  'managed_campaign.google_search_create.v1': async (payload = {}, jobRequest = null) => (
    require('./managedCampaignProviderExecution.service').runExecutionJob(payload, jobRequest)
  ),
  'managed_campaign.google_search_activate.v1': async (payload = {}, jobRequest = null) => (
    require('./managedCampaignProviderExecution.service').runActivationJob(payload, jobRequest)
  ),
  'managed_campaign.google_search_rollback.v1': async (payload = {}, jobRequest = null) => (
    require('./managedCampaignProviderExecution.service').runRollbackJob(payload, jobRequest)
  ),
  guided_campaign_goal_policy_apply: async (payload = {}) => (
    require('./guidedCampaignOptimizationJobs.service').runGuidedCampaignOptimizationJob(payload)
  ),
  campaign_workspace_optimization_apply: async (payload = {}, jobRequest = null) => (
    require('./campaignWorkspaceOptimizationExecution.service').runOptimizationAdjustmentJob(payload, jobRequest)
  ),
  campaign_workspace_optimization_check: async (payload = {}, jobRequest = null) => (
    require('./campaignWorkspaceOptimizationExecution.service').runOptimizationAdjustmentJob(payload, jobRequest, { readOnly: true })
  ),
  campaign_workspace_optimization_evaluate: async (payload = {}, jobRequest = null) => (
    require('./campaignWorkspaceOptimizationEvaluation.service').runOptimizationEvaluation(payload, jobRequest)
  ),
  campaign_workspace_destination_check: async (payload = {}, jobRequest = null) => (
    require('./campaignWorkspaceDestinationRefresh.service').runDestinationRefresh(payload, jobRequest)
  ),
  campaign_workspace_google_first_check: async (payload = {}, jobRequest = null) => (
    require('./campaignWorkspaceFirstCheck.service').runFirstCheck(payload, jobRequest)
  ),
  campaign_workspace_meta_first_check: async (payload = {}, jobRequest = null) => (
    require('./campaignWorkspaceFirstCheck.service').runFirstCheck(payload, jobRequest)
  ),
  business_profile_review_match: async (payload = {}) => googleReviewMatchService.runBusinessProfileReviewMatchJob(payload),
  whatsapp_coexistence_sync_contacts: async (payload = {}) => whatsappCoexistenceService.runContactsSyncJob(payload),
  whatsapp_coexistence_sync_history: async (payload = {}) => whatsappCoexistenceService.runHistorySyncJob(payload),
  whatsapp_template_create: async (payload = {}, jobRequest) => runWhatsappTemplateCreateJob(payload, jobRequest),
  whatsapp_template_sync_delayed: async (payload = {}) => whatsappTemplatesService.runDelayedSyncTemplatesJob(payload),
  whatsapp_language_rollout: async (payload = {}, jobRequest = null) => (
    require('./whatsappLanguageRollout.service').runRolloutJob(payload, jobRequest)
  ),
  marketing_bulk_send_dispatch: async (payload = {}, jobRequest) => marketingBulkSendsService.runDispatchJob(payload, jobRequest),
  marketing_bulk_email_dispatch: async (payload = {}, jobRequest) => require('./marketingEmailDispatch.service').runDispatchJob(payload, jobRequest),
  marketing_review_request_reminder: async (payload = {}, jobRequest) => marketingBulkSendsService.runReviewRequestReminderJob(payload, jobRequest),
  marketing_review_request_no_response: async (payload = {}, jobRequest) => marketingBulkSendsService.runReviewNoResponseJob(payload, jobRequest),
  automation_inbound_dispatch: async (payload = {}, jobRequest = null) => (
    require('./automationInboundMessage.service').runInboundDispatchJob(payload, jobRequest)
  ),
  automation_message_received_fire: async (payload = {}, jobRequest = null) => (
    require('./automationInboundMessage.service').runMessageReceivedFireJob(payload, jobRequest)
  ),
  automations_v2_execute: async (payload = {}, job, claim) => runAutomationFlowV2Job(payload, job, claim),
  patient_mobile_verification_dispatch: async payload => require('./patientMobileVerification.service').current().dispatch(payload),
  patient_program_booking_notice_dispatch: async payload => require('./patientProgramBookingNotice.service').current().dispatch(payload),
  patient_mobile_verification_reconcile: async payload => require('./patientMobileVerificationLifecycle.service').current().run(payload),
  appointment_visit_dispatch: async (payload = {}, job, claim) => require('./appointmentVisitManaged.service').current().runDispatch(payload, job, claim),
  automation_whatsapp_quiet_send: async (payload = {}) => flowEngineV2Service.runScheduledWhatsappSendJob(payload),
  whatsapp_authorized_dispatch_retry: async (payload, job, claim) => require('./whatsappDispatchWait.service').run(payload, job, claim),
  lead_assistant_appointment_created: async payload => require('./leadAssistantAppointmentEvents.service').dispatch(require('../../models'), payload),
  appointment_same_day_catchup: async payload => require('./appointmentSameDayCatchup.service').run(payload),
  whatsapp_manual_template_resend: async (payload = {}) => require('./whatsappTemplateResend.service').dispatch(payload),
  appointment_manual_notice: async payload => require('./appointmentManualNotice.service').current().dispatch(payload),
  appointment_automation_schedule_fire: async (payload = {}, _job, claim) => runAppointmentAutomationScheduleJob(payload, claim),
  lead_callback_reminder_notify: async (payload = {}, jobRequest) => runLeadCallbackReminderJob(payload, jobRequest),
  lead_auto_reply_backfill: async (payload = {}, jobRequest) => (
    require('./leadAutoReply.service').runPendingBatchJob(payload, jobRequest)
  ),
  intake_quickchat_summary_materialize: async (payload = {}) => (
    intakeQuickChatOutboxService.runIntakeQuickChatSummaryMaterializeJob(payload)
  ),
  quickchat_subscribe_page_messages: async payload => require('./socialInboxSubscriptions.service').run(require('../../models'), payload),
  quickchat_social_receive: async payload => {
    const namespace=process.env.JOB_RUNTIME_NAMESPACE||process.env.RUNTIME_NAMESPACE;
    if (!namespace||namespace==='gateway'||payload?.__runtime_namespace!==namespace||!/^[a-f0-9]{64}$/.test(payload.receiptKey)) throw Error('social_job_scope');
    await require('./socialInbox.service').service().importReceipt(payload.receiptKey);
    return { processed:true };
  },
  campaign_meta_lead_receive: async (payload = {}, jobRequest = null) => (
    require('./metaLeadReception.service').runMetaLeadReceptionJob(payload, jobRequest)
  ),
  campaign_google_leads_sync: async (payload = {}, jobRequest = null) => (
    require('./googleLeadReception.service').runGoogleLeadSync(payload, jobRequest)
  ),
  campaign_google_crm_signal: async (payload = {}, jobRequest = null) => (
    require('./googleLeadLifecycleJob.service').runGoogleLeadLifecycleSignalJob(payload, jobRequest)
  ),
  campaign_meta_crm_signal: async (payload = {}, jobRequest = null) => (
    require('./metaLeadLifecycleJob.service').runMetaLeadLifecycleSignalJob(payload, jobRequest)
  ),
  campaign_web_signal: async (payload = {}, jobRequest = null) => (
    require('./campaignWorkspaceWebSignalJob.service').runWebSignalJob(payload, jobRequest)
  ),
  campaign_meta_page_reception: async (payload = {}, jobRequest = null) => (
    require('./campaignWorkspaceMetaPage.service').runPageReceptionJob(payload, jobRequest)
  ),
  // Carga diferida: publicación importa compilador/modelos Web y no debe
  // introducir un ciclo durante el arranque del worker global.
  web_publication_deploy: async (payload = {}, jobRequest = null) => (
    require('./webPublicationDeployment.service').runPublicationDeploymentJob(payload, jobRequest)
  ),
  // Outbox durable de rotación del runtime/HMAC de landings WordPress. La
  // carga diferida evita ciclos IntakeConfig -> modelos -> JobExecutor.
  web_intake_runtime_reconcile: async (payload = {}, jobRequest = null) => (
    require('./webIntakeRuntimeReconciliation.service')
      .runIntakeRuntimeReconciliationJob(payload, jobRequest)
  ),
};

const asPromiseWithTimeout = (promise, timeoutMs) => {
  let timeoutId;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error('JOB_EXECUTOR_TIMEOUT')), timeoutMs);
  });

  return Promise.race([
    promise.finally(() => clearTimeout(timeoutId)),
    timeoutPromise
  ]);
};

const buildTimeoutFailureResult = () => ({
  status: 'failed',
  nextRunAt: null,
  syncLogId: null,
  retryable: false,
  error: new Error(
    'Se excedió el tiempo máximo; no se reintentará automáticamente porque la ejecución original no puede cancelarse'
  ),
});

const asNonNegativeCount = (value) => {
  const count = Number(value);
  return Number.isFinite(count) && count >= 0 ? count : null;
};

const readFirstCount = (containers, keys) => {
  for (const container of containers) {
    if (!container || typeof container !== 'object') continue;
    for (const key of keys) {
      const count = asNonNegativeCount(container[key]);
      if (count !== null) return count;
    }
  }
  return null;
};

function normalizeScheduledExecutionResult(result) {
  if (!result || result.status !== 'completed') {
    return result;
  }

  const containers = [result, result.report, result.status_report].filter(Boolean);
  const errorCount = Math.max(0, ...containers.map((container) => {
    const value = container?.errors;
    return Array.isArray(value) ? value.length : (asNonNegativeCount(value) || 0);
  }));

  if (!errorCount) {
    return result;
  }

  const processed = readFirstCount(containers, [
    'processedAccounts',
    'processedProperties',
    'processedLocations',
    'processedAssets',
    'processedSites',
    'processed',
    'recordsProcessed',
    'records_processed',
    'succeeded',
    'successes',
  ]) || 0;
  const explicitEligible = readFirstCount(containers, [
    'accounts',
    'properties',
    'locations',
    'assets',
    'sites',
    'campaigns',
    'eligible',
    'checked',
    'scanned',
    'total',
  ]);
  const eligible = Math.max(explicitEligible || 0, processed + errorCount);

  if (eligible > 0 && processed === 0) {
    return {
      ...result,
      status: 'failed',
      retryable: true,
      total_failure: true,
      outcome: { eligible, processed, errors: errorCount },
    };
  }

  return {
    ...result,
    status: 'completed_with_errors',
    partial: true,
    outcome: { eligible, processed, errors: errorCount },
  };
}

function resolveNextRun({ pauseUntil, backoffMs }) {
  if (pauseUntil) {
    const resume = new Date(pauseUntil);
    if (!Number.isNaN(resume.getTime())) {
      return resume;
    }
  }
  const ms = Number(backoffMs);
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_WAITING_BACKOFF_MS;
  return new Date(Date.now() + safeMs);
}

async function runJob(jobRequest) {
  return require('./platformAudit.delegation').runJob(jobRequest.payload || {}, {
    kind: 'native', type: String(jobRequest?.type), jobRef: String(jobRequest.id), attempt: Number(jobRequest.attempts || 0),
  }, payload => runJobHandler(jobRequest, payload));
}

async function runJobHandler(jobRequest, delegatedPayload) {
  const jobType = normalizeJobType(jobRequest?.type);
  let handler = JOB_HANDLERS[jobType];
  if (!handler && jobType === 'automations_v2_execute') {
    // Salvaguarda frente a estados parciales de carga del módulo en arranque.
    handler = (payload, job, claim) => runAutomationFlowV2Job(payload, job, claim);
  }
  if (!handler) {
    throw new Error(`No handler registered for job type '${jobType || jobRequest?.type || 'unknown'}'`);
  }

  let active = true;
  const claim = createJobClaim(jobRequest, { isActive: () => active });
  try {
    const payload = delegatedPayload || jobRequest.payload || {};
    const execution = Promise.resolve().then(() => handler(payload, jobRequest, claim));
    // Promise.race no cancela el handler original. Los cron del catálogo deben
    // finalizar por sí mismos para que nunca se reprograme un segundo barrido
    // mientras el primero aún puede seguir mutando proveedores o la BD.
    const rawResult = shouldUseExecutionTimeout(jobType)
      ? await asPromiseWithTimeout(execution, DEFAULT_TIMEOUT_MS)
      : await execution;
    const result = isBackgroundIntegrationJob(jobType)
      ? normalizeScheduledExecutionResult(rawResult)
      : rawResult;

    if (result && result.status === 'waiting') {
      const nextRunAt = resolveNextRun({
        pauseUntil: result.nextAllowedAt || result.pauseUntil,
        backoffMs: result.backoffMs
      });
      return {
        status: 'waiting',
        nextRunAt,
        syncLogId: result.syncLogId || null,
        error: result.error instanceof Error ? result.error : null,
        result
      };
    }

    if (result && result.status === 'failed') {
      const handlerError = result.error instanceof Error
        ? result.error
        : new Error(result.error_message || `${jobType} devolvió estado failed`);
      return {
        status: 'failed',
        nextRunAt: null,
        syncLogId: result.syncLogId || null,
        error: handlerError,
        retryable: result.retryable !== false,
        result,
      };
    }

    return {
      status: 'completed',
      nextRunAt: null,
      syncLogId: result?.syncLogId || null,
      result
    };
  } catch (error) {
    if (error && error.message === 'JOB_EXECUTOR_TIMEOUT') {
      return buildTimeoutFailureResult();
    }

    return {
      status: 'failed',
      nextRunAt: null,
      syncLogId: null,
      error
    };
  } finally {
    // Promise.race does not cancel the handler. Typed side effects and flow
    // acceptance must reject this claim after timeout or return.
    active = false;
  }
}

module.exports = {
  runJob,
  JOB_HANDLERS,
  _inboundResponseMessageIds: inboundResponseMessageIds,
  _loadInboundResponseFromMessageIds: loadInboundResponseFromMessageIds,
  _resolveInboundResponseConversationId: resolveInboundResponseConversationId,
  _shouldUseExecutionTimeout: shouldUseExecutionTimeout,
  _buildTimeoutFailureResult: buildTimeoutFailureResult,
  _normalizeScheduledExecutionResult: normalizeScheduledExecutionResult,
};

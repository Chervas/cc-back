'use strict';

const crypto = require('crypto');
const db = require('../../models');
const jobRequestsService = require('./jobRequests.service');
const jobScheduler = require('./jobScheduler.service');
const { validOrigins } = require('./leadAssistantOrigin.service');
const { attachSocialNodes } = require('../lib/lead-social-flow');
const { resolveLeadAutoReplyWait } = require('./clinicOpeningHours.service');
const { evaluatePendingLeadContact, isEffectiveContactAttempt } = require('./leadContactState.service');
const { canUserSelectWhatsappTemplate } = require('../lib/whatsapp-template-ownership');
const { isApprovedTemplateInWaba } = require('../lib/whatsapp-template-scope');
const { haveSameTemplateComponents } = require('../lib/whatsapp-template-components');
const { extractWhatsappTemplateDisplayButtons } = require('../lib/whatsapp-template-display');
const { FORM_AD, FORM_NIGHT, PERMISSION, AD_IMAGE, NIGHT_IMAGE, NIGHT_OPTIONS, matchesFamily } =
  require('../lib/lead-form-whatsapp-templates');
const { resolveTemplateInWaba } = require('./whatsappTemplateScope.service');
const whatsappService = require('./whatsapp.service');
const forms = require('./leadAutoReplyFormPolicy.service');

const { Op } = db.Sequelize;
const FEATURE_KEY = 'lead_auto_reply';
const CATALOG_NAME = 'auto_bienvenida_lead';
const BASE_TEMPLATE_KEY = 'lead_auto_reply_system';
const FLOW_NAME = 'Responder consultas automáticamente';
const BACKFILL_JOB_TYPE = 'lead_auto_reply_backfill';
const TERMINAL_LEAD_STATUSES = ['citado', 'acudio_cita', 'convertido', 'descartado'];
const SOURCE_VALUES = new Set(['write', 'call']);
const TIMING_VALUES = new Set(['immediate', 'next_day']);
const SCHEDULE_VALUES = new Set(['clinic_hours', 'all_days']);
const LEAD_TEMPLATE_VARIABLES = new Set([
  'nombre', 'nombre_paciente', 'patient_name', 'first_name',
  'telefono', 'telefono_paciente', 'email', 'email_paciente',
  'nombre_clinica', 'clinic_name', 'telefono_clinica', 'direccion_clinica',
  'nombre_remitente', 'sender_name', 'nombre_persona_contacto',
  'anuncio', 'origen_solicitud', 'usuario_nombre', 'fecha_entrada_lead',
]);
const LEAD_TEMPLATE_USAGES = new Set(['lead_auto_reply', 'lead_primera_visita']);
const COMMUNICATION_SCOPE = 'marketing';

function toIntOrNull(value) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function cleanString(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function isTrue(value) {
  return value === true || value === 1 || ['1', 'true'].includes(cleanString(value).toLowerCase());
}

function cloneJson(value) {
  return value === undefined || value === null ? value : JSON.parse(JSON.stringify(value));
}

function clinicTemplateKey(clinicId) {
  return `${BASE_TEMPLATE_KEY}__clinic_${clinicId}`;
}

function normalizeSources(value) {
  const source = Array.isArray(value) ? value : [value];
  return Array.from(new Set(source.map(cleanString).filter((item) => SOURCE_VALUES.has(item))));
}

const SOCIAL_ENTRIES = new Set(['instagram_dm', 'instagram_comment', 'messenger_dm', 'whatsapp_dm']);

function socialEntries(raw, strict = false) {
  if (raw === undefined) return {};
  const invalid = () => {
    if (!strict) return {};
    throw Object.assign(new Error('Selecciona una acción válida para cada entrada. Los mensajes de Instagram deben tener entre 1 y 1000 caracteres.'), {
      status: 400, code: 'lead_auto_reply_social_entry_invalid',
    });
  };
  if (!raw || Object.getPrototypeOf(raw) !== Object.prototype) return invalid();
  const entries = {};
  for (const [key, rule] of Object.entries(raw)) {
    if (!SOCIAL_ENTRIES.has(key) || !rule || Object.getPrototypeOf(rule) !== Object.prototype) return invalid();
    const fields = Object.keys(rule).filter(field => field !== 'inbound_capture_separate').sort().join(',');
    if (Object.hasOwn(rule, 'inbound_capture_separate') && rule.inbound_capture_separate !== true) return invalid();
    if (key === 'whatsapp_dm' && !['message', 'assistant'].includes(rule.action)) return invalid();
    if (fields === 'action' && rule.action === 'notify') entries[key] = { action: 'notify' };
    else if ((fields === 'action,audience,version' || (fields === 'action,audience,origins,version' && validOrigins(rule.origins))) &&
        rule.action === 'assistant' && key !== 'messenger_dm' &&
        ['leads', 'all'].includes(rule.audience) && Number.isSafeInteger(rule.version) && rule.version >= 1) {
      entries[key] = { action: 'assistant', audience: rule.audience, version: rule.version };
      if (rule.origins) entries[key].origins = [...rule.origins];
    }
    else if (['action,text', 'action,audience,text', 'action,origins,text', 'action,audience,origins,text'].includes(fields)
        && rule.action === 'message' && key !== 'messenger_dm' && typeof rule.text === 'string'
        && rule.text.trim().length > 0 && rule.text.trim().length <= 1000
        && (!Object.hasOwn(rule, 'audience') || ['all', 'leads'].includes(rule.audience))
        && (!Object.hasOwn(rule, 'origins') || validOrigins(rule.origins))) {
      entries[key] = { action: 'message', text: rule.text.trim() };
      if (rule.audience) entries[key].audience = rule.audience;
      if (rule.origins) entries[key].origins = [...rule.origins];
    }
    else return invalid();
    if (rule.inbound_capture_separate === true) entries[key].inbound_capture_separate = true;
  }
  return entries;
}

function normalizeConfig(raw = {}) {
  return {
    ...(raw.inbound_capture_separate === true ? { inbound_capture_separate: true } : {}),
    managed_feature: FEATURE_KEY,
    configured: raw.configured === true,
    ...(raw.response_scope === 'commercial' ? {
      response_scope: 'commercial',
      respond_outside_hours: raw.respond_outside_hours === true,
      form_ad_template_id: toIntOrNull(raw.form_ad_template_id),
      form_night_template_id: toIntOrNull(raw.form_night_template_id),
      bulk_followup_template_id: toIntOrNull(raw.bulk_followup_template_id),
      resume_followup_template_id: toIntOrNull(raw.resume_followup_template_id),
    } : {}),
    sources: normalizeSources(raw.sources || raw.contact_sources).filter(source => raw.response_scope !== 'commercial' || source === 'write'),
    social_entries: socialEntries(raw.social_entries),
    timing: TIMING_VALUES.has(cleanString(raw.timing)) ? cleanString(raw.timing) : 'immediate',
    schedule_scope: SCHEDULE_VALUES.has(cleanString(raw.schedule_scope)) ? cleanString(raw.schedule_scope) : 'clinic_hours',
    whatsapp_template_id: toIntOrNull(raw.whatsapp_template_id || raw.template_id),
    whatsapp_catalog_template_id: toIntOrNull(raw.whatsapp_catalog_template_id || raw.catalog_template_id),
    whatsapp_template_name: cleanString(raw.whatsapp_template_name || raw.template_name) || null,
    whatsapp_template_language: cleanString(raw.whatsapp_template_language || raw.language_code) || null,
    sender_display_name: cleanString(raw.sender_display_name || raw.contact_person_name) || null,
    communication_scope: COMMUNICATION_SCOPE,
    updated_at: raw.updated_at || null,
    updated_by: toIntOrNull(raw.updated_by),
  };
}

function leadTemplateBindings(config = {}) {
  const senderName = cleanString(config.sender_display_name);
  return {
    nombre: '{{lead.nombre}}',
    nombre_paciente: '{{lead.nombre}}',
    patient_name: '{{lead.nombre}}',
    first_name: '{{lead.nombre}}',
    telefono: '{{lead.telefono}}',
    telefono_paciente: '{{lead.telefono}}',
    email: '{{lead.email}}',
    email_paciente: '{{lead.email}}',
    nombre_clinica: '{{clinica.nombre}}',
    clinic_name: '{{clinica.nombre}}',
    telefono_clinica: '{{clinica.telefono}}',
    direccion_clinica: '{{clinica.direccion}}',
    nombre_remitente: senderName,
    sender_name: senderName,
    nombre_persona_contacto: senderName,
    usuario_nombre: senderName || 'Recepción',
    fecha_entrada_lead: '{{trigger.data.lead_date_display}}',
    anuncio: '{{trigger.data.ad_reference}}',
    origen_solicitud: '{{trigger.data.request_reference}}',
  };
}

function getTemplateVariables(template) {
  let variables = template?.variables;
  if (typeof variables === 'string') {
    try {
      variables = JSON.parse(variables);
    } catch (_error) {
      variables = [];
    }
  }
  if (Array.isArray(variables)) return variables;
  if (variables && typeof variables === 'object') {
    return Object.entries(variables).map(([name, value]) => (
      value && typeof value === 'object' ? { name, ...value } : { name }
    ));
  }
  return [];
}

function getUnsupportedLeadTemplateVariables(template) {
  return getTemplateVariables(template)
    .map((variable) => ({
      name: cleanString(variable?.name || variable?.key).toLowerCase(),
      label: cleanString(variable?.name || variable?.key) || `posición ${variable?.position || '?'}`,
    }))
    .filter((variable) => !variable.name || !LEAD_TEMPLATE_VARIABLES.has(variable.name))
    .map((variable) => variable.label);
}

function isLeadAutoReplyTemplate(template) {
  const hasLeadUsage = getTemplateVariables(template).some((variable) => (
    LEAD_TEMPLATE_USAGES.has(cleanString(variable?.template_usage).toLowerCase())
  ));
  if (hasLeadUsage) return true;
  const names = [template?.name, template?.catalog?.name, template?.catalog?.family_key]
    .map((value) => cleanString(value).toLowerCase())
    .filter(Boolean);
  return names.some((name) => name.includes('lead_primera_visita') || name.includes('lead_auto_reply') ||
    [FORM_AD, FORM_NIGHT, PERMISSION].some(family => name === family || name.startsWith(family + '_v')));
}

function handlesOutbound(config) {
  return config.sources.length > 0 || !!config.bulk_followup_template_id || !!config.resume_followup_template_id;
}

function buildManagedNodes(config) {
  if (!handlesOutbound(config)) return attachSocialNodes([
    { id: 'N1', type: 'trigger/lead_nuevo', config: cloneJson(config), outputs: { on_success: 'N10' }, position: { x: 320, y: 120 } },
    { id: 'N10', type: 'control/end', config: {}, outputs: {}, position: { x: 320, y: 320 } },
  ], config);
  const callDelay = config.timing === 'immediate'
    ? { duration: 1, unit: 'hours' }
    : { duration: 0, unit: 'minutes' };
  const scheduleConfig = {
    mode: 'clinic_schedule',
    timing: config.timing,
    schedule_scope: config.schedule_scope,
    datetime_expression: '{{trigger.data.event_at}}',
    ...(config.response_scope === 'commercial' ? { managed_form_delivery: true } : {}),
  };
  const nodes = [
    {
      id: 'N1', type: 'trigger/lead_nuevo', config: cloneJson(config),
      outputs: { on_success: config.sources.length === 2 ? 'N2' : (config.sources[0] === 'call' ? 'N4' : 'N3') },
      position: { x: 320, y: 120 },
    },
    {
      id: 'N3', type: 'delay/wait_until', config: scheduleConfig,
      outputs: { on_complete: 'N6' }, position: { x: 320, y: 520 },
    },
    {
      id: 'N6', type: 'condition/field_check',
      config: {
        mode: 'lead_contact_state',
        left_ref: { source: 'context', path: 'lead.id', value_type: 'number', label: 'Lead actual' },
        operator: 'exists',
      },
      outputs: { on_true: 'N7', on_false: 'N10' }, position: { x: 320, y: 700 },
    },
    {
      id: 'N7', type: 'condition/field_check',
      config: {
        mode: 'simple',
        left_ref: {
          source: 'trigger_data',
          path: 'historical_pending',
          value_type: 'boolean',
          label: '¿Es un lead nuevo?',
        },
        operator: 'equals',
        right_value: false,
        true_label: 'Sí, acaba de llegar',
        false_label: 'No, ya estaba pendiente',
      },
      outputs: { on_true: 'N9', on_false: config.response_scope === 'commercial' ? 'N9' : 'N8' }, position: { x: 320, y: 880 },
    },
    ...(config.response_scope === 'commercial' ? [] : [{
      id: 'N8', type: 'control/rate_limit',
      config: {
        target_node_id: 'N9',
        target_node_label: 'Enviar WhatsApp',
        interval_duration: 30,
        interval_unit: 'minutes',
        bucket_prefix: FEATURE_KEY,
        respect_clinic_schedule: config.schedule_scope === 'clinic_hours',
        schedule_scope: config.schedule_scope,
        sender_mode: 'clinic_default',
        template_usage: FEATURE_KEY,
        communication_scope: COMMUNICATION_SCOPE,
      },
      outputs: { on_complete: 'N9' }, position: { x: 620, y: 1060 },
    }]),
    {
      id: 'N9', type: 'action/send_whatsapp',
      config: {
        message_mode: 'template',
        template_id: config.whatsapp_template_id,
        catalog_template_id: config.whatsapp_catalog_template_id,
        template_name: config.whatsapp_template_name,
        language_code: config.whatsapp_template_language || 'es',
        recipient_mode: 'context_lead',
        sender_mode: 'clinic_default',
        quiet_hours_enabled: false,
        communication_scope: COMMUNICATION_SCOPE,
        variables_named: leadTemplateBindings(config),
        template_usage: FEATURE_KEY,
      },
      outputs: { on_success: 'N10', on_fail: 'N10' }, position: { x: 320, y: 1240 },
    },
    {
      id: 'N10', type: 'control/end', config: {},
      outputs: {}, position: { x: 320, y: 1420 },
    },
  ];
  if (config.sources.length === 2) {
    nodes.push({
      id: 'N2', type: 'condition/field_check',
      config: {
        mode: 'simple',
        left_ref: { source: 'trigger_data', path: 'event_kind', value_type: 'string', label: '¿Cómo ha contactado?' },
        operator: 'equals', right_value: 'write',
        true_label: 'Ha escrito', false_label: 'Ha solicitado una llamada',
      },
      outputs: { on_true: 'N3', on_false: 'N4' }, position: { x: 320, y: 280 },
    });
  }
  if (config.sources.includes('call')) {
    nodes.push({
      id: 'N4', type: 'delay/fixed', config: callDelay,
      outputs: { on_complete: 'N3' }, position: { x: 620, y: 420 },
    });
  }
  return attachSocialNodes(nodes, config);
}

async function findLatestClinicFlow(clinicId, options = {}) {
  return db.AutomationFlowTemplateV2.findOne({
    where: {
      template_key: clinicTemplateKey(clinicId),
      published_at: { [Op.ne]: null },
      ...(options.activeOnly ? { is_active: true } : {}),
    },
    order: [['version', 'DESC']],
    ...(options.transaction ? { transaction: options.transaction, lock: options.transaction.LOCK.UPDATE } : {}),
  });
}

async function loadSelectedTemplate(config, clinicId, wabaId) {
  if (!config.whatsapp_template_id) return null;
  const template = await db.WhatsappTemplate.findOne({
    where: { id: config.whatsapp_template_id, is_active: true },
    attributes: [
      'id', 'clinic_id', 'name', 'display_name', 'status', 'components', 'variables',
      'language', 'catalog_template_id', 'created_by_user_id', 'origin', 'is_active',
      'waba_id', 'retired_at', 'superseded_by_template_id',
    ],
  });
  if (!template) return null;

  const row = template.toJSON ? template.toJSON() : template;
  const targetWaba = wabaId ?? (await whatsappService.getClinicConfig(clinicId, { purpose: 'lead_first_contact' }))?.wabaId;
  if (isApprovedTemplateInWaba(row, { wabaId: targetWaba, clinicId })) return template;
  return resolveTemplateInWaba({ template, wabaId: targetWaba, clinicId });
}

async function buildReadiness(config, clinicId) {
  if (!config.sources.length && Object.keys(config.social_entries).length) {
    return { ready: config.configured, reasons: config.configured ? [] : ['configuration_incomplete'], has_clinic_hours: null, template: null };
  }
  const reasons = [];
  if (!config.configured || !config.sources.length) reasons.push('configuration_incomplete');
  if (!config.sender_display_name) reasons.push('sender_display_name_required');
  const template = await loadSelectedTemplate(config, clinicId);
  if (!template) reasons.push('whatsapp_template_not_found');
  else {
    if (cleanString(template.status).toUpperCase() !== 'APPROVED') reasons.push('whatsapp_template_not_approved');
    if (!isLeadAutoReplyTemplate(template)) reasons.push('whatsapp_template_not_for_lead_auto_reply');
    if (getUnsupportedLeadTemplateVariables(template).length) reasons.push('whatsapp_template_variables_unsupported');
  }

  let hasClinicHours = true;
  if (config.schedule_scope === 'clinic_hours') {
    const schedule = await resolveLeadAutoReplyWait({ clinicId, scheduleScope: 'clinic_hours', timing: 'immediate' });
    hasClinicHours = schedule.reason !== 'clinic_hours_not_configured';
    if (!hasClinicHours) reasons.push('clinic_hours_not_configured');
  }
  return {
    ready: reasons.length === 0,
    reasons,
    template: template ? (template.toJSON ? template.toJSON() : template) : null,
    has_clinic_hours: hasClinicHours,
  };
}

async function getStatus(clinicId) {
  const [flow, clinic, publication] = await Promise.all([
    findLatestClinicFlow(clinicId),
    db.Clinica.findByPk(clinicId, { attributes: ['nombre_clinica'], raw: true }),
    db.LeadAssistantPublication?.findOne({where:{clinic_id:clinicId},attributes:['version'],order:[['version','DESC']],raw:true}),
  ]);
  const config = normalizeConfig(flow?.trigger_config || {});
  const readiness = await buildReadiness(config, clinicId);
  // The public form round-trips only the clinic's choices, including older clients.
  delete config.inbound_capture_separate;
  for (const rule of Object.values(config.social_entries)) delete rule.inbound_capture_separate;
  return {
    whatsapp_prepared_supported: true,
    separate_capture_supported: true,
    feature: FEATURE_KEY,
    clinic_id: clinicId,
    whatsapp_assistant_supported: true,
    assistant_approved_version: publication?.version || null,
    clinic_name: cleanString(clinic?.nombre_clinica) || `Clínica ${clinicId}`,
    configured: config.configured,
    active: flow?.is_active === true,
    config,
    readiness,
    flow: flow ? {
      id: flow.id,
      public_id: flow.public_id,
      template_key: flow.template_key,
      version: flow.version,
      name: flow.name,
    } : null,
  };
}

async function selectWhatsappTemplate(config, clinicId, actorUserId) {
  const selectedTemplate = await loadSelectedTemplate(config, clinicId);
  if (!selectedTemplate) {
    const error = new Error('La plantilla de WhatsApp no pertenece a esta clínica o ya no está disponible.');
    error.status = 409;
    error.code = 'whatsapp_template_not_found';
    throw error;
  }
  const selectedTemplateJson = selectedTemplate.toJSON ? selectedTemplate.toJSON() : selectedTemplate;
  if (!canUserSelectWhatsappTemplate(selectedTemplateJson, actorUserId)) {
    const error = new Error('No tienes permiso para usar esta plantilla de WhatsApp.');
    error.status = 403;
    error.code = 'whatsapp_template_forbidden';
    throw error;
  }
  const unsupportedVariables = getUnsupportedLeadTemplateVariables(selectedTemplateJson);
  if (unsupportedVariables.length) {
    const error = new Error('Esta plantilla necesita datos que no están disponibles en un lead nuevo.');
    error.status = 409;
    error.code = 'whatsapp_template_variables_unsupported';
    error.details = unsupportedVariables;
    throw error;
  }
  if (!isLeadAutoReplyTemplate(selectedTemplateJson)) {
    const error = new Error('Selecciona una plantilla preparada para responder a leads nuevos.');
    error.status = 409;
    error.code = 'whatsapp_template_not_for_lead_auto_reply';
    throw error;
  }
  config.whatsapp_template_id = Number(selectedTemplate.id);
  config.whatsapp_template_name = selectedTemplate.name;
  config.whatsapp_catalog_template_id = toIntOrNull(selectedTemplate.catalog_template_id);
  config.whatsapp_template_language = cleanString(selectedTemplate.language) || 'es';
}

async function selectFormVariant(id, family, clinicId, actorUserId, wabaId) {
  const template = await loadSelectedTemplate({whatsapp_template_id:id}, clinicId, wabaId);
  const names = [template?.catalog?.family_key, template?.catalog?.name, template?.name].map(cleanString);
  if (!template || cleanString(template.status).toUpperCase() !== 'APPROVED' ||
      !names.some(name => name === family || name.startsWith(family + '_v')) ||
      (actorUserId && !canUserSelectWhatsappTemplate(template.toJSON ? template.toJSON() : template, actorUserId))) {
    throw Object.assign(new Error('Esta plantilla de formulario debe estar aprobada para el WhatsApp de la clínica.'), {status:409,code:'lead_auto_reply_form_template_unavailable'});
  }
  return template;
}

async function approvedFormTemplates(clinicId, wabaId, families, language) {
  if (!wabaId || !families.length) return {};
  const rows = await db.WhatsappTemplate.findAll({
    where: { waba_id: wabaId, status: 'APPROVED', is_active: true, retired_at: null, superseded_by_template_id: null,
      ...(language ? { language } : {}) },
    include: [{ model: db.WhatsappTemplateCatalog, as: 'catalog', required: true,
      attributes: ['id', 'name', 'family_key', 'components'],
      where: { family_key: { [Op.in]: families }, is_active: true } }],
    order: [['id','DESC']],
  });
  const templates = {};
  for (const row of rows) {
    const family = row.catalog.family_key;
    if (!templates[family] && isApprovedTemplateInWaba(row, { wabaId, clinicId }) && matchesFamily(row.name, family) &&
        haveSameTemplateComponents(row.components, row.catalog.components)) templates[family] = row;
  }
  return templates;
}

async function formDelivery({ clinicId, lead, config, wabaId, night }) {
  const ad = (night || config.form_ad_template_id) ? await forms.adReference(db, lead) : null;
  const modern = !!config.form_ad_template_id;
  if (!ad && !night && !modern) return null;
  const family = night ? NIGHT_IMAGE : AD_IMAGE;
  const families = [...(ad ? [family] : []), ...((night || modern) ? [NIGHT_OPTIONS] : [])];
  const approved = await approvedFormTemplates(clinicId, wabaId, families, config.whatsapp_template_language || 'es');
  if (approved[family]) {
    const image = await forms.adImage(db, clinicId, ad);
    if (image) return { template: approved[family], image, ad };
  }
  const template = approved[NIGHT_OPTIONS] ||
    (!modern && night ? await selectFormVariant(config.form_night_template_id, FORM_NIGHT, clinicId, null, wabaId) : null);
  return template ? { template, requestReference: ad ? 'un formulario de nuestra campaña' : 'nuestro formulario' } : null;
}

async function getFormPreview(clinicId) {
  const [flow, sender] = await Promise.all([
    findLatestClinicFlow(clinicId),
    whatsappService.getClinicConfig(clinicId, { purpose: 'lead_first_contact' }),
  ]);
  const templates = await approvedFormTemplates(clinicId, sender?.wabaId,
    [AD_IMAGE, NIGHT_IMAGE, NIGHT_OPTIONS], flow?.trigger_config?.whatsapp_template_language || 'es');
  const preview = { day_image_template_id: templates[AD_IMAGE]?.id || null,
    night_image_template_id: templates[NIGHT_IMAGE]?.id || null, night_text_template_id: templates[NIGHT_OPTIONS]?.id || null,
    image_url: null };
  if (!preview.day_image_template_id && !preview.night_image_template_id) return preview;
  const leads = await db.LeadIntake.findAll({ where: { clinica_id: clinicId, source: 'meta_ads',
    external_source: 'meta_leadgen', archived_at: null }, order: [['id','DESC']], limit: 8,
    attributes: ['id','clinica_id','source','external_source','external_id'], raw: true });
  for (const lead of leads) {
    const ad = await forms.adReference(db, lead);
    preview.image_url = await forms.adImage(db, clinicId, ad);
    if (preview.image_url) break;
  }
  return preview;
}

async function prepareLeadFormSend(execution, nodeConfig, context, resolveSenderWaba) {
  const flow = execution?.templateVersion?.trigger_config;
  if (flow?.managed_feature !== FEATURE_KEY || flow.response_scope !== 'commercial' ||
      execution.trigger_type !== 'lead_nuevo' || nodeConfig.template_usage !== FEATURE_KEY) return null;
  const id = toIntOrNull(execution.trigger_entity_id);
  const lead = id && await db.LeadIntake.findOne({where:{id,clinica_id:execution.clinic_id},attributes:forms.FORM_ATTRIBUTES,raw:true});
  const trigger = context.trigger?.data || {};
  const recontact = trigger.recontact_kind;
  const hours = await require('./leadAutoReplySendHours.service').evaluate({
    db, clinicId: execution.clinic_id, receivedAt: Date.parse(trigger.event_at), findOpening: true,
    allowFreshOutside: flow.respond_outside_hours === true && trigger.form_outside_hours === true &&
      trigger.historical_pending !== true && !recontact,
  });
  if (!hours.allowed) return hours.waitUntil ? { waitUntil: hours.waitUntil } : { skip:'lead_reply_outside_hours' };
  if (recontact) {
    const job = trigger.backfill_job_id && await db.JobRequest.findByPk(trigger.backfill_job_id,{
      attributes:['type','payload','requested_by_role'],raw:true,
    });
    const planned = job?.payload?.recontacts?.[id];
    if (job?.type !== BACKFILL_JOB_TYPE || job?.requested_by_role !== 'user' ||
        Number(job.payload?.clinic_id) !== Number(execution.clinic_id) ||
        Number(job.payload?.flow_id) !== Number(execution.template_version_id) ||
        planned?.kind !== recontact || Number(planned.messageId) !== Number(trigger.recontact_message_id))
      return {skip:'recontact_scope_mismatch'};
    const current = await forms.recontact(db,lead);
    const templateId = recontact === 'bulk' ? flow.bulk_followup_template_id : recontact === 'resume' ? flow.resume_followup_template_id : null;
    if (!current || current.kind !== recontact || Number(current.messageId) !== Number(trigger.recontact_message_id) || !templateId)
      return {skip:'recontact_no_longer_eligible'};
    const template = await selectFormVariant(templateId, PERMISSION, execution.clinic_id, null, await resolveSenderWaba?.());
    return {config:{...nodeConfig,template_id:template.id,catalog_template_id:template.catalog_template_id,template_name:template.name,
      language_code:template.language || 'es'}};
  }
  const eligibility = await forms.inspect(db, lead);
  if (!eligibility.eligible) return {skip:eligibility.reason};
  const night = trigger.form_outside_hours === true && flow.form_night_template_id;
  if (!night && !flow.form_ad_template_id) return null;
  const wabaId = resolveSenderWaba ? await resolveSenderWaba() :
    (await whatsappService.getClinicConfig(execution.clinic_id, { purpose: 'lead_first_contact' }))?.wabaId;
  const delivery = await formDelivery({ clinicId: execution.clinic_id, lead, config: flow, wabaId, night });
  if (!delivery) return flow.form_ad_template_id ? { skip:'lead_form_updated_template_unavailable' } : null;
  const { template, image, ad, requestReference } = delivery;
  return {config:{
    ...nodeConfig, template_id:template.id, catalog_template_id:template.catalog_template_id, template_name:template.name,
    language_code:template.language || 'es',
    ...(requestReference ? { variables_named: { ...nodeConfig.variables_named, origen_solicitud: requestReference } } : {}),
  }, ...(image ? { adMedia: { image, adId: ad.ad_id, templateId: template.id, wabaId } } : {}) };
}

async function saveConfig({ clinicId, actorUserId, input }) {
  if (Object.hasOwn(input, 'social_entries')) socialEntries(input.social_entries, true);
  const previous = await findLatestClinicFlow(clinicId);
  const config = normalizeConfig({
    ...(previous?.trigger_config || {}),
    ...input,
    configured: true,
    updated_at: new Date().toISOString(),
    updated_by: actorUserId,
  });
  config.inbound_capture_separate = true;
  if (config.response_scope === 'commercial') {
    for (const rule of Object.values(config.social_entries)) {
      if (rule.action !== 'notify') rule.audience = 'all';
    }
  }
  const priorRules = socialEntries(previous?.trigger_config?.social_entries);
  for (const [key, rule] of Object.entries(config.social_entries)) {
    const prior = priorRules[key];
    const comparable = value => value && JSON.stringify({action: value.action, audience: value.audience ?? (value.action === 'message' ? 'all' : undefined),
      origins: value.origins?.slice().sort(), version: value.version, text: value.text});
    if (rule.action !== 'notify' && (prior?.inbound_capture_separate || comparable(prior) !== comparable(rule))) rule.inbound_capture_separate = true;
    else delete rule.inbound_capture_separate;
  }
  const empty = !handlesOutbound(config) && !Object.keys(config.social_entries).length;
  const clearing = empty && input.active !== true && Object.hasOwn(input, 'social_entries') &&
    Object.keys(socialEntries(previous?.trigger_config?.social_entries)).length > 0;
  if ((empty && !clearing) || (config.sources.length && (!config.whatsapp_template_id || !config.sender_display_name))) {
    const error = new Error(config.sources.length ? 'Selecciona el origen, una plantilla y el nombre de la persona que contactará con los leads.' : 'Selecciona al menos una entrada de WhatsApp o redes.');
    error.status = 400;
    error.code = 'lead_auto_reply_configuration_incomplete';
    throw error;
  }
  if (clearing) config.configured = false;
  if (config.sources.length) {
    await selectWhatsappTemplate(config, clinicId, actorUserId);
    if (config.response_scope === 'commercial') {
      for (const [field, family] of [['form_ad_template_id', FORM_AD], ['form_night_template_id', FORM_NIGHT]]) {
        if (config[field]) await selectFormVariant(config[field], family, clinicId, actorUserId);
      }
      if ([config.form_ad_template_id, config.form_night_template_id].filter(Boolean).includes(config.whatsapp_template_id)) {
        throw Object.assign(new Error('Elige una plantilla habitual de primera visita o de permiso.'), {status:400,code:'lead_auto_reply_form_default_invalid'});
      }
    }
  }
  else {
    // Preserve the last authorized template for re-enabling WhatsApp.
    const previousConfig = normalizeConfig(previous?.trigger_config || {});
    for (const field of ['whatsapp_template_id', 'whatsapp_template_name', 'whatsapp_catalog_template_id', 'whatsapp_template_language', 'sender_display_name']) {
      config[field] = previousConfig[field];
    }
  }
  const readiness = await buildReadiness(config, clinicId);
  const requestedActive = !clearing && (input.active === true || (input.active === undefined && previous?.is_active === true));
  if (config.response_scope === 'commercial') {
    for (const id of new Set([config.bulk_followup_template_id,config.resume_followup_template_id].filter(Boolean)))
      await selectFormVariant(id,PERMISSION,clinicId,actorUserId);
  }
  if (requestedActive && !readiness.ready) {
    const error = new Error(readiness.reasons.includes('clinic_hours_not_configured')
      ? 'No hay un horario de clínica configurado.'
      : 'La automatización todavía no está lista para activarse.');
    error.status = 409;
    error.code = readiness.reasons[0] || 'lead_auto_reply_not_ready';
    error.details = readiness.reasons;
    throw error;
  }

  const templateKey = clinicTemplateKey(clinicId);
  await db.sequelize.transaction(async (transaction) => {
    const clinic = await db.Clinica.findByPk(clinicId, {
      attributes: ['id_clinica', 'grupoClinicaId'], raw: true, transaction, lock: transaction.LOCK.UPDATE,
    });
    if (!clinic) throw Object.assign(new Error('Clínica no encontrada.'), { status: 404, code: 'clinic_not_found' });
    for (const version of new Set(Object.values(config.social_entries).filter(rule => rule.action === 'assistant').map(rule => rule.version))) {
      if (!await db.LeadAssistantPublication.findOne({where:{clinic_id:clinicId,version},attributes:['version'],transaction})) {
        throw Object.assign(new Error('Aprueba la configuración del asistente para esta clínica.'), {status:409,code:'assistant_version_unavailable'});
      }
    }
    const latest = await findLatestClinicFlow(clinicId, { transaction });
    if (latest?.id !== previous?.id || latest?.is_active !== previous?.is_active)
      throw Object.assign(new Error('La configuración ha cambiado. Vuelve a abrirla para guardar tus cambios.'), { status: 409, code: 'lead_auto_reply_configuration_changed' });
    if (previous) {
      await db.AutomationFlowTemplateV2.update(
        { is_active: false },
        { where: { template_key: templateKey, published_at: { [Op.ne]: null } }, transaction }
      );
    }
    await db.AutomationFlowTemplateV2.create({
      public_id: previous?.public_id || `flw_lead_auto_reply_clinic_${clinicId}`,
      template_key: templateKey,
      version: Number(previous?.version || 0) + 1,
      engine_version: 'v2',
      name: FLOW_NAME,
      description: Object.keys(config.social_entries).length ? 'Gestiona las entradas de leads según las acciones configuradas por la clínica.' : 'Responde por WhatsApp a nuevos leads según el canal, el plazo y el horario configurados.',
      trigger_type: 'lead_nuevo',
      trigger_config: config,
      is_active: requestedActive,
      is_system: false,
      clinic_id: clinicId,
      group_id: toIntOrNull(clinic.grupoClinicaId),
      entry_node_id: 'N1',
      nodes: buildManagedNodes(config),
      published_at: new Date(),
      published_by: actorUserId,
      created_by: actorUserId || 1,
    }, { transaction });
  });
  return getStatus(clinicId);
}

async function setActive({ clinicId, active }) {
  const flow = await findLatestClinicFlow(clinicId);
  if (!flow) {
    const error = new Error('Configura la automatización antes de activarla.');
    error.status = 409;
    error.code = 'lead_auto_reply_configuration_required';
    throw error;
  }
  if (active) {
    const readiness = await buildReadiness(normalizeConfig(flow.trigger_config || {}), clinicId);
    if (!readiness.ready) {
      const error = new Error(readiness.reasons.includes('clinic_hours_not_configured')
        ? 'No hay un horario de clínica configurado.'
        : 'La automatización todavía no está lista para activarse.');
      error.status = 409;
      error.code = readiness.reasons[0] || 'lead_auto_reply_not_ready';
      error.details = readiness.reasons;
      throw error;
    }
  }
  await require('../lib/automation-runtime-stop').setActive(flow, active === true);
  return getStatus(clinicId);
}

async function validateFlowActivation(flow) {
  const rawConfig = flow?.trigger_config || {};
  if (rawConfig.managed_feature !== FEATURE_KEY) return { managed: false, ready: true, reasons: [] };
  const config = normalizeConfig(rawConfig);
  const clinicId = toIntOrNull(flow?.clinic_id);
  if (!clinicId) return { managed: true, ready: false, reasons: ['clinic_not_found'] };
  return { managed: true, ...(await buildReadiness(config, clinicId)) };
}

function buildExecutionContext(lead, eventKind, eventAt, triggerData = {}) {
  return {
    trigger: {
      type: 'lead_nuevo',
      data: {
        lead_id: lead.id,
        lead_intake_id: lead.id,
        clinic_id: lead.clinica_id,
        clinica_id: lead.clinica_id,
        event_kind: eventKind,
        event_at: eventAt.toISOString(),
        historical_pending: false,
        ...triggerData,
      },
    },
    lead: {
      id: lead.id,
      lead_intake_id: lead.id,
      clinica_id: lead.clinica_id,
      nombre: lead.nombre || null,
      telefono: lead.telefono || null,
      email: lead.email || null,
      status_lead: lead.status_lead || null,
    },
    outputs: {},
  };
}

async function enqueueForLead({
  lead,
  eventKind,
  eventAt = new Date(),
  idempotencyScope = 'event',
  bypassSourceFilter = false,
  expectedFlowId = null,
  nextRunAt = null,
  triggerData = {},
}) {
  const clinicId = toIntOrNull(lead?.clinica_id);
  const normalizedKind = cleanString(eventKind);
  if (!clinicId || !SOURCE_VALUES.has(normalizedKind)) return { skipped: true, reason: 'invalid_event_scope' };
  if (await require('../lib/metaLeadHistoricalRecovery').suppressesAutomaticReply(db, lead)) {
    return { skipped: true, reason: 'meta_historical_recovery' };
  }
  const flow = await findLatestClinicFlow(clinicId, { activeOnly: true });
  if (!flow || expectedFlowId && Number(flow.id) !== Number(expectedFlowId)) return { skipped: true, reason: 'no_active_flow' };
  const config = normalizeConfig(flow.trigger_config || {});
  const recontact = config.response_scope === 'commercial' && triggerData.recontact_kind &&
    expectedFlowId && triggerData.backfill_job_id;
  if (!config.configured || (!recontact && (!config.sources.length || (!bypassSourceFilter && !config.sources.includes(normalizedKind))))) {
    return { skipped: true, reason: 'event_source_disabled' };
  }

  const eventDate = eventAt instanceof Date ? eventAt : new Date(eventAt);
  if (config.response_scope === 'commercial') {
    const candidate = await db.LeadIntake.findOne({where:{id:lead.id,clinica_id:clinicId},attributes:forms.FORM_ATTRIBUTES,raw:true});
    if (recontact) {
      const current = await forms.recontact(db,candidate);
      if (!current || current.kind !== triggerData.recontact_kind || Number(current.messageId) !== Number(triggerData.recontact_message_id))
        return {skipped:true,reason:'recontact_no_longer_eligible'};
    } else {
      const eligibility = await forms.inspect(db,candidate);
      if (normalizedKind !== 'write' || !eligibility.eligible) return {skipped:true,reason:eligibility.reason || 'call_origin'};
    }
    const clinic = await db.Clinica.findByPk(clinicId,{attributes:['id_clinica','configuracion'],raw:true});
    const createdAt = new Date(candidate.created_at || eventDate);
    triggerData = {...triggerData,lead_date_display:new Intl.DateTimeFormat('es-ES',{
      timeZone:require('./clinicOpeningHours.service').resolveClinicTimeZone(clinic),day:'2-digit',month:'2-digit',year:'numeric',
    }).format(createdAt)};
    if (config.respond_outside_hours && config.form_night_template_id && config.timing === 'immediate' &&
        !triggerData.historical_pending && Date.now() - eventDate.getTime() < require('./leadAutoReplySendHours.service').FRESH_REPLY_MS) {
      const open = await require('./clinicOpeningHours.service').resolveClinicOpenState({clinicId,now:eventDate});
      if (open.has_schedule && open.open_now === false) triggerData = {...triggerData,form_outside_hours:true};
    }
  }
  const digest = crypto.createHash('sha256')
    .update(`${flow.id}:${lead.id}:lead_auto_reply:${cleanString(idempotencyScope) || 'event'}`)
    .digest('hex');
  const idempotencyKey = `lead_auto_reply:${digest}`;
  let execution = await db.FlowExecutionV2.findOne({ where: { idempotency_key: idempotencyKey } });
  let created = false;
  if (!execution) {
    try {
      execution = await require('../lib/automation-runtime-stop').createExecution({
        idempotency_key: idempotencyKey,
        template_version_id: flow.id,
        engine_version: 'v2',
        status: 'running',
        context: buildExecutionContext(lead, normalizedKind, eventDate, triggerData),
        current_node_id: flow.entry_node_id,
        trigger_type: 'lead_nuevo',
        trigger_entity_type: 'lead_nuevo',
        trigger_entity_id: lead.id,
        clinic_id: clinicId,
        group_id: toIntOrNull(lead.grupo_clinica_id || flow.group_id),
        created_by: toIntOrNull(flow.created_by) || 1,
      });
      created = true;
    } catch (error) {
      if (require('../lib/automation-runtime-stop').isStop(error)) return { skipped: true, reason: 'no_active_flow' };
      if (error?.name !== 'SequelizeUniqueConstraintError') throw error;
      execution = await db.FlowExecutionV2.findOne({ where: { idempotency_key: idempotencyKey } });
    }
  }
  if (!execution || !['running', 'waiting'].includes(cleanString(execution.status).toLowerCase())) {
    return { skipped: true, reason: 'execution_terminal', execution_id: execution?.id || null };
  }
  const { job } = await jobRequestsService.enqueueUniqueJobRequest({
    type: 'automations_v2_execute',
    priority: 'critical',
    origin: 'lead_auto_reply',
    payload: { execution_id: execution.id },
    dedupeScope: `flow_execution:${execution.id}`,
    nextRunAt,
    requestedBy: toIntOrNull(flow.created_by) || 1,
    requestedByRole: 'system',
  });
  if (!nextRunAt || +nextRunAt <= Date.now()) jobScheduler.triggerImmediate(job.id).catch(() => {});
  return { skipped: false, created, execution_id: execution.id, job_request_id: job.id };
}

function resolveLeadEventKind(lead) {
  return isTrue(lead?.call_initiated) || cleanString(lead?.source).toLowerCase() === 'call_click'
    ? 'call'
    : 'write';
}

function addSkipReason(summary, reason) {
  const normalized = cleanString(reason) || 'unknown';
  summary.skipped_reasons = {
    ...(summary.skipped_reasons || {}),
    [normalized]: Number(summary.skipped_reasons?.[normalized] || 0) + 1,
  };
}

function resolvePendingBatchSources(config, includeCallPending = false) {
  const sources = normalizeSources(config?.sources);
  if (sources.length && includeCallPending && !sources.includes('call')) sources.push('call');
  return sources;
}

async function listPendingLeadIds(clinicId, config, { sources = config?.sources } = {}) {
  const enabledSources = new Set(normalizeSources(sources));
  if (!enabledSources.size) return [];
  const ids = [];
  let cursor = 0;
  while (true) {
    const rows = await db.LeadIntake.findAll({
      where: {
        clinica_id: clinicId,
        id: { [Op.gt]: cursor },
        archived_at: null,
        telefono: { [Op.ne]: null },
        status_lead: { [Op.notIn]: TERMINAL_LEAD_STATUSES },
      },
      attributes: [
        'id', 'clinica_id', 'grupo_clinica_id', 'source', 'telefono', 'call_initiated',
        'created_at', 'external_source', 'external_id',
      ],
      order: [['id', 'ASC']],
      limit: 100,
      raw: true,
    });
    if (!rows.length) break;
    for (const lead of rows) {
      cursor = Math.max(cursor, Number(lead.id) || cursor);
      if (!cleanString(lead.telefono)) continue;
      if (await require('../lib/metaLeadHistoricalRecovery').suppressesAutomaticReply(db, lead)) continue;
      const eventKind = resolveLeadEventKind(lead);
      if (!enabledSources.has(eventKind)) continue;
      const contactState = await evaluatePendingLeadContact({
        leadId: lead.id,
        triggeredAt: lead.created_at || new Date(),
      });
      if (contactState.decision) ids.push(lead.id);
    }
    if (rows.length < 100) break;
  }
  return ids;
}

const INSTAGRAM_REPLY_KEYS = ['instagram_dm', 'instagram_comment'];
const canReplyToSocial = (config, key) => ['assistant', 'message'].includes(config.social_entries[key]?.action);
const canSendPending = config => config.response_scope === 'commercial'
  ? handlesOutbound(config) || canReplyToSocial(config, 'whatsapp_dm') ||
    INSTAGRAM_REPLY_KEYS.some(key => canReplyToSocial(config, key))
  : !!config.sources.length;

async function plannedGroups(clinicId, config, flowId) {
  const openReplies = {}, recontacts = {}, socialReplies = {};
  const groups = [
    {key:'wa_open',label:'Mensajes recientes de WhatsApp',
      description:config.social_entries.whatsapp_dm?.action === 'assistant' ? 'Respuesta de Cleo' : 'Mensaje preparado',eligible:true,lead_ids:[]},
    {key:'instagram_dm',label:'Mensajes recientes de Instagram',description:'Respuesta en Instagram',eligible:true,lead_ids:[]},
    {key:'instagram_comment',label:'Comentarios recientes de Instagram',description:'Un mensaje privado',eligible:true,lead_ids:[]},
    {key:'form_ad',label:'Formularios de anuncios',description:'Respuesta por WhatsApp',eligible:true,lead_ids:[]},
    {key:'form',label:'Formularios sin anuncio',description:'Mensaje habitual',eligible:true,lead_ids:[]},
    {key:'bulk',label:'Respuestas a envíos masivos fuera de plazo',description:'Plantilla para pedir permiso',eligible:true,lead_ids:[]},
    {key:'resume',label:'Consultas a medias fuera de plazo',description:'Plantilla para retomar el contacto',eligible:true,lead_ids:[]},
    {key:'call',label:'Nos han llamado',description:'Fuera del envío',eligible:false,lead_ids:[]},
    {key:'nearby_call',label:'Contactos con llamada reciente',description:'Fuera del envío',eligible:false,lead_ids:[]},
  ];
  const byKey = Object.fromEntries(groups.map(group => [group.key,group]));
  let cursor = null;
  const seen = new Set();
  while (true) {
    const rows = await db.LeadIntake.findAll({
      where:{clinica_id:clinicId, ...(cursor ? {id:{[Op.lt]:cursor}} : {}), archived_at:null,
        telefono:{[Op.ne]:null},status_lead:{[Op.notIn]:TERMINAL_LEAD_STATUSES}},
      attributes:forms.FORM_ATTRIBUTES, order:[['id','DESC']], limit:100, raw:true,
    });
    for (const lead of rows) {
      const identity = require('../lib/phone').getPhoneIdentityCandidates(lead.telefono)[0];
      if (!identity || seen.has(identity)) continue;
      if (forms.isCall(lead)) { byKey.call.lead_ids.push(lead.id); seen.add(identity); continue; }
      if (forms.whatsappDeclined(lead) || await require('../lib/metaLeadHistoricalRecovery').suppressesAutomaticReply(db,lead)) continue;
      const check = await forms.inspect(db,lead);
      if (check.reason === 'nearby_call' || check.reason === 'form_source_unverified' && await forms.hasNearbyCall(db,lead)) {
        byKey.nearby_call.lead_ids.push(lead.id); seen.add(identity); continue;
      }
      if (config.social_entries.whatsapp_dm &&
          (check.eligible || ['form_source_unverified','outbound_message_registered'].includes(check.reason))) {
        const reply = await require('./leadAssistantWhatsapp.service').current().pendingCandidate(lead,flowId);
        if (reply) {
          openReplies[lead.id] = reply.claimId;
          byKey.wa_open.lead_ids.push(lead.id);
          seen.add(identity);
          continue;
        }
      }
      if ((config.bulk_followup_template_id || config.resume_followup_template_id) &&
          (check.eligible || ['form_source_unverified','outbound_message_registered'].includes(check.reason))) {
        const followup = await forms.recontact(db,lead);
        if (followup && config[followup.kind + '_followup_template_id']) {
          recontacts[lead.id] = followup;
          byKey[followup.kind].lead_ids.push(lead.id);
          seen.add(identity);
          continue;
        }
      }
      if (!config.sources.includes('write') || !check.eligible) continue;
      const ad = config.form_ad_template_id && await forms.adReference(db,lead);
      byKey[ad?'form_ad':'form'].lead_ids.push(lead.id);
      seen.add(identity);
    }
    if (rows.length < 100) break;
    cursor = rows.at(-1).id;
  }
  if (INSTAGRAM_REPLY_KEYS.some(key => canReplyToSocial(config, key))) {
    const handled = new Set(groups.flatMap(group => group.lead_ids));
    const threads = await db.Conversation.findAll({
      where: {
        clinic_id: clinicId, channel: 'instagram', last_message_at: { [Op.gt]: new Date(Date.now() - 7 * 86400000) },
      },
      include: [{
        model: db.LeadIntake, as: 'lead', required: true, attributes: forms.FORM_ATTRIBUTES,
        where: { clinica_id: clinicId, archived_at: null, status_lead: { [Op.notIn]: TERMINAL_LEAD_STATUSES } },
      }],
      order: [['last_message_at', 'DESC']],
    });
    for (const thread of threads) {
      const lead = thread.lead;
      if (handled.has(lead.id) || forms.isCall(lead) || await forms.hasNearbyCall(db, lead)) continue;
      const reply = await require('./socialLeadAutomation.service').pendingCandidate(thread, flowId);
      if (!reply) continue;
      socialReplies[lead.id] = reply.key;
      byKey[reply.type].lead_ids.push(lead.id);
      handled.add(lead.id);
    }
  }
  return {openReplies,recontacts,socialReplies,groups:groups.filter(group => group.lead_ids.length).map(group => ({...group,count:group.lead_ids.length}))};
}

async function samplePendingGroup(group, config, clinicId) {
  const explanations = {
    wa_open:config.social_entries.whatsapp_dm?.action === 'assistant' ?
      'Cleo responde según la conversación y la promoción, por el mismo número de WhatsApp donde llegó el mensaje.' :
      config.social_entries.whatsapp_dm?.text,
    call:'La entrada fue una llamada y queda para el equipo.',
    nearby_call:'Hay una llamada del mismo contacto cerca de la entrada aunque el lead siga como «Nuevo».',
  };
  if (INSTAGRAM_REPLY_KEYS.includes(group.key)) {
    const rule = config.social_entries[group.key];
    return {...group,example:rule.action === 'assistant'
      ? 'Cleo responde por Instagram según la consulta y la promoción de origen.' : rule.text};
  }
  if (explanations[group.key]) return {...group,example:explanations[group.key]};
  const id = {form_ad:config.whatsapp_template_id,form:config.whatsapp_template_id,
    bulk:config.bulk_followup_template_id,resume:config.resume_followup_template_id}[group.key];
  let delivery = null;
  if (group.key === 'form_ad' && group.lead_ids.length) {
    const [lead, sender] = await Promise.all([
      db.LeadIntake.findOne({ where: {id:group.lead_ids[0],clinica_id:clinicId}, attributes:forms.FORM_ATTRIBUTES,raw:true }),
      whatsappService.getClinicConfig(clinicId, { purpose: 'lead_first_contact' }),
    ]);
    if (lead) delivery = await formDelivery({ clinicId, lead, config, wabaId:sender?.wabaId, night:false });
  }
  const template = delivery?.template || (id && await loadSelectedTemplate({whatsapp_template_id:id},clinicId));
  const component = (Array.isArray(template?.components) ? template.components : []).find(item => item.type === 'BODY');
  const body = component?.text || template?.catalog?.body_text || null;
  return {...group, ...(group.key === 'form_ad' ? {description:'Incluye la imagen cuando está disponible'} : {}),
    ...(delivery?.image ? {example_image:delivery.image} : {}),
    ...(body ? {example_buttons:extractWhatsappTemplateDisplayButtons(template).map(button=>button.text),
      example:body.replace(/\{\{\s*([^}]+?)\s*\}\}/g,(_,raw) => {
    const key = /^\d+$/.test(raw) ? getTemplateVariables(template).find(item=>Number(item.position)===Number(raw))?.name : raw;
    if (key === 'anuncio') return '[Anuncio de origen]';
    if (['nombre','nombre_paciente','first_name','patient_name'].includes(key)) return 'Ana';
    if (['nombre_remitente','usuario_nombre','sender_name'].includes(key)) return config.sender_display_name || 'Recepción';
    if (['nombre_clinica','clinic_name'].includes(key)) return '[Clínica]';
    if (key === 'fecha_entrada_lead') return '[Fecha de la consulta]';
    return '—';
  })} : {})};
}

function batchError(code, message) {
  return Object.assign(new Error(message), {status:400,code});
}

async function parseDelivery(clinicId, input = {}) {
  const result = {start_at:new Date().toISOString(), batch_size:null, gap_minutes:null};
  if (input.start_local) {
    const value = String(input.start_local);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value))
      throw batchError('lead_auto_reply_invalid_start','Elige una fecha y una hora válidas.');
    const clinic = await db.Clinica.findByPk(clinicId, {attributes:['id_clinica','configuracion'],raw:true});
    const timeZone = require('./clinicOpeningHours.service').resolveClinicTimeZone(clinic);
    const start = require('../lib/voucher-schedule-calendar').resolveLocalInstant(value.slice(0,10),value.slice(11)+':00',timeZone);
    if (!Number.isFinite(+start) || +start < Date.now())
      throw batchError('lead_auto_reply_invalid_start','La fecha de envío tiene que ser futura.');
    result.start_at = start.toISOString();
  }
  if (input.batch_size != null || input.gap_minutes != null) {
    if (!Number.isSafeInteger(input.batch_size) || input.batch_size < 1 || input.batch_size > 100 ||
        !Number.isSafeInteger(input.gap_minutes) || input.gap_minutes < 1 || input.gap_minutes > 120)
      throw batchError('lead_auto_reply_invalid_batch','Revisa el tamaño y la pausa de las tandas.');
    result.batch_size = input.batch_size;
    result.gap_minutes = input.gap_minutes;
  }
  return result;
}

async function getPendingPreview(clinicId) {
  const flow = await findLatestClinicFlow(clinicId);
  const config = normalizeConfig(flow?.trigger_config || {});
  if (flow && config.configured && config.response_scope === 'commercial') {
    const {groups} = await plannedGroups(clinicId,config,flow.id);
    const shown = await Promise.all(groups.map(group=>samplePendingGroup(group,config,clinicId)));
    return {clinic_id:clinicId,flow_id:flow.id,count:groups.filter(group=>group.eligible).reduce((sum,group)=>sum+group.count,0),
      optional_call_count:0,configured:true,groups:shown};
  }
  if (!flow || !config.configured || !config.sources.length) {
    return { clinic_id: clinicId, count: 0, optional_call_count: 0, configured: false };
  }
  const leadIds = await listPendingLeadIds(clinicId, config, {sources:config.sources.filter(source=>source==='write')});
  const optionalCallIds = [];
  return {
    clinic_id: clinicId,
    count: leadIds.length,
    optional_call_count: optionalCallIds.length,
    configured: true,
  };
}

async function startPendingBatch({ clinicId, actorUserId, selection, flowId, delivery }) {
  const flow = await findLatestClinicFlow(clinicId, { activeOnly: true });
  if (!flow) {
    const error = new Error('Activa la automatización antes de enviar a los leads pendientes.');
    error.status = 409;
    error.code = 'lead_auto_reply_not_active';
    throw error;
  }
  const config = normalizeConfig(flow.trigger_config || {});
  if (!config.configured || !canSendPending(config)) return { job_id: null, total: 0, status: 'completed' };
  const planned = config.response_scope === 'commercial';
  let leadIds, timing, openReplies, recontacts, socialReplies;
  if (planned) {
    if (Number(flowId) !== Number(flow.id) || !Array.isArray(selection) || !selection.length ||
        selection.some(row => !row || typeof row.group !== 'string' || !Number.isSafeInteger(row.lead_id) || row.lead_id < 1))
      throw batchError('lead_auto_reply_selection_required','Vuelve a revisar los contactos y selecciona a quién escribir.');
    const requested = new Set(selection.map(row=>row.group+':'+row.lead_id));
    const plan = await plannedGroups(clinicId,config,flow.id);
    leadIds = plan.groups.filter(group=>group.eligible).flatMap(group=>group.lead_ids.filter(id=>requested.has(group.key+':'+id)));
    openReplies = Object.fromEntries(leadIds.filter(id=>plan.openReplies[id]).map(id=>[id,plan.openReplies[id]]));
    recontacts = Object.fromEntries(leadIds.filter(id=>plan.recontacts[id]).map(id=>[id,plan.recontacts[id]]));
    socialReplies = Object.fromEntries(leadIds.filter(id=>plan.socialReplies[id]).map(id=>[id,plan.socialReplies[id]]));
    timing = await parseDelivery(clinicId,delivery || {});
  } else {
    leadIds = await listPendingLeadIds(clinicId,config,{sources:config.sources.filter(source=>source==='write')});
  }
  if (!leadIds.length) {
    return { job_id: null, total: 0, status: 'completed' };
  }
  const initialSummary = {
    clinic_id: clinicId,
    total: leadIds.length,
    candidate_total: leadIds.length,
    configured_source_total: leadIds.length,
    included_call_total: 0,
    excluded_call_total: 0,
    processed: 0,
    queued: 0,
    skipped: 0,
    skipped_reasons: {},
    execution_ids: [],
  };
  const { job, created } = await jobRequestsService.enqueueUniqueJobRequest({
    type: BACKFILL_JOB_TYPE,
    priority: 'high',
    origin: FEATURE_KEY,
    payload: {
      clinic_id: clinicId,
      flow_id: flow.id,
      lead_ids: leadIds,
      ...(timing ? {delivery:timing,open_replies:openReplies,recontacts,social_replies:socialReplies} : {}),
      candidate_total: initialSummary.candidate_total,
      configured_source_total: initialSummary.configured_source_total,
      included_call_total: initialSummary.included_call_total,
      excluded_call_total: initialSummary.excluded_call_total,
    },
    resultSummary: initialSummary,
    dedupeScope: `${BACKFILL_JOB_TYPE}:clinic:${clinicId}`,
    requestedBy: actorUserId,
    requestedByRole: 'user',
  });
  if (!created && JSON.stringify(job.payload?.lead_ids) !== JSON.stringify(leadIds))
    throw Object.assign(new Error('Ya hay otro envío a pendientes en curso.'),{status:409,code:'lead_auto_reply_batch_in_progress'});
  jobScheduler.triggerImmediate(job.id).catch(() => {});
  return { job_id: job.id, total: job.payload?.lead_ids?.length || leadIds.length, status: cleanString(job.status) || 'pending' };
}

async function runPendingBatchJob(payload = {}, jobRequest = null) {
  const clinicId = toIntOrNull(payload.clinic_id);
  const leadIds = Array.from(new Set((Array.isArray(payload.lead_ids) ? payload.lead_ids : [])
    .map(toIntOrNull)
    .filter(Boolean)));
  if (!clinicId || !leadIds.length) {
    return { clinic_id: clinicId, total: 0, processed: 0, queued: 0, skipped: 0, execution_ids: [] };
  }
  const summary = {
    clinic_id: clinicId,
    total: leadIds.length,
    candidate_total: Number(payload.candidate_total || leadIds.length),
    configured_source_total: Number(payload.configured_source_total || leadIds.length),
    included_call_total: Number(payload.included_call_total || 0),
    excluded_call_total: Number(payload.excluded_call_total || 0),
    processed: 0,
    queued: 0,
    skipped: 0,
    skipped_reasons: {},
    execution_ids: [],
  };
  const currentFlow = await findLatestClinicFlow(clinicId, { activeOnly: true });
  const currentConfig = normalizeConfig(currentFlow?.trigger_config || {});
  if (!currentFlow || !canSendPending(currentConfig) ||
      (currentConfig.response_scope === 'commercial' && (!payload.delivery || Number(currentFlow.id) !== Number(payload.flow_id)))) {
    summary.processed = summary.skipped = leadIds.length;
    summary.skipped_reasons[currentFlow ? 'event_source_disabled' : 'no_active_flow'] = leadIds.length;
    return summary;
  }
  const startAt = payload.delivery?.start_at ? +new Date(payload.delivery.start_at) : Date.now();
  for (const [index, leadId] of leadIds.entries()) {
    const lead = await db.LeadIntake.findOne({ where: { id: leadId, clinica_id: clinicId } });
    if (!lead || forms.isCall(lead) || await forms.hasNearbyCall(db,lead)) {
      summary.skipped += 1;
      addSkipReason(summary, lead ? 'call_origin_or_nearby_call' : 'lead_not_available');
      summary.processed += 1;
      continue;
    }
    const claimId = payload.open_replies?.[leadId];
    const socialKey = payload.social_replies?.[leadId];
    const nextRunAt = payload.delivery ? new Date(startAt + (payload.delivery.batch_size
      ? Math.floor(index / payload.delivery.batch_size) * payload.delivery.gap_minutes * 60000 : 0)) : null;
    if (claimId || socialKey) {
      const batchId = jobRequest?.id;
      const result = claimId
        ? await require('./leadAssistantWhatsapp.service').current().startPending({lead,claimId,batchId,nextRunAt})
        : await require('./socialLeadAutomation.service').startPending({lead,key:socialKey,batchId,nextRunAt});
      if (result?.execution_id) {
        summary.execution_ids.push(result.execution_id);
        summary.queued += 1;
      } else {
        summary.skipped += 1;
        addSkipReason(summary,claimId ? 'whatsapp_reply_unavailable' : 'social_entry_unavailable');
      }
      summary.processed += 1;
      if (jobRequest?.update && (summary.processed % 5 === 0 || summary.processed === summary.total))
        await jobRequest.update({result_summary:summary});
      continue;
    }
    const recontact = payload.recontacts?.[leadId];
    const contactState = recontact ? {decision:true} : await evaluatePendingLeadContact({
      leadId,
      triggeredAt: lead.created_at || lead.createdAt || new Date(),
    });
    if (!contactState.decision) {
      summary.skipped += 1;
      addSkipReason(summary, contactState.reason);
      summary.processed += 1;
    } else {
      const eventKind = resolveLeadEventKind(lead);
      const result = await enqueueForLead({
        lead,
        eventKind,
        eventAt: new Date(),
        idempotencyScope: 'backfill',
        expectedFlowId: payload.delivery ? payload.flow_id : null,
        nextRunAt,
        triggerData: {
          backfill: true,
          historical_pending: true,
          backfill_job_id: jobRequest?.id || null,
          ...(recontact ? {recontact_kind:recontact.kind,recontact_message_id:recontact.messageId} : {}),
        },
      });
      if (!result.skipped && result.execution_id) {
        summary.execution_ids.push(result.execution_id);
        summary.queued += 1;
      } else {
        summary.skipped += 1;
        addSkipReason(summary, result.reason);
      }
      summary.processed += 1;
    }
    if (jobRequest?.update && (summary.processed % 5 === 0 || summary.processed === summary.total)) {
      await jobRequest.update({ result_summary: summary });
    }
  }
  return summary;
}

function unwrapBatchSummary(value) {
  if (value?.result && typeof value.result === 'object') return value.result;
  return value && typeof value === 'object' ? value : {};
}

function pendingSendOutput(execution) {
  const outputs = execution.context?.outputs;
  return outputs?.N9 || outputs?.whatsapp_prepared || outputs?.social_assistant || outputs?.social_interest || {};
}

async function getPendingBatchProgress({ clinicId, jobId }) {
  const job = await db.JobRequest.findByPk(jobId, { raw: true });
  if (!job || cleanString(job.type) !== BACKFILL_JOB_TYPE || toIntOrNull(job.payload?.clinic_id) !== clinicId) {
    const error = new Error('Envío de leads pendientes no encontrado.');
    error.status = 404;
    error.code = 'lead_auto_reply_batch_not_found';
    throw error;
  }
  const summary = unwrapBatchSummary(job.result_summary);
  const executionIds = Array.from(new Set((Array.isArray(summary.execution_ids) ? summary.execution_ids : [])
    .map(toIntOrNull)
    .filter(Boolean)));
  const executions = executionIds.length
    ? await db.FlowExecutionV2.findAll({
        where: { id: { [Op.in]: executionIds }, clinic_id: clinicId },
        attributes: ['id', 'status', 'context'],
        raw: true,
      })
    : [];
  const messageIds = [...new Set(executions.map(execution=>toIntOrNull(pendingSendOutput(execution).message_id)).filter(Boolean))];
  // The node stores the result of the step. The message holds its transport status.
  const messages = messageIds.length ? await db.Message.findAll({
    where:{id:{[Op.in]:messageIds}, direction:'outbound'},
    attributes:['id','status'],
    include:[{model:db.Conversation,as:'conversation',attributes:[],where:{clinic_id:clinicId},required:true}],
    raw:true,
  }) : [];
  const transport = new Map(messages.map(message=>[message.id,message.status]));
  let sent = 0;
  let failed = 0;
  let pending = 0;
  let skipped = Number(summary.skipped || 0);
  for (const execution of executions) {
    const status = cleanString(execution.status).toLowerCase();
    const sendOutput = pendingSendOutput(execution);
    const messageStatus = transport.get(toIntOrNull(sendOutput.message_id));
    const nodeStatus = cleanString(sendOutput.status).toLowerCase();
    if (['sent','delivered','read'].includes(messageStatus) ||
        !messageStatus && (sendOutput.outcome === 'sent' || sendOutput.message_id && ['sent','queued'].includes(nodeStatus))) sent += 1;
    else if (messageStatus === 'failed' || nodeStatus === 'error' || ['failed','dead_letter'].includes(status)) failed += 1;
    else if (status !== 'cancelled' && ['pending','sending'].includes(messageStatus)) pending += 1;
    else if (['completed','cancelled'].includes(status)) skipped += 1;
    else pending += 1;
  }
  const total = Number(summary.total || 0);
  const jobTerminal = ['completed', 'failed', 'cancelled'].includes(cleanString(job.status).toLowerCase());
  const complete = jobTerminal && pending === 0 && sent + failed + skipped >= total;
  return {
    job_id: job.id,
    job_status: job.status,
    total,
    processed: Math.min(total, sent + failed + skipped),
    sent,
    failed,
    skipped,
    pending: Math.max(pending, total - sent - failed - skipped),
    complete,
    error: job.status === 'failed' ? cleanString(job.error_message) || 'No se pudo completar el envío.' : null,
  };
}

module.exports = {
  BACKFILL_JOB_TYPE,
  BASE_TEMPLATE_KEY,
  CATALOG_NAME,
  FEATURE_KEY,
  FLOW_NAME,
  buildManagedNodes,
  clinicTemplateKey,
  enqueueForLead,
  prepareLeadFormSend,
  evaluatePendingLeadContact,
  getFormPreview,
  getStatus,
  getPendingBatchProgress,
  getPendingPreview,
  getUnsupportedLeadTemplateVariables,
  isEffectiveContactAttempt,
  isLeadAutoReplyTemplate,
  normalizeConfig,
  resolvePendingBatchSources,
  resolveLeadEventKind,
  runPendingBatchJob,
  saveConfig,
  startPendingBatch,
  setActive,
  validateFlowActivation,
  __testing: {
    loadSelectedTemplate,
    formDelivery,
  },
};

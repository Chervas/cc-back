'use strict';

const { resolveClinicScope } = require('../lib/clinicScope');
const marketingBulkSendsService = require('../services/marketingBulkSends.service');
const { hasMarketingClinicScopeAccess } = require('../lib/marketingScopeAccess');

function withReviewCareAuthority(req, scope) {
  // This authority is internal, never accepted from query/body or serialized.
  if (!req.headers?.authorization) return scope;
  const authority = require('../services/reviewCareAccess.service').current().httpAuthority(req);
  return { ...scope, reviewCareAuthority: Object.freeze({ ...authority,
    auditRead: input => require('../services/reviewCareAudit.service').current().run({ req, ...input }),
  }) };
}

async function requireReviewHistoryAccess(req, scope) {
  if (!await hasMarketingClinicScopeAccess({ userId: req.userData?.userId, clinicIds: scope.clinicIds, access: 'read' })) {
    throw Object.assign(new Error('No tienes acceso a las reseñas de estas clínicas'), { status: 403 });
  }
}

async function resolveScope(req, { allowAll = false } = {}) {
  const rawScope = req.query.clinicId
    || req.query.clinica_id
    || req.query.clinic_id
    || req.query.scope
    || 'all';
  const scope = await resolveClinicScope(rawScope, { allowAll });
  if (scope.notFound) {
    const err = new Error('Grupo de clínicas no encontrado');
    err.status = 404;
    throw err;
  }
  if (!scope.isValid && !scope.isAll) {
    const err = new Error('clinicId/grupo inválido');
    err.status = 400;
    throw err;
  }
  return withReviewCareAuthority(req, scope);
}

async function resolveReviewRequestSummaryScope(req, { allowAll = false } = {}) {
  const rawScope = req.query.scope
    || req.query.clinicId
    || req.query.clinica_id
    || req.query.clinic_id
    || 'all';
  const scope = await resolveClinicScope(rawScope, { allowAll });
  if (scope.notFound) {
    const err = new Error('Grupo de clínicas no encontrado');
    err.status = 404;
    throw err;
  }
  if (!scope.isValid && !scope.isAll) {
    const err = new Error('clinicId/grupo inválido');
    err.status = 400;
    throw err;
  }
  return withReviewCareAuthority(req, scope);
}

async function resolveScopeFromRequest(req, { allowAll = false } = {}) {
  const rawScope = req.body?.clinicId
    || req.body?.clinica_id
    || req.body?.clinic_id
    || req.body?.scope
    || req.query.clinicId
    || req.query.clinica_id
    || req.query.clinic_id
    || req.query.scope
    || 'all';
  const scope = await resolveClinicScope(rawScope, { allowAll });
  if (scope.notFound) {
    const err = new Error('Grupo de clínicas no encontrado');
    err.status = 404;
    throw err;
  }
  if (!scope.isValid && !scope.isAll) {
    const err = new Error('clinicId/grupo inválido');
    err.status = 400;
    throw err;
  }
  return withReviewCareAuthority(req, scope);
}

function sendError(res, error, fallbackMessage) {
  const status = error.status || 500;
  if (status >= 500) {
    console.error('❌ marketing bulk sends error:', error);
  }
  const payload = {
    success: false,
    error: error.message || fallbackMessage,
  };
  if (error.details) {
    payload.details = error.details;
  }
  return res.status(status).json(payload);
}

exports.listCampaigns = async (req, res) => {
  try {
    const scope = await resolveScope(req, { allowAll: false });
    if (['page', 'page_size', 'record_kind'].some(key => req.query[key] !== undefined)
      && !await hasMarketingClinicScopeAccess({ userId: req.userData?.userId, clinicIds: scope.clinicIds, access: 'read' })) {
      throw Object.assign(new Error('No tienes acceso a los envíos masivos de estas clínicas'), { status: 403 });
    }
    const result = await marketingBulkSendsService.listCampaigns(scope, {
      context: req.query.context || req.query.list_context || req.query.listContext || null,
      record_kind: req.query.record_kind,
      page: req.query.page,
      page_size: req.query.page_size,
    });
    return res.json({
      ...result,
      scope: {
        type: scope.scope,
        clinicIds: scope.clinicIds || [],
        groupId: scope.groupId || null,
        original: scope.original || null,
      },
    });
  } catch (error) {
    return sendError(res, error, 'Error listando campañas de envíos masivos');
  }
};

exports.listReviewImportedLists = async (req, res) => {
  try {
    const scope = await resolveReviewRequestSummaryScope(req, { allowAll: false });
    await requireReviewHistoryAccess(req, scope);
    res.set('Cache-Control', 'no-store');
    return res.json(await marketingBulkSendsService.listReviewImportedLists(scope));
  } catch (error) {
    return sendError(res, error, 'No se pudieron cargar los listados importados.');
  }
};

exports.getReviewRequestSummary = async (req, res) => {
  try {
    const scope = await resolveReviewRequestSummaryScope(req, { allowAll: false });
    await requireReviewHistoryAccess(req, scope);
    res.set('Cache-Control', 'no-store');
    const result = await marketingBulkSendsService.getReviewRequestSummary(scope, {
      review_source: req.query.review_source || req.query.reviewSource || null,
      review_group_clinic_ids: req.query.review_group_clinic_ids || req.query.reviewGroupClinicIds || null,
      review_treatment_id: req.query.review_treatment_id || req.query.reviewTreatmentId || null,
      review_treatment_ids: req.query.review_treatment_ids || req.query.reviewTreatmentIds || null,
      review_treatment_moment: req.query.review_treatment_moment || req.query.reviewTreatmentMoment || null,
      review_import_list_id: req.query.review_import_list_id || req.query.reviewImportListId || null,
      excluded_review_patient_ids: req.query.excluded_review_patient_ids || req.query.excludedReviewPatientIds || null,
      review_exclusion_rules: req.query.review_exclusion_rules || req.query.reviewExclusionRules || null,
      preview_limit: req.query.preview_limit || req.query.previewLimit || null,
      summary_mode: req.query.summary_mode || null,
    });
    return res.json({
      ...result,
      scope: {
        type: scope.scope,
        clinicIds: scope.clinicIds || [],
        groupId: scope.groupId || null,
        original: scope.original || null,
      },
    });
  } catch (error) {
    return sendError(res, error, 'Error cargando resumen de solicitudes de reseñas');
  }
};

exports.getReviewOverview = async (req, res) => {
  try {
    const scope = await resolveReviewRequestSummaryScope(req, { allowAll: false });
    await requireReviewHistoryAccess(req, scope);
    res.set('Cache-Control', 'no-store');
    return res.json(await require('../services/reviewOverview.service').current().overview(scope, {
      userId: req.userData?.userId,
      scopeRaw: scope.scope === 'group' ? `group:${scope.groupId}` : scope.clinicIds.join(','), period: req.query.period || '30d', compact:req.query.compact === '1',
    }));
  } catch (error) { return sendError(res, error, 'No se pudo cargar el resumen de reseñas'); }
};

exports.getReviewPrivateRatings = async (req, res) => {
  try {
    const scope = await resolveReviewRequestSummaryScope(req, { allowAll: false });
    await requireReviewHistoryAccess(req, scope);
    res.set('Cache-Control', 'no-store');
    return res.json(await require('../services/reviewOverview.service').current().privateRatings(scope, req.query));
  } catch (error) { return sendError(res, error, 'No se pudieron cargar las valoraciones'); }
};

exports.getReviewQueueDetail = async (req,res) => {
  try {
    const scope=await resolveReviewRequestSummaryScope(req,{allowAll:false});
    await requireReviewHistoryAccess(req,scope);
    res.set('Cache-Control','no-store');
    return res.json(await require('../services/reviewOverview.service').current().queueDetail(scope,{
      userId:req.userData?.userId,scopeRaw:scope.scope==='group'?`group:${scope.groupId}`:scope.clinicIds.join(','),queueId:req.params.queueId,
    }));
  }catch(error){return sendError(res,error,'No se pudo cargar el resumen de la cola');}
};

exports.getReviewQueues = async (req, res) => {
  try {
    const scope = await resolveReviewRequestSummaryScope(req, { allowAll: false });
    await requireReviewHistoryAccess(req, scope);
    res.set('Cache-Control', 'no-store');
    return res.json(await require('../services/reviewOverview.service').current().queueReport(scope, {
      userId: req.userData?.userId, scopeRaw: scope.scope === 'group' ? `group:${scope.groupId}` : scope.clinicIds.join(','),
      view: req.query.view || 'active', limit: req.query.limit, offset: req.query.offset, compact:req.query.compact === '1', layout:req.query.layout === 'lifecycle' ? 'lifecycle' : 'legacy',
    }));
  } catch (error) { return sendError(res, error, 'No se pudieron cargar las colas de reseñas'); }
};

exports.getMissingGoogleReviews = async (req, res) => {
  try {
    const scope = await resolveReviewRequestSummaryScope(req, { allowAll: false });
    await requireReviewHistoryAccess(req, scope);
    res.set('Cache-Control', 'no-store');
    return res.json(await marketingBulkSendsService.getMissingGoogleReviews(scope, {
      review_group_clinic_ids: req.query.review_group_clinic_ids,
      limit: req.query.limit, offset: req.query.offset, attribution: req.query.attribution,
      sort_by: req.query.sort_by, sort_direction: req.query.sort_direction,
      period: req.query.period,
    }));
  } catch (error) {
    return sendError(res, error, 'Error cargando reseñas no visibles en Google');
  }
};

exports.getReviewActivityReport = async (req, res) => {
  try {
    const scope = await resolveReviewRequestSummaryScope(req, { allowAll: false });
    await requireReviewHistoryAccess(req, scope);
    res.set('Cache-Control', 'no-store');
    return res.json(await marketingBulkSendsService.getReviewActivityReport(scope, {
      userId:Number(req.userData?.userId),
      review_group_clinic_ids: req.query.review_group_clinic_ids, period: req.query.period,
    }));
  } catch (error) {
    return sendError(res, error, 'Error cargando actividad de solicitudes de reseñas');
  }
};

exports.getAttributedGoogleReviews = async (req, res) => {
  try {
    const scope = await resolveReviewRequestSummaryScope(req, { allowAll: false });
    await requireReviewHistoryAccess(req, scope);
    res.set('Cache-Control', 'no-store');
    return res.json(await marketingBulkSendsService.getAttributedGoogleReviews(scope, {
      review_group_clinic_ids: req.query.review_group_clinic_ids,
      limit: req.query.limit, offset: req.query.offset, state: req.query.state,
      sort_by: req.query.sort_by, sort_direction: req.query.sort_direction, period: req.query.period,
    }));
  } catch (error) {
    return sendError(res, error, 'Error cargando reseñas atribuidas a Clinicaclick');
  }
};

exports.getReviewRequestAutomationStatus = async (req, res) => {
  try {
    // Mismo resolver y permisos que el summary, pero el servicio solo lee la
    // plantilla de automatización: no construye candidatos ni métricas.
    const scope = await resolveReviewRequestSummaryScope(req, { allowAll: false });
    const result = await marketingBulkSendsService.getReviewRequestAutomationStatus(scope);
    return res.json({
      ...result,
      scope: {
        type: scope.scope,
        clinicIds: scope.clinicIds || [],
        groupId: scope.groupId || null,
        original: scope.original || null,
      },
    });
  } catch (error) {
    return sendError(res, error, 'Error consultando automatización de reseñas');
  }
};

exports.setReviewRequestAutomation = async (req, res) => {
  try {
    const scope = await resolveScopeFromRequest(req, { allowAll: false });
    const result = await marketingBulkSendsService.setReviewRequestAutomation(
      scope,
      req.body || {},
      req.userData?.userId || null
    );
    return res.json({
      ...result,
      scope: {
        type: scope.scope,
        clinicIds: scope.clinicIds || [],
        groupId: scope.groupId || null,
        original: scope.original || null,
      },
    });
  } catch (error) {
    return sendError(res, error, 'Error actualizando automatización de reseñas');
  }
};

exports.previewCurrentPatientAudience = async (req, res) => {
  try {
    const scope = await resolveScope(req);
    if (!scope.clinicIds?.length
      || !await hasMarketingClinicScopeAccess({ userId: req.userData?.userId, clinicIds: scope.clinicIds, access: 'read' })) {
      throw Object.assign(new Error('No tienes acceso a los pacientes de estas clínicas'), { status: 403 });
    }
    res.set('Cache-Control', 'no-store');
    return res.json(await marketingBulkSendsService.previewCurrentPatientAudience(scope));
  } catch (error) {
    return sendError(res, error, 'Error consultando el resumen de pacientes');
  }
};

exports.createCampaign = async (req, res) => {
  try {
    const scope = await resolveScopeFromRequest(req, { allowAll: false });
    if (String(req.body?.list_source || req.body?.source || '').trim() === 'current_patients'
      && (!scope.clinicIds?.length
        || !await hasMarketingClinicScopeAccess({ userId: req.userData?.userId, clinicIds: scope.clinicIds, access: 'write' }))) {
      throw Object.assign(new Error('No tienes permiso para crear una lista con estos pacientes'), { status: 403 });
    }
    const result = await marketingBulkSendsService.createCampaign(scope, req.body || {}, req.userData?.userId || null);
    return res.status(201).json(result);
  } catch (error) {
    return sendError(res, error, 'Error creando campaña de envíos masivos');
  }
};

exports.estimateCampaign = async (req, res) => {
  try {
    const scope = await resolveScope(req, { allowAll: false });
    if (!await hasMarketingClinicScopeAccess({ userId: req.userData?.userId, clinicIds: scope.clinicIds, access: 'read' })) {
      throw Object.assign(new Error('No tienes acceso a esta campaña.'), { status: 403 });
    }
    return res.json(await marketingBulkSendsService.estimateCampaign(scope, req.params.id, req.query));
  } catch (error) {
    return sendError(res, error, 'No se pudo calcular la estimación de la campaña.');
  }
};

exports.getCampaign = async (req, res) => {
  try {
    const scope = await resolveScope(req, { allowAll: false });
    const result = await marketingBulkSendsService.getCampaign(scope, req.params.id);
    return res.json(result);
  } catch (error) {
    return sendError(res, error, 'Error cargando campaña de envíos masivos');
  }
};

exports.listRecipients = async (req, res) => {
  try {
    const scope = await resolveScope(req, { allowAll: false });
    const result = await marketingBulkSendsService.listRecipients(scope, req.params.id, req.query || {});
    return res.json(result);
  } catch (error) {
    return sendError(res, error, 'Error cargando destinatarios de envíos masivos');
  }
};

exports.updateRecipient = async (req, res) => {
  try {
    const scope = await resolveScopeFromRequest(req, { allowAll: false });
    const result = await marketingBulkSendsService.updateRecipient(
      scope,
      req.params.id,
      req.params.itemId,
      req.body || {},
      req.userData?.userId || null
    );
    return res.json(result);
  } catch (error) {
    return sendError(res, error, 'Error actualizando destinatario de envíos masivos');
  }
};

exports.updateCampaign = async (req, res) => {
  try {
    const scope = await resolveScopeFromRequest(req, { allowAll: false });
    if (Array.isArray(req.body?.append_rows) && req.body.append_rows.length
      && !await hasMarketingClinicScopeAccess({ userId: req.userData?.userId, clinicIds: scope.clinicIds, access: 'write' })) {
      throw Object.assign(new Error('No tienes permiso para añadir contactos a esta lista'), { status: 403 });
    }
    const result = await marketingBulkSendsService.updateCampaign(scope, req.params.id, req.body || {}, req.userData?.userId || null);
    return res.json(result);
  } catch (error) {
    return sendError(res, error, 'Error actualizando campaña de envíos masivos');
  }
};

exports.prepareCampaign = async (req, res) => {
  try {
    const scope = await resolveScopeFromRequest(req, { allowAll: false });
    const result = await marketingBulkSendsService.prepareCampaign(scope, req.params.id, req.body || {}, req.userData?.userId || null);
    return res.json(result);
  } catch (error) {
    return sendError(res, error, 'Error preparando campaña de envíos masivos');
  }
};

exports.getDispatchStatus = async (req, res) => {
  try {
    const scope = await resolveScope(req, { allowAll: false });
    const result = await marketingBulkSendsService.getDispatchStatus(scope, req.params.id, {
      progress_only: req.query.progress_only === 'true',
    });
    return res.json(result);
  } catch (error) {
    return sendError(res, error, 'Error consultando progreso de envío');
  }
};

exports.getReviewQueueSchedule = async (req,res) => {
  try {
    const scope = await resolveScope(req,{allowAll:false}); await requireReviewHistoryAccess(req,scope);
    res.set('Cache-Control','no-store');
    return res.json(await marketingBulkSendsService.getReviewQueueSchedule(scope,req.params.id));
  } catch(error) { return sendError(res,error,'No se ha podido leer la programación'); }
};

exports.updateReviewQueueSchedule = async (req,res) => {
  try {
    const scope = await resolveScopeFromRequest(req,{allowAll:false});
    if (!await hasMarketingClinicScopeAccess({userId:req.userData?.userId,clinicIds:scope.clinicIds,access:'write'})) throw Object.assign(new Error('No tienes permiso para programar esta cola'),{status:403});
    return res.json(await marketingBulkSendsService.updateReviewQueueSchedule(scope,req.params.id,req.body || {},req.userData?.userId));
  } catch(error) { return sendError(res,error,'No se ha podido guardar la programación'); }
};

exports.updateBulkWhatsappCadence = async (req, res) => {
  try {
    const scope = await resolveScopeFromRequest(req, { allowAll: false });
    if (!await hasMarketingClinicScopeAccess({ userId: req.userData?.userId, clinicIds: scope.clinicIds, access: 'write' })) {
      return res.status(403).json({ error: 'No tienes permiso para modificar el ritmo.' });
    }
    const result = await marketingBulkSendsService.updateBulkWhatsappCadence(scope, req.params.id, req.body || {}, req.userData?.userId);
    return res.json(result);
  } catch (error) {
    return sendError(res, error, 'No se ha podido guardar el ritmo de WhatsApp');
  }
};

exports.startDispatch = async (req, res) => {
  try {
    const scope = await resolveScopeFromRequest(req, { allowAll: false });
    const result = await marketingBulkSendsService.startCampaignDispatch(scope, req.params.id, req.body || {}, req.userData?.userId || null);
    return res.json(result);
  } catch (error) {
    return sendError(res, error, 'Error iniciando envío masivo');
  }
};

exports.cancelDispatch = async (req, res) => {
  try {
    const scope = await resolveScopeFromRequest(req, { allowAll: false });
    const result = await marketingBulkSendsService.cancelCampaignDispatch(scope, req.params.id, req.body || {}, req.userData?.userId || null);
    return res.json(result);
  } catch (error) {
    return sendError(res, error, 'Error cancelando envío masivo');
  }
};

exports.resumeDispatch = async (req, res) => {
  try {
    const scope = await resolveScopeFromRequest(req, { allowAll: false });
    const result = await marketingBulkSendsService.resumeCampaignDispatch(scope, req.params.id, req.body || {}, req.userData || null);
    return res.json(result);
  } catch (error) {
    return sendError(res, error, 'Error retomando envío masivo');
  }
};

exports.sendTest = async (req, res) => {
  try {
    const scope = await resolveScopeFromRequest(req, { allowAll: false });
    const result = await marketingBulkSendsService.sendTest(scope, req.params.id, req.body || {});
    return res.json(result);
  } catch (error) {
    return sendError(res, error, 'Error enviando la prueba');
  }
};

exports.getEmailTestStatus = async (req, res) => {
  try {
    const scope = await resolveScope(req, { allowAll: false });
    const result = await marketingBulkSendsService.getEmailTestStatus(
      scope,
      req.params.id,
      req.params.messageId
    );
    res.set('Cache-Control', 'private, no-store');
    return res.json(result);
  } catch (error) {
    return sendError(res, error, 'Error consultando la entrega de la prueba');
  }
};

exports.removeCampaign = async (req, res) => {
  try {
    const scope = await resolveScopeFromRequest(req, { allowAll: false });
    const result = await marketingBulkSendsService.removeCampaign(scope, req.params.id, req.userData?.userId || null);
    return res.json(result);
  } catch (error) {
    return sendError(res, error, 'Error archivando campaña de envíos masivos');
  }
};

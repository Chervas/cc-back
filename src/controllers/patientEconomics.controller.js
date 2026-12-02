'use strict';

const db = require('../../models');
const economics = require('../services/patientEconomics.service');
const economicDocumentPdf = require('../services/economicDocumentPdf.service');
const voucherAppointments = require('../services/patientVoucherAppointments.service');
const programBooking = require('../services/patientProgramBooking.service');
const { getAccessibleClinicIdsForFeature } = require('../lib/access-policy');

function positiveInteger(value) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function actorId(req) {
  const id = positiveInteger(req.userData?.userId);
  if (!id) throw economics.domainError(401, 'unauthenticated', 'Usuario no autenticado.');
  return id;
}

async function requireClinicFeature(req, featureKey, clinicId) {
  const resolvedClinicId = positiveInteger(clinicId);
  if (!resolvedClinicId) {
    throw economics.domainError(400, 'clinic_scope_required', 'Debes indicar una clínica válida.');
  }
  if (await require('../services/accountingFirms.service').isPortalUser({ actorId: actorId(req) })) {
    throw economics.domainError(403, 'accounting_portal_read_only', 'El portal de gestoría solo permite consultar documentos contables.');
  }
  const allowed = await getAccessibleClinicIdsForFeature({
    actorId: actorId(req),
    featureKey,
    clinicIds: [resolvedClinicId],
  });
  if (!allowed.includes(resolvedClinicId)) {
    throw economics.domainError(403, 'access_policy_forbidden', 'No tienes permisos para esta clínica.');
  }
  return resolvedClinicId;
}

async function requireBudgetFeature(req, featureKey) {
  const budget = await db.EconomicBudget.findOne({
    where: { public_id: String(req.params.budgetId || '').trim() },
    attributes: ['clinic_id'],
  });
  if (!budget) throw economics.domainError(404, 'budget_not_found', 'Presupuesto no encontrado.');
  return requireClinicFeature(req, featureKey, budget.clinic_id);
}

async function requireVoucherFeature(req, featureKey) {
  const voucher = await db.PatientVoucher.findOne({
    where: { public_id: String(req.params.voucherId || '').trim() },
    attributes: ['clinic_id'],
  });
  if (!voucher) throw economics.domainError(404, 'voucher_not_found', 'Bono no encontrado.');
  return requireClinicFeature(req, featureKey, voucher.clinic_id);
}

async function requirePaymentFeature(req, featureKey) {
  const payment = await db.EconomicPayment.findOne({
    where: { public_id: String(req.params.paymentId || '').trim() },
    attributes: ['clinic_id'],
  });
  if (!payment) throw economics.domainError(404, 'payment_not_found', 'Cobro no encontrado.');
  return requireClinicFeature(req, featureKey, payment.clinic_id);
}

async function requireFiscalDocumentFeature(req, featureKey) {
  const document = await db.PatientFiscalDocument.findOne({
    where: { public_id: String(req.params.documentId || '').trim() },
    attributes: ['clinic_id', 'status'],
  });
  if (!document) throw economics.domainError(404, 'fiscal_document_not_found', 'Documento fiscal no encontrado.');
  const firms = require('../services/accountingFirms.service');
  if (await firms.isPortalUser({ actorId: actorId(req) })) {
    if (featureKey !== 'billing.reports.view') throw economics.domainError(403, 'accounting_portal_read_only', 'El portal de gestoría es de solo lectura.');
    if (document.status !== 'issued') throw economics.domainError(404, 'fiscal_document_not_found', 'Documento fiscal no encontrado.');
    await firms.assertPortalClinic({ actorId: actorId(req), clinicId: Number(document.clinic_id) });
    return Number(document.clinic_id);
  }
  return requireClinicFeature(req, featureKey, document.clinic_id);
}

function asyncHandler(handler) {
  return async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (error) {
      next(error);
    }
  };
}

exports.getWorkspace = asyncHandler(async (req, res) => {
  const clinicId = await requireClinicFeature(
    req,
    'patients.view',
    req.query.clinic_id ?? req.query.clinica_id
  );
  const workspace = await economics.getWorkspace({
    patientIdentifier: req.params.patientId,
    clinicId,
  });
  res.json(workspace);
});

exports.getBudgetAppointmentLinks = asyncHandler(async (req, res) => {
  const clinicId = await requireBudgetFeature(req, 'patients.view');
  await requireClinicFeature(req, 'appointments.view', clinicId);
  res.json(await require('../services/budgetAppointmentLinks.service').plan(req.params.budgetId));
});
exports.linkBudgetAppointment = asyncHandler(async (req, res) => {
  const clinicId = await requireBudgetFeature(req, 'patients.edit');
  await requireClinicFeature(req, 'appointments.manage', clinicId);
  const result = await require('../services/budgetAppointmentLinks.service').link({ publicId: req.params.budgetId,
    appointmentId: req.body?.appointment_id, lineKey: req.body?.line_key, expectedVersion: req.body?.expected_version,
    association: req.body?.association, actorId: actorId(req) });
  await require('../services/appointmentPaymentSummary.service').notify(req.params.budgetId).catch(() => {});
  res.json(result);
});

exports.getAppointmentPurchaseOptions = asyncHandler(async (req, res) => {
  const clinicId = await requireClinicFeature(req, 'patients.view', req.query.clinic_id);
  await requireClinicFeature(req, 'patients.sensitive.view', clinicId);
  await requireClinicFeature(req, 'appointments.view', clinicId);
  res.json(await require('../services/appointmentPurchaseOptions.service').read({
    clinicId, patientIdentifier: req.params.patientId, actorId: actorId(req),
  }));
});

exports.assignProgramEnrollment = asyncHandler(async (req, res) => {
  const clinicId = await requireClinicFeature(req, 'patients.edit', req.body?.clinic_id);
  await requireClinicFeature(req, 'patients.sensitive.view', clinicId);
  await requireClinicFeature(req, 'appointments.manage', clinicId);
  const result = await require('../services/patientProgramEnrollment.service').assign({ patientIdentifier: req.params.patientId,
    clinicId, actorId: actorId(req), payload: req.body });
  res.status(result.replayed ? 200 : 201).json(result);
});

async function programContext(req, write = false) {
  const clinicId = await requireVoucherFeature(req, write ? 'patients.edit' : 'patients.view');
  await requireClinicFeature(req, 'patients.sensitive.view', clinicId);
  await requireClinicFeature(req, write ? 'appointments.manage' : 'appointments.view', clinicId);
  return { publicId: req.params.voucherId, clinicId, actorId: actorId(req), payload: req.body, readableBlockClinicIds: await getAccessibleClinicIdsForFeature({ actorId: actorId(req), featureKey: 'team.view' }) };
}
async function agendaOriginContext(req, writing = false) {
  const source = req.method === 'GET' ? req.query : req.body;
  const clinicId = await requireClinicFeature(req, 'patients.view', source?.clinic_id);
  await requireClinicFeature(req, writing ? 'appointments.manage' : 'appointments.view', clinicId);
  return { kind: req.params.budgetId ? 'budget_concept' : 'voucher',
    publicId: req.params.budgetId || req.params.voucherId, lineKey: req.params.lineKey,
    clinicId, patientId: source?.patient_id, actorId: actorId(req), payload: req.body, readableBlockClinicIds: await getAccessibleClinicIdsForFeature({ actorId: actorId(req), featureKey: 'team.view' }) };
}
exports.getAgendaOriginPlan = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json(await require('../services/appointmentAgendaOrigin.service').read(await agendaOriginContext(req)));
});
exports.proposeAgendaOriginPlan = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json(await require('../services/appointmentAgendaOrigin.service').propose(await agendaOriginContext(req)));
});
exports.getAgendaOriginAvailabilityGrid = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json(await require('../services/appointmentAgendaOrigin.service').availabilityGrid(await agendaOriginContext(req)));
});
exports.bookAgendaOriginPlan = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const context = await agendaOriginContext(req, true);
  const result = await require('../services/appointmentAgendaOrigin.service').book(context);
  if (result.source.kind === 'voucher') {
    if (result.data.replayed) return res.status(200).json({ ...result, documentation_review_required: true });
    const documentationPending = [];
    try {
      await require('../services/programBookingRealtime.service').publishProgramBookings({ db, clinicId: context.clinicId, result: result.data });
    } catch (_) { console.warn('[voucher-booking] committed agenda invalidation pending'); }
    for (const row of result.data.sessions) {
      try {
        await require('../services/consentimientos.service').ensurePackageForAppointment(row.appointment_id, { createdBy: context.actorId, triggerSource: 'voucher_booking' });
      } catch (_) { documentationPending.push(row.appointment_id); }
    }
    return res.status(201).json({ ...result, documentation_pending: documentationPending });
  }
  res.status(result.data.replayed ? 200 : 201).json(result);
});
exports.getProgramPlan = asyncHandler(async (req, res) => res.json(await programBooking.read(await programContext(req))));
exports.getProgramSessionArrangement = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json(await programBooking.sessionArrangement(await programContext(req)));
});
exports.previewProgramSessionArrangement = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json(await programBooking.previewSessionArrangement(await programContext(req, true)));
});
exports.applyProgramSessionArrangement = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const context = await programContext(req, true);
  const result = await programBooking.applySessionArrangement(context);
  try {
    const { publishProgramBookings } = require('../services/programBookingRealtime.service');
    for (let offset = 0; !result.replayed && offset < result.sessions.length; offset += 30) {
      await publishProgramBookings({ db, result: { sessions: result.sessions.slice(offset, offset + 30) }, clinicId: context.clinicId });
    }
  } catch (_) { console.warn('[program-session] committed agenda invalidation pending'); }
  res.json(result);
});
exports.proposeProgramPlan = asyncHandler(async (req, res) => res.json(await programBooking.propose(await programContext(req))));
exports.getProgramAvailabilityGrid = asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json(await programBooking.availabilityGrid(await programContext(req)));
});
exports.reserveProgramPlan = asyncHandler(async (req, res) => {
  const context = await programContext(req, true);
  const result = await programBooking.book(context);
  const documentationPending = [];
  if (!result.replayed) {
    try {
      await require('../services/programBookingRealtime.service').publishProgramBookings({ db: require('../../models'), result, clinicId: context.clinicId });
    } catch (_) { console.warn('[program-booking] committed agenda invalidation pending'); }
    for (const session of result.sessions) {
      try {
        // Existing tablet/package lifecycle, no delivery or provider call. A
        // document-preparation failure cannot turn a committed booking into 500.
        await require('../services/consentimientos.service').ensurePackageForAppointment(session.appointment_id, {
          createdBy: context.actorId, triggerSource: 'program_booking',
        });
      } catch (_) { documentationPending.push(session.appointment_id); }
    }
  }
  res.status(201).json({ ...result, documentation_pending: documentationPending });
});
exports.linkProgramAppointment = asyncHandler(async (req, res) => {
  const context = await programContext(req, true);
  const result = await programBooking.linkAppointment(context);
  const documentationPending = [];
  if (!result.replayed) {
    try {
      await require('../services/programBookingRealtime.service').publishProgramBookings({ db, result, clinicId: context.clinicId });
    } catch (_) { console.warn('[program-booking] committed link invalidation pending'); }
    for (const session of result.sessions) {
      try {
        await require('../services/consentimientos.service').ensurePackageForAppointment(session.appointment_id, {
          createdBy: context.actorId, triggerSource: 'program_appointment_link',
        });
      } catch (_) { documentationPending.push(session.appointment_id); }
    }
  }
  res.json({ ...result, documentation_pending: documentationPending });
});

exports.listCatalog = asyncHandler(async (req, res) => {
  const clinicId = await requireClinicFeature(
    req,
    'patients.view',
    req.query.clinic_id ?? req.query.clinica_id
  );
  const catalog = await economics.listCatalog({
    clinicId,
    patientIdentifier: req.query.patient_id,
    query: req.query,
  });
  res.json(catalog);
});

exports.createBudget = asyncHandler(async (req, res) => {
  const clinicId = await requireClinicFeature(
    req,
    'patients.edit',
    req.body.clinic_id ?? req.body.clinica_id
  );
  const budget = await economics.createBudget({
    patientIdentifier: req.params.patientId,
    clinicId,
    actorId: actorId(req),
    payload: req.body,
  });
  res.status(201).json(budget);
});

exports.updateBudget = asyncHandler(async (req, res) => {
  await requireBudgetFeature(req, 'patients.edit');
  const budget = await economics.updateDraftBudget({
    publicId: req.params.budgetId,
    actorId: actorId(req),
    payload: req.body,
  });
  res.json(budget);
});

exports.reviseBudget = asyncHandler(async (req, res) => {
  await requireBudgetFeature(req, 'patients.edit');
  const budget = await economics.reviseBudget({
    publicId: req.params.budgetId,
    actorId: actorId(req),
  });
  res.status(201).json(budget);
});

exports.transitionBudget = asyncHandler(async (req, res) => {
  await requireBudgetFeature(req, 'patients.edit');
  const budget = await economics.transitionBudget({
    publicId: req.params.budgetId,
    actorId: actorId(req),
    action: String(req.body.action || '').trim(),
    payload: req.body,
  });
  res.json(budget);
});

exports.previewBudgetAcceptance = asyncHandler(async (req, res) => {
  await requireBudgetFeature(req, 'patients.edit');
  const result = await economics.previewBudgetAcceptance({ publicId: req.params.budgetId, payload: req.body || {} });
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(result);
});

exports.updateFinancingStatus = asyncHandler(async (req, res) => {
  await requireBudgetFeature(req, 'patients.edit');
  const result = await require('../services/economicFinancing.service').update({
    publicId: req.params.budgetId, actorId: actorId(req), payload: req.body,
  });
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(result);
});

exports.createBudgetSignatureRequest = asyncHandler(async (req, res) => {
  await requireBudgetFeature(req, 'patients.edit');
  const request = await economics.createBudgetSignatureRequest({
    publicId: req.params.budgetId,
    actorId: actorId(req),
    payload: req.body,
  });
  res.status(201).json(request);
});

exports.getPublicBudgetSignatureRequest = asyncHandler(async (req, res) => {
  const request = await economics.getPublicBudgetSignatureRequest(req.params.token);
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(request);
});

exports.signPublicBudgetSignatureRequest = asyncHandler(async (req, res) => {
  const request = await economics.signPublicBudgetSignatureRequest(req.params.token, req.body || {}, {
    ip: req.ip,
    user_agent: req.get('user-agent') || null,
  });
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(request);
});

exports.createPayment = asyncHandler(async (req, res) => {
  require('../lib/economic-concept-ledger').key(req.body?.idempotency_key);
  await requireBudgetFeature(req, 'patients.edit');
  const payment = await economics.createPayment({
    publicId: req.params.budgetId,
    actorId: actorId(req),
    payload: req.body,
  });
  await require('../services/appointmentPaymentSummary.service').notify(req.params.budgetId).catch(() => {});
  res.status(201).json(payment);
});

exports.previewConceptPayment = asyncHandler(async (req, res) => {
  await requireBudgetFeature(req, 'patients.edit');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await require('../services/economicConcepts.service').paymentPreview({ publicId: req.params.budgetId, actorId: actorId(req), payload: req.body }));
});
exports.previewConceptCancellation = asyncHandler(async (req, res) => {
  await requireBudgetFeature(req, 'patients.edit');
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await require('../services/economicConcepts.service').cancellationPreview({ publicId: req.params.budgetId, lineKey: req.params.lineKey, actorId: actorId(req), payload: req.body }));
});
exports.cancelConcept = asyncHandler(async (req, res) => {
  await requireBudgetFeature(req, 'patients.edit');
  const result = await require('../services/economicConcepts.service').cancel({ publicId: req.params.budgetId, lineKey: req.params.lineKey, actorId: actorId(req), payload: req.body });
  res.setHeader('Cache-Control', 'private, no-store');
  res.status(result.replayed ? 200 : 201).json(result);
});
for (const [name, method, feature] of [['conceptAppointmentResources', 'resources', 'appointments.view'], ['previewConceptAppointments', 'preview', 'appointments.manage'], ['createConceptAppointments', 'create', 'appointments.manage']]) {
  exports[name] = asyncHandler(async (req, res) => {
    await requireBudgetFeature(req, feature);
    const result = await require('../services/budgetConceptAppointments.service')[method]({ publicId: req.params.budgetId, lineKey: req.params.lineKey, actorId: actorId(req), payload: req.body || {} });
    res.setHeader('Cache-Control', 'private, no-store'); res.status(method === 'create' && !result.replayed ? 201 : 200).json(result);
  });
}

exports.createWalletDeposit = asyncHandler(async (req, res) => {
  const clinicId = await requireClinicFeature(
    req,
    'patients.edit',
    req.body.clinic_id ?? req.body.clinica_id
  );
  const result = await economics.createWalletDeposit({
    patientIdentifier: req.params.patientId,
    clinicId,
    actorId: actorId(req),
    payload: req.body,
  });
  res.status(201).json(result);
});

exports.voidPayment = asyncHandler(async (req, res) => {
  await requirePaymentFeature(req, 'patients.edit');
  const storedPayment = await db.EconomicPayment.findOne({ where: { public_id:req.params.paymentId }, attributes:['budget_id'] });
  const payment = await economics.voidPayment({
    publicId: req.params.paymentId,
    actorId: actorId(req),
    payload: req.body,
  });
  if (storedPayment?.budget_id) {
    const budget = await db.EconomicBudget.findByPk(storedPayment.budget_id, { attributes:['public_id'] });
    if (budget) await require('../services/appointmentPaymentSummary.service').notify(budget.public_id).catch(() => {});
  }
  res.json(payment);
});

exports.applyWallet = asyncHandler(async (req, res) => {
  await requireBudgetFeature(req, 'patients.edit');
  const result = await economics.applyWallet({
    publicId: req.params.budgetId,
    actorId: actorId(req),
    payload: req.body,
  });
  await require('../services/appointmentPaymentSummary.service').notify(req.params.budgetId).catch(() => {});
  res.status(201).json(result);
});

exports.consumeVoucher = asyncHandler(async (req, res) => {
  await requireVoucherFeature(req, 'patients.edit');
  const result = await economics.consumeVoucher({
    publicId: req.params.voucherId,
    actorId: actorId(req),
    payload: req.body,
  });
  res.status(201).json(result);
});

exports.createVoucher = asyncHandler(async (req, res) => {
  const clinicId = await requireClinicFeature(
    req,
    'patients.edit',
    req.body.clinic_id ?? req.body.clinica_id
  );
  const voucher = await economics.createVoucher({
    patientIdentifier: req.params.patientId,
    clinicId,
    actorId: actorId(req),
    payload: req.body,
  });
  res.status(201).json(voucher);
});

exports.sellVoucher = asyncHandler(async (req, res) => {
  const clinicId = await requireClinicFeature(
    req,
    'patients.edit',
    req.body.clinic_id ?? req.body.clinica_id,
  );
  const sale = await economics.sellVoucher({
    patientIdentifier: req.params.patientId,
    clinicId,
    actorId: actorId(req),
    payload: req.body,
  });
  res.status(201).json(sale);
});

exports.createFiscalDocument = asyncHandler(async (req, res) => {
  await requireBudgetFeature(req, 'billing.documents.manage');
  const document = await economics.createFiscalDocument({
    publicId: req.params.budgetId,
    actorId: actorId(req),
    payload: req.body,
  });
  res.status(201).json(document);
});

exports.createPatientFiscalDocument = asyncHandler(async (req, res) => {
  const clinicId = await requireClinicFeature(
    req,
    'billing.documents.manage',
    req.body.clinic_id ?? req.body.clinica_id
  );
  const document = await economics.createPatientFiscalDocument({
    patientIdentifier: req.params.patientId,
    clinicId,
    actorId: actorId(req),
    payload: req.body,
  });
  res.status(201).json(document);
});

exports.previewPatientFiscalDocument = asyncHandler(async (req, res) => {
  const clinicId = await requireClinicFeature(req, 'billing.documents.manage', req.body.clinic_id ?? req.body.clinica_id);
  const preview = await economics.previewPatientFiscalDocument({
    patientIdentifier: req.params.patientId, clinicId, payload: req.body,
  });
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(preview);
});

exports.downloadBudgetPdf = asyncHandler(async (req, res) => {
  await requireBudgetFeature(req, 'patients.view');
  const result = await economicDocumentPdf.budgetPdf({ publicId: req.params.budgetId });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${result.filename.replace(/"/g, '')}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(result.buffer);
});

exports.downloadFiscalDocumentPdf = asyncHandler(async (req, res) => {
  await requireFiscalDocumentFeature(req, 'billing.reports.view');
  const result = await economicDocumentPdf.fiscalPdf({
    publicId: req.params.documentId,
    actorId: actorId(req),
  });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${result.filename.replace(/"/g, '')}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(result.buffer);
});

exports.getVoucherAppointmentResources = asyncHandler(async (req, res) => {
  await requireVoucherFeature(req, 'patients.view');
  res.json(await voucherAppointments.resources({ publicId: req.params.voucherId }));
});

exports.previewVoucherAppointments = asyncHandler(async (req, res) => {
  await requireVoucherFeature(req, 'appointments.manage');
  res.json(await voucherAppointments.preview({
    publicId: req.params.voucherId,
    actorId: actorId(req),
    payload: req.body,
  }));
});

exports.createVoucherAppointments = asyncHandler(async (req, res) => {
  const clinicId = await requireVoucherFeature(req, 'appointments.manage');
  const result = await voucherAppointments.create({
    publicId: req.params.voucherId,
    actorId: actorId(req),
    payload: req.body,
  });
  // A lost HTTP response is not a new booking or a request to regenerate its
  // documents from today's catalogue. The durable receipt supplies identity;
  // the appointment screen remains the authority for current documentation.
  if (result.replayed === true) {
    return res.status(200).json({ ...result, documentation_review_required: true });
  }
  const documentationPending = [];
  try {
    await require('../services/programBookingRealtime.service').publishProgramBookings({ db, clinicId,
      result: { sessions: result.created.map(row => ({ appointment_id: row.id, action: 'created' })) } });
  } catch (_) { console.warn('[voucher-booking] committed agenda invalidation pending'); }
  for (const row of result.created) {
    try {
      await require('../services/consentimientos.service').ensurePackageForAppointment(row.id, { createdBy: actorId(req), triggerSource: 'voucher_booking' });
    } catch (_) { documentationPending.push(row.id); }
  }
  res.status(201).json({ ...result, documentation_pending: documentationPending });
});

exports.updateFiscalDocument = asyncHandler(async (req, res) => {
  await requireFiscalDocumentFeature(req, 'billing.documents.manage');
  const document = await economics.updateFiscalDocument({
    publicId: req.params.documentId,
    actorId: actorId(req),
    payload: req.body,
  });
  res.json(document);
});

exports.listTemplates = asyncHandler(async (req, res) => {
  const clinicId = await requireClinicFeature(
    req,
    'patients.view',
    req.query.clinic_id ?? req.query.clinica_id
  );
  const templates = await economics.listTemplates({
    clinicId,
    templateType: req.query.template_type || null,
    areaCode: req.query.area_code || null,
  });
  res.json({ items: templates });
});

exports.createTemplate = asyncHandler(async (req, res) => {
  const clinicId = await requireClinicFeature(
    req,
    'clinic.settings.edit',
    req.body.clinic_id ?? req.body.clinica_id
  );
  const template = await economics.saveTemplate({
    clinicId,
    actorId: actorId(req),
    payload: req.body,
  });
  res.status(201).json(template);
});

exports.updateTemplate = asyncHandler(async (req, res) => {
  const clinicId = await requireClinicFeature(
    req,
    'clinic.settings.edit',
    req.body.clinic_id ?? req.body.clinica_id
  );
  const template = await economics.saveTemplate({
    clinicId,
    actorId: actorId(req),
    payload: req.body,
    publicId: req.params.templateId,
  });
  res.json(template);
});

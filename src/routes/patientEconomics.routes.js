'use strict';

const express = require('express');
const authMiddleware = require('./auth.middleware');
const controller = require('../controllers/patientEconomics.controller');

const router = express.Router();

router.get('/public/budget-signatures/:token', controller.getPublicBudgetSignatureRequest);
router.post('/public/budget-signatures/:token/sign', controller.signPublicBudgetSignatureRequest);

router.use(authMiddleware);

router.get('/patients/:patientId/workspace', controller.getWorkspace);
router.get('/patients/:patientId/appointment-options', controller.getAppointmentPurchaseOptions);
router.post('/patients/:patientId/program-enrollments', controller.assignProgramEnrollment);
router.get('/catalog', controller.listCatalog);
router.post('/patients/:patientId/budgets', controller.createBudget);
router.patch('/budgets/:budgetId', controller.updateBudget);
router.post('/budgets/:budgetId/revise', controller.reviseBudget);
router.post('/budgets/:budgetId/transition', controller.transitionBudget);
router.post('/budgets/:budgetId/acceptance-preview', controller.previewBudgetAcceptance);
router.post('/budgets/:budgetId/financing-status', controller.updateFinancingStatus);
router.post('/budgets/:budgetId/signature-requests', controller.createBudgetSignatureRequest);
router.post('/budgets/:budgetId/payments', controller.createPayment);
router.post('/budgets/:budgetId/payment-preview', controller.previewConceptPayment);
router.post('/budgets/:budgetId/concepts/:lineKey/cancellation-preview', controller.previewConceptCancellation);
router.post('/budgets/:budgetId/concepts/:lineKey/cancel', controller.cancelConcept);
router.get('/budgets/:budgetId/concepts/:lineKey/appointment-resources', controller.conceptAppointmentResources);
router.post('/budgets/:budgetId/concepts/:lineKey/appointment-plan', controller.previewConceptAppointments);
router.post('/budgets/:budgetId/concepts/:lineKey/appointments', controller.createConceptAppointments);
router.get('/budgets/:budgetId/concepts/:lineKey/agenda-plan', controller.getAgendaOriginPlan);
router.post('/budgets/:budgetId/concepts/:lineKey/agenda-proposals', controller.proposeAgendaOriginPlan);
router.post('/budgets/:budgetId/concepts/:lineKey/agenda-availability-grid', controller.getAgendaOriginAvailabilityGrid);
router.post('/budgets/:budgetId/concepts/:lineKey/agenda-appointments', controller.bookAgendaOriginPlan);
router.get('/budgets/:budgetId/appointment-links', controller.getBudgetAppointmentLinks);
router.post('/budgets/:budgetId/appointment-links', controller.linkBudgetAppointment);
router.post('/patients/:patientId/wallet-deposits', controller.createWalletDeposit);
router.post('/patients/:patientId/fiscal-documents', controller.createPatientFiscalDocument);
router.post('/patients/:patientId/fiscal-documents/preview', controller.previewPatientFiscalDocument);
router.post('/payments/:paymentId/void', controller.voidPayment);
router.post('/budgets/:budgetId/wallet-allocations', controller.applyWallet);
router.post('/budgets/:budgetId/fiscal-documents', controller.createFiscalDocument);
router.get('/budgets/:budgetId/pdf', controller.downloadBudgetPdf);
router.patch('/fiscal-documents/:documentId', controller.updateFiscalDocument);
router.get('/fiscal-documents/:documentId/pdf', controller.downloadFiscalDocumentPdf);
router.post('/patients/:patientId/vouchers', controller.createVoucher);
router.post('/patients/:patientId/voucher-sales', controller.sellVoucher);
router.post('/vouchers/:voucherId/consume', controller.consumeVoucher);
router.get('/vouchers/:voucherId/appointment-resources', controller.getVoucherAppointmentResources);
router.post('/vouchers/:voucherId/appointment-plan', controller.previewVoucherAppointments);
router.post('/vouchers/:voucherId/appointments', controller.createVoucherAppointments);
router.get('/vouchers/:voucherId/agenda-plan', controller.getAgendaOriginPlan);
router.post('/vouchers/:voucherId/agenda-proposals', controller.proposeAgendaOriginPlan);
router.post('/vouchers/:voucherId/agenda-availability-grid', controller.getAgendaOriginAvailabilityGrid);
router.post('/vouchers/:voucherId/agenda-appointments', controller.bookAgendaOriginPlan);
router.get('/vouchers/:voucherId/program-plan', controller.getProgramPlan);
router.get('/vouchers/:voucherId/program-session-changes', controller.getProgramSessionArrangement);
router.post('/vouchers/:voucherId/program-session-changes/preview', controller.previewProgramSessionArrangement);
router.post('/vouchers/:voucherId/program-session-changes', controller.applyProgramSessionArrangement);
router.post('/vouchers/:voucherId/program-proposals', controller.proposeProgramPlan);
router.post('/vouchers/:voucherId/program-availability-grid', controller.getProgramAvailabilityGrid);
router.post('/vouchers/:voucherId/program-appointments', controller.reserveProgramPlan);
router.post('/vouchers/:voucherId/program-appointment-links', controller.linkProgramAppointment);
router.get('/templates', controller.listTemplates);
router.post('/templates', controller.createTemplate);
router.patch('/templates/:templateId', controller.updateTemplate);

router.use((error, req, res, next) => {
  if (!error?.statusCode) return res.status(500).json({ error: {
    code: 'economics_internal_error', message: 'No se pudo confirmar el resultado. Conserva la solicitud y vuelve a intentarlo.', details: null,
  } });
  return res.status(error.statusCode).json({
    error: {
      code: error.code || 'economics_error',
      message: error.message,
      details: error.details || null,
    },
  });
});

module.exports = router;

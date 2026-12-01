'use strict';

const router = require('express').Router();
const asyncHandler = require('express-async-handler');
const auth = require('./auth.middleware');
const promotions = require('../services/treatmentPromotions.service');
const { canUserAccessFeature } = require('../lib/access-policy');
const { positiveInteger } = require('../lib/treatmentPrograms.contract');
const { invalid } = require('../lib/treatment-promotion-contract');

router.use(auth);

function operation(handler, writing = false) {
  return asyncHandler(async (req, res) => {
    const actorId = positiveInteger(req.userData?.userId, 'usuario');
    const clinicId = positiveInteger(req.query.clinic_id, 'clínica');
    if (!await canUserAccessFeature({ actorId, clinicId, featureKey: writing ? 'clinic.settings.edit' : 'appointments.view' })) {
      throw invalid('access_policy_forbidden', 'No tienes permiso para este catálogo.', 403);
    }
    if (req.body?.clinic_id != null && Number(req.body.clinic_id) !== clinicId) {
      throw invalid('promotion_scope_conflict', 'La clínica de la solicitud no coincide.', 400);
    }
    const result = await handler({ actorId, clinicId, id: req.params.id, query: req.query, payload: req.body });
    res.set('Cache-Control', 'no-store').status(result.created ? 201 : 200).json(result);
  });
}

router.get('/', operation(promotions.list));
router.get('/:id/quote', operation(promotions.getQuote));
router.post('/preview', operation(promotions.preview, true));
router.post('/', operation(promotions.save, true));
router.patch('/:id', operation(promotions.save, true));
router.use((error, req, res, next) => {
  if (!error.statusCode) return next(error);
  return res.set('Cache-Control', 'no-store').status(error.statusCode).json({ code: error.code, message: error.message });
});

module.exports = router;

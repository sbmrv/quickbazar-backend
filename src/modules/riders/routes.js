import { Router } from 'express';
import { idempotent } from '../../middlewares/idempotency.js';
import { requireAuth } from '../../middlewares/requireAuth.js';
import { validate } from '../../middlewares/validate.js';
import { sendOk } from '../../utils/apiResponse.js';
import { setPayoutUpi } from './payoutMethod.js';
import { ingestLocationBatch } from './locationBatch.js';
import { applyRider, currentTrip, riderAction, riderEarnings, setAvailability } from './service.js';
import { actionSchema, applySchema, availabilitySchema, locationBatchSchema, payoutMethodSchema } from './validation.js';

const router = Router();
router.use(requireAuth);

router.post('/apply', validate(applySchema), async (req, res) => {
  sendOk(res, await applyRider(req.user.id, req.validated.body), { status: 201 });
});
router.patch('/availability', validate(availabilitySchema), async (req, res) => {
  sendOk(res, await setAvailability(req.user.id, req.validated.body.availability));
});
router.get('/current', async (req, res) => {
  sendOk(res, await currentTrip(req.user.id));
});
router.get('/earnings', async (req, res) => {
  sendOk(res, await riderEarnings(req.user.id));
});
router.put('/payout-method', validate(payoutMethodSchema), async (req, res) => {
  sendOk(res, await setPayoutUpi(req.user.id, req.validated.body.upiId, req.ip));
});
router.post('/location', validate(locationBatchSchema), async (req, res) => {
  sendOk(res, await ingestLocationBatch(req.user.id, req.validated.body.points));
});
router.post('/shipments/:id/:action', validate(actionSchema), idempotent, async (req, res) => {
  const { params, body } = req.validated;
  sendOk(res, await riderAction(req.user.id, params.id, params.action, body));
});

export default router;

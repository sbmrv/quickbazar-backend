import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middlewares/validate.js';
import { sendOk } from '../../utils/apiResponse.js';
import { actorFrom } from '../admin/http.js';
import { forceUnassign, listStuckShipments, resetCodeAttempts } from './service.js';

const empty = z.object({}).strict();
const actionSchema = z.object({
  body: z.object({ reason: z.string().trim().min(3).max(200) }).strict(),
  query: empty,
  params: z.object({ id: z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id') }).strict(),
});

/** Mounted inside the admin router, which already requires the admin role. */
const router = Router();

router.get('/ops/stuck', async (_req, res) => {
  sendOk(res, await listStuckShipments());
});
router.post('/shipments/:id/unassign-rider', validate(actionSchema), async (req, res) => {
  sendOk(res, await forceUnassign(req.validated.params.id, req.validated.body.reason, actorFrom(req)));
});
router.post('/shipments/:id/reset-codes', validate(actionSchema), async (req, res) => {
  sendOk(res, await resetCodeAttempts(req.validated.params.id, req.validated.body.reason, actorFrom(req)));
});

export default router;

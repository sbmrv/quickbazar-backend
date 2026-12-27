import { z } from 'zod';

const empty = z.object({}).strict();
const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');

export const RIDER_ACTIONS = ['accept', 'reject', 'pickup', 'arrived', 'deliver', 'fail', 'release'];

/** GPS ping sent over the `rider:location` socket event. Unknown keys are dropped. */
export const locationSchema = z.object({
  lat: z.number().gte(-90).lte(90),
  lng: z.number().gte(-180).lte(180),
  heading: z.number().gte(0).lte(360).nullish(),
  speed: z.number().nullish(),
  accuracy: z.number().gte(0).nullish(),
  ts: z.number().int().positive().nullish(),
});

/** Points buffered on the phone, sent over HTTP when the socket was down. */
export const locationBatchSchema = z.object({
  body: z.object({ points: z.array(locationSchema.extend({ ts: z.number().int().positive() })).min(1).max(50) }).strict(),
  query: empty,
  params: empty,
});

export const payoutMethodSchema = z.object({
  body: z.object({ upiId: z.string().trim().max(100).regex(/^[a-z0-9._-]{2,}@[a-z][a-z0-9]{1,}$/i, 'Enter a UPI ID such as name@bank') }).strict(),
  query: empty,
  params: empty,
});

export const applySchema = z.object({
  body: z
    .object({
      city: z.string().trim().min(2).max(40),
      vehicleType: z.enum(['bike', 'cycle', 'scooter']).optional(),
      vehicleNo: z.string().trim().max(20).optional(),
    })
    .strict(),
  query: empty,
  params: empty,
});

export const availabilitySchema = z.object({
  body: z.object({ availability: z.enum(['online', 'offline']) }).strict(),
  query: empty,
  params: empty,
});

export const actionSchema = z
  .object({
    body: z
      .object({
        code: z.string().trim().min(1).max(12).optional(),
        otp: z.string().trim().min(1).max(12).optional(),
        codAmountPaise: z.coerce.number().int().min(0).optional(),
        reason: z.string().trim().min(3).max(200).optional(),
      })
      .strict(),
    query: empty,
    params: z.object({ id: objectId, action: z.enum(RIDER_ACTIONS) }).strict(),
  })
  .superRefine((value, ctx) => {
    const { action } = value.params;
    const need = { pickup: 'code', deliver: 'otp', fail: 'reason', release: 'reason' }[action];
    if (need && value.body[need] === undefined) {
      ctx.addIssue({ code: 'custom', path: ['body', need], message: `${need} is required to ${action}` });
    }
  });

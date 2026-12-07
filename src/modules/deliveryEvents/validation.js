import { z } from 'zod';
import { SEVERITIES } from './types.js';

const empty = z.object({}).strict();

export const shipmentEventsSchema = z.object({
  body: z.preprocess((value) => value ?? {}, empty),
  query: empty,
  params: z.object({ id: z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id') }).strict(),
});

export const recentEventsSchema = z.object({
  body: z.preprocess((value) => value ?? {}, empty),
  params: empty,
  query: z
    .object({
      severity: z.enum(SEVERITIES).optional(),
      type: z.string().trim().min(2).max(40).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
    })
    .strict(),
});

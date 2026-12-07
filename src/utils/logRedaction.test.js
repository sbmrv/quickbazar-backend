import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { REDACT_CENSOR, REDACT_PATHS } from './logRedaction.js';

const capture = (obj) => {
  const lines = [];
  const log = pino({ redact: { paths: REDACT_PATHS, censor: REDACT_CENSOR } }, { write: (s) => lines.push(JSON.parse(s)) });
  log.info(obj, 'm');
  return lines[0];
};

describe('log redaction', () => {
  it('hides auth headers, OTPs and nested secrets', () => {
    const out = capture({
      req: { headers: { authorization: 'Bearer abc', cookie: 'a=b' }, body: { code: '1234' } },
      deliveryOtp: '987654',
      shipment: { pickupCode: '1111', phone: '+911234567890', keep: 'yes' },
    });
    expect(out.req.headers.authorization).toBe(REDACT_CENSOR);
    expect(out.req.headers.cookie).toBe(REDACT_CENSOR);
    expect(out.req.body.code).toBe(REDACT_CENSOR);
    expect(out.deliveryOtp).toBe(REDACT_CENSOR);
    expect(out.shipment.pickupCode).toBe(REDACT_CENSOR);
    expect(out.shipment.phone).toBe(REDACT_CENSOR);
    expect(out.shipment.keep).toBe('yes');
  });

  it('keeps error codes readable', () => {
    expect(capture({ err: { code: 'ECONNRESET' } }).err.code).toBe('ECONNRESET');
  });
});

import pino from 'pino';
import { env } from '../config/env.js';
import { REDACT_CENSOR, REDACT_PATHS } from './logRedaction.js';
import { getContext } from './requestContext.js';

export const logger = pino({
  level: env.LOG_LEVEL ?? (env.NODE_ENV === 'production' ? 'info' : 'debug'),
  redact: { paths: REDACT_PATHS, censor: REDACT_CENSOR },
  // Every line written during a request or job carries its requestId (and userId once known).
  mixin: () => getContext() ?? {},
  ...(env.NODE_ENV === 'development'
    ? { transport: { target: 'pino-pretty', options: { colorize: true } } }
    : {}),
});

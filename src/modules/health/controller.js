import { getReadiness, isReady } from './service.js';
import { sendError, sendOk } from '../../utils/apiResponse.js';

/** The process is up and serving. It checks no dependency, so an outage never restarts the node. */
export function live(_req, res) {
  return sendOk(res, { status: 'up' });
}

export async function ready(_req, res) {
  const report = await getReadiness();
  if (!isReady(report)) {
    return sendError(res, {
      status: 503,
      code: 'UNHEALTHY',
      message: 'Dependency check failed',
      details: report,
    });
  }
  return sendOk(res, report);
}

import { jobRegistry } from '../../jobs/registry.js';
import { DeliveryEvent } from '../deliveryEvents/model.js';
import { Shipment } from '../orders/model.js';
import { Rider } from '../riders/model.js';

const OPEN_STATUSES = ['PAYMENT_PENDING', 'PLACED', 'ACCEPTED', 'PACKING', 'READY_FOR_PICKUP', 'PICKED_UP', 'ARRIVED'];
const FAILURE_TYPES = ['LEDGER_FAILED', 'REFUND_FAILED', 'JOB_FAILED', 'ASSIGNMENT_EXHAUSTED'];

const label = (value) => String(value).replace(/["\\\n]/g, '');

/** One gauge in the Prometheus text format. */
function gauge(name, help, samples) {
  const lines = samples.map(([labels, value]) => {
    const pairs = Object.entries(labels).map(([key, v]) => `${key}="${label(v)}"`);
    return `${name}${pairs.length ? `{${pairs.join(',')}}` : ''} ${value}`;
  });
  return [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, ...lines].join('\n');
}

const groupBy = (model, match, field) => model.aggregate([{ $match: match }, { $group: { _id: `$${field}`, count: { $sum: 1 } } }]);

export async function renderMetrics() {
  const hourAgo = new Date(Date.now() - 3_600_000);
  const [shipments, unassigned, riders, failures] = await Promise.all([
    groupBy(Shipment, { status: { $in: OPEN_STATUSES } }, 'status'),
    Shipment.countDocuments({ status: { $in: OPEN_STATUSES }, riderId: null, 'assignment.state': 'UNASSIGNED' }),
    groupBy(Rider, { status: 'approved' }, 'availability'),
    groupBy(DeliveryEvent, { type: { $in: FAILURE_TYPES }, at: { $gte: hourAgo } }, 'type'),
  ]);

  const jobs = [];
  for (const [name, { queue }] of jobRegistry) {
    if (!queue) continue;
    const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'failed');
    for (const [state, count] of Object.entries(counts)) jobs.push([{ queue: name, state }, count]);
  }

  const failed = new Map(failures.map((row) => [row._id, row.count]));
  return `${[
    gauge('shipments_open', 'Open shipments by status', shipments.map((row) => [{ status: row._id }, row.count])),
    gauge('shipments_unassigned', 'Open shipments no rider was found for', [[{}, unassigned]]),
    gauge('riders', 'Approved riders by availability', riders.map((row) => [{ availability: row._id }, row.count])),
    gauge('delivery_failures_last_hour', 'Failure events in the last hour', FAILURE_TYPES.map((type) => [{ type }, failed.get(type) ?? 0])),
    gauge('queue_jobs', 'Jobs per queue and state', jobs),
  ].join('\n')}\n`;
}

/**
 * The queues this process has opened, so the readiness check can ask each one if it is connected.
 * No imports on purpose: reading the registry must never open a Redis connection.
 * @type {Map<string, { queue?: import('bullmq').Queue, worker?: import('bullmq').Worker }>}
 */
export const jobRegistry = new Map();

/**
 * @param {string} name
 * @param {{ queue?: import('bullmq').Queue, worker?: import('bullmq').Worker }} parts
 */
export function registerJob(name, parts) {
  jobRegistry.set(name, { ...jobRegistry.get(name), ...parts });
}

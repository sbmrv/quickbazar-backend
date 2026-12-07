import { AsyncLocalStorage } from 'node:async_hooks';

/** @type {AsyncLocalStorage<Record<string, unknown>>} */
const storage = new AsyncLocalStorage();

/**
 * Run `fn` with a context that every log line and delivery event written inside it will carry.
 * @template T
 * @param {Record<string, unknown>} context
 * @param {() => T} fn
 */
export function runWithContext(context, fn) {
  return storage.run({ ...context }, fn);
}

/** The current request or job context, if there is one. */
export function getContext() {
  return storage.getStore();
}

/**
 * Add values to the current context (for example the user id once authentication has run).
 * @param {Record<string, unknown>} values
 */
export function setContext(values) {
  const store = storage.getStore();
  if (store) Object.assign(store, values);
}

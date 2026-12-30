/*
 * Nol'sGames Unblocker — proxy-requests.js
 * Stage 1: request-engine module boundary / compatibility adapter.
 *
 * The original GUST request engine is tightly coupled to the main application
 * (cache, tab cancellation, queue priorities, WISP/Bare state and telemetry).
 * This file deliberately does not duplicate that engine or silently replace it.
 * Pass the existing implementations through `ctx` until those dependencies
 * have been migrated together and tested.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) {
    root.NGUnblockerModules = root.NGUnblockerModules || {};
    root.NGUnblockerModules.createRequests = api.createRequests;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function createRequests(ctx) {
    if (!ctx || typeof ctx !== 'object') {
      throw new TypeError('createRequests(ctx) requires the shared application context.');
    }

    const required = ['queueFetch'];
    const missing = required.filter(name => typeof ctx[name] !== 'function');
    if (missing.length) {
      throw new Error('Request module is not connected. Missing context function(s): ' + missing.join(', '));
    }

    return Object.freeze({
      fetch: (...args) => ctx.queueFetch(...args),
      fetchWithTimeout: typeof ctx.queueFetchWithTimeout === 'function'
        ? (...args) => ctx.queueFetchWithTimeout(...args)
        : null,
      getTransport: typeof ctx.pickRequestTransport === 'function'
        ? (...args) => ctx.pickRequestTransport(...args)
        : null,
      get ready() { return true; },
      get mode() { return 'compatibility-adapter'; }
    });
  }

  return Object.freeze({ createRequests });
});

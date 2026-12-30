/*
 * Nol'sGames Unblocker — proxy-injection.js
 * Stage 1: page-injection module boundary / compatibility adapter.
 *
 * GUST's injected-page runtime is a large generated script with dependencies
 * on policy rules, custom filters, frame state and application configuration.
 * This adapter exposes the existing generator without copying or changing it.
 * The generator can be moved here once those dependencies are explicitly
 * passed through the shared context and regression-tested.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) {
    root.NGUnblockerModules = root.NGUnblockerModules || {};
    root.NGUnblockerModules.createInjection = api.createInjection;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function createInjection(ctx) {
    if (!ctx || typeof ctx !== 'object') {
      throw new TypeError('createInjection(ctx) requires the shared application context.');
    }
    if (typeof ctx.makeProxyScript !== 'function') {
      throw new Error('Injection module is not connected. Missing context function: makeProxyScript');
    }

    return Object.freeze({
      makeProxyScript: (...args) => ctx.makeProxyScript(...args),
      get ready() { return true; },
      get mode() { return 'compatibility-adapter'; }
    });
  }

  return Object.freeze({ createInjection });
});

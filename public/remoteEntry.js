/*
 * Embedded-webapp container for the SignalK Admin UI. Hand-written, no build.
 *
 * With the `signalk-embeddable-webapp` keyword, SignalK injects
 * <script src="/signalk-seapeople/remoteEntry.js"> into the Admin UI and opens
 * the webapp at /admin/#/e/signalk_seapeople, keeping its toolbar and menu.
 * The Admin UI's loader (server-admin-ui/src/views/Webapps/dynamicutilities.ts)
 * then:
 *   1. reads window.signalk_seapeople (package name with -@/ replaced by _),
 *   2. calls init(shareScope) — shareScope.react holds the host's React,
 *   3. calls get('./AppPanel') and renders factory().default.
 *
 * The component is just a full-height iframe of the standalone page at
 * /signalk-seapeople/, so the page itself stays plain HTML/JS and still works
 * on its own (e.g. full screen on a phone). Same origin, so the SignalK login
 * cookie applies inside the frame.
 */
(function () {
  'use strict';

  var CONTAINER_NAME = 'signalk_seapeople';
  var PAGE_URL = '/signalk-seapeople/';
  // Embedded.tsx gives the webapp area minHeight: calc(100vh - 105px).
  var FRAME_HEIGHT = 'calc(100vh - 105px)';

  var React = null;

  function majorOf(version) {
    return parseInt(String(version).split('.')[0], 10) || 0;
  }

  /** The host's React: newest version in the share scope, else the window global. */
  function resolveReact(shareScope) {
    var entries = shareScope && shareScope.react;
    if (entries) {
      var versions = Object.keys(entries).sort(function (a, b) { return majorOf(b) - majorOf(a); });
      for (var i = 0; i < versions.length; i++) {
        var entry = entries[versions[i]];
        if (entry && typeof entry.get === 'function') {
          return Promise.resolve(entry.get()).then(function (factory) {
            return typeof factory === 'function' ? factory() : factory;
          });
        }
      }
    }
    var host = typeof window !== 'undefined' ? window.__SK_REACT__ : null;
    return Promise.resolve(host ? (host.default || host) : null);
  }

  function AppPanel() {
    return React.createElement('iframe', {
      src: PAGE_URL,
      title: 'SeaPeople Tracker',
      style: { display: 'block', width: '100%', height: FRAME_HEIGHT, border: 0 }
    });
  }

  window[CONTAINER_NAME] = {
    init: function (shareScope) {
      return resolveReact(shareScope).then(function (r) {
        React = r;
      });
    },

    get: function (module) {
      if (module !== './AppPanel' || !React) return Promise.resolve(undefined);
      return Promise.resolve(function () {
        return { default: AppPanel };
      });
    }
  };
})();

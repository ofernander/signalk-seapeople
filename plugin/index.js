const schema = require('./lib/schema');
const Storage = require('./lib/storage');
const Collector = require('./lib/collector');
const Client = require('./lib/client');
const Settings = require('./lib/settings');
const TrackFill = require('./lib/trackfill');
const Sync = require('./lib/sync');
const { registerRoutes } = require('./lib/routes');
const thoth = require('./lib/thoth-client.cjs');
const { version } = require('../package.json');

const DEFAULT_POSITION_PATH = 'navigation.position';

/**
 * Anonymous usage fields for Thoth (README "Usage statistics"). Called at
 * every ping, so it reports current state. Anything not known yet (plugin not
 * fully started, no position read) is left out rather than guessed.
 */
function telemetryFields({ options = {}, settings, collector, sync }) {
  const fields = {
    apiKeySet: Boolean((options.apiKey || '').trim()),
    customPositionPath: Boolean(options.positionPath) && options.positionPath !== DEFAULT_POSITION_PATH
  };
  if (settings) {
    const s = settings.get();
    fields.autoEnabled = s.auto;
    fields.tripVisibility = s.tripVisibility;
    fields.offlineBuffer = s.offlineBuffer;
    fields.turnBoost = s.turnBoost;
  }
  if (collector && collector.timeSource) fields.gpsTime = collector.timeSource === 'gps';
  if (sync) fields.navState = sync.navState !== null;
  return fields;
}

module.exports = function (app) {
  const plugin = {
    id: 'signalk-seapeople',
    name: 'SignalK-SeaPeople',
    description: 'Publishes vessel position to SeaPeople via the SeaPeople Tracking API.',

    schema: schema,
    uiSchema: {},

    storage: null,
    settings: null,
    collector: null,
    sync: null,
    telemetry: null,
    options: {},

    // Webapp API under /plugins/signalk-seapeople. Handlers resolve the live
    // Sync/Settings per request, so they keep working across plugin restarts.
    registerWithRouter: function (router) {
      registerRoutes(router, () => (
        plugin.sync && plugin.settings ? { sync: plugin.sync, settings: plugin.settings } : null
      ));
    },

    start: function (options) {
      plugin.options = options || {};
      app.debug('Starting SeaPeople plugin');

      // Before the API key check, so unconfigured installs are counted too.
      startTelemetry();

      const apiKey = (plugin.options.apiKey || '').trim();
      if (!apiKey) {
        app.setPluginError('No SeaPeople API key configured');
        return;
      }

      try {
        plugin.storage = new Storage(app);
        if (!plugin.storage.init()) {
          app.setPluginError('Failed to initialize storage');
          plugin.storage = null;
          return;
        }

        plugin.settings = new Settings(app);
        plugin.settings.load();

        plugin.collector = new Collector(app, plugin.options);
        plugin.sync = new Sync(app, {
          storage: plugin.storage,
          settings: plugin.settings,
          trackfill: new TrackFill(app),
          collector: plugin.collector,
          client: new Client(apiKey, { userAgent: `signalk-seapeople/${version}` })
        }, plugin.options);
        plugin.sync.start();
      } catch (error) {
        app.setPluginError(`Startup error: ${error.message}`);
        app.error('SeaPeople startup error:', error);
      }
    },

    stop: function () {
      app.debug('Stopping SeaPeople plugin');

      if (plugin.telemetry) {
        plugin.telemetry.stop();
        plugin.telemetry = null;
      }

      // Never ends the SeaPeople session — see sync.js header.
      if (plugin.sync) {
        plugin.sync.stop();
        plugin.sync = null;
      }
      if (plugin.storage) {
        plugin.storage.close();
        plugin.storage = null;
      }
      plugin.settings = null;
      plugin.collector = null;
      app.setPluginStatus('Stopped');
    }
  };

  /**
   * Anonymous daily usage ping (thoth-client.cjs, copied verbatim from the
   * Thoth repo). Never awaited and never allowed to affect the plugin.
   */
  function startTelemetry() {
    if (plugin.telemetry) plugin.telemetry.stop();
    plugin.telemetry = null;
    try {
      plugin.telemetry = thoth.start({
        app: 'signalk-seapeople',
        version,
        dataDir: app.getDataDirPath(),
        enabled: plugin.options.telemetry !== false,
        // Not part of the typed plugin API; the client drops it unless it's a string.
        core: { skVersion: app.config && app.config.version },
        custom: () => telemetryFields(plugin),
        debug: (msg) => app.debug(msg)
      });
    } catch (error) {
      app.debug(`thoth: not started, ${error.message}`);
    }
  }

  return plugin;
};

module.exports.telemetryFields = telemetryFields;

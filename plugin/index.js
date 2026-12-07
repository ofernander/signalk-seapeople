const fs = require('fs');
const path = require('path');
const schema = require('./lib/schema');
const Storage = require('./lib/storage');
const Collector = require('./lib/collector');
const Client = require('./lib/client');
const Settings = require('./lib/settings');
const TrackFill = require('./lib/trackfill');
const Sync = require('./lib/sync');
const { registerRoutes } = require('./lib/routes');
const { version } = require('../package.json');

module.exports = function (app) {
  const plugin = {
    id: 'signalk-seapeople',
    name: 'SignalK-SeaPeople',
    description: 'Publishes vessel position to SeaPeople via the SeaPeople Tracking API.',

    schema: schema,
    uiSchema: {},

    storage: null,
    settings: null,
    sync: null,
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

      // Removes the ID left by the usage statistics of 0.3.0-0.3.2, which were dropped.
      try {
        fs.rmSync(path.join(app.getDataDirPath(), 'thoth-install-id'), { force: true });
      } catch { /* never affects startup */ }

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

        plugin.sync = new Sync(app, {
          storage: plugin.storage,
          settings: plugin.settings,
          trackfill: new TrackFill(app),
          collector: new Collector(app, plugin.options),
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
      app.setPluginStatus('Stopped');
    }
  };

  return plugin;
};

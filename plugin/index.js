const schema = require('./lib/schema');
const Storage = require('./lib/storage');
const Collector = require('./lib/collector');
const Client = require('./lib/client');
const Sync = require('./lib/sync');
const { version } = require('../package.json');

module.exports = function (app) {
  const plugin = {
    id: 'signalk-seapeople',
    name: 'SignalK-SeaPeople',
    description: 'Publishes vessel position to SeaPeople via the SeaPeople Tracking API.',

    schema: schema,
    uiSchema: {},

    storage: null,
    sync: null,
    options: {},

    start: function (options) {
      plugin.options = options || {};
      app.debug('Starting SeaPeople plugin');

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

        plugin.sync = new Sync(app, {
          storage: plugin.storage,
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
      app.setPluginStatus('Stopped');
    }
  };

  return plugin;
};

/**
 * Plugin shape test.
 *
 * Verifies the module exports a factory returning a valid SignalK plugin
 * object, and that start() handles a missing API key without throwing. Never
 * touches the network: the Thoth client's start() is replaced for this whole
 * file, so no real telemetry timer is ever created.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const thoth = require('../plugin/lib/thoth-client.cjs');
const createPlugin = require('../plugin/index.js');
const { telemetryFields } = createPlugin;
const { version } = require('../package.json');

/** Every thoth.start() call: { options, stopped }. */
const thothCalls = [];
thoth.start = (options) => {
  const call = { options, stopped: false };
  thothCalls.push(call);
  return { stop() { call.stopped = true; } };
};

/** Minimal fake of the SignalK app object; records status/error calls. */
function fakeApp() {
  const calls = { status: [], error: [] };
  return {
    calls,
    debug: () => {},
    error: () => {},
    setPluginError: (msg) => calls.error.push(msg),
    setPluginStatus: (msg) => calls.status.push(msg),
    getSelfPath: () => null,
    getDataDirPath: () => '/tmp'
  };
}

test('module exports a factory function', () => {
  assert.equal(typeof createPlugin, 'function');
});

test('plugin constructor returns a valid SignalK plugin object', () => {
  const plugin = createPlugin(fakeApp());

  assert.equal(typeof plugin, 'object');
  assert.equal(plugin.id, 'signalk-seapeople');
  assert.equal(typeof plugin.name, 'string');
  assert.equal(typeof plugin.description, 'string');
  assert.equal(typeof plugin.start, 'function');
  assert.equal(typeof plugin.stop, 'function');
});

test('plugin exposes a JSON configuration schema', () => {
  const { schema } = createPlugin(fakeApp());

  assert.equal(typeof schema, 'object');
  assert.equal(schema.type, 'object');
  assert.equal(typeof schema.properties, 'object');
});

test('schema declares the settings the plugin actually reads', () => {
  const { properties } = createPlugin(fakeApp()).schema;

  // Options index.js, sync.js and collector.js read from the plugin config by
  // name. A rename on one side only would make the setting silently fall back
  // to its default.
  for (const key of ['apiKey', 'positionPath', 'batchLimit', 'telemetry']) {
    assert.ok(properties[key], `schema is missing "${key}"`);
  }
});

test('webapp-owned settings are not duplicated in the plugin config', () => {
  // These live in settings.json (settings.js). Two editors for one value would
  // overwrite each other.
  const { properties } = createPlugin(fakeApp()).schema;
  const { FIELDS } = require('../plugin/lib/settings');
  for (const key of Object.keys(FIELDS)) {
    assert.equal(properties[key], undefined, `"${key}" should only be in settings.js`);
  }
});

test('start() without an API key reports a plugin error', () => {
  const app = fakeApp();
  const plugin = createPlugin(app);

  assert.doesNotThrow(() => plugin.start({}));
  assert.equal(app.calls.error.length, 1);
  plugin.stop();
});

test('start() treats a whitespace-only API key as missing', () => {
  const app = fakeApp();
  const plugin = createPlugin(app);
  plugin.start({ apiKey: '   ' });
  assert.equal(app.calls.error.length, 1);
  plugin.stop();
});

test('stop() is safe to call when the plugin was never started', () => {
  const plugin = createPlugin(fakeApp());
  // SignalK calls stop() on shutdown regardless of whether start() succeeded.
  assert.doesNotThrow(() => plugin.stop());
});

test('registerWithRouter registers the webapp API; it answers 503 before start()', async () => {
  const plugin = createPlugin(fakeApp());
  const routes = {};
  const add = (method) => (p, h) => { routes[`${method} ${p}`] = h; };
  const scoped = { get: add('GET'), post: add('POST'), put: add('PUT') };
  plugin.registerWithRouter({ ...scoped, access: () => scoped });

  assert.ok(routes['GET /api/state']);
  const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; } };
  await routes['GET /api/state']({}, res);
  assert.equal(res.code, 503);
});

// --- Telemetry (Thoth) ----------------------------------------------------------

test('start() starts telemetry with the plugin ID, version and data dir, even without an API key', () => {
  thothCalls.length = 0;
  const plugin = createPlugin(fakeApp());
  plugin.start({});
  assert.equal(thothCalls.length, 1);
  const o = thothCalls[0].options;
  assert.equal(o.app, 'signalk-seapeople');
  assert.equal(o.version, version);
  assert.equal(o.dataDir, '/tmp');
  assert.equal(o.enabled, true);
  assert.equal(o.endpoint, undefined, 'no test endpoint shipped');
  assert.equal(o.initialDelayMs, undefined, 'no test delay shipped');
  plugin.stop();
  assert.equal(thothCalls[0].stopped, true);
});

test('the telemetry option turns it off; a config saved before the option existed stays on', () => {
  thothCalls.length = 0;
  const plugin = createPlugin(fakeApp());
  plugin.start({ telemetry: false });
  plugin.stop();
  plugin.start({});
  plugin.stop();
  assert.deepEqual(thothCalls.map((c) => c.options.enabled), [false, true]);
  assert.equal(createPlugin(fakeApp()).schema.properties.telemetry.default, true);
});

test('a second start() without stop() stops the previous telemetry handle', () => {
  thothCalls.length = 0;
  const plugin = createPlugin(fakeApp());
  plugin.start({});
  plugin.start({});
  assert.equal(thothCalls[0].stopped, true);
  assert.equal(thothCalls[1].stopped, false);
  plugin.stop();
  assert.equal(thothCalls[1].stopped, true);
});

test('skVersion is passed from app.config.version when the server has it', () => {
  thothCalls.length = 0;
  const app = { ...fakeApp(), config: { version: '2.38.0' } };
  const plugin = createPlugin(app);
  plugin.start({});
  assert.equal(thothCalls[0].options.core.skVersion, '2.38.0');
  plugin.stop();
});

test('telemetry failing to start never stops the plugin starting', () => {
  const app = fakeApp();
  app.getDataDirPath = () => { throw new Error('no data dir'); };
  const plugin = createPlugin(app);
  assert.doesNotThrow(() => plugin.start({}));
  assert.equal(plugin.telemetry, null);
  plugin.stop();
});

test('telemetry fields before the plugin is running: only what the config says', () => {
  assert.deepEqual(telemetryFields({ options: {} }), { apiKeySet: false, customPositionPath: false });
  assert.deepEqual(
    telemetryFields({ options: { apiKey: 'spk_x', positionPath: 'navigation.position' } }),
    { apiKeySet: true, customPositionPath: false }
  );
  assert.equal(telemetryFields({ options: { positionPath: 'navigation.gnss.position' } }).customPositionPath, true);
});

test('telemetry fields once running: settings, GPS time and nav state', () => {
  const settings = { get: () => ({ auto: true, tripVisibility: 'private', offlineBuffer: true, turnBoost: false }) };
  const fields = telemetryFields({
    options: { apiKey: 'spk_x' },
    settings,
    collector: { timeSource: 'gps' },
    sync: { navState: { value: 'sailing', timestamp: null } }
  });
  assert.deepEqual(fields, {
    apiKeySet: true,
    customPositionPath: false,
    autoEnabled: true,
    tripVisibility: 'private',
    offlineBuffer: true,
    turnBoost: false,
    gpsTime: true,
    navState: true
  });
});

test('telemetry fields leave out GPS time until a position has been read', () => {
  const fields = telemetryFields({ options: {}, collector: { timeSource: null }, sync: { navState: null } });
  assert.equal('gpsTime' in fields, false);
  assert.equal(fields.navState, false);
  assert.equal(telemetryFields({ options: {}, collector: { timeSource: 'system' } }).gpsTime, false);
});

test('telemetry fields contain only flat scalars and no identifying values', () => {
  const fields = telemetryFields({ options: { apiKey: 'spk_secret', positionPath: 'navigation.gnss.position' } });
  for (const [k, v] of Object.entries(fields)) {
    assert.ok(['string', 'number', 'boolean'].includes(typeof v), k);
  }
  assert.ok(!JSON.stringify(fields).includes('spk_secret'));
  assert.ok(!JSON.stringify(fields).includes('navigation.gnss'));
});

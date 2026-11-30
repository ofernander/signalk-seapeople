/**
 * Plugin shape test.
 *
 * Verifies the module exports a factory returning a valid SignalK plugin
 * object, and that start() handles a missing API key without throwing. Never
 * touches the network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const createPlugin = require('../plugin/index.js');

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

  // Options index.js, sync.js and collector.js read by name. A rename on one
  // side only would make the setting silently fall back to its default.
  for (const key of [
    'apiKey',
    'trackingMode',
    'saveTrip',
    'tripVisibility',
    'positionPath',
    'interval',
    'minSpeed',
    'stationaryInterval',
    'turnBoost',
    'turnThreshold',
    'offlineBuffer',
    'batchLimit'
  ]) {
    assert.ok(properties[key], `schema is missing "${key}"`);
  }
});

test('start() without an API key reports a plugin error', () => {
  const app = fakeApp();
  const plugin = createPlugin(app);

  assert.doesNotThrow(() => plugin.start({}));
  assert.equal(app.calls.error.length, 1);
});

test('start() treats a whitespace-only API key as missing', () => {
  const app = fakeApp();
  createPlugin(app).start({ apiKey: '   ' });
  assert.equal(app.calls.error.length, 1);
});

test('stop() is safe to call when the plugin was never started', () => {
  const plugin = createPlugin(fakeApp());
  // SignalK calls stop() on shutdown regardless of whether start() succeeded.
  assert.doesNotThrow(() => plugin.stop());
});

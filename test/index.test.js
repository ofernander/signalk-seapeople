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

  // Options index.js, sync.js and collector.js read from the plugin config by
  // name. A rename on one side only would make the setting silently fall back
  // to its default.
  for (const key of ['apiKey', 'positionPath', 'batchLimit']) {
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

test('start() deletes the old usage statistics install ID; a missing file is fine', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seapeople-'));
  const idFile = path.join(dir, 'thoth-install-id');
  fs.writeFileSync(idFile, 'old-id');
  const plugin = createPlugin({ ...fakeApp(), getDataDirPath: () => dir });

  plugin.start({});
  assert.equal(fs.existsSync(idFile), false);
  assert.doesNotThrow(() => plugin.start({}));
  fs.rmSync(dir, { recursive: true, force: true });
});

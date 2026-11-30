/**
 * remoteEntry.js contract tests — runs the browser script in a node:vm with a
 * fake window and fake React, and drives it the way the SignalK Admin UI's
 * loader does (server-admin-ui/src/views/Webapps/dynamicutilities.ts):
 * window[safeId] -> init(shareScope) -> get('./AppPanel') -> factory().default.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const pkg = require('../package.json');

const SOURCE = fs.readFileSync(path.join(__dirname, '../public/remoteEntry.js'), 'utf8');

/** Same rule as the Admin UI's toSafeModuleId(). */
const safeId = (name) => name.replace(/[-@/]/g, '_');

function fakeReact(version) {
  return {
    version,
    createElement: (type, props) => ({ type, props, version })
  };
}

/** Share scope entry in the shape the Admin UI passes to init(). */
function scopeEntry(react) {
  return { get: () => Promise.resolve(() => react), loaded: true, from: 'adminUI', eager: true, shareConfig: {} };
}

function load(windowExtras = {}) {
  const window = { ...windowExtras };
  vm.runInNewContext(SOURCE, { window });
  return window;
}

test('registers the container under the name the Admin UI looks up', () => {
  const window = load();
  const container = window[safeId(pkg.name)];
  assert.equal(typeof container, 'object');
  assert.equal(typeof container.init, 'function');
  assert.equal(typeof container.get, 'function');
});

test('package.json makes SignalK treat it as an embeddable webapp', () => {
  assert.ok(pkg.keywords.includes('signalk-embeddable-webapp'));
});

test('AppPanel renders a full-height iframe of the webapp page with the host React', async () => {
  const container = load()[safeId(pkg.name)];
  await container.init({ react: { '19.1.0': scopeEntry(fakeReact('19.1.0')) } });

  const factory = await container.get('./AppPanel');
  const el = factory().default();
  assert.equal(el.type, 'iframe');
  assert.equal(el.props.src, `/${pkg.name}/`);
  assert.equal(el.props.style.height, 'calc(100vh - 105px)');
  assert.equal(el.version, '19.1.0');
});

test('picks the newest React when the share scope holds several', async () => {
  const container = load()[safeId(pkg.name)];
  await container.init({
    react: { '16.14.0': scopeEntry(fakeReact('16.14.0')), '19.1.0': scopeEntry(fakeReact('19.1.0')) }
  });
  const el = (await container.get('./AppPanel'))().default();
  assert.equal(el.version, '19.1.0');
});

test('falls back to window.__SK_REACT__ when the share scope has no React', async () => {
  const container = load({ __SK_REACT__: fakeReact('19.2.0') })[safeId(pkg.name)];
  await container.init({});
  const el = (await container.get('./AppPanel'))().default();
  assert.equal(el.version, '19.2.0');
});

test('unknown modules, or no React at all, return nothing (Admin UI shows its error)', async () => {
  const container = load()[safeId(pkg.name)];
  await container.init({});
  assert.equal(await container.get('./AppPanel'), undefined);
  assert.equal(await container.get('./AddonPanel'), undefined);
});

test('source carries no React 16 marker the loader would treat as legacy', () => {
  // dynamicutilities.ts scans remoteEntry.js for ("react","16.x.y" to pick a bridge.
  assert.doesNotMatch(SOURCE, /\("react","\d+\.\d+\.\d+"/);
});

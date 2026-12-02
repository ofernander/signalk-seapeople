/**
 * Settings tests — validation and the settings.json store, against a real
 * temp directory.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Settings = require('../plugin/lib/settings');
const { defaults, validate } = Settings;

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seapeople-settings-'));
  const errors = [];
  const app = { debug: () => {}, error: (m) => errors.push(m), getDataDirPath: () => dir };
  return { dir, errors, app, settings: new Settings(app), file: path.join(dir, 'settings.json') };
}

const cleanup = (dir) => fs.rmSync(dir, { recursive: true, force: true });

// --- validate ----------------------------------------------------------------

test('defaults pass their own validation', () => {
  assert.deepEqual(validate(defaults()), { ok: true });
});

test('Auto is off by default', () => {
  assert.equal(defaults().auto, false);
});

test('saved trips are public (everyone) by default', () => {
  assert.equal(defaults().tripVisibility, 'everyone');
});

test('unknown keys are rejected', () => {
  const r = validate({ stationaryInterval: 5 });
  assert.equal(r.ok, false);
  assert.match(r.errors[0], /unknown setting/);
});

test('wrong types are rejected', () => {
  assert.equal(validate({ auto: 'yes' }).ok, false);
  assert.equal(validate({ interval: '60' }).ok, false);
  assert.equal(validate({ interval: NaN }).ok, false);
});

test('out-of-range numbers are rejected', () => {
  assert.equal(validate({ interval: 9 }).ok, false);
  assert.equal(validate({ tripEndDelay: 0 }).ok, false);
  assert.equal(validate({ turnThreshold: 181 }).ok, false);
  assert.equal(validate({ tripStartDelay: 0 }).ok, true, '0 = start immediately');
});

test('trip visibility must be one of the API values', () => {
  assert.equal(validate({ tripVisibility: 'everyone' }).ok, true);
  assert.equal(validate({ tripVisibility: 'public' }).ok, false);
});

test('non-object input is rejected', () => {
  assert.equal(validate(null).ok, false);
  assert.equal(validate([]).ok, false);
});

// --- store -------------------------------------------------------------------

test('missing file loads defaults without an error', () => {
  const { dir, errors, settings } = fresh();
  assert.deepEqual(settings.load(), defaults());
  assert.equal(errors.length, 0);
  cleanup(dir);
});

test('update persists and survives a reload', () => {
  const { dir, app, settings } = fresh();
  settings.load();
  const r = settings.update({ auto: true, interval: 30 });
  assert.equal(r.ok, true);
  assert.equal(r.settings.auto, true);

  const reloaded = new Settings(app);
  reloaded.load();
  assert.equal(reloaded.get().auto, true);
  assert.equal(reloaded.get().interval, 30);
  assert.equal(reloaded.get().minSpeed, defaults().minSpeed);
  cleanup(dir);
});

test('an invalid update changes nothing (all or nothing)', () => {
  const { dir, file, settings } = fresh();
  settings.load();
  const r = settings.update({ auto: true, interval: 1 });
  assert.equal(r.ok, false);
  assert.equal(settings.get().auto, false);
  assert.equal(fs.existsSync(file), false);
  cleanup(dir);
});

test('get() returns a copy', () => {
  const { dir, settings } = fresh();
  settings.load();
  settings.get().auto = true;
  assert.equal(settings.get().auto, false);
  cleanup(dir);
});

test('corrupt file falls back to defaults and logs', () => {
  const { dir, file, errors, settings } = fresh();
  fs.writeFileSync(file, '{ not json');
  assert.deepEqual(settings.load(), defaults());
  assert.equal(errors.length, 1);
  cleanup(dir);
});

test('one invalid stored value falls back alone; the rest are kept', () => {
  const { dir, file, errors, settings } = fresh();
  fs.writeFileSync(file, JSON.stringify({ auto: true, interval: 'fast', removedSetting: 1 }));
  const v = settings.load();
  assert.equal(v.auto, true);
  assert.equal(v.interval, defaults().interval);
  assert.equal('removedSetting' in v, false);
  assert.equal(errors.length, 2);
  cleanup(dir);
});

test('the retired tripDetection setting is gone, and ignored quietly if stored', () => {
  assert.equal('tripDetection' in defaults(), false);
  assert.equal(validate({ tripDetection: 'speed' }).ok, false);
  const { dir, file, errors, settings } = fresh();
  fs.writeFileSync(file, JSON.stringify({ tripDetection: 'state', auto: true }));
  const v = settings.load();
  assert.equal(v.auto, true);
  assert.equal('tripDetection' in v, false);
  assert.equal(errors.length, 0);
  cleanup(dir);
});

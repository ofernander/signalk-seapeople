/**
 * Collector conversion tests.
 *
 * Conversion/validation helpers, plus collect() against a fake app whose
 * getSelfPath returns leaves shaped like signalk-server's full model:
 * { value, $source, timestamp } (packages/server-api/src/fullsignalk.ts).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Collector = require('../plugin/lib/collector');
const { validLatLon, toSog, toCogDegrees, MS_TO_KNOTS, STALE_MS } = Collector;

// --- COG: radians -> degrees true, 0–360 ------------------------------------

test('0 rad is 0°', () => {
  assert.equal(toCogDegrees(0), 0);
});

test('π rad is 180°', () => {
  assert.ok(Math.abs(toCogDegrees(Math.PI) - 180) < 1e-9);
});

test('negative radians wrap into 0–360', () => {
  assert.ok(Math.abs(toCogDegrees(-Math.PI / 2) - 270) < 1e-9);
});

test('2π rad wraps to 0°, never 360', () => {
  assert.ok(toCogDegrees(2 * Math.PI) < 1e-9);
});

test('missing or non-numeric COG is null', () => {
  assert.equal(toCogDegrees(null), null);
  assert.equal(toCogDegrees(undefined), null);
  assert.equal(toCogDegrees(NaN), null);
  assert.equal(toCogDegrees('1'), null);
});

// --- SOG: m/s passes through, out of API range is dropped --------------------

test('SOG in m/s passes through unchanged', () => {
  assert.equal(toSog(2.5), 2.5);
  assert.equal(toSog(0), 0);
  assert.equal(toSog(100), 100);
});

test('SOG outside 0–100 m/s is omitted', () => {
  assert.equal(toSog(-0.1), null);
  assert.equal(toSog(100.1), null);
  assert.equal(toSog(null), null);
  assert.equal(toSog(Infinity), null);
});

test('knots constant: 1 m/s ≈ 1.94384 kt', () => {
  assert.equal(MS_TO_KNOTS, 1.94384);
});

// --- Position validation ------------------------------------------------------

test('valid lat/lon pass', () => {
  assert.equal(validLatLon(0, 0), true);
  assert.equal(validLatLon(-90, 180), true);
  assert.equal(validLatLon(90, -180), true);
});

test('out-of-range or missing lat/lon fail', () => {
  assert.equal(validLatLon(90.1, 0), false);
  assert.equal(validLatLon(0, -180.1), false);
  assert.equal(validLatLon(undefined, 0), false);
  assert.equal(validLatLon(0, NaN), false);
});

// --- navigation.state ----------------------------------------------------------

const { toNavState, classifyNavState } = require('../plugin/lib/collector');

test('navigation.state leaf object gives value and timestamp in ms', () => {
  assert.deepEqual(
    toNavState({ value: 'sailing', timestamp: '2026-12-02T10:00:00.000Z', $source: 'autostate' }),
    { value: 'sailing', timestamp: Date.parse('2026-12-02T10:00:00.000Z') }
  );
});

test('a bare navigation.state string has no timestamp', () => {
  assert.deepEqual(toNavState('moored'), { value: 'moored', timestamp: null });
});

test('missing, empty or unparseable navigation.state', () => {
  assert.equal(toNavState(null), null);
  assert.equal(toNavState(undefined), null);
  assert.equal(toNavState({ value: '' }), null);
  assert.equal(toNavState({ value: 5 }), null);
  assert.deepEqual(toNavState({ value: 'anchored', timestamp: 'garbage' }), { value: 'anchored', timestamp: null });
});

test('sailing, motoring and working states count as under way', () => {
  for (const v of ['sailing', 'motoring', 'fishing', 'towing < 200m', 'pilotage', 'restricted manouverability']) {
    assert.equal(classifyNavState(v), 'underway', v);
  }
});

test('anchored, moored, not-under-way and aground count as stopped', () => {
  for (const v of ['anchored', 'moored', 'not-under-way', 'aground']) {
    assert.equal(classifyNavState(v), 'stopped', v);
  }
});

test('not under command, ais-sart and unknown values are neutral', () => {
  for (const v of ['not under command', 'ais-sart', 'not defined (example)', 'drifting']) {
    assert.equal(classifyNavState(v), 'neutral', v);
  }
});

// --- collect(): GPS time and a stopped feed ------------------------------------

const POS = { latitude: 10, longitude: 20 };
const SYSTEM_MS = Date.parse('2026-12-02T10:00:00.000Z');

/** Collector over a fake app; set leaves[path] and advance clock.now. */
function makeCollector() {
  const clock = { now: SYSTEM_MS };
  const leaves = {
    'navigation.position': { value: POS, $source: 'gps.GP', timestamp: '2026-12-02T09:58:00.000Z' }
  };
  const app = { debug: () => {}, getSelfPath: (p) => leaves[p] };
  const c = new Collector(app, {}, { now: () => clock.now });
  /** Advance time; the position leaf gets a new timestamp unless frozen. */
  const tick = (ms, { freeze = false } = {}) => {
    clock.now += ms;
    if (!freeze) leaves['navigation.position'] = { ...leaves['navigation.position'], timestamp: new Date(clock.now).toISOString() };
  };
  return { c, clock, leaves, tick };
}

test('points are stamped with GPS time while navigation.datetime advances', () => {
  const { c, leaves, tick } = makeCollector();
  leaves['navigation.datetime'] = { value: '2026-12-02T09:58:00Z', timestamp: 'x' };
  assert.equal(c.collect().t, '2026-12-02T09:58:00.000Z');
  tick(5000);
  leaves['navigation.datetime'] = { value: '2026-12-02T09:58:05Z', timestamp: 'y' };
  assert.equal(c.collect().t, '2026-12-02T09:58:05.000Z');
});

test('without navigation.datetime, points use the system clock', () => {
  const { c } = makeCollector();
  assert.equal(c.collect().t, new Date(SYSTEM_MS).toISOString());
});

test('an unparseable navigation.datetime falls back to the system clock', () => {
  const { c, leaves } = makeCollector();
  leaves['navigation.datetime'] = { value: 'not a time', timestamp: 'x' };
  assert.equal(c.collect().t, new Date(SYSTEM_MS).toISOString());
});

test('a position that stops updating pauses readings; a fresh fix resumes them', () => {
  const { c, tick } = makeCollector();
  assert.ok(c.collect());
  tick(STALE_MS - 1000, { freeze: true });
  assert.ok(c.collect(), 'still inside the stale window');
  tick(1000, { freeze: true });
  assert.equal(c.collect(), null, 'feed stopped');
  tick(60_000, { freeze: true });
  assert.equal(c.collect(), null);
  tick(5000);
  assert.ok(c.collect(), 'fresh fix');
});

test('GPS time that stops advancing while the position updates falls back to the system clock', () => {
  const { c, clock, leaves, tick } = makeCollector();
  leaves['navigation.datetime'] = { value: '2026-12-02T09:58:00Z', timestamp: 'x' };
  assert.equal(c.collect().t, '2026-12-02T09:58:00.000Z');
  tick(STALE_MS);
  assert.equal(c.collect().t, new Date(clock.now).toISOString());
});

test('a bare position value without a timestamp is never treated as stale', () => {
  const { c, clock, leaves } = makeCollector();
  leaves['navigation.position'] = POS;
  assert.ok(c.collect());
  clock.now += 10 * STALE_MS;
  assert.ok(c.collect());
});

test('an invalid or missing position gives no reading', () => {
  const { c, leaves } = makeCollector();
  leaves['navigation.position'] = { value: null, timestamp: 'x' };
  assert.equal(c.collect(), null);
  delete leaves['navigation.position'];
  assert.equal(c.collect(), null);
});

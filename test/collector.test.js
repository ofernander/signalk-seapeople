/**
 * Collector conversion tests.
 *
 * Only the pure conversion/validation helpers are tested. getValue()/collect()
 * depend on the exact return shape of app.getSelfPath(); a fake would only
 * assert our assumption about it (same reasoning as signalk-web-tracker).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { validLatLon, toSog, toCogDegrees, MS_TO_KNOTS } = require('../plugin/lib/collector');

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

const test = require('node:test');
const assert = require('node:assert/strict');
const { angularDiffDegrees } = require('../plugin/lib/distance');

test('same bearing is 0°', () => {
  assert.equal(angularDiffDegrees(90, 90), 0);
});

test('359° and 1° are 2° apart across north', () => {
  assert.equal(angularDiffDegrees(359, 1), 2);
  assert.equal(angularDiffDegrees(1, 359), 2);
});

test('opposite bearings are 180° apart', () => {
  assert.equal(angularDiffDegrees(0, 180), 180);
  assert.equal(angularDiffDegrees(270, 90), 180);
});

test('result never exceeds 180°', () => {
  assert.equal(angularDiffDegrees(10, 300), 70);
});

// --- haversineMeters ---------------------------------------------------------

const { haversineMeters, METERS_PER_NM } = require('../plugin/lib/distance');

test('same point is 0 m', () => {
  assert.equal(haversineMeters(10, 20, 10, 20), 0);
});

test('one minute of latitude is about one nautical mile', () => {
  const m = haversineMeters(0, 0, 1 / 60, 0);
  assert.ok(Math.abs(m - METERS_PER_NM) < 5, `got ${m}`);
});

// --- bearingDegrees ----------------------------------------------------------

const { bearingDegrees } = require('../plugin/lib/distance');
const near = (a, b) => Math.abs(a - b) < 1e-9;

test('bearing: due north, east, south and west', () => {
  assert.ok(near(bearingDegrees(0, 0, 1, 0), 0));
  assert.ok(near(bearingDegrees(0, 0, 0, 1), 90));
  assert.ok(near(bearingDegrees(0, 0, -1, 0), 180));
  assert.ok(near(bearingDegrees(0, 0, 0, -1), 270));
});

test('bearing: just west of north wraps to under 360, never negative', () => {
  const b = bearingDegrees(0, 0, 1, -0.001);
  assert.ok(b > 359.9 && b < 360, `got ${b}`);
});

test('bearing: east across the antimeridian is 90, not 270', () => {
  assert.ok(near(bearingDegrees(0, 179.5, 0, -179.5), 90));
});

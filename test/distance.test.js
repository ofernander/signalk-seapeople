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

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isQuiet, nextAllowed, nextIstTime, istDate } from '../src/time.js';
import { ist } from './helpers.js';

const quiet = { start: '20:00', end: '08:00' };

test('a reminder due at 10 PM IST goes out at 8 AM the next day', () => {
  assert.equal(nextAllowed(ist('2026-12-14', '22:00'), quiet), ist('2026-12-15', '08:00'));
});

test('early morning is pushed to 8 AM the same day', () => {
  assert.equal(nextAllowed(ist('2026-12-15', '03:30'), quiet), ist('2026-12-15', '08:00'));
});

test('the edges: 8:00 PM is quiet, 8:00 AM is allowed, 7:59 PM is allowed', () => {
  assert.equal(isQuiet(ist('2026-12-14', '20:00'), quiet), true);
  assert.equal(isQuiet(ist('2026-12-14', '08:00'), quiet), false);
  assert.equal(isQuiet(ist('2026-12-14', '19:59'), quiet), false);
});

test('daytime is never moved', () => {
  const t = ist('2026-12-14', '13:15');
  assert.equal(nextAllowed(t, quiet), t);
});

test('a quiet window inside one day also works (e.g. 1 PM to 2 PM)', () => {
  const lunch = { start: '13:00', end: '14:00' };
  assert.equal(nextAllowed(ist('2026-12-14', '13:30'), lunch), ist('2026-12-14', '14:00'));
  assert.equal(isQuiet(ist('2026-12-14', '12:59'), lunch), false);
});

test('results do not depend on the server time zone', () => {
  // The code only uses UTC milliseconds plus the fixed IST offset; check a
  // moment that is "daytime" in New York but night in India.
  const nightInIndia = Date.parse('2026-12-14T12:00:00-05:00'); // 10:30 PM IST
  assert.equal(isQuiet(nightInIndia, quiet), true);
  assert.equal(nextAllowed(nightInIndia, quiet), ist('2026-12-15', '08:00'));
  assert.equal(istDate(nightInIndia), '2026-12-14');
});

test('nextIstTime finds the next 6 PM IST', () => {
  assert.equal(nextIstTime(ist('2026-12-14', '17:00'), '18:00'), ist('2026-12-14', '18:00'));
  assert.equal(nextIstTime(ist('2026-12-14', '18:00'), '18:00'), ist('2026-12-15', '18:00'));
});

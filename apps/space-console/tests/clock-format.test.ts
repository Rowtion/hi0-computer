import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatCompactElapsedClock,
  formatCompactElapsedClockMs,
} from '../src/lib/clock-format';
import { formatCompactElapsedClock as reexportedFormatCompactElapsedClock } from '../src/managed-agent/spirit-orb-geometry';

test('formatCompactElapsedClock formats zero, negative, sub-minute, multi-minute, and fractional seconds', () => {
  assert.equal(formatCompactElapsedClock(0), '0:00');
  assert.equal(formatCompactElapsedClock(-1), '0:00');
  assert.equal(formatCompactElapsedClock(-125.7), '0:00');
  assert.equal(formatCompactElapsedClock(0.9), '0:00');
  assert.equal(formatCompactElapsedClock(2), '0:02');
  assert.equal(formatCompactElapsedClock(9.99), '0:09');
  assert.equal(formatCompactElapsedClock(59), '0:59');
  assert.equal(formatCompactElapsedClock(59.9), '0:59');
  assert.equal(formatCompactElapsedClock(60), '1:00');
  assert.equal(formatCompactElapsedClock(65), '1:05');
  assert.equal(formatCompactElapsedClock(65.8), '1:05');
  assert.equal(formatCompactElapsedClock(600), '10:00');
  assert.equal(formatCompactElapsedClock(3661.4), '61:01');
});

test('formatCompactElapsedClockMs formats zero, negative, sub-minute, multi-minute, and fractional milliseconds', () => {
  assert.equal(formatCompactElapsedClockMs(0), '0:00');
  assert.equal(formatCompactElapsedClockMs(-1), '0:00');
  assert.equal(formatCompactElapsedClockMs(-5432.1), '0:00');
  assert.equal(formatCompactElapsedClockMs(999), '0:00');
  assert.equal(formatCompactElapsedClockMs(999.9), '0:00');
  assert.equal(formatCompactElapsedClockMs(1000), '0:01');
  assert.equal(formatCompactElapsedClockMs(2500.5), '0:02');
  assert.equal(formatCompactElapsedClockMs(59_999), '0:59');
  assert.equal(formatCompactElapsedClockMs(60_000), '1:00');
  assert.equal(formatCompactElapsedClockMs(65_432.9), '1:05');
  assert.equal(formatCompactElapsedClockMs(3_661_999), '61:01');
});

test('spirit-orb-geometry re-exports formatCompactElapsedClock from lib/clock-format', () => {
  assert.equal(reexportedFormatCompactElapsedClock, formatCompactElapsedClock);
});

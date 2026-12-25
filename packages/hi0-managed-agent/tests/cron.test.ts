import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeNextCronRunAt,
  isValidIanaTimezone,
  normalizeTimezone,
  parseCronExpression,
} from '../src/cron.js';

test('parseCronExpression parses standard 5-field expressions, macros, steps, ranges, and day-of-week 7', () => {
  const weekdays8 = parseCronExpression('0 8 * * 1-5');
  assert.deepEqual([...weekdays8.minutes.values], [0]);
  assert.deepEqual([...weekdays8.hours.values], [8]);
  assert.deepEqual([...weekdays8.daysOfWeek.values].sort((a, b) => a - b), [1, 2, 3, 4, 5]);

  const sunday7 = parseCronExpression('15 10 * * 7');
  assert.equal(sunday7.daysOfWeek.values.has(0), true);
  assert.equal(sunday7.daysOfWeek.values.has(7), false);

  const every15 = parseCronExpression('*/15 * * * *');
  assert.deepEqual([...every15.minutes.values].sort((a, b) => a - b), [0, 15, 30, 45]);

  const hourly = parseCronExpression('@hourly');
  assert.deepEqual([...hourly.minutes.values], [0]);
  assert.equal(hourly.hours.values.size, 24);

  const daily = parseCronExpression('@daily');
  assert.deepEqual([...daily.minutes.values], [0]);
  assert.deepEqual([...daily.hours.values], [0]);

  assert.throws(() => parseCronExpression('0 8 * *'), /5 fields/i);
  assert.throws(() => parseCronExpression('60 * * * *'), /out of range/i);
  assert.throws(() => parseCronExpression('*/0 * * * *'), /must be positive/i);
});

test('computeNextCronRunAt respects weekdays and IANA timezones', () => {
  // Friday 2026-01-02 08:00:00 UTC -> next weekday 08:00 UTC is Monday 2026-01-05 08:00:00 UTC
  const fri8amUtc = Date.UTC(2026, 0, 2, 8, 0, 0);
  const nextWeekdayUtc = computeNextCronRunAt('0 8 * * 1-5', 'UTC', fri8amUtc);
  assert.equal(nextWeekdayUtc, Date.UTC(2026, 0, 5, 8, 0, 0));

  // Asia/Shanghai (UTC+8): 2026-01-05 00:30 UTC is 08:30 CST, so next 08:00 CST is 2026-01-06 00:00 UTC
  const mon830Cst = Date.UTC(2026, 0, 5, 0, 30, 0);
  const nextShanghai = computeNextCronRunAt('0 8 * * 1-5', 'Asia/Shanghai', mon830Cst);
  assert.equal(nextShanghai, Date.UTC(2026, 0, 6, 0, 0, 0));
});

test('computeNextCronRunAt handles DST transitions safely in America/New_York', () => {
  // US DST spring-forward in 2026 is Sunday March 8 at 02:00 EST -> 03:00 EDT.
  // A 02:30 daily schedule does not exist on March 8, so it should land on March 9 at 02:30 EDT (06:30 UTC).
  const beforeSpringForward = Date.UTC(2026, 2, 8, 6, 0, 0); // 2026-03-08 01:00 EST
  const nextAfterSpring = computeNextCronRunAt(
    '30 2 * * *',
    'America/New_York',
    beforeSpringForward,
  );
  assert.equal(nextAfterSpring, Date.UTC(2026, 2, 9, 6, 30, 0));

  // Verify 08:00 on March 8 is 08:00 EDT (12:00 UTC)
  const next8amDst = computeNextCronRunAt('0 8 * * *', 'America/New_York', beforeSpringForward);
  assert.equal(next8amDst, Date.UTC(2026, 2, 8, 12, 0, 0));
});

test('timezone validation rejects unknown IANA zones', () => {
  assert.equal(isValidIanaTimezone('UTC'), true);
  assert.equal(isValidIanaTimezone('America/Los_Angeles'), true);
  assert.equal(isValidIanaTimezone('Mars/Olympus_Mons'), false);
  assert.equal(normalizeTimezone(undefined), 'UTC');
  assert.throws(() => normalizeTimezone('Invalid/Zone_Name'), /invalid iana timezone/i);
});

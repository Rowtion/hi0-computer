import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider, setLocale, t } from '../src/i18n';
import {
  buildCronFromVisual,
  computeNextCronRuns,
  formatRecurrenceSummary,
  formatScheduleRuleChip,
  formatTimezoneDisplayLabel,
  getDefaultTimezone,
  getShortTimezoneLabel,
  getSupportedTimezoneOptions,
  isValidCronExpression,
  isValidTimezone,
  parseCronToVisual,
} from '../src/native-apps/schedule-recurrence';

(globalThis as { React?: unknown }).React = React;

const stubLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  if (/\\.svg(\\?.*)?$/i.test(url) || url.includes('?raw')) {
    return { format: 'module', shortCircuit: true, source: 'export default "";' };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(stubLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

test('visual recurrence builder converts hourly, daily, weekly, and monthly schedules to 5-field cron and round-trips cleanly', () => {
  const cases = [
    {
      state: { frequency: 'hourly' as const, minute: 0, time: '08:00', weekdays: [1, 2, 3, 4, 5], dayOfMonth: 1 },
      expectedCron: '0 * * * *',
    },
    {
      state: { frequency: 'hourly' as const, minute: 15, time: '08:15', weekdays: [1, 2, 3, 4, 5], dayOfMonth: 1 },
      expectedCron: '15 * * * *',
    },
    {
      state: { frequency: 'daily' as const, minute: 0, time: '23:00', weekdays: [1, 2, 3, 4, 5], dayOfMonth: 1 },
      expectedCron: '0 23 * * *',
    },
    {
      state: { frequency: 'weekly' as const, minute: 0, time: '08:00', weekdays: [1, 2, 3, 4, 5], dayOfMonth: 1 },
      expectedCron: '0 8 * * 1-5',
    },
    {
      state: { frequency: 'weekly' as const, minute: 30, time: '09:30', weekdays: [1, 3, 5], dayOfMonth: 1 },
      expectedCron: '30 9 * * 1,3,5',
    },
    {
      state: { frequency: 'monthly' as const, minute: 0, time: '09:00', weekdays: [1, 2, 3, 4, 5], dayOfMonth: 15 },
      expectedCron: '0 9 15 * *',
    },
  ];

  for (const c of cases) {
    const cron = buildCronFromVisual(c.state);
    assert.equal(cron, c.expectedCron);
    assert.equal(isValidCronExpression(cron), true);
    const parsed = parseCronToVisual(cron);
    assert.ok(parsed, `Expected ${cron} to parse back into visual state`);
    assert.equal(parsed.frequency, c.state.frequency);
    if (c.state.frequency === 'hourly') {
      assert.equal(parsed.minute, c.state.minute);
    } else {
      assert.equal(parsed.time, c.state.time);
    }
    if (c.state.frequency === 'weekly') {
      assert.deepEqual(parsed.weekdays, c.state.weekdays);
    }
    if (c.state.frequency === 'monthly') {
      assert.equal(parsed.dayOfMonth, c.state.dayOfMonth);
    }
  }
});

test('non-standard custom 5-field expressions remain valid but return null from parseCronToVisual so they open in Advanced', () => {
  assert.equal(isValidCronExpression('*/15 * * * *'), true);
  assert.equal(parseCronToVisual('*/15 * * * *'), null);
  assert.equal(isValidCronExpression('0 9,17 * * 1-5'), true);
  assert.equal(parseCronToVisual('0 9,17 * * 1-5'), null);
  assert.equal(isValidCronExpression('not a cron'), false);
  assert.equal(parseCronToVisual('not a cron'), null);
});

test('computeNextCronRuns computes the next three run times in the requested timezone and rejects invalid inputs', () => {
  // Friday Dec 26, 2026 at 17:00 UTC = 09:00 America/Los_Angeles (PST, UTC-8)
  const afterMs = Date.UTC(2026, 11, 26, 17, 0, 0);
  const runs = computeNextCronRuns('0 8 * * 1-5', 'America/Los_Angeles', 3, afterMs);
  assert.equal(runs.length, 3);
  // Next weekdays at 08:00 PST (16:00 UTC): Mon Dec 28, Tue Dec 29, Wed Dec 30
  assert.equal(runs[0], Date.UTC(2026, 11, 28, 16, 0, 0));
  assert.equal(runs[1], Date.UTC(2026, 11, 29, 16, 0, 0));
  assert.equal(runs[2], Date.UTC(2026, 11, 30, 16, 0, 0));

  // Custom non-standard expression still computes next 3 runs
  const customRuns = computeNextCronRuns('*/15 * * * *', 'UTC', 3, Date.UTC(2026, 11, 26, 10, 0, 0));
  assert.deepEqual(customRuns, [
    Date.UTC(2026, 11, 26, 10, 15, 0),
    Date.UTC(2026, 11, 26, 10, 30, 0),
    Date.UTC(2026, 11, 26, 10, 45, 0),
  ]);

  // Invalid timezone or expression returns empty array
  assert.deepEqual(computeNextCronRuns('0 8 * * 1-5', 'Mars/Olympus', 3, afterMs), []);
  assert.deepEqual(computeNextCronRuns('bad cron', 'UTC', 3, afterMs), []);
});

test('timezone helpers validate timezones, format UTC offset labels, and default to a valid timezone', () => {
  assert.equal(isValidTimezone('UTC'), true);
  assert.equal(isValidTimezone('America/Los_Angeles'), true);
  assert.equal(isValidTimezone('Asia/Tokyo'), true);
  assert.equal(isValidTimezone(''), false);
  assert.equal(isValidTimezone('Mars/Olympus'), false);
  assert.equal(isValidTimezone(getDefaultTimezone()), true);

  assert.equal(getShortTimezoneLabel('America/Los_Angeles'), 'Los Angeles');
  assert.equal(getShortTimezoneLabel('UTC'), 'UTC');

  const options = getSupportedTimezoneOptions();
  assert.ok(options.length >= 15);
  assert.ok(options.some((o) => o.id === 'UTC' && o.displayLabel.includes('UTC')));
  assert.match(formatTimezoneDisplayLabel('Asia/Tokyo'), /^Asia\/Tokyo \(UTC\+9\)$/);
});

test('formatRecurrenceSummary and formatScheduleRuleChip produce plain-language copy with no raw cron syntax', async () => {
  await setLocale('en', { persist: false });

  const weekdaysChip = formatScheduleRuleChip('cron', '0 8 * * 1-5', 'America/Los_Angeles', 'en', t);
  assert.match(weekdaysChip, /Weekdays at 8:00 AM · Los Angeles/);
  assert.doesNotMatch(weekdaysChip, /\*/);

  const mondayChip = formatScheduleRuleChip('cron', '0 9 * * 1', 'America/New_York', 'en', t);
  assert.match(mondayChip, /Every Monday at 9:00 AM · New York/);

  const dailyChip = formatScheduleRuleChip('cron', '0 23 * * *', 'UTC', 'en', t);
  assert.match(dailyChip, /Daily at 11:00 PM · UTC/);

  const hourlySummary = formatRecurrenceSummary('0 * * * *', 'en', t);
  assert.equal(hourlySummary, 'Every hour');

  const customChip = formatScheduleRuleChip('cron', '*/15 * * * *', 'UTC', 'en', t);
  assert.equal(customChip, 'Custom schedule · UTC');
  assert.doesNotMatch(customChip, /\*/);
});

test('all activity.queue.* strings in en/apps.json use plain language with no mentions of cron, IANA, or coalesce', () => {
  const enApps = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/en/apps.json'), 'utf8'),
  ) as Record<string, string>;

  const queueEntries = Object.entries(enApps).filter(([key]) => key.startsWith('activity.queue.'));
  assert.ok(queueEntries.length > 0, 'Expected activity.queue.* keys in en/apps.json');

  for (const [key, value] of queueEntries) {
    assert.doesNotMatch(
      value,
      /\b(?:cron|iana|coalesce)\b/i,
      `activity.queue key "${key}" must not contain jargon: "${value}"`,
    );
  }
});

test('ManagedQueueScheduleView formats raw queue/task errors via formatUserError and TechnicalDetailsDisclosure', async () => {
  await setLocale('en', { persist: false });

  const { ManagedQueueScheduleView } = await import('../src/native-apps/ManagedQueueScheduleView');

  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ManagedQueueScheduleView, {
        queuedTasks: [
          {
            id: 'task-1',
            title: 'Sync invoices',
            prompt: 'Sync all invoices',
            priority: 'HIGH',
            status: 'failed',
            queuedAt: Date.UTC(2026, 11, 25, 10, 0, 0),
            scheduledFor: null,
            startedAt: null,
            completedAt: null,
            sessionId: null,
            scheduleId: null,
            error: 'HTTP 504 Gateway Timeout from upstream worker',
            createdAt: Date.UTC(2026, 11, 25, 10, 0, 0),
            updatedAt: Date.UTC(2026, 11, 25, 10, 5, 0),
          },
        ],
        schedules: [
          {
            id: 'sched-1',
            title: 'Morning inbox digest',
            prompt: 'Summarize unread priority threads',
            priority: 'MEDIUM',
            scheduleType: 'cron',
            scheduledFor: null,
            cronExpression: '0 8 * * 1-5',
            timezone: 'America/Los_Angeles',
            misfirePolicy: 'coalesce',
            status: 'active',
            nextRunAt: Date.UTC(2026, 11, 28, 16, 0, 0),
            lastRunAt: null,
            runCount: 4,
            sessionId: null,
            lastQueuedTaskId: null,
            lastSessionId: null,
            createdAt: Date.UTC(2026, 11, 20, 10, 0, 0),
            updatedAt: Date.UTC(2026, 11, 20, 10, 0, 0),
          },
        ],
        blockedByHumanLock: false,
        lastError: 'ECONNREFUSED 127.0.0.1:1108 /api/managed/schedules',
        onRefresh: async () => undefined,
        onEnqueueTask: async () => null,
        onUpdateQueuedTask: async () => null,
        onDeleteQueuedTask: async () => true,
        onCreateSchedule: async () => null,
        onUpdateSchedule: async () => null,
        onDeleteSchedule: async () => true,
      }),
    ),
  );

  // Header action button for guided drawer
  assert.match(html, /data-testid="new-schedule-btn"/);
  assert.match(html, /New schedule/);

  // Top error banner uses plain-language copy and hides raw string in collapsed TechnicalDetailsDisclosure
  assert.match(html, /Couldn’t reach Hi0 Computer/);
  assert.match(html, /Technical details/);
  assert.doesNotMatch(html, /ECONNREFUSED 127\.0\.0\.1:1108/);

  // Failed task card uses plain-language copy and hides raw HTTP 504 string in collapsed TechnicalDetailsDisclosure
  assert.match(html, /took too long/);
  assert.doesNotMatch(html, /HTTP 504 Gateway Timeout from upstream worker/);
});

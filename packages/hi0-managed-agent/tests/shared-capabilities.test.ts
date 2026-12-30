import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  createCoreSharedCapabilities,
  evaluateMathExpression,
  evaluateSafeCalculation,
  executeQuickNotesAction,
  formatCurrentLocalTimeInfo,
  parseTimerScheduleInput,
  readQuickNotes,
  resolveTimezoneName,
  SharedCapabilityRegistry,
} from '../src/index.js';

describe('SharedCapabilityRegistry (Single Source of Truth for Voice + Text)', () => {
  it('projects tools cleanly to live_voice and text_worker according to exposure', async () => {
    const reg = new SharedCapabilityRegistry();
    reg.registerMany([
      {
        name: 'shared_echo',
        description: 'Echoes on both surfaces.',
        parameters: {
          type: 'object',
          properties: { msg: { type: 'string' } },
          required: ['msg'],
        },
        exposure: 'both',
        idempotent: true,
        writes: false,
        execute: (args, ctx) => ({ ok: true, surface: ctx.surface, msg: args.msg }),
      },
      {
        name: 'voice_only_ping',
        description: 'Only for voice.',
        parameters: { type: 'object', properties: {} },
        exposure: 'voice_only',
        execute: () => ({ ok: true, only: 'voice' }),
      },
      {
        name: 'worker_only_task',
        description: 'Only for text/worker.',
        parameters: { type: 'object', properties: {} },
        exposure: 'worker_only',
        execute: () => ({ ok: true, only: 'worker' }),
      },
    ]);

    const liveSpecs = reg.toLiveFunctionSpecs();
    const fxTools = reg.toFxHostTools();

    assert.deepEqual(
      liveSpecs.map((s) => s.name),
      ['shared_echo', 'voice_only_ping'],
    );
    assert.deepEqual(
      fxTools.map((t) => t.name),
      ['shared_echo', 'worker_only_task'],
    );

    const liveRes = await reg.execute('shared_echo', { msg: 'hello' }, {
      surface: 'live_voice',
      sessionId: 'sess_voice_1',
    });
    assert.deepEqual(liveRes, { ok: true, surface: 'live_voice', msg: 'hello' });

    const fxEcho = fxTools.find((t) => t.name === 'shared_echo')!;
    assert.equal(fxEcho.idempotent, true);
    assert.equal(fxEcho.writes, false);
    const fxRes = await fxEcho.execute(
      { msg: 'world' },
      {
        signal: new AbortController().signal,
        executionId: 'exec_1',
        sessionId: 'fx_1',
        context: { hi0SessionId: 'sess_text_1' },
      },
    );
    assert.deepEqual(fxRes, { ok: true, surface: 'text_worker', msg: 'world' });
  });

  it('supports local and world city/IANA timezones in formatCurrentLocalTimeInfo', () => {
    const fixed = new Date('2026-12-21T16:30:05.000Z');
    assert.equal(resolveTimezoneName('Tokyo'), 'Asia/Tokyo');
    assert.equal(resolveTimezoneName('纽约'), 'America/New_York');
    assert.equal(resolveTimezoneName('Mars/Olympus'), null);

    const tokyo = formatCurrentLocalTimeInfo(fixed, '东京');
    assert.equal(tokyo.timezone, 'Asia/Tokyo');
    assert.equal(tokyo.date, '2026-12-22');
    assert.equal(tokyo.time, '01:30:05');
    assert.equal(tokyo.utcOffset, 'UTC+09:00');
    assert.equal(tokyo.weekday, 'Tuesday');

    const ny = formatCurrentLocalTimeInfo(fixed, 'America/New_York');
    assert.equal(ny.timezone, 'America/New_York');
    assert.equal(ny.date, '2026-12-21');
    assert.equal(ny.time, '11:30:05');
    assert.equal(ny.utcOffset, 'UTC-05:00');
  });

  it('evaluates math expressions, date offsets, days-between, and unit conversions safely', () => {
    assert.equal(evaluateMathExpression('3847 * 19.6 * 0.85'), 64091.02);
    assert.equal(evaluateMathExpression('sqrt(144) + 2^3 - 15% * 200'), -10);
    assert.equal(evaluateMathExpression('1,200 × (1 + 5%)'), 1260);
    assert.equal(evaluateMathExpression('10 % 3'), 1);

    // Must reject unsafe identifiers / code injection attempts
    assert.throws(() => evaluateMathExpression('process.exit(1)'));
    assert.throws(() => evaluateMathExpression('constructor()'));

    const dateRes = evaluateSafeCalculation({
      baseDate: '2026-12-22',
      dateOffsetDays: 90,
    });
    assert.equal(dateRes.ok, true);
    assert.equal(dateRes.resultDate, '2027-03-22');
    assert.equal(dateRes.weekday, 'Monday');

    const diffRes = evaluateSafeCalculation({
      fromDate: '2026-12-22',
      toDate: '2027-01-01',
    });
    assert.equal(diffRes.ok, true);
    assert.equal(diffRes.days, 10);

    const tempRes = evaluateSafeCalculation({ value: 98.6, fromUnit: 'F', toUnit: 'C' });
    assert.equal(tempRes.ok, true);
    assert.equal(tempRes.result, 37);

    const massRes = evaluateSafeCalculation({ value: 10, fromUnit: 'kg', toUnit: '斤' });
    assert.equal(massRes.ok, true);
    assert.equal(massRes.result, 20);
  });

  it('parses timer durations and HH:MM local schedules', () => {
    const baseMs = new Date(2026, 11, 22, 10, 0, 0).getTime();
    const dur = parseTimerScheduleInput({ durationSeconds: 300 }, baseMs);
    assert.equal(dur.ok, true);
    if (dur.ok) {
      assert.equal(dur.durationSeconds, 300);
      assert.equal(dur.fireAtMs, baseMs + 300_000);
    }

    const laterToday = parseTimerScheduleInput({ fireAt: '10:15' }, baseMs);
    assert.equal(laterToday.ok, true);
    if (laterToday.ok) {
      assert.equal(laterToday.durationSeconds, 900);
    }

    // Earlier clock time rolls over cleanly to next day
    const tomorrow = parseTimerScheduleInput({ fireAt: '09:00' }, baseMs);
    assert.equal(tomorrow.ok, true);
    if (tomorrow.ok) {
      assert.equal(tomorrow.durationSeconds, 23 * 3600);
    }
  });

  it('persists scratchpad notes and todos atomically in .hi0/NOTES.md', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-notes-'));
    try {
      const add1 = executeQuickNotesAction(dir, { action: 'add', text: '买咖啡豆' });
      assert.equal(add1.ok, true);
      assert.equal(add1.added, true);

      const add2 = executeQuickNotesAction(dir, { action: 'add', text: '发周报' });
      assert.equal(add2.ok, true);
      assert.equal(add2.total, 2);

      const done = executeQuickNotesAction(dir, { action: 'complete', text: '咖啡豆' });
      assert.equal(done.ok, true);
      assert.equal(done.matchedCount, 1);

      const readBack = readQuickNotes(dir);
      assert.equal(readBack.length, 2);
      assert.equal(readBack[0]?.done, true);
      assert.equal(readBack[1]?.done, false);

      const cleared = executeQuickNotesAction(dir, { action: 'clear_completed' });
      assert.equal(cleared.ok, true);
      assert.equal(cleared.removedCount, 1);
      assert.equal(readQuickNotes(dir).length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('createCoreSharedCapabilities exposes the exact same toolset to both voice and text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-core-reg-'));
    try {
      const reg = createCoreSharedCapabilities({
        getWorkspaceDir: () => dir,
        quickWebSearch: ({ query }) => ({ ok: true, query, answer: 'Sunny 20C' }),
        timerAndReminder: ({ action }) => ({ ok: true, action }),
        stageControl: ({ action }) => ({ ok: true, action }),
        clipboard: ({ action }) => ({ ok: true, action, text: 'copied' }),
        recallHistory: () => [],
        rememberPreference: ({ action, fact }) => ({ ok: true, action, fact }),
      });

      const voiceNames = reg.toLiveFunctionSpecs().map((t) => t.name).sort();
      const textNames = reg.toFxHostTools().map((t) => t.name).sort();
      assert.deepEqual(voiceNames, textNames);
      assert.deepEqual(voiceNames, [
        'calculate',
        'clipboard',
        'get_current_time',
        'notes_and_todos',
        'quick_web_search',
        'recall_history',
        'remember_preference',
        'stage_control',
        'timer_and_reminder',
      ]);

      const calc = await reg.execute(
        'calculate',
        { expression: '12 * 12' },
        { surface: 'live_voice', sessionId: 's1' },
      );
      assert.equal(calc.ok, true);
      assert.equal(calc.result, 144);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns capability_aborted immediately when ctx.signal is already aborted without invoking handler', async () => {
    let called = false;
    const reg = new SharedCapabilityRegistry();
    reg.register({
      name: 'abort_guard_test',
      description: 'Should not run when pre-aborted.',
      parameters: { type: 'object', properties: {} },
      exposure: 'both',
      execute: () => {
        called = true;
        return { ok: true };
      },
    });

    const controller = new AbortController();
    controller.abort(new Error('already_aborted'));

    const voiceRes = await reg.execute(
      'abort_guard_test',
      {},
      { surface: 'live_voice', sessionId: 's_abort', signal: controller.signal },
    );
    assert.deepEqual(voiceRes, {
      ok: false,
      aborted: true,
      error: 'capability_aborted',
      name: 'abort_guard_test',
    });
    assert.equal(called, false);

    const fxTool = reg.toFxHostTools().find((t) => t.name === 'abort_guard_test')!;
    const textRes = await fxTool.execute(
      {},
      {
        signal: controller.signal,
        executionId: 'exec_abort',
        sessionId: 'fx_abort',
        context: { hi0SessionId: 's_abort' },
      },
    );
    assert.deepEqual(textRes, {
      ok: false,
      aborted: true,
      error: 'capability_aborted',
      name: 'abort_guard_test',
    });
    assert.equal(called, false);
  });

  it('enforces configured deadlines on both live_voice and text_worker surfaces, aborts signal, and ignores late rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const keepAlive = setInterval(() => {}, 1_000);

    const seenSignals: Array<AbortSignal | undefined> = [];
    let rejectLate!: (err: Error) => void;

    const reg = new SharedCapabilityRegistry({
      defaultTimeoutMs: 40,
      timeoutsByName: { slow_override_cap: 150 },
    });
    reg.registerMany([
      {
        name: 'hung_cap',
        description: 'Hangs until rejected late.',
        parameters: { type: 'object', properties: {} },
        exposure: 'both',
        execute: (_args, ctx) => {
          seenSignals.push(ctx.signal);
          return new Promise<Record<string, unknown>>((_resolve, reject) => {
            rejectLate = reject;
          });
        },
      },
      {
        name: 'slow_override_cap',
        description: 'Completes within per-tool override.',
        parameters: { type: 'object', properties: {} },
        exposure: 'both',
        execute: async () => {
          await new Promise((r) => setTimeout(r, 70));
          return { ok: true, slow: true };
        },
      },
    ]);

    try {
      const voiceTimeout = await reg.execute(
        'hung_cap',
        {},
        { surface: 'live_voice', sessionId: 's_voice_timeout' },
      );
      assert.deepEqual(voiceTimeout, {
        ok: false,
        error: 'tool_timeout',
        name: 'hung_cap',
        timeoutMs: 40,
      });
      assert.equal(seenSignals[0]?.aborted, true, 'timeout must abort capability signal');

      rejectLate(new Error('late_shared_capability_rejection'));
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(unhandled.length, 0, 'late rejection must not trigger unhandledRejection');

      const fxHung = reg.toFxHostTools().find((t) => t.name === 'hung_cap')!;
      const textTimeout = await fxHung.execute(
        {},
        {
          signal: new AbortController().signal,
          executionId: 'exec_timeout',
          sessionId: 'fx_timeout',
          context: { hi0SessionId: 's_text_timeout' },
        },
      );
      assert.deepEqual(textTimeout, {
        ok: false,
        error: 'tool_timeout',
        name: 'hung_cap',
        timeoutMs: 40,
      });
      assert.equal(seenSignals[1]?.aborted, true);

      const slowRes = await reg.execute(
        'slow_override_cap',
        {},
        { surface: 'live_voice', sessionId: 's_slow_ok' },
      );
      assert.deepEqual(slowRes, { ok: true, slow: true });

      const midAbortController = new AbortController();
      setTimeout(() => midAbortController.abort(new Error('caller_cancelled')), 25);
      const midAbortRes = await reg.execute(
        'hung_cap',
        {},
        {
          surface: 'live_voice',
          sessionId: 's_mid_abort',
          signal: midAbortController.signal,
          timeoutMs: 5_000,
        },
      );
      assert.deepEqual(midAbortRes, {
        ok: false,
        aborted: true,
        error: 'capability_aborted',
        name: 'hung_cap',
      });
    } finally {
      clearInterval(keepAlive);
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

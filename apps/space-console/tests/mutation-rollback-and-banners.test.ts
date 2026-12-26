import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nProvider, loadI18nNamespace, setLocale, t } from '../src/i18n';
import { setMcpViewerTokenForTest } from '../src/lib/hub-auth';
import {
  clearManagedLastError,
  deleteManagedQueuedTask,
  deleteManagedSchedule,
  deleteManagedSession,
  deleteManagedSessionWithResult,
  getManagedAgentSnapshot,
  quickSwitchManagedModel,
  refreshManagedQueue,
  resetManagedAgentStoreForTest,
  sendManagedPrompt,
  updateManagedSessionBudget,
} from '../src/managed-agent/useManagedAgent';
import type { ManagedSessionDetail } from '../src/managed-agent/types';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default {};',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(assetLoaderSource)}`, import.meta.url);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('updateManagedSessionBudget and deleteManagedSessionWithResult set formatted lastError on HTTP 500/ok:false/network errors and clear on success', async () => {
  resetManagedAgentStoreForTest();
  setMcpViewerTokenForTest('viewer-tok-budget-del');
  setLocale('en');
  try {
    // Seed a session in the store
    const seedFetch: typeof fetch = async () =>
      jsonResponse({
        ok: true,
        session: {
          id: 'sess_budget_1',
          title: 'Budget test session',
          status: 'idle',
          provider: 'gemini',
          model: 'gemini-2.5-pro',
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          messageCount: 1,
        },
      });
    await sendManagedPrompt('Hello', 'prompt', { fetchImpl: seedFetch });

    // 1. Budget update HTTP 500 -> plain-language lastError without raw "HTTP 500"
    let capturedToken: string | null = null;
    const budget500 = await updateManagedSessionBudget(
      'sess_budget_1',
      { maxSteps: 10, maxSpendUsd: 2.5 },
      async (_input, init) => {
        capturedToken = new Headers(init?.headers).get('X-Hi0-Viewer-Token');
        return new Response('', { status: 500 });
      },
    );
    assert.equal(budget500.ok, false);
    assert.equal(budget500.status, 500);
    assert.equal(capturedToken, 'viewer-tok-budget-del');
    const err500 = getManagedAgentSnapshot().lastError;
    assert.ok(err500 && err500.length > 0);
    assert.doesNotMatch(err500, /HTTP\s*500/i);

    // 2. clearManagedLastError clears snapshot.lastError
    clearManagedLastError();
    assert.equal(getManagedAgentSnapshot().lastError, null);

    // 3. Budget update network failure -> sets plain-language lastError
    const budgetNet = await updateManagedSessionBudget(
      'sess_budget_1',
      { maxSteps: 10, maxSpendUsd: null },
      async () => {
        throw new Error('Failed to fetch');
      },
    );
    assert.equal(budgetNet.ok, false);
    assert.equal(budgetNet.status, 0);
    assert.ok(getManagedAgentSnapshot().lastError?.includes('Hi0 Computer'));

    // 4. Budget update succeeds -> updates budget and clears lastError
    const budgetOk = await updateManagedSessionBudget(
      'sess_budget_1',
      { maxSteps: 15, maxSpendUsd: 3.0 },
      async () =>
        jsonResponse({
          ok: true,
          session: {
            id: 'sess_budget_1',
            title: 'Budget test session',
            status: 'idle',
            provider: 'gemini',
            model: 'gemini-2.5-pro',
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_001_000,
            messageCount: 1,
            budget: { maxSteps: 15, maxSpendUsd: 3.0 },
          },
        }),
    );
    assert.equal(budgetOk.ok, true);
    assert.equal(getManagedAgentSnapshot().lastError, null);
    assert.deepEqual(
      getManagedAgentSnapshot().sessions.find((s) => s.id === 'sess_budget_1')?.budget,
      { maxSteps: 15, maxSpendUsd: 3.0 },
    );

    // 5. deleteManagedSessionWithResult fails with HTTP 500 -> keeps session, sets formatted lastError
    const delFail = await deleteManagedSessionWithResult(
      'sess_budget_1',
      async () => jsonResponse({ ok: false, error: 'HTTP 500 internal server error' }, 500),
    );
    assert.equal(delFail.ok, false);
    assert.equal(delFail.status, 500);
    assert.ok(getManagedAgentSnapshot().sessions.some((s) => s.id === 'sess_budget_1'));
    const delErr = getManagedAgentSnapshot().lastError;
    assert.ok(delErr && delErr.length > 0);
    assert.doesNotMatch(delErr, /HTTP\s*500/i);

    // 6. deleteManagedSession boolean wrapper succeeds -> removes session & clears lastError
    const delOk = await deleteManagedSession('sess_budget_1', async () => jsonResponse({ ok: true }));
    assert.equal(delOk, true);
    assert.equal(getManagedAgentSnapshot().lastError, null);
    assert.equal(getManagedAgentSnapshot().sessions.length, 0);
  } finally {
    setMcpViewerTokenForTest(null);
    resetManagedAgentStoreForTest();
  }
});

test('refreshManagedQueue stays silent in background mode, surfaces plain-language errors in manual mode, and queue/schedule deletions record lastError', async () => {
  resetManagedAgentStoreForTest();
  setLocale('en');
  try {
    // 1. Seed queue & schedule via successful manual refresh
    const seedRes = await refreshManagedQueue({
      silent: false,
      fetchImpl: async () =>
        jsonResponse({
          tasks: [
            {
              id: 'task_1',
              title: 'Nightly report',
              prompt: 'Generate nightly report',
              priority: 'MEDIUM',
              status: 'queued',
              createdAt: 1_700_000_000_000,
              updatedAt: 1_700_000_000_000,
            },
          ],
          schedules: [
            {
              id: 'sched_1',
              title: 'Daily digest',
              prompt: 'Summarize inbox',
              priority: 'HIGH',
              scheduleType: 'cron',
              cronExpression: '0 9 * * *',
              timezone: 'UTC',
              misfirePolicy: 'coalesce',
              status: 'active',
              runCount: 0,
              createdAt: 1_700_000_000_000,
              updatedAt: 1_700_000_000_000,
            },
          ],
          blockedByHumanLock: false,
        }),
    });
    assert.equal(seedRes.ok, true);
    assert.equal(getManagedAgentSnapshot().queuedTasks.length, 1);
    assert.equal(getManagedAgentSnapshot().schedules.length, 1);

    // 2. Silent background refresh failure does NOT populate lastError
    const silentFail = await refreshManagedQueue({
      silent: true,
      fetchImpl: async () => new Response('', { status: 500 }),
    });
    assert.equal(silentFail.ok, false);
    assert.equal(getManagedAgentSnapshot().lastError, null);

    // 3. Manual refresh failure populates formatted lastError without raw HTTP 500
    const manualFail = await refreshManagedQueue({
      silent: false,
      fetchImpl: async () => new Response('', { status: 500 }),
    });
    assert.equal(manualFail.ok, false);
    const refreshErr = getManagedAgentSnapshot().lastError;
    assert.ok(refreshErr && refreshErr.length > 0);
    assert.doesNotMatch(refreshErr, /HTTP\s*500/i);

    clearManagedLastError();
    assert.equal(getManagedAgentSnapshot().lastError, null);

    // 4. deleteManagedQueuedTask failure sets formatted lastError and keeps task
    const delTaskFail = await deleteManagedQueuedTask('task_1', async () => {
      throw new Error('Failed to fetch');
    });
    assert.equal(delTaskFail.ok, false);
    assert.equal(getManagedAgentSnapshot().queuedTasks.length, 1);
    const taskErr = getManagedAgentSnapshot().lastError;
    assert.ok(taskErr && taskErr.length > 0);

    // 5. deleteManagedQueuedTask success removes task and clears lastError
    const delTaskOk = await deleteManagedQueuedTask('task_1', async () => jsonResponse({ ok: true }));
    assert.equal(delTaskOk.ok, true);
    assert.equal(getManagedAgentSnapshot().lastError, null);
    assert.equal(getManagedAgentSnapshot().queuedTasks.length, 0);

    // 6. deleteManagedSchedule failure sets formatted lastError and keeps schedule
    const delSchedFail = await deleteManagedSchedule(
      'sched_1',
      async () => jsonResponse({ ok: false }, 500),
    );
    assert.equal(delSchedFail.ok, false);
    assert.equal(getManagedAgentSnapshot().schedules.length, 1);
    const schedErr = getManagedAgentSnapshot().lastError;
    assert.ok(schedErr && schedErr.length > 0);
    assert.doesNotMatch(schedErr, /HTTP\s*500/i);

    // 7. deleteManagedSchedule success removes schedule and clears lastError
    const delSchedOk = await deleteManagedSchedule('sched_1', async () => jsonResponse({ ok: true }));
    assert.equal(delSchedOk.ok, true);
    assert.equal(getManagedAgentSnapshot().lastError, null);
    assert.equal(getManagedAgentSnapshot().schedules.length, 0);
  } finally {
    resetManagedAgentStoreForTest();
  }
});

test('quickSwitchManagedModel rolls back effortMode on HTTP 500 and network errors', async () => {
  resetManagedAgentStoreForTest();
  try {
    const initialEffort = getManagedAgentSnapshot().config.effortMode;
    const res500 = await quickSwitchManagedModel(
      { effortMode: 'high' },
      async () => new Response('', { status: 500 }),
    );
    assert.equal(res500.ok, false);
    assert.equal(res500.status, 500);
    assert.equal(getManagedAgentSnapshot().config.effortMode, initialEffort);

    const resNet = await quickSwitchManagedModel({ effortMode: 'medium' }, async () => {
      throw new Error('Network error');
    });
    assert.equal(resNet.ok, false);
    assert.equal(resNet.status, 0);
    assert.equal(getManagedAgentSnapshot().config.effortMode, initialEffort);
  } finally {
    resetManagedAgentStoreForTest();
  }
});

test('parseBudgetDrafts rejects 0, negative, and non-numeric inputs instead of coercing to null', async () => {
  const { parseBudgetDrafts } = await import('../src/managed-agent/ManagedSessionDetailView');
  assert.deepEqual(parseBudgetDrafts('0', ''), { ok: false });
  assert.deepEqual(parseBudgetDrafts('-5', ''), { ok: false });
  assert.deepEqual(parseBudgetDrafts('abc', ''), { ok: false });
  assert.deepEqual(parseBudgetDrafts('1.5', ''), { ok: false });
  assert.deepEqual(parseBudgetDrafts('', '0'), { ok: false });
  assert.deepEqual(parseBudgetDrafts('', '-5'), { ok: false });
  assert.deepEqual(parseBudgetDrafts('', 'abc'), { ok: false });
  assert.deepEqual(parseBudgetDrafts('', '12abc'), { ok: false });

  assert.deepEqual(parseBudgetDrafts('', ''), {
    ok: true,
    budget: { maxSteps: null, maxSpendUsd: null },
  });
  assert.deepEqual(parseBudgetDrafts('25', '2.5'), {
    ok: true,
    budget: { maxSteps: 25, maxSpendUsd: 2.5 },
  });
});

test('persistLiveVoicePreferences routes through hubMutate with viewer token and returns typed errors', async () => {
  const { persistLiveVoicePreferences } = await import(
    '../src/settings/VoiceAndOrbSettingsSection'
  );
  setMcpViewerTokenForTest('viewer-tok-voice');
  try {
    let seenToken: string | null = null;
    const okRes = await persistLiveVoicePreferences(
      { voice: 'Aoede' },
      'Failed to save',
      async (_input, init) => {
        seenToken = new Headers(init?.headers).get('X-Hi0-Viewer-Token');
        return jsonResponse({ ok: true });
      },
    );
    assert.equal(okRes.ok, true);
    assert.equal(seenToken, 'viewer-tok-voice');

    const fail500 = await persistLiveVoicePreferences(
      { voice: 'Puck' },
      'Failed to save',
      async () => new Response('', { status: 500 }),
    );
    assert.equal(fail500.ok, false);
    assert.equal(fail500.status, 500);

    const failNet = await persistLiveVoicePreferences(
      { orbDefaultInteraction: 'text' },
      'Failed to save',
      async () => {
        throw new Error('Failed to fetch');
      },
    );
    assert.equal(failNet.ok, false);
    assert.equal(failNet.status, 0);
  } finally {
    setMcpViewerTokenForTest(null);
  }
});

test('ManagedSessionDetailView renders dismissible danger Alert for idle, running, and cancelled sessions when lastError is set', async () => {
  const { ManagedSessionDetailView } = await import(
    '../src/managed-agent/ManagedSessionDetailView'
  );
  setLocale('en');
  for (const status of ['idle', 'running', 'cancelled'] as const) {
    const session: ManagedSessionDetail = {
      id: `sess_${status}`,
      agentId: 'hi0-agent',
      title: `Session ${status}`,
      status,
      provider: 'gemini',
      model: 'gemini-2.5-pro',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      messages: [],
    };
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ManagedSessionDetailView, {
          configured: true,
          session,
          streaming: null,
          lastError: 'Couldn’t update session budget. Try again.',
          onDismissError: () => {},
          onCreateSession: () => {},
          onDeleteSession: () => {},
          onSendPrompt: () => {},
          onSteer: () => {},
          onCancel: () => {},
          onAnswerQuestion: () => {},
          onUpdateBudget: () => {},
        }),
      ),
    );
    assert.match(html, /role="alert"/, `Expected alert role for ${status} session`);
    assert.match(
      html,
      /Dismiss: Couldn&#x27;t update session budget|Dismiss: Couldn’t update session budget/,
      `Expected dismiss button for ${status} session`,
    );
  }
});

test('ManagedQueueScheduleView renders dismissible danger Alert when lastError is set', async () => {
  const { ManagedQueueScheduleView } = await import(
    '../src/native-apps/ManagedQueueScheduleView'
  );
  setLocale('en');
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ManagedQueueScheduleView, {
        queuedTasks: [],
        schedules: [],
        blockedByHumanLock: false,
        lastError: 'Couldn’t refresh queue and schedules. Try again.',
        onDismissError: () => {},
        onRefresh: async () => ({ ok: true, data: {}, status: 200 }),
        onEnqueueTask: async () => null,
        onUpdateQueuedTask: async () => null,
        onDeleteQueuedTask: async () => ({ ok: true as const, data: {}, status: 200 }),
        onCreateSchedule: async () => null,
        onUpdateSchedule: async () => null,
        onDeleteSchedule: async () => ({ ok: true as const, data: {}, status: 200 }),
      }),
    ),
  );
  assert.match(html, /role="alert"/);
  assert.match(
    html,
    /Dismiss: Couldn&#x27;t refresh queue and schedules|Dismiss: Couldn’t refresh queue and schedules/,
  );
});

test('Settings sections and activity views wire hubMutate, formatUserError, rollback, and dismissible Alerts with localized copy', async () => {
  await Promise.all([
    loadI18nNamespace('settings', 'en'),
    loadI18nNamespace('settings', 'zh-Hans'),
  ]);

  const diagSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/DiagnosticsSettingsSection.tsx'),
    'utf8',
  );
  assert.match(diagSrc, /hubMutate/);
  assert.match(diagSrc, /formatUserError/);
  assert.match(diagSrc, /<Alert[\s\S]*?tone="danger"[\s\S]*?onDismiss=\{\(\) => setExportError\(null\)\}/);
  assert.match(diagSrc, /announce\(/);

  const voiceSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/VoiceAndOrbSettingsSection.tsx'),
    'utf8',
  );
  assert.match(voiceSrc, /hubMutate/);
  assert.match(voiceSrc, /formatUserError/);
  assert.match(voiceSrc, /const previousVoice = preferredVoice;/);
  assert.match(voiceSrc, /setPreferredLiveVoice\(previousVoice\);/);
  assert.match(voiceSrc, /const previousOrb = orbDefaultInteraction;/);
  assert.match(voiceSrc, /setOrbDefaultInteraction\(previousOrb\);/);
  assert.match(voiceSrc, /const previousStyle = \{ \.\.\.subtitleStyle \};/);
  assert.match(voiceSrc, /patchLiveSubtitleStyle\(previousStyle\);/);
  assert.match(voiceSrc, /<Alert[\s\S]*?tone="danger"[\s\S]*?onDismiss=\{\(\) => setSaveError\(null\)\}/);

  const modalSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/SettingsModal.tsx'),
    'utf8',
  );
  assert.match(modalSrc, /hubMutate\('\/api\/space\/voice-bootstrap\/reset'/);
  assert.match(modalSrc, /disabled=\{replayingVoiceBootstrap\}/);
  assert.match(modalSrc, /formatUserError/);
  assert.match(modalSrc, /<Alert[\s\S]*?tone="danger"[\s\S]*?onDismiss=\{\(\) => setVoiceReplayError\(null\)\}/);

  const modelsSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/AgentModelsSettingsSection.tsx'),
    'utf8',
  );
  assert.match(modelsSrc, /formatUserError/);
  assert.match(modelsSrc, /<Alert[\s\S]*?tone="danger"[\s\S]*?onDismiss=\{\(\) => setEffortError\(null\)\}/);
  assert.match(modelsSrc, /announce\(/);

  const activitySrc = readFileSync(
    resolve(consoleRoot, 'src/native-apps/Hi0ActivityApp.tsx'),
    'utf8',
  );
  assert.match(activitySrc, /onDismissError=\{managed\.clearLastError\}/);

  // Verify all new localized keys resolve in both en and zh-Hans without raw HTTP 500
  for (const locale of ['en', 'zh-Hans'] as const) {
    setLocale(locale);
    for (const key of [
      'settings.voice.saveError',
      'settings.general.replayVoiceAwakeningError',
      'settings.agent.effortSwitchError',
      'managed.budget.validationInvalid',
      'managed.budget.updateError',
      'managed.session.deleteError',
      'activity.queue.refreshError',
      'activity.queue.deleteTaskError',
      'activity.queue.deleteScheduleError',
    ] as const) {
      const value = t(key);
      assert.ok(value && value !== key, `Missing localization for ${key} in ${locale}`);
      assert.doesNotMatch(value, /HTTP\s*500/i);
    }
  }
  setLocale('en');
});

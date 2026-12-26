import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(url) + ';',
    };
  }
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
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

test('validateBudgetDraft accepts valid caps, empty caps, and rejects zero/negative/non-integer/non-numeric inputs', async () => {
  const { validateBudgetDraft, hasActiveBudgetCap } = await import(
    '../src/managed-agent/BudgetCapPopover'
  );

  assert.deepEqual(validateBudgetDraft('', ''), { ok: true, budget: null });
  assert.deepEqual(validateBudgetDraft('25', '1.00'), {
    ok: true,
    budget: { maxSteps: 25, maxSpendUsd: 1 },
  });
  assert.deepEqual(validateBudgetDraft('50', ''), {
    ok: true,
    budget: { maxSteps: 50, maxSpendUsd: null },
  });
  assert.deepEqual(validateBudgetDraft('', '2.5'), {
    ok: true,
    budget: { maxSteps: null, maxSpendUsd: 2.5 },
  });

  // Invalid maxSteps
  assert.deepEqual(validateBudgetDraft('0', '1.00'), {
    ok: false,
    errorKey: 'managed.budget.validationMaxSteps',
  });
  assert.deepEqual(validateBudgetDraft('-5', '1.00'), {
    ok: false,
    errorKey: 'managed.budget.validationMaxSteps',
  });
  assert.deepEqual(validateBudgetDraft('2.5', '1.00'), {
    ok: false,
    errorKey: 'managed.budget.validationMaxSteps',
  });
  assert.deepEqual(validateBudgetDraft('abc', '1.00'), {
    ok: false,
    errorKey: 'managed.budget.validationMaxSteps',
  });

  // Invalid maxSpendUsd
  assert.deepEqual(validateBudgetDraft('25', '0'), {
    ok: false,
    errorKey: 'managed.budget.validationMaxSpend',
  });
  assert.deepEqual(validateBudgetDraft('25', '-1'), {
    ok: false,
    errorKey: 'managed.budget.validationMaxSpend',
  });
  assert.deepEqual(validateBudgetDraft('25', 'not-a-number'), {
    ok: false,
    errorKey: 'managed.budget.validationMaxSpend',
  });

  assert.equal(hasActiveBudgetCap(null), false);
  assert.equal(hasActiveBudgetCap({ maxSteps: null, maxSpendUsd: null }), false);
  assert.equal(hasActiveBudgetCap({ maxSteps: 25 }), true);
  assert.equal(hasActiveBudgetCap({ maxSpendUsd: 1 }), true);
});

test('sendManagedPrompt and createManagedSession forward budget in POST /api/managed/sessions', async () => {
  const { createManagedSession, sendManagedPrompt } = await import(
    '../src/managed-agent/useManagedAgent'
  );

  const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ url, method: init?.method ?? 'GET', body });
    return new Response(
      JSON.stringify({
        ok: true,
        session: {
          id: 'sess_budget_test',
          agentId: 'default-operator',
          title: 'Budget Session',
          status: 'idle',
          provider: 'anthropic',
          model: 'claude-sonnet-5-5',
          budget: body.budget,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          messages: [],
        },
      }),
      { status: 201, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;

  const created = await createManagedSession('My Capped Session', mockFetch, {
    maxSteps: 25,
    maxSpendUsd: 1,
  });
  assert.ok(created);
  assert.deepEqual(calls[0]?.body, {
    title: 'My Capped Session',
    budget: { maxSteps: 25, maxSpendUsd: 1 },
  });

  await sendManagedPrompt('Audit checkout latency', 'prompt', {
    forceNewSession: true,
    budget: { maxSteps: 50, maxSpendUsd: 5 },
    fetchImpl: mockFetch,
  });
  assert.deepEqual(calls[1]?.body, {
    budget: { maxSteps: 50, maxSpendUsd: 5 },
    prompt: { text: 'Audit checkout latency', mode: 'prompt' },
  });
});

test('SpaceIdleHome, ManagedQueueScheduleView, and SpatialTaskWindowCard render budget triggers, cap badges, and live spend meters', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { SpaceIdleHome } = await import('../src/components/SpaceIdleHome');
  const { ManagedQueueScheduleView } = await import(
    '../src/native-apps/ManagedQueueScheduleView'
  );
  const { SpatialTaskWindowCard } = await import('../src/components/SpatialTaskWindowCard');

  const idleHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpaceIdleHome, {
        visible: true,
        embedMode: false,
        connectedAgents: [],
        mcpClientsLoaded: true,
        onOpenActivity: () => {},
        onOpenMcpSettings: () => {},
        onOpenServiceUrl: () => {},
        managedConfigured: true,
        managedModelLabel: 'Claude Sonnet',
        onSubmitManagedPrompt: () => {},
      }),
    ),
  );
  assert.match(idleHtml, /Budget/);
  assert.match(idleHtml, /data-action="budget-cap-trigger"/);

  const queueHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ManagedQueueScheduleView, {
        queuedTasks: [
          {
            id: 'q1',
            sessionId: null,
            scheduleId: null,
            title: 'Nightly audit',
            prompt: 'Audit dependencies',
            priority: 'HIGH',
            status: 'queued',
            queuedAt: Date.now(),
            scheduledFor: null,
            startedAt: null,
            completedAt: null,
            error: null,
            budget: { maxSteps: 25, maxSpendUsd: 1 },
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ],
        schedules: [],
        blockedByHumanLock: false,
        lastError: null,
        onRefresh: async () => {},
        onEnqueueTask: async () => null,
        onUpdateQueuedTask: async () => null,
        onDeleteQueuedTask: async () => true,
        onCreateSchedule: async () => null,
        onUpdateSchedule: async () => null,
        onDeleteSchedule: async () => true,
      }),
    ),
  );
  assert.match(queueHtml, /Max steps/);
  assert.match(queueHtml, /Max est\. spend \(USD\)/);
  assert.match(queueHtml, /Max 25 steps/);
  assert.match(queueHtml, /Max \$1\.00/);

  const taskCardHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialTaskWindowCard, {
        task: {
          runId: 'run_1',
          sessionId: 'sess_1',
          title: 'Nightly dependency check',
          running: true,
          startedAt: Date.now() - 10_000,
          controlState: 'AGENT_CONTROL',
          entries: [],
          liveHierarchies: [],
          recentOutputs: [],
          stepCount: 12,
          totalTokens: 14_500,
          estimatedCostUsd: 0.42,
          budget: { maxSteps: 25, maxSpendUsd: 1 },
          onUpdateBudget: async () => {},
          onOpenOutput: () => {},
          onMinimize: () => {},
          onClose: () => {},
        },
        placement: {
          tabId: '__hi0_task__:active',
          index: 0,
          row: 0,
          col: 0,
          x: 0,
          y: 0,
          width: 640,
          height: 480,
          headerHeight: 34,
          bodyY: 34,
          bodyWidth: 640,
          bodyHeight: 446,
        },
        stripFocused: true,
        onFocusCard: () => {},
      }),
    ),
  );
  assert.match(taskCardHtml, /Steps 12\/25/);
  assert.match(taskCardHtml, /Est\. \$0\.420\/\$1\.00/);
  assert.match(taskCardHtml, /14\.5k tokens/);
  assert.match(taskCardHtml, /role="progressbar"/);
  assert.match(taskCardHtml, /aria-valuenow="48"/);
  assert.match(taskCardHtml, /Edit cap/);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

test('extractFirstUserPrompt and parseSessionBudgetDraft handle valid, empty, and invalid inputs', async () => {
  const { extractFirstUserPrompt, parseSessionBudgetDraft } = await import(
    '../src/managed-agent/ManagedSessionActionBar'
  );

  assert.equal(extractFirstUserPrompt(null), '');
  assert.equal(
    extractFirstUserPrompt({
      id: 'sess_summary',
      agentId: 'default-operator',
      title: 'Summary only',
      status: 'idle',
      provider: 'gemini',
      model: 'gemini-3-pro',
      createdAt: 1,
      updatedAt: 2,
    }),
    '',
  );

  assert.equal(
    extractFirstUserPrompt({
      id: 'sess_detail',
      agentId: 'default-operator',
      title: 'Audit pricing',
      status: 'idle',
      provider: 'gemini',
      model: 'gemini-3-pro',
      createdAt: 1,
      updatedAt: 2,
      messages: [
        { id: 'm0', sessionId: 'sess_detail', role: 'user', text: '   ', createdAt: 1 },
        {
          id: 'm1',
          sessionId: 'sess_detail',
          role: 'user',
          text: '  Audit Q3 pricing page and export summary  ',
          createdAt: 2,
        },
        {
          id: 'm2',
          sessionId: 'sess_detail',
          role: 'user',
          text: 'Second prompt',
          createdAt: 3,
        },
      ],
    }),
    'Audit Q3 pricing page and export summary',
  );

  assert.deepEqual(parseSessionBudgetDraft('25', '2.50'), {
    maxSteps: 25,
    maxSpendUsd: 2.5,
  });
  assert.deepEqual(parseSessionBudgetDraft('', ''), {
    maxSteps: null,
    maxSpendUsd: null,
  });
  assert.deepEqual(parseSessionBudgetDraft('0', '-5'), {
    maxSteps: null,
    maxSpendUsd: null,
  });
  assert.deepEqual(parseSessionBudgetDraft('abc', 'NaN'), {
    maxSteps: null,
    maxSpendUsd: null,
  });
});

test('SpatialTaskWindowCard renders Open in Activity in header and post-run action bar with Replay, Export, Re-run, Budget, and cap badges when completed', async () => {
  const { I18nProvider, setLocale } = await import('../src/i18n');
  const { SpatialTaskWindowCard } = await import('../src/components/SpatialTaskWindowCard');
  setLocale('en');

  const completedSession = {
    id: 'wrun_spatial_1',
    agentId: 'default-operator',
    title: 'Audit Q3 pricing page and export summary',
    status: 'idle' as const,
    provider: 'gemini' as const,
    model: 'gemini-3-pro',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_102_000,
    stepCount: 8,
    estimatedCostUsd: 0.42,
    budget: {
      maxSteps: 25,
      maxSpendUsd: 2.5,
    },
    messages: [
      {
        id: 'u1',
        sessionId: 'wrun_spatial_1',
        role: 'user' as const,
        text: 'Audit Q3 pricing page and export summary',
        createdAt: 1_700_000_001_000,
      },
      {
        id: 'a1',
        sessionId: 'wrun_spatial_1',
        role: 'assistant' as const,
        text: 'Completed full visual and structural audit of the Q3 pricing page.',
        createdAt: 1_700_000_100_000,
        toolTraces: [
          {
            callId: 'c1',
            toolName: 'hi0_screenshot',
            status: 'completed' as const,
            startedAt: 1_700_000_010_000,
            endedAt: 1_700_000_011_000,
            screenshots: [
              {
                id: 's1',
                filename: 'step_1.png',
                mimeType: 'image/png',
                bytes: 12345,
                capturedAt: 1_700_000_011_000,
              },
              {
                id: 's2',
                filename: 'step_2.png',
                mimeType: 'image/png',
                bytes: 23456,
                capturedAt: 1_700_000_021_000,
              },
            ],
          },
        ],
      },
    ],
  };

  const placement = {
    tabId: '__hi0_task__:active',
    index: 0,
    row: 0,
    col: 0,
    x: 0,
    y: 0,
    width: 640,
    height: 680,
    headerHeight: 44,
    bodyY: 44,
    bodyWidth: 640,
    bodyHeight: 636,
  };

  const completedHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialTaskWindowCard, {
        task: {
          runId: 'wrun_spatial_1:1',
          sessionId: completedSession.id,
          session: completedSession,
          title: completedSession.title,
          running: false,
          finalSummary: 'Completed full visual and structural audit of the Q3 pricing page.',
          startedAt: 1_700_000_000_000,
          finishedAt: 1_700_000_102_000,
          controlState: 'AGENT_CONTROL' as const,
          entries: [],
          liveHierarchies: [],
          recentOutputs: [],
          onOpenInActivity: () => {},
          onRerunSession: () => {},
          onUpdateBudget: () => {},
          onOpenOutput: () => {},
          onMinimize: () => {},
          onClose: () => {},
        },
        placement,
        stripFocused: true,
        onFocusCard: () => {},
      }),
    ),
  );

  assert.ok(completedHtml.includes('Open in Activity'), 'Expected Open in Activity header button');
  assert.ok(completedHtml.includes('hi0-spatial-task-window__post-run'), 'Expected post-run footer');
  assert.ok(completedHtml.includes('Replay'), 'Expected Replay button');
  assert.ok(completedHtml.includes('>2<'), 'Expected replay frame count badge of 2');
  assert.ok(completedHtml.includes('Export'), 'Expected Export dropdown trigger');
  assert.ok(completedHtml.includes('Re-run'), 'Expected Re-run button');
  assert.ok(completedHtml.includes('Budget'), 'Expected Budget button');
  assert.ok(completedHtml.includes('Steps 8/25'), 'Expected step budget cap badge');
  assert.ok(completedHtml.includes('Est. $0.420/$2.50'), 'Expected spend budget cap badge');

  // While running, the post-run footer must not render, but Open in Activity remains in header
  const runningHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialTaskWindowCard, {
        task: {
          runId: 'wrun_spatial_1:2',
          sessionId: completedSession.id,
          session: completedSession,
          title: completedSession.title,
          running: true,
          finalSummary: null,
          startedAt: 1_700_000_000_000,
          finishedAt: null,
          controlState: 'AGENT_CONTROL' as const,
          entries: [],
          liveHierarchies: [],
          recentOutputs: [],
          onOpenInActivity: () => {},
          onRerunSession: () => {},
          onUpdateBudget: () => {},
          onOpenOutput: () => {},
          onMinimize: () => {},
          onClose: () => {},
        },
        placement,
        stripFocused: true,
        onFocusCard: () => {},
      }),
    ),
  );

  assert.ok(runningHtml.includes('Open in Activity'), 'Expected Open in Activity while running');
  assert.ok(
    !runningHtml.includes('hi0-spatial-task-window__post-run'),
    'Post-run action bar must stay hidden while task is running',
  );
});

test('ManagedSessionDetailView and SpatialTaskWindowCard share ManagedSessionActionBar and export menu sits above spatial canvas z-index', () => {
  const detailSource = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/ManagedSessionDetailView.tsx'),
    'utf8',
  );
  const spatialSource = readFileSync(
    resolve(consoleRoot, 'src/components/SpatialTaskWindowCard.tsx'),
    'utf8',
  );
  const cssSource = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/managed-session-view.css'),
    'utf8',
  );

  assert.ok(detailSource.includes("from './ManagedSessionActionBar'"));
  assert.ok(spatialSource.includes("from '../managed-agent/ManagedSessionActionBar'"));
  assert.ok(spatialSource.includes('<StepReplayModal'));
  assert.ok(
    cssSource.includes('z-index: var(--z-overlay-popover-portal, 6100);'),
    'Export menu must use portal overlay z-index above spatial canvas',
  );
});

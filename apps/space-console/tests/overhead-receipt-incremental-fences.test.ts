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
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('?raw')) {
    return nextResolve(specifier.slice(0, -4), context);
  }
  return nextResolve(specifier, context);
}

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
  if (/\\.md(\\?.*)?$/i.test(url)) {
    const cleanPath = fileURLToPath(url.split('?')[0]);
    const raw = readFileSync(cleanPath, 'utf8');
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(raw) + ';',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const dockSourcePath = resolve(__dirname, '../src/managed-agent/SpiritOrbDock.tsx');

function withHi0UiFenceRegexCounter<T>(fn: () => T): { result: T; fullFenceRegexCalls: number } {
  const originalExec = RegExp.prototype.exec;
  let fullFenceRegexCalls = 0;
  RegExp.prototype.exec = function patchedExec(this: RegExp, str: string) {
    if (this.source.includes('hi0-ui|hi0ui') && this.source.includes('[\\s\\S]*?')) {
      fullFenceRegexCalls += 1;
    }
    return originalExec.call(this, str);
  };
  try {
    const result = fn();
    return { result, fullFenceRegexCalls };
  } finally {
    RegExp.prototype.exec = originalExec;
  }
}

test('incremental hi0-ui fence tracker matches extractHi0UiCodeFromDeliverableText across all chunk boundaries', async () => {
  const {
    advanceHi0UiFenceState,
    extractHi0UiFromTrackedFence,
  } = await import('../src/managed-agent/hi0-ui-fence-tracker');
  const { extractHi0UiCodeFromDeliverableText } = await import(
    '../src/managed-agent/spatial-deliverable-store'
  );

  const cases: Array<{ name: string; fullText: string; chunkSizes: number[] }> = [
    {
      name: 'standard hi0-ui fence with preamble and trailing prose',
      fullText: 'Here is your widget:\n```hi0-ui\n{"type":"card","title":"Revenue"}\n```\nAll done!',
      chunkSizes: [1, 2, 3, 5, 7, 13],
    },
    {
      name: 'hi0ui alias with spaces, tabs, and CRLF',
      fullText: 'Intro\r\n```HI0UI  \t \r\n{"type":"metric","value":42}\r\n```   ',
      chunkSizes: [1, 2, 4, 6],
    },
    {
      name: 'false-positive backticks and false-alarm hi0-ui line before real fence',
      fullText: '```js\nconst x = 1;\n```\n```hi0-ui not-a-fence\n```hi0-ui\n{"ok":true}\n```',
      chunkSizes: [1, 2, 3, 5],
    },
    {
      name: 'empty hi0-ui fence (length > 12)',
      fullText: '```hi0-ui\n```',
      chunkSizes: [1, 2, 3],
    },
    {
      name: 'empty hi0ui fence (length === 12)',
      fullText: '```hi0ui\n```',
      chunkSizes: [1, 2, 3],
    },
    {
      name: 'whitespace-only body after opening fence before content arrives',
      fullText: '```hi0-ui\n   \n\t  {"delayed":1}\n```',
      chunkSizes: [1, 2, 4],
    },
    {
      name: 'leading JSON payload with surrounding whitespace',
      fullText: '  \n{"type":"panel","items":[1,2,3]}  \n',
      chunkSizes: [1, 2, 3, 5],
    },
    {
      name: 'leading JSON that later opens a hi0-ui fence',
      fullText: '{"draft":true}\n```hi0-ui\n{"final":true}\n```',
      chunkSizes: [1, 2, 3, 5],
    },
    {
      name: 'long spaces before newline in opening fence split across chunks',
      fullText: '```hi0-ui' + ' '.repeat(24) + '\r\n{"wide":true}\n```',
      chunkSizes: [1, 3, 8],
    },
    {
      name: 'plain text with no fence',
      fullText: 'Just a regular markdown answer with `inline code` and **bold** text.',
      chunkSizes: [1, 4, 11],
    },
  ];

  for (const tc of cases) {
    for (const step of tc.chunkSizes) {
      let acc = '';
      let fence = undefined;
      for (let i = 0; i < tc.fullText.length; i += step) {
        const delta = tc.fullText.slice(i, i + step);
        const nextText = acc + delta;
        fence = advanceHi0UiFenceState(fence, acc, delta, nextText);
        acc = nextText;

        const actual = extractHi0UiFromTrackedFence(acc, fence);
        const expected = extractHi0UiCodeFromDeliverableText(acc);
        assert.deepEqual(
          actual,
          expected,
          `Mismatch for "${tc.name}" (step=${step}, offset=${i + delta.length}, prefix=${JSON.stringify(acc)})`,
        );
      }
    }
  }
});

test('500 plain-text streaming chunks trigger zero HI0_UI_FENCE_RE scans and zero deliverable subscriber notifications', async () => {
  const {
    applyManagedEventsToStoreForTest,
    getManagedAgentSnapshot,
    resetManagedAgentStoreForTest,
    subscribeManagedAgentDeliverable,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();

  let deliverableNotifies = 0;
  const unsub = subscribeManagedAgentDeliverable(() => {
    deliverableNotifies += 1;
  });

  try {
    const { fullFenceRegexCalls } = withHi0UiFenceRegexCounter(() => {
      applyManagedEventsToStoreForTest([
        { seq: 1, sessionId: 's_plain', timestamp: 1000, type: 'turn.started', turnId: 't_plain' },
      ]);

      let firstChunkFenceRef: unknown = null;
      for (let i = 0; i < 500; i += 1) {
        applyManagedEventsToStoreForTest([
          {
            seq: 2 + i,
            sessionId: 's_plain',
            timestamp: 1001 + i,
            type: 'text.delta',
            delta: `Paragraph ${i}: streaming plain text response without any fenced UI block. `,
          },
        ]);
        const curFence = getManagedAgentSnapshot().streamingBySession.s_plain?.hi0UiFence;
        assert.ok(curFence, 'hi0UiFence state should be initialized on streaming state');
        assert.equal(curFence.foundFence, false);
        if (i === 0) {
          firstChunkFenceRef = curFence;
        } else {
          assert.equal(
            curFence,
            firstChunkFenceRef,
            'Plain-text chunks should reuse the same hi0UiFence reference without reallocating',
          );
        }
      }

      applyManagedEventsToStoreForTest([
        { seq: 600, sessionId: 's_plain', timestamp: 2000, type: 'turn.completed', stopReason: 'end_turn' },
      ]);
    });

    assert.equal(fullFenceRegexCalls, 0, '500 plain-text chunks must trigger zero HI0_UI_FENCE_RE executions');
    assert.equal(
      deliverableNotifies,
      0,
      'Plain-text streaming turn must trigger zero deliverable subscriber notifications',
    );
  } finally {
    unsub();
    resetManagedAgentStoreForTest();
  }
});

test('streaming hi0-ui turn performs zero redundant HI0_UI_FENCE_RE scans in spatial-deliverable-store and ignores trailing prose', async () => {
  const { extractHi0UiFromTrackedFence } = await import(
    '../src/managed-agent/hi0-ui-fence-tracker'
  );
  const {
    getSpatialDeliverables,
    resetSpatialDeliverableForTest,
    upsertSpatialDeliverableFromTurnText,
  } = await import('../src/managed-agent/spatial-deliverable-store');
  const {
    applyManagedEventsToStoreForTest,
    getManagedAgentSnapshot,
    resetManagedAgentStoreForTest,
    subscribeManagedAgentDeliverable,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();
  resetSpatialDeliverableForTest();

  let deliverableNotifies = 0;
  let storeUpsertRegexCalls = 0;

  const unsub = subscribeManagedAgentDeliverable(() => {
    deliverableNotifies += 1;
    const streaming = getManagedAgentSnapshot().streamingBySession.s_iui;
    if (!streaming?.hi0UiFence?.foundFence) return;

    const { fullFenceRegexCalls } = withHi0UiFenceRegexCounter(() => {
      const extracted = extractHi0UiFromTrackedFence(streaming.text, streaming.hi0UiFence);
      upsertSpatialDeliverableFromTurnText({
        turnKey: 's_iui:0',
        sessionId: 's_iui',
        markdown: streaming.text.trim(),
        final: false,
        extractedHi0Ui: extracted,
      });
    });
    storeUpsertRegexCalls += fullFenceRegexCalls;
  });

  try {
    applyManagedEventsToStoreForTest([
      { seq: 1, sessionId: 's_iui', timestamp: 1000, type: 'turn.started', turnId: 't_iui' },
    ]);

    // Preamble plain text chunks: zero deliverable notifications
    const preambleChunks = ['Sure, ', 'building ', 'your dashboard:\n'];
    let seq = 2;
    for (const delta of preambleChunks) {
      applyManagedEventsToStoreForTest([
        { seq: seq++, sessionId: 's_iui', timestamp: 1000 + seq, type: 'text.delta', delta },
      ]);
    }
    assert.equal(deliverableNotifies, 0, 'Preamble chunks before fence must not notify deliverable subscribers');

    // Split opening fence, body chunks, and split closing fence
    const fenceChunks = [
      '``',
      '`hi0-',
      'ui\n',
      '{"type":"card",',
      '"title":"Q4 Metrics",',
      '"body":"Revenue +24%"}\n',
      '`',
      '``',
    ];
    for (const delta of fenceChunks) {
      applyManagedEventsToStoreForTest([
        { seq: seq++, sessionId: 's_iui', timestamp: 1000 + seq, type: 'text.delta', delta },
      ]);
    }

    assert.ok(deliverableNotifies > 0, 'Fenced hi0-ui chunks must notify deliverable subscribers');
    assert.equal(
      storeUpsertRegexCalls,
      0,
      'upsertSpatialDeliverableFromTurnText and buildUpdatedDeliverable must perform zero HI0_UI_FENCE_RE scans when given pre-extracted payload',
    );

    const deliverables = getSpatialDeliverables();
    assert.equal(deliverables.length, 1);
    assert.equal(
      deliverables[0]?.rawHi0UiCode,
      '{"type":"card","title":"Q4 Metrics","body":"Revenue +24%"}',
    );

    // Trailing prose after closing ``` should not churn deliverable subscribers
    const notifiesAfterClose = deliverableNotifies;
    for (let i = 0; i < 10; i += 1) {
      applyManagedEventsToStoreForTest([
        { seq: seq++, sessionId: 's_iui', timestamp: 2000 + i, type: 'text.delta', delta: ` summary ${i}` },
      ]);
    }
    assert.equal(
      deliverableNotifies,
      notifiesAfterClose,
      'Trailing prose after closing fence must not trigger additional deliverable notifications',
    );

    // Turn completion resets streaming & deliverable state
    applyManagedEventsToStoreForTest([
      { seq: seq++, sessionId: 's_iui', timestamp: 3000, type: 'turn.completed', stopReason: 'end_turn' },
    ]);
    assert.equal(getManagedAgentSnapshot().streamingBySession.s_iui, undefined);
    assert.equal(deliverableNotifies, notifiesAfterClose + 1, 'Clearing active deliverable stream notifies once');

    // New turn starts with clean hi0UiFence state
    const notifiesBeforeNewTurn = deliverableNotifies;
    applyManagedEventsToStoreForTest([
      { seq: seq++, sessionId: 's_iui', timestamp: 4000, type: 'turn.started', turnId: 't_iui_2' },
      { seq: seq++, sessionId: 's_iui', timestamp: 4001, type: 'text.delta', delta: 'Plain follow-up reply.' },
    ]);
    assert.equal(
      getManagedAgentSnapshot().streamingBySession.s_iui?.hi0UiFence?.foundFence,
      false,
      'New turn must reset incremental fence tracking',
    );
    assert.equal(deliverableNotifies, notifiesBeforeNewTurn);

    // Turn failure / cancel also clears streaming & fence state
    applyManagedEventsToStoreForTest([
      { seq: seq++, sessionId: 's_iui', timestamp: 4010, type: 'text.delta', delta: '\n```hi0-ui\n{"x":1}' },
      { seq: seq++, sessionId: 's_iui', timestamp: 4020, type: 'turn.failed', error: 'cancelled', cancelled: true },
    ]);
    assert.equal(getManagedAgentSnapshot().streamingBySession.s_iui, undefined);
  } finally {
    unsub();
    resetSpatialDeliverableForTest();
    resetManagedAgentStoreForTest();
  }
});

test('SpiritOrbDock gates SpiritOrbOverheadReceipt when onOpenTextVenue is defined and suppresses receipts on hi0-ui fences in embed/bootstrap mode', async () => {
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock');
  const {
    applyManagedEventsToStoreForTest,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');

  const dockSrc = readFileSync(dockSourcePath, 'utf8');
  assert.match(
    dockSrc,
    /\{!onOpenTextVenue\s*\?\s*\(\s*<SpiritOrbOverheadReceipt/,
    'SpiritOrbDock must conditionally mount SpiritOrbOverheadReceipt only when onOpenTextVenue is undefined',
  );
  assert.match(
    dockSrc,
    /useManagedSessionDeliverableStreaming\(/,
    'SpiritOrbDeliverableForwarder must subscribe via useManagedSessionDeliverableStreaming',
  );
  assert.match(
    dockSrc,
    /dismissEphemeralReplyRef\.current\s*=\s*null;\s*resetDismissedReceiptsRef\.current\s*=\s*null;\s*setDormantReceiptSuppressed\(false\);/,
    'SpiritOrbDock must reset receipt refs and dormant suppression when onOpenTextVenue is defined',
  );

  resetManagedAgentStoreForTest();

  const baseSession = {
    id: 'sess_gate',
    agentId: 'default-operator',
    title: 'Gate check',
    status: 'running' as const,
    provider: 'anthropic' as const,
    model: 'claude-sonnet-5-5',
    createdAt: 100,
    updatedAt: 200,
    messages: [],
  };

  try {
    // 1. Plain-text streaming turn in store
    applyManagedEventsToStoreForTest([
      { seq: 1, sessionId: 'sess_gate', timestamp: 1000, type: 'turn.started', turnId: 't1' },
      { seq: 2, sessionId: 'sess_gate', timestamp: 1005, type: 'text.delta', delta: 'Streaming plain reply.' },
    ]);

    // 1a. Standard desktop mode (`onOpenTextVenue` defined): overhead receipt stays unmounted
    const desktopRender = withHi0UiFenceRegexCounter(() =>
      renderToStaticMarkup(
        React.createElement(SpiritOrbDock, {
          visible: true,
          configured: true,
          initialStage: 'orb',
          session: baseSession,
          lastError: null,
          onOpenTextVenue: () => undefined,
          onSendPrompt: () => undefined,
          onCancel: () => undefined,
          onAnswerQuestion: () => undefined,
          onCreateNewSession: () => undefined,
          onOpenFullActivitySession: () => undefined,
          onOpenAgentSettings: () => undefined,
        }),
      ),
    );
    assert.doesNotMatch(desktopRender.result, /hi0-spirit-text-receipt/);
    assert.equal(desktopRender.fullFenceRegexCalls, 0);

    // 1b. Embed / voice bootstrap mode (`onOpenTextVenue` undefined): overhead receipt mounts and renders plain text
    const embedPlainRender = withHi0UiFenceRegexCounter(() =>
      renderToStaticMarkup(
        React.createElement(SpiritOrbDock, {
          visible: true,
          configured: true,
          initialStage: 'capsule',
          session: baseSession,
          lastError: null,
          onSendPrompt: () => undefined,
          onCancel: () => undefined,
          onAnswerQuestion: () => undefined,
          onCreateNewSession: () => undefined,
          onOpenFullActivitySession: () => undefined,
          onOpenAgentSettings: () => undefined,
        }),
      ),
    );
    assert.match(embedPlainRender.result, /hi0-spirit-text-receipt/);
    assert.match(embedPlainRender.result, /Streaming plain reply\./);
    assert.equal(
      embedPlainRender.fullFenceRegexCalls,
      0,
      'SpiritOrbOverheadReceipt should use reducer-tracked hi0UiFence without running HI0_UI_FENCE_RE',
    );

    // 2. Reducer flags a hi0-ui fence -> embed/bootstrap overhead receipt suppresses subtitle rendering
    applyManagedEventsToStoreForTest([
      {
        seq: 3,
        sessionId: 'sess_gate',
        timestamp: 1010,
        type: 'text.delta',
        delta: '\n```hi0-ui\n{"type":"card","title":"Live"}\n```',
      },
    ]);

    const embedFenceRender = withHi0UiFenceRegexCounter(() =>
      renderToStaticMarkup(
        React.createElement(SpiritOrbDock, {
          visible: true,
          configured: true,
          initialStage: 'capsule',
          session: baseSession,
          lastError: null,
          onSendPrompt: () => undefined,
          onCancel: () => undefined,
          onAnswerQuestion: () => undefined,
          onCreateNewSession: () => undefined,
          onOpenFullActivitySession: () => undefined,
          onOpenAgentSettings: () => undefined,
        }),
      ),
    );
    assert.doesNotMatch(
      embedFenceRender.result,
      /hi0-spirit-text-receipt/,
      'Overhead receipt must suppress streaming subtitle once reducer flags hi0-ui fence',
    );
    assert.equal(embedFenceRender.fullFenceRegexCalls, 0);
  } finally {
    resetManagedAgentStoreForTest();
  }
});

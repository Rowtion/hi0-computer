import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ManagedSessionEvent } from '../src/managed-agent/types';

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

test('createManagedSseEventBatcher coalesces 100 consecutive text.delta events into one frame flush with identical final snapshot', async () => {
  const { applyManagedEventToSnapshot } = await import('../src/managed-agent/managed-agent-reducer');
  const { createManagedSseEventBatcher } = await import('../src/managed-agent/managed-agent-sse');
  const {
    getManagedAgentSnapshot,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();
  const baseSnap = getManagedAgentSnapshot();

  const rafQueue: Array<{ id: number; cb: () => void }> = [];
  let nextRafId = 1;
  const timers = new Map<number, () => void>();
  let nextTimerId = 1;

  let batchedSnap = baseSnap;
  let flushCount = 0;

  const batcher = createManagedSseEventBatcher(
    (events) => {
      flushCount += 1;
      for (const ev of events) {
        batchedSnap = applyManagedEventToSnapshot(batchedSnap, ev);
      }
    },
    {
      requestAnimationFrame: (cb) => {
        const id = nextRafId++;
        rafQueue.push({ id, cb });
        return id;
      },
      cancelAnimationFrame: (id) => {
        const idx = rafQueue.findIndex((item) => item.id === id);
        if (idx >= 0) rafQueue.splice(idx, 1);
      },
      setTimeout: (cb) => {
        const id = nextTimerId++;
        timers.set(id, cb);
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (id) => {
        timers.delete(id as unknown as number);
      },
      isDocumentHidden: () => false,
    },
  );

  // Start turn immediately (non-delta event)
  const startEvent: ManagedSessionEvent = {
    seq: 1,
    sessionId: 's1',
    timestamp: 1000,
    type: 'turn.started',
    turnId: 'turn_1',
  };
  let unbatchedSnap = applyManagedEventToSnapshot(baseSnap, startEvent);
  batcher.push([startEvent]);
  assert.equal(flushCount, 1, 'turn.started must apply immediately');

  // Burst 100 consecutive text.delta events within a single animation frame
  flushCount = 0;
  for (let i = 0; i < 100; i++) {
    const ev: ManagedSessionEvent = {
      seq: i + 2,
      sessionId: 's1',
      timestamp: 1001 + i,
      type: 'text.delta',
      delta: `tok${i} `,
    };
    unbatchedSnap = applyManagedEventToSnapshot(unbatchedSnap, ev);
    batcher.push([ev]);
  }

  assert.equal(flushCount, 0, 'Deltas within a frame must be buffered until rAF fires');
  assert.equal(batcher.pendingCount(), 100);
  assert.equal(rafQueue.length, 1, 'Only one animation frame should be scheduled');

  // Fire animation frame once
  const frame = rafQueue.shift()!;
  frame.cb();

  assert.equal(flushCount, 1, '100 deltas in one frame must trigger exactly 1 store notification');
  assert.equal(batcher.pendingCount(), 0);
  assert.equal(timers.size, 0, 'Fallback timer must be cancelled after rAF flush');
  assert.equal(batchedSnap.lastSeq, unbatchedSnap.lastSeq);
  assert.equal(
    batchedSnap.streamingBySession.s1?.text,
    unbatchedSnap.streamingBySession.s1?.text,
  );
  assert.equal(batchedSnap.lastSeq, 101);
  batcher.dispose();
});

test('createManagedSseEventBatcher flushes buffered deltas strictly before lifecycle events (tool.started, turn.completed)', async () => {
  const { applyManagedEventToSnapshot } = await import('../src/managed-agent/managed-agent-reducer');
  const { createManagedSseEventBatcher } = await import('../src/managed-agent/managed-agent-sse');
  const {
    getManagedAgentSnapshot,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();
  const baseSnap = getManagedAgentSnapshot();

  const appliedOrder: string[] = [];
  let batchedSnap = baseSnap;

  const batcher = createManagedSseEventBatcher(
    (events) => {
      for (const ev of events) {
        appliedOrder.push(`${ev.seq}:${ev.type}`);
        batchedSnap = applyManagedEventToSnapshot(batchedSnap, ev);
      }
    },
    {
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      setTimeout: () => 1 as unknown as ReturnType<typeof setTimeout>,
      clearTimeout: () => {},
      isDocumentHidden: () => false,
    },
  );

  const sequence: ManagedSessionEvent[] = [
    { seq: 1, sessionId: 's1', timestamp: 1000, type: 'turn.started', turnId: 'turn_1' },
    { seq: 2, sessionId: 's1', timestamp: 1010, type: 'text.delta', delta: 'Part A ' },
    { seq: 3, sessionId: 's1', timestamp: 1015, type: 'thought.delta', delta: 'Thinking... ' },
    {
      seq: 4,
      sessionId: 's1',
      timestamp: 1020,
      type: 'tool.started',
      tool: {
        callId: 'c1',
        toolName: 'glob_files',
        status: 'running',
        startedAt: 1020,
      },
    },
    { seq: 5, sessionId: 's1', timestamp: 1030, type: 'text.delta', delta: 'Part B.' },
    { seq: 6, sessionId: 's1', timestamp: 1040, type: 'turn.completed', stopReason: 'end_turn' },
  ];

  let unbatchedSnap = baseSnap;
  for (const ev of sequence) {
    unbatchedSnap = applyManagedEventToSnapshot(unbatchedSnap, ev);
    batcher.push([ev]);
  }

  assert.deepEqual(appliedOrder, [
    '1:turn.started',
    '2:text.delta',
    '3:thought.delta',
    '4:tool.started',
    '5:text.delta',
    '6:turn.completed',
  ]);
  assert.equal(batcher.pendingCount(), 0);
  assert.deepEqual(batchedSnap, unbatchedSnap);
  batcher.dispose();
});

test('createManagedSseEventBatcher flushes via timer fallback in hidden tabs and Node environments without rAF, and on stream close', async () => {
  const { createManagedSseEventBatcher } = await import('../src/managed-agent/managed-agent-sse');

  // 1. Hidden tab uses timer fallback without scheduling rAF
  let rafCalled = 0;
  let timerCb: (() => void) | null = null;
  const hiddenFlushed: number[] = [];
  const hiddenBatcher = createManagedSseEventBatcher(
    (events) => hiddenFlushed.push(...events.map((e) => e.seq ?? 0)),
    {
      requestAnimationFrame: () => {
        rafCalled += 1;
        return 1;
      },
      setTimeout: (cb) => {
        timerCb = cb;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: () => {
        timerCb = null;
      },
      isDocumentHidden: () => true,
    },
  );

  hiddenBatcher.push([
    { seq: 10, sessionId: 's1', timestamp: 100, type: 'text.delta', delta: 'bg' },
  ]);
  assert.equal(rafCalled, 0, 'Hidden tab must not rely on paused requestAnimationFrame');
  assert.ok(timerCb, 'Hidden tab must schedule timer fallback');
  (timerCb as () => void)();
  assert.deepEqual(hiddenFlushed, [10]);
  hiddenBatcher.dispose();

  // 2. Real Node timer fallback when requestAnimationFrame is undefined
  const nodeFlushed: number[] = [];
  const nodeBatcher = createManagedSseEventBatcher(
    (events) => nodeFlushed.push(...events.map((e) => e.seq ?? 0)),
    { hiddenDelayMs: 5 },
  );
  nodeBatcher.push([
    { seq: 20, sessionId: 's1', timestamp: 200, type: 'text.delta', delta: 'node' },
  ]);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(nodeFlushed, [20]);

  // 3. Explicit flush() on stream close drains remaining deltas synchronously
  nodeBatcher.push([
    { seq: 21, sessionId: 's1', timestamp: 210, type: 'text.delta', delta: 'closing' },
  ]);
  assert.equal(nodeBatcher.pendingCount(), 1);
  nodeBatcher.flush();
  assert.deepEqual(nodeFlushed, [20, 21]);
  assert.equal(nodeBatcher.pendingCount(), 0);
  nodeBatcher.dispose();
});

test('applyManagedEventToSnapshot preserves sessionDetails[sid] reference and avoids sorting sessions on text.delta', async () => {
  const { applyManagedEventToSnapshot } = await import('../src/managed-agent/managed-agent-reducer');
  const {
    getManagedAgentSnapshot,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();
  let snap = getManagedAgentSnapshot();
  snap = {
    ...snap,
    sessions: [
      {
        id: 's1',
        agentId: 'default-operator',
        title: 'Active session',
        status: 'running',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        createdAt: 2000,
        updatedAt: 2000,
      },
      {
        id: 's2',
        agentId: 'default-operator',
        title: 'Older session',
        status: 'idle',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        createdAt: 1000,
        updatedAt: 1000,
      },
    ],
    sessionDetails: {
      s1: {
        id: 's1',
        agentId: 'default-operator',
        title: 'Active session',
        status: 'running',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        createdAt: 2000,
        updatedAt: 2000,
        messages: [
          {
            id: 'm1',
            sessionId: 's1',
            role: 'assistant',
            text: 'Earlier turn',
            createdAt: 1900,
          },
        ],
      },
    },
  };

  const prevSessions = snap.sessions;
  const prevDetailsMap = snap.sessionDetails;
  const prevDetailS1 = snap.sessionDetails.s1;
  const prevMessages = snap.sessionDetails.s1.messages;

  const originalSort = Array.prototype.sort;
  let sortCalls = 0;
  Array.prototype.sort = function (...args: Parameters<typeof Array.prototype.sort>) {
    sortCalls += 1;
    return originalSort.apply(this, args);
  };

  try {
    for (let i = 1; i <= 25; i++) {
      snap = applyManagedEventToSnapshot(snap, {
        seq: i,
        sessionId: 's1',
        timestamp: 2000 + i,
        type: 'text.delta',
        delta: `chunk-${i} `,
      });
    }
  } finally {
    Array.prototype.sort = originalSort;
  }

  assert.equal(sortCalls, 0, 'sessions must not be re-sorted when ordering does not change');
  assert.equal(
    snap.sessions,
    prevSessions,
    'sessions array must not be cloned on text.delta when session is already running',
  );
  assert.equal(
    snap.sessionDetails,
    prevDetailsMap,
    'sessionDetails map must not be cloned on text.delta',
  );
  assert.equal(
    snap.sessionDetails.s1,
    prevDetailS1,
    'sessionDetails[sid] must preserve object reference on text.delta',
  );
  assert.equal(snap.sessionDetails.s1.messages, prevMessages);
  assert.equal(snap.sessions[0]?.id, 's1');
  assert.ok(snap.streamingBySession.s1?.text.includes('chunk-25'));
});

test('ManagedMarkdown and CodeFenceBlock are wrapped in React.memo and preserve exact rendered markup', async () => {
  const { ManagedMarkdown, renderManagedMarkdownBlocks } = await import(
    '../src/managed-agent/ManagedMarkdown'
  );

  const REACT_MEMO_TYPE = Symbol.for('react.memo');
  assert.equal(
    (ManagedMarkdown as unknown as { $$typeof?: symbol }).$$typeof,
    REACT_MEMO_TYPE,
    'ManagedMarkdown must be wrapped in React.memo',
  );

  const md = [
    '## Summary',
    '',
    '```typescript',
    'export const answer: number = 42; // ok',
    '```',
    '',
    'See [Hi0](https://hi0.dev) and [bad](javascript:alert(1)).',
  ].join('\n');

  const blocks = renderManagedMarkdownBlocks(md);
  const codeBlockEl = blocks.find(
    (b) => React.isValidElement(b) && typeof b.type === 'object' && b.type !== null,
  ) as React.ReactElement | undefined;
  assert.ok(codeBlockEl, 'Expected fenced code block element');
  assert.equal(
    (codeBlockEl.type as unknown as { $$typeof?: symbol }).$$typeof,
    REACT_MEMO_TYPE,
    'CodeFenceBlock must be wrapped in React.memo',
  );

  const html = renderToStaticMarkup(
    React.createElement(ManagedMarkdown, { text: md, className: 'hi0-msess__markdown' }),
  );
  assert.ok(html.includes('class="hi0-mmd hi0-msess__markdown"'));
  assert.ok(html.includes('class="hi0-mmd__codeblock"'));
  assert.ok(html.includes('class="hi0-tok-kw">export</span>'));
  assert.ok(html.includes('class="hi0-tok-num">42</span>'));
  assert.ok(html.includes('class="hi0-tok-cmt">// ok</span>'));
  assert.ok(html.includes('href="https://hi0.dev"'));
  assert.ok(!html.includes('javascript:alert(1)'));
});

test('renderManagedMarkdownBlocks incremental cache matches full renderToStaticMarkup across 1-byte, 7-byte, and 50-byte chunks and reuses completed block nodes', async () => {
  const { renderManagedMarkdownBlocks } = await import('../src/managed-agent/ManagedMarkdown');
  const { createIncrementalMarkdownBlockCache } = await import('../src/lib/markdown-blocks');

  const fixture = [
    '# Streaming Heading',
    '',
    'Paragraph with **bold**, *italic*, `inline()`, and [Hi0](https://hi0.dev).',
    '',
    '| Col A | Col B |',
    '| --- | ---: |',
    '| alpha | **10** |',
    '| beta | `20` |',
    '',
    '- [x] Parent task',
    '  - Nested bullet',
    '',
    '- [ ] Continued task after blank line',
    '',
    '```ts',
    'export const x: number = 1;',
    'const y = x + 2;',
    '```',
    '',
    '```hi0-ui',
    '{"id":"demo","title":"Demo","root":{"type":"text","text":"hello"}}',
    '```',
    '',
    '```python',
    'def open_fence():',
    '    return 42',
  ].join('\n');

  for (const chunkSize of [1, 7, 50]) {
    const cache = createIncrementalMarkdownBlockCache();
    for (let pos = chunkSize; pos <= fixture.length; pos += chunkSize) {
      const slice = fixture.slice(0, pos).trim();
      if (!slice) continue;
      const incNodes = renderManagedMarkdownBlocks(slice, cache);
      const fullNodes = renderManagedMarkdownBlocks(slice);
      const incHtml = renderToStaticMarkup(React.createElement('div', { className: 'hi0-mmd' }, incNodes));
      const fullHtml = renderToStaticMarkup(React.createElement('div', { className: 'hi0-mmd' }, fullNodes));
      assert.equal(
        incHtml,
        fullHtml,
        `Rendered HTML diverged at chunkSize=${chunkSize}, pos=${pos}`,
      );
    }
  }

  // Verify completed block ReactNodes keep exact object identity on subsequent append deltas
  const cache = createIncrementalMarkdownBlockCache();
  const s1 = '# Title\n\nCompleted **paragraph**.\n\n```hi0-ui\n{"id":"u1","title":"U1","root":{"type":"text","text":"a"}}\n```\n\nTrailing';
  const nodes1 = renderManagedMarkdownBlocks(s1, cache);
  const nodes2 = renderManagedMarkdownBlocks(`${s1} more words`, cache);

  assert.equal(nodes2.length, nodes1.length);
  assert.equal(nodes2[0], nodes1[0], 'Completed heading ReactNode must be reused');
  assert.equal(nodes2[1], nodes1[1], 'Completed paragraph ReactNode must be reused');
  assert.equal(nodes2[2], nodes1[2], 'Completed hi0-ui ReactNode must be reused');
  assert.notEqual(nodes2[3], nodes1[3], 'Active trailing paragraph must update');

  // Verify non-monotonic switch resets cache and matches full render
  const switched = '## New Session\n\nSwitched content.';
  const switchedNodes = renderManagedMarkdownBlocks(switched, cache);
  assert.equal(
    renderToStaticMarkup(React.createElement('div', null, switchedNodes)),
    renderToStaticMarkup(React.createElement('div', null, renderManagedMarkdownBlocks(switched))),
  );
});

test('createManagedSseEventBatcher coalesces consecutive sidecar.delta events into one frame flush and flushes in order before sidecar.completed', async () => {
  const { applyManagedEventToSnapshot } = await import('../src/managed-agent/managed-agent-reducer');
  const { createManagedSseEventBatcher } = await import('../src/managed-agent/managed-agent-sse');
  const {
    getManagedAgentSnapshot,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();
  const baseSnap = getManagedAgentSnapshot();

  const rafQueue: Array<{ id: number; cb: () => void }> = [];
  let nextRafId = 1;
  const timers = new Map<number, () => void>();
  let nextTimerId = 1;

  let batchedSnap = baseSnap;
  let flushCount = 0;
  const appliedOrder: string[] = [];

  const batcher = createManagedSseEventBatcher(
    (events) => {
      flushCount += 1;
      for (const ev of events) {
        appliedOrder.push(`${ev.seq}:${ev.type}`);
        batchedSnap = applyManagedEventToSnapshot(batchedSnap, ev);
      }
    },
    {
      requestAnimationFrame: (cb) => {
        const id = nextRafId++;
        rafQueue.push({ id, cb });
        return id;
      },
      cancelAnimationFrame: (id) => {
        const idx = rafQueue.findIndex((item) => item.id === id);
        if (idx >= 0) rafQueue.splice(idx, 1);
      },
      setTimeout: (cb) => {
        const id = nextTimerId++;
        timers.set(id, cb);
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (id) => {
        timers.delete(id as unknown as number);
      },
      isDocumentHidden: () => false,
    },
  );

  // 1. sidecar.started flushes immediately
  const startEv: ManagedSessionEvent = {
    seq: 1,
    sessionId: 's1',
    timestamp: 1000,
    type: 'sidecar.started',
    queryId: 'q1',
    question: 'Status?',
  };
  let unbatchedSnap = applyManagedEventToSnapshot(baseSnap, startEv);
  batcher.push([startEv]);
  assert.equal(flushCount, 1, 'sidecar.started must flush immediately');

  // 2. Burst 20 sidecar.delta events within one frame
  flushCount = 0;
  for (let i = 0; i < 20; i++) {
    const deltaEv: ManagedSessionEvent = {
      seq: i + 2,
      sessionId: 's1',
      timestamp: 1001 + i,
      type: 'sidecar.delta',
      queryId: 'q1',
      delta: `s${i} `,
    };
    unbatchedSnap = applyManagedEventToSnapshot(unbatchedSnap, deltaEv);
    batcher.push([deltaEv]);
  }
  assert.equal(flushCount, 0, 'sidecar.delta events must buffer until rAF fires');
  assert.equal(batcher.pendingCount(), 20);
  assert.equal(rafQueue.length, 1, 'Only one rAF should be scheduled for sidecar.delta burst');

  // Fire rAF once -> all 20 deltas flush in one batch
  rafQueue.shift()!.cb();
  assert.equal(flushCount, 1, '20 sidecar.delta events must flush in a single frame notification');
  assert.equal(batcher.pendingCount(), 0);
  assert.equal(timers.size, 0);
  assert.equal(
    batchedSnap.sidecarBySession.s1?.[0]?.answer,
    unbatchedSnap.sidecarBySession.s1?.[0]?.answer,
  );

  // 3. Buffer more sidecar.delta tokens, then send sidecar.completed -> deltas flush strictly before completed
  const tailDelta: ManagedSessionEvent = {
    seq: 22,
    sessionId: 's1',
    timestamp: 1030,
    type: 'sidecar.delta',
    queryId: 'q1',
    delta: 'done.',
  };
  const completeEv: ManagedSessionEvent = {
    seq: 23,
    sessionId: 's1',
    timestamp: 1040,
    type: 'sidecar.completed',
    queryId: 'q1',
    question: 'Status?',
    answer: `${unbatchedSnap.sidecarBySession.s1?.[0]?.answer ?? ''}done.`,
    durationMs: 40,
  };
  unbatchedSnap = applyManagedEventToSnapshot(unbatchedSnap, tailDelta);
  unbatchedSnap = applyManagedEventToSnapshot(unbatchedSnap, completeEv);
  batcher.push([tailDelta]);
  assert.equal(batcher.pendingCount(), 1);
  batcher.push([completeEv]);

  assert.equal(batcher.pendingCount(), 0);
  assert.equal(appliedOrder[appliedOrder.length - 2], '22:sidecar.delta');
  assert.equal(appliedOrder[appliedOrder.length - 1], '23:sidecar.completed');
  assert.deepEqual(batchedSnap, unbatchedSnap);
  batcher.dispose();
});

test('split store slices keep shell snapshot and action references stable across text.delta, thought.delta, and sidecar.delta bursts', async () => {
  const {
    applyManagedEventsToStoreForTest,
    getManagedAgentShellSnapshot,
    getManagedAgentStreamingSnapshot,
    MANAGED_AGENT_ACTIONS,
    resetManagedAgentStoreForTest,
    subscribeManagedAgentShell,
    subscribeManagedAgentStreaming,
    useManagedAgentActions,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();

  let shellNotifications = 0;
  let streamingNotifications = 0;
  const unsubShell = subscribeManagedAgentShell(() => {
    shellNotifications += 1;
  });
  const unsubStreaming = subscribeManagedAgentStreaming(() => {
    streamingNotifications += 1;
  });

  try {
    // Turn start updates both shell (session status) and streaming (new streaming turn)
    applyManagedEventsToStoreForTest([
      {
        seq: 1,
        sessionId: 's1',
        timestamp: 1000,
        type: 'turn.started',
        turnId: 'turn_1',
        userMessage: {
          id: 'u1',
          sessionId: 's1',
          role: 'user',
          text: 'Explain quantum computing',
          createdAt: 1000,
        },
      },
    ]);

    assert.equal(shellNotifications, 1, 'turn.started must notify shell subscribers');
    assert.equal(streamingNotifications, 1, 'turn.started must notify streaming subscribers');

    const shellBeforeDeltas = getManagedAgentShellSnapshot();
    const actionsBeforeDeltas = useManagedAgentActions();
    assert.equal(actionsBeforeDeltas, MANAGED_AGENT_ACTIONS);

    shellNotifications = 0;
    streamingNotifications = 0;

    // Burst text.delta, thought.delta, and sidecar.delta events
    for (let i = 0; i < 30; i++) {
      applyManagedEventsToStoreForTest([
        { seq: 2 + i * 3, sessionId: 's1', timestamp: 1100 + i, type: 'text.delta', delta: `t${i} ` },
      ]);
      applyManagedEventsToStoreForTest([
        { seq: 3 + i * 3, sessionId: 's1', timestamp: 1100 + i, type: 'thought.delta', delta: `r${i} ` },
      ]);
      applyManagedEventsToStoreForTest([
        {
          seq: 4 + i * 3,
          sessionId: 's1',
          timestamp: 1100 + i,
          type: 'sidecar.delta',
          queryId: 'q1',
          delta: `sc${i} `,
        },
      ]);
    }

    assert.equal(
      shellNotifications,
      0,
      'Shell subscribers must receive ZERO notifications during text.delta, thought.delta, and sidecar.delta bursts',
    );
    assert.equal(
      getManagedAgentShellSnapshot(),
      shellBeforeDeltas,
      'Shell snapshot reference must remain identical across streaming deltas',
    );
    assert.equal(
      getManagedAgentShellSnapshot().sessions,
      shellBeforeDeltas.sessions,
      'sessions array reference must remain identical across streaming deltas',
    );
    assert.equal(
      useManagedAgentActions(),
      actionsBeforeDeltas,
      'Action callback bag reference must remain identical across streaming deltas',
    );
    assert.equal(streamingNotifications, 90, 'Streaming subscribers must receive every flushed delta');

    const streamSnap = getManagedAgentStreamingSnapshot();
    assert.ok(streamSnap.streamingBySession.s1?.text.includes('t29 '));
    assert.ok(streamSnap.streamingBySession.s1?.thought.includes('r29 '));
    assert.ok(streamSnap.sidecarBySession.s1?.[0]?.answer.includes('sc29 '));

    // turn.completed updates shell snapshot with final lastMessagePreview and clears streaming state
    applyManagedEventsToStoreForTest([
      {
        seq: 200,
        sessionId: 's1',
        timestamp: 2000,
        type: 'turn.completed',
        status: 'idle',
        message: {
          id: 'a1',
          sessionId: 's1',
          role: 'assistant',
          text: 'Final summary answer.',
          createdAt: 2000,
        },
      },
    ]);

    assert.equal(shellNotifications, 1, 'turn.completed must notify shell subscribers');
    const shellAfterComplete = getManagedAgentShellSnapshot();
    assert.notEqual(shellAfterComplete, shellBeforeDeltas);
    assert.equal(shellAfterComplete.sessions[0]?.lastMessagePreview, 'Final summary answer.');
    assert.equal(getManagedAgentStreamingSnapshot().streamingBySession.s1, undefined);
  } finally {
    unsubShell();
    unsubStreaming();
    resetManagedAgentStoreForTest();
  }
});

test('ManagedLiveThought leaf renders streaming thought from store slice and App.tsx does not subscribe to stageStreaming or stageSidecar', async () => {
  const { readFileSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const { ManagedLiveThought } = await import('../src/managed-agent/ManagedLiveThought');
  const {
    applyManagedEventsToStoreForTest,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();
  try {
    applyManagedEventsToStoreForTest([
      { seq: 1, sessionId: 's_leaf', timestamp: 1000, type: 'turn.started', turnId: 't_leaf' },
      {
        seq: 2,
        sessionId: 's_leaf',
        timestamp: 1005,
        type: 'thought.delta',
        delta: 'Checking workspace files before editing.',
      },
    ]);

    const bannerHtml = renderToStaticMarkup(
      React.createElement(ManagedLiveThought, {
        sessionId: 's_leaf',
        running: true,
        variant: 'banner',
      }),
    );
    assert.ok(bannerHtml.includes('hi0-spatial-task-window__thought'));
    assert.ok(bannerHtml.includes('Checking workspace files before editing.'));

    const inlineFallbackHtml = renderToStaticMarkup(
      React.createElement(ManagedLiveThought, {
        sessionId: 's_other',
        running: true,
        variant: 'inline',
        fallback: 'Thinking...',
      }),
    );
    assert.equal(inlineFallbackHtml, 'Thinking...');

    // Verify App.tsx uses useManagedAgentShell + useManagedAgentActions and has zero stageStreaming/stageSidecar reads
    const appSrc = readFileSync(
      resolve(import.meta.dirname, '../src/App.tsx'),
      'utf8',
    );
    assert.ok(appSrc.includes('useManagedAgentShell(!embedMode)'));
    assert.ok(appSrc.includes('useManagedAgentActions()'));
    assert.equal(appSrc.includes('stageStreaming'), false, 'App.tsx must not read stageStreaming');
    assert.equal(appSrc.includes('stageSidecar'), false, 'App.tsx must not read stageSidecar');
  } finally {
    resetManagedAgentStoreForTest();
  }
});

test('ManagedSessionDetailView splits history and streaming replay memos with stable index maps across 50 historical turns', async (t) => {
  const { spawn } = await import('node:child_process');
  const { existsSync, mkdtempSync, readFileSync, rmSync } = await import('node:fs');
  const { createServer: createNetServer } = await import('node:net');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { createServer: createViteServer } = await import('vite');
  const { applyManagedEventToSnapshot } = await import('../src/managed-agent/managed-agent-reducer');
  const { collectSessionReplayFrames, collectToolTraceReplayFrames } = await import(
    '../src/managed-agent/session-export'
  );
  const { getManagedAgentSnapshot, resetManagedAgentStoreForTest } = await import(
    '../src/managed-agent/useManagedAgent'
  );

  // 1. Structural & reducer reference-stability check (runs in all environments)
  const consoleRoot = resolve(import.meta.dirname, '..');
  const detailViewSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/ManagedSessionDetailView.tsx'),
    'utf8',
  );
  assert.ok(detailViewSrc.includes('const historyReplayFrames = useMemo('));
  assert.ok(detailViewSrc.includes('const historyFrameIndexByKey = useMemo('));
  assert.ok(detailViewSrc.includes('const streamingReplayFrames = useMemo('));
  assert.ok(detailViewSrc.includes('frameIndexByKey={historyFrameIndexByKey}'));
  assert.ok(detailViewSrc.includes('frameIndexByKey={frameIndexByKey}'));

  resetManagedAgentStoreForTest();
  const sid = 'sess_split_replay_50';
  const baseMessages = Array.from({ length: 50 }, (_, idx) => ({
    id: `hist_msg_${idx}`,
    sessionId: sid,
    role: 'assistant' as const,
    text: `Historical turn ${idx + 1} summary.`,
    createdAt: 1_700_000_000_000 + idx * 1000,
    toolTraces: [
      {
        callId: `hist_call_${idx}`,
        toolName: 'hi0_screenshot',
        status: 'completed' as const,
        startedAt: 1_700_000_000_000 + idx * 1000,
        endedAt: 1_700_000_000_250 + idx * 1000,
        inputPreview: JSON.stringify({ step: idx + 1 }),
        outputPreview: JSON.stringify({ ok: true, step: idx + 1 }),
        screenshots: [
          {
            id: `hist_shot_${idx}`,
            filename: `hist_${idx}.png`,
            mimeType: 'image/png',
            bytes: 1024 + idx,
            capturedAt: 1_700_000_000_250 + idx * 1000,
          },
        ],
      },
    ],
  }));

  let snap = getManagedAgentSnapshot();
  snap = {
    ...snap,
    sessions: [
      {
        id: sid,
        agentId: 'default-operator',
        title: 'Long Session Replay Memo Test',
        status: 'running',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_050_000,
      },
    ],
    sessionDetails: {
      [sid]: {
        id: sid,
        agentId: 'default-operator',
        title: 'Long Session Replay Memo Test',
        status: 'running',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_050_000,
        messages: baseMessages,
      },
    },
  };

  snap = applyManagedEventToSnapshot(snap, {
    seq: 1,
    sessionId: sid,
    timestamp: 1_700_000_060_000,
    type: 'turn.started',
    turnId: 'turn_live',
  });
  const toolsAfterStart = snap.streamingBySession[sid]?.tools;
  snap = applyManagedEventToSnapshot(snap, {
    seq: 2,
    sessionId: sid,
    timestamp: 1_700_000_060_100,
    type: 'text.delta',
    delta: 'Hello ',
  });
  snap = applyManagedEventToSnapshot(snap, {
    seq: 3,
    sessionId: sid,
    timestamp: 1_700_000_060_200,
    type: 'thought.delta',
    delta: 'Reasoning ',
  });
  assert.equal(snap.sessionDetails[sid]?.messages, baseMessages);
  assert.equal(snap.streamingBySession[sid]?.tools, toolsAfterStart);

  snap = applyManagedEventToSnapshot(snap, {
    seq: 4,
    sessionId: sid,
    timestamp: 1_700_000_060_300,
    type: 'tool.started',
    tool: {
      callId: 'stream_call_0',
      toolName: 'hi0_screenshot',
      status: 'running',
      startedAt: 1_700_000_060_300,
      inputPreview: '{"scope":"desktop"}',
    },
  });
  snap = applyManagedEventToSnapshot(snap, {
    seq: 5,
    sessionId: sid,
    timestamp: 1_700_000_060_500,
    type: 'tool.completed',
    tool: {
      callId: 'stream_call_0',
      toolName: 'hi0_screenshot',
      status: 'completed',
      startedAt: 1_700_000_060_300,
      endedAt: 1_700_000_060_500,
      inputPreview: '{"scope":"desktop"}',
      outputPreview: '{"ok":true}',
      screenshots: [
        {
          id: 'stream_shot_0',
          filename: 'stream_0.png',
          mimeType: 'image/png',
          bytes: 2048,
          capturedAt: 1_700_000_060_400,
        },
        {
          id: 'stream_shot_1',
          filename: 'stream_1.png',
          mimeType: 'image/png',
          bytes: 2049,
          capturedAt: 1_700_000_060_500,
        },
      ],
    },
  });
  assert.equal(snap.sessionDetails[sid]?.messages, baseMessages);

  const expectedUnified = collectSessionReplayFrames(
    snap.sessionDetails[sid]!,
    snap.streamingBySession[sid]!,
    new Map(),
    'en',
  );
  assert.equal(expectedUnified.length, 52);
  const splitHistory = baseMessages.flatMap((m, idx) =>
    collectToolTraceReplayFrames(sid, m.toolTraces, new Map(), 'en', idx),
  );
  const splitStreaming = collectToolTraceReplayFrames(
    sid,
    snap.streamingBySession[sid]!.tools,
    new Map(),
    'en',
    splitHistory.length,
  );
  assert.deepEqual([...splitHistory, ...splitStreaming], expectedUnified);

  // 2. Real browser React reconciliation test (verifies 0 historical re-renders, live ToolTracesList memoization, and StepReplayModal indexing)
  const chromeBin = [
    process.env.CHROME_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ]
    .filter((p): p is string => Boolean(p))
    .find((p) => existsSync(p));

  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available for real React render-count verification');
    return;
  }

  const allocateFreePort = (): Promise<number> =>
    new Promise((res, rej) => {
      const srv = createNetServer();
      srv.unref();
      srv.on('error', rej);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        if (!addr || typeof addr !== 'object') {
          srv.close(() => rej(new Error('Failed to allocate port')));
          return;
        }
        const { port } = addr;
        srv.close((err) => (err ? rej(err) : res(port)));
      });
    });

  const waitFor = async <T>(
    fn: () => Promise<T>,
    predicate: (v: T) => boolean,
    timeoutMs = 15_000,
  ): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await fn();
      if (predicate(value)) return value;
      await new Promise((r) => setTimeout(r, 25));
    }
    return fn();
  };

  const harnessCode = `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, MotionConfig, domAnimation } from 'motion/react';
import '/src/styles/global.css';
import '/src/managed-agent/managed-session-view.css';
import { I18nProvider } from '/src/i18n/index.tsx';
import { ActionFeedbackProvider } from '/src/lib/action-feedback.tsx';
import { LiveAnnouncerProvider } from '/src/ui/index.tsx';
import { ManagedSessionDetailView } from '/src/managed-agent/ManagedSessionDetailView.tsx';
import { applyManagedEventToSnapshot } from '/src/managed-agent/managed-agent-reducer.ts';
import { collectSessionReplayFrames } from '/src/managed-agent/session-export.ts';

window.__HARNESS_ERRORS__ = [];
window.addEventListener('error', (e) => window.__HARNESS_ERRORS__.push(String(e.message || e.error)));
window.addEventListener('unhandledrejection', (e) => window.__HARNESS_ERRORS__.push(String(e.reason)));
window.__REPLAY_METRICS__ = {
  historyTurnRenders: 0,
  historyToolTracesRenders: 0,
  streamingToolTracesRenders: 0,
  historyTraceParses: 0,
  streamingTraceParses: 0,
};

const sid = 'sess_split_replay_50';
const baseMessages = Array.from({ length: 50 }, (_, idx) => ({
  id: 'hist_msg_' + idx,
  sessionId: sid,
  role: 'assistant',
  text: 'Historical turn ' + (idx + 1) + ' summary.',
  createdAt: 1700000000000 + idx * 1000,
  toolTraces: [
    {
      callId: 'hist_call_' + idx,
      toolName: 'hi0_screenshot',
      status: 'completed',
      startedAt: 1700000000000 + idx * 1000,
      endedAt: 1700000000250 + idx * 1000,
      inputPreview: JSON.stringify({ step: idx + 1 }),
      outputPreview: JSON.stringify({ ok: true, step: idx + 1 }),
      screenshots: [
        {
          id: 'hist_shot_' + idx,
          filename: 'hist_' + idx + '.png',
          mimeType: 'image/png',
          bytes: 1024 + idx,
          capturedAt: 1700000000250 + idx * 1000,
        },
      ],
    },
  ],
}));

const initialSnap = {
  connected: true,
  lastSeq: 0,
  loading: false,
  config: null,
  sessions: [
    {
      id: sid,
      agentId: 'default-operator',
      title: 'Long Session Replay Memo Test',
      status: 'running',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      createdAt: 1700000000000,
      updatedAt: 1700000050000,
    },
  ],
  activeSession: null,
  stageSessionId: sid,
  stageDismissedUpdatedAt: null,
  sessionDetails: {
    [sid]: {
      id: sid,
      agentId: 'default-operator',
      title: 'Long Session Replay Memo Test',
      status: 'running',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      createdAt: 1700000000000,
      updatedAt: 1700000050000,
      messages: baseMessages,
    },
  },
  streamingBySession: {},
  heartbeatsBySession: {},
  sidecarBySession: {},
  lastError: null,
};

const EMPTY_OUTPUTS = [];
const EMPTY_OUTPUTS_MAP = new Map();
const noopAsync = async () => {};

function Harness() {
  const [snap, setSnap] = useState(initialSnap);

  useEffect(() => {
    window.__DISPATCH_EVENTS__ = (events) => {
      setSnap((prev) => {
        let next = prev;
        for (const ev of events) {
          next = applyManagedEventToSnapshot(next, ev);
        }
        return next;
      });
    };
    window.__GET_EXPECTED_FRAMES__ = () =>
      collectSessionReplayFrames(
        snap.sessionDetails[sid] ?? null,
        snap.streamingBySession[sid] ?? null,
        EMPTY_OUTPUTS_MAP,
        'en',
      ).map((f) => ({ key: f.key, frameIndex: f.frameIndex, imageUrl: f.imageUrl }));
  }, [snap]);

  return (
    <I18nProvider>
      <ActionFeedbackProvider>
        <LiveAnnouncerProvider>
          <MotionConfig reducedMotion="user">
            <LazyMotion features={domAnimation}>
              <ManagedSessionDetailView
                configured={true}
                session={snap.sessionDetails[sid] ?? null}
                streaming={snap.streamingBySession[sid] ?? null}
                lastError={null}
                taskOutputs={EMPTY_OUTPUTS}
                outputsByRel={EMPTY_OUTPUTS_MAP}
                onSendPrompt={noopAsync}
                onCancel={noopAsync}
                onDelete={noopAsync}
                onCreateSession={noopAsync}
                onAnswerQuestion={noopAsync}
              />
            </LazyMotion>
          </MotionConfig>
        </LiveAnnouncerProvider>
      </ActionFeedbackProvider>
    </I18nProvider>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
`;

  const vitePort = await allocateFreePort();
  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-split-replay-chrome-'));
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-split-replay'),
    logLevel: 'silent',
    server: {
      port: vitePort,
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'split-replay-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__split_replay_test__.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__split_replay_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__split_replay_test__.tsx') return '/__split_replay_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__split_replay_test__.tsx') return harnessCode;
          return null;
        },
        transform(code, id) {
          if (id.endsWith('/src/managed-agent/ManagedSessionDetailView.tsx')) {
            let instrumented = code.replace(
              'const { t, tp } = useI18n();\n  const thoughtPanelId = useId();',
              'if (typeof window !== "undefined" && window.__REPLAY_METRICS__) { window.__REPLAY_METRICS__.historyTurnRenders += 1; }\n  const { t, tp } = useI18n();\n  const thoughtPanelId = useId();',
            );
            instrumented = instrumented.replace(
              'const { t, tp, locale } = useI18n();\n  const [expandedIds, setExpandedIds] = useState',
              'if (typeof window !== "undefined" && window.__REPLAY_METRICS__) { if (traces.some((tr) => tr.callId.startsWith("stream_"))) { window.__REPLAY_METRICS__.streamingToolTracesRenders += 1; } else { window.__REPLAY_METRICS__.historyToolTracesRenders += 1; } }\n  const { t, tp, locale } = useI18n();\n  const [expandedIds, setExpandedIds] = useState',
            );
            return instrumented;
          }
          if (id.endsWith('/src/lib/task-history-model.ts')) {
            return code.replace(
              '  const actionLabel = humanizeToolAction(trace.toolName, locale);',
              '  if (typeof window !== "undefined" && window.__REPLAY_METRICS__) { if (trace.callId.startsWith("hist_")) window.__REPLAY_METRICS__.historyTraceParses += 1; else if (trace.callId.startsWith("stream_")) window.__REPLAY_METRICS__.streamingTraceParses += 1; }\n  const actionLabel = humanizeToolAction(trace.toolName, locale);',
            );
          }
          return null;
        },
      },
    ],
  });

  let chrome: ReturnType<typeof spawn> | null = null;
  let ws: WebSocket | null = null;
  try {
    await vite.listen();
    const addr = vite.httpServer?.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const cdpPort = await allocateFreePort();
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--window-size=1280,900',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/__split_replay_test__.html`,
      ],
      { stdio: 'ignore' },
    );

    const targets = await waitFor(
      async () => {
        try {
          const r = await fetch(`http://127.0.0.1:${cdpPort}/json`);
          if (!r.ok) return [];
          return (await r.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
        } catch {
          return [];
        }
      },
      (list) => list.some((item) => item.type === 'page' && Boolean(item.webSocketDebuggerUrl)),
      10_000,
    );
    const pageTarget = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl);

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => rej(new Error('CDP WebSocket connect timeout')), 10_000);
      ws!.addEventListener('open', () => {
        clearTimeout(timer);
        res();
      });
      ws!.addEventListener('error', (err) => {
        clearTimeout(timer);
        rej(new Error(String(err)));
      });
    });

    let nextId = 1;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
          else entry.resolve(msg.result);
        }
      }
    });

    const cdpSend = <T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> => {
      const id = nextId++;
      return new Promise<T>((res, rej) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`CDP timeout: ${method}`));
        }, 15_000);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            res(v as T);
          },
          reject: (e) => {
            clearTimeout(timer);
            rej(e);
          },
        });
        ws!.send(JSON.stringify({ id, method, params: params ?? {} }));
      });
    };

    const cdpEval = async <T = unknown>(expression: string): Promise<T> => {
      const res = await cdpSend<{
        result?: { value?: T };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) {
        throw new Error(
          res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Eval error',
        );
      }
      return res.result?.value as T;
    };

    await cdpSend('Runtime.enable');
    const mounted = await waitFor(
      () =>
        cdpEval<boolean>(
          `Boolean(document.querySelectorAll('.hi0-msess__turn-group').length === 50 && typeof window.__DISPATCH_EVENTS__ === 'function')`,
        ),
      Boolean,
      25_000,
    );
    if (!mounted) {
      const diag = await cdpEval<string>(`JSON.stringify(window.__HARNESS_ERRORS__ ?? [])`);
      assert.fail(`Harness failed to mount 50 turns: ${diag}`);
    }

    // Verify initial header replay count is 50 and instrumentation recorded initial renders & parses
    const initialBadge = await cdpEval<string>(
      `document.querySelector('.hi0-msess__action-count')?.textContent?.trim() ?? ''`,
    );
    assert.equal(initialBadge, '50');
    const initialMetrics = await cdpEval<{
      historyTurnRenders: number;
      historyToolTracesRenders: number;
      historyTraceParses: number;
    }>(`window.__REPLAY_METRICS__`);
    assert.ok(
      initialMetrics.historyTurnRenders >= 50,
      `Expected >= 50 initial historical turn renders, got ${initialMetrics.historyTurnRenders}`,
    );
    assert.ok(
      initialMetrics.historyToolTracesRenders >= 50,
      `Expected >= 50 initial historical ToolTracesList renders, got ${initialMetrics.historyToolTracesRenders}`,
    );
    assert.ok(
      initialMetrics.historyTraceParses >= 50,
      `Expected >= 50 initial historical parseManagedToolTrace calls, got ${initialMetrics.historyTraceParses}`,
    );

    // Reset render & parse counters after initial mount
    await cdpEval(`(() => {
      window.__REPLAY_METRICS__.historyTurnRenders = 0;
      window.__REPLAY_METRICS__.historyToolTracesRenders = 0;
      window.__REPLAY_METRICS__.streamingToolTracesRenders = 0;
      window.__REPLAY_METRICS__.historyTraceParses = 0;
      window.__REPLAY_METRICS__.streamingTraceParses = 0;
    })()`);

    // Dispatch turn.started + 15 text.delta + 15 thought.delta
    await cdpEval(`(async () => {
      const sid = 'sess_split_replay_50';
      window.__DISPATCH_EVENTS__([{ seq: 1, sessionId: sid, timestamp: 1700000060000, type: 'turn.started', turnId: 'turn_live' }]);
      await new Promise((r) => setTimeout(r, 20));
      for (let i = 0; i < 15; i++) {
        window.__DISPATCH_EVENTS__([
          { seq: 2 + i * 2, sessionId: sid, timestamp: 1700000060010 + i, type: 'text.delta', delta: 'chunk-' + i + ' ' },
        ]);
        await new Promise((r) => setTimeout(r, 5));
        window.__DISPATCH_EVENTS__([
          { seq: 3 + i * 2, sessionId: sid, timestamp: 1700000060020 + i, type: 'thought.delta', delta: 'think-' + i + ' ' },
        ]);
        await new Promise((r) => setTimeout(r, 5));
      }
    })()`);

    const metricsAfterDeltas = await cdpEval<{
      historyTurnRenders: number;
      historyToolTracesRenders: number;
      streamingToolTracesRenders: number;
      historyTraceParses: number;
      streamingTraceParses: number;
    }>(`window.__REPLAY_METRICS__`);
    assert.equal(metricsAfterDeltas.historyTurnRenders, 0, 'Historical turns must not re-render on text.delta / thought.delta');
    assert.equal(metricsAfterDeltas.historyToolTracesRenders, 0, 'Historical ToolTracesList must not re-render on text.delta / thought.delta');
    assert.equal(metricsAfterDeltas.historyTraceParses, 0, 'Historical tool traces must not be reparsed on text.delta / thought.delta');

    // Dispatch tool.started + tool.completed with 2 new streaming screenshots
    await cdpEval(`(async () => {
      const sid = 'sess_split_replay_50';
      window.__DISPATCH_EVENTS__([{
        seq: 100,
        sessionId: sid,
        timestamp: 1700000061000,
        type: 'tool.started',
        tool: {
          callId: 'stream_call_0',
          toolName: 'hi0_screenshot',
          status: 'running',
          startedAt: 1700000061000,
          inputPreview: '{"scope":"desktop"}',
        },
      }]);
      await new Promise((r) => setTimeout(r, 30));
      window.__DISPATCH_EVENTS__([{
        seq: 101,
        sessionId: sid,
        timestamp: 1700000061200,
        type: 'tool.completed',
        tool: {
          callId: 'stream_call_0',
          toolName: 'hi0_screenshot',
          status: 'completed',
          startedAt: 1700000061000,
          endedAt: 1700000061200,
          inputPreview: '{"scope":"desktop"}',
          outputPreview: '{"ok":true}',
          screenshots: [
            { id: 'stream_shot_0', filename: 'stream_0.png', mimeType: 'image/png', bytes: 2048, capturedAt: 1700000061100 },
            { id: 'stream_shot_1', filename: 'stream_1.png', mimeType: 'image/png', bytes: 2049, capturedAt: 1700000061200 },
          ],
        },
      }]);
      await new Promise((r) => setTimeout(r, 30));
    })()`);

    const metricsAfterTools = await cdpEval<{
      historyTurnRenders: number;
      historyToolTracesRenders: number;
      streamingToolTracesRenders: number;
      historyTraceParses: number;
    }>(`window.__REPLAY_METRICS__`);
    assert.equal(metricsAfterTools.historyTurnRenders, 0, 'Historical turns must not re-render on tool.started / tool.completed');
    assert.equal(metricsAfterTools.historyToolTracesRenders, 0, 'Historical ToolTracesList must not re-render on tool.started / tool.completed');
    assert.equal(metricsAfterTools.historyTraceParses, 0, 'Historical tool traces must not be reparsed on tool.started / tool.completed');
    assert.ok(
      metricsAfterTools.streamingToolTracesRenders >= 1,
      `Expected live streaming ToolTracesList to render on tool.started/tool.completed, got ${metricsAfterTools.streamingToolTracesRenders}`,
    );

    // Now reset streamingToolTracesRenders and dispatch 10 more text.delta + thought.delta while streaming.tools is unchanged
    await cdpEval(`(() => { window.__REPLAY_METRICS__.streamingToolTracesRenders = 0; })()`);
    await cdpEval(`(async () => {
      const sid = 'sess_split_replay_50';
      for (let i = 0; i < 10; i++) {
        window.__DISPATCH_EVENTS__([
          { seq: 200 + i * 2, sessionId: sid, timestamp: 1700000062000 + i, type: 'text.delta', delta: 'more-' + i + ' ' },
        ]);
        await new Promise((r) => setTimeout(r, 5));
        window.__DISPATCH_EVENTS__([
          { seq: 201 + i * 2, sessionId: sid, timestamp: 1700000062010 + i, type: 'thought.delta', delta: 'deep-' + i + ' ' },
        ]);
        await new Promise((r) => setTimeout(r, 5));
      }
    })()`);

    const metricsAfterMoreDeltas = await cdpEval<{
      historyTurnRenders: number;
      streamingToolTracesRenders: number;
      historyTraceParses: number;
    }>(`window.__REPLAY_METRICS__`);
    assert.equal(metricsAfterMoreDeltas.historyTurnRenders, 0);
    assert.equal(metricsAfterMoreDeltas.historyTraceParses, 0);
    assert.equal(
      metricsAfterMoreDeltas.streamingToolTracesRenders,
      0,
      'Live streaming ToolTracesList must stay memoized during text.delta and thought.delta when streaming.tools has not changed',
    );

    // Header replay button must show combined count (50 historical + 2 streaming = 52)
    const combinedBadge = await cdpEval<string>(
      `document.querySelector('.hi0-msess__action-count')?.textContent?.trim() ?? ''`,
    );
    assert.equal(combinedBadge, '52');

    // Click historical screenshot thumbnail (turn #25 -> frameIndex 25 -> 26/52) and verify StepReplayModal
    await cdpEval(`(() => {
      const turn = document.querySelector('[data-message-id="hist_msg_25"]');
      const thumb = turn?.querySelector('.hi0-msess__step-shot-thumb');
      thumb?.click();
    })()`);
    const histModalAlt = await waitFor(
      () => cdpEval<string>(`document.querySelector('.hi0-msess-replay__img')?.getAttribute('alt') ?? ''`),
      (alt) => alt.includes('(26/52)'),
      5_000,
    );
    assert.ok(histModalAlt.includes('(26/52)'), `Expected historical frame 26/52, got ${histModalAlt}`);
    const histModalSrc = await cdpEval<string>(
      `document.querySelector('.hi0-msess-replay__img')?.getAttribute('src') ?? ''`,
    );
    const expectedFrames = await cdpEval<Array<{ key: string; frameIndex: number; imageUrl: string }>>(
      `window.__GET_EXPECTED_FRAMES__()`,
    );
    assert.equal(histModalSrc, expectedFrames[25]!.imageUrl);

    // Close modal via Escape, then click second live streaming screenshot thumbnail (frameIndex 51 -> 52/52)
    await cdpEval(`(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    })()`);
    await waitFor(
      () => cdpEval<boolean>(`!document.querySelector('.hi0-msess-replay__img')`),
      Boolean,
      5_000,
    );
    await cdpEval(`(() => {
      const liveArticle = document.querySelector('article[data-streaming="true"]');
      const thumbs = liveArticle?.querySelectorAll('.hi0-msess__step-shot-thumb');
      thumbs?.[1]?.click();
    })()`);
    const streamModalAlt = await waitFor(
      () => cdpEval<string>(`document.querySelector('.hi0-msess-replay__img')?.getAttribute('alt') ?? ''`),
      (alt) => alt.includes('(52/52)'),
      5_000,
    );
    assert.ok(streamModalAlt.includes('(52/52)'), `Expected streaming frame 52/52, got ${streamModalAlt}`);
    const streamModalSrc = await cdpEval<string>(
      `document.querySelector('.hi0-msess-replay__img')?.getAttribute('src') ?? ''`,
    );
    assert.equal(streamModalSrc, expectedFrames[51]!.imageUrl);
  } finally {
    try {
      ws?.close();
    } catch {
      // ignore
    }
    if (chrome) {
      try {
        chrome.kill('SIGKILL');
      } catch {
        // ignore
      }
      await new Promise<void>((res) => {
        const timer = setTimeout(res, 500);
        chrome!.once('exit', () => {
          clearTimeout(timer);
          res();
        });
      });
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore residual temp dir lock
    }
    resetManagedAgentStoreForTest();
  }
});

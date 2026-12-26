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
  const {
    applyManagedEventToSnapshot,
    createManagedSseEventBatcher,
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
  const {
    applyManagedEventToSnapshot,
    createManagedSseEventBatcher,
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
  const { createManagedSseEventBatcher } = await import('../src/managed-agent/useManagedAgent');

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
  const {
    applyManagedEventToSnapshot,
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
    'See [Hi0](https://hi0.app) and [bad](javascript:alert(1)).',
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
  assert.ok(html.includes('href="https://hi0.app"'));
  assert.ok(!html.includes('javascript:alert(1)'));
});

test('renderManagedMarkdownBlocks incremental cache matches full renderToStaticMarkup across 1-byte, 7-byte, and 50-byte chunks and reuses completed block nodes', async () => {
  const { renderManagedMarkdownBlocks } = await import('../src/managed-agent/ManagedMarkdown');
  const { createIncrementalMarkdownBlockCache } = await import('../src/lib/markdown-blocks');

  const fixture = [
    '# Streaming Heading',
    '',
    'Paragraph with **bold**, *italic*, `inline()`, and [Hi0](https://hi0.app).',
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
  const {
    applyManagedEventToSnapshot,
    createManagedSseEventBatcher,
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

test('no active UI component in apps/space-console/src calls unfiltered useManagedAgent, useManagedAgent is deprecated, and ZeroSpiritOrb is React.memo', async () => {
  const { readdirSync, readFileSync, statSync } = await import('node:fs');
  const { join, resolve } = await import('node:path');
  const srcRoot = resolve(import.meta.dirname, '../src');

  const violations: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(ts|tsx)$/.test(entry)) continue;
      const relPath = full.slice(srcRoot.length + 1).replace(/\\/g, '/');
      if (relPath === 'managed-agent/useManagedAgent.ts') continue;
      const content = readFileSync(full, 'utf8');
      if (/\buseManagedAgent\s*\(/.test(content)) {
        violations.push(relPath);
      }
    }
  };
  walk(srcRoot);
  assert.deepEqual(
    violations,
    [],
    `Found active UI components calling unfiltered useManagedAgent(): ${violations.join(', ')}`,
  );

  // useManagedAgent remains exported for backward compatibility and is marked @deprecated
  const hookSrc = readFileSync(join(srcRoot, 'managed-agent/useManagedAgent.ts'), 'utf8');
  assert.match(hookSrc, /@deprecated[\s\S]{0,400}export function useManagedAgent\(/);
  const { useManagedAgent } = await import('../src/managed-agent/useManagedAgent');
  assert.equal(typeof useManagedAgent, 'function', 'useManagedAgent must remain exported for backward compatibility');

  // ZeroSpiritOrb is wrapped in React.memo
  const { ZeroSpiritOrb } = await import('../src/managed-agent/ZeroSpiritOrb');
  assert.equal(
    (ZeroSpiritOrb as unknown as { $$typeof?: symbol }).$$typeof,
    Symbol.for('react.memo'),
    'ZeroSpiritOrb must be wrapped in React.memo',
  );

  // SpiritOrbDock root subscribes to useManagedSessionTools only (not useManagedSessionStreaming/Sidecar)
  const dockSrc = readFileSync(join(srcRoot, 'managed-agent/SpiritOrbDock.tsx'), 'utf8');
  const rootStart = dockSrc.indexOf('export function SpiritOrbDock(');
  assert.ok(rootStart > 0, 'SpiritOrbDock export should exist');
  const rootBody = dockSrc.slice(rootStart);
  assert.equal(
    rootBody.includes('useManagedSessionStreaming('),
    false,
    'SpiritOrbDock root must not call useManagedSessionStreaming',
  );
  assert.equal(
    rootBody.includes('useManagedSessionSidecar('),
    false,
    'SpiritOrbDock root must not call useManagedSessionSidecar',
  );
  assert.ok(
    rootBody.includes('useManagedSessionTools('),
    'SpiritOrbDock root must retain useManagedSessionTools for orb tool reactions',
  );
});

test('ManagedSessionDetailView self-subscribes when streaming prop is omitted and respects explicit streaming prop override', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { ManagedSessionDetailView } = await import(
    '../src/managed-agent/ManagedSessionDetailView'
  );
  const {
    applyManagedEventsToStoreForTest,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();
  const noop = () => undefined;
  const session = {
    id: 'sess_detail_1',
    agentId: 'hi0',
    provider: 'openai' as const,
    model: 'gpt-4o',
    title: 'Detail Streaming Test',
    status: 'running' as const,
    createdAt: 1000,
    updatedAt: 1005,
    messages: [],
  };

  try {
    applyManagedEventsToStoreForTest([
      { seq: 1, sessionId: 'sess_detail_1', timestamp: 1000, type: 'turn.started', turnId: 't1' },
      {
        seq: 2,
        sessionId: 'sess_detail_1',
        timestamp: 1005,
        type: 'text.delta',
        delta: 'Store-streamed detail reply',
      },
    ]);

    // 1. Omitted `streaming` prop -> subscribes internally via useManagedSessionStreaming
    const fromStoreHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ManagedSessionDetailView, {
          configured: true,
          session,
          onCreateSession: noop,
          onDeleteSession: noop,
          onSendPrompt: noop,
          onSteer: noop,
          onCancel: noop,
          onAnswerQuestion: noop,
        }),
      ),
    );
    assert.ok(
      fromStoreHtml.includes('Store-streamed detail reply'),
      'ManagedSessionDetailView must render live streaming text from store when streaming prop is omitted',
    );

    // 2. Explicit `streaming` prop override -> overrides store
    const overrideHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ManagedSessionDetailView, {
          configured: true,
          session,
          streaming: {
            sessionId: 'sess_detail_1',
            text: 'Explicit prop override reply',
            thought: '',
            tools: [],
            startedAt: 1000,
          },
          onCreateSession: noop,
          onDeleteSession: noop,
          onSendPrompt: noop,
          onSteer: noop,
          onCancel: noop,
          onAnswerQuestion: noop,
        }),
      ),
    );
    assert.ok(
      overrideHtml.includes('Explicit prop override reply'),
      'ManagedSessionDetailView must honor explicit streaming prop override',
    );
    assert.equal(overrideHtml.includes('Store-streamed detail reply'), false);
  } finally {
    resetManagedAgentStoreForTest();
  }
});

test('detectHi0UiFenceIncremental matches extractHi0UiCodeFromDeliverableText across plain text, mid-stream fences, split chunks, and JSON deliverables, and scales linearly on 20,000-char streams', async () => {
  const {
    detectHi0UiFenceIncremental,
    extractHi0UiCodeFromDeliverableText,
    resetSpatialDeliverableForTest,
  } = await import('../src/managed-agent/spatial-deliverable-store');

  resetSpatialDeliverableForTest();
  try {
    // 1. Parity across plain text, mid-stream fence, split-chunk fence, CRLF + uppercase, trailing whitespace, and leading JSON
    const samples: Array<{ name: string; chunks: string[] }> = [
      {
        name: 'plain text',
        chunks: ['Hello ', 'world! ', 'Here is a normal markdown reply with ```js\nconst x = 1;\n``` and more text.'],
      },
      {
        name: 'mid-stream fence',
        chunks: [
          'Sure, building your dashboard now.\n\n',
          '```hi0-ui\n',
          '{"title":"Sales","widgets":',
          '[{"id":"w1"}]}\n',
          '```\nAll done!',
        ],
      },
      {
        name: 'split-chunk fence (1-char splits across opening and closing fences)',
        chunks: Array.from('Intro text\n```hi0-ui  \r\n{"k":"v"}\r\n```tail'),
      },
      {
        name: 'case-insensitive hi0ui + whitespace-only header before body',
        chunks: ['Prefix ', '```HI0UI', '\n', '   \n', '  ', '{"ok":true}', '`', '``'],
      },
      {
        name: 'leading JSON object with leading whitespace',
        chunks: ['  \n ', '{', '"type":"card",', '"title":"Live"', '}'],
      },
    ];

    for (const sample of samples) {
      let acc = '';
      const turnKey = `parity:${sample.name}`;
      for (let i = 0; i < sample.chunks.length; i += 1) {
        acc += sample.chunks[i]!;
        const inc = detectHi0UiFenceIncremental(turnKey, acc);
        const full = extractHi0UiCodeFromDeliverableText(acc);
        assert.deepEqual(
          inc,
          full,
          `Mismatch for "${sample.name}" at step ${i} (len=${acc.length})`,
        );
      }
    }

    // Non-monotonic reset on same turnKey
    const resetKey = 'parity:reset';
    assert.equal(detectHi0UiFenceIncremental(resetKey, '```hi0-ui\n{"a":1}\n```').foundFence, true);
    assert.deepEqual(
      detectHi0UiFenceIncremental(resetKey, 'Fresh plain text'),
      extractHi0UiCodeFromDeliverableText('Fresh plain text'),
    );

    // 2. Deterministic O(L) complexity verification across 5,000-char and 20,000-char streams
    //    (measures actual characters scanned per flush rather than flaky sub-2ms wall-clock jitter).
    const chunkText = 'The quick brown fox jumps over the lazy dog. 12345'; // 50 chars
    const runIncrementalScanCheck = (totalChars: number) => {
      const steps = Math.floor(totalChars / chunkText.length);
      const turnKey = `scan:${totalChars}`;
      const metrics = { scannedChars: 0 };
      let acc = '';
      let foundAny = false;
      let fullScanChars = 0;
      for (let i = 0; i < steps; i += 1) {
        acc += chunkText;
        fullScanChars += acc.length;
        const res = detectHi0UiFenceIncremental(turnKey, acc, metrics);
        if (res.foundFence) foundAny = true;
      }
      // Repeat call with identical text must hit the O(1) cache and scan 0 chars
      const repeatMetrics = { scannedChars: 0 };
      detectHi0UiFenceIncremental(turnKey, acc, repeatMetrics);
      return {
        scannedChars: metrics.scannedChars,
        repeatScannedChars: repeatMetrics.scannedChars,
        fullScanChars,
        foundAny,
        finalLen: acc.length,
      };
    };

    const inc5k = runIncrementalScanCheck(5_000);
    const inc20k = runIncrementalScanCheck(20_000);

    assert.equal(inc5k.foundAny, false);
    assert.equal(inc20k.foundAny, false);
    assert.equal(inc20k.finalLen, 20_000);
    assert.equal(inc5k.repeatScannedChars, 0, 'Repeat identical text must scan 0 chars');
    assert.equal(inc20k.repeatScannedChars, 0, 'Repeat identical text must scan 0 chars');

    // Incremental scanning must stay O(L) (< 2 * L with 32-char lookback on 50-char chunks)
    // vs O(L^2) full-string scanning (~4,010,000 chars for 20,000-char stream).
    assert.ok(
      inc20k.scannedChars < inc20k.finalLen * 2,
      `Expected O(L) scanned chars (< ${inc20k.finalLen * 2}), got ${inc20k.scannedChars}`,
    );
    assert.ok(
      inc20k.scannedChars * 100 < inc20k.fullScanChars,
      `Expected >100x fewer scanned chars than full O(L^2) scan (${inc20k.scannedChars} vs ${inc20k.fullScanChars})`,
    );
    const scaleRatio = inc20k.scannedChars / inc5k.scannedChars;
    assert.ok(
      scaleRatio < 4.5,
      `Expected linear ~4x growth from 5k (${inc5k.scannedChars}) to 20k (${inc20k.scannedChars}), got ${scaleRatio.toFixed(2)}x`,
    );
  } finally {
    resetSpatialDeliverableForTest();
  }
});

test('render-count & interactive regression test: shell views, SpiritOrbDock root, and ZeroSpiritOrb do not re-render on text.delta/thought.delta, while Escape, hi0-ui forwarding, sidecar dismissal, and panel auto-scroll work', async (t) => {
  const { existsSync, mkdtempSync, rmSync } = await import('node:fs');
  const { spawn } = await import('node:child_process');
  const { createServer } = await import('node:net');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { createServer: createViteServer } = await import('vite');

  const chromeCandidates = [
    process.env.CHROME_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((p): p is string => Boolean(p && existsSync(p)));
  const chromeBin = chromeCandidates[0];
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available for live React Profiler render-count test');
    return;
  }

  const allocatePort = () =>
    new Promise<number>((res, rej) => {
      const srv = createServer();
      srv.unref();
      srv.on('error', rej);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        srv.close(() => res(port));
      });
    });

  const harnessCode = `
import React, { Profiler, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'motion/react';
import { I18nProvider } from '/src/i18n/index.tsx';
import { LiveAnnouncerProvider } from '/src/ui/index.tsx';
import { StageModelPopover } from '/src/managed-agent/StageModelPopover.tsx';
import { AgentModelsSettingsSection } from '/src/settings/AgentModelsSettingsSection.tsx';
import { OnboardingModelSystemStep } from '/src/onboarding/OnboardingModelSystemStep.tsx';
import { OnboardingByokBrainForm } from '/src/onboarding/OnboardingByokBrainForm.tsx';
import { Hi0ActivityApp } from '/src/native-apps/Hi0ActivityApp.tsx';
import { SpiritOrbDock } from '/src/managed-agent/SpiritOrbDock.tsx';
import { ZeroSpiritOrb } from '/src/managed-agent/ZeroSpiritOrb.tsx';
import {
  applyManagedEventsToStoreForTest,
  resetManagedAgentStoreForTest,
} from '/src/managed-agent/useManagedAgent.ts';
import {
  getSpatialDeliverables,
  resetSpatialDeliverableForTest,
} from '/src/managed-agent/spatial-deliverable-store.ts';

// Headless Chrome may report document.hasFocus() === false; simulate a focused desktop window
document.hasFocus = () => true;

// Capture 35,000ms ephemeral auto-fade timers so we can trigger them deterministically
const capturedAutoFadeTimers = [];
const origSetTimeout = window.setTimeout.bind(window);
window.setTimeout = (fn, delay, ...args) => {
  if (delay === 35_000 && typeof fn === 'function') {
    capturedAutoFadeTimers.push(fn);
  }
  return origSetTimeout(fn, delay, ...args);
};

const counts = {
  Hi0ActivityApp: 0,
  StageModelPopover: 0,
  AgentModelsSettingsSection: 0,
  OnboardingModelSystemStep: 0,
  OnboardingByokBrainForm: 0,
  SpiritOrbDock: 0,
  ZeroSpiritOrb: 0,
};
window.__rootRenderCounts = {
  SpiritOrbDock: 0,
  OnboardingByokBrainForm: 0,
  AgentModelsSettingsSection: 0,
};
const dismissedSidecars = [];
const noop = () => undefined;

const onRender = (id) => {
  counts[id] = (counts[id] || 0) + 1;
};

const harnessErrors = [];
window.addEventListener('error', (ev) => {
  harnessErrors.push(ev.message || String(ev.error || 'unknown error'));
});
window.addEventListener('unhandledrejection', (ev) => {
  harnessErrors.push(String(ev.reason || 'unhandledrejection'));
});

class TestErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error) {
    harnessErrors.push(String(error?.message || error));
  }
  render() {
    if (this.state.error) return null;
    return this.props.children;
  }
}

let setDockStageRef = null;
let setDockSessionRef = null;

function Harness() {
  const [stageReq, setStageReq] = useState({ stage: 'orb', seq: 0 });
  const [session, setSession] = useState({
    id: 's_perf',
    title: 'Perf Session',
    status: 'running',
    createdAt: 1000,
    updatedAt: 1005,
    messages: [],
  });
  setDockStageRef = (nextStage) => setStageReq((prev) => ({ stage: nextStage, seq: prev.seq + 1 }));
  setDockSessionRef = setSession;

  return (
    <TestErrorBoundary>
      <LazyMotion features={domAnimation}>
        <I18nProvider>
          <LiveAnnouncerProvider>
            <Profiler id="Hi0ActivityApp" onRender={onRender}>
              <Hi0ActivityApp
                entries={[]}
                liveHierarchies={[]}
                recentOutputs={[]}
                onOpenOutput={noop}
                initialGalleryView
              />
            </Profiler>
            <Profiler id="StageModelPopover" onRender={onRender}>
              <StageModelPopover />
            </Profiler>
            <Profiler id="AgentModelsSettingsSection" onRender={onRender}>
              <AgentModelsSettingsSection active={false} />
            </Profiler>
            <Profiler id="OnboardingModelSystemStep" onRender={onRender}>
              <OnboardingModelSystemStep
                active={false}
                savedBrain={null}
                geminiVoiceConfigured={false}
                onFinish={noop}
              />
            </Profiler>
            <Profiler id="OnboardingByokBrainForm" onRender={onRender}>
              <OnboardingByokBrainForm active={false} onSavedBrain={noop} />
            </Profiler>
            <Profiler id="SpiritOrbDock" onRender={onRender}>
              <SpiritOrbDock
                visible
                configured
                session={session}
                initialStage="orb"
                requestedStage={stageReq.seq > 0 ? stageReq : null}
                onDismissSidecar={(qid) => dismissedSidecars.push(qid)}
                onSendPrompt={noop}
                onCancel={noop}
                onAnswerQuestion={noop}
                onCreateNewSession={noop}
                onOpenFullActivitySession={noop}
                onOpenAgentSettings={noop}
                onOpenSystemSettings={noop}
              />
            </Profiler>
            <Profiler id="ZeroSpiritOrb" onRender={onRender}>
              <ZeroSpiritOrb state="thinking" />
            </Profiler>
          </LiveAnnouncerProvider>
        </I18nProvider>
      </LazyMotion>
    </TestErrorBoundary>
  );
}

resetManagedAgentStoreForTest();
resetSpatialDeliverableForTest();
applyManagedEventsToStoreForTest([
  { seq: 1, sessionId: 's_perf', timestamp: 1000, type: 'turn.started', turnId: 't_perf' },
]);

createRoot(document.getElementById('root')).render(<Harness />);

const sleep = (ms) => new Promise((r) => origSetTimeout(r, ms));
const waitFor = async (pred, timeoutMs = 800) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(30);
  }
  return pred();
};

window.__runStreamingPerfScenario = async () => {
  // Wait for initial mount effects and stubbed /api/* responses to settle completely
  // (resilient under heavy parallel test CPU load)
  let lastSig = '';
  let stableForMs = 0;
  const settleDeadline = Date.now() + 4000;
  while (Date.now() < settleDeadline) {
    const sig = JSON.stringify({ counts, root: window.__rootRenderCounts });
    if (sig === lastSig && counts.Hi0ActivityApp >= 1 && counts.SpiritOrbDock >= 1) {
      stableForMs += 50;
      if (stableForMs >= 200) break;
    } else {
      lastSig = sig;
      stableForMs = 0;
    }
    await sleep(50);
  }
  const before = { ...counts };
  const beforeRoot = { ...window.__rootRenderCounts };

  // Flush 25 text.delta + 25 thought.delta updates across multiple frames
  for (let i = 0; i < 25; i += 1) {
    applyManagedEventsToStoreForTest([
      { seq: 2 + i * 2, sessionId: 's_perf', timestamp: 1100 + i, type: 'text.delta', delta: 'word' + i + ' ' },
    ]);
    applyManagedEventsToStoreForTest([
      { seq: 3 + i * 2, sessionId: 's_perf', timestamp: 1100 + i, type: 'thought.delta', delta: 'think' + i + ' ' },
    ]);
    if (i % 5 === 4) {
      await sleep(16);
    }
  }
  await waitFor(
    () => (document.querySelector('.hi0-spirit-ephemeral-reply')?.textContent ?? '').includes('word24'),
    2000,
  );
  const afterDeltas = { ...counts };
  const afterRoot = { ...window.__rootRenderCounts };
  const ephemeralTextBeforeEscape =
    document.querySelector('.hi0-spirit-ephemeral-reply')?.textContent ?? '';

  // Escape dismissal of ephemeral reply
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await waitFor(() => !document.querySelector('.hi0-spirit-ephemeral-reply'), 2000);
  const ephemeralAfterEscape = Boolean(document.querySelector('.hi0-spirit-ephemeral-reply'));

  // Ephemeral reply auto-fade on short completed reply
  capturedAutoFadeTimers.length = 0;
  setDockSessionRef?.({
    id: 's_perf',
    title: 'Perf Session',
    status: 'idle',
    createdAt: 1000,
    updatedAt: Date.now(),
    messages: [
      {
        id: 'asst_autofade_1',
        sessionId: 's_perf',
        role: 'assistant',
        text: 'Done!',
        createdAt: Date.now(),
      },
    ],
  });
  await waitFor(
    () => Boolean(document.querySelector('.hi0-spirit-ephemeral-reply')) && capturedAutoFadeTimers.length > 0,
    2000,
  );
  const completedReplyVisible = Boolean(document.querySelector('.hi0-spirit-ephemeral-reply'));
  const autoFadeScheduled = capturedAutoFadeTimers.length > 0;
  const fadeCb = capturedAutoFadeTimers[capturedAutoFadeTimers.length - 1];
  fadeCb?.();
  await waitFor(() => !document.querySelector('.hi0-spirit-ephemeral-reply'), 2000);
  const completedReplyAfterAutoFade = Boolean(document.querySelector('.hi0-spirit-ephemeral-reply'));

  // Restore running state for sidecar, hi0-ui forwarding, and panel auto-scroll checks
  setDockSessionRef?.({
    id: 's_perf',
    title: 'Perf Session',
    status: 'running',
    createdAt: 1000,
    updatedAt: Date.now(),
    messages: [],
  });
  await sleep(80);

  // Sidecar card render + close dismissal
  applyManagedEventsToStoreForTest([
    {
      seq: 200,
      sessionId: 's_perf',
      timestamp: 2000,
      type: 'sidecar.started',
      queryId: 'sc_1',
      question: 'Status check?',
    },
    {
      seq: 201,
      sessionId: 's_perf',
      timestamp: 2005,
      type: 'sidecar.delta',
      queryId: 'sc_1',
      delta: 'All systems green.',
    },
  ]);
  await waitFor(() => Boolean(document.querySelector('.hi0-spirit-sidecar')), 2000);
  const sidecarVisibleBeforeClose = Boolean(document.querySelector('.hi0-spirit-sidecar'));
  document.querySelector('.hi0-spirit-sidecar__close')?.click();
  await waitFor(() => !document.querySelector('.hi0-spirit-sidecar'), 2000);
  const sidecarVisibleAfterClose = Boolean(document.querySelector('.hi0-spirit-sidecar'));

  // hi0-ui fence forwarding mid-stream hides ephemeral reply and opens Spatial Deliverable
  applyManagedEventsToStoreForTest([
    {
      seq: 300,
      sessionId: 's_perf',
      timestamp: 3000,
      type: 'text.delta',
      delta: '\\n\`\`\`hi0-ui\\n{"title":"Perf Card","layout":"stack","nodes":[]}\\n\`\`\`',
    },
  ]);
  await waitFor(() => getSpatialDeliverables().length >= 1 && !document.querySelector('.hi0-spirit-ephemeral-reply'), 2000);
  const deliverablesCount = getSpatialDeliverables().length;
  const ephemeralDuringDeliverable = Boolean(document.querySelector('.hi0-spirit-ephemeral-reply'));

  // Panel auto-scroll near bottom
  setDockStageRef?.('panel');
  await waitFor(() => Boolean(document.querySelector('.hi0-spirit-panel__body')), 2000);
  const panelBody = document.querySelector('.hi0-spirit-panel__body');
  let panelAutoScrolled = false;
  if (panelBody) {
    panelBody.style.height = '80px';
    panelBody.style.maxHeight = '80px';
    panelBody.style.overflow = 'auto';
    panelBody.scrollTop = panelBody.scrollHeight;
    const initialScrollTop = panelBody.scrollTop;
    for (let idx = 0; idx < 10; idx += 1) {
      applyManagedEventsToStoreForTest([
        {
          seq: 301 + idx,
          sessionId: 's_perf',
          timestamp: 3100 + idx,
          type: 'text.delta',
          delta: '\\n\\nLine ' + idx,
        },
      ]);
      await sleep(20);
    }
    panelAutoScrolled =
      panelBody.scrollTop > initialScrollTop &&
      panelBody.scrollHeight - panelBody.scrollTop - panelBody.clientHeight < 96;
  }

  return {
    harnessErrors,
    before,
    beforeRoot,
    deltas: {
      Hi0ActivityApp: afterDeltas.Hi0ActivityApp - before.Hi0ActivityApp,
      StageModelPopover: afterDeltas.StageModelPopover - before.StageModelPopover,
      AgentModelsSettingsSection: afterDeltas.AgentModelsSettingsSection - before.AgentModelsSettingsSection,
      AgentModelsSettingsSectionRoot: afterRoot.AgentModelsSettingsSection - beforeRoot.AgentModelsSettingsSection,
      OnboardingModelSystemStep: afterDeltas.OnboardingModelSystemStep - before.OnboardingModelSystemStep,
      OnboardingByokBrainForm: afterDeltas.OnboardingByokBrainForm - before.OnboardingByokBrainForm,
      SpiritOrbDockProfiler: afterDeltas.SpiritOrbDock - before.SpiritOrbDock,
      SpiritOrbDockRoot: afterRoot.SpiritOrbDock - beforeRoot.SpiritOrbDock,
      OnboardingByokBrainFormRoot: afterRoot.OnboardingByokBrainForm - beforeRoot.OnboardingByokBrainForm,
      ZeroSpiritOrb: afterDeltas.ZeroSpiritOrb - before.ZeroSpiritOrb,
    },
    ephemeralTextBeforeEscape,
    ephemeralAfterEscape,
    completedReplyVisible,
    autoFadeScheduled,
    completedReplyAfterAutoFade,
    sidecarVisibleBeforeClose,
    sidecarVisibleAfterClose,
    dismissedSidecars,
    deliverablesCount,
    ephemeralDuringDeliverable,
    panelAutoScrolled,
  };
};
window.__streamingPerfHarnessReady = true;
`;

  const consoleRoot = resolve(import.meta.dirname, '..');
  const vitePort = await allocatePort();
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-streaming-perf'),
    logLevel: 'silent',
    server: { port: vitePort, strictPort: false, host: '127.0.0.1' },
    plugins: [
      {
        name: 'streaming-perf-render-count-harness',
        enforce: 'pre',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__streaming_perf_test__.html') {
              const rawHtml =
                '<!doctype html><html><body style="margin:0"><div id="root"></div><script type="module" src="/__streaming_perf_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            if (req.url?.startsWith('/api/managed/events')) {
              res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                Connection: 'keep-alive',
              });
              res.write(': ok\n\n');
              return;
            }
            if (req.url?.startsWith('/api/')) {
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.end(JSON.stringify({ ok: true, sessions: [], providers: [], presets: [] }));
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__streaming_perf_test__.tsx') return '/__streaming_perf_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__streaming_perf_test__.tsx') return harnessCode;
          return null;
        },
        transform(code, id) {
          if (id.endsWith('/src/managed-agent/SpiritOrbDock.tsx')) {
            const replaced = code.replace(
              'export function SpiritOrbDock({',
              'export function SpiritOrbDock({ /* instrumented */',
            );
            const bodyMarker = '}: SpiritOrbDockProps) {';
            if (replaced.includes(bodyMarker)) {
              return replaced.replace(
                bodyMarker,
                `${bodyMarker}\n  if (typeof window !== 'undefined' && (window as any).__rootRenderCounts) (window as any).__rootRenderCounts.SpiritOrbDock += 1;`,
              );
            }
          }
          if (id.endsWith('/src/onboarding/OnboardingByokBrainForm.tsx')) {
            const bodyMarker = '}: OnboardingByokBrainFormProps) {';
            if (code.includes(bodyMarker)) {
              return code.replace(
                bodyMarker,
                `${bodyMarker}\n  if (typeof window !== 'undefined' && (window as any).__rootRenderCounts) (window as any).__rootRenderCounts.OnboardingByokBrainForm += 1;`,
              );
            }
          }
          if (id.endsWith('/src/settings/AgentModelsSettingsSection.tsx')) {
            const bodyMarker = '}: AgentModelsSettingsSectionProps) {';
            if (code.includes(bodyMarker)) {
              return code.replace(
                bodyMarker,
                `${bodyMarker}\n  if (typeof window !== 'undefined' && (window as any).__rootRenderCounts) (window as any).__rootRenderCounts.AgentModelsSettingsSection += 1;`,
              );
            }
          }
          return null;
        },
      },
    ],
  });

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-streaming-perf-test-'));
  let chrome: ReturnType<typeof spawn> | null = null;
  let ws: WebSocket | null = null;

  try {
    await vite.listen();
    const addr = vite.httpServer?.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const cdpPort = await allocatePort();
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--window-size=1280,800',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/__streaming_perf_test__.html`,
      ],
      { stdio: 'ignore' },
    );

    const deadline = Date.now() + 15_000;
    let wsUrl = '';
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`http://127.0.0.1:${cdpPort}/json`);
        if (r.ok) {
          const list = (await r.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
          const page = list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
          if (page?.webSocketDebuggerUrl) {
            wsUrl = page.webSocketDebuggerUrl;
            break;
          }
        }
      } catch {
        // retry until CDP is listening
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(wsUrl, 'Chrome CDP websocket URL should be available');

    ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      ws!.addEventListener('open', () => res(), { once: true });
      ws!.addEventListener('error', (err) => rej(err), { once: true });
    });

    let nextId = 1;
    const sendCdp = (method: string, params?: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((res, rej) => {
        const id = nextId++;
        const onMsg = (ev: MessageEvent) => {
          const data = JSON.parse(String(ev.data)) as {
            id?: number;
            result?: Record<string, unknown>;
            error?: { message?: string };
          };
          if (data.id !== id) return;
          ws!.removeEventListener('message', onMsg);
          if (data.error) rej(new Error(data.error.message || 'CDP error'));
          else res(data.result ?? {});
        };
        ws!.addEventListener('message', onMsg);
        ws!.send(JSON.stringify({ id, method, params }));
      });

    await sendCdp('Runtime.enable');

    // Wait for harness module to finish mounting
    const readyDeadline = Date.now() + 20_000;
    let ready = false;
    while (Date.now() < readyDeadline) {
      const check = await sendCdp('Runtime.evaluate', {
        expression: 'Boolean(window.__streamingPerfHarnessReady)',
        returnByValue: true,
      });
      const val = (check.result as { value?: unknown } | undefined)?.value;
      if (val === true) {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(ready, 'Streaming perf harness should mount in Chrome');

    const evalRes = await sendCdp('Runtime.evaluate', {
      expression: 'window.__runStreamingPerfScenario()',
      awaitPromise: true,
      returnByValue: true,
    });
    const result = (evalRes.result as { value?: Record<string, unknown> } | undefined)?.value;
    assert.ok(result, 'Scenario should return results');

    assert.deepEqual(
      result.harnessErrors,
      [],
      `Harness should mount without runtime errors: ${JSON.stringify(result.harnessErrors)}`,
    );

    const beforeCounts = result.before as Record<string, number>;
    for (const name of [
      'Hi0ActivityApp',
      'StageModelPopover',
      'AgentModelsSettingsSection',
      'OnboardingModelSystemStep',
      'OnboardingByokBrainForm',
      'SpiritOrbDock',
      'ZeroSpiritOrb',
    ]) {
      assert.ok(
        beforeCounts[name] >= 1,
        `Expected ${name} to mount initially before deltas (got ${String(beforeCounts[name])})`,
      );
    }

    const deltas = result.deltas as Record<string, number>;
    const summary = JSON.stringify({ before: beforeCounts, beforeRoot: result.beforeRoot, deltas });
    assert.equal(deltas.Hi0ActivityApp, 0, `Hi0ActivityApp must not re-render on text/thought deltas (${summary})`);
    assert.equal(deltas.StageModelPopover, 0, `StageModelPopover must not re-render on text/thought deltas (${summary})`);
    assert.equal(deltas.AgentModelsSettingsSectionRoot, 0, `AgentModelsSettingsSection root must not re-render on text/thought deltas (${summary})`);
    assert.equal(deltas.OnboardingModelSystemStep, 0, `OnboardingModelSystemStep must not re-render on text/thought deltas (${summary})`);
    assert.equal(deltas.OnboardingByokBrainFormRoot, 0, `OnboardingByokBrainForm root must not re-render on text/thought deltas (${summary})`);
    assert.equal(deltas.SpiritOrbDockRoot, 0, `SpiritOrbDock root must not re-render on text/thought deltas (${summary})`);
    assert.ok(deltas.SpiritOrbDockProfiler >= 1, `SpiritOrbDock streaming leaf must re-render on text/thought deltas (${summary})`);
    assert.equal(deltas.ZeroSpiritOrb, 0, `ZeroSpiritOrb must not re-render on text/thought deltas (${summary})`);

    assert.ok(
      String(result.ephemeralTextBeforeEscape).includes('word24'),
      `Ephemeral reply leaf must render streamed text deltas (got=${JSON.stringify(result.ephemeralTextBeforeEscape)})`,
    );
    assert.equal(result.ephemeralAfterEscape, false, 'Escape key must dismiss ephemeral reply');
    assert.equal(result.completedReplyVisible, true, 'Short completed reply must render');
    assert.equal(result.autoFadeScheduled, true, 'Ephemeral reply leaf must schedule 35s auto-fade timer');
    assert.equal(result.completedReplyAfterAutoFade, false, 'Auto-fade timer must dismiss ephemeral reply');
    assert.equal(result.sidecarVisibleBeforeClose, true, 'Overhead sidecar leaf must render sidecar card');
    assert.equal(result.sidecarVisibleAfterClose, false, 'Sidecar close button must dismiss sidecar card');
    assert.deepEqual(result.dismissedSidecars, ['sc_1']);
    assert.ok(
      Number(result.deliverablesCount) >= 1,
      'Streaming hi0-ui fence must forward deliverable to Spatial Canvas',
    );
    assert.equal(
      result.ephemeralDuringDeliverable,
      false,
      'Ephemeral reply bubble must stay hidden when hi0-ui deliverable is detected',
    );
    assert.equal(result.panelAutoScrolled, true, 'Panel streaming leaf must auto-scroll near bottom');
  } finally {
    try {
      ws?.close();
    } catch {
      // ignore
    }
    if (chrome && chrome.exitCode === null) {
      await new Promise<void>((res) => {
        chrome!.once('exit', () => res());
        chrome!.kill('SIGTERM');
        setTimeout(() => {
          try {
            chrome!.kill('SIGKILL');
          } catch {
            // ignore
          }
          res();
        }, 2_000).unref();
      });
    }
    await vite.close();
    rmSync(userDataDir, { recursive: true, force: true });
  }
});

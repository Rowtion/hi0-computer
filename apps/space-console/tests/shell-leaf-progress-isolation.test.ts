import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';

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

test('progressListeners skips pure text.delta, same-heading thought.delta, and sidecar.delta while notifying on tools and new thought headings', async () => {
  const {
    applyManagedEventsToStoreForTest,
    resetManagedAgentStoreForTest,
    subscribeManagedAgentProgress,
    subscribeManagedAgentShell,
    subscribeManagedAgentStreaming,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();

  let shellNotifies = 0;
  let streamingNotifies = 0;
  let progressNotifies = 0;

  const unsubShell = subscribeManagedAgentShell(() => {
    shellNotifies += 1;
  });
  const unsubStreaming = subscribeManagedAgentStreaming(() => {
    streamingNotifies += 1;
  });
  const unsubProgress = subscribeManagedAgentProgress(() => {
    progressNotifies += 1;
  });

  try {
    // 1. turn.started notifies all three channels once
    applyManagedEventsToStoreForTest([
      { seq: 1, sessionId: 's_prog', timestamp: 1000, type: 'turn.started', turnId: 't1' },
    ]);
    assert.equal(shellNotifies, 1);
    assert.equal(streamingNotifies, 1);
    assert.equal(progressNotifies, 1);

    shellNotifies = 0;
    streamingNotifies = 0;
    progressNotifies = 0;

    // 2. 60 text.delta flushes: 0 shell, 0 progress, 60 streaming
    for (let i = 0; i < 60; i += 1) {
      applyManagedEventsToStoreForTest([
        { seq: 2 + i, sessionId: 's_prog', timestamp: 1010 + i, type: 'text.delta', delta: `word${i} ` },
      ]);
    }
    assert.equal(shellNotifies, 0, 'text.delta burst must not notify shellListeners');
    assert.equal(progressNotifies, 0, 'text.delta burst must not notify progressListeners');
    assert.equal(streamingNotifies, 60, 'text.delta burst must notify streamingListeners');

    // 3. Initial bold heading notifies progressListeners once; subsequent non-heading thought.delta skips it
    progressNotifies = 0;
    applyManagedEventsToStoreForTest([
      { seq: 100, sessionId: 's_prog', timestamp: 2000, type: 'thought.delta', delta: '**Inspecting workspace**\nChecking files' },
    ]);
    assert.equal(progressNotifies, 1, 'New bold thought heading must notify progressListeners');

    progressNotifies = 0;
    for (let i = 0; i < 15; i += 1) {
      applyManagedEventsToStoreForTest([
        { seq: 101 + i, sessionId: 's_prog', timestamp: 2010 + i, type: 'thought.delta', delta: ` detail-${i}` },
      ]);
    }
    assert.equal(progressNotifies, 0, 'Plain thought.delta without a new heading must not notify progressListeners');

    // 4. New bold heading notifies progressListeners once
    applyManagedEventsToStoreForTest([
      { seq: 120, sessionId: 's_prog', timestamp: 2100, type: 'thought.delta', delta: '\n**Applying patch**\n' },
    ]);
    assert.equal(progressNotifies, 1, 'Changed bold thought heading must notify progressListeners');

    // 5. Sidecar stream events never notify progressListeners or shellListeners
    shellNotifies = 0;
    progressNotifies = 0;
    applyManagedEventsToStoreForTest([
      { seq: 130, sessionId: 's_prog', timestamp: 2200, type: 'sidecar.started', queryId: 'q1', question: 'ETA?' },
    ]);
    for (let i = 0; i < 10; i += 1) {
      applyManagedEventsToStoreForTest([
        { seq: 131 + i, sessionId: 's_prog', timestamp: 2210 + i, type: 'sidecar.delta', queryId: 'q1', delta: `s${i}` },
      ]);
    }
    applyManagedEventsToStoreForTest([
      { seq: 150, sessionId: 's_prog', timestamp: 2300, type: 'sidecar.completed', queryId: 'q1', question: 'ETA?', answer: 'Done', durationMs: 100 },
    ]);
    assert.equal(shellNotifies, 0, 'sidecar events must not notify shellListeners');
    assert.equal(progressNotifies, 0, 'sidecar events must not notify progressListeners');

    // 6. Tool start & tool complete notify progressListeners
    applyManagedEventsToStoreForTest([
      {
        seq: 160,
        sessionId: 's_prog',
        timestamp: 2400,
        type: 'tool.started',
        tool: { callId: 'c1', toolName: 'shell_exec', status: 'running', startedAt: 2400 },
      },
    ]);
    assert.equal(progressNotifies, 1, 'tool.started must notify progressListeners');

    applyManagedEventsToStoreForTest([
      {
        seq: 161,
        sessionId: 's_prog',
        timestamp: 2500,
        type: 'tool.completed',
        tool: { callId: 'c1', toolName: 'shell_exec', status: 'completed', startedAt: 2400, endedAt: 2500 },
      },
    ]);
    assert.equal(progressNotifies, 2, 'tool.completed must notify progressListeners');

    // 7. turn.completed clears progress entry and notifies once
    applyManagedEventsToStoreForTest([
      { seq: 170, sessionId: 's_prog', timestamp: 2600, type: 'turn.completed', status: 'idle' },
    ]);
    assert.equal(progressNotifies, 3, 'turn.completed must notify progressListeners');
  } finally {
    unsubShell();
    unsubStreaming();
    unsubProgress();
    resetManagedAgentStoreForTest();
  }
});

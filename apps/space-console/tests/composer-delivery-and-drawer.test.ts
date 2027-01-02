import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default ' + JSON.stringify(url) + ';' };
  }
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

function makeSession(overrides: Record<string, unknown> = {}) {
  return {
    id: 'main_session_1',
    agentId: 'default-operator',
    title: 'Hi0',
    sessionKind: 'main' as const,
    desktopSlot: 0,
    status: 'idle' as const,
    provider: 'anthropic' as const,
    model: 'claude-sonnet-4-5',
    createdAt: 1_766_000_000_000,
    updatedAt: 1_766_000_000_000,
    messages: [],
    ...overrides,
  };
}

test('Hi0ImPanel renders inline error alert with Retry and Dismiss even in an empty thread', async () => {
  const { Hi0ImPanel } = await import('../src/managed-agent/Hi0ImPanel.js');
  const { I18nProvider } = await import('../src/i18n/index.js');

  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(Hi0ImPanel, {
        configured: true,
        session: makeSession({ messages: [] }),
        streaming: null,
        lastError: 'Network disconnected while sending prompt',
        onSendPrompt: async () => null,
        onCancel: () => undefined,
        onAnswerQuestion: () => undefined,
      }),
    ),
  );

  assert.match(html, /class="hi0-im__empty"/, 'Empty thread state should still render');
  assert.match(html, /role="alert"/, 'Error banner must render outside the empty-state branch');
  assert.match(html, /Network disconnected while sending prompt/);
  assert.match(html, /hi0-im__error-btn--retry/);
  assert.match(html, /hi0-im__error-btn--dismiss/);
  assert.match(html, /Retry/);
  assert.match(html, /Dismiss/);
});

test('Hi0ImPanel retains and renders image-only user turns with attachment badges', async () => {
  const { Hi0ImPanel } = await import('../src/managed-agent/Hi0ImPanel.js');
  const { I18nProvider } = await import('../src/i18n/index.js');

  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(Hi0ImPanel, {
        configured: true,
        session: makeSession({
          messages: [
            {
              id: 'm_img_1',
              sessionId: 'main_session_1',
              role: 'user',
              text: '',
              channel: 'text',
              imageCount: 1,
              createdAt: 1_766_000_001_000,
            },
            {
              id: 'm_img_2',
              sessionId: 'main_session_1',
              role: 'user',
              text: 'Check these two screenshots',
              channel: 'text',
              imageCount: 2,
              createdAt: 1_766_000_002_000,
            },
          ],
        }),
        streaming: null,
        onSendPrompt: async () => null,
        onCancel: () => undefined,
        onAnswerQuestion: () => undefined,
      }),
    ),
  );

  assert.doesNotMatch(html, /class="hi0-im__empty"/, 'Image-only turn must prevent empty-state fallback');
  assert.match(html, /hi0-im__attachments-grid/);
  assert.match(html, /hi0-im__img-badge/);
  assert.match(html, /1 image/);
  assert.match(html, /2 images/);
  assert.match(html, /Check these two screenshots/);
});

test('steerManagedSession captures HTTP and network errors in lastError and clears on success', async () => {
  const {
    steerManagedSession,
    getManagedAgentSnapshot,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent.js');

  resetManagedAgentStoreForTest();

  // 1. HTTP error JSON payload
  const httpFailOk = await steerManagedSession('Pause and inspect logs', {
    sessionId: 'sess_steer_1',
    fetchImpl: async () =>
      new Response(JSON.stringify({ ok: false, error: 'Turn is not steerable right now' }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      }),
  });
  assert.equal(httpFailOk, false);
  assert.equal(getManagedAgentSnapshot().lastError, 'Turn is not steerable right now');

  // 2. Network exception
  const netFailOk = await steerManagedSession('Retry steer', {
    sessionId: 'sess_steer_1',
    fetchImpl: async () => {
      throw new Error('Failed to fetch');
    },
  });
  assert.equal(netFailOk, false);
  assert.equal(getManagedAgentSnapshot().lastError, 'Failed to fetch');

  // 3. Success clears lastError
  const successOk = await steerManagedSession('Continue normally', {
    sessionId: 'sess_steer_1',
    fetchImpl: async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  });
  assert.equal(successOk, true);
  assert.equal(getManagedAgentSnapshot().lastError, null);
  resetManagedAgentStoreForTest();
});

test('interactWithManagedHi0 inserts optimistic image-only drawer turn with imageCount and rolls back on failure', async () => {
  const {
    MANAGED_AGENT_ACTIONS,
    getManagedAgentSnapshot,
    resetManagedAgentStoreForTest,
    refreshManagedStatus,
  } = await import('../src/managed-agent/useManagedAgent.js');
  const { reconcileOptimisticMessage } = await import(
    '../src/managed-agent/thread-state-ledger.js'
  );

  resetManagedAgentStoreForTest();

  // Seed mainSessionId via refreshManagedStatus
  await refreshManagedStatus(async (input) => {
    const url = String(input);
    if (url.includes('/api/managed/status')) {
      return new Response(
        JSON.stringify({
          configured: true,
          mainSessionId: 'main_img_test',
          config: { activeProvider: 'anthropic', model: 'claude-sonnet-4-5', providers: {} },
          recentSessions: [makeSession({ id: 'main_img_test' })],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  let sawOptimisticImageTurn = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    const snap = getManagedAgentSnapshot();
    const mainDetail = snap.sessionDetails['main_img_test'];
    sawOptimisticImageTurn = Boolean(
      mainDetail?.messages.some((m) => m.role === 'user' && m.text === '' && m.imageCount === 1),
    );
    return new Response(JSON.stringify({ ok: false, error: 'Upstream unavailable' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  let failedRes: Awaited<ReturnType<typeof MANAGED_AGENT_ACTIONS.interactWithHi0>> = null;
  try {
    failedRes = await MANAGED_AGENT_ACTIONS.interactWithHi0('', {
      channel: 'drawer',
      images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
    });
  } finally {
    globalThis.fetch = origFetch;
  }

  assert.equal(sawOptimisticImageTurn, true, 'Optimistic image-only user turn should be inserted before response');
  assert.equal(failedRes, null);
  assert.equal(getManagedAgentSnapshot().lastError, 'Upstream unavailable');
  assert.equal(
    getManagedAgentSnapshot().sessionDetails['main_img_test']?.messages.length ?? 0,
    0,
    'Optimistic image-only user turn should roll back on failure',
  );

  // Verify ledger reconciles optimistic image-only turn with server message without losing stable key
  const reconciled = reconcileOptimisticMessage(
    [
      {
        id: 'local_user_img_1',
        sessionId: 'main_img_test',
        role: 'user',
        text: '',
        channel: 'text',
        imageCount: 1,
        createdAt: 1000,
      },
    ],
    {
      id: 'mmsg_server_img_1',
      sessionId: 'main_img_test',
      role: 'user',
      text: '',
      channel: 'text',
      imageCount: 1,
      createdAt: 1005,
    },
  );
  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0]?.id, 'mmsg_server_img_1');
  assert.equal(reconciled[0]?.optimisticId, 'local_user_img_1');
  assert.equal(reconciled[0]?.imageCount, 1);

  resetManagedAgentStoreForTest();
});

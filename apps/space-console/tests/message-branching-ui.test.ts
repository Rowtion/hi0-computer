import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ManagedMessage, ManagedSessionDetail } from '@hi0/protocol';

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

test('managed-agent-reducer replaces active branch messages on session.updated with messages payload', async () => {
  const { applyManagedEventToSnapshot } = await import(
    '../src/managed-agent/managed-agent-reducer.js'
  );
  const now = Date.now();
  const initialMsg: ManagedMessage = {
    id: 'msg_u1',
    sessionId: 'sess_1',
    role: 'user',
    text: 'Branch 1 prompt',
    createdAt: now,
    parentMessageId: null,
    siblingIndex: 0,
    siblingCount: 2,
    siblingIds: ['msg_u1', 'msg_u1_v2'],
  };
  const switchedMessages: ManagedMessage[] = [
    {
      id: 'msg_u1_v2',
      sessionId: 'sess_1',
      role: 'user',
      text: 'Branch 2 prompt',
      createdAt: now + 100,
      parentMessageId: null,
      siblingIndex: 1,
      siblingCount: 2,
      siblingIds: ['msg_u1', 'msg_u1_v2'],
    },
    {
      id: 'msg_a1_v2',
      sessionId: 'sess_1',
      role: 'assistant',
      text: 'Branch 2 reply',
      createdAt: now + 200,
      parentMessageId: 'msg_u1_v2',
      siblingIndex: 0,
      siblingCount: 1,
      siblingIds: ['msg_a1_v2'],
    },
  ];

  const baseDetail: ManagedSessionDetail = {
    id: 'sess_1',
    title: 'Branch test',
    status: 'idle',
    agentId: 'default',
    provider: 'openai',
    model: 'gpt-5.4',
    createdAt: now,
    updatedAt: now,
    messages: [initialMsg],
  };

  const baseSnap = {
    loaded: true,
    available: true,
    configured: true,
    config: {
      activeProvider: 'openai',
      model: 'gpt-5.4',
      baseUrl: 'https://api.openai.com/v1',
      effortMode: 'low',
      hasApiKey: true,
      oauthConnected: false,
      configuredProviders: {},
    },
    presets: [],
    discoveredModelsByProvider: {},
    latencyByProvider: {},
    sessions: [baseDetail],
    mainSessionId: 'sess_1',
    externalDesktops: [],
    selectedSessionId: 'sess_1',
    stageSessionId: null,
    stageDismissedUpdatedAt: null,
    activeSession: baseDetail,
    sessionDetails: { sess_1: baseDetail },
    streamingBySession: {},
    heartbeatsBySession: {},
    sidecarBySession: {},
    queuedTasks: [],
    schedules: [],
    sending: false,
    lastError: null,
    sseConnected: true,
    queueBlockedByHumanLock: false,
    lastSeq: 0,
  } as Parameters<typeof applyManagedEventToSnapshot>[0];

  const nextSnap = applyManagedEventToSnapshot(baseSnap, {
    seq: 1,
    type: 'session.updated',
    sessionId: 'sess_1',
    timestamp: now + 250,
    session: { ...baseDetail, updatedAt: now + 250 },
    messages: switchedMessages,
  });

  const nextDetail = nextSnap.sessionDetails['sess_1'];
  assert.ok(nextDetail);
  assert.deepEqual(
    nextDetail.messages.map((m) => m.id),
    ['msg_u1_v2', 'msg_a1_v2'],
  );
  assert.equal(nextDetail.messages[0]?.siblingIndex, 1);
  assert.equal(nextDetail.messages[0]?.siblingCount, 2);
});

test('MessageTurnActions and MessageInlineEditor render sibling switcher, edit/regenerate buttons, and disabled streaming hint', async () => {
  const { MessageTurnActions, MessageInlineEditor } = await import(
    '../src/managed-agent/MessageBranchControls.js'
  );
  const { I18nProvider } = await import('../src/i18n/index.js');

  const userMsg: ManagedMessage = {
    id: 'u2',
    sessionId: 's1',
    role: 'user',
    text: 'Original prompt',
    createdAt: Date.now(),
    parentMessageId: null,
    siblingIndex: 1,
    siblingCount: 2,
    siblingIds: ['u1', 'u2'],
  };

  const assistantMsg: ManagedMessage = {
    id: 'a2',
    sessionId: 's1',
    role: 'assistant',
    text: 'Regenerated reply',
    createdAt: Date.now(),
    parentMessageId: 'u2',
    siblingIndex: 0,
    siblingCount: 3,
    siblingIds: ['a2', 'a3', 'a4'],
  };

  const userHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(MessageTurnActions, {
        msg: userMsg,
        onStartEdit: () => {},
        onSwitchBranch: () => {},
      }),
    ),
  );
  assert.match(userHtml, /2 \/ 2/);
  assert.match(userHtml, /data-branch-edit-btn="true"/);
  assert.doesNotMatch(userHtml, /data-branch-regenerate-btn="true"/);

  const assistantHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(MessageTurnActions, {
        msg: assistantMsg,
        disabled: true,
        onRegenerate: () => {},
        onSwitchBranch: () => {},
      }),
    ),
  );
  assert.match(assistantHtml, /1 \/ 3/);
  assert.match(assistantHtml, /data-branch-regenerate-btn="true"/);
  assert.match(assistantHtml, /disabled=""/);
  assert.match(assistantHtml, /Stop the active turn first to edit, regenerate, or switch branches\./);

  const editorHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(MessageInlineEditor, {
        initialText: 'Draft prompt',
        disabled: true,
        onCancel: () => {},
        onSave: () => {},
      }),
    ),
  );
  assert.match(editorHtml, /Draft prompt/);
  assert.match(editorHtml, /Save &amp; send/);
  assert.match(editorHtml, /Cancel/);
  assert.match(editorHtml, /Stop the active turn first to edit, regenerate, or switch branches\./);
});

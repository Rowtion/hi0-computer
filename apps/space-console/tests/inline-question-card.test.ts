import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ManagedQuestionRequest, ManagedSessionDetail } from '../src/managed-agent/types';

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
const consoleRoot = resolve(__dirname, '..');

function makeRichQuestion(): ManagedQuestionRequest {
  return {
    requestId: 'req_deploy_1',
    sessionId: 'sess_wait_1',
    createdAt: 1_766_000_000_000,
    allowPartialAnswers: true,
    questions: [
      {
        id: 'env',
        header: 'Environment',
        question: 'Which target environments should I deploy, and any release notes?',
        allowMultiple: true,
        allowFreeForm: true,
        options: [
          { id: 'staging', label: 'Staging' },
          { id: 'canary', label: 'Canary' },
          { id: 'us_west', label: 'US-West' },
          { id: 'eu_central', label: 'EU-Central' },
        ],
      },
      {
        id: 'notes',
        header: 'Release notes',
        question: 'Enter any custom release note for the changelog',
      },
    ],
  };
}

function makeWaitingSession(overrides: Partial<ManagedSessionDetail> = {}): ManagedSessionDetail {
  return {
    id: 'sess_wait_1',
    agentId: 'hi0',
    title: 'Deploy API',
    status: 'waiting_question',
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    sessionKind: 'main',
    desktopSlot: 0,
    createdAt: 1_766_000_000_000,
    updatedAt: 1_766_000_010_000,
    pendingQuestion: makeRichQuestion(),
    messages: [],
    ...overrides,
  };
}

test('Hi0ImPanel renders ManagedQuestionCard inline with all options, free-text inputs, multi-question fields, and Decline/Submit actions', async () => {
  const { Hi0ImPanel } = await import('../src/managed-agent/Hi0ImPanel');
  const { I18nProvider } = await import('../src/i18n/index');

  const session = makeWaitingSession({
    messages: [
      {
        id: 'm1',
        sessionId: 'sess_wait_1',
        role: 'user',
        text: 'Deploy the latest build to staging and canary',
        createdAt: 1_766_000_001_000,
      },
      {
        id: 'm2',
        sessionId: 'sess_wait_1',
        role: 'assistant',
        text: 'Tests passed. Please confirm target environments before I start.',
        createdAt: 1_766_000_002_000,
      },
    ],
  });

  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(Hi0ImPanel, {
        configured: true,
        session,
        streaming: null,
        onSendPrompt: () => undefined,
        onCancel: () => undefined,
        onAnswerQuestion: () => undefined,
      }),
    ),
  );

  assert.match(html, /hi0-mqcard hi0-mqcard--inline/);
  assert.ok(html.includes('Environment'), 'Header badge must render');
  assert.ok(html.includes('Staging'));
  assert.ok(html.includes('Canary'));
  assert.ok(html.includes('US-West'));
  assert.ok(html.includes('EU-Central'), 'Fourth option must not be truncated');
  assert.ok(html.includes('Release notes'), 'Second question header must render');
  assert.ok(
    html.includes('Enter any custom release note for the changelog'),
    'Second free-text question must render',
  );
  // Both allowFreeForm question 1 and optionless question 2 render text inputs
  const inputMatches = html.match(/<input\b/g) ?? [];
  assert.equal(inputMatches.length, 2, 'Expected two free-text inputs across both questions');
  assert.match(html, /hi0-mqcard__footer/);
});

test('Hi0ImPanel bypasses empty state for voice-initiated waiting_question sessions while keeping voice turns hidden', async () => {
  const { Hi0ImPanel } = await import('../src/managed-agent/Hi0ImPanel');
  const { I18nProvider } = await import('../src/i18n/index');

  const voiceOnlySession = makeWaitingSession({
    messages: [
      {
        id: 'v1',
        sessionId: 'sess_wait_1',
        role: 'user',
        channel: 'voice',
        text: 'Voice ASR transcript fragment',
        createdAt: 1_766_000_001_000,
      },
      {
        id: 'v2',
        sessionId: 'sess_wait_1',
        role: 'assistant',
        channel: 'voice',
        text: 'Voice assistant reply',
        createdAt: 1_766_000_002_000,
      },
    ],
  });

  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(Hi0ImPanel, {
        configured: true,
        session: voiceOnlySession,
        streaming: null,
        onSendPrompt: () => undefined,
        onCancel: () => undefined,
        onAnswerQuestion: () => undefined,
      }),
    ),
  );

  assert.doesNotMatch(
    html,
    /hi0-im__empty/,
    'Empty state must be bypassed when pendingQuestion exists',
  );
  assert.match(
    html,
    /hi0-mqcard hi0-mqcard--inline/,
    'Voice-initiated pendingQuestion must render ManagedQuestionCard inline',
  );
  assert.equal(
    html.includes('Voice ASR transcript fragment'),
    false,
    'Voice transcript messages must remain filtered out of Hi0ImPanel',
  );
  assert.equal(
    html.includes('Voice assistant reply'),
    false,
    'Voice assistant messages must remain filtered out of Hi0ImPanel',
  );
});

test('Hi0ImPanel auto-scroll tail key tracks pendingQuestion requestId', () => {
  const src = readFileSync(resolve(consoleRoot, 'src/managed-agent/Hi0ImPanel.tsx'), 'utf8');
  assert.match(
    src,
    /pendingQuestion\?\.requestId\s*\?\?\s*''/,
    'Hi0ImPanel must include pendingQuestion?.requestId ?? "" in messageTailKey',
  );
  assert.match(
    src,
    /messages\.length\s*===\s*0\s*&&\s*!isMainRunning\s*&&\s*!pendingQuestion/,
    'Hi0ImPanel empty-state guard must check !pendingQuestion',
  );
  assert.doesNotMatch(
    src,
    /hi0-im__question-options/,
    'Custom option-button renderer must be removed from Hi0ImPanel',
  );
});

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

test('Hi0WorkspaceStrip delegates pendingQuestion to ManagedQuestionCard inline and App.tsx returns mutation result without void', () => {
  const stripSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/Hi0WorkspaceStrip.tsx'),
    'utf8',
  );
  assert.match(
    stripSrc,
    /<ManagedQuestionCard[\s\S]*?key=\{resolvedFlowTask\.pendingQuestion\.requestId\}[\s\S]*?inline/,
    'Hi0WorkspaceStrip must render ManagedQuestionCard inline keyed by requestId',
  );
  assert.match(
    stripSrc,
    /onAnswerQuestion\?\.\(requestId,\s*answers,\s*'answered',\s*resolvedFlowTask\.id\)/,
    'Hi0WorkspaceStrip must wire onAnswer with resolvedFlowTask.id',
  );
  assert.match(
    stripSrc,
    /onAnswerQuestion\?\.\(requestId,\s*\{\},\s*'declined',\s*resolvedFlowTask\.id\)/,
    'Hi0WorkspaceStrip must wire onDecline with resolvedFlowTask.id',
  );
  assert.doesNotMatch(
    stripSrc,
    /\.options\s*\.slice\(0,\s*3\)/,
    'Hi0WorkspaceStrip must not truncate options with .slice(0, 3)',
  );
  assert.match(
    stripSrc,
    /onAnswerQuestion\?:\s*\([\s\S]*?\)\s*=>\s*void\s*\|\s*Promise<unknown>/,
    'Hi0WorkspaceStripProps.onAnswerQuestion must allow Promise<unknown> return values',
  );

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  const stripCallMatch = appSrc.match(/<Hi0WorkspaceStrip[\s\S]*?\/>/);
  assert.ok(stripCallMatch, 'Expected <Hi0WorkspaceStrip /> in App.tsx');
  assert.doesNotMatch(
    stripCallMatch[0],
    /onAnswerQuestion=\{\([^)]*\)\s*=>\s*void\s+managedActions\.answerQuestion/,
    'App.tsx must not wrap Hi0WorkspaceStrip onAnswerQuestion with void',
  );
  assert.match(
    stripCallMatch[0],
    /onAnswerQuestion=\{\([^)]*\)\s*=>\s*managedActions\.answerQuestion\(/,
    'App.tsx must return managedActions.answerQuestion directly to Hi0WorkspaceStrip',
  );
});

test('Execution Flow Popover stylesheet constrains height and scrolls multi-question cards without clipping footer', () => {
  const css = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/hi0-workspace-strip.css'),
    'utf8',
  );
  const popoverBlock = css.match(/\.hi0-execution-popover\s*\{[^}]*\}/);
  assert.ok(popoverBlock, 'Expected .hi0-execution-popover rule');
  assert.match(popoverBlock[0], /max-height:/);
  assert.match(popoverBlock[0], /overflow:\s*hidden;/);

  const questionBlock = css.match(/\.hi0-execution-popover__question\s*\{[^}]*\}/);
  assert.ok(questionBlock, 'Expected .hi0-execution-popover__question rule');
  assert.match(questionBlock[0], /overflow-y:\s*auto;/);
  assert.match(questionBlock[0], /min-height:\s*0;/);
  assert.doesNotMatch(
    questionBlock[0],
    /warning-soft/,
    'Popover question wrapper must preserve calm matte styling without warning chrome',
  );

  const footerBlock = css.match(/\.hi0-execution-popover__footer\s*\{[^}]*\}/);
  assert.ok(footerBlock, 'Expected .hi0-execution-popover__footer rule');
  assert.match(footerBlock[0], /flex-shrink:\s*0;/);
});

test('NeedsYouTray and ManagedQuestionCard delegate to ClarifyingQuestionForm with distinct surface markup and badge tones', async () => {
  const { NeedsYouTray } = await import('../src/agent-island/NeedsYouTray');
  const { ManagedQuestionCard } = await import('../src/managed-agent/ManagedQuestionCard');
  const { I18nProvider } = await import('../src/i18n/index');
  const { LiveAnnouncerProvider } = await import('../src/ui/index');

  const request = makeRichQuestion();

  const trayHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(NeedsYouTray, {
          pendingQuestion: request,
          onAnswerQuestion: () => undefined,
        }),
      ),
    ),
  );

  assert.match(trayHtml, /class="hi0-di-decision-card"[^>]*data-decision-kind="question"/);
  assert.match(trayHtml, /hi0-di-decision-card__questions/);
  assert.match(trayHtml, /hi0-di-decision-card__qtext/);
  assert.match(trayHtml, /hi0-di-decision-card__actions/);
  assert.match(trayHtml, /data-action="decline-question"/);
  assert.match(trayHtml, /data-action="answer-question"/);
  assert.ok(trayHtml.includes('Environment'));

  const cardHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ManagedQuestionCard, {
        request,
        onAnswer: () => undefined,
        onDecline: () => undefined,
      }),
    ),
  );

  assert.match(cardHtml, /class="hi0-mqcard"/);
  assert.match(cardHtml, /hi0-mqcard__list/);
  assert.match(cardHtml, /hi0-mqcard__question/);
  assert.match(cardHtml, /hi0-mqcard__footer/);
  assert.ok(cardHtml.includes('Environment'));
  assert.doesNotMatch(cardHtml, /data-decision-kind="question"/);

  const traySrc = readFileSync(resolve(consoleRoot, 'src/agent-island/NeedsYouTray.tsx'), 'utf8');
  assert.match(traySrc, /<ClarifyingQuestionForm[\s\S]*?variant="tray"[\s\S]*?badgeTone="warning"/);
  const cardSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/ManagedQuestionCard.tsx'),
    'utf8',
  );
  assert.match(cardSrc, /<ClarifyingQuestionForm[\s\S]*?badgeTone="info"/);
});

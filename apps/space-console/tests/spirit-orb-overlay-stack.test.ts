import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { React?: unknown }).React = React;

const cssStubLoader = `
export async function load(url, context, nextLoad) {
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
register(`data:text/javascript;base64,${Buffer.from(cssStubLoader, 'utf8').toString('base64')}`);

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, '../src');

const noop = () => undefined;

const baseProps = {
  visible: true,
  configured: true,
  session: null,
  streaming: null,
  lastError: null,
  useSubtitlePortal: false,
  onSendPrompt: noop,
  onCancel: noop,
  onAnswerQuestion: noop,
  onCreateNewSession: noop,
  onOpenFullActivitySession: noop,
  onOpenAgentSettings: noop,
};

test('SpiritOrbDock renders blocking question card and audio-unlock alert inside one shared overlay stack in farthest-to-closest order', async () => {
  const { I18nProvider } = await import('../src/i18n/index.js');
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock.js');

  const pendingQuestion = {
    requestId: 'req-overlay-1',
    questions: [
      {
        header: 'Confirm action',
        question: 'Proceed with deployment?',
        options: [
          { label: 'Yes', description: 'Deploy now' },
          { label: 'No', description: 'Cancel' },
        ],
      },
    ],
  };

  for (const stage of ['orb', 'capsule'] as const) {
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(SpiritOrbDock, {
          ...baseProps,
          initialStage: stage,
          liveVoiceActive: true,
          liveAudioPlaybackBlocked: true,
          session: {
            id: 'sess-overlay-1',
            title: 'Overlay test',
            createdAt: 1,
            updatedAt: 1,
            messages: [],
            pendingQuestion,
          } as never,
        }),
      ),
    );

    const stackIdx = html.indexOf('class="hi0-spirit-dock__overlay-stack"');
    const questionIdx = html.indexOf('class="hi0-spirit-dock__orb-question"');
    const unlockIdx = html.indexOf(
      'class="hi0-spirit-dock__voice-alert hi0-spirit-dock__voice-alert--audio-unlock"',
    );
    assert.ok(stackIdx >= 0, `expected unified overlay stack in stage=${stage}`);
    assert.ok(questionIdx > stackIdx, `expected question card inside overlay stack in stage=${stage}`);
    assert.ok(
      unlockIdx > questionIdx,
      `expected audio-unlock alert after question card (closest to dock) in stage=${stage}`,
    );
    assert.doesNotMatch(
      html,
      /data-has-audio-unlock/,
      'hardcoded data-has-audio-unlock offset attribute must be removed',
    );
  }
});

test('SpiritOrbDock wraps voice error alerts inside .hi0-spirit-dock__overlay-stack across orb, capsule, and panel stages', async () => {
  const { I18nProvider } = await import('../src/i18n/index.js');
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock.js');

  for (const stage of ['orb', 'capsule', 'panel'] as const) {
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(SpiritOrbDock, {
          ...baseProps,
          initialStage: stage,
          liveVoiceActive: false,
          liveVoiceError: 'Voice connection lost.',
        }),
      ),
    );

    const stackIdx = html.indexOf('class="hi0-spirit-dock__overlay-stack"');
    const alertIdx = html.indexOf('class="hi0-spirit-dock__voice-alert"');
    assert.ok(stackIdx >= 0, `expected overlay stack in stage=${stage}`);
    assert.ok(alertIdx > stackIdx, `expected voice error alert inside overlay stack in stage=${stage}`);
    assert.match(html, /data-placement="(top|bottom)"/);
    assert.match(html, /data-halign="(left|center|right)"/);
  }
});

test('SpiritOrbDock source orders all five overlays inside .hi0-spirit-dock__overlay-stack, preserves overhead dark-chrome scoping, and suppresses hover-tip when any overlay is active', () => {
  const dockSrc = readFileSync(resolve(SRC, 'managed-agent/SpiritOrbDock.tsx'), 'utf8');

  const stackStart = dockSrc.indexOf('className="hi0-spirit-dock__overlay-stack"');
  assert.ok(stackStart >= 0, 'SpiritOrbDock must render .hi0-spirit-dock__overlay-stack');
  const stackSlice = dockSrc.slice(stackStart, stackStart + 14_500);

  const questionIdx = stackSlice.indexOf('className="hi0-spirit-dock__orb-question"');
  const dropIdx = stackSlice.indexOf('className="hi0-spirit-drop-banner"');
  const overheadIdx = stackSlice.indexOf('className="hi0-spirit-dock__overhead arc-ui"');
  const unlockIdx = stackSlice.indexOf(
    'className="hi0-spirit-dock__voice-alert hi0-spirit-dock__voice-alert--audio-unlock"',
  );
  const voiceErrIdx = stackSlice.indexOf('className="hi0-spirit-dock__voice-alert"');

  assert.ok(questionIdx > 0, 'question card must be inside overlay stack');
  assert.ok(dropIdx > questionIdx, 'drop banner must follow question card');
  assert.ok(overheadIdx > dropIdx, 'overhead attachments/sent-bubble group must follow drop banner');
  assert.ok(unlockIdx > overheadIdx, 'audio-unlock alert must follow overhead group (closest to dock)');
  assert.ok(voiceErrIdx > unlockIdx, 'voice error alert must be closest to dock');

  // data-has-audio-unlock workaround is removed
  assert.equal(
    dockSrc.includes('data-has-audio-unlock'),
    false,
    'SpiritOrbDock must not emit data-has-audio-unlock',
  );

  // Dark-chrome scoping stays only on .hi0-spirit-dock__overhead, not on .hi0-spirit-dock__overlay-stack
  const stackTag = stackSlice.slice(0, stackSlice.indexOf('>'));
  assert.equal(stackTag.includes('data-hi0-scope'), false);
  assert.equal(stackTag.includes('data-hi0-theme'), false);

  // Hover tip checks !hasOverlayStack
  const hoverTipIdx = dockSrc.indexOf('className="hi0-spirit-dock__hover-tip"');
  assert.ok(hoverTipIdx >= 0);
  const hoverGuardSlice = dockSrc.slice(Math.max(0, hoverTipIdx - 900), hoverTipIdx);
  assert.ok(
    hoverGuardSlice.includes('!hasOverlayStack'),
    'hover tip must stay hidden whenever any overlay in the shared stack is active',
  );
});

test('CSS unifies overlay positioning on .hi0-spirit-dock__overlay-stack and removes per-overlay absolute offsets', () => {
  const stageCss = readFileSync(resolve(SRC, 'managed-agent/managed-stage.css'), 'utf8');
  const voiceCss = readFileSync(resolve(SRC, 'managed-agent/live-voice-overlays.css'), 'utf8');

  // Shared flex-column stack owns absolute positioning, pointer-events: none, vertical placement, and edge alignment
  const stackBlock = stageCss.match(/\.hi0-spirit-dock__overlay-stack\s*\{([^}]*)\}/);
  assert.ok(stackBlock, 'managed-stage.css must define .hi0-spirit-dock__overlay-stack');
  assert.match(stackBlock[1], /position:\s*absolute/);
  assert.match(stackBlock[1], /pointer-events:\s*none/);
  assert.match(stackBlock[1], /display:\s*flex/);
  assert.match(stackBlock[1], /flex-direction:\s*column/);

  assert.match(
    stageCss,
    /\.hi0-spirit-dock__overlay-stack\[data-placement='bottom'\]\s*\{[^}]*flex-direction:\s*column-reverse/s,
    'bottom placement must mirror stack order via flex-direction: column-reverse',
  );
  assert.match(
    stageCss,
    /\.hi0-spirit-dock__overlay-stack\[data-halign='left'\]\s*\{[^}]*align-items:\s*flex-start/s,
  );
  assert.match(
    stageCss,
    /\.hi0-spirit-dock__overlay-stack\[data-halign='right'\]\s*\{[^}]*align-items:\s*flex-end/s,
  );

  // Abyss 72px top clearance preserved on the shared stack
  assert.match(
    stageCss,
    /\.hi0-spirit-dock\[data-bootstrap-phase='abyss'\]\s+\.hi0-spirit-dock__overlay-stack\[data-placement='top'\]\s*\{[^}]*bottom:\s*calc\(100%\s*\+\s*72px\)/s,
    'abyss bootstrap phase must preserve 72px top clearance',
  );

  // Hardcoded 56px audio-unlock workaround is gone
  assert.doesNotMatch(stageCss, /data-has-audio-unlock/);

  // Overhead wrapper is no longer position: absolute
  const overheadBlock = stageCss.match(/\.hi0-spirit-dock__overhead\s*\{([^}]*)\}/);
  assert.ok(overheadBlock);
  assert.doesNotMatch(overheadBlock[1], /position:\s*absolute/);
  assert.match(overheadBlock[1], /pointer-events:\s*none/);

  // Drop banner is no longer position: absolute or centered with translateX(-50%)
  const dropBlock = voiceCss.match(/\.hi0-spirit-drop-banner\s*\{([^}]*)\}/);
  assert.ok(dropBlock, 'live-voice-overlays.css must define .hi0-spirit-drop-banner');
  assert.doesNotMatch(dropBlock[1], /position:\s*absolute/);
  assert.doesNotMatch(dropBlock[1], /translateX\(-50%\)/);
  assert.doesNotMatch(voiceCss, /\.hi0-spirit-drop-banner\[data-placement='bottom'\]/);
});

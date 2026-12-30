import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ManagedDesktopDigestItem, ManagedSessionSummary } from '@hi0/protocol';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getLocale, setLocale } from '../src/i18n';
import type { LiveActivityHierarchy, LiveTracePhase } from '../src/types/activity';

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

function makeTaskDesktop(overrides: Partial<ManagedSessionSummary> = {}): ManagedSessionSummary {
  return {
    id: 'task_1',
    agentId: 'default',
    title: '2048 High Score',
    status: 'running',
    provider: 'gemini',
    model: 'gemini-3-pro',
    sessionKind: 'task',
    desktopSlot: 1,
    createdAt: 1_766_000_000_000,
    updatedAt: 1_766_000_005_000,
    ...overrides,
  };
}

function makeExternalDesktop(
  overrides: Partial<ManagedDesktopDigestItem> = {},
): ManagedDesktopDigestItem {
  return {
    desktopKind: 'external_agent',
    sessionId: 'ext_1',
    desktopSlot: 0,
    client: 'claude-code',
    displayName: 'Claude Code',
    title: 'Claude Code',
    status: 'running',
    color: '#D97757',
    updatedAt: 1_766_000_000_000,
    ...overrides,
  };
}

function extractFlowPillHtml(html: string): string {
  const match = html.match(/<button\b[^>]*class="hi0-workspace-strip__flow-pill"[^>]*>[\s\S]*?<\/button>/);
  assert.ok(match, 'Expected .hi0-workspace-strip__flow-pill button in rendered HTML');
  return match[0];
}

function extractAccessibleTextOrder(buttonHtml: string): string {
  // Remove aria-hidden subtrees (single-level spans/svgs/canvases used in the pill)
  const withoutHidden = buttonHtml
    .replace(/<(span|svg|canvas)\b[^>]*aria-hidden="true"[^>]*>[\s\S]*?<\/\1>/g, '')
    .replace(/<(svg|canvas)\b[^>]*aria-hidden="true"[^>]*\/>/g, '');
  return withoutHidden
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

test('src/ui exports useDisclosureFocusHandoff alongside VisuallyHidden and ToggleButton', async () => {
  const ui = await import('../src/ui');
  assert.equal(typeof ui.useDisclosureFocusHandoff, 'function');
  assert.equal(typeof ui.VisuallyHidden, 'function');
  assert.equal(typeof ui.ToggleButton, 'function');
});

test('Hi0WorkspaceStrip flow-pill satisfies Label in Name across idle, running, external-agent, and zh-Hans states', async () => {
  const originalLocale = getLocale();
  const { Hi0WorkspaceStrip } = await import('../src/managed-agent/Hi0WorkspaceStrip');

  try {
    await setLocale('en', { persist: false });

    // 1. Idle state (en)
    const idleHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'home',
        taskDesktops: [],
        externalDesktops: [],
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
      }),
    );
    const idlePill = extractFlowPillHtml(idleHtml);
    assert.doesNotMatch(idlePill, /<button\b[^>]*\baria-label=/, 'flow-pill must not override visible text with aria-label');
    assert.match(idlePill, /class="hi0-sr-only"[^>]*>[^<]*View active task execution flow<\/span>/);
    const idleAccName = extractAccessibleTextOrder(idlePill);
    assert.ok(idleAccName.startsWith('Idle'), `Expected idle accessible name to start with "Idle", got "${idleAccName}"`);
    assert.ok(idleAccName.includes('View active task execution flow'));

    // 2. Running task state (en)
    const runningTask = makeTaskDesktop({ id: 'task_run', title: '2048 High Score', status: 'running' });
    const runningHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'task_run',
        taskDesktops: [runningTask],
        externalDesktops: [],
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
      }),
    );
    const runningPill = extractFlowPillHtml(runningHtml);
    assert.doesNotMatch(runningPill, /<button\b[^>]*\baria-label=/);
    const runningAccName = extractAccessibleTextOrder(runningPill);
    assert.ok(runningAccName.startsWith('2048 '), `Expected running accessible name to start with "2048 ", got "${runningAccName}"`);
    assert.ok(runningAccName.includes('View active task execution flow'));

    // 3. External agent state (en)
    const extDesktop = makeExternalDesktop({ sessionId: 'claude_1', client: 'claude-code', displayName: 'Claude Code', status: 'running' });
    const extHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'ext:claude-code',
        taskDesktops: [],
        externalDesktops: [extDesktop],
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
      }),
    );
    const extPill = extractFlowPillHtml(extHtml);
    assert.doesNotMatch(extPill, /<button\b[^>]*\baria-label=/);
    const extAccName = extractAccessibleTextOrder(extPill);
    assert.ok(extAccName.startsWith('Claude Code Running'), `Expected external-agent accessible name to start with "Claude Code Running", got "${extAccName}"`);
    assert.ok(extAccName.includes('View active task execution flow'));

    // 4. Localized zh-Hans idle state
    await setLocale('zh-Hans', { persist: false });
    const zhIdleHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'home',
        taskDesktops: [],
        externalDesktops: [],
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
      }),
    );
    const zhIdlePill = extractFlowPillHtml(zhIdleHtml);
    assert.doesNotMatch(zhIdlePill, /<button\b[^>]*\baria-label=/);
    const zhIdleAccName = extractAccessibleTextOrder(zhIdlePill);
    assert.ok(zhIdleAccName.startsWith('空闲中'), `Expected zh-Hans accessible name to start with "空闲中", got "${zhIdleAccName}"`);
    assert.ok(zhIdleAccName.includes('查看当前任务执行进度'));
  } finally {
    await setLocale(originalLocale, { persist: false });
  }
});

test('Hi0WorkspaceStrip expanded popover sets tabIndex=-1, labels switcher group, and exposes aria-pressed on task chips', async () => {
  const originalLocale = getLocale();
  const { Hi0WorkspaceStrip } = await import('../src/managed-agent/Hi0WorkspaceStrip');

  try {
    await setLocale('en', { persist: false });
    const taskA = makeTaskDesktop({ id: 'task_a', title: '2048 High Score', status: 'running' });
    const taskB = makeTaskDesktop({ id: 'task_b', title: 'Chess Study', status: 'idle' });

    const expandedHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'task_a',
        taskDesktops: [taskA, taskB],
        externalDesktops: [],
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        initialFlowPopoverOpen: true,
      }),
    );

    assert.match(
      expandedHtml,
      /<section\b[^>]*class="hi0-execution-popover"[^>]*tabindex="-1"|<section\b[^>]*tabindex="-1"[^>]*class="hi0-execution-popover"/i,
    );
    assert.match(
      expandedHtml,
      /<div\b[^>]*class="hi0-execution-popover__switcher"[^>]*role="group"[^>]*aria-label="Task spaces"/,
    );

    const chipMatches = [...expandedHtml.matchAll(/<button\b[^>]*class="hi0-execution-popover__chip"[^>]*>/g)];
    assert.equal(chipMatches.length, 2, 'Expected 2 task switcher chips');
    assert.match(chipMatches[0][0], /aria-pressed="true"/);
    assert.match(chipMatches[0][0], /data-active="true"/);
    assert.match(chipMatches[1][0], /aria-pressed="false"/);
    assert.doesNotMatch(chipMatches[1][0], /data-active="true"/);
  } finally {
    await setLocale(originalLocale, { persist: false });
  }
});

test('Hi0WorkspaceStrip wires useDisclosureFocusHandoff and guards non-restoring close paths', () => {
  const stripSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/Hi0WorkspaceStrip.tsx'),
    'utf8',
  );
  const motionSrc = readFileSync(
    resolve(consoleRoot, 'src/agent-island/MotionPrimitives.tsx'),
    'utf8',
  );

  assert.match(stripSrc, /useDisclosureFocusHandoff\(\{/);
  assert.match(stripSrc, /triggerRef:\s*flowPillRef/);
  assert.match(stripSrc, /panelRef:\s*flowPopoverRef/);
  assert.match(stripSrc, /canRestore:\s*visible && !receded/);
  assert.match(stripSrc, /ref=\{flowPillRef\}/);
  assert.match(stripSrc, /ref=\{flowPopoverRef\}/);
  assert.match(stripSrc, /closeFlowPopoverWithFocusRestore\(\)/);
  assert.match(stripSrc, /onClick=\{closeFlowPopoverWithFocusRestore\}/);

  // MorphingLabel hides exiting nodes from AT via useIsPresent()
  assert.match(motionSrc, /useIsPresent\(\)/);
  assert.match(motionSrc, /aria-hidden=\{isPresent \? undefined : true\}/);
});

test('ActivityTimeline renders PhaseSegmentStrip with role=group and ToggleButton aria-pressed in both compact and full variants', async () => {
  const originalLocale = getLocale();
  const { ActivityTimeline } = await import('../src/agent-island/ActivityTimeline');

  const phases: LiveTracePhase[] = [
    {
      id: 'ph-1',
      index: 0,
      title: 'Scanning sources',
      kind: 'browse',
      groupKey: 'browse:0',
      source: 'declared',
      status: 'ok',
      startedAt: 1_766_000_000_000,
      finishedAt: 1_766_000_002_000,
      elapsedMs: 2_000,
      stepCount: 2,
      stepSeqs: [1, 2],
      targets: [],
      outputs: [],
    },
    {
      id: 'ph-2',
      index: 1,
      title: 'Running tests',
      kind: 'test',
      groupKey: 'test:1',
      source: 'declared',
      status: 'running',
      startedAt: 1_766_000_002_000,
      finishedAt: 1_766_000_005_000,
      elapsedMs: 3_000,
      stepCount: 1,
      stepSeqs: [3],
      targets: [],
      outputs: [],
    },
  ];

  const hierarchy: LiveActivityHierarchy = {
    client: 'hi0-builtin',
    userDisplayName: 'Hi0',
    traceId: 'trace-1',
    traceTitle: 'Verify build',
    traceSource: 'declared',
    turnId: 'turn-1',
    turnIndex: 1,
    turnTitle: 'Running checks',
    turnStatus: 'running',
    turnStartedAt: 1_766_000_000_000,
    turnElapsedMs: 5_000,
    activePhaseId: 'ph-2',
    stepCount: 3,
    phases,
  };

  try {
    await setLocale('en', { persist: false });

    const compactHtml = renderToStaticMarkup(
      React.createElement(ActivityTimeline, {
        variant: 'compact',
        hierarchies: [hierarchy],
        entries: [],
        onOpenOutput: () => undefined,
      }),
    );

    assert.match(
      compactHtml,
      /<div\b[^>]*role="group"[^>]*class="hi0-hier__segments"[^>]*aria-label="Recorded phase progress"/,
    );
    const compactSegments = [...compactHtml.matchAll(/<button\b[^>]*class="hi0-hier__segment"[^>]*>/g)];
    assert.equal(compactSegments.length, 2);
    assert.match(compactSegments[0][0], /aria-pressed="false"/);
    assert.match(compactSegments[0][0], /aria-label="Scanning sources"/);
    assert.match(compactSegments[1][0], /aria-pressed="false"/);
    assert.match(compactSegments[1][0], /aria-label="Running tests"/);

    const fullHtml = renderToStaticMarkup(
      React.createElement(ActivityTimeline, {
        variant: 'full',
        runId: 'run-1',
        phases,
        stepsByPhase: new Map(),
        ungroupedSteps: [],
        showSegments: true,
        copiedKeys: {},
        onCopy: () => undefined,
      }),
    );

    assert.match(
      fullHtml,
      /<div\b[^>]*role="group"[^>]*class="hi0-act-segments"[^>]*aria-label="Recorded phase progress"/,
    );
    const fullSegments = [...fullHtml.matchAll(/<button\b[^>]*class="hi0-act-segment"[^>]*>/g)];
    assert.equal(fullSegments.length, 2);
    assert.match(fullSegments[0][0], /aria-pressed="false"/);
    assert.match(fullSegments[0][0], /aria-label="Scanning sources"/);
    assert.match(fullSegments[1][0], /aria-pressed="true"/);
    assert.match(fullSegments[1][0], /aria-label="Running tests"/);
  } finally {
    await setLocale(originalLocale, { persist: false });
  }
});

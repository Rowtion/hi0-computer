import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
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

test('src/ui exports useDisclosureFocusHandoff alongside VisuallyHidden and ToggleButton', async () => {
  const ui = await import('../src/ui');
  assert.equal(typeof ui.useDisclosureFocusHandoff, 'function');
  assert.equal(typeof ui.VisuallyHidden, 'function');
  assert.equal(typeof ui.ToggleButton, 'function');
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

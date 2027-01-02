import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getLocale, setLocale } from '../src/i18n';
import type { LiveActivityHierarchy } from '../src/types/activity';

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
register(`data:text/javascript,${encodeURIComponent(assetLoaderSource)}`);

function makeHierarchy(overrides: Partial<LiveActivityHierarchy>): LiveActivityHierarchy {
  const now = Date.now();
  return {
    client: 'hi0-builtin',
    userDisplayName: 'Hi0',
    sessionId: 'task_1',
    traceId: 'trace-1',
    traceTitle: 'Build 2048 game engine',
    traceSource: 'declared',
    turnId: 'turn-1',
    turnIndex: 1,
    turnTitle: 'Implementing 2048 board',
    turnStatus: 'running',
    turnStartedAt: now - 25_000,
    turnElapsedMs: 25_000,
    activePhaseId: 'ph-1',
    stepCount: 2,
    phases: [
      {
        id: 'ph-1',
        index: 0,
        title: 'Scaffold 2048 grid',
        kind: 'run',
        groupKey: 'run:0',
        source: 'declared',
        status: 'running',
        startedAt: now - 25_000,
        finishedAt: now,
        elapsedMs: 25_000,
        stepCount: 2,
        stepSeqs: [1, 2],
        targets: [],
        outputs: [],
      },
    ],
    ...overrides,
  };
}

test('ActivityTimeline standalone mode (embedded=false) preserves hero, subbar, and footer unchanged', async () => {
  const originalLocale = getLocale();
  await setLocale('en', { persist: false });
  try {
    const { ActivityTimeline } = await import('../src/agent-island/ActivityTimeline');
    const hierarchy = makeHierarchy({
      traceId: 'trace-standalone',
      traceTitle: 'Standalone Run',
    });
    const html = renderToStaticMarkup(
      React.createElement(ActivityTimeline, {
        variant: 'compact',
        hierarchy,
        entries: [],
        onOpenRun: () => undefined,
        onOpenOutput: () => undefined,
      }),
    );
    assert.match(html, /hi0-hier__hero/);
    assert.match(html, /hi0-hier__subbar/);
    assert.match(html, /hi0-hier__footer/);
    assert.match(html, /hi0-hier__open-run/);
    assert.doesNotMatch(html, /data-embedded="true"/);
  } finally {
    await setLocale(originalLocale, { persist: false });
  }
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  MANAGED_SESSION_STATUSES,
  type ManagedDesktopDigestItem,
  type ManagedSessionSummary,
} from '@hi0/protocol';
import { getLocale, setLocale } from '../src/i18n';
import {
  getExternalDesktopId,
  partitionExternalDesktops,
  resolveDesktopStatus,
} from '../src/managed-agent/desktop-status';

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

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function makeTaskDesktop(overrides: Partial<ManagedSessionSummary>): ManagedSessionSummary {
  const now = 1_766_000_000_000;
  return {
    id: 'task_1',
    agentId: 'default',
    title: 'Competitor Audit',
    status: 'idle',
    provider: 'gemini',
    model: 'gemini-3-pro',
    createdAt: now - 60_000,
    updatedAt: now,
    sessionKind: 'task',
    desktopSlot: 1,
    ...overrides,
  };
}

function makeExternalDesktop(
  overrides: Partial<ManagedDesktopDigestItem>,
): ManagedDesktopDigestItem {
  return {
    desktopKind: 'external_agent',
    sessionId: 'ext:claude',
    desktopSlot: 0,
    title: 'Claude',
    status: 'idle',
    client: 'claude',
    displayName: 'Claude',
    color: '#D97757',
    updatedAt: 1_766_000_000_000,
    ...overrides,
  };
}

test('resolveDesktopStatus maps all six MANAGED_SESSION_STATUSES and delivered precedence in en and zh-Hans', () => {
  const enDict = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/en/desktop.json'), 'utf8'),
  ) as Record<string, string>;
  const zhDict = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/zh-Hans/desktop.json'), 'utf8'),
  ) as Record<string, string>;
  const tEn = (key: string) => enDict[key] ?? key;
  const tZh = (key: string) => zhDict[key] ?? key;

  assert.equal(MANAGED_SESSION_STATUSES.length, 6);

  const running = resolveDesktopStatus('running', false, tEn);
  assert.equal(running.key, 'running');
  assert.equal(running.dotStatus, 'running');
  assert.equal(running.isActive, true);
  assert.equal(running.shortLabel, 'Running');
  assert.equal(running.terminalSummary, null);

  const waitingHuman = resolveDesktopStatus('waiting_human', false, tEn);
  assert.equal(waitingHuman.key, 'waiting_human');
  assert.equal(waitingHuman.dotStatus, 'waiting_human');
  assert.equal(waitingHuman.isActive, true);
  assert.equal(waitingHuman.shortLabel, 'Needs input');

  const waitingQuestion = resolveDesktopStatus('waiting_question', false, tEn);
  assert.equal(waitingQuestion.key, 'waiting_human');
  assert.equal(waitingQuestion.dotStatus, 'waiting_human');
  assert.equal(waitingQuestion.isActive, true);

  // error overrides artifact presence
  const errored = resolveDesktopStatus('error', true, tEn);
  assert.equal(errored.key, 'error');
  assert.equal(errored.dotStatus, 'error');
  assert.equal(errored.isActive, false);
  assert.equal(errored.shortLabel, 'Failed');
  assert.equal(errored.terminalSummary, 'Task stopped with an error.');
  assert.equal(resolveDesktopStatus('error', false, tZh).shortLabel, '已失败');

  // cancelled overrides artifact presence
  const cancelled = resolveDesktopStatus('cancelled', true, tEn);
  assert.equal(cancelled.key, 'cancelled');
  assert.equal(cancelled.dotStatus, 'cancelled');
  assert.equal(cancelled.isActive, false);
  assert.equal(cancelled.shortLabel, 'Stopped');
  assert.equal(cancelled.terminalSummary, 'Task was stopped.');
  assert.equal(resolveDesktopStatus('cancelled', false, tZh).shortLabel, '已停止');

  // idle + artifact -> delivered
  const delivered = resolveDesktopStatus('idle', true, tEn);
  assert.equal(delivered.key, 'delivered');
  assert.equal(delivered.dotStatus, 'delivered');
  assert.equal(delivered.isActive, false);
  assert.equal(delivered.shortLabel, 'Delivered');
  assert.equal(delivered.terminalSummary, 'Deliverable is ready on this desktop.');

  // idle without artifact -> idle ("Done")
  const idle = resolveDesktopStatus('idle', false, tEn);
  assert.equal(idle.key, 'idle');
  assert.equal(idle.dotStatus, 'idle');
  assert.equal(idle.isActive, false);
  assert.equal(idle.shortLabel, 'Done');
  assert.equal(idle.terminalSummary, 'Task completed.');
});

test('partitionExternalDesktops caps inline at 4 and promotes an active overflow desktop into inline slots', () => {
  const six = ['claude', 'codex', 'gemini', 'terminal', 'deepseek', 'qwen'].map((name) =>
    makeExternalDesktop({
      sessionId: `ext:${name}`,
      client: name,
      title: name,
      displayName: name,
    }),
  );

  // Under limit: no overflow
  const under = partitionExternalDesktops(six.slice(0, 4), 'home', 4);
  assert.equal(under.inline.length, 4);
  assert.equal(under.overflow.length, 0);

  // Six desktops, active on home: first 4 inline, 5th & 6th in overflow
  const defaultPart = partitionExternalDesktops(six, 'home', 4);
  assert.deepEqual(
    defaultPart.inline.map(getExternalDesktopId),
    ['ext:claude', 'ext:codex', 'ext:gemini', 'ext:terminal'],
  );
  assert.deepEqual(defaultPart.overflow.map(getExternalDesktopId), ['ext:deepseek', 'ext:qwen']);

  // Active on 5th desktop (deepseek): promoted into 4th inline slot; terminal moves to overflow
  const promoted = partitionExternalDesktops(six, 'ext:deepseek', 4);
  assert.deepEqual(
    promoted.inline.map(getExternalDesktopId),
    ['ext:claude', 'ext:codex', 'ext:gemini', 'ext:deepseek'],
  );
  assert.deepEqual(promoted.overflow.map(getExternalDesktopId), ['ext:terminal', 'ext:qwen']);
});

test('Hi0WorkspaceStrip renders error and cancelled states accurately across flow pill, terminal popover (without Stop), and Mission Control', async () => {
  const originalLocale = getLocale();
  await setLocale('en', { persist: false });
  try {
    const { Hi0WorkspaceStrip } = await import('../src/managed-agent/Hi0WorkspaceStrip');

    const errorTask = makeTaskDesktop({
      id: 'task_err',
      title: 'Competitor Audit',
      status: 'error',
      lastMessagePreview: 'Rate limit reached while fetching sources.',
    });

    // Flow pill + open execution popover on errored task
    const errorHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'home',
        taskDesktops: [errorTask],
        externalDesktops: [],
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        onCancelTask: () => undefined,
        initialFlowPopoverOpen: true,
      }),
    );

    assert.match(errorHtml, /data-execution-flow-trigger="true"[^>]*data-status="error"/);
    assert.match(errorHtml, /<span class="hi0-workspace-strip__flow-text">Failed<\/span>/);
    assert.match(errorHtml, /data-execution-flow-popover="true"[^>]*data-status="error"/);
    assert.match(errorHtml, /class="hi0-execution-popover__status" data-status="error">Failed</);
    assert.match(errorHtml, /Task stopped with an error\./);
    assert.match(errorHtml, /Rate limit reached while fetching sources\./);
    assert.match(errorHtml, /Close Space/);
    assert.match(errorHtml, /Open Space/);
    assert.doesNotMatch(errorHtml, /hi0-execution-popover__clock/);
    assert.doesNotMatch(errorHtml, /Starting task/);
    assert.doesNotMatch(errorHtml, /will open automatically on this desktop/);
    assert.doesNotMatch(errorHtml, />Stop</);

    // Cancelled task across flow pill, popover, and Mission Control
    const cancelledTask = makeTaskDesktop({
      id: 'task_cancel',
      title: 'Draft Report',
      status: 'cancelled',
    });

    const cancelledPopoverHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'task_cancel',
        taskDesktops: [cancelledTask],
        externalDesktops: [],
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        onCancelTask: () => undefined,
        initialFlowPopoverOpen: true,
      }),
    );

    assert.match(cancelledPopoverHtml, /data-execution-flow-trigger="true"[^>]*data-status="cancelled"/);
    assert.match(cancelledPopoverHtml, /<span class="hi0-workspace-strip__flow-text">Stopped<\/span>/);
    assert.match(
      cancelledPopoverHtml,
      /class="hi0-execution-popover__status" data-status="cancelled">Stopped</,
    );
    assert.match(cancelledPopoverHtml, /Task was stopped\./);
    assert.match(cancelledPopoverHtml, /Close Space/);
    assert.doesNotMatch(cancelledPopoverHtml, /hi0-execution-popover__clock/);
    assert.doesNotMatch(cancelledPopoverHtml, /Starting task/);
    assert.doesNotMatch(cancelledPopoverHtml, /will open automatically on this desktop/);
    assert.doesNotMatch(cancelledPopoverHtml, />Stop</);

    // Mission Control renders error and cancelled dots + labels accurately
    const missionHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'home',
        taskDesktops: [errorTask, cancelledTask],
        externalDesktops: [],
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        initialOverviewOpen: true,
      }),
    );

    assert.match(missionHtml, /data-mission-control="true"/);
    assert.match(missionHtml, /class="hi0-mission-card__status" data-status="error">Failed</);
    assert.match(missionHtml, /class="hi0-mission-card__status" data-status="cancelled">Stopped</);

    // Running task popover still renders clock and Stop button
    const runningTask = makeTaskDesktop({
      id: 'task_run',
      title: 'Live Crawl',
      status: 'running',
    });
    const runningHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'task_run',
        taskDesktops: [runningTask],
        externalDesktops: [],
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        onCancelTask: () => undefined,
        initialFlowPopoverOpen: true,
      }),
    );
    assert.match(runningHtml, /hi0-execution-popover__clock/);
    assert.match(runningHtml, />Stop</);
  } finally {
    await setLocale(originalLocale, { persist: false });
  }
});

test('Hi0WorkspaceStrip renders 4 inline external tabs + +2 overflow menu and all 6 external cards in Mission Control', async () => {
  const originalLocale = getLocale();
  await setLocale('en', { persist: false });
  try {
    const { Hi0WorkspaceStrip } = await import('../src/managed-agent/Hi0WorkspaceStrip');

    const externals = [
      { id: 'ext:claude', client: 'claude', displayName: 'Claude' },
      { id: 'ext:codex', client: 'codex', displayName: 'Codex' },
      { id: 'ext:gemini', client: 'gemini', displayName: 'Gemini' },
      { id: 'ext:terminal', client: 'terminal', displayName: 'Terminal' },
      { id: 'ext:deepseek', client: 'deepseek', displayName: 'DeepSeek' },
      { id: 'ext:qwen', client: 'qwen', displayName: 'Qwen' },
    ].map((item) =>
      makeExternalDesktop({
        sessionId: item.id,
        client: item.client,
        title: item.displayName,
        displayName: item.displayName,
      }),
    );

    const overflowHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'home',
        taskDesktops: [],
        externalDesktops: externals,
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        initialExternalOverflowOpen: true,
      }),
    );

    // Strip has 4 inline tabs + +2 trigger
    assert.match(overflowHtml, /data-external-overflow-trigger="true"[^>]*>\+2</);
    assert.match(overflowHtml, /data-external-overflow-menu="true"/);
    assert.match(overflowHtml, /role="menuitem"[^>]*data-desktop-id="ext:deepseek"/);
    assert.match(overflowHtml, /role="menuitem"[^>]*data-desktop-id="ext:qwen"/);
    assert.match(overflowHtml, /DeepSeek/);
    assert.match(overflowHtml, /Qwen/);

    // Mission Control displays all 6 external desktop cards without slicing
    const missionHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'home',
        taskDesktops: [],
        externalDesktops: externals,
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        initialOverviewOpen: true,
      }),
    );

    for (const ext of externals) {
      assert.match(
        missionHtml,
        new RegExp(`class="hi0-mission-card"[^>]*data-desktop-id="${ext.sessionId}"`),
        `Expected Mission Control to render card for ${ext.sessionId}`,
      );
    }
  } finally {
    await setLocale(originalLocale, { persist: false });
  }
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  acquireApprovalsPollingLease,
  allowBlockedDomain,
  decideApproval,
  dismissBlockedDomain,
  getApprovalsSnapshot,
  refreshEgressViolations,
  refreshPendingApprovals,
  resetApprovalsStore,
} from '../src/stores/approvals-store';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico|wasm)(\\?.*)?$/i.test(url)) {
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
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(assetLoaderSource)}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function withMockBrowserEnv<T>(
  fn: (env: {
    intervals: Map<number, { cb: () => void; ms: number }>;
    setVisibility: (state: 'visible' | 'hidden') => void;
    fetchCalls: string[];
  }) => Promise<T>,
  fetchHandler: (url: string, init?: RequestInit) => Promise<Response>,
): Promise<T> {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const prevFetch = globalThis.fetch;

  let nextTimerId = 1;
  const intervals = new Map<number, { cb: () => void; ms: number }>();
  const visibilityListeners = new Set<() => void>();
  let visibilityState: 'visible' | 'hidden' = 'visible';
  const fetchCalls: string[] = [];

  (globalThis as { window?: unknown }).window = {
    location: { origin: 'http://127.0.0.1' },
    setInterval(cb: () => void, ms: number) {
      const id = nextTimerId++;
      intervals.set(id, { cb, ms });
      return id;
    },
    clearInterval(id: number) {
      intervals.delete(id);
    },
  };

  (globalThis as { document?: unknown }).document = {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener(event: string, listener: () => void) {
      if (event === 'visibilitychange') visibilityListeners.add(listener);
    },
    removeEventListener(event: string, listener: () => void) {
      if (event === 'visibilitychange') visibilityListeners.delete(listener);
    },
  };

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    fetchCalls.push(url);
    return fetchHandler(url, init);
  }) as typeof fetch;

  const setVisibility = (state: 'visible' | 'hidden') => {
    visibilityState = state;
    for (const listener of visibilityListeners) {
      listener();
    }
  };

  return fn({ intervals, setVisibility, fetchCalls }).finally(() => {
    resetApprovalsStore();
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
    if (prevDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = prevDocument;
    }
    globalThis.fetch = prevFetch;
  });
}

test('approvals-store maintains a single poller per endpoint, pauses egress when pollEgress=false, and pauses when hidden', async () => {
  await withMockBrowserEnv(
    async ({ intervals, setVisibility, fetchCalls }) => {
      resetApprovalsStore();

      // Acquire two concurrent leases — must only schedule 1 timer per endpoint (2 total)
      const release1 = acquireApprovalsPollingLease({
        enabled: true,
        pollEgress: true,
        pollApprovals: true,
      });
      const release2 = acquireApprovalsPollingLease({
        enabled: true,
        pollEgress: true,
        pollApprovals: true,
      });
      await new Promise((r) => setTimeout(r, 10));

      assert.equal(intervals.size, 2, 'Exactly one egress timer and one approvals timer must be active');
      assert.equal(getApprovalsSnapshot().activeBlockedDomain, 'api.stripe.com');
      assert.equal(getApprovalsSnapshot().pendingApprovals.length, 1);
      assert.equal(getApprovalsSnapshot().pendingApprovals[0].id, 'appr-1');

      // Hiding the tab pauses both intervals
      setVisibility('hidden');
      assert.equal(intervals.size, 0, 'Hidden tab must clear both polling intervals');

      // Returning to visible resumes both intervals and refreshes
      const countBeforeVisible = fetchCalls.length;
      setVisibility('visible');
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(intervals.size, 2, 'Visible tab must restore both polling intervals');
      assert.ok(fetchCalls.length > countBeforeVisible, 'Returning to visible must trigger a refresh');

      // Releasing first lease keeps both timers alive because second lease is active
      release1();
      assert.equal(intervals.size, 2);

      // Releasing second lease clears both timers and clears activeBlockedDomain
      release2();
      assert.equal(intervals.size, 0);
      assert.equal(getApprovalsSnapshot().activeBlockedDomain, null);

      // Acquiring with pollEgress: false (e.g. egressMode === 'all') only schedules approvals timer
      const releaseAllMode = acquireApprovalsPollingLease({
        enabled: true,
        pollEgress: false,
        pollApprovals: true,
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(intervals.size, 1, 'egressMode === all must only schedule approvals poller');
      assert.equal(getApprovalsSnapshot().activeBlockedDomain, null);
      releaseAllMode();
      assert.equal(intervals.size, 0);
    },
    async (url) => {
      if (url.includes('/api/system/egress/violations')) {
        return new Response(
          JSON.stringify({
            ok: true,
            violations: [{ host: 'api.stripe.com', reason: 'domain_not_allowlisted' }],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/connectors/approvals')) {
        return new Response(
          JSON.stringify({
            ok: true,
            approvals: [
              {
                id: 'appr-1',
                connector: 'github',
                toolName: 'create_pull_request',
                argHash: '9f4c2a1e88776655',
                summary: 'Open PR "Fix billing webhook retries" on acme/payments',
                status: 'pending',
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    },
  );
});

test('approvals-store stops connector approval polling after 404 response', async () => {
  await withMockBrowserEnv(
    async ({ intervals, fetchCalls }) => {
      resetApprovalsStore();
      const release = acquireApprovalsPollingLease({
        enabled: true,
        pollEgress: false,
        pollApprovals: true,
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(intervals.size, 0, '404 must stop approvals polling timer');
      const callsAfter404 = fetchCalls.length;
      await refreshPendingApprovals();
      assert.equal(fetchCalls.length, callsAfter404, 'Subsequent refreshes must no-op after 404');
      release();
    },
    async () => new Response('Not found', { status: 404 }),
  );
});

test('allowBlockedDomain, dismissBlockedDomain, and decideApproval update shared snapshot atomically', async () => {
  resetApprovalsStore();

  // Seed blocked domain and pending approval via refresh helpers
  await refreshEgressViolations((async () =>
    new Response(
      JSON.stringify({
        ok: true,
        violations: [{ host: 'api.stripe.com', reason: 'domain_not_allowlisted' }],
      }),
      { status: 200 },
    )) as typeof fetch);

  await refreshPendingApprovals((async () =>
    new Response(
      JSON.stringify({
        ok: true,
        approvals: [
          {
            id: 'appr-99',
            connector: 'github',
            toolName: 'create_pull_request',
            argHash: '9f4c2a1e',
            summary: 'Open PR on acme/payments',
          },
        ],
      }),
      { status: 200 },
    )) as typeof fetch);

  assert.equal(getApprovalsSnapshot().activeBlockedDomain, 'api.stripe.com');
  assert.equal(getApprovalsSnapshot().pendingApprovals.length, 1);

  // Dismiss clears activeBlockedDomain immediately
  dismissBlockedDomain('api.stripe.com');
  assert.equal(getApprovalsSnapshot().activeBlockedDomain, null);

  // New violation for a different domain surfaces
  await refreshEgressViolations((async () =>
    new Response(
      JSON.stringify({
        ok: true,
        violations: [{ host: 'api.openai.com', reason: 'domain_not_allowlisted' }],
      }),
      { status: 200 },
    )) as typeof fetch);
  assert.equal(getApprovalsSnapshot().activeBlockedDomain, 'api.openai.com');

  // Allow sets allowingDomain=true during flight, updates allowlist, deletes violations, clears domain
  let sawAllowingTrue = false;
  let putDomains: string[] = [];
  let deletedViolations = false;
  const allowOk = await allowBlockedDomain('api.openai.com', 'en', (async (url, init) => {
    if (getApprovalsSnapshot().allowingDomain) sawAllowingTrue = true;
    if (String(url).includes('/api/system/preferences') && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { network?: { allowedDomains?: string[] } };
      putDomains = body.network?.allowedDomains ?? [];
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (String(url).includes('/api/system/preferences')) {
      return new Response(
        JSON.stringify({ ok: true, preferences: { network: { allowedDomains: ['github.com'] } } }),
        { status: 200 },
      );
    }
    if (String(url).includes('/api/system/egress/violations') && init?.method === 'DELETE') {
      deletedViolations = true;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch);

  assert.equal(allowOk, true);
  assert.equal(sawAllowingTrue, true);
  assert.equal(getApprovalsSnapshot().allowingDomain, false);
  assert.equal(getApprovalsSnapshot().activeBlockedDomain, null);
  assert.deepEqual(putDomains, ['github.com', 'api.openai.com']);
  assert.equal(deletedViolations, true);

  // Decide approval sets decidingApprovalId during flight, POSTs decision, removes card
  let sawDecidingId: string | null = null;
  let postedDecision = '';
  const decideOk = await decideApproval('appr-99', 'approve', (async (url, init) => {
    sawDecidingId = getApprovalsSnapshot().decidingApprovalId;
    assert.ok(String(url).includes('/api/connectors/approvals/appr-99/decide'));
    const body = JSON.parse(String(init?.body)) as { decision?: string };
    postedDecision = body.decision ?? '';
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch);

  assert.equal(decideOk, true);
  assert.equal(sawDecidingId, 'appr-99');
  assert.equal(postedDecision, 'approve');
  assert.equal(getApprovalsSnapshot().decidingApprovalId, null);
  assert.equal(getApprovalsSnapshot().pendingApprovals.length, 0);

  resetApprovalsStore();
});

test('SpatialTaskWindowCard forwards egress and connector approval controls to embedded NeedsYouTray', async () => {
  const { SpatialTaskWindowCard } = await import('../src/components/SpatialTaskWindowCard');

  const html = renderToStaticMarkup(
    React.createElement(SpatialTaskWindowCard, {
      task: {
        runId: 'run-1',
        title: 'Investigate webhook retry timeouts',
        running: true,
        statusSummary: 'Waiting on approval',
        startedAt: Date.now() - 84_000,
        controlState: 'AGENT_CONTROL',
        entries: [],
        liveHierarchies: [],
        recentOutputs: [],
        blockedEgressDomain: 'api.stripe.com',
        allowingDomain: true,
        onAllowDomain: () => undefined,
        onDismissDomain: () => undefined,
        onOpenNetworkSettings: () => undefined,
        pendingApprovals: [
          {
            id: 'appr-1',
            connector: 'github',
            toolName: 'create_pull_request',
            argHash: '9f4c2a1e88776655',
            summary: 'Open PR "Fix billing webhook retries" on acme/payments',
          },
        ],
        decidingApprovalId: 'appr-1',
        onDecideApproval: () => undefined,
        onOpenOutput: () => undefined,
        onMinimize: () => undefined,
        onClose: () => undefined,
      },
      placement: {
        tabId: '__hi0_task__:active',
        index: 0,
        row: 0,
        col: 0,
        x: 0,
        y: 0,
        width: 720,
        height: 640,
        headerHeight: 44,
        bodyY: 44,
        bodyWidth: 720,
        bodyHeight: 596,
      },
      stripFocused: true,
      onFocusCard: () => undefined,
    }),
  );

  // Embedded Needs You tray renders with count 2 (1 egress + 1 connector)
  assert.match(html, /data-needs-you-count="2"/);
  assert.match(html, /api\.stripe\.com/);
  assert.match(html, /data-action="manage-firewall"/);
  assert.match(html, /data-action="allow-domain"[^>]*disabled/);
  assert.match(html, /data-decision-kind="connector-approval"/);
  assert.match(html, /GitHub/);
  assert.match(html, /Create pull request/);
  assert.match(html, /Technical details/);
  assert.match(html, /disabled=""[^>]*data-action="deny-connector"/);
  assert.match(html, /aria-busy="true"[^>]*data-action="approve-connector"[^>]*aria-disabled="true"/);
});

test('App.tsx wires shared approvals store into spatialTaskWindowData, AgentActivityDrawer, and fallbackNeedsYouCount', () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  const drawerSrc = readFileSync(resolve(consoleRoot, 'src/agent-island/AgentActivityDrawer.tsx'), 'utf8');

  assert.match(appSrc, /useApprovalsPollingLifecycle\(/);
  assert.match(appSrc, /useApprovalsStore\(\)/);
  assert.match(appSrc, /fallbackNeedsYouCount\s*=\s*countNeedsYouDecisions\(/);
  assert.match(appSrc, /blockedEgressDomain:\s*approvalsState\.activeBlockedDomain/);
  assert.match(appSrc, /allowingDomain:\s*approvalsState\.allowingDomain/);
  assert.match(appSrc, /onDismissDomain:\s*handleDismissBlockedDomain/);
  assert.match(appSrc, /onOpenNetworkSettings:\s*handleDrawerOpenNetworkSettings/);
  assert.match(appSrc, /decidingApprovalId:\s*approvalsState\.decidingApprovalId/);

  // AgentActivityDrawer must not retain local setInterval pollers for egress or approvals
  assert.doesNotMatch(drawerSrc, /\/api\/system\/egress\/violations/);
  assert.doesNotMatch(drawerSrc, /\/api\/connectors\/approvals/);
});

test('decideApproval rejects HTTP 200 { ok: false } and prevents stale in-flight polls from resurrecting decided approvals', async () => {
  resetApprovalsStore();

  await refreshPendingApprovals((async () =>
    new Response(
      JSON.stringify({
        ok: true,
        approvals: [{ id: 'appr-race', connector: 'github', toolName: 'create_issue' }],
      }),
      { status: 200 },
    )) as typeof fetch);
  assert.equal(getApprovalsSnapshot().pendingApprovals.length, 1);

  // 1. HTTP 200 { ok: false } must return false and preserve pending card
  const rejectedOk = await decideApproval('appr-race', 'approve', (async () =>
    new Response(JSON.stringify({ ok: false, error: 'Already expired' }), { status: 200 })) as typeof fetch);
  assert.equal(rejectedOk, false);
  assert.equal(getApprovalsSnapshot().pendingApprovals.length, 1);

  // 2. Start a slow in-flight poll before decideApproval commits
  let releaseSlowPoll!: () => void;
  const slowPollGate = new Promise<void>((r) => {
    releaseSlowPoll = r;
  });
  const stalePollPromise = refreshPendingApprovals((async () => {
    await slowPollGate;
    return new Response(
      JSON.stringify({
        ok: true,
        approvals: [{ id: 'appr-race', connector: 'github', toolName: 'create_issue' }],
      }),
      { status: 200 },
    );
  }) as typeof fetch);

  const committedOk = await decideApproval('appr-race', 'approve', (async () =>
    new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch);
  assert.equal(committedOk, true);
  assert.equal(getApprovalsSnapshot().pendingApprovals.length, 0);

  // Release the stale poll started before decideApproval — must NOT resurrect appr-race
  releaseSlowPoll();
  await stalePollPromise;
  assert.equal(getApprovalsSnapshot().pendingApprovals.length, 0);

  resetApprovalsStore();
});

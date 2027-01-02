import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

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

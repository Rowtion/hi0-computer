import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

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

test('Hi0Onboarding renders manual MCP fallback with redacted token placeholder, copy action, and MCP Settings link when no Tier-1 client is connectable', async () => {
  const { setLocale } = await import('../src/i18n');
  const { Hi0Onboarding } = await import('../src/onboarding/Hi0Onboarding');
  const { MCP_TOKEN_PLACEHOLDER } = await import('../src/onboarding/custom-agent-prompt');

  await setLocale('en', { persist: false, syncStorage: false });

  const enHtml = renderToStaticMarkup(
    React.createElement(Hi0Onboarding, {
      open: true,
      workspaceDir: '/tmp/hi0-space',
      spaceInitialized: true,
      reconfigureMode: true,
      initialStep: 'byo-agent',
      onSpaceInitialized: () => undefined,
      onOpenMcpSettings: () => undefined,
      onComplete: () => undefined,
      onClose: () => undefined,
    }),
  );

  assert.match(enHtml, /data-manual-mcp-fallback="true"/);
  assert.match(enHtml, /Connect any MCP client manually/);
  assert.match(enHtml, /data-action="copy-manual-mcp"/);
  assert.match(enHtml, /data-action="open-mcp-settings"/);
  assert.match(enHtml, /Open MCP Settings/);
  assert.ok(
    enHtml.includes(MCP_TOKEN_PLACEHOLDER.replace('<', '&lt;').replace('>', '&gt;')),
    'Manual MCP fallback must emit MCP_TOKEN_PLACEHOLDER instead of a raw bearer token',
  );

  await setLocale('zh-Hans', { persist: false, syncStorage: false });
  const zhHtml = renderToStaticMarkup(
    React.createElement(Hi0Onboarding, {
      open: true,
      workspaceDir: '/tmp/hi0-space',
      spaceInitialized: true,
      reconfigureMode: true,
      initialStep: 'byo-agent',
      onSpaceInitialized: () => undefined,
      onOpenMcpSettings: () => undefined,
      onComplete: () => undefined,
      onClose: () => undefined,
    }),
  );
  assert.match(zhHtml, /手动接入任意 MCP 客户端/);
  assert.match(zhHtml, /复制配置片段/);
  assert.match(zhHtml, /打开 MCP 设置/);

  await setLocale('en', { persist: false, syncStorage: false });
});

test('resolveFirstRunVerificationState tracks live handshake/action verification, dismissal, embedMode, and active workspace outputs', async () => {
  const {
    FIRST_RUN_DISMISSED_STORAGE_KEY,
    readFirstRunDismissed,
    resolveFirstRunVerificationState,
    writeFirstRunDismissed,
  } = await import('../src/onboarding/first-run-guidance');

  const baseUser = {
    id: 'claude-desktop',
    displayName: 'Claude Desktop',
    role: 'agent' as const,
    source: 'builtin' as const,
    enabled: true,
    color: '#d97757',
    trustLevel: 'collaborator' as const,
    homeDir: '/home/claude-desktop',
    tokenPreview: 'hi0_***',
    createdAt: 1000,
    lastSeenAt: null as number | null,
    actionCount: 0,
  };

  // Fresh workspace, unverified
  const fresh = resolveFirstRunVerificationState({
    embedMode: false,
    dismissed: false,
    mcpUsers: [baseUser],
    connectedAgents: [{ id: 'claude-desktop', name: 'Claude Desktop' }],
    recentlyConnectedClientIds: ['claude-desktop'],
    recentOutputs: [],
    initialHasActivity: false,
  });
  assert.equal(fresh.shouldShowCard, true);
  assert.equal(fresh.verified, false);
  assert.equal(fresh.verifiedAgentName, null);
  assert.deepEqual(fresh.activeHintClientIds, ['claude-desktop']);

  // Live handshake (lastSeenAt set) marks verified
  const handshakeVerified = resolveFirstRunVerificationState({
    embedMode: false,
    dismissed: false,
    mcpUsers: [{ ...baseUser, lastSeenAt: 1730000000000 }],
    connectedAgents: [{ id: 'claude-desktop', name: 'Claude Desktop' }],
    recentlyConnectedClientIds: ['claude-desktop'],
    recentOutputs: [],
    initialHasActivity: false,
  });
  assert.equal(handshakeVerified.shouldShowCard, true);
  assert.equal(handshakeVerified.verified, true);
  assert.equal(handshakeVerified.verifiedAgentName, 'Claude Desktop');

  // Tool call (actionCount > 0) marks verified even if lastSeenAt is null
  const actionVerified = resolveFirstRunVerificationState({
    embedMode: false,
    dismissed: false,
    mcpUsers: [{ ...baseUser, lastSeenAt: null, actionCount: 2 }],
    connectedAgents: [{ id: 'claude-desktop', name: 'Claude Desktop' }],
    recentOutputs: [],
    initialHasActivity: false,
  });
  assert.equal(actionVerified.verified, true);
  assert.equal(actionVerified.totalActionCount, 2);

  // Hidden in embedMode
  const embedded = resolveFirstRunVerificationState({
    embedMode: true,
    dismissed: false,
    mcpUsers: [],
    connectedAgents: [],
    recentOutputs: [],
  });
  assert.equal(embedded.shouldShowCard, false);

  // Hidden when dismissed
  const dismissedState = resolveFirstRunVerificationState({
    embedMode: false,
    dismissed: true,
    mcpUsers: [],
    connectedAgents: [],
    recentOutputs: [],
  });
  assert.equal(dismissedState.shouldShowCard, false);

  // Hidden when workspace already has output files
  const withOutputs = resolveFirstRunVerificationState({
    embedMode: false,
    dismissed: false,
    mcpUsers: [],
    connectedAgents: [],
    recentOutputs: [
      {
        path: '/workspace/out/report.md',
        name: 'report.md',
        area: 'out',
        isDirectory: false,
        size: 128,
        mtimeMs: 1000,
      },
    ],
  });
  assert.equal(withOutputs.shouldShowCard, false);

  // localStorage persistence round-trip
  const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const storage = new Map<string, string>();
  try {
    Object.defineProperty(globalThis, 'window', {
      value: {
        localStorage: {
          getItem: (k: string) => storage.get(k) ?? null,
          setItem: (k: string, v: string) => storage.set(k, v),
          removeItem: (k: string) => storage.delete(k),
        },
      },
      configurable: true,
    });
    assert.equal(readFirstRunDismissed(), false);
    writeFirstRunDismissed(true);
    assert.equal(storage.get(FIRST_RUN_DISMISSED_STORAGE_KEY), 'true');
    assert.equal(readFirstRunDismissed(), true);
    writeFirstRunDismissed(false);
    assert.equal(readFirstRunDismissed(), false);
  } finally {
    if (prevWindowDesc) {
      Object.defineProperty(globalThis, 'window', prevWindowDesc);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  }
});

test('SpaceIdleHome renders first-run verification card with active connectHintKey, copyable prompts, live verified state, and bilingual locales', async () => {
  const { setLocale } = await import('../src/i18n');
  const { SpaceIdleHome } = await import('../src/components/SpaceIdleHome');

  const baseProps = {
    visible: true,
    embedMode: false,
    connectedAgents: [{ id: 'claude-desktop', name: 'Claude Desktop' }],
    mcpClientsLoaded: true,
    recentlyConnectedClientIds: ['claude-desktop' as const],
    recentOutputs: [],
    onLaunchBrowser: () => undefined,
    onLaunchTerminal: () => undefined,
    onOpenOutputs: () => undefined,
    onOpenActivity: () => undefined,
    onOpenMcpSettings: () => undefined,
    onOpenOutputItem: () => undefined,
    onOpenServiceUrl: () => undefined,
  };

  await setLocale('en', { persist: false, syncStorage: false });

  // 1. Waiting state on fresh workspace
  const waitingHtml = renderToStaticMarkup(
    React.createElement(SpaceIdleHome, {
      ...baseProps,
      mcpUsers: [
        {
          id: 'claude-desktop',
          displayName: 'Claude Desktop',
          role: 'agent',
          source: 'builtin',
          enabled: true,
          color: '#d97757',
          trustLevel: 'collaborator',
          homeDir: '/home/claude-desktop',
          tokenPreview: 'hi0_***',
          createdAt: 1000,
          lastSeenAt: null,
          actionCount: 0,
        },
      ],
    }),
  );
  assert.match(waitingHtml, /data-first-run-card="true"/);
  assert.match(waitingHtml, /data-verified="false"/);
  assert.match(waitingHtml, /data-verification-status="waiting"/);
  assert.match(waitingHtml, /Restart Claude Desktop and send the test prompt/);
  assert.match(waitingHtml, /data-action="copy-verify-prompt"/);
  assert.match(waitingHtml, /data-starter-category="browser"/);
  assert.match(waitingHtml, /data-starter-category="terminal"/);
  assert.match(waitingHtml, /data-starter-category="file-output"/);
  assert.match(waitingHtml, /data-starter-category="visual-check"/);
  assert.match(waitingHtml, /data-action="dismiss-first-run"/);

  // 2. Verified state when agent records handshake / action
  const verifiedHtml = renderToStaticMarkup(
    React.createElement(SpaceIdleHome, {
      ...baseProps,
      mcpUsers: [
        {
          id: 'claude-desktop',
          displayName: 'Claude Desktop',
          role: 'agent',
          source: 'builtin',
          enabled: true,
          color: '#d97757',
          trustLevel: 'collaborator',
          homeDir: '/home/claude-desktop',
          tokenPreview: 'hi0_***',
          createdAt: 1000,
          lastSeenAt: 1730000000000,
          actionCount: 1,
        },
      ],
    }),
  );
  assert.match(verifiedHtml, /data-verified="true"/);
  assert.match(verifiedHtml, /data-verification-status="verified"/);
  assert.match(verifiedHtml, /Claude Desktop verified/);
  assert.match(verifiedHtml, /data-highlighted="true"/);

  // 3. Hidden in embedMode
  const embedHtml = renderToStaticMarkup(
    React.createElement(SpaceIdleHome, {
      ...baseProps,
      embedMode: true,
    }),
  );
  assert.doesNotMatch(embedHtml, /data-first-run-card="true"/);

  // 4. zh-Hans localization renders cleanly
  await setLocale('zh-Hans', { persist: false, syncStorage: false });
  const zhHtml = renderToStaticMarkup(
    React.createElement(SpaceIdleHome, {
      ...baseProps,
      mcpUsers: [],
    }),
  );
  assert.match(zhHtml, /完成首次 Agent 连接验证/);
  assert.match(zhHtml, /重启 Claude Desktop 后发送测试口令/);
  assert.match(zhHtml, /浏览器/);
  assert.match(zhHtml, /终端/);
  assert.match(zhHtml, /文件产出/);

  await setLocale('en', { persist: false, syncStorage: false });
});

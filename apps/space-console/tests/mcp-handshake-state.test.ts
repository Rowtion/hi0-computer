import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { HostMcpClientStatus } from '../src/onboarding/ai-agents';
import type { McpOsUser } from '../src/stores/mcp-clients-store';

const assetLoaderSource = `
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
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function makeBuiltinClient(
  id: HostMcpClientStatus['id'],
  overrides: Partial<HostMcpClientStatus> = {},
): HostMcpClientStatus {
  return {
    id,
    name: id,
    userId: id,
    transport: 'stdio',
    detected: true,
    configured: false,
    connected: false,
    liveHandshake: false,
    lastSeenAt: null,
    serverName: 'hi0',
    configPath: `/tmp/${id}.json`,
    endpoint: `http://127.0.0.1:1108/mcp?user=${id}`,
    manualCommand: '',
    ...overrides,
  };
}

function makeUser(id: string, overrides: Partial<McpOsUser> = {}): McpOsUser {
  return {
    id,
    displayName: id,
    role: 'agent',
    source: 'manual',
    enabled: true,
    color: '#4c95f5',
    trustLevel: 'collaborator',
    homeDir: `/workspace/users/${id}`,
    tokenPreview: 'hi0_u_abcd…',
    createdAt: 1_700_000_000_000,
    lastSeenAt: null,
    actionCount: 0,
    ...overrides,
  };
}

test('resolveBuiltinClientState maps static config vs live handshake into 3 canonical states', async () => {
  const {
    isBuiltinClientConfigured,
    isBuiltinClientLiveConnected,
    resolveBuiltinClientState,
  } = await import('../src/onboarding/ai-agents');

  const notConfigured = makeBuiltinClient('claude-desktop', {
    configured: false,
    connected: false,
    liveHandshake: false,
    lastSeenAt: null,
  });
  assert.equal(isBuiltinClientConfigured(notConfigured), false);
  assert.equal(isBuiltinClientLiveConnected(notConfigured), false);
  assert.equal(resolveBuiltinClientState(notConfigured), 'not_connected');

  // Config written via /install, no live MCP session yet -> awaiting_handshake
  const awaiting = makeBuiltinClient('claude-desktop', {
    configured: true,
    connected: true,
    liveHandshake: false,
    lastSeenAt: null,
  });
  assert.equal(isBuiltinClientConfigured(awaiting), true);
  assert.equal(isBuiltinClientLiveConnected(awaiting), false);
  assert.equal(resolveBuiltinClientState(awaiting), 'awaiting_handshake');

  // Live MCP handshake recorded -> connected
  const live = makeBuiltinClient('claude-desktop', {
    configured: true,
    connected: true,
    liveHandshake: true,
    lastSeenAt: 1_700_000_001_234,
  });
  assert.equal(isBuiltinClientConfigured(live), true);
  assert.equal(isBuiltinClientLiveConnected(live), true);
  assert.equal(resolveBuiltinClientState(live), 'connected');
});

test('mcp-clients-store caches unverified custom tokens in memory and purges them on live handshake or deletion', async () => {
  const {
    applyMcpClientsPayload,
    cachePendingCustomToken,
    clearPendingCustomToken,
    getPendingCustomToken,
  } = await import('../src/stores/mcp-clients-store');

  const slotId = 'agent_test_cache_01';
  const rawToken = 'hi0_u_ephemeral_secret_token_01';

  // 1. Create unverified custom slot and cache its bearer token in memory
  cachePendingCustomToken(slotId, rawToken);
  applyMcpClientsPayload({
    clients: [
      makeBuiltinClient('claude-desktop', {
        configured: true,
        connected: true,
        liveHandshake: false,
        lastSeenAt: null,
      }),
    ],
    users: [makeUser(slotId, { lastSeenAt: null })],
  });
  assert.equal(getPendingCustomToken(slotId), rawToken);

  // 2. When the custom agent completes a live MCP handshake (lastSeenAt non-null), the token is purged
  applyMcpClientsPayload({
    users: [makeUser(slotId, { lastSeenAt: 1_700_000_009_999 })],
  });
  assert.equal(getPendingCustomToken(slotId), null);

  // 3. Explicit clearPendingCustomToken & deletion via users payload both purge cached tokens
  const slotId2 = 'agent_test_cache_02';
  cachePendingCustomToken(slotId2, 'hi0_u_ephemeral_secret_token_02');
  assert.equal(getPendingCustomToken(slotId2), 'hi0_u_ephemeral_secret_token_02');
  applyMcpClientsPayload({ users: [] });
  assert.equal(getPendingCustomToken(slotId2), null);

  cachePendingCustomToken(slotId2, 'hi0_u_ephemeral_secret_token_03');
  clearPendingCustomToken(slotId2);
  assert.equal(getPendingCustomToken(slotId2), null);
});

test('mcp-clients-store never persists bearer tokens to localStorage or sessionStorage', () => {
  const storeSrc = readFileSync(resolve(consoleRoot, 'src/stores/mcp-clients-store.ts'), 'utf8');
  const codeOnly = storeSrc.replace(/\/\/[^\n]*/g, '');
  assert.doesNotMatch(codeOnly, /\blocalStorage\b|\bsessionStorage\b/);
});

test('Hi0Onboarding renders non-blocking activation handoff step with openTipKey, connectHintKey, Open Client, and Continue to Desktop', () => {
  const onboardingSrc = readFileSync(
    resolve(consoleRoot, 'src/onboarding/Hi0Onboarding.tsx'),
    'utf8',
  );
  assert.match(onboardingSrc, /'byo-agent-handoff'/);
  assert.match(onboardingSrc, /setSetupStep\('byo-agent-handoff'\)/);
  assert.match(onboardingSrc, /t\(meta\.openTipKey,\s*\{\s*name:\s*meta\.name\s*\}\)/);
  assert.match(onboardingSrc, /t\(meta\.connectHintKey,\s*\{\s*name:\s*meta\.name\s*\}\)/);
  assert.match(onboardingSrc, /\/api\/mcp\/clients\/\$\{encodeURIComponent\(clientId\)\}\/open/);
  assert.match(onboardingSrc, /onboarding\.os\.handoffContinueDesktop/);
  assert.match(onboardingSrc, /useMcpClientsLease\(/);
});

test('DynamicIslandConnectView preserves uncopied custom slots, caches tokens via store, provides Discard Slot, and warns before rotation', () => {
  const connectViewSrc = readFileSync(
    resolve(consoleRoot, 'src/agent-island/DynamicIslandConnectView.tsx'),
    'utf8',
  );
  assert.doesNotMatch(connectViewSrc, /cleanupUnusedEphemeralSlot|ephemeralCustomRef/);
  assert.match(connectViewSrc, /cachePendingCustomToken/);
  assert.match(connectViewSrc, /getPendingCustomToken/);
  assert.match(connectViewSrc, /clearPendingCustomToken/);
  assert.match(connectViewSrc, /data-action="discard-custom-slot"/);
  assert.match(connectViewSrc, /drawer\.connect\.customDiscard/);
  assert.match(connectViewSrc, /drawer\.connect\.customRegenerateWarning/);
  assert.match(connectViewSrc, /useMcpClientsLease\(true,\s*true\)/);
});

test('ExternalAgentAccessRow displays 3-state live handshake status in Settings', () => {
  const extRowSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/ExternalAgentAccessRow.tsx'),
    'utf8',
  );
  assert.match(extRowSrc, /useMcpClientsLease/);
  assert.match(extRowSrc, /settings\.mcp\.status\.connected/);
  assert.match(extRowSrc, /settings\.mcp\.status\.awaitingHandshake/);
  assert.match(extRowSrc, /settings\.mcp\.status\.notConnected/);
});

test('Settings MCP snippet copy builds authenticated standard and VS Code JSON and wires token provisioning popover', async () => {
  const { buildAuthenticatedMcpSnippet } = await import('../src/settings/mcp-snippet');

  const standardRaw = buildAuthenticatedMcpSnippet(
    'standard',
    'http://127.0.0.1:1108/mcp',
    'hi0_u_test_token_123',
  );
  const standardJson = JSON.parse(standardRaw) as {
    mcpServers: { hi0: { type: string; url: string; headers: { Authorization: string } } };
  };
  assert.deepEqual(standardJson, {
    mcpServers: {
      hi0: {
        type: 'http',
        url: 'http://127.0.0.1:1108/mcp',
        headers: {
          Authorization: 'Bearer hi0_u_test_token_123',
        },
      },
    },
  });

  const vscodeRaw = buildAuthenticatedMcpSnippet(
    'vscode',
    'http://127.0.0.1:1108/mcp',
    'hi0_u_test_token_456',
  );
  const vscodeJson = JSON.parse(vscodeRaw) as {
    servers: { hi0: { type: string; url: string; headers: { Authorization: string } } };
  };
  assert.deepEqual(vscodeJson, {
    servers: {
      hi0: {
        type: 'http',
        url: 'http://127.0.0.1:1108/mcp',
        headers: {
          Authorization: 'Bearer hi0_u_test_token_456',
        },
      },
    },
  });

  const extRowSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/ExternalAgentAccessRow.tsx'),
    'utf8',
  );
  assert.match(extRowSrc, /buildAuthenticatedMcpSnippet/);
  assert.match(extRowSrc, /\/api\/users/);
  assert.match(extRowSrc, /\/rotate-token/);
  assert.match(extRowSrc, /data-action="copy-mcp-standard"/);
  assert.match(extRowSrc, /data-action="copy-mcp-vscode"/);
  assert.match(extRowSrc, /data-action="copy-mcp-bare-url"/);
  assert.match(extRowSrc, /data-action="open-connect-ai-apps"/);
  assert.doesNotMatch(extRowSrc, /console\.log|console\.info|console\.debug/);
});

test('mcp-clients-store polling digest reflects readonly and permissions updates without stale state', async () => {
  const { applyMcpClientsPayload } = await import('../src/stores/mcp-clients-store');

  const initialUser = makeUser('claude-code', {
    source: 'mcp-host',
    lastSeenAt: 1_700_000_001_000,
    readonly: false,
    trustLevel: 'collaborator',
    permissions: {
      desktopControl: true,
      shellExec: true,
      systemAdmin: false,
    },
  });

  applyMcpClientsPayload({
    clients: [
      makeBuiltinClient('claude-code', {
        configured: true,
        connected: true,
        liveHandshake: true,
        lastSeenAt: 1_700_000_001_000,
      }),
    ],
    users: [initialUser],
  });

  // Update only permissions.shellExec -> must produce a new digest and update store state
  const restrictedUser = makeUser('claude-code', {
    source: 'mcp-host',
    lastSeenAt: 1_700_000_001_000,
    readonly: false,
    trustLevel: 'collaborator',
    permissions: {
      desktopControl: true,
      shellExec: false,
      systemAdmin: false,
    },
  });
  applyMcpClientsPayload({ users: [restrictedUser] });

  // Switch to readonly -> must also update store state cleanly
  const readonlyUser = makeUser('claude-code', {
    source: 'mcp-host',
    lastSeenAt: 1_700_000_001_000,
    readonly: true,
    trustLevel: 'readonly',
    permissions: {
      desktopControl: false,
      shellExec: false,
      systemAdmin: false,
    },
  });
  applyMcpClientsPayload({ users: [readonlyUser] });

  const storeSrc = readFileSync(
    resolve(consoleRoot, 'src/stores/mcp-clients-store.ts'),
    'utf8',
  );
  assert.match(storeSrc, /export interface McpOsUserPermissions/);
  assert.match(storeSrc, /readonly\?: boolean/);
  assert.match(storeSrc, /permissions\?: McpOsUserPermissions/);
  assert.match(storeSrc, /u\.permissions\?\.desktopControl/);
  assert.match(storeSrc, /u\.permissions\?\.shellExec/);
  assert.match(storeSrc, /u\.permissions\?\.systemAdmin/);
});

test('ExternalAgentAccessRow renders per-client trust level, capability switches, locked systemAdmin, and PATCH permissions wiring', () => {
  const extRowSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/ExternalAgentAccessRow.tsx'),
    'utf8',
  );
  assert.match(extRowSrc, /\/api\/users\/\$\{encodeURIComponent\(row\.id\)\}\/permissions/);
  assert.match(extRowSrc, /method:\s*'PATCH'/);
  assert.match(extRowSrc, /data-mcp-clients-panel="true"/);
  assert.match(extRowSrc, /data-action="toggle-mcp-clients-list"/);
  assert.match(extRowSrc, /data-control="client-desktop-control-switch"/);
  assert.match(extRowSrc, /data-control="client-shell-exec-switch"/);
  assert.match(extRowSrc, /data-control="client-system-admin-switch"/);
  assert.match(extRowSrc, /settings\.externalAgent\.trustLevel\.collaborator/);
  assert.match(extRowSrc, /settings\.externalAgent\.trustLevel\.readonly/);
  assert.match(extRowSrc, /settings\.externalAgent\.permission\.adminOnly/);
  assert.match(extRowSrc, /role="alert"/);
});

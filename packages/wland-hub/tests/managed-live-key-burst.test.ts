import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { InputArbiter } from '../src/arbiter.js';
import {
  createLiveReflexActuators,
  type LiveReflexHostBrowserLike,
} from '../src/managed-live-reflex.js';
import { createManagedLiveWebSocketController } from '../src/managed-live-ws.js';
import { createHubServer } from '../src/server.js';
import type { CdpBatchCommand, CdpBatchResult, CdpCommandResult } from '../src/vm-driver.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function createBurstTestHostBrowser(options: {
  includeCdpBatch?: boolean;
  onBatch?: (
    commands: readonly CdpBatchCommand[],
    targetId?: string,
  ) => Promise<CdpBatchResult> | CdpBatchResult;
  onKeyCommand?: (
    params?: Record<string, unknown>,
    targetId?: string,
  ) => Promise<CdpCommandResult<unknown>> | CdpCommandResult<unknown>;
}): {
  hostBrowser: LiveReflexHostBrowserLike;
  dispatchedKeyBatches: Array<{ commands: readonly CdpBatchCommand[]; targetId?: string }>;
  dispatchedKeyEvents: Array<{ type?: unknown; key?: unknown; targetId?: string }>;
} {
  const dispatchedKeyBatches: Array<{ commands: readonly CdpBatchCommand[]; targetId?: string }> =
    [];
  const dispatchedKeyEvents: Array<{ type?: unknown; key?: unknown; targetId?: string }> = [];

  const hostBrowser: LiveReflexHostBrowserLike = {
    isEnabled: () => true,
    isRunning: () => true,
    getActiveTabId: () => 'tab_burst_1',
    launchApp: async () => ({ ok: true }),
    cdpTargets: async () => [
      { targetId: 'tab_burst_1', title: 'Puzzle', url: 'https://example.test/puzzle', type: 'page' },
    ],
    cdpCommand: async <T = unknown>(
      method: string,
      params?: Record<string, unknown>,
      targetId?: string,
    ): Promise<CdpCommandResult<T>> => {
      if (method === 'Input.dispatchKeyEvent') {
        dispatchedKeyEvents.push({ type: params?.type, key: params?.key, targetId });
        if (options.onKeyCommand) {
          return (await options.onKeyCommand(params, targetId)) as CdpCommandResult<T>;
        }
      }
      return { ok: true, result: { result: { value: true } } as T };
    },
    ...(options.includeCdpBatch
      ? {
          cdpBatch: async (
            commands: readonly CdpBatchCommand[],
            targetId?: string,
          ): Promise<CdpBatchResult> => {
            dispatchedKeyBatches.push({ commands, targetId });
            for (const cmd of commands) {
              if (cmd.method === 'Input.dispatchKeyEvent') {
                dispatchedKeyEvents.push({
                  type: cmd.params?.type,
                  key: cmd.params?.key,
                  targetId,
                });
              }
            }
            if (options.onBatch) {
              return await options.onBatch(commands, targetId);
            }
            return { ok: true };
          },
        }
      : {}),
  };

  return { hostBrowser, dispatchedKeyBatches, dispatchedKeyEvents };
}

describe('Continuous key burst lifecycle: CDP errors & session.switch', () => {
  afterEach(async () => {
    while (closers.length > 0) {
      const fn = closers.pop()!;
      try {
        await fn();
      } catch {
        // ignore cleanup errors
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  });

  it('aborts continuous key burst after one failed cdpBatch step and clears isKeyBurstActive()', async () => {
    const arbiter = new InputArbiter();
    const { hostBrowser, dispatchedKeyBatches } = createBurstTestHostBrowser({
      includeCdpBatch: true,
      onBatch: () => ({ ok: false, error: 'Target closed' }),
    });

    const reflex = createLiveReflexActuators({
      arbiter,
      postActionSettleMs: 0,
      hostBrowser,
    });

    const result = await reflex.desktopInput({
      sessionId: 's_cdp_batch_fail',
      action: 'key',
      keys: ['ArrowLeft', 'ArrowDown'],
      intervalMs: 20,
      repeat: 40,
    });
    assert.equal(result.ok, true);

    await waitForCondition(
      () => !reflex.isKeyBurstActive(),
      500,
      'isKeyBurstActive() cleared after cdpBatch { ok: false }',
    );
    assert.equal(reflex.isKeyBurstActive(), false);
    assert.equal(reflex.getActiveKeyBurstIntervalMs(), null);
    assert.equal(dispatchedKeyBatches.length, 1);

    // Ensure no further steps are rescheduled after the failed step
    await sleep(80);
    assert.equal(dispatchedKeyBatches.length, 1);
    assert.equal(reflex.isKeyBurstActive(), false);
  });

  it('aborts continuous key burst after one failed cdpCommand fallback step and clears isKeyBurstActive()', async () => {
    const arbiter = new InputArbiter();
    let keyCommandsSeen = 0;
    const { hostBrowser } = createBurstTestHostBrowser({
      includeCdpBatch: false,
      onKeyCommand: () => {
        keyCommandsSeen += 1;
        return { ok: false, error: 'CDP session detached' };
      },
    });

    const reflex = createLiveReflexActuators({
      arbiter,
      postActionSettleMs: 0,
      hostBrowser,
    });

    await reflex.desktopInput({
      sessionId: 's_cdp_cmd_fail',
      action: 'key',
      keys: ['ArrowRight', 'ArrowUp'],
      intervalMs: 20,
      repeat: 40,
    });

    await waitForCondition(
      () => !reflex.isKeyBurstActive(),
      500,
      'isKeyBurstActive() cleared after cdpCommand { ok: false }',
    );
    assert.equal(reflex.isKeyBurstActive(), false);
    assert.equal(keyCommandsSeen, 1);

    await sleep(80);
    assert.equal(keyCommandsSeen, 1);
  });

  it('does not clear a newer burst when a cancelled burst settles with { ok: false }', async () => {
    const arbiter = new InputArbiter();
    const pendingResolvers: Array<(value: CdpBatchResult) => void> = [];
    let batchCallCount = 0;

    const { hostBrowser, dispatchedKeyBatches } = createBurstTestHostBrowser({
      includeCdpBatch: true,
      onBatch: () => {
        batchCallCount += 1;
        if (batchCallCount === 1) {
          return new Promise<CdpBatchResult>((resolve) => {
            pendingResolvers.push(resolve);
          });
        }
        return { ok: true };
      },
    });

    const reflex = createLiveReflexActuators({
      arbiter,
      postActionSettleMs: 0,
      hostBrowser,
    });

    // Start first burst whose first CDP batch stays in-flight
    await reflex.desktopInput({
      sessionId: 's_race',
      action: 'key',
      keys: ['ArrowLeft'],
      intervalMs: 25,
      repeat: 20,
    });
    assert.equal(reflex.isKeyBurstActive(), true);
    assert.equal(pendingResolvers.length, 1, 'first batch should be in-flight');

    // Stop first burst and immediately start a healthy second burst
    assert.equal(reflex.stopActiveKeyBurst(), true);
    await reflex.desktopInput({
      sessionId: 's_race',
      action: 'key',
      keys: ['ArrowRight'],
      intervalMs: 25,
      repeat: 20,
    });
    assert.equal(reflex.isKeyBurstActive(), true);

    // Now settle the stale first burst's in-flight batch with { ok: false }
    pendingResolvers[0]!({ ok: false, error: 'stale failure' });
    await sleep(60);

    // Second burst must remain active and keep dispatching keys
    assert.equal(reflex.isKeyBurstActive(), true);
    assert.ok(dispatchedKeyBatches.length >= 3, 'newer burst should continue dispatching steps');

    // Cleanup
    assert.equal(reflex.stopActiveKeyBurst(), true);
    assert.equal(reflex.isKeyBurstActive(), false);
  });

  it('halts an active key burst on cross-session session.switch while preserving same-session rebind', async () => {
    const baseDir = makeTempDir('key-burst-switch');
    const workspaceDir = makeTempDir('key-burst-switch-ws');

    let upstreamClient: WebSocket | null = null;
    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });
    upstreamWss.on('connection', (sock) => {
      upstreamClient = sock;
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          sock.send(
            JSON.stringify({
              interaction_id: 'int_key_burst_switch_1',
              event_type: 'interaction.created',
            }),
          );
        }
      });
    });
    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((r) => upstreamWss.close(() => r()));
      await new Promise<void>((r) => upstreamHttp.close(() => r()));
    });

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyKeyBurstSwitchTestKey000001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const sessionA = hub.managedAgentHost.createSession({ title: 'Game Session A' });
    const sessionB = hub.managedAgentHost.createSession({ title: 'Other Session B' });

    const { hostBrowser, dispatchedKeyEvents } = createBurstTestHostBrowser({
      includeCdpBatch: true,
    });

    const testHttp = createServer();
    await new Promise<void>((r) => testHttp.listen(0, '127.0.0.1', r));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      hostBrowser,
      heartbeatIntervalMs: 0,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
      liveCtrl.handleUpgrade(req, socket, head, u);
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((r) => testHttp.close(() => r()));
    });

    const clientMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${livePort}/api/managed/live?model=gemini-live-1&sessionId=${encodeURIComponent(sessionA.id)}`,
      { headers: { Origin: `http://127.0.0.1:${livePort}` } },
    );
    closers.push(() => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (raw, bin) => {
      if (!bin) clientMsgs.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'live.ready') && Boolean(upstreamClient),
      2_000,
      'live.ready',
    );

    const switchSession = async (targetSessionId: string): Promise<void> => {
      const beforeCount = clientMsgs.filter(
        (m) => m.type === 'session.switched' && m.sessionId === targetSessionId,
      ).length;
      clientWs.send(JSON.stringify({ type: 'session.switch', sessionId: targetSessionId }));
      await waitForCondition(
        () =>
          clientMsgs.filter((m) => m.type === 'session.switched' && m.sessionId === targetSessionId)
            .length > beforeCount,
        2_000,
        `session.switched to ${targetSessionId}`,
      );
    };

    // Start a continuous key burst on sessionA
    upstreamClient!.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_burst_switch',
        name: 'desktop_input',
        arguments: {
          action: 'key',
          keys: ['ArrowLeft', 'ArrowDown'],
          intervalMs: 25,
          repeat: 80,
        },
      }),
    );
    await waitForCondition(() => dispatchedKeyEvents.length >= 2, 1_500, 'key burst running');

    // Same-session switch must preserve the active key burst
    await switchSession(sessionA.id);
    const countAfterSameSwitch = dispatchedKeyEvents.length;
    await waitForCondition(
      () => dispatchedKeyEvents.length > countAfterSameSwitch + 1,
      500,
      'same-session switch preserves active key burst',
    );

    // Cross-session switch must halt the active key burst immediately
    await switchSession(sessionB.id);
    const countAfterCrossSwitch = dispatchedKeyEvents.length;
    await sleep(100);
    assert.equal(
      dispatchedKeyEvents.length,
      countAfterCrossSwitch,
      'cross-session session.switch must stop active key burst',
    );
  });
});

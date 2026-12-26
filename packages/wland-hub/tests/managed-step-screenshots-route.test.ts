import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { InputArbiter } from '../src/arbiter.js';
import { DeclaredOutputsStore } from '../src/declared-outputs.js';
import { createManagedAgentHost } from '../src/managed-agent-host.js';
import { createManagedAgentRouteController } from '../src/routes/managed-agent-routes.js';
import { ShellRunRegistry } from '../src/shell-stream.js';
import { OsUserManager } from '../src/users.js';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('tool screenshots persist to disk, serve over Hub route, reject traversal, and delete with session', async () => {
  const baseDataDir = mkdtempSync(join(tmpdir(), 'hi0-hub-step-shots-'));
  const workspaceDir = join(baseDataDir, 'workspace');
  let server: ReturnType<typeof createServer> | null = null;
  let routeCtrl: ReturnType<typeof createManagedAgentRouteController> | null = null;
  let host: ReturnType<typeof createManagedAgentHost> | null = null;

  try {
    let seq = 0;
    host = createManagedAgentHost({
      workspaceDir,
      baseDataDir,
      getCurrentSpaceState: () => ({
        initialized: true,
        spaceDir: workspaceDir,
        defaultSpaceDir: workspaceDir,
        linkedFolders: [],
      }),
      getEffectiveSpaceRoots: () => [],
      getSessionTracker: () => null,
      listOutputsWithOwners: async () => [],
      recordMcpClient: () => 'hi0-builtin',
      getLastHumanClientId: () => 'human',
      setLastHumanClientId: () => {},
      settleExternalAgentIdle: () => false,
      runMcpTool: async () => ({
        ok: true,
        data: {},
        epoch: 0,
        controlState: 'AGENT_CONTROL',
        disposition: { delivery: 'confirmed', retry: 'safe' },
      }),
      nextSeq: () => {
        seq += 1;
        return seq;
      },
      makeStateEvent: () => ({
        type: 'session.state',
        seq: 1,
        state: 'AGENT_CONTROL',
        epoch: 0,
        controllerClientId: null,
        locked: false,
      }),
      broadcastControlEvent: () => {},
      broadcastActivityEvent: () => {},
      activityLog: [],
      osUsers: new OsUserManager(),
      shellRuns: new ShellRunRegistry(),
      declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => workspaceDir }),
      arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
      vm: {
        status: async () => ({
          runtime: 'apple-container',
          vmName: 'hi0-test-vm',
          image: 'hi0-runtime:v1',
          guestArch: 'arm64',
          vmRunning: true,
          waylandReady: false,
          firewallActive: true,
          blockedCidrs: [],
          workspaceDir,
          apps: [],
        }),
        execShell: async () => ({
          exitCode: 0,
          stdout: '',
          stderr: '',
          cwd: '/workspace',
          user: 'guiuser' as const,
        }),
      },
      extraTools: [
        {
          name: 'mock_screenshot_tool',
          description: 'Returns a mock PNG screenshot',
          idempotent: true,
          inputSchema: { type: 'object', properties: {} },
          execute: async () => ({
            type: 'libfx.tool-result' as const,
            text: '{"ok":true,"captured":true}',
            images: [
              {
                type: 'image' as const,
                mimeType: 'image/png',
                data: TINY_PNG_BASE64,
              },
            ],
          }),
        },
      ],
      defaultBackendHooks: {
        turnExecutor: async ({ tools, emitTextDelta }) => {
          const shotTool = tools.find((t) => t.name === 'mock_screenshot_tool');
          assert.ok(shotTool, 'mock_screenshot_tool should be registered');
          await shotTool.execute(
            {},
            {
              executionId: 'call_mock_shot_1',
              sessionId: 'ignored',
              signal: new AbortController().signal,
            } as never,
          );
          emitTextDelta('Screenshot captured.');
          return { text: 'Screenshot captured.', stopReason: 'end_turn' };
        },
      },
    });

    routeCtrl = createManagedAgentRouteController({
      host,
      readJsonBody: async (req) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      },
      sendJson: (res, status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      },
    });

    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      void routeCtrl!.handleRequest(req, res, url).then((handled) => {
        if (!handled && !res.writableEnded) {
          res.writeHead(404);
          res.end();
        }
      });
    });

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const created = host.createSession({ title: 'Screenshot Route Test' });
    await host.submitInput(created.id, 'Take a screenshot');

    // Wait briefly for the async turn to complete
    for (let i = 0; i < 40; i += 1) {
      const cur = host.getSession(created.id);
      if (cur && cur.status === 'idle' && cur.messages.length >= 2) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const detail = host.getSession(created.id);
    assert.ok(detail);
    const assistantMsg = detail.messages.find((m) => m.role === 'assistant');
    assert.ok(assistantMsg);
    const shots = assistantMsg.toolTraces?.[0]?.screenshots;
    assert.ok(shots && shots.length === 1);
    const filename = shots[0]!.filename;

    // 1. Valid screenshot request serves PNG bytes with proper headers
    const okRes = await fetch(
      `${baseUrl}/api/managed/sessions/${encodeURIComponent(created.id)}/screenshots/${encodeURIComponent(filename)}`,
    );
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('content-type'), 'image/png');
    assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
    const bodyBuf = Buffer.from(await okRes.arrayBuffer());
    assert.deepEqual(bodyBuf, Buffer.from(TINY_PNG_BASE64, 'base64'));

    // 2. Traversal attempt returns 400
    const badRes = await fetch(
      `${baseUrl}/api/managed/sessions/${encodeURIComponent(created.id)}/screenshots/${encodeURIComponent('../evil.png')}`,
    );
    assert.equal(badRes.status, 400);

    // 3. Session screenshot directory exists on disk before delete
    const shotDir = join(baseDataDir, 'managed-agent', 'session-screenshots', created.id);
    assert.equal(existsSync(shotDir), true);

    // 4. DELETE session removes both session and persisted screenshot files
    const delRes = await fetch(
      `${baseUrl}/api/managed/sessions/${encodeURIComponent(created.id)}`,
      { method: 'DELETE' },
    );
    assert.equal(delRes.status, 200);
    assert.equal(existsSync(shotDir), false);

    const afterDelRes = await fetch(
      `${baseUrl}/api/managed/sessions/${encodeURIComponent(created.id)}/screenshots/${encodeURIComponent(filename)}`,
    );
    assert.equal(afterDelRes.status, 404);
  } finally {
    routeCtrl?.close();
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await host?.close();
    rmSync(baseDataDir, { recursive: true, force: true });
  }
});

test('tool screenshots persist via temp dir in :memory: mode and clean up on close()', async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'hi0-hub-mem-shots-ws-'));
  let seq = 0;
  const host = createManagedAgentHost({
    workspaceDir,
    getCurrentSpaceState: () => ({
      initialized: true,
      spaceDir: workspaceDir,
      defaultSpaceDir: workspaceDir,
      linkedFolders: [],
    }),
    getEffectiveSpaceRoots: () => [],
    getSessionTracker: () => null,
    listOutputsWithOwners: async () => [],
    recordMcpClient: () => 'hi0-builtin',
    getLastHumanClientId: () => 'human',
    setLastHumanClientId: () => {},
    settleExternalAgentIdle: () => false,
    runMcpTool: async () => ({
      ok: true,
      data: {},
      epoch: 0,
      controlState: 'AGENT_CONTROL',
      disposition: { delivery: 'confirmed', retry: 'safe' },
    }),
    nextSeq: () => {
      seq += 1;
      return seq;
    },
    makeStateEvent: () => ({
      type: 'session.state',
      seq: 1,
      state: 'AGENT_CONTROL',
      epoch: 0,
      controllerClientId: null,
      locked: false,
    }),
    broadcastControlEvent: () => {},
    broadcastActivityEvent: () => {},
    activityLog: [],
    osUsers: new OsUserManager(),
    shellRuns: new ShellRunRegistry(),
    declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => workspaceDir }),
    arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
    extraTools: [
      {
        name: 'mock_screenshot_tool',
        description: 'Returns a mock PNG screenshot',
        idempotent: true,
        inputSchema: { type: 'object', properties: {} },
        execute: async () => ({
          type: 'libfx.tool-result' as const,
          text: '{"ok":true}',
          images: [{ type: 'image' as const, mimeType: 'image/png', data: TINY_PNG_BASE64 }],
        }),
      },
    ],
    defaultBackendHooks: {
      turnExecutor: async ({ tools, emitTextDelta }) => {
        const shotTool = tools.find((t) => t.name === 'mock_screenshot_tool');
        assert.ok(shotTool);
        await shotTool.execute(
          {},
          {
            executionId: 'call_mem_shot_1',
            sessionId: 'ignored',
            signal: new AbortController().signal,
          } as never,
        );
        emitTextDelta('Captured in memory mode.');
        return { text: 'Captured in memory mode.', stopReason: 'end_turn' };
      },
    },
  });

  try {
    const created = host.createSession({ title: 'Memory Screenshot Test' });
    await host.submitInput(created.id, 'Take a screenshot');
    for (let i = 0; i < 40; i += 1) {
      const cur = host.getSession(created.id);
      if (cur && cur.status === 'idle' && cur.messages.length >= 2) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const detail = host.getSession(created.id);
    assert.ok(detail);
    const assistantMsg = detail.messages.find((m) => m.role === 'assistant');
    const shots = assistantMsg?.toolTraces?.[0]?.screenshots;
    assert.ok(shots && shots.length === 1);
    const file = host.readStepScreenshot(created.id, shots[0]!.filename);
    assert.ok(file);
    assert.deepEqual(file.data, Buffer.from(TINY_PNG_BASE64, 'base64'));

    await host.close();
    assert.equal(host.readStepScreenshot(created.id, shots[0]!.filename), null);
  } finally {
    await host.close();
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

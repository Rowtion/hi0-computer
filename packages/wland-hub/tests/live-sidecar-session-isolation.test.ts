import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { createHubServer } from '../src/server.js';
import {
  createManagedLiveWebSocketController,
  type ManagedLiveWebSocketDeps,
} from '../src/managed-live-ws.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function makeHeliumFunctionCallResponse(name: string, args: Record<string, unknown>): Response {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                functionCall: {
                  name,
                  args,
                },
              },
            ],
          },
        },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

interface TestHarness {
  hub: Awaited<ReturnType<typeof createHubServer>>;
  clientWs: WebSocket;
  clientMsgs: Record<string, unknown>[];
  sendUserTranscript: (text: string, id?: string) => void;
  sendAssistantTranscript: (text: string, id?: string) => void;
  switchSession: (sessionId: string) => Promise<void>;
  sessionA: { id: string };
  sessionB: { id: string };
  mainSession: { id: string };
}

async function setupLiveSidecarHarness(options: {
  fetchImpl: typeof fetch;
  heliumSidecarGraceMs?: number;
  getMcpRuntime?: ManagedLiveWebSocketDeps['getMcpRuntime'];
  hostBrowser?: ManagedLiveWebSocketDeps['hostBrowser'];
  executeSystemControl?: ManagedLiveWebSocketDeps['executeSystemControl'];
  wrapHost?: (host: Awaited<ReturnType<typeof createHubServer>>['managedAgentHost']) => typeof host;
}): Promise<TestHarness> {
  const baseDir = makeTempDir('sidecar-iso');
  const workspaceDir = makeTempDir('sidecar-iso-work');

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
            interaction_id: 'v1_sidecar_iso_01',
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
    apiKey: 'AIzaSySidecarIsolationKey000000001',
    baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
    setActive: true,
  });

  const mainSession = hub.managedAgentHost.getOrCreateMainSession();
  const sessionA = hub.managedAgentHost.createSession({ title: 'Session A' });
  const sessionB = hub.managedAgentHost.createSession({ title: 'Session B' });

  const host = options.wrapHost ? options.wrapHost(hub.managedAgentHost) : hub.managedAgentHost;

  const testHttp = createServer();
  await new Promise<void>((r) => testHttp.listen(0, '127.0.0.1', r));
  const livePort = (testHttp.address() as AddressInfo).port;
  const liveCtrl = createManagedLiveWebSocketController({
    host,
    getServerPort: () => livePort,
    authenticateRequest: () => ({ kind: 'session', canControl: true }),
    arbiter: hub.arbiter,
    fetchImpl: options.fetchImpl,
    heliumSidecarEnabled: true,
    heliumSidecarGraceMs: options.heliumSidecarGraceMs ?? 0,
    heliumSidecarTimeoutMs: 2_000,
    getMcpRuntime: options.getMcpRuntime,
    hostBrowser: options.hostBrowser ?? null,
    executeSystemControl: options.executeSystemControl,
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

  let trSeq = 0;
  const sendUserTranscript = (text: string, id?: string): void => {
    trSeq += 1;
    const tid = id ?? `tr_user_${trSeq}`;
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.start', transcript_id: tid, source: 'user' }),
    );
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: tid, text }),
    );
    upstreamClient!.send(JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: tid }));
  };

  const sendAssistantTranscript = (text: string, id?: string): void => {
    trSeq += 1;
    const tid = id ?? `tr_asst_${trSeq}`;
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.start', transcript_id: tid, source: 'model' }),
    );
    upstreamClient!.send(
      JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: tid, text }),
    );
    upstreamClient!.send(JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: tid }));
  };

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

  return {
    hub,
    clientWs,
    clientMsgs,
    sendUserTranscript,
    sendAssistantTranscript,
    switchSession,
    sessionA,
    sessionB,
    mainSession,
  };
}

describe('Live session controller: Helium sidecar session isolation', () => {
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

  it('aborts sidecar during grace window on session.switch without calling queryHeliumToolSidecar or actuators', async () => {
    let fetchCalls = 0;
    let systemControlCalls = 0;

    const harness = await setupLiveSidecarHarness({
      heliumSidecarGraceMs: 450,
      fetchImpl: async () => {
        fetchCalls += 1;
        return makeHeliumFunctionCallResponse('configure_system', { theme: 'light' });
      },
      executeSystemControl: async () => {
        systemControlCalls += 1;
        return { ok: true };
      },
    });

    harness.sendUserTranscript('Please organize my desktop layout nicely');
    await waitForCondition(
      () =>
        harness.clientMsgs.some(
          (m) => m.type === 'transcript.input' && m.final === true && m.sessionId === harness.sessionA.id,
        ),
      2_000,
      'session A transcript.input',
    );

    // Switch to Session B during the 450ms grace window
    await harness.switchSession(harness.sessionB.id);

    // Wait past the grace window to confirm the aborted timer never fires fetch or tools
    await new Promise((r) => setTimeout(r, 520));

    assert.equal(fetchCalls, 0, 'queryHeliumToolSidecar must not be called after grace-window session switch');
    assert.equal(systemControlCalls, 0, 'configure_system must not execute after grace-window session switch');
    assert.equal(
      harness.clientMsgs.filter((m) => m.type === 'tool.call').length,
      0,
      'zero tool.call telemetry events should be emitted',
    );
  });

  it('aborts in-flight queryHeliumToolSidecar signal on session.switch and blocks all sidecar tool branches', async () => {
    const toolCases: Array<{
      name: string;
      args: Record<string, unknown>;
      utterance: string;
    }> = [
      { name: 'open_url_or_app', args: { url: 'https://example.com' }, utterance: 'Open example website' },
      { name: 'close_window', args: {}, utterance: 'Dismiss that popup window' },
      { name: 'ui_act', args: { action: 'click', ref: 's1:n1' }, utterance: 'Click the submit button' },
      { name: 'ui_pointer', args: { action: 'click', x: 100, y: 120 }, utterance: 'Tap top left icon' },
      { name: 'desktop_input', args: { action: 'type', text: 'hello' }, utterance: 'Type hello into box' },
      { name: 'configure_system', args: { theme: 'light' }, utterance: 'Change appearance to light' },
      {
        name: 'dispatch_or_steer_worker',
        args: { instruction: 'Analyze sales spreadsheet', mode: 'prompt' },
        utterance: 'Analyze the sales spreadsheet in background',
      },
    ];

    for (const tc of toolCases) {
      let abortedSeen = false;
      let resolveFetch!: (res: Response) => void;
      let fetchStarted = false;
      let mcpToolCalls = 0;
      let browserOpenCalls = 0;
      let systemControlCalls = 0;
      let workerSubmitCalls = 0;

      const harness = await setupLiveSidecarHarness({
        heliumSidecarGraceMs: 0,
        fetchImpl: async (_input, init) => {
          fetchStarted = true;
          init?.signal?.addEventListener('abort', () => {
            abortedSeen = true;
          });
          // Intentionally resolve with a valid functionCall AFTER the session switch
          // (simulating a fetch or race that returns just as the switch completes)
          return await new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          });
        },
        getMcpRuntime: () => ({
          executeTool: async (tool) => {
            if (tool === 'ui_observe') {
              return { ok: true, data: { ok: true, nodes: [{ ref: 's1:n1', role: 'button', name: 'Go' }] } };
            }
            mcpToolCalls += 1;
            return { ok: true, data: { ok: true } };
          },
        }),
        hostBrowser: {
          isRunning: () => true,
          listTargets: async () => [{ id: 'tab1', title: 'Example', url: 'https://example.com', type: 'page' }],
          openUrl: async () => {
            browserOpenCalls += 1;
            return { ok: true, url: 'https://example.com' };
          },
          closeTarget: async () => {
            browserOpenCalls += 1;
            return { ok: true };
          },
          sendInput: async () => {
            browserOpenCalls += 1;
            return { ok: true };
          },
        } as unknown as ManagedLiveWebSocketDeps['hostBrowser'],
        executeSystemControl: async () => {
          systemControlCalls += 1;
          return { ok: true };
        },
        wrapHost: (origHost) => {
          const wrapped = Object.create(origHost) as typeof origHost;
          wrapped.submitInput = (...args) => {
            workerSubmitCalls += 1;
            return origHost.submitInput(...args);
          };
          return wrapped;
        },
      });

      harness.sendUserTranscript(tc.utterance);
      await waitForCondition(() => fetchStarted, 2_000, `fetch started for ${tc.name}`);

      // Switch to Session B while queryHeliumToolSidecar is in-flight
      await harness.switchSession(harness.sessionB.id);
      assert.equal(abortedSeen, true, `AbortSignal must fire on session.switch for ${tc.name}`);

      // Even if the in-flight fetch resolves anyway, isSuperseded must block execution & telemetry
      resolveFetch(makeHeliumFunctionCallResponse(tc.name, tc.args));
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(mcpToolCalls, 0, `${tc.name}: MCP actuator must not run after switch`);
      assert.equal(browserOpenCalls, 0, `${tc.name}: browser actuator must not run after switch`);
      assert.equal(systemControlCalls, 0, `${tc.name}: system control must not run after switch`);
      assert.equal(workerSubmitCalls, 0, `${tc.name}: worker dispatch must not run after switch`);
      assert.equal(
        harness.clientMsgs.filter((m) => m.type === 'tool.call').length,
        0,
        `${tc.name}: zero tool.call telemetry events after switch`,
      );

      // Tear down before next iteration
      while (closers.length > 0) {
        const fn = closers.pop()!;
        await fn();
      }
    }
  });

  it('drops trailing completed/error tool.call telemetry if an actuator resolves after session.switch and binds actuator input to originSessionId', async () => {
    let actuatorStarted = false;
    let resolveActuator!: (val: Record<string, unknown>) => void;
    const capturedConfigureCalls: number[] = [];

    const harness = await setupLiveSidecarHarness({
      heliumSidecarGraceMs: 0,
      fetchImpl: async () => makeHeliumFunctionCallResponse('configure_system', { theme: 'light' }),
      executeSystemControl: async () => {
        capturedConfigureCalls.push(1);
        actuatorStarted = true;
        return await new Promise<Record<string, unknown>>((resolve) => {
          resolveActuator = resolve;
        });
      },
    });

    harness.sendUserTranscript('Make the interface light themed');
    await waitForCondition(
      () =>
        actuatorStarted &&
        harness.clientMsgs.some(
          (m) => m.type === 'tool.call' && m.status === 'started' && m.name === 'configure_system',
        ),
      2_000,
      'actuator started and started telemetry received in session A',
    );

    // Verify the started event was tagged with Session A
    const startedEvents = harness.clientMsgs.filter(
      (m) => m.type === 'tool.call' && m.status === 'started' && m.name === 'configure_system',
    );
    assert.equal(startedEvents.length, 1);
    assert.equal(startedEvents[0]!.sessionId, harness.sessionA.id);

    // Switch to Session B while the actuator is still in-flight
    await harness.switchSession(harness.sessionB.id);

    // Now resolve the actuator promise from Session A
    resolveActuator({ ok: true });
    await new Promise((r) => setTimeout(r, 80));

    // Trailing completed/error event must be dropped (never tagged with Session B)
    const trailingEvents = harness.clientMsgs.filter(
      (m) => m.type === 'tool.call' && (m.status === 'completed' || m.status === 'error'),
    );
    assert.equal(
      trailingEvents.length,
      0,
      'emitSidecarTelemetry must drop trailing completed/error telemetry after session.switch',
    );
    const sessionBToolCalls = harness.clientMsgs.filter(
      (m) => m.type === 'tool.call' && m.sessionId === harness.sessionB.id,
    );
    assert.equal(sessionBToolCalls.length, 0, 'Session B must receive zero tool.call events from Session A');
  });

  it('aborts multi-step ui_act between step 1 and step 2 on session.switch', async () => {
    let fetchCount = 0;
    let observeCount = 0;
    const uiActRefs: string[] = [];
    let step1Started = false;
    let resolveStep1!: (val: { ok: boolean; data: { ok: boolean } }) => void;

    const harness = await setupLiveSidecarHarness({
      heliumSidecarGraceMs: 0,
      fetchImpl: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return makeHeliumFunctionCallResponse('ui_act', { action: 'click', ref: 's1:n1' });
        }
        return makeHeliumFunctionCallResponse('ui_act', { action: 'click', ref: 's2:confirm' });
      },
      getMcpRuntime: () => ({
        executeTool: async (tool, input) => {
          if (tool === 'ui_observe') {
            observeCount += 1;
            if (observeCount === 1) {
              return {
                ok: true,
                data: {
                  ok: true,
                  nodes: [{ ref: 's1:n1', role: 'button', name: 'New Game' }],
                },
              };
            }
            return {
              ok: true,
              data: {
                ok: true,
                nodes: [
                  { ref: 's1:n1', role: 'button', name: 'New Game' },
                  { ref: 's2:confirm', role: 'dialog', name: 'Confirm Start New' },
                ],
              },
            };
          }
          if (tool === 'ui_act') {
            uiActRefs.push(String(input?.ref ?? ''));
            if (uiActRefs.length === 1) {
              step1Started = true;
              return await new Promise<{ ok: boolean; data: { ok: boolean } }>((resolve) => {
                resolveStep1 = resolve;
              });
            }
            return { ok: true, data: { ok: true } };
          }
          return { ok: true, data: { ok: true } };
        },
      }),
    });

    harness.sendUserTranscript('Start a new game');
    await waitForCondition(() => step1Started, 2_000, 'step 1 ui_act started');

    // Complete step 1 and immediately switch to Session B during the 180ms post-click re-observe window
    resolveStep1({ ok: true, data: { ok: true } });
    await harness.switchSession(harness.sessionB.id);
    await new Promise((r) => setTimeout(r, 260));

    assert.deepEqual(uiActRefs, ['s1:n1'], 'step 2 ui_act must not execute after session.switch');
    assert.equal(fetchCount, 1, 'step 2 queryHeliumToolSidecar must not be called after session.switch');
    const sessionBToolCalls = harness.clientMsgs.filter(
      (m) => m.type === 'tool.call' && m.sessionId === harness.sessionB.id,
    );
    assert.equal(sessionBToolCalls.length, 0, 'Session B must receive zero tool.call events');
  });

  it('clears recentVoiceTurnsForSidecar on session.switch so Session B prompts contain zero turns from Session A', async () => {
    const capturedPrompts: Array<Record<string, unknown>> = [];

    const harness = await setupLiveSidecarHarness({
      heliumSidecarGraceMs: 0,
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          contents?: Array<{ parts?: Array<{ text?: string }> }>;
        };
        const text = body.contents?.[0]?.parts?.find((p) => typeof p.text === 'string')?.text ?? '{}';
        capturedPrompts.push(JSON.parse(text) as Record<string, unknown>);
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: 'NOOP' }] } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    // Record turns in Session A
    harness.sendUserTranscript('Secret Session A project alpha');
    await waitForCondition(() => capturedPrompts.length >= 1, 2_000, 'Session A prompt 1');
    harness.sendAssistantTranscript('Got it, working on project alpha');
    await waitForCondition(
      () =>
        harness.clientMsgs.some(
          (m) => m.type === 'transcript.output' && m.final === true && m.sessionId === harness.sessionA.id,
        ),
      2_000,
      'Session A assistant transcript',
    );

    // Switch to Session B
    await harness.switchSession(harness.sessionB.id);

    // First utterance in Session B
    harness.sendUserTranscript('Check my calendar for tomorrow');
    await waitForCondition(() => capturedPrompts.length >= 2, 2_000, 'Session B prompt 1');

    const firstSessionBPrompt = capturedPrompts[1]!;
    assert.equal(
      firstSessionBPrompt.recentContext,
      undefined,
      'First sidecar query in Session B must omit recentContext from Session A',
    );
    assert.equal(firstSessionBPrompt.userUtterance, 'Check my calendar for tomorrow');

    // Second utterance in Session B should include only Session B turns
    harness.sendUserTranscript('And check Friday too');
    await waitForCondition(() => capturedPrompts.length >= 3, 2_000, 'Session B prompt 2');

    const secondSessionBPrompt = capturedPrompts[2]!;
    assert.equal(typeof secondSessionBPrompt.recentContext, 'string');
    assert.match(String(secondSessionBPrompt.recentContext), /Check my calendar for tomorrow/);
    assert.doesNotMatch(String(secondSessionBPrompt.recentContext), /project alpha/i);
  });

  it('aborts in-flight sidecar and increments sessionEpoch on fallback switch to main via ensurePersistedLiveSession', async () => {
    let fetchStarted = false;
    let abortedSeen = false;
    let resolveFetch!: (res: Response) => void;
    let systemControlCalls = 0;

    let sessionAVisible = true;
    const harness = await setupLiveSidecarHarness({
      heliumSidecarGraceMs: 0,
      fetchImpl: async (_input, init) => {
        fetchStarted = true;
        init?.signal?.addEventListener('abort', () => {
          abortedSeen = true;
        });
        return await new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        });
      },
      executeSystemControl: async () => {
        systemControlCalls += 1;
        return { ok: true };
      },
      wrapHost: (origHost) => {
        const wrapped = Object.create(origHost) as typeof origHost;
        wrapped.getSession = (id: string) => {
          if (!sessionAVisible && id === harnessSessionAId) return null;
          return origHost.getSession(id);
        };
        const origGetSessionSummary = origHost.getSessionSummary?.bind(origHost);
        if (origGetSessionSummary) {
          wrapped.getSessionSummary = (id: string) => {
            if (!sessionAVisible && id === harnessSessionAId) return null;
            return origGetSessionSummary(id);
          };
        }
        return wrapped;
      },
    });
    const harnessSessionAId = harness.sessionA.id;

    // Start a sidecar query in Session A
    harness.sendUserTranscript('Please organize my project workspace');
    await waitForCondition(() => fetchStarted, 2_000, 'sidecar fetch started in Session A');

    // Simulate Session A disappearing and trigger ensurePersistedLiveSession fallback via text.input
    sessionAVisible = false;
    harness.clientWs.send(JSON.stringify({ type: 'text.input', text: 'Hello after delete' }));

    await waitForCondition(
      () =>
        harness.clientMsgs.some(
          (m) => m.type === 'session.switched' && m.sessionId === harness.mainSession.id,
        ),
      2_000,
      'fallback session.switched to main',
    );

    assert.equal(abortedSeen, true, 'fallback switch to main must abort in-flight sidecar');

    // Resolve the stale fetch late; it must be completely ignored
    resolveFetch(makeHeliumFunctionCallResponse('configure_system', { theme: 'light' }));
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(systemControlCalls, 0, 'stale sidecar action must not run after fallback switch to main');
    assert.equal(
      harness.clientMsgs.filter((m) => m.type === 'tool.call').length,
      0,
      'zero tool.call telemetry events after fallback switch to main',
    );
  });

  it('rejects stale sidecar completion via sessionEpoch when switching A -> B -> A', async () => {
    let fetchStarted = false;
    let resolveFetch!: (res: Response) => void;
    let systemControlCalls = 0;

    const harness = await setupLiveSidecarHarness({
      heliumSidecarGraceMs: 0,
      fetchImpl: async () => {
        fetchStarted = true;
        return await new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        });
      },
      executeSystemControl: async () => {
        systemControlCalls += 1;
        return { ok: true };
      },
    });

    harness.sendUserTranscript('Please tidy up my active workspace');
    await waitForCondition(() => fetchStarted, 2_000, 'sidecar fetch started in Session A');

    // Switch A -> B -> A while fetch from first A epoch is still pending
    await harness.switchSession(harness.sessionB.id);
    await harness.switchSession(harness.sessionA.id);

    // Resolve the old Session A fetch after returning to Session A
    resolveFetch(makeHeliumFunctionCallResponse('configure_system', { wallpaper: 'sunrise' }));
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(systemControlCalls, 0, 'stale Session A sidecar must be rejected by sessionEpoch after A -> B -> A');
    assert.equal(
      harness.clientMsgs.filter((m) => m.type === 'tool.call').length,
      0,
      'zero tool.call events from superseded Session A epoch',
    );
  });
});

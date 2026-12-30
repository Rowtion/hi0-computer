import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { GEMINI_LIVE_DUPLEX_DEFAULT_MODEL } from '@hi0/managed-agent';
import {
  DESKTOP_TASK_SLOT_COLORS,
  MAX_CONCURRENT_BACKGROUND_TASKS,
  type DesktopEventsPayload,
} from '@hi0/protocol';
import { ActivitySessionTracker } from '../src/activity.js';
import { InputArbiter } from '../src/arbiter.js';
import { DeclaredOutputsStore } from '../src/declared-outputs.js';
import {
  createDurableManagedAgentBackend,
  createManagedAgentHost,
  type ManagedTurnExecutorContext,
} from '../src/managed-agent-host.js';
import { createHubServer } from '../src/server.js';
import { ShellRunRegistry } from '../src/shell-stream.js';
import { normalizePersistedLiveVoicePreferences } from '../src/system-agent-control.js';
import { OsUserManager } from '../src/users.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-desktop-fusion-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) {
      await fn().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

async function openDesktopSseReader(url: string, headers: Record<string, string>) {
  const payloads: DesktopEventsPayload[] = [];
  let buffer = '';

  const conn = await new Promise<{
    statusCode: number;
    contentType: string;
    destroy: () => void;
  }>((resolveConn, rejectConn) => {
    const req = httpRequest(url, { method: 'GET', headers }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of frame.split('\n')) {
            if (line.startsWith('data:')) {
              const rawJson = line.slice(5).trim();
              if (rawJson) {
                payloads.push(JSON.parse(rawJson) as DesktopEventsPayload);
              }
            }
          }
        }
      });
      resolveConn({
        statusCode: res.statusCode ?? 0,
        contentType: String(res.headers['content-type'] ?? ''),
        destroy: () => {
          res.destroy();
          req.destroy();
        },
      });
    });
    req.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') {
        rejectConn(err);
      }
    });
    req.end();
  });

  async function waitForPayload(
    predicate: (payload: DesktopEventsPayload) => boolean,
    timeoutMs = 5_000,
  ): Promise<DesktopEventsPayload> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = payloads.find(predicate);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(
      `Timed out waiting for desktop SSE payload; saw ${payloads.length} frames`,
    );
  }

  return {
    ...conn,
    payloads,
    waitForPayload,
  };
}

function makeDirectHost(turnExecutor: (ctx: ManagedTurnExecutorContext) => Promise<{ text?: string; stopReason?: string } | void>) {
  const baseDataDir = makeTempDir('host-data');
  const workspaceDir = makeTempDir('host-ws');
  const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
  const osUsers = new OsUserManager();
  const shellRuns = new ShellRunRegistry();
  const declaredOutputs = new DeclaredOutputsStore({ getSpaceDir: () => workspaceDir });
  const tracker = new ActivitySessionTracker();

  const host = createManagedAgentHost({
    baseDataDir,
    workspaceDir,
    arbiter,
    osUsers,
    shellRuns,
    declaredOutputs,
    activityLog: [],
    getSessionTracker: () => tracker,
    getCurrentSpaceState: () => ({
      initialized: true,
      defaultSpaceDir: workspaceDir,
      spaceDir: workspaceDir,
      linkedFolders: [],
    }),
    getEffectiveSpaceRoots: () => [],
    listOutputsWithOwners: () => [],
    recordMcpClient: (name) => name || 'hi0-builtin',
    getLastHumanClientId: () => 'console',
    setLastHumanClientId: () => {},
    settleExternalAgentIdle: () => false,
    runMcpTool: async () => ({
      ok: true,
      epoch: 0,
      controlState: 'AGENT_CONTROL',
      disposition: { delivery: 'confirmed', retry: 'safe' },
    }),
    nextSeq: () => 1,
    makeStateEvent: () => ({
      type: 'session.state',
      seq: 1,
      epoch: 0,
      state: 'AGENT_CONTROL',
      controllerClientId: null,
    }),
    broadcastControlEvent: () => {},
    broadcastActivityEvent: () => {},
    defaultBackendHooks: {
      turnExecutor,
      sidecarExecutor: async (ctx) => ({ answer: `sidecar:${ctx.question}` }),
    },
  });
  closers.push(() => host.close());
  return { host, arbiter };
}

describe('Managed Agent Desktop Fusion: 3-task pool, colorSlot recycling, L3 priority, voice/deliverable/arbiter hooks & SSE', () => {
  it('restores default live voice model to gemini-live-duplex-1 while respecting explicit gemini-live-1', () => {
    const defaulted = normalizePersistedLiveVoicePreferences(undefined);
    assert.equal(defaulted.model, GEMINI_LIVE_DUPLEX_DEFAULT_MODEL);
    assert.equal(defaulted.model, 'gemini-live-duplex-1');

    const emptyObj = normalizePersistedLiveVoicePreferences({});
    assert.equal(emptyObj.model, 'gemini-live-duplex-1');

    const explicitLegacy = normalizePersistedLiveVoicePreferences({ model: 'gemini-live-1' });
    assert.equal(explicitLegacy.model, 'gemini-live-1');

    const fallbackLegacy = normalizePersistedLiveVoicePreferences(undefined, {
      model: 'gemini-live-1',
    });
    assert.equal(fallbackLegacy.model, 'gemini-live-1');
  });

  it('enforces 3-task concurrency cap (4th returns 429 MAX_CONCURRENT_TASKS_REACHED), exempts steer/followup/ask, and recycles colorSlot 0|1|2 on done/error/cancelled', async () => {
    const turnGates = new Map<
      string,
      {
        resolve: (val?: { text?: string; stopReason?: string }) => void;
        reject: (err: Error) => void;
        ctx: ManagedTurnExecutorContext;
      }
    >();

    const { host } = makeDirectHost(
      (ctx) =>
        new Promise((resolve, reject) => {
          ctx.signal.addEventListener(
            'abort',
            () => reject(new Error('Turn aborted')),
            { once: true },
          );
          turnGates.set(ctx.sessionId, { resolve, reject, ctx });
        }),
    );

    const s1 = host.createSession({ title: 'Task One' });
    const s2 = host.createSession({ title: 'Task Two' });
    const s3 = host.createSession({ title: 'Task Three' });
    const s4 = host.createSession({ title: 'Task Four' });

    await host.submitInput(s1.id, 'Run task 1');
    await host.submitInput(s2.id, 'Run task 2');
    await host.submitInput(s3.id, 'Run task 3');

    const snap3 = host.getDesktopEventsSnapshot();
    const active3 = snap3.tasks.filter((t) => t.status === 'running');
    assert.equal(active3.length, MAX_CONCURRENT_BACKGROUND_TASKS);
    assert.deepEqual(
      active3.map((t) => ({ id: t.id, slot: t.slot, colorHex: t.colorHex })),
      [
        { id: s1.id, slot: 0, colorHex: DESKTOP_TASK_SLOT_COLORS[0] },
        { id: s2.id, slot: 1, colorHex: DESKTOP_TASK_SLOT_COLORS[1] },
        { id: s3.id, slot: 2, colorHex: DESKTOP_TASK_SLOT_COLORS[2] },
      ],
    );

    // 4th concurrent session must throw 429 MAX_CONCURRENT_TASKS_REACHED
    await assert.rejects(
      () => host.submitInput(s4.id, 'Run task 4'),
      (err: unknown) => {
        const e = err as { statusCode?: number; code?: string };
        assert.equal(e.statusCode, 429);
        assert.equal(e.code, 'MAX_CONCURRENT_TASKS_REACHED');
        return true;
      },
    );

    // steer, followup, and ask on active sessions MUST succeed without consuming a new slot
    const steerRes = await host.steerSession(s1.id, 'Keep going faster');
    assert.equal(steerRes.mode, 'steer');

    const followupRes = await host.submitInput(s2.id, 'Queued follow-up turn', {
      mode: 'followup',
    });
    assert.equal(followupRes.mode, 'followup');

    const askRes = await host.askSession(s3.id, 'What step are you on?');
    assert.equal(askRes.mode, 'ask');
    assert.match(askRes.answer, /sidecar:What step are you on\?/);

    const askViaInput = await host.submitInput(s4.id, 'Quick sidecar question?', {
      mode: 'ask',
    });
    assert.equal(askViaInput.mode, 'ask');

    // Finish s2's FIRST turn -> because a followup is queued, s2 MUST keep slot 1!
    turnGates.get(s2.id)!.resolve({ text: 'Turn 1 done', stopReason: 'end_turn' });
    await new Promise((r) => setTimeout(r, 30));
    const snapDuringFollowup = host.getDesktopEventsSnapshot();
    const s2DuringFollowup = snapDuringFollowup.tasks.find((t) => t.id === s2.id);
    assert.equal(s2DuringFollowup?.status, 'running');
    assert.equal(s2DuringFollowup?.slot, 1);

    // Still 3 active -> s4 still rejected
    await assert.rejects(
      () => host.submitInput(s4.id, 'Still blocked'),
      (err: unknown) => (err as { code?: string }).code === 'MAX_CONCURRENT_TASKS_REACHED',
    );

    // Settle s2's followup turn -> slot 1 is recycled!
    turnGates.get(s2.id)!.resolve({ text: 'Follow-up done', stopReason: 'end_turn' });
    await new Promise((r) => setTimeout(r, 30));

    const snapAfterS2Done = host.getDesktopEventsSnapshot();
    assert.equal(snapAfterS2Done.tasks.find((t) => t.id === s2.id)?.status, 'done');

    // Start s4 -> gets lowest available slot 1 (#58A0F8)!
    await host.submitInput(s4.id, 'Run task 4 now');
    const snapWithS4 = host.getDesktopEventsSnapshot();
    const s4Task = snapWithS4.tasks.find((t) => t.id === s4.id);
    assert.equal(s4Task?.status, 'running');
    assert.equal(s4Task?.slot, 1);
    assert.equal(s4Task?.colorHex, DESKTOP_TASK_SLOT_COLORS[1]);

    // Fail s1 -> slot 0 is recycled and error status recorded
    turnGates.get(s1.id)!.reject(new Error('Simulated failure'));
    await new Promise((r) => setTimeout(r, 30));
    const snapAfterS1Error = host.getDesktopEventsSnapshot();
    assert.equal(snapAfterS1Error.tasks.find((t) => t.id === s1.id)?.status, 'error');

    // Start s2 again -> gets lowest available slot 0 (#4FD1D9)!
    await host.submitInput(s2.id, 'Restart task 2');
    const snapAfterS2Restart = host.getDesktopEventsSnapshot();
    const s2Restarted = snapAfterS2Restart.tasks.find((t) => t.id === s2.id);
    assert.equal(s2Restarted?.status, 'running');
    assert.equal(s2Restarted?.slot, 0);
    assert.equal(s2Restarted?.colorHex, DESKTOP_TASK_SLOT_COLORS[0]);

    // Cancel s3 -> slot 2 is recycled
    await host.cancelSession(s3.id);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(
      host.getDesktopEventsSnapshot().tasks.find((t) => t.id === s3.id)?.status,
      'cancelled',
    );
  });

  it('enforces the same 3-task cap and slot recycling on createDurableManagedAgentBackend', async () => {
    const baseDataDir = makeTempDir('durable-data');
    const workspaceDir = makeTempDir('durable-ws');

    let stepCount = 0;
    const openStreams = new Map<string, () => void>();

    const mockOpenAiServer = createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const bodyStr = Buffer.concat(chunks).toString('utf8');
        const key = bodyStr.includes('Durable task 1')
          ? 'd1'
          : bodyStr.includes('Durable task 2')
            ? 'd2'
            : bodyStr.includes('Durable task 3')
              ? 'd3'
              : `other_${++stepCount}`;
        stepCount += 1;
        const myStep = stepCount;
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
        });
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl_${myStep}`,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { role: 'assistant', content: `Working ${myStep}...` }, finish_reason: null }],
          })}\n\n`,
        );
        openStreams.set(key, () => {
          if (res.writableEnded || res.destroyed) return;
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl_${myStep}`,
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockOpenAiServer.listen(0, '127.0.0.1', resolve));
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          for (const finish of openStreams.values()) finish();
          mockOpenAiServer.close(() => resolve());
        }),
    );
    const port = (mockOpenAiServer.address() as AddressInfo).port;

    const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
    const osUsers = new OsUserManager();
    const shellRuns = new ShellRunRegistry();
    const declaredOutputs = new DeclaredOutputsStore({ getSpaceDir: () => workspaceDir });
    const tracker = new ActivitySessionTracker();

    const host = createManagedAgentHost({
      baseDataDir,
      workspaceDir,
      arbiter,
      osUsers,
      shellRuns,
      declaredOutputs,
      activityLog: [],
      getSessionTracker: () => tracker,
      getCurrentSpaceState: () => ({
      initialized: true,
      defaultSpaceDir: workspaceDir,
      spaceDir: workspaceDir,
      linkedFolders: [],
    }),
      getEffectiveSpaceRoots: () => [],
      listOutputsWithOwners: () => [],
      recordMcpClient: (name) => name || 'hi0-builtin',
      getLastHumanClientId: () => 'console',
      setLastHumanClientId: () => {},
      settleExternalAgentIdle: () => false,
      runMcpTool: async () => ({
        ok: true,
        epoch: 0,
        controlState: 'AGENT_CONTROL',
        disposition: { delivery: 'confirmed', retry: 'safe' },
      }),
      nextSeq: () => 1,
      makeStateEvent: () => ({
        type: 'session.state',
        seq: 1,
        epoch: 0,
        state: 'AGENT_CONTROL',
        controllerClientId: null,
      }),
      broadcastControlEvent: () => {},
      broadcastActivityEvent: () => {},
      backend: (ctx) => createDurableManagedAgentBackend(ctx),
    });
    closers.push(() => host.close());

    await host.updateProviderConfig({
      activeProvider: 'openai',
      provider: 'openai',
      model: 'gpt-6.3-astra',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-test-durable-pool-123456',
    });

    const d1 = host.createSession({ title: 'Durable 1' });
    const d2 = host.createSession({ title: 'Durable 2' });
    const d3 = host.createSession({ title: 'Durable 3' });
    const d4 = host.createSession({ title: 'Durable 4' });

    await host.submitInput(d1.id, 'Durable task 1');
    await host.submitInput(d2.id, 'Durable task 2');
    await host.submitInput(d3.id, 'Durable task 3');

    const activeSlots = host
      .getDesktopEventsSnapshot()
      .tasks.filter((t) => t.status === 'running')
      .map((t) => t.slot);
    assert.deepEqual(activeSlots, [0, 1, 2]);

    await assert.rejects(
      () => host.submitInput(d4.id, 'Durable task 4'),
      (err: unknown) => {
        const e = err as { statusCode?: number; code?: string };
        assert.equal(e.statusCode, 429);
        assert.equal(e.code, 'MAX_CONCURRENT_TASKS_REACHED');
        return true;
      },
    );

    // Wait until all 3 HTTP requests arrive, then finish stream for d1
    const deadline = Date.now() + 3_000;
    while (openStreams.size < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(openStreams.size, 3);
    openStreams.get('d1')!();

    const settleDeadline = Date.now() + 3_000;
    while (
      host.getDesktopEventsSnapshot().tasks.find((t) => t.id === d1.id)?.status !== 'done' &&
      Date.now() < settleDeadline
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(host.getDesktopEventsSnapshot().tasks.find((t) => t.id === d1.id)?.status, 'done');

    // Now d4 succeeds and takes recycled slot 0!
    await host.submitInput(d4.id, 'Durable task 4 retry');
    const d4Task = host.getDesktopEventsSnapshot().tasks.find((t) => t.id === d4.id);
    assert.equal(d4Task?.status, 'running');
    assert.equal(d4Task?.slot, 0);
  });

  it('retains slot on waiting_question, prioritizes L3 needs_you over error while retaining all pendingItems, and handles syncArbiterAttention / setDesktopVoiceState / notifyDeliverableUpdated', async () => {
    const turnGates = new Map<
      string,
      {
        resolve: (val?: { text?: string; stopReason?: string }) => void;
        reject: (err: Error) => void;
        ctx: ManagedTurnExecutorContext;
      }
    >();

    const { host } = makeDirectHost(
      (ctx) =>
        new Promise((resolve, reject) => {
          turnGates.set(ctx.sessionId, { resolve, reject, ctx });
          if (ctx.text === 'ask-question') {
            void ctx
              .askQuestions([
                {
                  id: 'choice',
                  question: 'Approve deployment?',
                  options: [{ id: 'yes', label: 'Yes' }],
                },
              ])
              .then(() => resolve({ text: 'Approved', stopReason: 'end_turn' }))
              .catch(reject);
          }
        }),
    );

    const sErr = host.createSession({ title: 'Failing Task' });
    const sWait = host.createSession({ title: 'Question Task' });
    const sRun = host.createSession({ title: 'Running Task' });

    await host.submitInput(sErr.id, 'fail-me');
    await host.submitInput(sWait.id, 'ask-question');
    await host.submitInput(sRun.id, 'keep-running');

    // Fail sErr -> attention becomes error
    turnGates.get(sErr.id)!.reject(new Error('Build failed'));
    await new Promise((r) => setTimeout(r, 30));

    // Both error (sErr) and waiting_question (sWait) exist -> needs_you strictly wins!
    const snapBoth = host.getDesktopEventsSnapshot();
    const waitTask = snapBoth.tasks.find((t) => t.id === sWait.id);
    assert.equal(waitTask?.status, 'waiting_question');
    assert.equal(waitTask?.slot, 1);

    assert.equal(snapBoth.attention?.kind, 'needs_you');
    assert.equal(snapBoth.attention?.taskId, sWait.id);
    assert.equal(snapBoth.attention?.pendingItems.length, 2);
    assert.ok(snapBoth.attention?.pendingItems.some((i) => i.kind === 'needs_you' && i.taskId === sWait.id));
    assert.ok(snapBoth.attention?.pendingItems.some((i) => i.kind === 'error' && i.taskId === sErr.id));

    // Resolve question -> attention falls back to error from sErr
    const pendingReqId = host.getSession(sWait.id)?.pendingQuestion?.requestId;
    assert.ok(pendingReqId);
    await host.answerQuestion(sWait.id, {
      requestId: pendingReqId,
      action: 'answered',
      answers: { choice: 'yes' },
    });
    await new Promise((r) => setTimeout(r, 30));

    const snapErrorOnly = host.getDesktopEventsSnapshot();
    assert.equal(snapErrorOnly.attention?.kind, 'error');
    assert.equal(snapErrorOnly.attention?.taskId, sErr.id);

    // syncArbiterAttention with HUMAN_TAKEOVER while sRun is active -> emits needs_you (overriding error)
    host.syncArbiterAttention({
      state: 'HUMAN_TAKEOVER',
      epoch: 1,
      controllerClientId: 'hi0-fusion-shell',
      locked: true,
      takeover: { windowId: 'win_browser_1', kind: 'other', reason: 'User clicked window' },
    });
    const snapTakeover = host.getDesktopEventsSnapshot();
    assert.equal(snapTakeover.attention?.kind, 'needs_you');
    assert.equal(snapTakeover.attention?.taskId, sRun.id);
    assert.equal(snapTakeover.attention?.windowId, 'win_browser_1');
    assert.equal(snapTakeover.attention?.pendingItems.length, 2);

    // Idle yield (idleYielded: true) or handback clears humanYieldAttention
    host.syncArbiterAttention({
      state: 'HUMAN_TAKEOVER',
      epoch: 2,
      controllerClientId: 'hi0-fusion-shell',
      locked: false,
      idleYielded: true,
      takeover: null,
    });
    assert.equal(host.getDesktopEventsSnapshot().attention?.kind, 'error');

    // AWAITING_HUMAN also sets needs_you; handback to AGENT_CONTROL clears it
    host.syncArbiterAttention({
      state: 'AWAITING_HUMAN',
      epoch: 2,
      controllerClientId: null,
      locked: true,
      takeover: { windowId: 'win_login', kind: 'login', reason: 'Please sign in' },
    });
    assert.equal(host.getDesktopEventsSnapshot().attention?.kind, 'needs_you');
    assert.equal(host.getDesktopEventsSnapshot().attention?.windowId, 'win_login');

    host.syncArbiterAttention({
      state: 'AGENT_CONTROL',
      epoch: 3,
      controllerClientId: null,
      locked: false,
      takeover: null,
    });
    assert.equal(host.getDesktopEventsSnapshot().attention?.kind, 'error');

    // setDesktopVoiceState updates mode, phase, and caption
    host.setDesktopVoiceState({
      mode: 'narration_guard',
      caption: 'Recording narration',
    });
    const snapVoice = host.getDesktopEventsSnapshot();
    assert.equal(snapVoice.voice.mode, 'narration_guard');
    assert.equal(snapVoice.voice.phase, 'narration_guard');
    assert.equal(snapVoice.voice.caption, 'Recording narration');

    // notifyDeliverableUpdated updates deliverableUpdated and attaches deliverableUrl to latest active task
    host.notifyDeliverableUpdated({
      path: '/workspace/out/fps.html',
      relPath: 'out/fps.html',
      previewUrl: 'http://127.0.0.1:1109/preview/out/fps.html',
      title: '3D FPS Arena',
      updatedAt: 123_456,
    });
    const snapDeliv = host.getDesktopEventsSnapshot();
    assert.equal(snapDeliv.deliverableUpdated?.title, '3D FPS Arena');
    assert.equal(
      snapDeliv.tasks.find((t) => t.id === sRun.id)?.deliverableUrl,
      'http://127.0.0.1:1109/preview/out/fps.html',
    );

    // syncArbiterAttention does NOT trigger needs_you when no tasks are active
    turnGates.get(sRun.id)!.resolve({ text: 'Done', stopReason: 'end_turn' });
    await new Promise((r) => setTimeout(r, 30));
    host.syncArbiterAttention({
      state: 'HUMAN_TAKEOVER',
      epoch: 4,
      controllerClientId: 'hi0-fusion-shell',
      locked: true,
      takeover: null,
    });
    assert.equal(host.getDesktopEventsSnapshot().attention?.kind, 'error');
  });

  it('streams full DesktopEventsPayload over GET /api/managed/desktop/events and returns HTTP 429 on 4th concurrent session via REST', async () => {
    const baseDataDir = makeTempDir('routes-data');
    const workspaceDir = makeTempDir('routes-ws');
    const turnGates = new Map<string, () => void>();

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
      managedAgentHooks: {
        turnExecutor: (ctx) =>
          new Promise((resolve, reject) => {
            ctx.signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
            turnGates.set(ctx.sessionId, () => resolve({ text: 'Finished', stopReason: 'end_turn' }));
          }),
        sidecarExecutor: async (ctx) => ({ answer: `AskOK:${ctx.question}` }),
      },
    });
    closers.push(() => hub.close());

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    const sse = await openDesktopSseReader(`${hub.url}/api/managed/desktop/events`, {
      'X-Hi0-Session-Token': hub.sessionToken,
    });
    closers.push(async () => sse.destroy());
    assert.equal(sse.statusCode, 200);
    assert.match(sse.contentType, /text\/event-stream/);

    // Initial connect frame contains full DesktopEventsPayload structure
    const initial = await sse.waitForPayload((p) => p.type === 'desktop.updated');
    assert.equal(initial.type, 'desktop.updated');
    assert.ok(initial.state && typeof initial.state === 'object');
    assert.deepEqual(initial.tasks, []);
    assert.equal(initial.attention, null);
    assert.deepEqual(initial.voice, { mode: 'normal', phase: 'idle' });
    assert.equal(initial.deliverableUpdated, null);

    // Start 3 concurrent tasks via HTTP POST /api/managed/sessions
    const createdIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const r = await fetch(`${hub.url}/api/managed/sessions`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ prompt: { text: `Concurrent HTTP task ${i + 1}` } }),
      });
      assert.equal(r.status, 201);
      const j = (await r.json()) as { session: { id: string } };
      createdIds.push(j.session.id);
    }

    const sseThreeTasks = await sse.waitForPayload(
      (p) => p.tasks.filter((t) => t.status === 'running').length === 3,
    );
    assert.deepEqual(
      sseThreeTasks.tasks.map((t) => t.slot),
      [0, 1, 2],
    );

    // 4th task via POST /api/managed/sessions returns 429 MAX_CONCURRENT_TASKS_REACHED
    const fourthCreate = await fetch(`${hub.url}/api/managed/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ prompt: { text: 'Task 4 should 429' } }),
    });
    assert.equal(fourthCreate.status, 429);
    const fourthCreateJson = (await fourthCreate.json()) as {
      ok: boolean;
      error: string;
      code: string;
      maxConcurrentTasks: number;
    };
    assert.equal(fourthCreateJson.ok, false);
    assert.equal(fourthCreateJson.code, 'MAX_CONCURRENT_TASKS_REACHED');
    assert.equal(fourthCreateJson.maxConcurrentTasks, 3);
    assert.ok(fourthCreateJson.error.length > 0);
    assert.equal(
      hub.managedAgentHost.listSessions().sessions.length,
      3,
      '429 rejection on POST /api/managed/sessions must not leave an orphan idle session',
    );

    // Create an idle 4th session, then try POST /api/managed/sessions/:id/prompt -> 429
    const idle4Res = await fetch(`${hub.url}/api/managed/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Idle 4' }),
    });
    assert.equal(idle4Res.status, 201);
    const idle4Json = (await idle4Res.json()) as { session: { id: string } };

    const fourthPromptRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(idle4Json.session.id)}/prompt`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'Blocked on /prompt too' }),
      },
    );
    assert.equal(fourthPromptRes.status, 429);
    const fourthPromptJson = (await fourthPromptRes.json()) as {
      code: string;
      maxConcurrentTasks: number;
    };
    assert.equal(fourthPromptJson.code, 'MAX_CONCURRENT_TASKS_REACHED');
    assert.equal(fourthPromptJson.maxConcurrentTasks, 3);

    // Steer and Ask routes remain exempt when 3/3 are running
    const steerHttpRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(createdIds[0]!)}/steer`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'Steer active session 0' }),
      },
    );
    assert.equal(steerHttpRes.status, 200);

    const askHttpRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(idle4Json.session.id)}/ask`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'Sidecar ask is exempt' }),
      },
    );
    assert.equal(askHttpRes.status, 200);

    // Trigger voice, arbiter attention, and deliverable SSE updates
    hub.managedAgentHost.setDesktopVoiceState({
      mode: 'narration_guard',
      phase: 'narration_guard',
      caption: 'Paused for narration',
    });
    await sse.waitForPayload(
      (p) => p.voice.mode === 'narration_guard' && p.voice.caption === 'Paused for narration',
    );

    hub.managedAgentHost.syncArbiterAttention({
      state: 'HUMAN_TAKEOVER',
      epoch: 1,
      controllerClientId: 'hi0-fusion-shell',
      locked: true,
      takeover: { windowId: 'win_sse', kind: 'other', reason: 'Human takeover active' },
    });
    const attentionPayload = await sse.waitForPayload(
      (p) => p.attention?.kind === 'needs_you' && p.attention.windowId === 'win_sse',
    );
    assert.equal(attentionPayload.attention?.reason, 'Human takeover active');

    hub.managedAgentHost.notifyDeliverableUpdated({
      path: '/workspace/out/demo.html',
      relPath: 'out/demo.html',
      previewUrl: 'http://127.0.0.1:1109/preview/out/demo.html',
      title: 'Demo Output',
      updatedAt: Date.now(),
    });
    const deliverablePayload = await sse.waitForPayload(
      (p) => p.deliverableUpdated?.title === 'Demo Output',
    );
    assert.equal(
      deliverablePayload.deliverableUpdated?.previewUrl,
      'http://127.0.0.1:1109/preview/out/demo.html',
    );

    // Finish all turns cleanly
    for (const finish of turnGates.values()) finish();

    // Wait for worker slots to free, then verify external UI synthesis task reporting uses the same slot pool
    await sse.waitForPayload((p) => p.tasks.every((t) => t.status !== 'running'));
    const uiSlot = hub.managedAgentHost.reportBackgroundTaskProgress?.({
      taskId: 'iui_fps_demo',
      title: '写实 3D 第一人称射击游戏',
      status: 'running',
      progress: 0.15,
      caption: '正在构建交互应用…',
    });
    assert.equal(uiSlot, 0);
    const uiRunningPayload = await sse.waitForPayload((p) =>
      p.tasks.some((t) => t.id === 'iui_fps_demo' && t.status === 'running' && t.slot === 0),
    );
    assert.equal(
      uiRunningPayload.tasks.find((t) => t.id === 'iui_fps_demo')?.colorHex,
      '#4FD1D9',
    );
    hub.managedAgentHost.reportBackgroundTaskProgress?.({
      taskId: 'iui_fps_demo',
      title: '写实 3D 第一人称射击游戏',
      status: 'done',
      progress: 1,
      caption: '已完成并可打开',
      deliverableUrl: 'http://127.0.0.1:1109/preview/out/iui_fps_demo.html',
    });
    const uiDonePayload = await sse.waitForPayload((p) =>
      p.tasks.some(
        (t) =>
          t.id === 'iui_fps_demo' &&
          t.status === 'done' &&
          t.deliverableUrl === 'http://127.0.0.1:1109/preview/out/iui_fps_demo.html',
      ),
    );
    assert.equal(
      uiDonePayload.tasks.filter((t) => t.status === 'running').length,
      0,
    );
  });
});

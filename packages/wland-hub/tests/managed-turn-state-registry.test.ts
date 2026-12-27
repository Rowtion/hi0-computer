import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ManagedFxDriver, openManagedSqliteDb } from '@hi0/managed-agent';
import type { ManagedMessage, ManagedSessionStatus, ManagedToolScreenshot } from '@hi0/protocol';
import { createDurableManagedAgentBackend } from '../src/managed-agent-durable-backend.js';
import { ManagedTurnStateRegistry } from '../src/managed-turn-state-registry.js';
import { ManagedTaskScheduler, type ManagedTaskSchedulerBackend } from '../src/task-scheduler.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-turn-registry-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function makeUserMessage(id: string, sessionId: string, text = 'hello'): ManagedMessage {
  return {
    id,
    sessionId,
    role: 'user',
    text,
    createdAt: Date.now(),
  };
}

function makeScreenshot(id: string): ManagedToolScreenshot {
  return {
    id,
    filename: `${id}.png`,
    mimeType: 'image/png',
    bytes: 64,
    capturedAt: Date.now(),
  };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) {
      await Promise.resolve(fn()).catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('ManagedTurnStateRegistry', () => {
  it('releases all session-scoped state atomically without evicting other active sessions', () => {
    const registry = new ManagedTurnStateRegistry();

    registry.beginSessionTurn('s1');
    registry.startTurn('s1', 't1', { assistantMsgId: 'asst_t1', provider: 'openai', model: 'gpt-4o-mini' });
    registry.stageScreenshots('s1', 'call_s1_a', [makeScreenshot('shot_s1_a')]);
    registry.stageScreenshots('s1', 'call_s1_b', [makeScreenshot('shot_s1_b')]);
    registry.rememberUserMessage('s1', 'msg_s1', makeUserMessage('msg_s1', 's1'));

    registry.beginSessionTurn('s2');
    registry.startTurn('s2', 't2', { assistantMsgId: 'asst_t2', provider: 'openai', model: 'gpt-4o-mini' });
    registry.stageScreenshots('s2', 'call_s2', [makeScreenshot('shot_s2')]);
    registry.rememberUserMessage('s2', 'msg_s2', makeUserMessage('msg_s2', 's2'));

    assert.equal(registry.hasActiveTurn(), true);
    assert.equal(registry.getRunningSessionId(), 's1');

    const released1 = registry.releaseSession('s1');
    assert.deepEqual(released1, { wasActive: true, hasRemainingActiveTurns: true });
    assert.equal(registry.hasActiveTurn(), true);
    assert.equal(registry.getRunningSessionId(), 's2');
    assert.equal(registry.getInflightTurn('t1'), undefined);
    assert.ok(registry.getInflightTurn('t2'));
    assert.equal(registry.takeScreenshots('s1', 'call_s1_a'), undefined);
    assert.equal(registry.consumeUserMessage('msg_s1'), undefined);
    assert.deepEqual(registry.getStats(), {
      activeTurnIds: 1,
      activeTurnSessions: 1,
      inflightTurns: 1,
      pendingScreenshotsByCallId: 1,
      persistedUserMessages: 1,
      queuedTaskImagesById: 0,
    });

    // Releasing an already-released session reports wasActive: false
    const releasedAgain = registry.releaseSession('s1');
    assert.deepEqual(releasedAgain, { wasActive: false, hasRemainingActiveTurns: true });

    // Releasing s2 clears the remaining active turn state
    const released2 = registry.releaseSession('s2');
    assert.deepEqual(released2, { wasActive: true, hasRemainingActiveTurns: false });
    assert.equal(registry.hasActiveTurn(), false);
    assert.equal(registry.getRunningSessionId(), null);
    assert.deepEqual(registry.getStats(), {
      activeTurnIds: 0,
      activeTurnSessions: 0,
      inflightTurns: 0,
      pendingScreenshotsByCallId: 0,
      persistedUserMessages: 0,
      queuedTaskImagesById: 0,
    });
  });

  it('enforces bounded FIFO caps on staged screenshots and queued task images', () => {
    const registry = new ManagedTurnStateRegistry({
      maxPendingScreenshots: 2,
      maxQueuedTaskImages: 2,
    });

    registry.stageScreenshots('s1', 'call_1', [makeScreenshot('shot_1')]);
    registry.stageScreenshots('s1', 'call_2', [makeScreenshot('shot_2')]);
    registry.stageScreenshots('s2', 'call_3', [makeScreenshot('shot_3')]);

    assert.equal(registry.getStats().pendingScreenshotsByCallId, 2);
    assert.equal(registry.takeScreenshots('s1', 'call_1'), undefined, 'oldest screenshot should be evicted');
    assert.equal(registry.takeScreenshots('s1', 'call_2')?.[0]?.id, 'shot_2');
    assert.equal(registry.takeScreenshots('s2', 'call_3')?.[0]?.id, 'shot_3');
    assert.equal(registry.getStats().pendingScreenshotsByCallId, 0);

    registry.stageQueuedTaskImages('task_1', [{ mimeType: 'image/png', data: 'aaa' }]);
    registry.stageQueuedTaskImages('task_2', [{ mimeType: 'image/png', data: 'bbb' }]);
    registry.stageQueuedTaskImages('task_3', [{ mimeType: 'image/png', data: 'ccc' }]);

    assert.equal(registry.getStats().queuedTaskImagesById, 2);
    assert.equal(registry.takeQueuedTaskImages('task_1'), undefined, 'oldest queued task image should be evicted');
    assert.equal(registry.takeQueuedTaskImages('task_2')?.[0]?.data, 'bbb');
    assert.equal(registry.takeQueuedTaskImages('task_3')?.[0]?.data, 'ccc');
    assert.equal(registry.getStats().queuedTaskImagesById, 0);
  });

  it('rolls back submission state and clears all collections on clearAll()', () => {
    const registry = new ManagedTurnStateRegistry();

    registry.beginSessionTurn('s1');
    registry.rememberUserMessage('s1', 'msg_1', makeUserMessage('msg_1', 's1'));
    registry.stageScreenshots('s1', 'call_1', [makeScreenshot('shot_1')]);
    registry.rollbackSubmission('s1', 'msg_1');

    assert.equal(registry.hasActiveTurn(), false);
    assert.deepEqual(registry.getStats(), {
      activeTurnIds: 0,
      activeTurnSessions: 0,
      inflightTurns: 0,
      pendingScreenshotsByCallId: 0,
      persistedUserMessages: 0,
      queuedTaskImagesById: 0,
    });

    // Populate every collection and verify clearAll() zeroes all of them
    registry.beginSessionTurn('s2');
    registry.startTurn('s2', 't2', { assistantMsgId: 'asst_t2' });
    registry.stageScreenshots('s2', 'call_2', [makeScreenshot('shot_2')]);
    registry.rememberUserMessage('s2', 'msg_2', makeUserMessage('msg_2', 's2'));
    registry.stageQueuedTaskImages('task_2', [{ mimeType: 'image/png', data: 'ddd' }]);

    registry.clearAll();
    assert.equal(registry.hasActiveTurn(), false);
    assert.equal(registry.getRunningSessionId(), null);
    assert.deepEqual(registry.getStats(), {
      activeTurnIds: 0,
      activeTurnSessions: 0,
      inflightTurns: 0,
      pendingScreenshotsByCallId: 0,
      persistedUserMessages: 0,
      queuedTaskImagesById: 0,
    });
  });
});

describe('createDurableManagedAgentBackend turn state lifecycle integration', () => {
  for (const staleStatus of ['running', 'waiting_question', 'waiting_human'] as ManagedSessionStatus[]) {
    it(`unblocks scheduler and clears turn state when cancelling a stale ${staleStatus} session`, async () => {
      const dataDir = makeTempDir(`stale-cancel-${staleStatus}`);
      const dbPath = join(dataDir, 'managed-agent.sqlite');
      const workspaceDir = makeTempDir(`stale-cancel-ws-${staleStatus}`);
      const registry = new ManagedTurnStateRegistry();
      const finishedEvents: Array<{ sessionId: string; hasRemainingActiveTurns: boolean }> = [];

      const backend = createDurableManagedAgentBackend(
        {
          tools: [],
          baseDataDir: dataDir,
          getSpaceDir: () => workspaceDir,
          onTurnStarted: () => {},
          onTurnFinished: (info) => {
            finishedEvents.push(info);
          },
        },
        { dbPath, turnStateRegistry: registry },
      );
      closers.push(() => backend.close());

      await backend.updateProviderConfig({
        activeProvider: 'openai',
        model: 'gpt-4o-mini',
        apiKey: 'sk-test-stale-cancel-0001',
      });

      const staleSession = backend.createSession({ title: `Stale ${staleStatus}` });
      const queuedSession = backend.createSession({ title: 'Queued Session' });

      // Persist stale status in SQLite while fxDriver has no live run for staleSession
      const sideDb = openManagedSqliteDb(dbPath);
      closers.push(() => sideDb.close());
      sideDb
        .prepare('UPDATE managed_sessions SET status = ? WHERE id = ?')
        .run(staleStatus, staleSession.id);

      // Simulate orphaned in-memory turn state for staleSession
      registry.beginSessionTurn(staleSession.id);
      registry.startTurn(staleSession.id, 'turn_stale_1', { assistantMsgId: 'asst_stale_1' });
      registry.stageScreenshots(staleSession.id, 'call_stale_1', [makeScreenshot('shot_stale_1')]);
      registry.rememberUserMessage(
        staleSession.id,
        'msg_stale_1',
        makeUserMessage('msg_stale_1', staleSession.id),
      );

      assert.equal(backend.hasActiveTurn!(), true);

      const dispatched: string[] = [];
      const scheduler = new ManagedTaskScheduler({
        backend: {
          ...(backend as unknown as ManagedTaskSchedulerBackend),
          startQueuedTaskTurn: async (sid, prompt) => {
            dispatched.push(`${sid}:${prompt}`);
            scheduler.onTurnFinished({ sessionId: sid, hasRemainingActiveTurns: false });
          },
        },
        isHumanLocked: () => false,
        acquireAgentControlIfUnlocked: () => true,
        tickIntervalMs: 60_000,
        maxConcurrentTaskDesktops: 1,
      });
      closers.push(() => scheduler.close());

      const task = backend.enqueueTask!({
        sessionId: queuedSession.id,
        prompt: 'Dispatch after stale cancel',
        priority: 'URGENT',
      });

      // While stale session is active in registry, scheduler must skip dispatch
      await scheduler.tick();
      assert.deepEqual(dispatched, []);

      // Cancel stale session (fxDriver.cancelSession returns false)
      const cancelled = await backend.cancelSession(staleSession.id);
      assert.equal(cancelled?.status, 'cancelled');
      assert.equal(backend.hasActiveTurn!(), false);
      assert.equal(backend.getRunningSessionId!(), null);
      assert.deepEqual(registry.getStats(), {
        activeTurnIds: 0,
        activeTurnSessions: 0,
        inflightTurns: 0,
        pendingScreenshotsByCallId: 0,
        persistedUserMessages: 0,
        queuedTaskImagesById: 0,
      });
      assert.deepEqual(finishedEvents, [
        { sessionId: staleSession.id, hasRemainingActiveTurns: false },
      ]);

      // Scheduler now dispatches the queued task on the next tick
      await scheduler.tick();
      assert.deepEqual(dispatched, [`${queuedSession.id}:Dispatch after stale cancel`]);
      assert.equal(backend.getQueuedTask!(task.id)?.status, 'completed');
    });
  }

  it('clears staged screenshots and turn accumulators on turn.completed and turn.failed', async () => {
    const dataDir = makeTempDir('turn-end-cleanup');
    const dbPath = join(dataDir, 'managed-agent.sqlite');
    const workspaceDir = makeTempDir('turn-end-ws');
    const registry = new ManagedTurnStateRegistry();

    const mockFetch: typeof fetch = async () => {
      const sse = [
        'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"Done."},"finish_reason":null}]}',
        '',
        'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
        '',
        'data: [DONE]',
        '',
      ].join('\n');
      return new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    };

    const backend = createDurableManagedAgentBackend(
      {
        tools: [],
        baseDataDir: dataDir,
        getSpaceDir: () => workspaceDir,
        onTurnStarted: () => {},
        onTurnFinished: () => {},
      },
      { dbPath, fetchImpl: mockFetch, turnStateRegistry: registry },
    );
    closers.push(() => backend.close());

    await backend.updateProviderConfig({
      activeProvider: 'openai',
      model: 'gpt-4o-mini',
      apiKey: 'sk-test-turn-end-0001',
    });

    const completeSession = backend.createSession({ title: 'Turn Completed Cleanup' });
    const failSession = backend.createSession({ title: 'Turn Failed Cleanup' });
    const observedEvents: Array<{ type: string; sessionId: string }> = [];
    const unsubscribe = backend.subscribeEvents((event) => {
      observedEvents.push({ type: event.type, sessionId: event.sessionId });
    });
    closers.push(() => unsubscribe());

    // 1. turn.completed clears unattached staged screenshots and turn state
    registry.stageScreenshots(completeSession.id, 'call_unattached_complete', [
      makeScreenshot('shot_unattached_complete'),
    ]);
    await backend.submitInput(completeSession.id, 'Complete cleanly');
    await waitForCondition(
      () =>
        observedEvents.some(
          (e) => e.sessionId === completeSession.id && e.type === 'turn.completed',
        ),
      5_000,
      'turn.completed event',
    );
    assert.deepEqual(registry.getStats(), {
      activeTurnIds: 0,
      activeTurnSessions: 0,
      inflightTurns: 0,
      pendingScreenshotsByCallId: 0,
      persistedUserMessages: 0,
      queuedTaskImagesById: 0,
    });

    // 2. turn.failed clears unattached staged screenshots and turn state
    await backend.updateProviderConfig({
      activeProvider: 'openai',
      clearApiKey: true,
    });
    registry.stageScreenshots(failSession.id, 'call_unattached_fail', [
      makeScreenshot('shot_unattached_fail'),
    ]);
    await backend.submitInput(failSession.id, 'Trigger turn.failed');
    await waitForCondition(
      () =>
        observedEvents.some((e) => e.sessionId === failSession.id && e.type === 'turn.failed'),
      5_000,
      'turn.failed event',
    );
    assert.deepEqual(registry.getStats(), {
      activeTurnIds: 0,
      activeTurnSessions: 0,
      inflightTurns: 0,
      pendingScreenshotsByCallId: 0,
      persistedUserMessages: 0,
      queuedTaskImagesById: 0,
    });
  });

  it('rolls back activeTurnSessions and persistedUserMessages when fxDriver.submitInput throws and cleans up on completion rejection, deleteSession, and close', async () => {
    const dataDir = makeTempDir('rollback-and-close');
    const dbPath = join(dataDir, 'managed-agent.sqlite');
    const workspaceDir = makeTempDir('rollback-and-close-ws');
    const registry = new ManagedTurnStateRegistry();
    const finishedEvents: Array<{ sessionId: string; hasRemainingActiveTurns: boolean }> = [];

    const backend = createDurableManagedAgentBackend(
      {
        tools: [],
        baseDataDir: dataDir,
        getSpaceDir: () => workspaceDir,
        onTurnStarted: () => {},
        onTurnFinished: (info) => {
          finishedEvents.push(info);
        },
      },
      { dbPath, turnStateRegistry: registry },
    );
    closers.push(() => backend.close());

    await backend.updateProviderConfig({
      activeProvider: 'openai',
      model: 'gpt-4o-mini',
      apiKey: 'sk-test-rollback-0001',
    });

    const s1 = backend.createSession({ title: 'Submit Throw Session' });
    const s2 = backend.createSession({ title: 'Delete Session' });
    const s3 = backend.createSession({ title: 'Other Active Session' });

    const originalSubmitInput = ManagedFxDriver.prototype.submitInput;
    try {
      // 1. Throwing from fxDriver.submitInput inside submitInput rolls back activeTurnSessions + persistedUserMessages
      ManagedFxDriver.prototype.submitInput = async () => {
        throw new Error('simulated driver submitInput failure');
      };

      await assert.rejects(
        () => backend.submitInput(s1.id, 'Will fail on submit'),
        /simulated driver submitInput failure/,
      );
      assert.equal(backend.hasActiveTurn!(), false);
      assert.deepEqual(registry.getStats(), {
        activeTurnIds: 0,
        activeTurnSessions: 0,
        inflightTurns: 0,
        pendingScreenshotsByCallId: 0,
        persistedUserMessages: 0,
        queuedTaskImagesById: 0,
      });

      // 2. Rejected submitted.completion promise clears pendingScreenshots, activeTurnIds, activeTurnSessions, inflightTurns, persistedUserMessages
      ManagedFxDriver.prototype.submitInput = async (sessionId, _text, opts) => {
        const turnId = 'turn_rejected_1';
        registry.startTurn(sessionId, turnId, { assistantMsgId: `asst_${turnId}` });
        registry.stageScreenshots(sessionId, 'call_rejected_1', [makeScreenshot('shot_rejected_1')]);
        return {
          accepted: true,
          action: 'started',
          sessionId,
          turnId,
          messageId: opts?.messageId ?? 'msg_rejected_1',
          completion: Promise.reject(new Error('unexpected completion rejection')),
        };
      };

      await backend.submitInput(s1.id, 'Will reject completion');
      await waitForCondition(
        () => !backend.hasActiveTurn!() && finishedEvents.some((e) => e.sessionId === s1.id),
        2_000,
        'completion rejection cleanup',
      );
      assert.equal(backend.getSession(s1.id)?.status, 'error');
      assert.deepEqual(registry.getStats(), {
        activeTurnIds: 0,
        activeTurnSessions: 0,
        inflightTurns: 0,
        pendingScreenshotsByCallId: 0,
        persistedUserMessages: 0,
        queuedTaskImagesById: 0,
      });
    } finally {
      ManagedFxDriver.prototype.submitInput = originalSubmitInput;
    }

    // 3. deleteSession clears all turn state for s2 without evicting s3
    registry.startTurn(s2.id, 'turn_del_s2', { assistantMsgId: 'asst_del_s2' });
    registry.stageScreenshots(s2.id, 'call_del_s2', [makeScreenshot('shot_del_s2')]);
    registry.rememberUserMessage(s2.id, 'msg_del_s2', makeUserMessage('msg_del_s2', s2.id));

    registry.startTurn(s3.id, 'turn_keep_s3', { assistantMsgId: 'asst_keep_s3' });
    registry.stageScreenshots(s3.id, 'call_keep_s3', [makeScreenshot('shot_keep_s3')]);
    registry.rememberUserMessage(s3.id, 'msg_keep_s3', makeUserMessage('msg_keep_s3', s3.id));
    registry.stageQueuedTaskImages('task_keep', [{ mimeType: 'image/png', data: 'eee' }]);

    const deleted = await backend.deleteSession(s2.id);
    assert.equal(deleted, true);
    assert.deepEqual(finishedEvents.at(-1), {
      sessionId: s2.id,
      hasRemainingActiveTurns: true,
    });
    assert.deepEqual(registry.getStats(), {
      activeTurnIds: 1,
      activeTurnSessions: 1,
      inflightTurns: 1,
      pendingScreenshotsByCallId: 1,
      persistedUserMessages: 1,
      queuedTaskImagesById: 1,
    });

    // 4. close() clears every collection inside the registry to size zero
    await backend.close();
    assert.equal(backend.hasActiveTurn!(), false);
    assert.equal(backend.getRunningSessionId!(), null);
    assert.deepEqual(registry.getStats(), {
      activeTurnIds: 0,
      activeTurnSessions: 0,
      inflightTurns: 0,
      pendingScreenshotsByCallId: 0,
      persistedUserMessages: 0,
      queuedTaskImagesById: 0,
    });
  });
});

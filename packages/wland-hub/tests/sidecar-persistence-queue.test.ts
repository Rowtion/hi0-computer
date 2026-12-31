import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
  createDurableManagedAgentBackend,
  createSidecarPersistenceQueue,
} from '../src/managed-agent-durable-backend.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-sidecar-queue-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function flushEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function makeOpenAiSidecarFetch(answers: string[]): typeof fetch {
  let idx = 0;
  return async () => {
    const answer = answers[Math.min(idx, answers.length - 1)] ?? 'ok';
    idx += 1;
    const sse = [
      `data: {"id":"chatcmpl-sidecar-${idx}","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":${JSON.stringify(answer)}},"finish_reason":null}]}`,
      '',
      `data: {"id":"chatcmpl-sidecar-${idx}","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`,
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    return new Response(sse, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };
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

describe('sidecar persistence queue settled cleanup', () => {
  it('propagates task errors without emitting unhandledRejection and evicts the queue entry', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { queues, enqueue } = createSidecarPersistenceQueue(() => false);
      const expectedError = new Error('SQLITE_BUSY: database is locked');

      const first = enqueue('sess_1', () => {
        throw expectedError;
      });
      assert.equal(queues.size, 1);

      await assert.rejects(first, (err) => err === expectedError);
      await flushEventLoop();

      assert.deepEqual(unhandled, []);
      assert.equal(queues.size, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('runs subsequent tasks for the same session after a throw and avoids evicting newer entries', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { queues, enqueue } = createSidecarPersistenceQueue(() => false);
      const order: string[] = [];
      let queueEntryPresentDuringSecond = false;
      let secondEntryRef: Promise<void> | undefined;

      const first = enqueue('sess_concurrent', () => {
        order.push('first');
        throw new Error('SQLITE_IOERR: disk I/O error');
      });
      const firstEntryRef = queues.get('sess_concurrent');

      const second = enqueue('sess_concurrent', () => {
        order.push('second');
        queueEntryPresentDuringSecond =
          queues.has('sess_concurrent') &&
          queues.get('sess_concurrent') === secondEntryRef;
      });
      secondEntryRef = queues.get('sess_concurrent');

      assert.notEqual(firstEntryRef, secondEntryRef);
      assert.equal(queues.size, 1);

      await assert.rejects(first, /SQLITE_IOERR/);
      await second;
      await flushEventLoop();

      assert.deepEqual(order, ['first', 'second']);
      assert.equal(queueEntryPresentDuringSecond, true);
      assert.deepEqual(unhandled, []);
      assert.equal(queues.size, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('resolves and evicts tasks enqueued while storeClosed is true', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      let closed = true;
      const { queues, enqueue } = createSidecarPersistenceQueue(() => closed);
      let ran = false;

      const p = enqueue('sess_closed', () => {
        ran = true;
      });
      assert.equal(queues.size, 1);

      await p;
      await flushEventLoop();

      assert.equal(ran, false);
      assert.deepEqual(unhandled, []);
      assert.equal(queues.size, 0);
      closed = false;
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('allows Promise.allSettled drains to wait for active tasks to settle', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { queues, enqueue } = createSidecarPersistenceQueue(() => false);
      let ranSecond = false;

      const first = enqueue('sess_drain', () => {
        throw new Error('transient write failure');
      });
      const second = enqueue('sess_drain', () => {
        ranSecond = true;
      });

      // Attach rejection handler to caller's returned promise before draining
      const firstHandled = first.catch((err) => err);

      await Promise.allSettled(Array.from(queues.values()));
      assert.equal(ranSecond, true);

      const err = await firstHandled;
      assert.match((err as Error).message, /transient write failure/);
      await second;
      await flushEventLoop();

      assert.deepEqual(unhandled, []);
      assert.equal(queues.size, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('handles a SQLite write throw during duplexSidecar onCompleted without unhandledRejection and recovers on the next ask', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const dataDir = makeTempDir('data');
      const workspaceDir = makeTempDir('ws');
      const dbPath = join(dataDir, 'managed-agent.sqlite');

      const backend = createDurableManagedAgentBackend(
        {
          tools: [],
          baseDataDir: dataDir,
          getSpaceDir: () => workspaceDir,
          onTurnStarted: () => {},
          onTurnFinished: () => {},
        },
        {
          dbPath,
          fetchImpl: makeOpenAiSidecarFetch(['First sidecar answer', 'Second sidecar answer']),
        },
      );
      closers.push(() => backend.close());

      await backend.updateProviderConfig({
        activeProvider: 'openai',
        apiKey: 'sk-test-sidecar-queue-0000000001',
        model: 'gpt-4o-mini',
      });

      const session = backend.createSession({ title: 'Sidecar Persist Test' });

      // Inject a transient SQLite failure on managed_messages insert
      const triggerDb = new DatabaseSync(dbPath);
      closers.push(() => triggerDb.close());
      triggerDb.exec(`
        CREATE TRIGGER fail_sidecar_message_insert
        BEFORE INSERT ON managed_messages
        BEGIN
          SELECT RAISE(ABORT, 'simulated transient sqlite write failure');
        END;
      `);

      await assert.rejects(
        backend.askSession(session.id, 'First question?', { includeStageFrame: false }),
        /simulated transient sqlite write failure/,
      );
      await flushEventLoop();
      assert.deepEqual(unhandled, []);

      // Drop the transient failure trigger and verify the next ask persists cleanly
      triggerDb.exec('DROP TRIGGER fail_sidecar_message_insert;');

      const result = await backend.askSession(session.id, 'Second question?', {
        includeStageFrame: false,
      });
      await flushEventLoop();

      assert.equal(result.ok, true);
      assert.equal(result.answer, 'Second sidecar answer');
      assert.deepEqual(unhandled, []);

      const detail = backend.getSession(session.id);
      assert.ok(detail);
      assert.equal(
        detail.messages.some((m) => m.text === 'Second question?' && m.sidecar === true),
        true,
      );
      assert.equal(
        detail.messages.some((m) => m.text === 'Second sidecar answer' && m.sidecar === true),
        true,
      );
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

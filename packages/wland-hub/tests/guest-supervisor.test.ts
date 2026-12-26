import assert from 'node:assert/strict';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import {
  MAX_LINE_BUF_CHARS,
  PersistentGuestSupervisor,
  type GuestSupervisorExitTarget,
  type PersistentGuestSupervisorOptions,
  type PersistentGuestSupervisorStats,
} from '../src/guest-supervisor.js';
import type { StructuredEmitterErrorLog } from '../src/emitter-lifecycle.js';

class FakeStream extends EventEmitter {
  destroyed = false;
  writable = true;
  writes: string[] = [];
  ended = false;
  refCalls = 0;
  unrefCalls = 0;

  write(chunk: string): boolean {
    this.writes.push(chunk);
    return true;
  }

  end(): void {
    this.ended = true;
  }

  ref(): void {
    this.refCalls += 1;
  }

  unref(): void {
    this.unrefCalls += 1;
  }
}

class FakeChildProcess extends EventEmitter {
  pid: number;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdin = new FakeStream();
  stdout = new FakeStream();
  stderr = new FakeStream();
  refCalls = 0;
  unrefCalls = 0;
  killSignals: Array<NodeJS.Signals | number | undefined> = [];

  constructor(pid = 424242) {
    super();
    this.pid = pid;
  }

  ref(): this {
    this.refCalls += 1;
    return this;
  }

  unref(): this {
    this.unrefCalls += 1;
    return this;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killSignals.push(signal);
    return true;
  }
}

class FakeDetachedTaskkillChild extends EventEmitter {
  callOrder: string[] = [];

  override once(event: string | symbol, listener: (...args: unknown[]) => void): this {
    if (event === 'error') this.callOrder.push('once:error');
    return super.once(event, listener);
  }

  unref(): this {
    this.callOrder.push('unref');
    return this;
  }
}

class FakeExitTarget extends EventEmitter implements GuestSupervisorExitTarget {
  exitListenerCount = 0;

  override once(event: 'exit', listener: () => void): this {
    if (event === 'exit') this.exitListenerCount += 1;
    return super.once(event, listener);
  }
}

function makeErrnoError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

test('PersistentGuestSupervisor uses spawnDetachedSafely for Windows taskkill teardown and handles async ENOENT/EACCES safely', async () => {
  const supervisorChild = new FakeChildProcess(5150);
  const taskkillChild = new FakeDetachedTaskkillChild();
  const spawnCalls: Array<{ command: string; args: readonly string[] }> = [];
  const logs: string[] = [];

  const mockSpawn = ((command: string, args: readonly string[], _opts: SpawnOptions) => {
    spawnCalls.push({ command, args: [...args] });
    if (command === 'taskkill') {
      return taskkillChild as unknown as ChildProcess;
    }
    return supervisorChild as unknown as ChildProcess;
  }) as typeof import('node:child_process').spawn;

  const opts: PersistentGuestSupervisorOptions = {
    name: 'Test supervisor',
    subsystem: 'shell-dispatcher',
    readyPrefix: '__READY__ ',
    idleTimeoutMs: 60_000,
    bootTimeoutMs: 5_000,
    buildSpawnSpec: () => ({ command: 'python3', args: ['-u', '-c', 'pass'], env: {} }),
    createInitPayload: () => ({ type: 'init' }),
    hasActiveRuns: () => false,
    onFramedLine: () => {},
    spawnFn: mockSpawn,
    platform: 'win32',
    logger: (line) => logs.push(line),
    exitTarget: new FakeExitTarget(),
  };

  const supervisor = new PersistentGuestSupervisor(opts);
  const readyPromise = supervisor.ensureReady();
  supervisorChild.stdout.emit('data', Buffer.from('__READY__ {"ok":true}\n', 'utf8'));
  await readyPromise;

  const statsBeforeClose: PersistentGuestSupervisorStats = supervisor.stats();
  assert.deepEqual(statsBeforeClose, { spawns: 1, alive: true });

  supervisor.close();

  // Shutdown frame written and stdin closed immediately
  assert.equal(supervisorChild.stdin.writes.includes(`${JSON.stringify({ type: 'shutdown' })}\n`), true);
  assert.equal(supervisorChild.stdin.ended, true);

  // Wait past the 150ms taskkill timer
  await new Promise((resolve) => setTimeout(resolve, 220));

  const taskkillCall = spawnCalls.find((c) => c.command === 'taskkill');
  assert.ok(taskkillCall, 'Expected Windows teardown to invoke taskkill');
  assert.deepEqual(taskkillCall.args, ['/PID', '5150', '/T', '/F']);
  assert.deepEqual(
    taskkillChild.callOrder,
    ['once:error', 'unref'],
    'spawnDetachedSafely must attach error listener before calling unref()',
  );

  // Emitting ENOENT on taskkill must log structured diagnostics and not crash
  taskkillChild.emit('error', makeErrnoError('ENOENT', 'spawn taskkill ENOENT'));
  assert.equal(logs.length, 1);
  const parsed = JSON.parse(logs[0].slice('[hi0-hub][emitter-error] '.length)) as StructuredEmitterErrorLog;
  assert.equal(parsed.subsystem, 'shell-dispatcher');
  assert.equal(parsed.operation, 'terminate-child-taskkill');
  assert.equal(parsed.detail, 'pid=5150');
  assert.equal(parsed.code, 'ENOENT');
});

test('PersistentGuestSupervisor balances child and stdio refs based on active runs', async () => {
  const supervisorChild = new FakeChildProcess(6161);
  let activeRuns = 0;

  const mockSpawn = ((_cmd: string, _args: readonly string[], _opts: SpawnOptions) =>
    supervisorChild as unknown as ChildProcess) as typeof import('node:child_process').spawn;

  const supervisor = new PersistentGuestSupervisor({
    name: 'Ref test supervisor',
    subsystem: 'code-mode-bridge',
    readyPrefix: '__READY__ ',
    idleTimeoutMs: 60_000,
    buildSpawnSpec: () => ({ command: 'python3', args: ['-u', '-c', 'pass'], env: {} }),
    createInitPayload: () => ({ type: 'init' }),
    hasActiveRuns: () => activeRuns > 0,
    onFramedLine: () => {},
    spawnFn: mockSpawn,
    exitTarget: new FakeExitTarget(),
  });

  try {
    const readyPromise = supervisor.ensureReady();
    // During startup handshake -> ref child + stdio handles so event loop waits for ready frame
    assert.equal(supervisorChild.refCalls, 1);
    assert.equal(supervisorChild.stdin.refCalls, 1);
    assert.equal(supervisorChild.stdout.refCalls, 1);
    assert.equal(supervisorChild.stderr.refCalls, 1);
    assert.equal(supervisorChild.unrefCalls, 0);

    supervisorChild.stdout.emit('data', Buffer.from('__READY__ {"ok":true}\n', 'utf8'));
    await readyPromise;

    // Ready with no active runs -> unref child + all three stdio handles
    assert.equal(supervisorChild.unrefCalls, 1);
    assert.equal(supervisorChild.stdin.unrefCalls, 1);
    assert.equal(supervisorChild.stdout.unrefCalls, 1);
    assert.equal(supervisorChild.stderr.unrefCalls, 1);

    // Run starts -> ref child + stdio handles
    activeRuns = 1;
    supervisor.syncChildRef();
    assert.equal(supervisorChild.refCalls, 2);
    assert.equal(supervisorChild.stdin.refCalls, 2);
    assert.equal(supervisorChild.stdout.refCalls, 2);
    assert.equal(supervisorChild.stderr.refCalls, 2);

    // Run ends -> scheduleIdleReap unrefs child + stdio handles again
    activeRuns = 0;
    supervisor.scheduleIdleReap();
    assert.equal(supervisorChild.unrefCalls, 2);
    assert.equal(supervisorChild.stdin.unrefCalls, 2);
    assert.equal(supervisorChild.stdout.unrefCalls, 2);
    assert.equal(supervisorChild.stderr.unrefCalls, 2);
  } finally {
    supervisor.close();
  }
});

test('PersistentGuestSupervisor registers active instances in shared exit cleanup hook and removes them on teardown', async () => {
  const fakeExitTarget = new FakeExitTarget();
  const child1 = new FakeChildProcess(7001);
  const child2 = new FakeChildProcess(7002);
  let spawnIdx = 0;

  const mockSpawn = ((_cmd: string, _args: readonly string[], _opts: SpawnOptions) => {
    spawnIdx += 1;
    return (spawnIdx === 1 ? child1 : child2) as unknown as ChildProcess;
  }) as typeof import('node:child_process').spawn;

  const teardownReasons: string[] = [];

  const makeSupervisor = (name: string) =>
    new PersistentGuestSupervisor({
      name,
      subsystem: 'test-supervisor',
      readyPrefix: '__READY__ ',
      idleTimeoutMs: 60_000,
      buildSpawnSpec: () => ({ command: 'python3', args: ['-u', '-c', 'pass'], env: {} }),
      createInitPayload: () => ({ type: 'init' }),
      hasActiveRuns: () => false,
      onFramedLine: () => {},
      onTeardown: (reason) => teardownReasons.push(`${name}:${reason}`),
      spawnFn: mockSpawn,
      exitTarget: fakeExitTarget,
    });

  const sup1 = makeSupervisor('Sup1');
  const sup2 = makeSupervisor('Sup2');

  const r1 = sup1.ensureReady();
  child1.stdout.emit('data', Buffer.from('__READY__ {}\n', 'utf8'));
  await r1;

  const r2 = sup2.ensureReady();
  child2.stdout.emit('data', Buffer.from('__READY__ {}\n', 'utf8'));
  await r2;

  // Shared exit hook is registered only once for the target
  assert.equal(fakeExitTarget.exitListenerCount, 1);

  // Closing sup1 removes it from the active set before process exit
  sup1.close();
  assert.equal(sup1.stats().alive, false);
  assert.deepEqual(teardownReasons, ['Sup1:Sup1 closed']);

  // Process exit closes remaining live sup2 without re-closing sup1
  fakeExitTarget.emit('exit');
  assert.equal(sup2.stats().alive, false);
  assert.deepEqual(teardownReasons, ['Sup1:Sup1 closed', 'Sup2:Sup2 closed']);
  assert.equal(child2.stdin.ended, true);
});

test('PersistentGuestSupervisor discards >4 MiB oversized lines in constant memory, delivers 2048-char head sample, and preserves subsequent frames', async () => {
  const supervisorChild = new FakeChildProcess(8080);
  const framedLines: string[] = [];
  const oversizedSamples: string[] = [];

  const mockSpawn = ((_cmd: string, _args: readonly string[], _opts: SpawnOptions) =>
    supervisorChild as unknown as ChildProcess) as typeof import('node:child_process').spawn;

  const supervisor = new PersistentGuestSupervisor({
    name: 'Framing test supervisor',
    subsystem: 'code-mode-bridge',
    readyPrefix: '__READY__ ',
    idleTimeoutMs: 60_000,
    buildSpawnSpec: () => ({ command: 'python3', args: ['-u', '-c', 'pass'], env: {} }),
    createInitPayload: () => ({ type: 'init' }),
    hasActiveRuns: () => false,
    onFramedLine: (line) => framedLines.push(line),
    onOversizedLine: (sample) => oversizedSamples.push(sample),
    spawnFn: mockSpawn,
    exitTarget: new FakeExitTarget(),
  });

  try {
    const readyPromise = supervisor.ensureReady();
    supervisorChild.stdout.emit('data', Buffer.from('__READY__ {"ok":true}\n', 'utf8'));
    await readyPromise;

    // Case 1: Oversized line spanning multiple chunks without newline until the end
    const prefix1 = '__RPC__ {"id":"req_1","runId":"cm_1","blob":"';
    const chunkA = prefix1 + 'a'.repeat(MAX_LINE_BUF_CHARS);
    const chunkB = 'b'.repeat(65_536); // interior chunk discarded in O(1) memory
    const chunkC = 'c'.repeat(1024) + '"}\n__OUT__ {"ok":1}\n';

    supervisorChild.stdout.emit('data', Buffer.from(chunkA, 'utf8'));
    supervisorChild.stdout.emit('data', Buffer.from(chunkB, 'utf8'));
    supervisorChild.stdout.emit('data', Buffer.from(chunkC, 'utf8'));

    assert.equal(oversizedSamples.length, 1);
    assert.equal(oversizedSamples[0].length, 2048);
    assert.equal(oversizedSamples[0].startsWith(prefix1), true);
    assert.deepEqual(framedLines, ['__OUT__ {"ok":1}']);

    // Case 2: Oversized line whose newline arrives in the same chunk that crosses 4 MiB
    const prefix2 = '__RPC__ {"id":"req_2","runId":"cm_2","blob":"';
    const singleBigLine = prefix2 + 'z'.repeat(MAX_LINE_BUF_CHARS) + '"}\n__OUT__ {"ok":2}\n';
    supervisorChild.stdout.emit('data', Buffer.from(singleBigLine, 'utf8'));

    assert.equal(oversizedSamples.length, 2);
    assert.equal(oversizedSamples[1].length, 2048);
    assert.equal(oversizedSamples[1].startsWith(prefix2), true);
    assert.deepEqual(framedLines, ['__OUT__ {"ok":1}', '__OUT__ {"ok":2}']);
  } finally {
    supervisor.close();
  }
});

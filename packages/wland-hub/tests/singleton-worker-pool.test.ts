import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Worker } from 'node:worker_threads';
import { encodeJPEG, encodeJPEGAsync, shutdownJpegWorker } from '../src/image-codec.js';
import {
  encodeRgbaToPng,
  redactAndCropPngAsync,
  redactAndCropPngSync,
  redactPngRegions,
  redactPngRegionsAsync,
  shutdownPngWorker,
} from '../src/redaction.js';
import {
  createSingletonWorkerPool,
  type WorkerReplyBase,
} from '../src/singleton-worker-pool.js';

interface TestReply extends WorkerReplyBase {
  value?: number;
}

class FakeWorker extends EventEmitter {
  public posted: unknown[] = [];
  public refCount = 0;
  public unrefCount = 0;
  public terminated = 0;
  public onPostMessage?: (msg: unknown) => void;

  postMessage(msg: unknown): void {
    this.posted.push(msg);
    this.onPostMessage?.(msg);
  }

  ref(): void {
    this.refCount += 1;
  }

  unref(): void {
    this.unrefCount += 1;
  }

  async terminate(): Promise<number> {
    this.terminated += 1;
    return 0;
  }
}

test('createSingletonWorkerPool times out a hung real worker, terminates it, and recycles on next run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-worker-pool-timeout-'));
  const markerPath = join(dir, 'first-spawn-hung.marker');
  const scriptPath = join(dir, 'stall-once-worker.mjs');

  writeFileSync(
    scriptPath,
    `import { existsSync, writeFileSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';

const marker = ${JSON.stringify(markerPath)};
const shouldHang = !existsSync(marker);
if (shouldHang) {
  writeFileSync(marker, 'hung');
}

parentPort.on('message', (msg) => {
  if (shouldHang) {
    // Intentionally never reply to simulate a wedged worker.
    return;
  }
  parentPort.postMessage({ id: msg.id, ok: true, value: msg.value * 2 });
});
`,
    'utf8',
  );

  const pool = createSingletonWorkerPool<TestReply, number>({
    label: 'TestTimeout',
    scriptName: 'stall-once-worker.mjs',
    workerUrl: pathToFileURL(scriptPath),
    jobTimeoutMs: 500,
    idleTimeoutMs: 5_000,
    parseReply: (msg) => (typeof msg.value === 'number' ? msg.value : null),
  });

  try {
    // Two concurrent jobs on the wedged worker should both reject when the timeout fires.
    const p1 = pool.run((id) => ({ message: { id, value: 10 } }));
    const p2 = pool.run((id) => ({ message: { id, value: 20 } }));

    await assert.rejects(p1, /TestTimeout worker job timed out after 500ms/);
    await assert.rejects(p2, /TestTimeout worker job timed out after 500ms/);

    // Subsequent call should spawn a fresh worker and succeed.
    const result = await pool.run((id) => ({ message: { id, value: 21 } }));
    assert.equal(result, 42);
  } finally {
    pool.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createSingletonWorkerPool handles messageerror by rejecting in-flight jobs and recycling the worker', async () => {
  const spawned: FakeWorker[] = [];
  const pool = createSingletonWorkerPool<TestReply, number>({
    label: 'TestMsgErr',
    scriptName: 'fake-worker.js',
    workerUrl: new URL('file:///fake-worker.js'),
    jobTimeoutMs: 5_000,
    idleTimeoutMs: 5_000,
    createWorker: () => {
      const w = new FakeWorker();
      spawned.push(w);
      return w as unknown as Worker;
    },
    parseReply: (msg) => (typeof msg.value === 'number' ? msg.value : null),
  });

  try {
    const p1 = pool.run((id) => ({ message: { id, value: 1 } }));
    const p2 = pool.run((id) => ({ message: { id, value: 2 } }));

    assert.equal(spawned.length, 1);
    const first = spawned[0]!;

    first.emit('messageerror', new Error('corrupt structured clone'));

    await assert.rejects(
      p1,
      /TestMsgErr worker message deserialization error: corrupt structured clone/,
    );
    await assert.rejects(
      p2,
      /TestMsgErr worker message deserialization error: corrupt structured clone/,
    );
    assert.equal(first.terminated, 1);

    // Next call must spawn a brand-new worker.
    const p3 = pool.run((id) => ({ message: { id, value: 7 } }));
    assert.equal(spawned.length, 2);
    const second = spawned[1]!;

    // Late events from the old terminated worker must not disturb the new worker.
    first.emit('messageerror', new Error('stale'));
    first.emit('error', new Error('stale error'));
    first.emit('exit', 1);

    const postedMsg = second.posted[0] as { id: number; value: number };
    second.emit('message', { id: postedMsg.id, ok: true, value: postedMsg.value + 10 });
    assert.equal(await p3, 17);
    assert.equal(second.terminated, 0);
  } finally {
    pool.shutdown();
  }
});

test('createSingletonWorkerPool unrefs worker on idle, tears down cleanly, and clears timers on shutdown', async () => {
  const spawned: FakeWorker[] = [];
  const pool = createSingletonWorkerPool<TestReply, number>({
    label: 'TestIdle',
    scriptName: 'fake-worker.js',
    workerUrl: new URL('file:///fake-worker.js'),
    jobTimeoutMs: 5_000,
    idleTimeoutMs: 30,
    createWorker: () => {
      const w = new FakeWorker();
      spawned.push(w);
      return w as unknown as Worker;
    },
    parseReply: (msg) => (typeof msg.value === 'number' ? msg.value : null),
  });

  try {
    // 1. Settling a job should unref the worker and trigger idle teardown after idleTimeoutMs.
    const p1 = pool.run((id) => ({ message: { id, value: 5 } }));
    const w1 = spawned[0]!;
    assert.equal(w1.refCount, 1);
    assert.equal(w1.unrefCount, 0);

    const msg1 = w1.posted[0] as { id: number };
    w1.emit('message', { id: msg1.id, ok: true, value: 50 });
    assert.equal(await p1, 50);
    assert.equal(w1.unrefCount, 1);

    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(w1.terminated, 1);

    // 2. Shutdown while jobs are in flight rejects them and terminates the worker.
    const p2 = pool.run((id) => ({ message: { id, value: 9 } }));
    const w2 = spawned[1]!;
    pool.shutdown();
    await assert.rejects(p2, /TestIdle worker shut down/);
    assert.equal(w2.terminated, 1);

    // 3. Synchronous postMessage throw cleans up pending entry and schedules idle unref.
    const p3 = pool.run((id) => ({ message: { id, value: 11 } }));
    const w3 = spawned[2]!;
    assert.equal(w3.unrefCount, 0);
    w3.onPostMessage = () => {
      throw new Error('postMessage failed');
    };
    const msg3 = w3.posted[0] as { id: number };
    w3.emit('message', { id: msg3.id, ok: true, value: 110 });
    assert.equal(await p3, 110);

    await assert.rejects(
      pool.run((id) => ({ message: { id, value: 12 } })),
      /postMessage failed/,
    );
    assert.ok(w3.unrefCount >= 2);
  } finally {
    pool.shutdown();
  }
});

test('createSingletonWorkerPool does not pin the Node event loop after settled or timed-out jobs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-worker-pool-exit-'));
  const scriptPath = join(dir, 'echo-or-hang-worker.mjs');

  writeFileSync(
    scriptPath,
    `import { parentPort } from 'node:worker_threads';
parentPort.on('message', (msg) => {
  if (msg.hang) return;
  parentPort.postMessage({ id: msg.id, ok: true, value: msg.value + 1 });
});
`,
    'utf8',
  );

  const poolModuleUrl = new URL('../src/singleton-worker-pool.ts', import.meta.url).href;
  const workerFileUrl = pathToFileURL(scriptPath).href;
  const runnerPath = join(dir, 'runner.mjs');

  writeFileSync(
    runnerPath,
    `import { createSingletonWorkerPool } from ${JSON.stringify(poolModuleUrl)};
const pool = createSingletonWorkerPool({
  label: 'ExitCheck',
  scriptName: 'echo-or-hang-worker.mjs',
  workerUrl: new URL(${JSON.stringify(workerFileUrl)}),
  jobTimeoutMs: 500,
  idleTimeoutMs: 60_000,
  parseReply: (msg) => (typeof msg.value === 'number' ? msg.value : null),
});
const okVal = await pool.run((id) => ({ message: { id, value: 41 } }));
if (okVal !== 42) process.exit(2);
try {
  await pool.run((id) => ({ message: { id, hang: true } }));
  process.exit(3);
} catch (err) {
  if (!String(err).includes('timed out')) process.exit(4);
}
const afterRecycle = await pool.run((id) => ({ message: { id, value: 99 } }));
if (afterRecycle !== 100) process.exit(5);
// Intentionally do NOT call pool.shutdown(): process must still exit cleanly
// because idle timer, per-job timers, and idle worker are all unref'd.
`,
    'utf8',
  );

  try {
    const res = spawnSync(process.execPath, ['--import', 'tsx', runnerPath], {
      timeout: 10_000,
      encoding: 'utf8',
    });
    assert.equal(res.signal, null, `Child process hung or was killed: ${res.stderr}`);
    assert.equal(res.status, 0, `Child process exited with ${res.status}: ${res.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('encodeJPEGAsync, redactPngRegionsAsync, and redactAndCropPngAsync fall back synchronously on worker rejection', async () => {
  // 80x80 RGBA image (>= 4096 pixels so encodeJPEGAsync takes the worker pool path)
  const width = 80;
  const height = 80;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = 200;
    rgba[i * 4 + 1] = 100;
    rgba[i * 4 + 2] = 50;
    rgba[i * 4 + 3] = 255;
  }

  try {
    // Trigger rejection of in-flight JPEG worker job via shutdownJpegWorker()
    const jpegPromise = encodeJPEGAsync({ width, height, data: rgba }, 80);
    shutdownJpegWorker();
    const jpegBuf = await jpegPromise;
    const expectedJpeg = encodeJPEG({ width, height, data: rgba }, 80);
    assert.deepEqual(jpegBuf, expectedJpeg);

    // Build a valid PNG and trigger rejection of in-flight PNG worker jobs via shutdownPngWorker()
    const png = encodeRgbaToPng({ width, height, data: rgba });
    const regions = [{ x: 10, y: 10, width: 20, height: 20 }];

    const redactPromise = redactPngRegionsAsync(png, regions);
    shutdownPngWorker();
    const redactRes = await redactPromise;
    const expectedRedact = redactPngRegions(png, regions);
    assert.equal(redactRes.redactedCount, expectedRedact.redactedCount);
    assert.deepEqual(redactRes.png, expectedRedact.png);

    const cropOpts = {
      regions,
      cropRegion: { x: 0, y: 0, width: 40, height: 40 },
      outputFormat: 'png' as const,
    };
    const cropPromise = redactAndCropPngAsync(png, cropOpts);
    shutdownPngWorker();
    const cropRes = await cropPromise;
    const expectedCrop = redactAndCropPngSync(png, cropOpts);
    assert.equal(cropRes.format, expectedCrop.format);
    assert.equal(cropRes.redactedCount, expectedCrop.redactedCount);
    assert.deepEqual(cropRes.data, expectedCrop.data);
  } finally {
    shutdownJpegWorker();
    shutdownPngWorker();
  }
});

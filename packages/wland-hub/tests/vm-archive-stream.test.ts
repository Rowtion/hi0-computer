import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { createGunzip, gzipSync, zstdCompressSync } from 'node:zlib';
import { decodeWslOutput } from '../src/platform.js';
import {
  createAbortError,
  streamDecompressedArchiveToChildStdin,
  type StreamDecompressedArchiveOptions,
} from '../src/vm-archive-stream.js';
import { createZstdDecompressorStream } from '../src/vm-driver.js';

function createFakeChild(options?: {
  hasStdin?: boolean;
  onWrite?: (chunk: Buffer, cb: (err?: Error | null) => void) => void;
  onKill?: (signal?: NodeJS.Signals | number) => void;
}): {
  child: ChildProcess;
  stdin: Writable | null;
  stdout: PassThrough;
  stderr: PassThrough;
  killedSignals: Array<NodeJS.Signals | number | undefined>;
  emitClose: (code: number | null, signal?: NodeJS.Signals | null) => void;
} {
  const emitter = new EventEmitter() as EventEmitter & {
    stdin: Writable | null;
    stdout: PassThrough;
    stderr: PassThrough;
    pid: number | undefined;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    killed: boolean;
    kill: (signal?: NodeJS.Signals | number) => boolean;
  };
  const killedSignals: Array<NodeJS.Signals | number | undefined> = [];
  const stdin =
    options?.hasStdin === false
      ? null
      : new Writable({
          write(chunk, _encoding, cb) {
            if (options?.onWrite) {
              options.onWrite(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), cb);
            } else {
              cb();
            }
          },
        });
  const stdout = new PassThrough();
  const stderr = new PassThrough();

  emitter.stdin = stdin;
  emitter.stdout = stdout;
  emitter.stderr = stderr;
  emitter.pid = undefined;
  emitter.exitCode = null;
  emitter.signalCode = null;
  emitter.killed = false;
  emitter.kill = (sig?: NodeJS.Signals | number) => {
    killedSignals.push(sig);
    emitter.killed = true;
    options?.onKill?.(sig);
    return true;
  };

  return {
    child: emitter as unknown as ChildProcess,
    stdin,
    stdout,
    stderr,
    killedSignals,
    emitClose: (code: number | null, sig: NodeJS.Signals | null = null) => {
      emitter.exitCode = code;
      emitter.signalCode = sig;
      emitter.emit('close', code, sig);
    },
  };
}

test('createAbortError returns Error reasons directly and wraps non-Error reasons as AbortError', () => {
  const customErr = new Error('user cancelled');
  assert.equal(createAbortError(customErr), customErr);

  const fallback = createAbortError('plain reason') as Error & { code?: string };
  assert.equal(fallback.name, 'AbortError');
  assert.equal(fallback.code, 'ABORT_ERR');
  assert.equal(fallback.message, 'The operation was aborted');

  const undefinedFallback = createAbortError(undefined) as Error & { code?: string };
  assert.equal(undefinedFallback.name, 'AbortError');
  assert.equal(undefinedFallback.code, 'ABORT_ERR');
});

test('streamDecompressedArchiveToChildStdin streams gzip and zstd archives and drains stdout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-archive-stream-ok-'));
  try {
    const payload = Buffer.from('decompressed-vm-image-tar-payload-'.repeat(512), 'utf8');
    const gzPath = join(dir, 'image.tar.gz');
    const zstPath = join(dir, 'image.tar.zst');
    writeFileSync(gzPath, gzipSync(payload));
    writeFileSync(zstPath, zstdCompressSync(payload));

    const gzOut = join(dir, 'out-gz.tar');
    const gzChild = spawn(
      process.execPath,
      [
        '-e',
        'const fs=require("node:fs"); process.stdout.write("x".repeat(131072)); const out=fs.createWriteStream(process.argv[1]); process.stdin.pipe(out); out.on("finish",()=>process.exit(0));',
        gzOut,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const gzOptions: StreamDecompressedArchiveOptions = {
      archivePath: gzPath,
      child: gzChild,
      decompressor: createGunzip(),
      commandLabel: 'container image load',
      timeoutMs: 30_000,
      maxStderrBytes: 16_384,
    };
    await streamDecompressedArchiveToChildStdin(gzOptions);
    assert.equal(Buffer.compare(readFileSync(gzOut), payload), 0);

    const zstOut = join(dir, 'out-zst.tar');
    const zstChild = spawn(
      process.execPath,
      [
        '-e',
        'const fs=require("node:fs"); const out=fs.createWriteStream(process.argv[1]); process.stdin.pipe(out); out.on("finish",()=>process.exit(0));',
        zstOut,
      ],
      { stdio: ['pipe', 'ignore', 'pipe'] },
    );
    await streamDecompressedArchiveToChildStdin({
      archivePath: zstPath,
      child: zstChild,
      decompressor: createZstdDecompressorStream(),
      commandLabel: 'wsl.exe --import',
      timeoutMs: 30_000,
      maxStderrBytes: 32_768,
      decodeStderr: decodeWslOutput,
    });
    assert.equal(Buffer.compare(readFileSync(zstOut), payload), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('streamDecompressedArchiveToChildStdin kills child with SIGKILL when stdin is missing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-archive-stream-nostdin-'));
  try {
    const gzPath = join(dir, 'image.tar.gz');
    writeFileSync(gzPath, gzipSync(Buffer.from('hello', 'utf8')));

    const fake = createFakeChild({ hasStdin: false });
    await assert.rejects(
      () =>
        streamDecompressedArchiveToChildStdin({
          archivePath: gzPath,
          child: fake.child,
          decompressor: createGunzip(),
          commandLabel: 'container image load',
          timeoutMs: 5_000,
          maxStderrBytes: 16_384,
        }),
      /container image load process missing writable stdin/,
    );
    assert.deepEqual(fake.killedSignals, ['SIGKILL']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('streamDecompressedArchiveToChildStdin enforces timeout, terminates child, and cleans up abort listener', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-archive-stream-timeout-'));
  try {
    const gzPath = join(dir, 'image.tar.gz');
    writeFileSync(gzPath, gzipSync(Buffer.from('timeout-payload', 'utf8')));

    let removedAbortListener = false;
    const ac = new AbortController();
    const origRemove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.removeEventListener = ((...args: Parameters<AbortSignal['removeEventListener']>) => {
      if (args[0] === 'abort') removedAbortListener = true;
      return origRemove(...args);
    }) as AbortSignal['removeEventListener'];

    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    await assert.rejects(
      () =>
        streamDecompressedArchiveToChildStdin({
          archivePath: gzPath,
          child,
          decompressor: createGunzip(),
          commandLabel: 'container image load',
          timeoutMs: 60,
          maxStderrBytes: 16_384,
          signal: ac.signal,
        }),
      /container image load timed out after 60ms/,
    );
    assert.equal(removedAbortListener, true, 'abort listener must be removed in finally');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('streamDecompressedArchiveToChildStdin aborts cleanly on AbortSignal and prioritizes abort over timeout and non-zero exit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-archive-stream-abort-'));
  try {
    const gzPath = join(dir, 'image.tar.gz');
    writeFileSync(gzPath, gzipSync(Buffer.from('abort-payload', 'utf8')));

    // Case 1: real child aborted in-flight with custom Error reason
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const ac = new AbortController();
    const customAbort = new Error('cancelled by user');
    setTimeout(() => ac.abort(customAbort), 40);
    await assert.rejects(
      () =>
        streamDecompressedArchiveToChildStdin({
          archivePath: gzPath,
          child,
          decompressor: createGunzip(),
          commandLabel: 'wsl.exe --import',
          timeoutMs: 30_000,
          maxStderrBytes: 32_768,
          decodeStderr: decodeWslOutput,
          signal: ac.signal,
        }),
      (err: unknown) => err === customAbort,
    );

    // Case 2: precedence — abort beats timeout, non-zero exit, and pipeError
    const ac2 = new AbortController();
    const fake = createFakeChild({
      onWrite: (_chunk, cb) => {
        // Trigger both abort and timeout before child closes with non-zero exit and pipe error
        setTimeout(() => {
          ac2.abort('abort-reason');
          fake.stderr.write('some stderr error');
          cb(new Error('write EPIPE'));
          setTimeout(() => fake.emitClose(1), 25);
        }, 10);
      },
    });
    await assert.rejects(
      () =>
        streamDecompressedArchiveToChildStdin({
          archivePath: gzPath,
          child: fake.child,
          decompressor: createGunzip(),
          commandLabel: 'container image load',
          timeoutMs: 15,
          maxStderrBytes: 16_384,
          signal: ac2.signal,
        }),
      (err: unknown) => {
        const e = err as Error & { code?: string };
        return e.name === 'AbortError' && e.code === 'ABORT_ERR';
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('streamDecompressedArchiveToChildStdin reports non-zero exit with bounded stderr, custom decodeStderr, and fallback detail', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-archive-stream-exit-'));
  try {
    const gzPath = join(dir, 'image.tar.gz');
    writeFileSync(gzPath, gzipSync(Buffer.from('exit-payload', 'utf8')));

    // UTF-16LE stderr decoded with decodeWslOutput and bounded by maxStderrBytes
    const utf16Msg = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('WSL import failed: disk full\r\n', 'utf16le'),
    ]);
    const wslChild = spawn(
      process.execPath,
      [
        '-e',
        'const buf=Buffer.from(process.argv[1],"base64"); process.stderr.write(buf); process.stderr.write(Buffer.alloc(200, 0x41)); process.exit(2);',
        utf16Msg.toString('base64'),
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    await assert.rejects(
      () =>
        streamDecompressedArchiveToChildStdin({
          archivePath: gzPath,
          child: wslChild,
          decompressor: createGunzip(),
          commandLabel: 'wsl.exe --import',
          timeoutMs: 10_000,
          maxStderrBytes: utf16Msg.byteLength,
          decodeStderr: decodeWslOutput,
        }),
      /wsl\.exe --import failed: WSL import failed: disk full/,
    );

    // Non-zero exit with empty stderr falls back to exit code (or pipeError if present)
    const silentFailChild = spawn(
      process.execPath,
      ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(42));'],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    await assert.rejects(
      () =>
        streamDecompressedArchiveToChildStdin({
          archivePath: gzPath,
          child: silentFailChild,
          decompressor: createGunzip(),
          commandLabel: 'container image load',
          timeoutMs: 10_000,
          maxStderrBytes: 16_384,
        }),
      /container image load failed: exit code 42/,
    );

    // Precedence: non-zero exit beats pipeError
    const corruptPath = join(dir, 'corrupt.tar.gz');
    writeFileSync(corruptPath, Buffer.from('not-a-valid-gzip-archive', 'utf8'));
    const fakeExit = createFakeChild({
      onKill: () => {
        fakeExit.stderr.write('bad archive header');
        fakeExit.emitClose(3);
      },
    });
    await assert.rejects(
      () =>
        streamDecompressedArchiveToChildStdin({
          archivePath: corruptPath,
          child: fakeExit.child,
          decompressor: createGunzip(),
          commandLabel: 'container image load',
          timeoutMs: 10_000,
          maxStderrBytes: 16_384,
        }),
      /container image load failed: bad archive header/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('streamDecompressedArchiveToChildStdin throws pipeError when child exits 0 after pipeline failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-archive-stream-pipeerr-'));
  try {
    const corruptPath = join(dir, 'corrupt.tar.gz');
    writeFileSync(corruptPath, Buffer.from('not-gzip-bytes', 'utf8'));

    const fake = createFakeChild({
      onKill: () => {
        fake.emitClose(0);
      },
    });
    await assert.rejects(
      () =>
        streamDecompressedArchiveToChildStdin({
          archivePath: corruptPath,
          child: fake.child,
          decompressor: createGunzip(),
          commandLabel: 'container image load',
          timeoutMs: 10_000,
          maxStderrBytes: 16_384,
        }),
      /incorrect header check/i,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('streamDecompressedArchiveToChildStdin prioritizes timeout over non-zero exit and pipeError', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-archive-stream-timeout-prec-'));
  try {
    const gzPath = join(dir, 'image.tar.gz');
    writeFileSync(gzPath, gzipSync(Buffer.from('timeout-precedence-payload', 'utf8')));

    let pendingCb: ((err?: Error | null) => void) | null = null;
    const fake = createFakeChild({
      onWrite: (_chunk, cb) => {
        pendingCb = cb;
      },
      onKill: () => {
        fake.stderr.write('terminated');
        pendingCb?.(new Error('write EPIPE'));
        pendingCb = null;
        fake.emitClose(137, 'SIGKILL');
      },
    });

    await assert.rejects(
      () =>
        streamDecompressedArchiveToChildStdin({
          archivePath: gzPath,
          child: fake.child,
          decompressor: createGunzip(),
          commandLabel: 'container image load',
          timeoutMs: 30,
          maxStderrBytes: 16_384,
        }),
      /container image load timed out after 30ms/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

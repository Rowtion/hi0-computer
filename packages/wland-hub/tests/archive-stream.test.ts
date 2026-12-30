import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import { createAbortError } from '@hi0/managed-agent';
import {
  createZstdDecompressorStream,
  detectArchiveCompression,
  streamCompressedArchiveToChildStdin,
  type StreamCompressedArchiveOptions,
} from '../src/archive-stream.js';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import { decodeWslOutput } from '../src/platform.js';
import {
  AppleContainerVmDriver,
  createZstdDecompressorStream as vmDriverCreateZstdDecompressorStream,
  detectArchiveCompression as vmDriverDetectArchiveCompression,
} from '../src/vm-driver.js';
import { WslVmDriver } from '../src/wsl-vm-driver.js';

interface FakeChildProcess extends EventEmitter {
  stdin: Writable | null;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  killed: boolean;
  pid: number | undefined;
  kill: (signal?: NodeJS.Signals | number) => boolean;
}

function createStallingChild(options?: {
  onFirstWrite?: (child: FakeChildProcess) => void;
  closeOnKill?: boolean;
}): FakeChildProcess {
  const fakeChild = new EventEmitter() as FakeChildProcess;
  let wroteOnce = false;
  fakeChild.stdin = new Writable({
    write(_chunk, _encoding, callback) {
      if (!wroteOnce) {
        wroteOnce = true;
        options?.onFirstWrite?.(fakeChild);
      }
      // Intentionally hold callback so pipeline() remains active on stdin backpressure
      void callback;
    },
  });
  fakeChild.stdout = new PassThrough();
  fakeChild.stderr = new PassThrough();
  fakeChild.exitCode = null;
  fakeChild.signalCode = null;
  fakeChild.killed = false;
  fakeChild.pid = undefined;
  fakeChild.kill = () => {
    if (!fakeChild.killed) {
      fakeChild.killed = true;
      fakeChild.signalCode = 'SIGTERM';
      if (options?.closeOnKill) {
        setImmediate(() => fakeChild.emit('close', null, 'SIGTERM'));
      }
    }
    return true;
  };
  return fakeChild;
}

async function trackUnhandledRejections<T>(fn: () => Promise<T>): Promise<T> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const result = await fn();
    await new Promise((resolveTick) => setTimeout(resolveTick, 25));
    assert.equal(unhandled.length, 0, `unexpected unhandledRejection(s): ${String(unhandled[0])}`);
    return result;
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
}

test('vm-driver.ts re-exports detectArchiveCompression and createZstdDecompressorStream from archive-stream.ts', () => {
  assert.equal(vmDriverDetectArchiveCompression, detectArchiveCompression);
  assert.equal(vmDriverCreateZstdDecompressorStream, createZstdDecompressorStream);
});

test('detectArchiveCompression detects magic bytes and filename heuristics', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-archive-detect-'));
  try {
    const gzFile = join(dir, 'payload.bin');
    writeFileSync(gzFile, gzipSync(Buffer.from('gzip-data')));
    assert.equal(detectArchiveCompression(gzFile), 'gzip');

    const zstFile = join(dir, 'payload-zst.bin');
    writeFileSync(zstFile, zstdCompressSync(Buffer.from('zstd-data')));
    assert.equal(detectArchiveCompression(zstFile), 'zstd');

    const rawFile = join(dir, 'payload.tar.gz');
    writeFileSync(rawFile, Buffer.from('not-actually-gzip'));
    assert.equal(detectArchiveCompression(rawFile), 'none');

    // Non-existent files fall back to extension heuristics
    assert.equal(detectArchiveCompression(join(dir, 'missing.tar.zst')), 'zstd');
    assert.equal(detectArchiveCompression(join(dir, 'missing.vhdx.zst.part')), 'zstd');
    assert.equal(detectArchiveCompression(join(dir, 'missing.tar.gz')), 'gzip');
    assert.equal(detectArchiveCompression(join(dir, 'missing.tgz.part')), 'gzip');
    assert.equal(detectArchiveCompression(join(dir, 'missing.tar')), 'none');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createAbortError preserves Error reasons and wraps non-Error reasons as AbortError', () => {
  const custom = new Error('custom abort');
  assert.equal(createAbortError(custom), custom);

  const fromString = createAbortError('cancelled') as Error & { code?: string };
  assert.equal(fromString.name, 'AbortError');
  assert.equal(fromString.code, 'ABORT_ERR');
  assert.equal(fromString.message, 'cancelled');

  const fallback = createAbortError(undefined) as Error & { code?: string };
  assert.equal(fallback.name, 'AbortError');
  assert.equal(fallback.code, 'ABORT_ERR');
  assert.equal(fallback.message, 'The operation was aborted');
});

test('streamCompressedArchiveToChildStdin streams gzip and zstd archives and validates missing stdin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-archive-stream-happy-'));
  try {
    const rawTar = Buffer.from('shared-archive-stream-payload-'.repeat(2048), 'utf8');
    const gzPath = join(dir, 'image.tar.gz');
    const zstPath = join(dir, 'image.tar.zst');
    writeFileSync(gzPath, gzipSync(rawTar));
    writeFileSync(zstPath, zstdCompressSync(rawTar));

    const outGz = join(dir, 'out-gz.tar');
    const gzOpts: StreamCompressedArchiveOptions = {
      archivePath: gzPath,
      compression: 'gzip',
      operationLabel: 'test gz load',
      timeoutMs: 10_000,
      spawnChild: () =>
        spawn(
          process.execPath,
          [
            '-e',
            'const fs=require("node:fs"); const out=fs.createWriteStream(process.argv[1]); process.stdin.pipe(out); out.on("finish",()=>process.exit(0));',
            outGz,
          ],
          { stdio: ['pipe', 'pipe', 'pipe'] },
        ),
    };
    await streamCompressedArchiveToChildStdin(gzOpts);
    assert.equal(Buffer.compare(readFileSync(outGz), rawTar), 0);

    const outZst = join(dir, 'out-zst.tar');
    await streamCompressedArchiveToChildStdin({
      archivePath: zstPath,
      compression: 'zstd',
      operationLabel: 'test zst load',
      timeoutMs: 10_000,
      spawnChild: () =>
        spawn(
          process.execPath,
          [
            '-e',
            'const fs=require("node:fs"); const out=fs.createWriteStream(process.argv[1]); process.stdin.pipe(out); out.on("finish",()=>process.exit(0));',
            outZst,
          ],
          { stdio: ['pipe', 'pipe', 'pipe'] },
        ),
    });
    assert.equal(Buffer.compare(readFileSync(outZst), rawTar), 0);

    // Missing stdin kills child and throws exact error format
    let killSignal: NodeJS.Signals | number | undefined;
    const noStdinChild = createStallingChild();
    noStdinChild.stdin = null;
    noStdinChild.kill = (sig) => {
      killSignal = sig;
      noStdinChild.killed = true;
      return true;
    };
    await assert.rejects(
      () =>
        streamCompressedArchiveToChildStdin({
          archivePath: gzPath,
          compression: 'gzip',
          operationLabel: 'custom loader',
          timeoutMs: 10_000,
          spawnChild: () => noStdinChild as unknown as ChildProcess,
        }),
      /custom loader process missing writable stdin/,
    );
    assert.equal(killSignal, 'SIGKILL');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('streamCompressedArchiveToChildStdin aborts pipeline on timeout, pre-aborted signal, async ENOENT, and decodes UTF-16LE stderr', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-archive-stream-errors-'));
  try {
    const rawTar = Buffer.from('stalled-archive-stream-payload-'.repeat(4096), 'utf8');
    const zstPath = join(dir, 'image.tar.zst');
    writeFileSync(zstPath, zstdCompressSync(rawTar));

    // 1. Pre-aborted signal throws without invoking spawnChild
    const preAborted = new AbortController();
    preAborted.abort();
    let spawnCalled = false;
    await assert.rejects(
      () =>
        streamCompressedArchiveToChildStdin({
          archivePath: zstPath,
          compression: 'zstd',
          operationLabel: 'pre-abort op',
          timeoutMs: 10_000,
          signal: preAborted.signal,
          spawnChild: () => {
            spawnCalled = true;
            return createStallingChild() as unknown as ChildProcess;
          },
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
    assert.equal(spawnCalled, false, 'pre-aborted signal must not spawn child process');

    // 2. Timeout aborts active pipeline even when child stdin stalls on backpressure
    await trackUnhandledRejections(async () => {
      const captured: { stdin: Writable | null } = { stdin: null };
      await assert.rejects(
        () =>
          streamCompressedArchiveToChildStdin({
            archivePath: zstPath,
            compression: 'zstd',
            operationLabel: 'timeout op',
            timeoutMs: 40,
            spawnChild: () => {
              const child = createStallingChild({ closeOnKill: true });
              captured.stdin = child.stdin;
              return child as unknown as ChildProcess;
            },
          }),
        /timeout op timed out after 40ms/,
      );
      assert.equal(captured.stdin?.destroyed, true, 'timeout must abort pipeline and destroy child.stdin');
    });

    // 3. Async spawn ENOENT while pipeline is active aborts pipeline with zero unhandled rejections
    await trackUnhandledRejections(async () => {
      const spawnErr = Object.assign(new Error('spawn missing-bin ENOENT'), { code: 'ENOENT' });
      const captured: { stdin: Writable | null } = { stdin: null };
      await assert.rejects(
        () =>
          streamCompressedArchiveToChildStdin({
            archivePath: zstPath,
            compression: 'zstd',
            operationLabel: 'spawn-err op',
            timeoutMs: 10_000,
            spawnChild: () => {
              const child = createStallingChild({
                onFirstWrite: (c) => {
                  setTimeout(() => c.emit('error', spawnErr), 10);
                },
              });
              captured.stdin = child.stdin;
              return child as unknown as ChildProcess;
            },
          }),
        (err: unknown) => err === spawnErr,
      );
      assert.equal(captured.stdin?.destroyed, true, 'async spawn error must destroy child.stdin');
    });

    // 4. UTF-16LE stderr decoding via decodeWslOutput and maxStderrBytes cap
    await assert.rejects(
      () =>
        streamCompressedArchiveToChildStdin({
          archivePath: zstPath,
          compression: 'zstd',
          operationLabel: 'wsl.exe --import',
          timeoutMs: 10_000,
          maxStderrBytes: 32_768,
          decodeStderr: decodeWslOutput,
          spawnChild: () => {
            const child = createStallingChild({
              onFirstWrite: (c) => {
                c.stderr.write(Buffer.from('The system cannot find the path specified.\r\n', 'utf16le'));
                c.exitCode = 1;
                setImmediate(() => {
                  c.stdin?.destroy();
                  c.emit('close', 1, null);
                });
              },
            });
            return child as unknown as ChildProcess;
          },
        }),
      /wsl\.exe --import failed: The system cannot find the path specified\./,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver.loadImageArchive handles timeout abort, pre-aborted signal, and async spawn ENOENT without unhandled rejections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-docker-stream-'));
  try {
    const rawTar = Buffer.from('docker-stream-payload-'.repeat(4096), 'utf8');
    const zstPath = join(dir, 'runtime.tar.zst');
    writeFileSync(zstPath, zstdCompressSync(rawTar));

    // Pre-aborted signal never spawns CLI
    const ac = new AbortController();
    ac.abort();
    let spawned = false;
    const preAbortDriver = new DockerVmDriver({
      baseDataDir: join(dir, 'data-preabort'),
      guestArch: 'amd64',
      spawnCli: () => {
        spawned = true;
        return createStallingChild() as unknown as ChildProcess;
      },
    });
    await assert.rejects(
      () => preAbortDriver.loadImageArchive(zstPath, ac.signal),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
    assert.equal(spawned, false);

    // Timeout aborts stalled stdin pipeline cleanly
    await trackUnhandledRejections(async () => {
      const captured: { stdin: Writable | null } = { stdin: null };
      const timeoutDriver = new DockerVmDriver({
        baseDataDir: join(dir, 'data-timeout'),
        guestArch: 'amd64',
        imageLoadTimeoutMs: 40,
        spawnCli: () => {
          const child = createStallingChild({ closeOnKill: true });
          captured.stdin = child.stdin;
          return child as unknown as ChildProcess;
        },
      });
      await assert.rejects(
        () => timeoutDriver.loadImageArchive(zstPath),
        /docker load timed out after 40ms/,
      );
      assert.equal(captured.stdin?.destroyed, true);
    });

    // Async spawn ENOENT while pipeline is active produces zero unhandled rejections
    await trackUnhandledRejections(async () => {
      const spawnErr = Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' });
      const captured: { stdin: Writable | null } = { stdin: null };
      const enoentDriver = new DockerVmDriver({
        baseDataDir: join(dir, 'data-enoent'),
        guestArch: 'amd64',
        spawnCli: () => {
          const child = createStallingChild({
            onFirstWrite: (c) => {
              setTimeout(() => c.emit('error', spawnErr), 10);
            },
          });
          captured.stdin = child.stdin;
          return child as unknown as ChildProcess;
        },
      });
      await assert.rejects(
        () => enoentDriver.loadImageArchive(zstPath),
        (err: unknown) => err === spawnErr,
      );
      assert.equal(captured.stdin?.destroyed, true);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WslVmDriver.loadImageArchive handles pre-aborted signal, async spawn ENOENT, and UTF-16LE stderr on .tar.zst streaming', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-stream-'));
  try {
    const rawTar = Buffer.from('wsl-stream-payload-'.repeat(4096), 'utf8');
    const zstPath = join(dir, 'rootfs.tar.zst');
    writeFileSync(zstPath, zstdCompressSync(rawTar));

    // 1. Pre-aborted signal never spawns wsl.exe
    const ac = new AbortController();
    ac.abort();
    let spawned = false;
    const preAbortDriver = new WslVmDriver({
      baseDataDir: join(dir, 'data-preabort'),
      execWsl: async () => ({ stdout: '', stderr: '' }),
      spawnWsl: () => {
        spawned = true;
        return createStallingChild() as unknown as ChildProcess;
      },
    });
    await assert.rejects(
      () => preAbortDriver.loadImageArchive(zstPath, ac.signal),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
    assert.equal(spawned, false);

    // 2. Async spawn ENOENT while pipeline is active produces zero unhandled rejections
    await trackUnhandledRejections(async () => {
      const spawnErr = Object.assign(new Error('spawn wsl.exe ENOENT'), { code: 'ENOENT' });
      const captured: { stdin: Writable | null } = { stdin: null };
      const enoentDriver = new WslVmDriver({
        baseDataDir: join(dir, 'data-enoent'),
        execWsl: async (args) => {
          if (args[0] === '--list' && args[1] === '--quiet') {
            return { stdout: '', stderr: '' };
          }
          return { stdout: '', stderr: '' };
        },
        spawnWsl: () => {
          const child = createStallingChild({
            onFirstWrite: (c) => {
              setTimeout(() => c.emit('error', spawnErr), 10);
            },
          });
          captured.stdin = child.stdin;
          return child as unknown as ChildProcess;
        },
      });
      await assert.rejects(
        () => enoentDriver.loadImageArchive(zstPath),
        (err: unknown) => err === spawnErr,
      );
      assert.equal(captured.stdin?.destroyed, true);
    });

    // 3. UTF-16LE stderr decoded cleanly on non-zero exit
    const stderrDriver = new WslVmDriver({
      baseDataDir: join(dir, 'data-stderr'),
      execWsl: async (args) => {
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawnWsl: () =>
        createStallingChild({
          onFirstWrite: (c) => {
            c.stderr.write(Buffer.from('WSL_E_DISTRO_NOT_FOUND: import failed\r\n', 'utf16le'));
            c.exitCode = 1;
            setImmediate(() => {
              c.stdin?.destroy();
              c.emit('close', 1, null);
            });
          },
        }) as unknown as ChildProcess,
    });
    await assert.rejects(
      () => stderrDriver.loadImageArchive(zstPath),
      /wsl\.exe --import failed: WSL_E_DISTRO_NOT_FOUND: import failed/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('AppleContainerVmDriver.loadImageArchive rejects pre-aborted signal without spawning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-stream-'));
  try {
    const gzPath = join(dir, 'image.tar.gz');
    writeFileSync(gzPath, gzipSync(Buffer.from('apple-payload')));
    const ac = new AbortController();
    ac.abort();
    let spawned = false;
    const driver = new AppleContainerVmDriver({
      baseDataDir: join(dir, 'data'),
      guestArch: 'arm64',
      spawnContainer: () => {
        spawned = true;
        return createStallingChild() as unknown as ChildProcess;
      },
    });
    await assert.rejects(
      () => driver.loadImageArchive(gzPath, ac.signal),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
    assert.equal(spawned, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

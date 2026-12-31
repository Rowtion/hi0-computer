import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createAbortError, isAbortError, isProbablyBinaryBuffer, lstatOrNull } from '../src/runtime-utils.js';
import { createSandboxKernelTools } from '../src/sandbox-kernel-tools.js';

describe('runtime-utils', () => {
  describe('createAbortError', () => {
    it('returns an existing Error reason unchanged', () => {
      const custom = new Error('caller cancelled');
      assert.equal(createAbortError(custom), custom);
    });

    it('uses non-empty string reason as the error message with AbortError name and ABORT_ERR code', () => {
      const err = createAbortError('request cancelled') as Error & { code?: string };
      assert.ok(err instanceof Error);
      assert.equal(err.message, 'request cancelled');
      assert.equal(err.name, 'AbortError');
      assert.equal(err.code, 'ABORT_ERR');
    });

    it('falls back to default message for empty string, undefined, or non-Error reasons', () => {
      for (const reason of [undefined, null, '', 42, { reason: 'x' }]) {
        const err = createAbortError(reason) as Error & { code?: string };
        assert.ok(err instanceof Error);
        assert.equal(err.message, 'The operation was aborted');
        assert.equal(err.name, 'AbortError');
        assert.equal(err.code, 'ABORT_ERR');
      }
    });
  });

  describe('isAbortError', () => {
    it('recognizes AbortError name and ABORT_ERR code', () => {
      assert.equal(isAbortError(createAbortError()), true);
      assert.equal(isAbortError(Object.assign(new Error('x'), { name: 'AbortError' })), true);
      assert.equal(isAbortError(Object.assign(new Error('x'), { code: 'ABORT_ERR' })), true);
      assert.equal(isAbortError({ name: 'AbortError' }), true);
      assert.equal(isAbortError({ code: 'ABORT_ERR' }), true);
    });

    it('returns false for non-abort errors and non-objects', () => {
      assert.equal(isAbortError(new Error('normal')), false);
      assert.equal(isAbortError(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), false);
      assert.equal(isAbortError(null), false);
      assert.equal(isAbortError(undefined), false);
      assert.equal(isAbortError('AbortError'), false);
    });
  });

  describe('lstatOrNull', () => {
    it('returns Stats for existing files and symlinks without following them', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'hi0-runtime-utils-'));
      try {
        const filePath = join(dir, 'sample.txt');
        const linkPath = join(dir, 'broken-link');
        writeFileSync(filePath, 'hello', 'utf8');
        symlinkSync(join(dir, 'does-not-exist'), linkPath);

        const fileStat = await lstatOrNull(filePath);
        assert.ok(fileStat?.isFile());

        const linkStat = await lstatOrNull(linkPath);
        assert.ok(linkStat?.isSymbolicLink());
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('returns null for ENOENT and rethrows other filesystem errors', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'hi0-runtime-utils-'));
      try {
        const missing = join(dir, 'missing.txt');
        assert.equal(await lstatOrNull(missing), null);

        // Cross-platform non-ENOENT rejection (NUL byte in path fails with ERR_INVALID_ARG_VALUE
        // on both POSIX and Windows).
        await assert.rejects(
          () => lstatOrNull(join(dir, 'invalid\0path')),
          (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ERR_INVALID_ARG_VALUE',
        );

        // On Windows, lstat("<regularFile>\\child") reports ENOENT (ERROR_PATH_NOT_FOUND)
        // rather than ENOTDIR, so only assert ENOTDIR on POSIX platforms.
        if (process.platform !== 'win32') {
          const regularFile = join(dir, 'file.txt');
          writeFileSync(regularFile, 'x', 'utf8');
          await assert.rejects(
            () => lstatOrNull(join(regularFile, 'child')),
            (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOTDIR',
          );
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('isProbablyBinaryBuffer', () => {
    it('treats empty, UTF-8 text, ANSI text, and UTF-16 BOM buffers as non-binary', () => {
      assert.equal(isProbablyBinaryBuffer(Buffer.alloc(0)), false);
      assert.equal(isProbablyBinaryBuffer(Buffer.from('Hello, Hi0!\nconst x = 1;\n', 'utf8')), false);
      assert.equal(isProbablyBinaryBuffer(Buffer.from('\x1b[32mPASS\x1b[0m\n', 'utf8')), false);

      // UTF-16 LE and BE BOMs contain NUL bytes in ASCII characters but must be treated as text
      const utf16Le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Hello', 'utf16le')]);
      const utf16Be = Buffer.from([0xfe, 0xff, 0x00, 0x48, 0x00, 0x69]);
      assert.equal(isProbablyBinaryBuffer(utf16Le), false);
      assert.equal(isProbablyBinaryBuffer(utf16Be), false);
    });

    it('detects all 13 binary magic headers immediately', () => {
      const tarBuf = Buffer.alloc(265, 0x20);
      tarBuf.write('ustar', 257, 'ascii');

      const magicSamples: Array<[string, Buffer]> = [
        ['gzip', Buffer.from([0x1f, 0x8b, 0x08, 0x41])],
        ['zip (local)', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x41])],
        ['zip (empty)', Buffer.from([0x50, 0x4b, 0x05, 0x06, 0x41])],
        ['ELF', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x41])],
        ['PNG', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])],
        ['JPEG', Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
        ['PDF', Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n', 'ascii')],
        ['xz', Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])],
        ['bzip2', Buffer.from('BZh91AY&SY', 'ascii')],
        ['zstd', Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x20])],
        ['7z', Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])],
        ['POSIX tar', tarBuf],
        ['SQLite', Buffer.from('SQLite format 3\0extra', 'binary')],
        ['Wasm', Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])],
      ];

      for (const [label, buf] of magicSamples) {
        assert.equal(isProbablyBinaryBuffer(buf), true, `expected ${label} magic header to be binary`);
      }
    });

    it('detects NUL bytes and >25% control bytes within the 8,192-byte sample window', () => {
      assert.equal(isProbablyBinaryBuffer(Buffer.from('abc\0def', 'binary')), true);

      // 25% control bytes -> not binary; 26% -> binary
      const atThreshold = Buffer.concat([Buffer.alloc(25, 0x01), Buffer.alloc(75, 0x41)]);
      const overThreshold = Buffer.concat([Buffer.alloc(26, 0x01), Buffer.alloc(74, 0x41)]);
      assert.equal(isProbablyBinaryBuffer(atThreshold), false);
      assert.equal(isProbablyBinaryBuffer(overThreshold), true);
    });

    it('rejects magic-header binary files in sandbox-kernel-tools read_file and edit_file', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'hi0-binary-tools-'));
      try {
        // Pure-ASCII PDF header has no NUL or control bytes, so detection relies on magic headers
        writeFileSync(join(dir, 'doc.pdf'), '%PDF-1.7\n1 0 obj\n(hello)\nendobj\n', 'ascii');
        const tools = createSandboxKernelTools({
          checkControlGate: () => 'AGENT_CONTROL',
          getWorkspaceRoot: () => dir,
        });
        const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
        const ctx = {
          signal: new AbortController().signal,
          executionId: 'call_bin_1',
          sessionId: 'sess_bin_1',
        };

        const readRes = (await byName.read_file!.execute({ path: '/workspace/doc.pdf' }, ctx)) as {
          isError?: boolean;
          text?: string;
        };
        assert.equal(readRes.isError, true);
        assert.match(readRes.text ?? '', /BINARY_FILE/);

        const editRes = (await byName.edit_file!.execute(
          { path: '/workspace/doc.pdf', old_string: 'hello', new_string: 'world' },
          ctx,
        )) as { isError?: boolean; text?: string };
        assert.equal(editRes.isError, true);
        assert.match(editRes.text ?? '', /BINARY_FILE/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

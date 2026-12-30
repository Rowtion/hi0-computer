import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createAbortError, isAbortError, lstatOrNull } from '../src/runtime-utils.js';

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
});

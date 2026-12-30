import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { FxAgentHostTool, FxToolContext, FxToolResult } from 'libfx';
import { createSandboxKernelTools, MAX_READ_FILE_BYTES } from '../src/sandbox-kernel-tools.js';

const CHUNK_SIZE = 64 * 1024;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-read-stream-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeToolContext(): FxToolContext {
  return {
    signal: new AbortController().signal,
    executionId: 'call_stream_1',
    sessionId: 'sess_stream_1',
  };
}

function getReadFileTool(ws: string): FxAgentHostTool {
  const tools = createSandboxKernelTools({
    checkControlGate: () => 'AGENT_CONTROL',
    getWorkspaceRoot: () => ws,
  });
  const readTool = tools.find((t) => t.name === 'read_file');
  assert.ok(readTool, 'read_file tool must be registered');
  return readTool;
}

function asText(res: unknown): string {
  if (typeof res === 'string') return res;
  if (res && typeof res === 'object' && 'text' in res && typeof (res as FxToolResult).text === 'string') {
    return (res as FxToolResult).text;
  }
  return JSON.stringify(res);
}

function isErrorResult(res: unknown): boolean {
  return Boolean(
    res &&
      typeof res === 'object' &&
      (res as FxToolResult).type === 'libfx.tool-result' &&
      (res as FxToolResult).isError === true,
  );
}

async function trackBytesRead<T>(fn: () => Promise<T> | T): Promise<{ result: T; bytesRead: number }> {
  const origOpen = fsPromises.open;
  let bytesRead = 0;
  fsPromises.open = (async (...args: Parameters<typeof fsPromises.open>) => {
    const handle = await origOpen(...args);
    const origRead = handle.read.bind(handle);
    handle.read = (async (...rArgs: Parameters<typeof handle.read>) => {
      const res = await origRead(...rArgs);
      bytesRead += res.bytesRead;
      return res;
    }) as typeof handle.read;
    return handle;
  }) as typeof fsPromises.open;

  try {
    const result = await fn();
    return { result, bytesRead };
  } finally {
    fsPromises.open = origOpen;
  }
}

describe('read_file 64 KiB chunked streaming', () => {
  it('handles CRLF split across a 64 KiB chunk boundary and preserves bare CR', async () => {
    const ws = makeTempDir('crlf-boundary');
    // Line 1 is 65,535 bytes ('a' * 65534 + '\r'), so '\r' is at offset 65535 (end of chunk 1)
    // and '\n' is at offset 65536 (start of chunk 2).
    const line1Body = 'a'.repeat(CHUNK_SIZE - 1);
    const line2Body = 'after-crlf-boundary';
    const line3Body = 'bare\rcr-kept';
    const content = `${line1Body}\r\n${line2Body}\r\n${line3Body}`;
    assert.equal(Buffer.byteLength(`${line1Body}\r`, 'utf8'), CHUNK_SIZE);
    writeFileSync(join(ws, 'crlf.txt'), content, 'utf8');

    const readTool = getReadFileTool(ws);
    const ctx = makeToolContext();

    // Read lines 1-3 spanning the boundary
    const fullRes = asText(await readTool.execute({ path: 'crlf.txt', start_line: 1, line_count: 5 }, ctx));
    assert.ok(fullRes.includes(`1| ${line1Body}\n2| ${line2Body}\n3| ${line3Body}\n`));
    assert.ok(!fullRes.includes(`${line1Body}\r`), 'trailing CR before LF across chunks must be stripped');
    assert.match(fullRes, /\[\/workspace\/crlf\.txt: lines 1-3 of 3\]$/);

    // Also skip line 1 (with split CRLF) and read starting at line 2
    const skipRes = asText(await readTool.execute({ path: 'crlf.txt', start_line: 2, line_count: 2 }, ctx));
    assert.match(skipRes, /^2\| after-crlf-boundary\n3\| bare\rcr-kept\n\[\/workspace\/crlf\.txt: lines 2-3 of 3\]$/);
  });

  it('decodes multi-byte UTF-8 characters split across 64 KiB chunk boundaries cleanly', async () => {
    const ws = makeTempDir('utf8-boundary');
    // Place a 4-byte emoji (🚀 = F0 9F 9A 80) and 3-byte CJK (中 = E4 B8 AD) right across 64 KiB boundary
    // Line 1: 65,534 ASCII bytes + '🚀' (bytes 65534..65537 -> split 2 bytes in chunk 1, 2 bytes in chunk 2)
    const pad1 = 'x'.repeat(CHUNK_SIZE - 2);
    const emoji = '🚀';
    const cjk = '中文测试';
    const line1 = `${pad1}${emoji}${cjk}`;
    const line2 = 'second-line-ok';
    writeFileSync(join(ws, 'utf8.txt'), `${line1}\n${line2}\n`, 'utf8');

    const readTool = getReadFileTool(ws);
    const ctx = makeToolContext();
    const res = asText(await readTool.execute({ path: 'utf8.txt', start_line: 1, line_count: 3 }, ctx));

    assert.ok(!res.includes('\uFFFD'), 'must not contain UTF-8 replacement characters');
    assert.ok(res.includes(`${pad1}${emoji}${cjk}\n`), 'split 4-byte emoji must decode intact');
    assert.ok(res.includes('2| second-line-ok\n'));
    assert.ok(res.includes('3| \n'), 'trailing newline at EOF produces empty final line matching split');
    assert.match(res, /\[\/workspace\/utf8\.txt: lines 1-3 of 3\]$/);
  });

  it('clips a single ultra-long line over 128 KiB with UTF-8 safety and stops reading early', async () => {
    const ws = makeTempDir('long-line');
    // 2 MiB single line made of repeating 3-byte UTF-8 characters ('中')
    const singleLine = '中'.repeat(700_000);
    writeFileSync(join(ws, 'minified.txt'), singleLine, 'utf8');

    const readTool = getReadFileTool(ws);
    const ctx = makeToolContext();

    const { result, bytesRead } = await trackBytesRead(() =>
      readTool.execute({ path: 'minified.txt', start_line: 1, line_count: 10 }, ctx),
    );
    const text = asText(result);
    assert.equal(isErrorResult(result), false);
    assert.ok(
      Buffer.byteLength(text, 'utf8') <= MAX_READ_FILE_BYTES,
      `Expected <= ${MAX_READ_FILE_BYTES} bytes, got ${Buffer.byteLength(text, 'utf8')}`,
    );
    assert.ok(!text.includes('\uFFFD'), 'clipped UTF-8 line must not have replacement characters');
    assert.match(text, /\[line truncated at 128 KiB cap\]/);
    assert.match(text, /\[\/workspace\/minified\.txt: lines 1-1 of 1\+\]/);
    assert.match(text, /\[Output capped at 128 KiB; pass start_line=2 to continue\]/);
    assert.ok(
      bytesRead <= 192 * 1024,
      `Expected ultra-long single line read <= 192 KiB, got ${bytesRead} bytes`,
    );
  });

  it('rejects binary files in the first 8,192 bytes without reading the rest of a multi-MiB file', async () => {
    const ws = makeTempDir('binary-early');
    const buf = Buffer.alloc(4 * 1024 * 1024, 0x41);
    // Place NUL byte inside the first 8,192 bytes (at offset 4096)
    buf[4096] = 0x00;
    writeFileSync(join(ws, 'data.bin'), buf);

    const readTool = getReadFileTool(ws);
    const ctx = makeToolContext();

    const { result, bytesRead } = await trackBytesRead(() =>
      readTool.execute({ path: 'data.bin' }, ctx),
    );
    assert.equal(isErrorResult(result), true);
    assert.match(asText(result), /BINARY_FILE/);
    assert.ok(
      bytesRead <= CHUNK_SIZE,
      `Expected binary rejection to read <= 64 KiB, got ${bytesRead} bytes`,
    );
  });

  it('handles start_line past EOF and trailing newline footer semantics accurately', async () => {
    const ws = makeTempDir('past-eof');
    writeFileSync(join(ws, 'three.txt'), 'l1\nl2\nl3', 'utf8');
    writeFileSync(join(ws, 'three-nl.txt'), 'l1\nl2\nl3\n', 'utf8');

    const readTool = getReadFileTool(ws);
    const ctx = makeToolContext();

    const pastEof = asText(
      await readTool.execute({ path: 'three.txt', start_line: 50, line_count: 10 }, ctx),
    );
    assert.match(pastEof, /\/workspace\/three\.txt: start_line 4 is past end of file \(3 total lines\)\./);

    // Exact EOF without trailing newline -> no '+' and no 'Pass start_line'
    const exactNoNl = asText(
      await readTool.execute({ path: 'three.txt', start_line: 1, line_count: 3 }, ctx),
    );
    assert.match(exactNoNl, /\[\/workspace\/three\.txt: lines 1-3 of 3\]$/);
    assert.doesNotMatch(exactNoNl, /Pass start_line=/);

    // 3 lines requested on 3-line+trailing-newline file (4 lines total) -> exact total 4, no '+', prompts start_line=4
    const withTrailingNl = asText(
      await readTool.execute({ path: 'three-nl.txt', start_line: 1, line_count: 3 }, ctx),
    );
    assert.match(
      withTrailingNl,
      /\[\/workspace\/three-nl\.txt: lines 1-3 of 4\] \[Pass start_line=4 to read further\]$/,
    );
  });

  it('regression: reads far fewer than 16 MiB (<= 128 KiB) for start_line=1, line_count=250 on a multi-megabyte file', async () => {
    const ws = makeTempDir('multi-mb-regression');
    const line = `${'x'.repeat(95)}\n`; // 96 bytes per line -> 250 lines = 24,000 bytes
    const targetBytes = 4 * 1024 * 1024; // 4 MiB file
    const repeats = Math.ceil(targetBytes / line.length);
    writeFileSync(join(ws, 'huge.log'), line.repeat(repeats), 'utf8');

    const readTool = getReadFileTool(ws);
    const ctx = makeToolContext();

    const { result, bytesRead } = await trackBytesRead(() =>
      readTool.execute({ path: 'huge.log', start_line: 1, line_count: 250 }, ctx),
    );
    const text = asText(result);
    assert.equal(isErrorResult(result), false);
    assert.match(text, /  1\| x{95}/);
    assert.match(text, /250\| x{95}/);
    assert.doesNotMatch(text, /251\|/);
    assert.match(
      text,
      /\[\/workspace\/huge\.log: lines 1-250 of 250\+\] \[Pass start_line=251 to read further\]$/,
    );
    assert.ok(
      bytesRead <= 128 * 1024,
      `Regression: read_file read ${bytesRead} bytes on a 4 MiB file (expected <= 131072 bytes)`,
    );
  });
});

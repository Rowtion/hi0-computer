import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ControlState } from '@hi0/protocol';
import { createFxAgent, type FxAgentHostTool, type FxToolContext, type FxToolResult } from 'libfx';
import { local } from 'libfx/durable-local';
import {
  createSandboxKernelTools,
  HeadTailByteRing,
  MAX_GLOB_LISTED_MATCHES,
  MAX_IMAGE_FILE_BYTES,
  MAX_READ_FILE_BYTES,
  MAX_TOOL_RESULT_BYTES,
  type SandboxLinkedRoot,
  type SandboxShellExecOptions,
  type SandboxShellExecResult,
} from '../src/sandbox-kernel-tools.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-sandbox-tools-${prefix}-`));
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

function makeToolContext(signal?: AbortSignal): FxToolContext {
  return {
    signal: signal ?? new AbortController().signal,
    executionId: 'call_test_1',
    sessionId: 'sess_test_1',
  };
}

function getToolMap(tools: readonly FxAgentHostTool[]): Record<string, FxAgentHostTool> {
  return Object.fromEntries(tools.map((t) => [t.name, t]));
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

// Valid 1x1 transparent PNG (67 bytes)
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

describe('sandbox-kernel-tools (6 fx coding primitives + strict security jail)', () => {
  it('declares accurate idempotent & writes concurrency flags and never imports child_process', () => {
    const ws = makeTempDir('flags');
    const tools = createSandboxKernelTools({
      checkControlGate: () => 'AGENT_CONTROL',
      getWorkspaceRoot: () => ws,
    });

    assert.equal(tools.length, 6);
    const byName = getToolMap(tools);

    for (const readName of ['read_file', 'glob_files', 'grep_files']) {
      assert.equal(byName[readName]?.idempotent, true, `${readName} must be idempotent`);
      assert.equal(byName[readName]?.writes, false, `${readName} must declare writes: false`);
    }
    for (const writeName of ['edit_file', 'write_file', 'shell']) {
      assert.equal(byName[writeName]?.idempotent, false, `${writeName} must not be idempotent`);
      assert.equal(byName[writeName]?.writes, true, `${writeName} must declare writes: true`);
    }

    const srcFile = join(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      'src',
      'sandbox-kernel-tools.ts',
    );
    const sourceText = readFileSync(srcFile, 'utf8');
    assert.equal(
      /from\s+['"](?:node:)?child_process['"]|import\(['"](?:node:)?child_process['"]\)/.test(
        sourceText,
      ),
      false,
      'sandbox-kernel-tools.ts must never import node:child_process',
    );
  });

  it('fails closed with HUMAN_IN_CONTROL across all 6 tools whenever controlState !== AGENT_CONTROL', async () => {
    const ws = makeTempDir('control-gate');
    writeFileSync(join(ws, 'hello.txt'), 'initial\n', 'utf8');

    let currentState: ControlState = 'HUMAN_TAKEOVER';
    let containerCalls = 0;

    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => currentState,
        getWorkspaceRoot: () => ws,
        isContainerAvailable: () => true,
        execInContainer: async () => {
          containerCalls += 1;
          return { exitCode: 0, stdout: 'should-not-run', stderr: '' };
        },
      }),
    );

    const ctx = makeToolContext();
    for (const state of ['HUMAN_TAKEOVER', 'AWAITING_HUMAN', 'PAUSED'] as const) {
      currentState = state;

      const r1 = await tools.read_file!.execute({ path: 'hello.txt' }, ctx);
      const r2 = await tools.glob_files!.execute({ pattern: '*.txt' }, ctx);
      const r3 = await tools.grep_files!.execute({ pattern: 'initial' }, ctx);
      const r4 = await tools.edit_file!.execute(
        { path: 'hello.txt', old_string: 'initial', new_string: 'mutated' },
        ctx,
      );
      const r5 = await tools.write_file!.execute(
        { path: 'created.txt', content: 'blocked' },
        ctx,
      );
      const r6 = await tools.shell!.execute({ command: 'echo hi' }, ctx);

      for (const res of [r1, r2, r3, r4, r5, r6]) {
        assert.equal(isErrorResult(res), true);
        assert.match(asText(res), /HUMAN_IN_CONTROL/);
      }
    }

    assert.equal(readFileSync(join(ws, 'hello.txt'), 'utf8'), 'initial\n');
    assert.equal(existsSync(join(ws, 'created.txt')), false);
    assert.equal(containerCalls, 0);
  });

  it('blocks path traversal, host absolute paths, escaping symlinks, and dangling symlinks across all tools', async () => {
    const ws = makeTempDir('jail-ws');
    const outsideDir = makeTempDir('jail-outside');
    const outsideSecret = join(outsideDir, 'secret.txt');
    writeFileSync(outsideSecret, 'TOP_SECRET_HOST_DATA\n', 'utf8');
    writeFileSync(join(ws, 'inside.txt'), 'SAFE_INSIDE_DATA\n', 'utf8');

    // Plant escaping file symlink, escaping dir symlink, and dangling symlink pointing outside
    symlinkSync(outsideSecret, join(ws, 'escape_file.txt'));
    symlinkSync(outsideDir, join(ws, 'escape_dir'));
    const danglingOutsideTarget = join(outsideDir, 'created_via_dangling.txt');
    symlinkSync(danglingOutsideTarget, join(ws, 'dangling_link.txt'));

    // Internal cycle symlink must not hang glob_files or grep_files
    mkdirSync(join(ws, 'sub'), { recursive: true });
    writeFileSync(join(ws, 'sub', 'ok.ts'), 'export const ok = 1;\n', 'utf8');
    symlinkSync(ws, join(ws, 'sub', 'loop_root'));

    let lastExecCwd = '';
    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => ({ allowed: true, controlState: 'AGENT_CONTROL' }),
        getWorkspaceRoot: () => ws,
        isContainerAvailable: () => true,
        execInContainer: async (_cmd, opts) => {
          lastExecCwd = opts.cwd;
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        },
      }),
    );
    const ctx = makeToolContext();

    // 1. Path traversal & host paths
    for (const badPath of [
      '../outside.txt',
      '/workspace/../../etc/passwd',
      'sub/../../outside.txt',
      outsideSecret,
      '~/secret.txt',
      '/etc/hosts',
      '/projects/unlinked/file.txt',
      'C:\\Windows\\System32\\drivers\\etc\\hosts',
    ]) {
      const readRes = await tools.read_file!.execute({ path: badPath }, ctx);
      assert.equal(isErrorResult(readRes), true, `read_file must block ${badPath}`);
      assert.doesNotMatch(asText(readRes), /TOP_SECRET_HOST_DATA/);

      const writeRes = await tools.write_file!.execute({ path: badPath, content: 'pwn' }, ctx);
      assert.equal(isErrorResult(writeRes), true, `write_file must block ${badPath}`);
    }

    // 2. Escaping file & directory symlinks
    for (const symPath of ['escape_file.txt', 'escape_dir/secret.txt', '/workspace/escape_dir/secret.txt']) {
      const readRes = await tools.read_file!.execute({ path: symPath }, ctx);
      assert.equal(isErrorResult(readRes), true);
      assert.match(asText(readRes), /SANDBOX_SYMLINK_ESCAPED/);
      assert.doesNotMatch(asText(readRes), /TOP_SECRET_HOST_DATA/);

      const editRes = await tools.edit_file!.execute(
        { path: symPath, old_string: 'TOP_SECRET_HOST_DATA', new_string: 'PWNED' },
        ctx,
      );
      assert.equal(isErrorResult(editRes), true);
      assert.match(asText(editRes), /SANDBOX_SYMLINK_ESCAPED/);

      const writeRes = await tools.write_file!.execute({ path: symPath, content: 'PWNED' }, ctx);
      assert.equal(isErrorResult(writeRes), true);
      assert.match(asText(writeRes), /SANDBOX_SYMLINK_ESCAPED/);
    }
    assert.equal(readFileSync(outsideSecret, 'utf8'), 'TOP_SECRET_HOST_DATA\n');

    // 3. Dangling symlink pointing outside must never create the external target
    const danglingWrite = await tools.write_file!.execute(
      { path: 'dangling_link.txt', content: 'PWNED' },
      ctx,
    );
    assert.equal(isErrorResult(danglingWrite), true);
    assert.match(asText(danglingWrite), /SANDBOX_SYMLINK_ESCAPED/);
    assert.equal(existsSync(danglingOutsideTarget), false);

    // 4. glob_files and grep_files must skip escaping symlinks and handle internal cycles cleanly
    const globOut = asText(await tools.glob_files!.execute({ pattern: '**/*' }, ctx));
    assert.match(globOut, /\/workspace\/inside\.txt/);
    assert.match(globOut, /\/workspace\/sub\/ok\.ts/);
    assert.doesNotMatch(globOut, /secret\.txt/);

    const grepSecret = asText(
      await tools.grep_files!.execute({ pattern: 'TOP_SECRET_HOST_DATA' }, ctx),
    );
    assert.match(grepSecret, /No matches found/);

    // 5. shell cwd confinement
    const badShellCwd = await tools.shell!.execute(
      { command: 'pwd', cwd: '/workspace/../../etc' },
      ctx,
    );
    assert.equal(isErrorResult(badShellCwd), true);
    assert.match(asText(badShellCwd), /SANDBOX_PATH_ESCAPED/);
    assert.equal(lastExecCwd, '');

    const goodShellCwd = await tools.shell!.execute({ command: 'pwd', cwd: 'sub' }, ctx);
    assert.equal(isErrorResult(goodShellCwd), false);
    assert.equal(lastExecCwd, '/workspace/sub');
  });

  it('supports explicitly linked /projects/<name> roots and enforces readOnly protection', async () => {
    const ws = makeTempDir('linked-ws');
    const rwRepo = makeTempDir('linked-rw');
    const roRepo = makeTempDir('linked-ro');
    writeFileSync(join(rwRepo, 'index.ts'), 'export const v = 1;\n', 'utf8');
    writeFileSync(join(roRepo, 'readme.md'), '# Read Only Docs\n', 'utf8');

    const linked: SandboxLinkedRoot[] = [
      { mountName: 'app', hostPath: rwRepo, readOnly: false },
      { mountName: 'docs', hostPath: roRepo, readOnly: true },
    ];

    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
        getLinkedRoots: () => linked,
      }),
    );
    const ctx = makeToolContext();

    // Read from read-only linked root succeeds
    const roRead = asText(await tools.read_file!.execute({ path: '/projects/docs/readme.md' }, ctx));
    assert.match(roRead, /# Read Only Docs/);

    // Write & edit on read-only linked root fail closed
    const roWrite = await tools.write_file!.execute(
      { path: '/projects/docs/new.md', content: 'nope' },
      ctx,
    );
    assert.equal(isErrorResult(roWrite), true);
    assert.match(asText(roWrite), /READ_ONLY_ROOT/);

    const roEdit = await tools.edit_file!.execute(
      { path: '/projects/docs/readme.md', old_string: 'Read Only', new_string: 'Writable' },
      ctx,
    );
    assert.equal(isErrorResult(roEdit), true);
    assert.match(asText(roEdit), /READ_ONLY_ROOT/);

    // Edit on writable linked root succeeds atomically
    const rwEdit = await tools.edit_file!.execute(
      { path: '/projects/app/index.ts', old_string: 'v = 1', new_string: 'v = 2' },
      ctx,
    );
    assert.equal(isErrorResult(rwEdit), false);
    assert.equal(readFileSync(join(rwRepo, 'index.ts'), 'utf8'), 'export const v = 2;\n');
  });

  it('read_file handles 1-based pagination, 128 KiB byte cap, and PNG/JPEG/GIF/WebP FxToolResult images <= 3.75 MiB', async () => {
    const ws = makeTempDir('read-file');
    const lines = Array.from({ length: 400 }, (_, i) => `line-${i + 1}`);
    writeFileSync(join(ws, 'sample.txt'), lines.join('\n'), 'utf8');

    // Huge >128 KiB text file
    const bigLines = Array.from({ length: 900 }, (_, i) => `row-${i + 1}-${'x'.repeat(300)}`);
    writeFileSync(join(ws, 'big.txt'), bigLines.join('\n'), 'utf8');

    // Valid PNG <= 3.75 MiB
    writeFileSync(join(ws, 'chart.png'), TINY_PNG_BYTES);

    // Oversized > 3.75 MiB PNG
    const oversizedPng = Buffer.alloc(MAX_IMAGE_FILE_BYTES + 1024, 0x41);
    TINY_PNG_BYTES.copy(oversizedPng, 0);
    writeFileSync(join(ws, 'huge.png'), oversizedPng);

    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
      }),
    );
    const ctx = makeToolContext();

    // Default 250 lines
    const firstPage = asText(await tools.read_file!.execute({ path: 'sample.txt' }, ctx));
    assert.match(firstPage, /1\| line-1/);
    assert.match(firstPage, /250\| line-250/);
    assert.doesNotMatch(firstPage, /251\| line-251/);
    assert.match(firstPage, /start_line=251/);

    // Explicit start_line & line_count
    const slicePage = asText(
      await tools.read_file!.execute({ path: '/workspace/sample.txt', start_line: 10, line_count: 3 }, ctx),
    );
    assert.match(slicePage, /10\| line-10\n11\| line-11\n12\| line-12/);

    // 128 KiB byte cap
    const bigRes = asText(
      await tools.read_file!.execute({ path: 'big.txt', start_line: 1, line_count: 1000 }, ctx),
    );
    assert.ok(
      Buffer.byteLength(bigRes, 'utf8') <= MAX_READ_FILE_BYTES,
      `Expected <= ${MAX_READ_FILE_BYTES} bytes, got ${Buffer.byteLength(bigRes, 'utf8')}`,
    );
    assert.match(bigRes, /128 KiB/);

    // PNG image returns libfx.tool-result
    const imgRes = (await tools.read_file!.execute({ path: 'chart.png' }, ctx)) as FxToolResult;
    assert.equal(imgRes.type, 'libfx.tool-result');
    assert.equal(imgRes.images.length, 1);
    assert.equal(imgRes.images[0]?.type, 'image');
    assert.equal(imgRes.images[0]?.mimeType, 'image/png');
    assert.equal((imgRes.images[0] as { mediaType?: string })?.mediaType, 'image/png');
    assert.equal(
      (imgRes.images[0] as { data?: string })?.data,
      TINY_PNG_BYTES.toString('base64'),
    );

    // Oversized image fails cleanly
    const hugeImgRes = await tools.read_file!.execute({ path: 'huge.png' }, ctx);
    assert.equal(isErrorResult(hugeImgRes), true);
    assert.match(asText(hugeImgRes), /IMAGE_TOO_LARGE/);
  });

  it('glob_files skips .git & node_modules by default unless named, supports count mode, and caps at 200 matches', async () => {
    const ws = makeTempDir('glob');
    mkdirSync(join(ws, '.git'), { recursive: true });
    mkdirSync(join(ws, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(ws, 'src'), { recursive: true });
    writeFileSync(join(ws, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(ws, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};\n');

    for (let i = 0; i < 235; i += 1) {
      writeFileSync(join(ws, 'src', `file_${String(i).padStart(3, '0')}.ts`), `export const n = ${i};\n`);
    }

    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
      }),
    );
    const ctx = makeToolContext();

    // Default skips .git & node_modules and caps listed matches at 200 with total count hint
    const allRes = asText(await tools.glob_files!.execute({ pattern: '**/*' }, ctx));
    assert.doesNotMatch(allRes, /\/\.git\//);
    assert.doesNotMatch(allRes, /\/node_modules\//);
    const listedPaths = allRes.split('\n').filter((l) => l.startsWith('/workspace/'));
    assert.equal(listedPaths.length, MAX_GLOB_LISTED_MATCHES);
    assert.match(allRes, /Showing 200 of 235 total matching files/);

    // Explicit pattern naming node_modules finds it
    const nmRes = asText(
      await tools.glob_files!.execute({ pattern: 'node_modules/**/*.js' }, ctx),
    );
    assert.match(nmRes, /\/workspace\/node_modules\/pkg\/index\.js/);

    // Count mode
    const countRes = asText(
      await tools.glob_files!.execute({ pattern: 'src/*.ts', mode: 'count' }, ctx),
    );
    assert.match(countRes, /235 matching files/);
  });

  it('grep_files performs literal plain-text search across modes, pagination, include globs, and context lines', async () => {
    const ws = makeTempDir('grep');
    mkdirSync(join(ws, 'src'), { recursive: true });
    writeFileSync(
      join(ws, 'src', 'alpha.ts'),
      ['const a = 1;', 'const special = "a+b*(c)?[0]";', 'const z = 2;'].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(ws, 'src', 'beta.md'),
      ['# Notes', 'SPECIAL literal token: a+b*(c)?[0]', 'End'].join('\n'),
      'utf8',
    );

    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
      }),
    );
    const ctx = makeToolContext();

    // Literal search with regex metacharacters + context_lines
    const literalRes = asText(
      await tools.grep_files!.execute(
        { pattern: 'a+b*(c)?[0]', context_lines: 1, include: '*.ts' },
        ctx,
      ),
    );
    assert.match(literalRes, /\/workspace\/src\/alpha\.ts-1- const a = 1;/);
    assert.match(literalRes, /\/workspace\/src\/alpha\.ts:2: const special = "a\+b\*\(c\)\?\[0\]";/);
    assert.doesNotMatch(literalRes, /beta\.md/);

    // Case-insensitive + files_with_matches + pagination
    const filesRes = asText(
      await tools.grep_files!.execute(
        { pattern: 'special', case_insensitive: true, mode: 'files_with_matches', head_limit: 1, offset: 1 },
        ctx,
      ),
    );
    assert.match(filesRes, /\/workspace\/src\/beta\.md/);
    assert.match(filesRes, /Showing 1 of 2 matching files/);

    // Count mode
    const countRes = asText(
      await tools.grep_files!.execute(
        { pattern: 'special', case_insensitive: true, mode: 'count' },
        ctx,
      ),
    );
    assert.match(countRes, /Total: 2 matches across 2 files/);
  });

  it('write_file and edit_file write atomically and emit clear recovery guidance on 0 or multiple matches', async () => {
    const ws = makeTempDir('edit-write');
    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
      }),
    );
    const ctx = makeToolContext();

    // write_file creates nested parent directories inside sandbox
    const wRes = await tools.write_file!.execute(
      {
        path: 'nested/dir/code.ts',
        content: 'const item = "foo";\nconst other = "foo";\n',
      },
      ctx,
    );
    assert.equal(isErrorResult(wRes), false);
    assert.equal(
      readFileSync(join(ws, 'nested', 'dir', 'code.ts'), 'utf8'),
      'const item = "foo";\nconst other = "foo";\n',
    );

    // 0 matches gives read_file recovery guidance
    const zeroMatch = await tools.edit_file!.execute(
      { path: 'nested/dir/code.ts', old_string: 'nonexistent', new_string: 'bar' },
      ctx,
    );
    assert.equal(isErrorResult(zeroMatch), true);
    assert.match(asText(zeroMatch), /0 matches found/);
    assert.match(asText(zeroMatch), /read_file/);

    // Ambiguous multi-match without replace_all reports line numbers and replace_all guidance
    const multiMatch = await tools.edit_file!.execute(
      { path: 'nested/dir/code.ts', old_string: '"foo"', new_string: '"bar"' },
      ctx,
    );
    assert.equal(isErrorResult(multiMatch), true);
    assert.match(asText(multiMatch), /matched 2 locations/);
    assert.match(asText(multiMatch), /lines 1, 2/);
    assert.match(asText(multiMatch), /replace_all: true/);

    // replace_all: true replaces all occurrences atomically
    const replaceAllRes = await tools.edit_file!.execute(
      {
        path: 'nested/dir/code.ts',
        old_string: '"foo"',
        new_string: '"bar"',
        replace_all: true,
      },
      ctx,
    );
    assert.equal(isErrorResult(replaceAllRes), false);
    assert.equal(
      readFileSync(join(ws, 'nested', 'dir', 'code.ts'), 'utf8'),
      'const item = "bar";\nconst other = "bar";\n',
    );
  });

  it('shell never falls back to host OS when offline, enforces 48 KiB UTF-8 head+tail budget, and honors AbortSignal', async () => {
    const ws = makeTempDir('shell');

    // 1. Offline container VM returns structured CONTAINER_OFFLINE error
    const offlineTools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
        isContainerAvailable: () => false,
      }),
    );
    const offlineRes = await offlineTools.shell!.execute(
      { command: 'uname -a' },
      makeToolContext(),
    );
    assert.equal(isErrorResult(offlineRes), true);
    assert.match(asText(offlineRes), /CONTAINER_OFFLINE/);
    assert.match(asText(offlineRes), /never falls back to the host OS/);

    // 2. Huge multi-byte UTF-8 stdout + stderr bounded strictly to <= 48 KiB with head & tail preserved
    const hugeOut =
      'HEAD_MARKER_START\n' +
      '中文日志🚀-ABCDEFGHIJKLMNOPQRSTUVWXYZ-0123456789\n'.repeat(4_000) +
      'TAIL_MARKER_END\n';
    const hugeErr = 'WARN_STDERR_LINE_🔥\n'.repeat(1_500);

    let activeBackendOpts: SandboxShellExecOptions | null = null;
    const onlineTools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
        isContainerAvailable: () => true,
        execInContainer: async (cmd, opts): Promise<SandboxShellExecResult> => {
          activeBackendOpts = opts;
          if (cmd === 'hang') {
            return await new Promise<SandboxShellExecResult>((resolveHang) => {
              opts.signal?.addEventListener(
                'abort',
                () =>
                  resolveHang({
                    exitCode: 130,
                    stdout: 'partial-before-cancel',
                    stderr: '',
                    aborted: true,
                  }),
                { once: true },
              );
            });
          }
          // Stream in chunks to exercise HeadTailByteRing UTF-8 boundary slicing
          for (let offset = 0; offset < hugeOut.length; offset += 4099) {
            opts.onChunk?.('stdout', hugeOut.slice(offset, offset + 4099));
          }
          opts.onChunk?.('stderr', hugeErr);
          return { exitCode: 0, stdout: hugeOut, stderr: hugeErr };
        },
      }),
    );

    const boundedRes = asText(
      await onlineTools.shell!.execute({ command: 'emit-huge' }, makeToolContext()),
    );
    const resultBytes = Buffer.byteLength(boundedRes, 'utf8');
    assert.ok(
      resultBytes <= MAX_TOOL_RESULT_BYTES,
      `Expected shell result <= ${MAX_TOOL_RESULT_BYTES} bytes, got ${resultBytes}`,
    );
    assert.match(boundedRes, /HEAD_MARKER_START/);
    assert.match(boundedRes, /TAIL_MARKER_END/);
    assert.match(boundedRes, /truncated/);
    assert.equal(boundedRes.includes('\uFFFD'), false, 'UTF-8 multi-byte chars must not corrupt');

    // 3. AbortSignal cancellation
    const abortCtrl = new AbortController();
    const pendingPromise = onlineTools.shell!.execute(
      { command: 'hang', timeout_ms: 30_000 },
      makeToolContext(abortCtrl.signal),
    );
    setTimeout(() => abortCtrl.abort(), 25);
    const cancelledRes = await pendingPromise;
    assert.equal(isErrorResult(cancelledRes), true);
    assert.match(asText(cancelledRes), /cancelled: true/);
    assert.ok(activeBackendOpts !== null);
  });

  it('shell suppresses losing race rejections after abort/timeout, drops late chunks, and propagates pre-abort rejections', async () => {
    const ws = makeTempDir('shell-race');
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      const chunkEvents: Array<{ stream?: string; chunk?: string }> = [];
      const deferredRejects: Array<(err: Error) => void> = [];
      let capturedOnChunk: SandboxShellExecOptions['onChunk'];
      let notifyExecStarted: (() => void) | null = null;
      const waitForExecStarted = () =>
        new Promise<void>((resolve) => {
          notifyExecStarted = resolve;
        });

      const tools = getToolMap(
        createSandboxKernelTools({
          checkControlGate: () => 'AGENT_CONTROL',
          getWorkspaceRoot: () => ws,
          isContainerAvailable: () => true,
          onActivity: (event) => {
            if (event.phase === 'chunk') {
              chunkEvents.push({ stream: event.stream, chunk: event.chunk });
            }
          },
          execInContainer: async (cmd, opts): Promise<SandboxShellExecResult> => {
            capturedOnChunk = opts.onChunk;
            if (cmd === 'fail-before-abort') {
              throw new Error('backend boom before abort');
            }
            if (cmd === 'normal-with-late-chunk') {
              opts.onChunk?.('stdout', 'before-resolve\n');
              return { exitCode: 0, stdout: 'before-resolve\n', stderr: '' };
            }
            return await new Promise<SandboxShellExecResult>((_resolve, reject) => {
              deferredRejects.push(reject);
              opts.onChunk?.('stdout', 'before-abort\n');
              opts.signal?.addEventListener(
                'abort',
                () => {
                  // Simulate synchronous flush from ShellDispatcher.abortRun during abort
                  opts.onChunk?.('stdout', 'sync-late-stdout\n');
                  opts.onChunk?.('stderr', 'sync-late-stderr\n');
                },
                { once: true },
              );
              const notify = notifyExecStarted;
              notifyExecStarted = null;
              notify?.();
            });
          },
        }),
      );

      // 1. Caller abort: delayed backend rejection must not trigger unhandledRejection,
      //    and synchronous + async late chunks must be dropped.
      const abortCtrl = new AbortController();
      const abortExecStarted = waitForExecStarted();
      const abortPromise = tools.shell!.execute(
        { command: 'hang-abort', timeout_ms: 30_000 },
        makeToolContext(abortCtrl.signal),
      );
      await abortExecStarted;
      abortCtrl.abort();
      const abortRes = await abortPromise;
      assert.equal(isErrorResult(abortRes), true);
      assert.match(asText(abortRes), /exit_code: 130/);
      assert.match(asText(abortRes), /cancelled: true/);
      assert.match(asText(abortRes), /before-abort/);
      assert.doesNotMatch(asText(abortRes), /sync-late-stdout/);
      assert.doesNotMatch(asText(abortRes), /sync-late-stderr/);

      // Trigger async late chunk and delayed rejection after abortWait has already settled
      capturedOnChunk?.('stdout', 'async-late-stdout\n');
      capturedOnChunk?.('stderr', 'async-late-stderr\n');
      const abortReject = deferredRejects.pop();
      assert.ok(abortReject, 'expected backend promise reject handle');
      abortReject(new Error('late rejection after abort'));
      await new Promise((resolve) => setTimeout(resolve, 25));

      assert.equal(unhandledRejections.length, 0);
      assert.deepEqual(chunkEvents, [{ stream: 'stdout', chunk: 'before-abort\n' }]);

      // 2. Timeout: delayed backend rejection must not trigger unhandledRejection,
      //    and late chunks must be dropped.
      chunkEvents.length = 0;
      const keepAlive = setTimeout(() => undefined, 2_000);
      let timeoutRes: unknown;
      try {
        timeoutRes = await tools.shell!.execute(
          { command: 'hang-timeout', timeout_ms: 100 },
          makeToolContext(),
        );
      } finally {
        clearTimeout(keepAlive);
      }
      assert.equal(isErrorResult(timeoutRes), true);
      assert.match(asText(timeoutRes), /exit_code: 124/);
      assert.match(asText(timeoutRes), /timed_out: true/);
      assert.doesNotMatch(asText(timeoutRes), /sync-late-stdout/);

      capturedOnChunk?.('stderr', 'async-late-after-timeout\n');
      const timeoutReject = deferredRejects.pop();
      assert.ok(timeoutReject, 'expected backend promise reject handle on timeout');
      timeoutReject(new Error('late rejection after timeout'));
      await new Promise((resolve) => setTimeout(resolve, 25));

      assert.equal(unhandledRejections.length, 0);
      assert.deepEqual(chunkEvents, [{ stream: 'stdout', chunk: 'before-abort\n' }]);

      // 3. Normal completion: late chunks after settlement must be dropped.
      chunkEvents.length = 0;
      const normalRes = await tools.shell!.execute(
        { command: 'normal-with-late-chunk' },
        makeToolContext(),
      );
      assert.equal(isErrorResult(normalRes), false);
      capturedOnChunk?.('stdout', 'late-after-normal-resolve\n');
      assert.deepEqual(chunkEvents, [{ stream: 'stdout', chunk: 'before-resolve\n' }]);

      // 4. Pre-abort backend rejection must still propagate through Promise.race to wrapTool.
      const failRes = await tools.shell!.execute(
        { command: 'fail-before-abort' },
        makeToolContext(),
      );
      assert.equal(isErrorResult(failRes), true);
      assert.match(asText(failRes), /backend boom before abort/);
      assert.equal(unhandledRejections.length, 0);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });

  it('integrates end-to-end inside real libfx@0.0.20 createFxAgent (including SHA-256 image store on read_file)', async () => {
    const ws = makeTempDir('libfx-e2e');
    writeFileSync(join(ws, 'logo.png'), TINY_PNG_BYTES);
    writeFileSync(join(ws, 'note.txt'), 'hello from hi0 sandbox\n', 'utf8');

    const tools = createSandboxKernelTools({
      checkControlGate: () => 'AGENT_CONTROL',
      getWorkspaceRoot: () => ws,
    });

    let callStep = 0;
    const mockFetch = async (_url: string, init: RequestInit): Promise<Response> => {
      callStep += 1;
      const rawBody =
        typeof init.body === 'string'
          ? init.body
          : init.body instanceof Uint8Array
            ? Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength).toString(
                'utf8',
              )
            : init.body instanceof ArrayBuffer
              ? Buffer.from(init.body).toString('utf8')
              : String(init.body ?? '{}');
      const bodyObj = JSON.parse(rawBody || '{}') as {
        messages?: Array<Record<string, unknown>>;
      };

      if (callStep === 1) {
        // Model calls read_file on both note.txt and logo.png in parallel
        const sse = [
          `data: ${JSON.stringify({
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_read_txt',
                      type: 'function',
                      function: { name: 'read_file', arguments: JSON.stringify({ path: 'note.txt' }) },
                    },
                    {
                      index: 1,
                      id: 'call_read_png',
                      type: 'function',
                      function: { name: 'read_file', arguments: JSON.stringify({ path: 'logo.png' }) },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }

      // Verify second turn carries multimodal image block from libfx's out-of-band image store
      const serializedMsgs = JSON.stringify(bodyObj.messages ?? []);
      assert.match(serializedMsgs, /hello from hi0 sandbox/);
      assert.match(serializedMsgs, /image\/png/);

      const sse2 = [
        `data: ${JSON.stringify({
          id: 'chatcmpl-2',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Verified both text and PNG!' }, finish_reason: null }],
        })}\n\n`,
        `data: ${JSON.stringify({
          id: 'chatcmpl-2',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })}\n\n`,
        'data: [DONE]\n\n',
      ].join('');
      return new Response(sse2, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const durabilityDir = makeTempDir('libfx-durable');
    const agent = createFxAgent({
      durability: local({ dir: durabilityDir }),
      provider: {
        name: 'mock-openai',
        baseUrl: 'http://127.0.0.1:9/v1',
        models: {
          'mock-vision-model': {
            supportsToolUse: true,
            supportsVision: true,
          },
        },
      },
      apiKey: 'test-key',
      model: 'mock-vision-model',
      tools,
      fetch: mockFetch,
    });

    try {
      const sessionId = await agent.newSessionId();
      const session = agent.session(sessionId);
      const turn = await session.prompt('Read note.txt and logo.png');
      let reply = '';
      for await (const ev of turn) {
        if (ev.type === 'text_delta') {
          reply += ev.delta;
        }
      }
      const result = await turn.result;
      assert.equal(result.stopReason, 'end_turn');
      assert.equal(reply, 'Verified both text and PNG!');
      assert.equal(callStep, 2);
    } finally {
      await agent.close();
    }
  });

  it('keeps the event loop responsive to timers during parallel read_file, glob_files, and grep_files batches', async () => {
    const ws = makeTempDir('async-event-loop');
    const readDir = join(ws, 'reads');
    mkdirSync(readDir, { recursive: true });
    const bigText = 'export const line = "async sandbox kernel tool benchmark payload";\n'.repeat(2_000);
    for (let i = 0; i < 16; i += 1) {
      writeFileSync(join(readDir, `doc_${String(i).padStart(2, '0')}.txt`), bigText, 'utf8');
    }

    const treeDir = join(ws, 'tree');
    const mediumText = 'const payload = "searchable text content for async grep";\n'.repeat(120);
    for (let d = 0; d < 16; d += 1) {
      const sub = join(treeDir, `pkg_${String(d).padStart(2, '0')}`);
      mkdirSync(sub, { recursive: true });
      for (let f = 0; f < 16; f += 1) {
        const marker = f === 0 ? `\n// ASYNC_MARKER_${d}\n` : '';
        writeFileSync(join(sub, `file_${String(f).padStart(2, '0')}.ts`), mediumText + marker, 'utf8');
      }
    }

    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
      }),
    );

    const runWithTimerCheck = async (work: () => Promise<void>): Promise<number> => {
      let ticks = 0;
      const timer = setInterval(() => {
        ticks += 1;
      }, 1);
      try {
        await work();
      } finally {
        clearInterval(timer);
      }
      return ticks;
    };

    const readTicks = await runWithTimerCheck(async () => {
      const results = await Promise.all(
        Array.from({ length: 16 }, (_, i) =>
          tools.read_file!.execute(
            { path: `reads/doc_${String(i).padStart(2, '0')}.txt`, start_line: 1, line_count: 20 },
            makeToolContext(),
          ),
        ),
      );
      for (const res of results) {
        assert.equal(isErrorResult(res), false);
        assert.match(asText(res), /1\| export const line/);
      }
    });
    assert.ok(readTicks >= 1, `Expected event-loop timer ticks during 16x read_file, got ${readTicks}`);

    const globAndGrepTicks = await runWithTimerCheck(async () => {
      const [globRes, grepRes] = await Promise.all([
        tools.glob_files!.execute({ pattern: '**/*.ts', path: 'tree', mode: 'count' }, makeToolContext()),
        tools.grep_files!.execute({ pattern: 'ASYNC_MARKER_', path: 'tree', mode: 'count' }, makeToolContext()),
      ]);
      assert.match(asText(globRes), /256 matching files/);
      assert.match(asText(grepRes), /Total: 16 matches across 16 files/);
    });
    assert.ok(
      globAndGrepTicks >= 1,
      `Expected event-loop timer ticks during parallel glob_files + grep_files, got ${globAndGrepTicks}`,
    );
  });

  it('honors AbortSignal mid-scan in glob_files and grep_files without stalling', async () => {
    const ws = makeTempDir('async-abort');
    const body = 'const line = "hello world";\n'.repeat(200) + 'TARGET_HIT\n';
    for (let d = 0; d < 24; d += 1) {
      const sub = join(ws, `dir_${String(d).padStart(2, '0')}`);
      mkdirSync(sub, { recursive: true });
      for (let f = 0; f < 16; f += 1) {
        writeFileSync(join(sub, `f_${String(f).padStart(2, '0')}.ts`), body, 'utf8');
      }
    }

    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
      }),
    );

    // 1. Pre-aborted signal returns immediately with 0 matches
    const preAborted = new AbortController();
    preAborted.abort();
    const preGlob = asText(
      await tools.glob_files!.execute(
        { pattern: '**/*.ts', mode: 'count' },
        makeToolContext(preAborted.signal),
      ),
    );
    assert.match(preGlob, /0 matching files/);

    const preGrep = asText(
      await tools.grep_files!.execute(
        { pattern: 'TARGET_HIT', mode: 'count' },
        makeToolContext(preAborted.signal),
      ),
    );
    assert.match(preGrep, /No matches found/);

    // 2. Mid-scan abort fired from timer cancels in-flight grep_files cleanly
    const midAbort = new AbortController();
    const abortTimer = setTimeout(() => midAbort.abort(), 2);
    try {
      const midGrep = await tools.grep_files!.execute(
        { pattern: 'TARGET_HIT', mode: 'count' },
        makeToolContext(midAbort.signal),
      );
      assert.equal(isErrorResult(midGrep), false);
      const text = asText(midGrep);
      // Should either report no matches or fewer than all 384 files (or complete cleanly if ultra-fast)
      assert.ok(
        /No matches found/.test(text) || /Total: \d+ matches across \d+ files/.test(text),
        `Unexpected aborted grep output: ${text}`,
      );
    } finally {
      clearTimeout(abortTimer);
    }
  });

  it('produces deterministic relPosixPath ordering in glob_files and grep_files under concurrency', async () => {
    const ws = makeTempDir('deterministic-order');
    const paths = [
      'z/last.ts',
      'a/first.ts',
      'a/nested/deep.ts',
      'm/mid_2.ts',
      'm/mid_1.ts',
      'b/item.ts',
    ];
    for (const rel of paths) {
      const full = join(ws, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, `// file ${rel}\nexport const token = "DETERMINISTIC_MATCH";\n`, 'utf8');
    }

    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
      }),
    );

    const globRuns = await Promise.all(
      Array.from({ length: 6 }, () =>
        tools.glob_files!.execute({ pattern: '**/*.ts' }, makeToolContext()),
      ),
    );
    const expectedGlobOrder = [
      '/workspace/a/first.ts',
      '/workspace/a/nested/deep.ts',
      '/workspace/b/item.ts',
      '/workspace/m/mid_1.ts',
      '/workspace/m/mid_2.ts',
      '/workspace/z/last.ts',
    ];
    for (const res of globRuns) {
      const listed = asText(res)
        .split('\n')
        .filter((l) => l.startsWith('/workspace/'));
      assert.deepEqual(listed, expectedGlobOrder);
    }

    const grepRuns = await Promise.all(
      Array.from({ length: 6 }, () =>
        tools.grep_files!.execute(
          { pattern: 'DETERMINISTIC_MATCH', mode: 'files_with_matches' },
          makeToolContext(),
        ),
      ),
    );
    for (const res of grepRuns) {
      const listed = asText(res)
        .split('\n')
        .filter((l) => l.startsWith('/workspace/'));
      assert.deepEqual(listed, expectedGlobOrder);
    }
  });

  it('handles single-open read_file edge cases: directories, short/empty files, and internal vs escaping symlinks', async () => {
    const ws = makeTempDir('single-open-edge');
    const outside = makeTempDir('single-open-outside');
    mkdirSync(join(ws, 'subdir'), { recursive: true });
    writeFileSync(join(ws, 'empty.txt'), '', 'utf8');
    writeFileSync(join(ws, 'short.txt'), 'hi!', 'utf8');
    writeFileSync(join(ws, 'subdir', 'target.txt'), 'internal symlink target\n', 'utf8');
    symlinkSync(join(ws, 'subdir', 'target.txt'), join(ws, 'internal_link.txt'));
    writeFileSync(join(outside, 'secret.txt'), 'outside secret\n', 'utf8');
    symlinkSync(join(outside, 'secret.txt'), join(ws, 'outside_link.txt'));

    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
      }),
    );
    const ctx = makeToolContext();

    // Directory maps to IS_DIRECTORY
    const dirRes = await tools.read_file!.execute({ path: 'subdir' }, ctx);
    assert.equal(isErrorResult(dirRes), true);
    assert.match(asText(dirRes), /IS_DIRECTORY/);

    // Empty file
    const emptyRes = await tools.read_file!.execute({ path: 'empty.txt' }, ctx);
    assert.equal(isErrorResult(emptyRes), false);
    assert.match(asText(emptyRes), /empty file, 0 lines/);

    // Short file (< 32 bytes header)
    const shortRes = await tools.read_file!.execute({ path: 'short.txt' }, ctx);
    assert.equal(isErrorResult(shortRes), false);
    assert.match(asText(shortRes), /1\| hi!/);

    // Valid internal symlink succeeds
    const internalRes = await tools.read_file!.execute({ path: 'internal_link.txt' }, ctx);
    assert.equal(isErrorResult(internalRes), false);
    assert.match(asText(internalRes), /1\| internal symlink target/);

    // Escaping symlink fails closed
    const escapeRes = await tools.read_file!.execute({ path: 'outside_link.txt' }, ctx);
    assert.equal(isErrorResult(escapeRes), true);
    assert.match(asText(escapeRes), /SANDBOX_SYMLINK_ESCAPED/);
  });

  it('shell exposes optional description for timeline readability, prefers it in onActivity, and guides Code Mode synergy', async () => {
    const ws = makeTempDir('shell-desc');
    const events: Array<{ phase: string; toolName: string; summary?: string }> = [];
    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
        isContainerAvailable: () => true,
        execInContainer: async () => ({ exitCode: 0, stdout: 'ok\n', stderr: '' }),
        onActivity: (ev) => {
          events.push({ phase: ev.phase, toolName: ev.toolName, summary: ev.summary });
        },
      }),
    );

    const shellTool = tools.shell!;
    assert.match(shellTool.description, /hi0_execute/);
    assert.match(shellTool.description, /write_file/);
    const schema = shellTool.inputSchema as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    assert.ok(schema.properties?.description, 'shell inputSchema must include optional description');
    assert.equal(schema.required?.includes('description'), false, 'description must remain optional');

    const ctx = makeToolContext();
    await shellTool.execute(
      { command: 'uv pip install pandas scipy', description: '安装 Python 数据分析依赖' },
      ctx,
    );
    await shellTool.execute({ command: 'python3 --version' }, ctx);

    assert.equal(events.length, 4);
    assert.deepEqual(events[0], {
      phase: 'start',
      toolName: 'shell',
      summary: '安装 Python 数据分析依赖',
    });
    assert.deepEqual(events[1], {
      phase: 'done',
      toolName: 'shell',
      summary: '安装 Python 数据分析依赖',
    });
    assert.deepEqual(events[2], {
      phase: 'start',
      toolName: 'shell',
      summary: 'shell python3 --version',
    });
    assert.deepEqual(events[3], {
      phase: 'done',
      toolName: 'shell',
      summary: 'shell python3 --version',
    });
  });

  it('grep_files early-exits with deterministic relPosixPath ordering and explicit truncation footers', async () => {
    const ws = makeTempDir('grep-early-exit');
    // Create 32 files (more than GREP_FILE_CONCURRENCY=8) with varying sizes so workers finish out of order
    for (let i = 0; i < 32; i += 1) {
      const name = `f_${String(i).padStart(2, '0')}.txt`;
      const pad = i % 2 === 0 ? 'x'.repeat(32_768) + '\n' : '';
      writeFileSync(
        join(ws, name),
        `${pad}header ${i}\nNEEDLE_TOKEN hit_one_${i} and NEEDLE_TOKEN hit_two_${i}\nfooter ${i}\n`,
        'utf8',
      );
    }

    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
      }),
    );

    // 1. files_with_matches early exit under concurrent invocations must stay deterministic
    const fwmRuns = await Promise.all(
      Array.from({ length: 6 }, () =>
        tools.grep_files!.execute(
          { pattern: 'NEEDLE_TOKEN', mode: 'files_with_matches', offset: 2, head_limit: 4 },
          makeToolContext(),
        ),
      ),
    );
    const expectedFiles = [
      '/workspace/f_02.txt',
      '/workspace/f_03.txt',
      '/workspace/f_04.txt',
      '/workspace/f_05.txt',
    ];
    for (const res of fwmRuns) {
      const text = asText(res);
      const listed = text.split('\n').filter((l) => l.startsWith('/workspace/'));
      assert.deepEqual(listed, expectedFiles);
      assert.match(text, /\[Showing 4 of 7\+ matching files \(truncated;/);
    }

    // 2. matches mode early exit with deterministic ordering and truncated footer
    const matchRuns = await Promise.all(
      Array.from({ length: 6 }, () =>
        tools.grep_files!.execute(
          { pattern: 'NEEDLE_TOKEN', mode: 'matches', offset: 1, head_limit: 3 },
          makeToolContext(),
        ),
      ),
    );
    for (const res of matchRuns) {
      const text = asText(res);
      const lines = text.split('\n').filter((l) => l.startsWith('/workspace/'));
      assert.equal(lines.length, 3);
      assert.match(lines[0]!, /^\/workspace\/f_01\.txt:2: NEEDLE_TOKEN hit_one_1/);
      assert.match(lines[1]!, /^\/workspace\/f_02\.txt:3: NEEDLE_TOKEN hit_one_2/);
      assert.match(lines[2]!, /^\/workspace\/f_03\.txt:2: NEEDLE_TOKEN hit_one_3/);
      assert.match(text, /\[Showing 3 of 5\+ matching lines \(truncated;/);
    }

    // 3. Full scan (head_limit >= total) emits exact non-truncated footers
    const fullFilesRes = asText(
      await tools.grep_files!.execute(
        { pattern: 'NEEDLE_TOKEN', mode: 'files_with_matches', head_limit: 50 },
        makeToolContext(),
      ),
    );
    assert.match(fullFilesRes, /\[Showing 32 of 32 matching files\]$/);
    assert.doesNotMatch(fullFilesRes, /truncated/);

    const fullMatchesRes = asText(
      await tools.grep_files!.execute(
        { pattern: 'NEEDLE_TOKEN', mode: 'matches', head_limit: 50 },
        makeToolContext(),
      ),
    );
    assert.match(
      fullMatchesRes,
      /\[Showing 32 of 32 matching lines \(64 occurrences across 32 files\)\]$/,
    );
    assert.doesNotMatch(fullMatchesRes, /truncated/);

    // 4. count mode always scans all files and reports exact occurrence totals
    const countRes = asText(
      await tools.grep_files!.execute(
        { pattern: 'NEEDLE_TOKEN', mode: 'count', head_limit: 3, offset: 0 },
        makeToolContext(),
      ),
    );
    assert.match(countRes, /\/workspace\/f_00\.txt: 2/);
    assert.match(countRes, /\[Total: 64 matches across 32 files\]$/);

    // 5. Per-file block cap in matches mode on a single file with many matching lines
    writeFileSync(
      join(ws, 'many.log'),
      Array.from({ length: 25 }, (_, i) => `row ${i + 1} MANY_LINE_HIT`).join('\n') + '\n',
      'utf8',
    );
    const cappedSingleRes = asText(
      await tools.grep_files!.execute(
        { pattern: 'MANY_LINE_HIT', path: 'many.log', offset: 1, head_limit: 3 },
        makeToolContext(),
      ),
    );
    assert.match(cappedSingleRes, /\/workspace\/many\.log:2: row 2 MANY_LINE_HIT/);
    assert.match(cappedSingleRes, /\/workspace\/many\.log:3: row 3 MANY_LINE_HIT/);
    assert.match(cappedSingleRes, /\/workspace\/many\.log:4: row 4 MANY_LINE_HIT/);
    assert.match(cappedSingleRes, /\[Showing 3 of 5\+ matching lines \(truncated;/);
  });

  it('grep_files handles CRLF/LF line numbers, context lines, line clamping, ASCII/non-ASCII case-insensitive search, and newline patterns', async () => {
    const ws = makeTempDir('grep-edge-cases');
    // CRLF file with leading empty line, adjacent hits, and trailing CRLF
    writeFileSync(
      join(ws, 'crlf.txt'),
      '\r\nalpha hit_here\r\nbeta hit_here\r\ngamma\r\n',
      'utf8',
    );
    // LF file with long line (> 500 chars) and mixed ASCII/non-ASCII case variants
    const longLine = `prefix_${'A'.repeat(520)}_LONG_MARKER_tail`;
    writeFileSync(
      join(ws, 'unicode.txt'),
      [
        'line 1: Café au lait',
        'line 2: Привет мир',
        'line 3: İstanbul then UPPER_ASCII_TOKEN',
        longLine,
      ].join('\n'),
      'utf8',
    );

    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
      }),
    );
    const ctx = makeToolContext();

    // 1. CRLF line numbers and context_lines (including leading empty line 1 and adjacent ':' markers)
    const crlfRes = asText(
      await tools.grep_files!.execute(
        { pattern: 'hit_here', path: 'crlf.txt', context_lines: 1 },
        ctx,
      ),
    );
    assert.doesNotMatch(crlfRes, /\r/);
    assert.ok(crlfRes.includes('/workspace/crlf.txt-1- \n/workspace/crlf.txt:2: alpha hit_here\n/workspace/crlf.txt:3: beta hit_here'));
    assert.ok(crlfRes.includes('\n--\n'));
    assert.ok(crlfRes.includes('/workspace/crlf.txt:2: alpha hit_here\n/workspace/crlf.txt:3: beta hit_here\n/workspace/crlf.txt-4- gamma'));
    assert.match(crlfRes, /\[Showing 2 of 2 matching lines \(2 occurrences across 1 files\)\]/);

    // 2. 500-character line clamping on long LF line
    const longRes = asText(
      await tools.grep_files!.execute({ pattern: 'LONG_MARKER', path: 'unicode.txt' }, ctx),
    );
    const longMatchLine = longRes.split('\n')[0]!;
    assert.match(longMatchLine, /^\/workspace\/unicode\.txt:4: prefix_A+/);
    const textPart = longMatchLine.slice('/workspace/unicode.txt:4: '.length);
    assert.equal(textPart.length, 500);

    // 3. Case-insensitive ASCII (including line containing length-changing 'İ' before the ASCII match)
    const asciiCiRes = asText(
      await tools.grep_files!.execute(
        { pattern: 'upper_ascii_token', path: 'unicode.txt', case_insensitive: true },
        ctx,
      ),
    );
    assert.match(asciiCiRes, /\/workspace\/unicode\.txt:3: line 3: İstanbul then UPPER_ASCII_TOKEN/);

    const asciiCiFilesRes = asText(
      await tools.grep_files!.execute(
        { pattern: 'upper_ascii_token', case_insensitive: true, mode: 'files_with_matches' },
        ctx,
      ),
    );
    assert.match(asciiCiFilesRes, /\/workspace\/unicode\.txt/);

    // 4. Case-insensitive non-ASCII (Latin accented + Cyrillic)
    const cafeRes = asText(
      await tools.grep_files!.execute(
        { pattern: 'CAFÉ', case_insensitive: true },
        ctx,
      ),
    );
    assert.match(cafeRes, /\/workspace\/unicode\.txt:1: line 1: Café au lait/);

    const cyrillicRes = asText(
      await tools.grep_files!.execute(
        { pattern: 'привет', case_insensitive: true, mode: 'count' },
        ctx,
      ),
    );
    assert.match(cyrillicRes, /\/workspace\/unicode\.txt: 1/);
    assert.match(cyrillicRes, /\[Total: 1 matches across 1 files\]/);

    // 5. Patterns containing \n or \r must return zero matches in all modes
    for (const badPattern of ['alpha hit_here\nbeta', 'alpha hit_here\r\nbeta', 'gamma\r']) {
      for (const mode of ['matches', 'files_with_matches', 'count'] as const) {
        const res = asText(
          await tools.grep_files!.execute({ pattern: badPattern, mode }, ctx),
        );
        assert.match(res, /^No matches found for /);
      }
    }
  });

  it('HeadTailByteRing circular tail matches baseline semantics across wraps, exact/large chunks, UTF-8 splits, small budgets, and repeated renders', async () => {
    // Reference oracle preserving exact original Buffer.concat tail behavior
    function makeExpectedTail(chunks: string[], maxKeptBytes: number): {
      totalBytes: number;
      head: Buffer;
      tail: Buffer;
    } {
      const headCap = Math.ceil(maxKeptBytes * 0.5);
      const tailCap = Math.max(1024, maxKeptBytes - headCap);
      const headChunks: Buffer[] = [];
      let headBytes = 0;
      let tailBuf: Buffer = Buffer.alloc(0);
      let totalBytes = 0;
      for (const chunk of chunks) {
        if (!chunk) continue;
        const buf = Buffer.from(chunk, 'utf8');
        if (buf.length === 0) continue;
        totalBytes += buf.length;
        let overflow: Buffer | null = null;
        if (headBytes < headCap) {
          const need = headCap - headBytes;
          if (buf.length <= need) {
            headChunks.push(buf);
            headBytes += buf.length;
            continue;
          }
          headChunks.push(buf.subarray(0, need));
          headBytes += need;
          overflow = buf.subarray(need);
        } else {
          overflow = buf;
        }
        if (overflow.length >= tailCap) {
          tailBuf = Buffer.from(overflow.subarray(overflow.length - tailCap));
        } else if (tailBuf.length + overflow.length <= tailCap) {
          tailBuf = Buffer.concat([tailBuf, overflow]);
        } else {
          const keepOld = tailCap - overflow.length;
          tailBuf = Buffer.concat([tailBuf.subarray(tailBuf.length - keepOld), overflow], tailCap);
        }
      }
      return { totalBytes, head: Buffer.concat(headChunks, headBytes), tail: tailBuf };
    }

    // 1. Empty and head-only outputs (no tail writes)
    const smallRing = new HeadTailByteRing(2048);
    smallRing.append('');
    assert.equal(smallRing.getTotalBytes(), 0);
    assert.equal(smallRing.render(2048), '');
    smallRing.append('hello ');
    smallRing.append('');
    smallRing.append('world');
    assert.equal(smallRing.getTotalBytes(), 11);
    assert.equal(smallRing.render(2048), 'hello world');
    assert.equal(smallRing.render(2048), 'hello world');

    // 2. Unwrapped tail (totalBytes <= headBytes + tailLen)
    const unwrappedRing = new HeadTailByteRing(2048); // headCap=1024, tailCap=1024
    const headPart = 'H'.repeat(1024);
    const tailPart = 'T'.repeat(500);
    unwrappedRing.append(headPart);
    unwrappedRing.append(tailPart);
    assert.equal(unwrappedRing.getTotalBytes(), 1524);
    assert.equal(unwrappedRing.render(2048), headPart + tailPart);
    const truncatedUnwrapped = unwrappedRing.render(400);
    assert.ok(Buffer.byteLength(truncatedUnwrapped, 'utf8') <= 400);
    assert.match(truncatedUnwrapped, /truncated/);

    // 3. Exact tailCap fill (tailWritePos wraps cleanly to 0)
    const exactRing = new HeadTailByteRing(2048); // headCap=1024, tailCap=1024
    exactRing.append('A'.repeat(1024));
    exactRing.append('B'.repeat(400));
    exactRing.append('C'.repeat(624)); // total tail = 1024 exact
    assert.equal(exactRing.getTotalBytes(), 2048);
    assert.equal(exactRing.render(2048), 'A'.repeat(1024) + 'B'.repeat(400) + 'C'.repeat(624));
    // One more exact tailCap chunk overwrites full ring (tailWritePos === 0, totalBytes > head+tail)
    exactRing.append('D'.repeat(1024));
    assert.equal(exactRing.getTotalBytes(), 3072);
    const exactRendered = exactRing.render(2048);
    assert.ok(exactRendered.startsWith('A'.repeat(900)));
    assert.ok(exactRendered.endsWith('D'.repeat(900)));
    assert.match(exactRendered, /truncated/);

    // 4. Multi-wrap with varied chunk sizes + chunks larger than tailCap
    const wrapRing = new HeadTailByteRing(2048); // headCap=1024, tailCap=1024
    const wrapChunks: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      // Prime-ish sizes so writes repeatedly straddle the circular wrap boundary
      const token = `[${String(i).padStart(3, '0')}:${'x'.repeat((i * 37) % 193)}]`;
      wrapChunks.push(token);
      wrapRing.append(token);
    }
    const oracle1 = makeExpectedTail(wrapChunks, 2048);
    assert.equal(wrapRing.getTotalBytes(), oracle1.totalBytes);
    const rendered1 = wrapRing.render(2048);
    const rendered1Repeat = wrapRing.render(2048);
    assert.equal(rendered1, rendered1Repeat, 'repeated render() calls must be identical');
    const tailSnippet1 = oracle1.tail.subarray(oracle1.tail.length - 512).toString('utf8');
    assert.ok(rendered1.endsWith(tailSnippet1), 'wrapped tail must match oracle byte-for-byte');

    // Follow wrapped state with a chunk larger than tailCap, then more small wrapping chunks
    const hugeChunk = `HUGE_START_${'Z'.repeat(1500)}_HUGE_END`;
    wrapChunks.push(hugeChunk);
    wrapRing.append(hugeChunk);
    for (let i = 0; i < 15; i += 1) {
      const token = `<post-${i}-${'y'.repeat(113)}>`;
      wrapChunks.push(token);
      wrapRing.append(token);
    }
    const oracle2 = makeExpectedTail(wrapChunks, 2048);
    assert.equal(wrapRing.getTotalBytes(), oracle2.totalBytes);
    const rendered2 = wrapRing.render(2048);
    const tailSnippet2 = oracle2.tail.subarray(oracle2.tail.length - 512).toString('utf8');
    assert.ok(rendered2.endsWith(tailSnippet2), 'post-huge wrapped tail must match oracle');

    // 5. Small budgetBytes values below reserve + 16 (reserve = 88 -> <= 104)
    for (const smallBudget of [16, 64, 104]) {
      const smallRendered = wrapRing.render(smallBudget);
      assert.ok(Buffer.byteLength(smallRendered, 'utf8') <= smallBudget);
      assert.equal(smallRendered.includes('\uFFFD'), false);
    }

    // 6. Multi-byte UTF-8 characters split across circular wrap boundary
    const utf8Ring = new HeadTailByteRing(2048); // headCap=1024, tailCap=1024
    utf8Ring.append('HEAD_UTF8_🚀中文\n');
    const utf8Line = '🚀中文🔥éß-0123456789\n'; // 4+3+3+4+2+2+12 = 30 bytes (not dividing 1024)
    for (let i = 0; i < 200; i += 1) {
      utf8Ring.append(utf8Line);
    }
    utf8Ring.append('TAIL_UTF8_END_🎉');
    const utf8Rendered = utf8Ring.render(2048);
    assert.ok(Buffer.byteLength(utf8Rendered, 'utf8') <= 2048);
    assert.equal(utf8Rendered.includes('\uFFFD'), false, 'UTF-8 wrap must not emit replacement char');
    assert.ok(utf8Rendered.startsWith('HEAD_UTF8_🚀中文\n'));
    assert.ok(utf8Rendered.endsWith('TAIL_UTF8_END_🎉'));

    // 7. End-to-end shell streaming with many small chunks
    const ws = makeTempDir('shell-many-chunks');
    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
        isContainerAvailable: () => true,
        execInContainer: async (_cmd, opts): Promise<SandboxShellExecResult> => {
          opts.onChunk?.('stdout', 'SHELL_HEAD_START\n');
          const chunk = 'line-payload-中文-🚀-0123456789abcdef-0123456789abcdef-0123456789abcdef-0123456789abcdef\n';
          for (let i = 0; i < 2_000; i += 1) {
            opts.onChunk?.('stdout', chunk);
          }
          opts.onChunk?.('stdout', 'SHELL_TAIL_FINAL\n');
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      }),
    );
    const shellRes = asText(await tools.shell!.execute({ command: 'many-chunks' }, makeToolContext()));
    assert.ok(Buffer.byteLength(shellRes, 'utf8') <= MAX_TOOL_RESULT_BYTES);
    assert.match(shellRes, /SHELL_HEAD_START/);
    assert.match(shellRes, /SHELL_TAIL_FINAL/);
    assert.match(shellRes, /truncated/);
    assert.equal(shellRes.includes('\uFFFD'), false);
  });

  it('glob_files prunes non-matching directories and avoids redundant realpath on regular subdirectories', async (t) => {
    const ws = makeTempDir('glob-prune');
    mkdirSync(join(ws, 'src', 'nested'), { recursive: true });
    mkdirSync(join(ws, 'tests', 'sub'), { recursive: true });
    mkdirSync(join(ws, 'docs', 'deep', 'more'), { recursive: true });
    mkdirSync(join(ws, 'packages', 'alpha', 'src'), { recursive: true });
    mkdirSync(join(ws, 'packages', 'beta', 'src'), { recursive: true });
    mkdirSync(join(ws, 'packages', 'beta', 'other'), { recursive: true });

    writeFileSync(join(ws, 'root.ts'), 'export const root = 1;\n', 'utf8');
    writeFileSync(join(ws, 'root.md'), '# root\n', 'utf8');
    writeFileSync(join(ws, 'src', 'index.ts'), 'export const idx = 1;\n', 'utf8');
    writeFileSync(join(ws, 'src', 'nested', 'deep.ts'), 'export const deep = 1;\n', 'utf8');
    writeFileSync(join(ws, 'src', 'nested', 'deep.md'), '# deep\n', 'utf8');
    writeFileSync(join(ws, 'tests', 'a.ts'), 'export const a = 1;\n', 'utf8');
    writeFileSync(join(ws, 'tests', 'sub', 'b.ts'), 'export const b = 1;\n', 'utf8');
    writeFileSync(join(ws, 'docs', 'guide.md'), '# guide\n', 'utf8');
    writeFileSync(join(ws, 'docs', 'deep', 'more', 'file.ts'), 'export const f = 1;\n', 'utf8');
    writeFileSync(join(ws, 'packages', 'alpha', 'src', 'entry.ts'), 'export const e1 = 1;\n', 'utf8');
    writeFileSync(join(ws, 'packages', 'beta', 'src', 'entry.ts'), 'export const e2 = 1;\n', 'utf8');
    writeFileSync(join(ws, 'packages', 'beta', 'other', 'skip.ts'), 'export const s = 1;\n', 'utf8');

    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
      }),
    );
    const ctx = makeToolContext();

    const readdirMock = t.mock.method(fsPromises, 'readdir');
    const realpathMock = t.mock.method(fsPromises, 'realpath');

    const resetCounters = () => {
      readdirMock.mock.resetCalls();
      realpathMock.mock.resetCalls();
    };

    const extractPaths = (out: string): string[] =>
      out.split('\n').filter((line) => line.startsWith('/workspace/'));

    // 1. Shallow glob (*.ts) reads only root directory and performs no per-subdir realpath
    resetCounters();
    const shallowOut = asText(await tools.glob_files!.execute({ pattern: '*.ts' }, ctx));
    assert.deepEqual(extractPaths(shallowOut), ['/workspace/root.ts']);
    assert.equal(readdirMock.mock.callCount(), 1);
    assert.ok(
      realpathMock.mock.callCount() <= 3,
      `Expected <= 3 realpath calls, got ${realpathMock.mock.callCount()}`,
    );

    // 2. Prefix-scoped glob (src/*.ts) and leading ./ or / variants read only root + src
    for (const pattern of ['src/*.ts', './src/*.ts', '/src/*.ts']) {
      resetCounters();
      const prefixOut = asText(await tools.glob_files!.execute({ pattern }, ctx));
      assert.deepEqual(extractPaths(prefixOut), ['/workspace/src/index.ts']);
      assert.equal(readdirMock.mock.callCount(), 2, `Expected 2 readdir calls for ${pattern}`);
    }

    // 3. Brace glob ({src,tests}/*.ts) reads only root, src, tests in deterministic sorted order
    resetCounters();
    const braceOut = asText(await tools.glob_files!.execute({ pattern: '{src,tests}/*.ts' }, ctx));
    assert.deepEqual(extractPaths(braceOut), ['/workspace/src/index.ts', '/workspace/tests/a.ts']);
    assert.equal(readdirMock.mock.callCount(), 3);

    // 4. ** matching zero directories (src/**/index.ts) and nested (src/**/*.ts)
    resetCounters();
    const zeroDirOut = asText(await tools.glob_files!.execute({ pattern: 'src/**/index.ts' }, ctx));
    assert.deepEqual(extractPaths(zeroDirOut), ['/workspace/src/index.ts']);
    assert.equal(readdirMock.mock.callCount(), 3); // root, src, src/nested

    resetCounters();
    const prefixGlobstarOut = asText(await tools.glob_files!.execute({ pattern: 'src/**/*.ts' }, ctx));
    assert.deepEqual(extractPaths(prefixGlobstarOut), [
      '/workspace/src/index.ts',
      '/workspace/src/nested/deep.ts',
    ]);
    assert.equal(readdirMock.mock.callCount(), 3);

    // 5. Wildcard prefix + ** (packages/*/src/**/*.ts) skips unrelated trees and sibling dirs
    resetCounters();
    const pkgOut = asText(
      await tools.glob_files!.execute({ pattern: 'packages/*/src/**/*.ts' }, ctx),
    );
    assert.deepEqual(extractPaths(pkgOut), [
      '/workspace/packages/alpha/src/entry.ts',
      '/workspace/packages/beta/src/entry.ts',
    ]);
    // root, packages, packages/alpha, packages/alpha/src, packages/beta, packages/beta/src
    assert.equal(readdirMock.mock.callCount(), 6);

    // 6. Full-tree **/*.ts walks all regular dirs without calling realpath per regular subdir
    resetCounters();
    const fullOut = asText(await tools.glob_files!.execute({ pattern: '**/*.ts' }, ctx));
    assert.deepEqual(extractPaths(fullOut), [
      '/workspace/docs/deep/more/file.ts',
      '/workspace/packages/alpha/src/entry.ts',
      '/workspace/packages/beta/other/skip.ts',
      '/workspace/packages/beta/src/entry.ts',
      '/workspace/root.ts',
      '/workspace/src/index.ts',
      '/workspace/src/nested/deep.ts',
      '/workspace/tests/a.ts',
      '/workspace/tests/sub/b.ts',
    ]);
    assert.equal(readdirMock.mock.callCount(), 14);
    assert.ok(
      realpathMock.mock.callCount() <= 3,
      `Expected <= 3 realpath calls for full regular-dir walk, got ${realpathMock.mock.callCount()}`,
    );
  });

  it('grep_files prunes directories for path-scoped includes and descends all directories for basename includes', async (t) => {
    const ws = makeTempDir('grep-prune');
    mkdirSync(join(ws, 'src', 'sub'), { recursive: true });
    mkdirSync(join(ws, 'docs', 'sub'), { recursive: true });

    writeFileSync(join(ws, 'root.ts'), 'const token = "MATCH_ME";\n', 'utf8');
    writeFileSync(join(ws, 'src', 'a.ts'), 'const token = "MATCH_ME";\n', 'utf8');
    writeFileSync(join(ws, 'src', 'sub', 'b.ts'), 'const token = "MATCH_ME";\n', 'utf8');
    writeFileSync(join(ws, 'docs', 'c.ts'), 'const token = "MATCH_ME";\n', 'utf8');
    writeFileSync(join(ws, 'docs', 'sub', 'd.ts'), 'const token = "MATCH_ME";\n', 'utf8');
    writeFileSync(join(ws, 'docs', 'notes.md'), 'MATCH_ME\n', 'utf8');

    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
      }),
    );
    const ctx = makeToolContext();

    const readdirMock = t.mock.method(fsPromises, 'readdir');
    const realpathMock = t.mock.method(fsPromises, 'realpath');

    // 1. Basename-only include (*.ts) must descend all directories and stay sorted
    readdirMock.mock.resetCalls();
    realpathMock.mock.resetCalls();
    const basenameRes = asText(
      await tools.grep_files!.execute(
        { pattern: 'MATCH_ME', include: '*.ts', mode: 'files_with_matches' },
        ctx,
      ),
    );
    const basenameFiles = basenameRes.split('\n').filter((line) => line.startsWith('/workspace/'));
    assert.deepEqual(basenameFiles, [
      '/workspace/docs/c.ts',
      '/workspace/docs/sub/d.ts',
      '/workspace/root.ts',
      '/workspace/src/a.ts',
      '/workspace/src/sub/b.ts',
    ]);
    assert.equal(readdirMock.mock.callCount(), 5);
    assert.ok(
      realpathMock.mock.callCount() <= 3,
      `Expected <= 3 realpath calls for basename grep walk, got ${realpathMock.mock.callCount()}`,
    );

    // 2. Path-scoped include (src/**/*.ts) prunes docs/ entirely
    readdirMock.mock.resetCalls();
    const scopedRes = asText(
      await tools.grep_files!.execute(
        { pattern: 'MATCH_ME', include: 'src/**/*.ts', mode: 'files_with_matches' },
        ctx,
      ),
    );
    const scopedFiles = scopedRes.split('\n').filter((line) => line.startsWith('/workspace/'));
    assert.deepEqual(scopedFiles, ['/workspace/src/a.ts', '/workspace/src/sub/b.ts']);
    assert.equal(readdirMock.mock.callCount(), 3); // root, src, src/sub

    // 3. Single-file grep_files honors include filter
    const singleMatch = asText(
      await tools.grep_files!.execute(
        { pattern: 'MATCH_ME', path: 'src/a.ts', include: '*.ts', mode: 'files_with_matches' },
        ctx,
      ),
    );
    assert.match(singleMatch, /\/workspace\/src\/a\.ts/);

    const singleMiss = asText(
      await tools.grep_files!.execute(
        { pattern: 'MATCH_ME', path: 'src/a.ts', include: '*.md', mode: 'files_with_matches' },
        ctx,
      ),
    );
    assert.match(singleMiss, /^No matches found/);
  });

  it('glob_files and grep_files preserve symlink confinement, cycle safety, and visitedDirs accuracy under pruning', async () => {
    const ws = makeTempDir('prune-symlink-ws');
    const outsideDir = makeTempDir('prune-symlink-outside');
    const outsideSecret = join(outsideDir, 'secret.ts');
    writeFileSync(outsideSecret, 'export const secret = "SECRET_TOKEN";\n', 'utf8');

    mkdirSync(join(ws, 'src', 'target'), { recursive: true });
    writeFileSync(join(ws, 'src', 'target', 'file.ts'), 'export const safe = "SAFE_TOKEN";\n', 'utf8');

    // Pruned symlink appearing lexicographically before `src` points to `src/target`;
    // pruning `aaa_link` must not mark `src/target` as visited.
    symlinkSync(join(ws, 'src', 'target'), join(ws, 'aaa_link'));
    // Escaping symlinks inside matching prefix must remain blocked
    symlinkSync(outsideDir, join(ws, 'src', 'escape_dir'));
    symlinkSync(outsideSecret, join(ws, 'src', 'escape_file.ts'));
    // Internal symlink cycle inside matching prefix must not hang
    symlinkSync(join(ws, 'src'), join(ws, 'src', 'loop'));

    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
      }),
    );
    const ctx = makeToolContext();

    const globOut = asText(await tools.glob_files!.execute({ pattern: 'src/**/*.ts' }, ctx));
    const globPaths = globOut.split('\n').filter((line) => line.startsWith('/workspace/'));
    assert.deepEqual(globPaths, ['/workspace/src/target/file.ts']);

    const grepSecret = asText(
      await tools.grep_files!.execute({ pattern: 'SECRET_TOKEN', include: 'src/**/*.ts' }, ctx),
    );
    assert.match(grepSecret, /^No matches found/);

    const grepSafe = asText(
      await tools.grep_files!.execute(
        { pattern: 'SAFE_TOKEN', include: 'src/**/*.ts', mode: 'files_with_matches' },
        ctx,
      ),
    );
    assert.match(grepSafe, /\/workspace\/src\/target\/file\.ts/);
  });

  it('caches canonical roots with in-flight deduplication, TTL expiry, and skips linked roots on /workspace reads and default-cwd shell', async (t) => {
    const ws = makeTempDir('cache-ws');
    const deepDir = join(ws, 'a', 'b', 'c', 'd', 'e');
    mkdirSync(deepDir, { recursive: true });
    writeFileSync(join(deepDir, 'target.txt'), 'hello cached root\n', 'utf8');

    const linkedDirs = [
      makeTempDir('cache-proj-0'),
      makeTempDir('cache-proj-1'),
      makeTempDir('cache-proj-2'),
    ];
    const linked: SandboxLinkedRoot[] = linkedDirs.map((dir, i) => ({
      mountName: `proj_${i}`,
      hostPath: dir,
    }));

    let linkedCalls = 0;
    let fakeNow = Date.now();
    t.mock.method(Date, 'now', () => fakeNow);

    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
        getLinkedRoots: () => {
          linkedCalls += 1;
          return linked;
        },
        isContainerAvailable: () => true,
        execInContainer: async (_cmd, opts) => ({ exitCode: 0, stdout: opts.cwd, stderr: '' }),
      }),
    );
    const ctx = makeToolContext();

    const statMock = t.mock.method(fsPromises, 'stat');
    const lstatMock = t.mock.method(fsPromises, 'lstat');
    const realpathMock = t.mock.method(fsPromises, 'realpath');
    const accessMock = t.mock.method(fsPromises, 'access');

    // 1. Cold parallel batch: workspace root resolved once via in-flight dedup,
    // fast path uses 1 lstat + 1 realpath per read, linked roots untouched.
    const batchResults = await Promise.all(
      Array.from({ length: 8 }, () =>
        tools.read_file!.execute({ path: 'a/b/c/d/e/target.txt' }, ctx),
      ),
    );
    for (const res of batchResults) {
      assert.equal(isErrorResult(res), false);
      assert.match(asText(res), /hello cached root/);
    }
    assert.equal(linkedCalls, 0, 'workspace reads must not call getLinkedRoots()');
    assert.equal(accessMock.mock.callCount(), 0, 'must not call fsPromises.access');
    assert.equal(statMock.mock.callCount(), 1, 'in-flight dedup must stat /workspace once');
    assert.equal(lstatMock.mock.callCount(), 8, 'fast path must lstat once per read');
    assert.equal(
      realpathMock.mock.callCount(),
      9,
      '1 realpath for /workspace root + 1 fast-path realpath per read',
    );
    for (const call of statMock.mock.calls) {
      const arg = String(call.arguments[0]);
      for (const dir of linkedDirs) {
        assert.equal(arg.startsWith(dir), false, `must not stat linked root ${dir}`);
      }
    }

    // 2. Warm cache hit for read_file and default-cwd shell: 0 root stats, 0 linked calls.
    statMock.mock.resetCalls();
    lstatMock.mock.resetCalls();
    realpathMock.mock.resetCalls();

    const warmRead = await tools.read_file!.execute({ path: 'a/b/c/d/e/target.txt' }, ctx);
    assert.equal(isErrorResult(warmRead), false);
    assert.equal(statMock.mock.callCount(), 0, 'warm read_file must hit workspace root cache');
    assert.equal(lstatMock.mock.callCount(), 1);
    assert.equal(realpathMock.mock.callCount(), 1);
    assert.equal(linkedCalls, 0);

    statMock.mock.resetCalls();
    lstatMock.mock.resetCalls();
    realpathMock.mock.resetCalls();

    const shellRes = await tools.shell!.execute({ command: 'pwd' }, ctx);
    assert.equal(isErrorResult(shellRes), false);
    assert.match(asText(shellRes), /cwd: \/workspace/);
    assert.equal(statMock.mock.callCount(), 0, 'warm default-cwd shell must not stat');
    assert.equal(lstatMock.mock.callCount(), 0);
    assert.equal(realpathMock.mock.callCount(), 0);
    assert.equal(linkedCalls, 0, 'default-cwd shell must not call getLinkedRoots()');

    // 3. TTL expiry re-canonicalizes /workspace on next call.
    fakeNow += 2_500;
    const afterTtl = await tools.read_file!.execute({ path: 'a/b/c/d/e/target.txt' }, ctx);
    assert.equal(isErrorResult(afterTtl), false);
    assert.equal(statMock.mock.callCount(), 1, 'expired root cache must re-stat /workspace');
    assert.equal(linkedCalls, 0);
  });

  it('applies live linked-root additions, removals, and readOnly toggles immediately despite caching', async () => {
    const ws = makeTempDir('live-roots-ws');
    const projA = makeTempDir('live-roots-a');
    const projB = makeTempDir('live-roots-b');
    writeFileSync(join(projA, 'a.txt'), 'alpha-v1\n', 'utf8');
    writeFileSync(join(projB, 'b.txt'), 'beta-v1\n', 'utf8');

    let linked: SandboxLinkedRoot[] = [{ mountName: 'alpha', hostPath: projA, readOnly: false }];
    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
        getLinkedRoots: () => linked,
        isContainerAvailable: () => true,
        execInContainer: async (_cmd, opts) => ({ exitCode: 0, stdout: opts.cwd, stderr: '' }),
      }),
    );
    const ctx = makeToolContext();

    // Populate cache for alpha
    const readA = await tools.read_file!.execute({ path: '/projects/alpha/a.txt' }, ctx);
    assert.equal(isErrorResult(readA), false);
    assert.match(asText(readA), /alpha-v1/);

    // Toggle readOnly -> true immediately blocks writes & edits
    linked = [{ mountName: 'alpha', hostPath: projA, readOnly: true }];
    const blockedWrite = await tools.write_file!.execute(
      { path: '/projects/alpha/new.txt', content: 'nope' },
      ctx,
    );
    assert.equal(isErrorResult(blockedWrite), true);
    assert.match(asText(blockedWrite), /READ_ONLY_ROOT/);

    const blockedEdit = await tools.edit_file!.execute(
      { path: '/projects/alpha/a.txt', old_string: 'alpha-v1', new_string: 'alpha-v2' },
      ctx,
    );
    assert.equal(isErrorResult(blockedEdit), true);
    assert.match(asText(blockedEdit), /READ_ONLY_ROOT/);

    // Toggle readOnly -> false immediately permits edits
    linked = [{ mountName: 'alpha', hostPath: projA, readOnly: false }];
    const allowedEdit = await tools.edit_file!.execute(
      { path: '/projects/alpha/a.txt', old_string: 'alpha-v1', new_string: 'alpha-v2' },
      ctx,
    );
    assert.equal(isErrorResult(allowedEdit), false);
    assert.equal(readFileSync(join(projA, 'a.txt'), 'utf8'), 'alpha-v2\n');

    // Add beta dynamically
    linked = [
      { mountName: 'alpha', hostPath: projA, readOnly: false },
      { mountName: 'beta', hostPath: projB, readOnly: false },
    ];
    const readB = await tools.read_file!.execute({ path: '/projects/beta/b.txt' }, ctx);
    assert.equal(isErrorResult(readB), false);
    assert.match(asText(readB), /beta-v1/);

    // Remove alpha dynamically
    linked = [{ mountName: 'beta', hostPath: projB, readOnly: false }];
    const removedRead = await tools.read_file!.execute({ path: '/projects/alpha/a.txt' }, ctx);
    assert.equal(isErrorResult(removedRead), true);
    assert.match(asText(removedRead), /SANDBOX_PATH_ESCAPED/);

    const removedShell = await tools.shell!.execute(
      { command: 'pwd', cwd: '/projects/alpha' },
      ctx,
    );
    assert.equal(isErrorResult(removedShell), true);
    assert.match(asText(removedShell), /SANDBOX_PATH_ESCAPED/);
  });

  it('lazily loads all roots for cross-root symlinks, rejects escaping symlinks, and rejects invalid prefixes before filesystem I/O', async (t) => {
    const ws = makeTempDir('cross-root-ws');
    const proj = makeTempDir('cross-root-proj');
    const outside = makeTempDir('cross-root-outside');

    writeFileSync(join(proj, 'shared.txt'), 'from-linked-project\n', 'utf8');
    writeFileSync(join(outside, 'secret.txt'), 'outside-secret\n', 'utf8');

    symlinkSync(proj, join(ws, 'to_proj'));
    symlinkSync(outside, join(ws, 'to_outside'));
    symlinkSync(join(outside, 'secret.txt'), join(ws, 'escape_leaf.txt'));

    let projReadOnly = false;
    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
        getLinkedRoots: () => [{ mountName: 'proj', hostPath: proj, readOnly: projReadOnly }],
        isContainerAvailable: () => true,
        execInContainer: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
      }),
    );
    const ctx = makeToolContext();

    // 1. Invalid path prefixes rejected before touching the filesystem
    const statMock = t.mock.method(fsPromises, 'stat');
    const lstatMock = t.mock.method(fsPromises, 'lstat');
    const realpathMock = t.mock.method(fsPromises, 'realpath');

    for (const badPath of ['/etc/passwd', '../escape.txt', '~/secret.txt', 'C:\\Windows\\win.ini']) {
      const res = await tools.read_file!.execute({ path: badPath }, ctx);
      assert.equal(isErrorResult(res), true);
      assert.match(asText(res), /SANDBOX_PATH_ESCAPED/);
    }
    const badShell = await tools.shell!.execute({ command: 'pwd', cwd: '/etc' }, ctx);
    assert.equal(isErrorResult(badShell), true);
    assert.match(asText(badShell), /SANDBOX_PATH_ESCAPED/);

    assert.equal(statMock.mock.callCount(), 0, 'invalid paths must not stat');
    assert.equal(lstatMock.mock.callCount(), 0, 'invalid paths must not lstat');
    assert.equal(realpathMock.mock.callCount(), 0, 'invalid paths must not realpath');

    // 2. Cross-root symlink from /workspace into linked /projects/proj succeeds
    const crossRead = await tools.read_file!.execute({ path: 'to_proj/shared.txt' }, ctx);
    assert.equal(isErrorResult(crossRead), false);
    assert.match(asText(crossRead), /from-linked-project/);

    const crossWrite = await tools.write_file!.execute(
      { path: 'to_proj/written.txt', content: 'cross-root-ok\n' },
      ctx,
    );
    assert.equal(isErrorResult(crossWrite), false);
    assert.equal(readFileSync(join(proj, 'written.txt'), 'utf8'), 'cross-root-ok\n');

    // When linked project becomes read-only, writing through the cross-root symlink is rejected
    projReadOnly = true;
    const crossRoWrite = await tools.write_file!.execute(
      { path: 'to_proj/blocked.txt', content: 'nope\n' },
      ctx,
    );
    assert.equal(isErrorResult(crossRoWrite), true);
    assert.match(asText(crossRoWrite), /SANDBOX_SYMLINK_ESCAPED/);

    // 3. Escaping symlinks (both ancestor dir and leaf) remain strictly rejected
    const escapeAncestor = await tools.read_file!.execute({ path: 'to_outside/secret.txt' }, ctx);
    assert.equal(isErrorResult(escapeAncestor), true);
    assert.match(asText(escapeAncestor), /SANDBOX_SYMLINK_ESCAPED/);

    const escapeLeaf = await tools.read_file!.execute({ path: 'escape_leaf.txt' }, ctx);
    assert.equal(isErrorResult(escapeLeaf), true);
    assert.match(asText(escapeLeaf), /SANDBOX_SYMLINK_ESCAPED/);
  });

  it('invalidates cached roots when a root directory is deleted or replaced on disk before TTL expiry', async () => {
    const parent = makeTempDir('invalidate-root-parent');
    const ws = join(parent, 'ws');
    const proj = join(parent, 'proj');
    mkdirSync(ws, { recursive: true });
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(ws, 'ok.txt'), 'ws-ok\n', 'utf8');
    writeFileSync(join(proj, 'ok.txt'), 'proj-ok\n', 'utf8');

    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
        getLinkedRoots: () => [{ mountName: 'temp', hostPath: proj, readOnly: false }],
      }),
    );
    const ctx = makeToolContext();

    // Warm both caches
    assert.equal(isErrorResult(await tools.read_file!.execute({ path: 'ok.txt' }, ctx)), false);
    assert.equal(
      isErrorResult(await tools.read_file!.execute({ path: '/projects/temp/ok.txt' }, ctx)),
      false,
    );

    // Delete linked root on disk before TTL expiry
    rmSync(proj, { recursive: true, force: true });
    const deletedRead = await tools.read_file!.execute({ path: '/projects/temp/ok.txt' }, ctx);
    assert.equal(isErrorResult(deletedRead), true);
    assert.match(asText(deletedRead), /SANDBOX_PATH_ESCAPED/);

    const deletedWrite = await tools.write_file!.execute(
      { path: '/projects/temp/new.txt', content: 'should-fail' },
      ctx,
    );
    assert.equal(isErrorResult(deletedWrite), true);
    assert.match(asText(deletedWrite), /SANDBOX_PATH_ESCAPED/);
    assert.equal(existsSync(proj), false, 'must not recreate deleted linked project root');

    // Replace workspace root directory with a regular file before TTL expiry
    rmSync(ws, { recursive: true, force: true });
    writeFileSync(ws, 'not-a-directory', 'utf8');
    const replacedWsRead = await tools.read_file!.execute({ path: 'ok.txt' }, ctx);
    assert.equal(isErrorResult(replacedWsRead), true);
    assert.match(asText(replacedWsRead), /SANDBOX_UNINITIALIZED/);
  });
});

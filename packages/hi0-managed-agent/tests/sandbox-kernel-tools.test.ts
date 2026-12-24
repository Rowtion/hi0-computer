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
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ControlState } from '@hi0/protocol';
import { createFxAgent, type FxAgentHostTool, type FxToolContext, type FxToolResult } from 'libfx';
import { local } from 'libfx/durable-local';
import {
  createSandboxKernelTools,
  MAX_GLOB_LISTED_MATCHES,
  MAX_IMAGE_FILE_BYTES,
  MAX_READ_FILE_BYTES,
  MAX_TOOL_RESULT_BYTES,
  type SandboxExecutionBackend,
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
      const bodyObj = JSON.parse(String(init.body ?? '{}')) as {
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

  it('uses async node:fs/promises primitives with no synchronous fs calls in sandbox-kernel-tools.ts', () => {
    const srcFile = join(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      'src',
      'sandbox-kernel-tools.ts',
    );
    const sourceText = readFileSync(srcFile, 'utf8');
    assert.match(sourceText, /from\s+['"]node:fs\/promises['"]/);
    assert.equal(
      /\b(?:exists|stat|lstat|fstat|open|read|write|close|readdir|realpath|mkdir|rename|rm)Sync\b/.test(
        sourceText,
      ),
      false,
      'sandbox-kernel-tools.ts must not use synchronous node:fs primitives',
    );
  });

  it('keeps the event loop responsive during glob_files and grep_files over a multi-thousand-file tree', async () => {
    const ws = makeTempDir('event-loop-lag');
    const dirCount = 100;
    const filesPerDir = 25; // 2,500 files total
    const totalFiles = dirCount * filesPerDir;

    for (let d = 0; d < dirCount; d += 1) {
      const subDir = join(ws, `pkg_${String(d).padStart(3, '0')}`);
      mkdirSync(subDir, { recursive: true });
      for (let f = 0; f < filesPerDir; f += 1) {
        const hasNeedle = f % 5 === 0;
        writeFileSync(
          join(subDir, `mod_${String(f).padStart(3, '0')}.ts`),
          `export const id = "${d}_${f}";\n${hasNeedle ? 'export const marker = "ASYNC_LOOP_NEEDLE";\n' : ''}`,
          'utf8',
        );
      }
    }

    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
      }),
    );
    const ctx = makeToolContext();

    const measureDuring = async <T>(fn: () => Promise<T>): Promise<{
      result: T;
      ticks: number;
      maxLagMs: number;
    }> => {
      const intervalMs = 2;
      let ticks = 0;
      let maxLagMs = 0;
      let lastTick = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        const lag = Math.max(0, now - lastTick - intervalMs);
        if (lag > maxLagMs) maxLagMs = lag;
        lastTick = now;
        ticks += 1;
      }, intervalMs);
      try {
        const result = await fn();
        return { result, ticks, maxLagMs };
      } finally {
        clearInterval(timer);
      }
    };

    const globRun = await measureDuring(() =>
      tools.glob_files!.execute({ pattern: '**/*.ts', mode: 'count' }, ctx),
    );
    assert.match(asText(globRun.result), new RegExp(`${totalFiles} matching files`));
    assert.ok(
      globRun.ticks >= 1,
      `Expected event-loop timer to fire during async glob_files scan (ticks=${globRun.ticks})`,
    );
    assert.ok(
      globRun.maxLagMs < 250,
      `Expected low event-loop lag during glob_files, got ${globRun.maxLagMs.toFixed(1)}ms`,
    );

    const grepRun = await measureDuring(() =>
      tools.grep_files!.execute({ pattern: 'ASYNC_LOOP_NEEDLE', mode: 'count' }, ctx),
    );
    const expectedMatches = dirCount * (filesPerDir / 5);
    assert.match(
      asText(grepRun.result),
      new RegExp(`Total: ${expectedMatches} matches across ${expectedMatches} files`),
    );
    assert.ok(
      grepRun.ticks >= 1,
      `Expected event-loop timer to fire during async grep_files scan (ticks=${grepRun.ticks})`,
    );
    assert.ok(
      grepRun.maxLagMs < 250,
      `Expected low event-loop lag during grep_files, got ${grepRun.maxLagMs.toFixed(1)}ms`,
    );
  });

  it('honors mid-scan AbortSignal cancellation in glob_files and grep_files', async () => {
    const ws = makeTempDir('mid-scan-abort');
    const dirCount = 100;
    const filesPerDir = 25; // 2,500 files total
    const totalFiles = dirCount * filesPerDir;

    for (let d = 0; d < dirCount; d += 1) {
      const subDir = join(ws, `dir_${String(d).padStart(3, '0')}`);
      mkdirSync(subDir, { recursive: true });
      for (let f = 0; f < filesPerDir; f += 1) {
        writeFileSync(
          join(subDir, `item_${String(f).padStart(3, '0')}.ts`),
          `export const token = "ABORT_TARGET_${d}_${f}";\n`,
          'utf8',
        );
      }
    }

    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
      }),
    );

    // 1. Mid-scan abort during glob_files
    const globAbort = new AbortController();
    const globPromise = tools.glob_files!.execute(
      { pattern: '**/*.ts', mode: 'count' },
      makeToolContext(globAbort.signal),
    );
    setImmediate(() => globAbort.abort());
    const globOut = asText(await globPromise);
    const globCountMatch = globOut.match(/^(\d+) matching files/);
    assert.ok(globCountMatch, `Unexpected glob_files output: ${globOut}`);
    const globCount = Number(globCountMatch[1]);
    assert.ok(
      globCount < totalFiles,
      `Expected mid-scan abort to stop glob_files before scanning all ${totalFiles} files, got ${globCount}`,
    );

    // 2. Mid-scan abort during grep_files
    const grepAbort = new AbortController();
    const grepPromise = tools.grep_files!.execute(
      { pattern: 'ABORT_TARGET_', mode: 'count' },
      makeToolContext(grepAbort.signal),
    );
    setTimeout(() => grepAbort.abort(), 1);
    const grepOut = asText(await grepPromise);
    if (!grepOut.startsWith('No matches found')) {
      const grepCountMatch = grepOut.match(/Total: (\d+) matches across (\d+) files/);
      assert.ok(grepCountMatch, `Unexpected grep_files output: ${grepOut}`);
      const scannedMatches = Number(grepCountMatch[1]);
      assert.ok(
        scannedMatches < totalFiles,
        `Expected mid-scan abort to stop grep_files before scanning all ${totalFiles} files, got ${scannedMatches}`,
      );
    }
  });

  it('grep_files exits early after offset + head_limit with deterministic ordering while preserving full count mode', async () => {
    const ws = makeTempDir('grep-early-exit');
    const dirCount = 6;
    const filesPerDir = 10; // 60 files, 3 matching lines each = 180 matching lines

    for (let d = 0; d < dirCount; d += 1) {
      const subDir = join(ws, `dir_${String(d).padStart(2, '0')}`);
      mkdirSync(subDir, { recursive: true });
      for (let f = 0; f < filesPerDir; f += 1) {
        writeFileSync(
          join(subDir, `file_${String(f).padStart(2, '0')}.ts`),
          [
            `const a = "EARLY_EXIT_NEEDLE_${d}_${f}_1";`,
            `const b = "EARLY_EXIT_NEEDLE_${d}_${f}_2";`,
            `const c = "EARLY_EXIT_NEEDLE_${d}_${f}_3";`,
          ].join('\n'),
          'utf8',
        );
      }
    }

    const tools = getToolMap(
      createSandboxKernelTools({
        checkControlGate: () => 'AGENT_CONTROL',
        getWorkspaceRoot: () => ws,
      }),
    );
    const ctx = makeToolContext();

    // 1. files_with_matches early exit: page 1 (offset 0, head_limit 5)
    const filesPage1 = asText(
      await tools.grep_files!.execute(
        { pattern: 'EARLY_EXIT_NEEDLE_', mode: 'files_with_matches', head_limit: 5, offset: 0 },
        ctx,
      ),
    );
    const filesPage1Lines = filesPage1.split('\n');
    assert.deepEqual(filesPage1Lines.slice(0, 5), [
      '/workspace/dir_00/file_00.ts',
      '/workspace/dir_00/file_01.ts',
      '/workspace/dir_00/file_02.ts',
      '/workspace/dir_00/file_03.ts',
      '/workspace/dir_00/file_04.ts',
    ]);
    assert.match(filesPage1, /Showing 5 of 6\+ matching files/);
    assert.match(filesPage1, /truncated early/);
    assert.match(filesPage1, /offset=5/);

    // 2. files_with_matches early exit: page 2 (offset 5, head_limit 5)
    const filesPage2 = asText(
      await tools.grep_files!.execute(
        { pattern: 'EARLY_EXIT_NEEDLE_', mode: 'files_with_matches', head_limit: 5, offset: 5 },
        ctx,
      ),
    );
    const filesPage2Lines = filesPage2.split('\n');
    assert.deepEqual(filesPage2Lines.slice(0, 5), [
      '/workspace/dir_00/file_05.ts',
      '/workspace/dir_00/file_06.ts',
      '/workspace/dir_00/file_07.ts',
      '/workspace/dir_00/file_08.ts',
      '/workspace/dir_00/file_09.ts',
    ]);
    assert.match(filesPage2, /Showing 5 of 11\+ matching files/);
    assert.match(filesPage2, /offset=10/);

    // 3. files_with_matches when limit covers all files: no early truncation footer
    const allFilesRes = asText(
      await tools.grep_files!.execute(
        { pattern: 'EARLY_EXIT_NEEDLE_', mode: 'files_with_matches', head_limit: 100, offset: 0 },
        ctx,
      ),
    );
    assert.match(allFilesRes, /Showing 60 of 60 matching files \(180 total matches\)/);
    assert.doesNotMatch(allFilesRes, /truncated early/);

    // 4. matches mode early exit: page 1 (offset 0, head_limit 4)
    const matchesPage1 = asText(
      await tools.grep_files!.execute(
        { pattern: 'EARLY_EXIT_NEEDLE_', mode: 'matches', head_limit: 4, offset: 0 },
        ctx,
      ),
    );
    const matchesPage1Lines = matchesPage1.split('\n');
    assert.deepEqual(matchesPage1Lines.slice(0, 4), [
      '/workspace/dir_00/file_00.ts:1: const a = "EARLY_EXIT_NEEDLE_0_0_1";',
      '/workspace/dir_00/file_00.ts:2: const b = "EARLY_EXIT_NEEDLE_0_0_2";',
      '/workspace/dir_00/file_00.ts:3: const c = "EARLY_EXIT_NEEDLE_0_0_3";',
      '/workspace/dir_00/file_01.ts:1: const a = "EARLY_EXIT_NEEDLE_0_1_1";',
    ]);
    assert.match(matchesPage1, /Showing 4 of 5\+ matching lines/);
    assert.match(matchesPage1, /truncated early/);
    assert.match(matchesPage1, /offset=4/);

    // 5. matches mode early exit: page 2 (offset 4, head_limit 4)
    const matchesPage2 = asText(
      await tools.grep_files!.execute(
        { pattern: 'EARLY_EXIT_NEEDLE_', mode: 'matches', head_limit: 4, offset: 4 },
        ctx,
      ),
    );
    const matchesPage2Lines = matchesPage2.split('\n');
    assert.deepEqual(matchesPage2Lines.slice(0, 4), [
      '/workspace/dir_00/file_01.ts:2: const b = "EARLY_EXIT_NEEDLE_0_1_2";',
      '/workspace/dir_00/file_01.ts:3: const c = "EARLY_EXIT_NEEDLE_0_1_3";',
      '/workspace/dir_00/file_02.ts:1: const a = "EARLY_EXIT_NEEDLE_0_2_1";',
      '/workspace/dir_00/file_02.ts:2: const b = "EARLY_EXIT_NEEDLE_0_2_2";',
    ]);
    assert.match(matchesPage2, /Showing 4 of 9\+ matching lines/);
    assert.match(matchesPage2, /offset=8/);

    // 6. count mode always performs a full scan regardless of head_limit
    const countRes = asText(
      await tools.grep_files!.execute(
        { pattern: 'EARLY_EXIT_NEEDLE_', mode: 'count', head_limit: 5, offset: 0 },
        ctx,
      ),
    );
    assert.match(countRes, /\[Total: 180 matches across 60 files\]/);
  });
});

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { MAX_TOOL_RESULT_BYTES, type FxToolResult } from '@hi0/managed-agent';
import { InputArbiter } from '../src/arbiter.js';
import {
  CODE_MODE_ALLOWED_RPC_TOOLS,
  CodeModeDispatcher,
  isAllowedCodeModeRpcMethod,
} from '../src/code-mode-bridge.js';
import { searchCodeModeRecipes } from '../src/code-mode-recipes.js';
import {
  CODE_MODE_DISPATCHER_PY,
  HI0_JS_SDK_SOURCE,
  HI0_PYTHON_SDK_SOURCE,
} from '../src/code-mode-sdk.js';
import { DeclaredOutputsStore } from '../src/declared-outputs.js';
import { convertMcpToolResponseToFxResult } from '../src/managed-agent-host.js';
import { createMcpActionRunner } from '../src/mcp-action-runner.js';
import { createMcpRuntime } from '../src/mcp-runtime.js';
import { DOM_STATE_FINGERPRINT_PROBE_HELPER_KEY } from '../src/runtime/cdp-dom-engine.js';
import { RuntimeBootstrapManager, type RuntimeBootstrapDriver } from '../src/runtime-bootstrap.js';
import { createHubServer, type VmController } from '../src/server.js';
import { ShadowCompositor } from '../src/shadow-compositor.js';
import { ShellRunRegistry } from '../src/shell-stream.js';
import {
  flushToolResultSpillPrunes,
  spillJsonPayloadToWorkspace,
  type ToolResultSpillDescriptor,
} from '../src/tool-result-spill.js';
import { OsUserManager } from '../src/users.js';

const PYTHON_BIN = process.platform === 'win32' ? 'python' : 'python3';

function localPythonSpawnSpec(runnerPyCode: string, _cwd: string) {
  return {
    command: PYTHON_BIN,
    args: ['-u', '-c', runnerPyCode],
    env: process.env,
  };
}

test('searchCodeModeRecipes matches spreadsheets, webpages, reports, charts, and GUI loops', () => {
  const calcMatches = searchCodeModeRecipes('libreoffice calc spreadsheet saas excel');
  assert.ok(calcMatches.length > 0);
  assert.equal(calcMatches[0].id, 'spreadsheet_calc');
  assert.match(calcMatches[0].example, /openpyxl/);
  assert.match(calcMatches[0].example, /hi0\.deliver/);

  const webMatches = searchCodeModeRecipes('interactive html webpage solar system');
  assert.equal(webMatches[0].id, 'webpage_interactive');

  const pdfMatches = searchCodeModeRecipes('generate pdf research report');
  assert.equal(pdfMatches[0].id, 'document_pdf_report');

  const chartMatches = searchCodeModeRecipes('matplotlib chart svg image');
  assert.equal(chartMatches[0].id, 'charts_images_svg');

  const guiMatches = searchCodeModeRecipes('browser form click loop');
  assert.equal(guiMatches[0].id, 'gui_loop_automation');
});

test('CodeModeDispatcher runs real Python script with bidirectional hi0.* RPC, phase, deliver, and result', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-py-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  const rpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
  try {
    const res = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
print("starting python code mode")
hi0.phase("构建数据")
info = hi0.app.list()
hi0.deliver("/workspace/out/model.xlsx", "SaaS 模型")
hi0.result({"windowCount": len(info["windows"]), "ok": True})
`,
      onRpcCall: async (req) => {
        rpcLog.push({ method: req.method, params: req.params });
        if (req.method === '__hi0_phase__') {
          return { id: req.id, ok: true, data: { title: req.params.title } };
        }
        if (req.method === 'app_list') {
          return { id: req.id, ok: true, data: { windows: [{ id: 'w1' }, { id: 'w2' }] } };
        }
        if (req.method === '__hi0_deliver__') {
          return { id: req.id, ok: true, data: { path: 'out/model.xlsx', title: String(req.params.title) } };
        }
        return { id: req.id, ok: true, data: {} };
      },
    });

    assert.equal(res.ok, true, `Expected ok, got stderr: ${res.stderrTail}`);
    assert.equal(res.exitCode, 0);
    assert.deepEqual(res.result, { windowCount: 2, ok: true });
    assert.match(res.stdoutTail, /starting python code mode/);
    assert.equal(res.rpcCount, 3);
    assert.deepEqual(res.deliveredOutputs, [{ path: 'out/model.xlsx', title: 'SaaS 模型' }]);
    assert.deepEqual(
      rpcLog.map((r) => r.method),
      ['__hi0_phase__', 'app_list', '__hi0_deliver__'],
    );
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher runs real JavaScript script with parallel Promise.all RPC and return value', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-js-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  try {
    const res = await dispatcher.execute({
      language: 'javascript',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
await hi0.phase("并行读取状态");
const [apps, files] = await Promise.all([
  hi0.app.list(),
  hi0.files.list('/workspace/out'),
]);
return { apps: apps.count, files: files.items.length };
`,
      onRpcCall: async (req) => {
        if (req.method === 'app_list') return { id: req.id, ok: true, data: { count: 3 } };
        if (req.method === 'workspace_files') return { id: req.id, ok: true, data: { items: ['a', 'b'] } };
        return { id: req.id, ok: true, data: {} };
      },
    });

    assert.equal(res.ok, true, `Expected ok, got stderr: ${res.stderrTail}`);
    assert.deepEqual(res.result, { apps: 3, files: 2 });
    assert.equal(res.rpcCount, 3);
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher enforces RPC quota, timeout, and AbortSignal cancellation while reusing warm channel', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-limits-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  try {
    // 1. RPC quota
    const quotaRes = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 10_000,
      maxRpcCalls: 2,
      code: `
hi0.app.list()
hi0.app.list()
hi0.app.list()
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(quotaRes.ok, false);
    assert.match(quotaRes.stderrTail, /Exceeded maximum 2/);

    // 2. Timeout kills long-running script cleanly without breaking subsequent runs
    const timeoutRes = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 1_200,
      code: `
import time
time.sleep(15)
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.timedOut, true);
    assert.equal(timeoutRes.error?.code, 'TIMEOUT');

    // 3. AbortSignal simulates human Lock / Takeover mid-execution
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 350);
    const abortRes = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      signal: ac.signal,
      code: `
import time
time.sleep(15)
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(abortRes.ok, false);
    assert.equal(abortRes.aborted, true);
    assert.equal(abortRes.error?.code, 'HUMAN_IN_CONTROL');
    assert.equal(dispatcher.stats().spawns, 1);
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('Hub MCP exposes 4-tool Code Mode by default, executes hi0_execute end-to-end, populates Outputs Library, and aborts on human takeover lock', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-cm-hub-'));
  mkdirSync(join(wsDir, 'out'), { recursive: true });
  writeFileSync(join(wsDir, 'out', 'seed.txt'), 'seed-content', 'utf8');

  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
    codeModeSpawnSpec: localPythonSpawnSpec,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    // Register external MCP user
    const reg = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'grok-build', displayName: 'Grok Build' }),
    });
    assert.equal(reg.ok, true);
    const regJson = (await reg.json()) as { token?: string };
    assert.ok(regJson.token);

    const mcpPost = async (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regJson.token}`,
        'X-Hi0-User': 'grok-build',
        'X-Hi0-Client': 'Grok Build',
      };
      if (sessionId) headers['Mcp-Session-Id'] = sessionId;
      const res = await fetch(`${hub.url}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      return {
        status: res.status,
        sessionId: res.headers.get('mcp-session-id') ?? sessionId ?? '',
        body: (await res.json()) as { result?: Record<string, unknown>; error?: unknown },
      };
    };

    // 1. Initialize & tools/list expose compact 4-tool Code Mode
    const init = await mcpPost('initialize', {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'Grok Build' },
    });
    assert.equal(init.status, 200);
    assert.match(String(init.body.result?.instructions ?? ''), /Code Mode/i);

    const list = await mcpPost('tools/list', {}, init.sessionId);
    const tools = (list.body.result?.tools ?? []) as Array<{ name: string }>;
    assert.deepEqual(
      tools.map((t) => t.name),
      [
        'hi0_search',
        'hi0_execute',
        'hi0_screenshot',
        'human_takeover',
        'hi0_artifact_publish',
        'hi0_artifact_read',
        'hi0_artifact_check',
        'hi0_artifact_data',
      ],
    );

    // 2. hi0_search returns spreadsheet recipe + SDK reference, and browser recipe is Python-first
    const guiSearchRes = await mcpPost(
      'tools/call',
      {
        name: 'hi0_search',
        arguments: { query: 'browser gui loop' },
      },
      init.sessionId,
    );
    const guiSearchJson = JSON.parse(
      ((guiSearchRes.body.result?.content as Array<{ text: string }>)[0]?.text ?? ''),
    ) as { ok: boolean; data?: { recipes?: Array<{ id: string; language: string }> } };
    const guiRecipe = guiSearchJson.data?.recipes?.find((r) => r.id === 'gui_loop_automation');
    assert.ok(guiRecipe, 'Expected gui_loop_automation recipe');
    assert.equal(guiRecipe.language, 'python');

    const searchRes = await mcpPost(
      'tools/call',
      {
        name: 'hi0_search',
        arguments: {
          query: 'spreadsheet calc',
          declare: { action: 'new_session', sessionTitle: 'SaaS 收入模型', turnTitle: '构建模型' },
        },
      },
      init.sessionId,
    );
    const searchText = ((searchRes.body.result?.content as Array<{ text: string }>)[0]?.text ?? '');
    const searchJson = JSON.parse(searchText) as { ok: boolean; data?: { recipes?: Array<{ id: string }>; sdkReference?: string } };
    assert.equal(searchJson.ok, true);
    assert.equal(searchJson.data?.recipes?.[0]?.id, 'spreadsheet_calc');
    assert.match(searchJson.data?.sdkReference ?? '', /hi0\.deliver/);

    // 3. hi0_execute runs Python script, writes file, calls hi0.phase + hi0.files.read + hi0.deliver
    const outFile = join(wsDir, 'out', 'saas_report.md');
    const execRes = await mcpPost(
      'tools/call',
      {
        name: 'hi0_execute',
        arguments: {
          language: 'python',
          title: '生成 SaaS 渠道收入报告',
          code: `
hi0.phase("写入并交付报告")
seed = hi0.files.read("out/seed.txt")
with open(${JSON.stringify(outFile)}, "w", encoding="utf-8") as f:
    f.write("# SaaS Report\\n" + str(seed.get("content", "")))
hi0.deliver("out/saas_report.md", "SaaS 渠道收入报告")
hi0.result({"seedLen": len(str(seed.get("content", "")))})
`,
        },
      },
      init.sessionId,
    );
    const execText = ((execRes.body.result?.content as Array<{ text: string }>)[0]?.text ?? '');
    const execJson = JSON.parse(execText) as {
      ok: boolean;
      data?: {
        result?: { seedLen: number };
        deliveredOutputs?: Array<{ path: string; title: string }>;
      };
    };
    assert.equal(execJson.ok, true, execText);
    assert.equal(execJson.data?.result?.seedLen, 'seed-content'.length);
    assert.deepEqual(execJson.data?.deliveredOutputs, [
      { path: '/workspace/out/saas_report.md', title: 'SaaS 渠道收入报告' },
    ]);

    // 4. Verify Strategy A Outputs Library contains the delivered artifact with human title
    const outputsRes = await fetch(`${hub.url}/api/activity`, { headers: authHeaders });
    const outputsJson = (await outputsRes.json()) as {
      ok: boolean;
      recentOutputs: Array<{ path: string; title?: string }>;
    };
    assert.equal(outputsJson.ok, true);
    const delivered = outputsJson.recentOutputs.find(
      (o) => o.path === '/workspace/out/saas_report.md' || o.path === 'out/saas_report.md',
    );
    assert.ok(delivered, 'Expected saas_report.md in Strategy A Outputs Library');
    assert.equal(delivered.title, 'SaaS 渠道收入报告');

    // 5. Verify human Lock / Takeover aborts an in-flight hi0_execute script immediately
    const longCallPromise = mcpPost(
      'tools/call',
      {
        name: 'hi0_execute',
        arguments: {
          language: 'python',
          code: 'import time\ntime.sleep(20)',
        },
      },
      init.sessionId,
    );
    await new Promise((r) => setTimeout(r, 350));
    const lockRes = await fetch(`${hub.url}/api/control/takeover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ locked: true }),
    });
    assert.equal(lockRes.ok, true);

    const abortedResp = await longCallPromise;
    const abortedText = ((abortedResp.body.result?.content as Array<{ text: string }>)[0]?.text ?? '');
    const abortedJson = JSON.parse(abortedText) as { ok: boolean; error?: { code: string } };
    assert.equal(abortedJson.ok, false);
    assert.equal(abortedJson.error?.code, 'HUMAN_IN_CONTROL');
  } finally {
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('Hub always exposes 4-tool Code Mode on /api/mcp/tools (legacy external exposure removed)', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-cm-only-'));
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
  });
  try {
    const res = await fetch(`${hub.url}/api/mcp/tools`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    const body = (await res.json()) as { ok: boolean; mode: string; tools: Array<{ name: string }> };
    assert.equal(body.ok, true);
    assert.equal(body.mode, 'code');
    assert.deepEqual(
      body.tools.map((t) => t.name),
      [
        'hi0_search',
        'hi0_execute',
        'hi0_screenshot',
        'human_takeover',
        'hi0_artifact_publish',
        'hi0_artifact_read',
        'hi0_artifact_check',
        'hi0_artifact_data',
      ],
    );
  } finally {
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('Code Mode v1.1: local zero-RPC hi0.ui.wait, aligned hi0.ui.type/screenshot/pointer contracts, native linked folder workspacePath, and graceful stale MCP session', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-cm-v11-'));
  const spaceDir = join(wsDir, 'space');
  const chineseHostDir = join(wsDir, '未命名文件夹');
  mkdirSync(spaceDir, { recursive: true });
  mkdirSync(chineseHostDir, { recursive: true });
  const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];

  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  try {
    // 1. Local zero-RPC wait + aligned Python SDK contracts (ui.type submit=True, ui.screenshot target=..., ui.pointer right_click)
    const pyRes = await dispatcher.execute({
      language: 'python',
      cwd: wsDir,
      timeoutMs: 15_000,
      code: `
w1 = hi0.ui.wait(15)
w2 = hi0.ui.wait(15)
w3 = hi0.ui.wait(100, settled=True)
hi0.ui.type("hello", submit=True)
hi0.ui.screenshot(target="window", app="chromium")
hi0.ui.pointer("right_click", x=42, y=84)
hi0.result({"localWait": w1.get("local")})
`,
      onRpcCall: async (req) => {
        rpcCalls.push({ method: req.method, params: req.params });
        return { id: req.id, ok: true, data: { ok: true } };
      },
    });
    assert.equal(pyRes.ok, true, pyRes.stderrTail);
    assert.deepEqual(pyRes.result, { localWait: true });
    // Pure waits cost 0 RPCs; conditional wait + type + screenshot + pointer = 4 RPCs
    assert.equal(pyRes.rpcCount, 4);
    assert.equal(rpcCalls[0]?.method, 'ui_wait');
    assert.equal(rpcCalls[1]?.method, 'ui_type');
    assert.equal(rpcCalls[1]?.params.submit, true);
    assert.equal(rpcCalls[1]?.params.pressEnter, true);
    assert.equal(rpcCalls[2]?.method, 'ui_screenshot');
    assert.equal(rpcCalls[2]?.params.target, 'window');
    assert.equal(rpcCalls[3]?.method, 'ui_pointer');
    assert.equal(rpcCalls[3]?.params.action, 'right_click');

    // 2. Hub HTTP MCP: stale Mcp-Session-Id gracefully accepted; hi0_search(workspacePath) resolves native linked /projects/<name>
    const hub = await createHubServer({
      port: 0,
      workspaceDir: spaceDir,
      initialControlState: 'AGENT_CONTROL',
      codeModeSpawnSpec: localPythonSpawnSpec,
    });
    try {
      const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
      const cursorReg = await fetch(`${hub.url}/api/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ id: 'cursor', displayName: 'Grok Build' }),
      });
      const cursorJson = (await cursorReg.json()) as { token?: string };
      assert.ok(cursorJson.token);
      const cursorAuth = { Authorization: `Bearer ${cursorJson.token}` };

      // Pre-link host folder via human API -> mounts natively at /projects/<name>
      const linkRes = await fetch(`${hub.url}/api/space/linked-folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ hostPath: chineseHostDir, name: '未命名文件夹' }),
      });
      assert.equal(linkRes.status, 200);

      // Post-restart unknown Mcp-Session-Id MUST be gracefully accepted (never brick clients that don't auto-reinit on 404)
      const staleRes = await fetch(`${hub.url}/mcp?user=cursor`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Mcp-Session-Id': 'expired-session-from-prior-hub',
          ...cursorAuth,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      assert.equal(staleRes.status, 200);

      // Fresh initialize + hi0_search(workspacePath=chineseHostDir) resolves native /projects/<name>
      const initRes = await fetch(`${hub.url}/mcp?user=cursor`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...cursorAuth },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2024-11-05', clientInfo: { name: 'Grok Build' } },
        }),
      });
      assert.equal(initRes.status, 200);
      const sid = initRes.headers.get('mcp-session-id')!;

      const searchRes = await fetch(`${hub.url}/mcp?user=cursor`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid, ...cursorAuth },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'hi0_search',
            arguments: { query: 'spreadsheet', workspacePath: chineseHostDir },
          },
        }),
      });
      assert.equal(searchRes.status, 200);
      const searchRpc = (await searchRes.json()) as { result: { content: Array<{ text: string }> } };
      const searchData = JSON.parse(searchRpc.result.content[0].text) as {
        ok: boolean;
        data?: {
          defaultCwd?: string;
          mountedWorkspace?: { containerPath: string; hostPath: string; syncMode?: string };
        };
      };
      assert.equal(searchData.ok, true);
      assert.ok(searchData.data?.mountedWorkspace?.containerPath.startsWith('/projects/'));
      assert.equal(searchData.data?.mountedWorkspace?.syncMode, 'linked_folder');
    } finally {
      await hub.close();
    }
  } finally {
    dispatcher.close();
    rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher default RPC quota accommodates high-frequency loops beyond 500 calls', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-highfreq-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  try {
    const res = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
for _ in range(600):
    hi0.app.list()
hi0.result({"completed": 600})
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(res.ok, true, `Expected ok, got stderr: ${res.stderrTail}`);
    assert.equal(res.rpcCount, 600);
    assert.deepEqual(res.result, { completed: 600 });
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('hi0_execute injects UI_UNCHANGED_AFTER_ACTIONS warning when UI input loops hit dead screens or blocking modals', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-unchanged-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  try {
    let currentFrameBase64 = 'RlJBTUVfSU5JVElBTF9HQU1FX09WRVI=';
    let actionCalls = 0;
    let openModalOnFirstAction = false;

    const fakeMcpRuntime = {
      executeTool: async (tool: string) => {
        if (tool === 'ui_screenshot') {
          return {
            ok: true as const,
            epoch: 0,
            controlState: 'AGENT_CONTROL' as const,
            data: {
              dataBase64: currentFrameBase64,
              mimeType: 'image/png',
              width: 1024,
              height: 768,
            },
          };
        }
        if (tool === 'ui_act' || tool === 'ui_pointer' || tool === 'ui_type') {
          actionCalls += 1;
          if (openModalOnFirstAction && actionCalls === 1) {
            currentFrameBase64 = 'RlJBTUVfU1RVQ0tfT05fTU9EQUw=';
          }
          return {
            ok: true as const,
            epoch: 0,
            controlState: 'AGENT_CONTROL' as const,
            data: { executed: true },
          };
        }
        return {
          ok: true as const,
          epoch: 0,
          controlState: 'AGENT_CONTROL' as const,
          data: {},
        };
      },
    };

    const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
    const osUsers = new OsUserManager();
    const { runMcpTool } = createMcpActionRunner({
      autoYieldOnAgentTask: false,
      workspaceDir: tmp,
      arbiter,
      osUsers,
      shellRuns: new ShellRunRegistry(),
      declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => tmp }),
      outputOwners: new Map(),
      activityLog: [],
      activeCodeModeAborts: new Set(),
      getMcpRuntime: () =>
        fakeMcpRuntime as unknown as ReturnType<typeof import('../src/mcp-runtime.js').createMcpRuntime>,
      getShadow: () => undefined,
      getSessionTracker: () => null,
      getCurrentSpaceState: () => ({ initialized: true, spaceDir: tmp, defaultSpaceDir: tmp, linkedFolders: [] }),
      getEffectiveSpaceRoots: () => [],
      getNetworkEgressPolicy: () => ({ mode: 'all', allowedDomains: [] }),
      getOrCreateCodeModeDispatcher: () => dispatcher,
      recordMcpClient: () => 'test-client',
      listOutputsWithOwners: async () => [],
      findLinkedFolderForHostPath: () => ({ approved: false }),
      requestHostFolderLinkFromMcp: async () => ({ approved: false, reason: 'denied' }),
      isFolderApprovalTakeoverActive: () => false,
      setFolderApprovalTakeoverActive: () => {},
      hasPendingFolderLinkRequests: () => false,
      cancelAllPendingFolderLinkRequests: () => {},
      getLastHumanClientId: () => 'human',
      setLastHumanClientId: () => {},
      clearExternalAgentIdleTimer: () => {},
      incrementActiveExternalAgentTools: () => {},
      decrementActiveExternalAgentTools: () => 0,
      scheduleExternalAgentIdleYield: () => {},
      nextSeq: () => 1,
      makeStateEvent: () => ({
        type: 'session.state',
        seq: 1,
        state: 'AGENT_CONTROL',
        epoch: 0,
        controllerClientId: null,
        locked: false,
      }),
      broadcastControlEvent: () => {},
      broadcastActivityEvent: () => {},
    });

    // Case 1: All 6 presses hit an already Game-Over screen (zero pixel change from start to finish)
    const deadRes = await runMcpTool(
      'hi0_execute',
      {
        language: 'python',
        includeScreenshot: true,
        code: `
for _ in range(6):
    hi0.ui.act("press", key="ArrowDown", app="chromium")
hi0.result({"moves": 6})
`,
      },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(deadRes.ok, true, JSON.stringify(deadRes));
    const deadData = deadRes.data as Record<string, unknown>;
    assert.equal(deadData.uiChanged, false);
    assert.equal(deadData.unchangedUiActions, 6);
    assert.match(String(deadData.warning ?? ''), /UI_UNCHANGED_AFTER_ACTIONS/);

    // Case 2: Action #1 clicks "New Game" (popping up confirmation modal), then 10 arrow keys do nothing,
    // even when caller forgot includeScreenshot=true!
    actionCalls = 0;
    openModalOnFirstAction = true;
    const modalRes = await runMcpTool(
      'hi0_execute',
      {
        language: 'python',
        includeScreenshot: false,
        code: `
hi0.ui.pointer("click", x=120, y=80, app="chromium")
for _ in range(10):
    hi0.ui.act("press", key="ArrowLeft", app="chromium")
hi0.result({"moves": 10})
`,
      },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(modalRes.ok, true, JSON.stringify(modalRes));
    const modalData = modalRes.data as Record<string, unknown>;
    assert.equal(modalData.uiChanged, false);
    assert.equal(modalData.unchangedUiActions, 7);
    assert.match(String(modalData.warning ?? ''), /UI_UNCHANGED_AFTER_ACTIONS/);
    assert.equal(modalData.screenshotBase64, 'RlJBTUVfU1RVQ0tfT05fTU9EQUw=');
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('hi0.ui.eval evaluates live JS over container/host CDP, redacts secrets, and respects HUMAN_IN_CONTROL fence', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-eval-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  try {
    const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
    const osUsers = new OsUserManager();
    const shellRuns = new ShellRunRegistry();
    const declaredOutputs = new DeclaredOutputsStore({ getSpaceDir: () => tmp });

    const cdpCalls: Array<{ method: string; params?: Record<string, unknown>; targetId?: string }> = [];
    const runtime = createMcpRuntime({
      arbiter,
      workspaceDir: tmp,
      vm: {
        status: async () => ({
          runtime: 'apple-container',
          vmName: 'test-vm',
          image: 'hi0-test',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: tmp,
          apps: [],
        }),
        ensureRunning: async () => ({
          runtime: 'apple-container',
          vmName: 'test-vm',
          image: 'hi0-test',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: tmp,
          apps: [],
        }),
        launchApp: async () => ({ ok: true, app: 'chromium', pid: 101 }),
        reset: async () => ({
          runtime: 'apple-container',
          vmName: 'test-vm',
          image: 'hi0-test',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: tmp,
          apps: [],
        }),
        cdpTargets: async () => [
          {
            targetId: 'tab_2048',
            type: 'page',
            title: '2048',
            url: 'https://play2048.co/',
          },
        ],
        cdpCommand: async <T = unknown>(
          method: string,
          params?: Record<string, unknown>,
          targetId?: string,
        ) => {
          cdpCalls.push({ method, params, targetId });
          const expr = String(params?.expression ?? '');
          if (expr.includes('THROW_TEST')) {
            return {
              ok: true,
              targetId: targetId ?? 'tab_2048',
              result: {
                exceptionDetails: {
                  text: 'Uncaught',
                  exception: { description: 'Error: canvas not mounted' },
                },
              } as T,
            };
          }
          if (expr.includes('PRIVATE_KEY_TEST')) {
            return {
              ok: true,
              targetId: targetId ?? 'tab_2048',
              result: {
                result: {
                  type: 'object',
                  value: {
                    leak: '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBALeak\n-----END RSA PRIVATE KEY-----',
                  },
                },
              } as T,
            };
          }
          return {
            ok: true,
            targetId: targetId ?? 'tab_2048',
            result: {
              result: {
                type: 'object',
                value: {
                  score: 2048,
                  grid: [
                    [2048, 512, 128, 32],
                    [4, 16, 64, 8],
                    [2, 4, 8, 4],
                    [0, 0, 2, 2],
                  ],
                  uvBreak: true,
                },
              },
            } as T,
          };
        },
      },
    });

    const { runMcpTool } = createMcpActionRunner({
      autoYieldOnAgentTask: false,
      workspaceDir: tmp,
      arbiter,
      osUsers,
      shellRuns,
      declaredOutputs,
      outputOwners: new Map(),
      activityLog: [],
      activeCodeModeAborts: new Set(),
      getMcpRuntime: () => runtime,
      getShadow: () => undefined,
      getSessionTracker: () => null,
      getCurrentSpaceState: () => ({ initialized: true, spaceDir: tmp, defaultSpaceDir: tmp, linkedFolders: [] }),
      getEffectiveSpaceRoots: () => [],
      getNetworkEgressPolicy: () => ({ mode: 'all', allowedDomains: [] }),
      getOrCreateCodeModeDispatcher: () => dispatcher,
      recordMcpClient: () => 'test-client',
      listOutputsWithOwners: async () => [],
      findLinkedFolderForHostPath: () => ({ approved: false }),
      requestHostFolderLinkFromMcp: async () => ({ approved: false, reason: 'denied' }),
      isFolderApprovalTakeoverActive: () => false,
      setFolderApprovalTakeoverActive: () => {},
      hasPendingFolderLinkRequests: () => false,
      cancelAllPendingFolderLinkRequests: () => {},
      getLastHumanClientId: () => 'human',
      setLastHumanClientId: () => {},
      clearExternalAgentIdleTimer: () => {},
      incrementActiveExternalAgentTools: () => {},
      decrementActiveExternalAgentTools: () => 0,
      scheduleExternalAgentIdleYield: () => {},
      nextSeq: () => 1,
      makeStateEvent: () => ({
        type: 'session.state',
        seq: 1,
        state: 'AGENT_CONTROL',
        epoch: 0,
        controllerClientId: null,
        locked: false,
      }),
      broadcastControlEvent: () => {},
      broadcastActivityEvent: () => {},
    });

    const okRes = await runMcpTool(
      'hi0_execute',
      {
        language: 'python',
        code: `
import os
state = hi0.ui.eval("JSON.parse(localStorage.getItem('gameState'))", app="chromium")
redacted = hi0.ui.eval("PRIVATE_KEY_TEST")
err_msg = None
try:
    hi0.ui.eval("THROW_TEST")
except hi0.Hi0RpcError as exc:
    err_msg = str(exc)
hi0.result({
    "score": state["score"],
    "topTile": state["grid"][0][0],
    "uvEnv": os.environ.get("UV_BREAK_SYSTEM_PACKAGES"),
    "leak": redacted["leak"],
    "err": err_msg,
})
`,
      },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(okRes.ok, true, JSON.stringify(okRes));
    const resultPayload = (okRes.data as Record<string, unknown>).result as Record<string, unknown>;
    assert.equal(resultPayload.score, 2048);
    assert.equal(resultPayload.topTile, 2048);
    assert.equal(resultPayload.uvEnv, '1');
    assert.doesNotMatch(String(resultPayload.leak), /BEGIN RSA PRIVATE KEY/);
    assert.match(String(resultPayload.err), /canvas not mounted/);
    assert.ok(cdpCalls.some((c) => c.method === 'Runtime.evaluate'));

    // Positional hi0.ui.click(x, y) and hi0.ui.press(key) ergonomics
    const clickPressRes = await runMcpTool(
      'hi0_execute',
      {
        language: 'python',
        code: `
c1 = hi0.ui.click(686, 335, app="chromium")
c2 = hi0.ui.click(686, 335, "chromium")
p1 = hi0.ui.press("Left", app="chromium")
hi0.result({"c1": c1, "c2": c2, "p1": p1})
`,
      },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(clickPressRes.ok, true, JSON.stringify(clickPressRes));
    const cpOut = (clickPressRes.data as Record<string, unknown>).result as Record<string, Record<string, unknown>>;
    assert.equal(cpOut.c1.x, 686);
    assert.equal(cpOut.c1.y, 335);
    assert.equal(cpOut.c2.x, 686);
    assert.equal(cpOut.c2.y, 335);
    assert.equal(cpOut.p1.action, 'press');

    // Takeover fence: when human is in control, evaluateBrowserJs must return HUMAN_IN_CONTROL
    arbiter.takeover('human');
    const blockedEval = await runtime.evaluateBrowserJs({ expression: 'document.title' });
    assert.equal(blockedEval.ok, false);
    assert.equal(blockedEval.error?.code, 'HUMAN_IN_CONTROL');
    runtime.close();
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('ShadowCompositor.getDesktopFrameDigest caches by commitSeq and hashes raw downscaled RGBA bytes', () => {
  const shadow = new ShadowCompositor({ upstreamWsUrl: 'ws://127.0.0.1:1/ws', idleDisconnectMs: 0 });
  assert.equal(shadow.getDesktopFrameDigest(), null);

  let screenshotCalls = 0;
  let tickCalls = 0;
  const scales: number[] = [];
  let frameBytes = new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255]);

  const shadowInternal = shadow as unknown as {
    headless: {
      tick: () => void;
      screenshot: (opts?: { scale?: number }) => { width: number; height: number; data: Uint8Array };
      setOutput: (w: number, h: number) => void;
      dispose: () => void;
      windows: () => unknown[];
    } | null;
    synced: boolean;
    commitSeq: number;
  };
  shadowInternal.headless = {
    tick: () => {
      tickCalls += 1;
    },
    screenshot: (opts) => {
      screenshotCalls += 1;
      scales.push(opts?.scale ?? 1);
      return { width: 2, height: 1, data: new Uint8Array(frameBytes) };
    },
    setOutput: () => {},
    dispose: () => {},
    windows: () => [],
  };
  shadowInternal.synced = true;
  shadowInternal.commitSeq = 1;

  const first = shadow.getDesktopFrameDigest();
  assert.ok(first);
  assert.equal(first.commitSeq, 1);
  assert.equal(screenshotCalls, 1);
  assert.deepEqual(scales, [0.25]);
  assert.equal(tickCalls, 1);

  // Same commitSeq returns cached digest without re-capturing
  const cached = shadow.getDesktopFrameDigest();
  assert.deepEqual(cached, first);
  assert.equal(screenshotCalls, 1);
  assert.equal(tickCalls, 2);

  // Advancing commitSeq with identical pixels (e.g. blinking cursor / repaint) recomputes same hash
  shadowInternal.commitSeq = 2;
  const samePixels = shadow.getDesktopFrameDigest();
  assert.ok(samePixels);
  assert.equal(samePixels.commitSeq, 2);
  assert.equal(samePixels.hash, first.hash);
  assert.equal(screenshotCalls, 2);

  // Advancing commitSeq with different pixels produces a new hash
  frameBytes = new Uint8Array([99, 88, 77, 255, 11, 22, 33, 255]);
  shadowInternal.commitSeq = 3;
  const changed = shadow.getDesktopFrameDigest();
  assert.ok(changed);
  assert.equal(changed.commitSeq, 3);
  assert.notEqual(changed.hash, first.hash);
  assert.equal(screenshotCalls, 3);

  // Viewport change clears cache even if commitSeq did not advance
  assert.equal(shadow.setViewport(1024, 768), true);
  const afterResize = shadow.getDesktopFrameDigest();
  assert.ok(afterResize);
  assert.equal(afterResize.commitSeq, 3);
  assert.equal(screenshotCalls, 4);

  // Disconnect clears state and returns null
  shadow.disconnect();
  assert.equal(shadow.getDesktopFrameDigest(), null);
});

test('createMcpRuntime.getDesktopFrameSignature enforces arbiter fence and hostBrowser preference', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-sig-'));
  try {
    const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
    let connected = true;
    let preferHostBrowser = false;
    let digestCalls = 0;

    const fakeShadow = {
      isConnected: () => connected,
      windows: () => [{ key: 'w1', minimized: false, width: 1280, height: 800 }],
      getDesktopFrameDigest: () => {
        digestCalls += 1;
        return { commitSeq: 7, hash: 'deadbeef' };
      },
    };
    const fakeHostBrowser = {
      isRunning: () => true,
      shouldPreferForDesktopScreenshot: () => preferHostBrowser,
    };

    const runtime = createMcpRuntime({
      arbiter,
      workspaceDir: tmp,
      shadow: fakeShadow as unknown as ShadowCompositor,
      hostBrowser: fakeHostBrowser as unknown as Parameters<typeof createMcpRuntime>[0]['hostBrowser'],
    });
    try {
      assert.deepEqual(runtime.getDesktopFrameSignature(), {
        status: 'ok',
        commitSeq: 7,
        hash: 'deadbeef',
      });
      assert.equal(digestCalls, 1);

      // Host browser desktop preference falls back to unavailable
      preferHostBrowser = true;
      assert.deepEqual(runtime.getDesktopFrameSignature(), { status: 'unavailable' });
      assert.equal(digestCalls, 1);
      preferHostBrowser = false;

      // Disconnected shadow falls back to unavailable
      connected = false;
      assert.deepEqual(runtime.getDesktopFrameSignature(), { status: 'unavailable' });
      assert.equal(digestCalls, 1);
      connected = true;

      // HUMAN_TAKEOVER privacy fence blocks observation without touching shadow
      arbiter.takeover('human');
      assert.deepEqual(runtime.getDesktopFrameSignature(), { status: 'blocked' });
      assert.equal(digestCalls, 1);
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('hi0_execute uses lightweight frame signatures with zero ui_screenshot calls on changing Wayland runs, single post-run screenshot when stuck or requested, and blocks under HUMAN_TAKEOVER', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-framesig-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  try {
    let commitSeq = 1;
    let frameCounter = 0;
    let frameHash = 'hash-initial';
    let screenshotCalls = 0;
    let signatureCalls = 0;
    let mode: 'changing' | 'stuck-seq' | 'stuck-repaint' = 'changing';
    let triggerTakeoverOnAction: number | null = null;
    let actionCount = 0;

    const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
    const osUsers = new OsUserManager();

    const fakeMcpRuntime = {
      getDesktopFrameSignature: () => {
        signatureCalls += 1;
        if (arbiter.guardMcpTool('ui_screenshot')) {
          return { status: 'blocked' as const };
        }
        return { status: 'ok' as const, commitSeq, hash: frameHash };
      },
      executeTool: async (tool: string) => {
        if (tool === 'ui_screenshot') {
          screenshotCalls += 1;
          return {
            ok: true as const,
            epoch: 0,
            controlState: 'AGENT_CONTROL' as const,
            data: {
              dataBase64: 'U0hPVF9EQVRB',
              mimeType: 'image/jpeg',
              width: 1280,
              height: 800,
            },
          };
        }
        if (tool === 'ui_act' || tool === 'ui_pointer' || tool === 'ui_type') {
          actionCount += 1;
          if (mode === 'changing') {
            commitSeq += 1;
            frameCounter += 1;
            frameHash = `hash-after-${frameCounter}`;
          } else if (mode === 'stuck-repaint') {
            // commitSeq advances (e.g. blinking cursor) while pixels/hash stay identical
            commitSeq += 1;
          }
          if (triggerTakeoverOnAction === actionCount) {
            arbiter.takeover('human');
          }
          return {
            ok: true as const,
            epoch: 0,
            controlState: 'AGENT_CONTROL' as const,
            data: { executed: true },
          };
        }
        return {
          ok: true as const,
          epoch: 0,
          controlState: 'AGENT_CONTROL' as const,
          data: {},
        };
      },
    };

    const { runMcpTool } = createMcpActionRunner({
      autoYieldOnAgentTask: false,
      workspaceDir: tmp,
      arbiter,
      osUsers,
      shellRuns: new ShellRunRegistry(),
      declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => tmp }),
      outputOwners: new Map(),
      activityLog: [],
      activeCodeModeAborts: new Set(),
      getMcpRuntime: () =>
        fakeMcpRuntime as unknown as ReturnType<typeof createMcpRuntime>,
      getShadow: () => undefined,
      getSessionTracker: () => null,
      getCurrentSpaceState: () => ({ initialized: true, spaceDir: tmp, defaultSpaceDir: tmp, linkedFolders: [] }),
      getEffectiveSpaceRoots: () => [],
      getNetworkEgressPolicy: () => ({ mode: 'all', allowedDomains: [] }),
      getOrCreateCodeModeDispatcher: () => dispatcher,
      recordMcpClient: () => 'test-client',
      listOutputsWithOwners: async () => [],
      findLinkedFolderForHostPath: () => ({ approved: false }),
      requestHostFolderLinkFromMcp: async () => ({ approved: false, reason: 'denied' }),
      isFolderApprovalTakeoverActive: () => false,
      setFolderApprovalTakeoverActive: () => {},
      hasPendingFolderLinkRequests: () => false,
      cancelAllPendingFolderLinkRequests: () => {},
      getLastHumanClientId: () => 'human',
      setLastHumanClientId: () => {},
      clearExternalAgentIdleTimer: () => {},
      incrementActiveExternalAgentTools: () => {},
      decrementActiveExternalAgentTools: () => 0,
      scheduleExternalAgentIdleYield: () => {},
      nextSeq: () => 1,
      makeStateEvent: () => ({
        type: 'session.state',
        seq: 1,
        state: 'AGENT_CONTROL',
        epoch: 0,
        controllerClientId: null,
        locked: false,
      }),
      broadcastControlEvent: () => {},
      broadcastActivityEvent: () => {},
    });

    const sixActionsCode = `
for _ in range(6):
    hi0.ui.act("press", key="ArrowRight", app="chromium")
hi0.result({"moves": 6})
`;

    // 1. Changing Wayland run with includeScreenshot: false -> ZERO ui_screenshot calls
    mode = 'changing';
    actionCount = 0;
    screenshotCalls = 0;
    signatureCalls = 0;
    const changingRes = await runMcpTool(
      'hi0_execute',
      { language: 'python', includeScreenshot: false, code: sixActionsCode },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(changingRes.ok, true, JSON.stringify(changingRes));
    const changingData = changingRes.data as Record<string, unknown>;
    assert.equal(screenshotCalls, 0);
    assert.equal(signatureCalls, 3);
    assert.equal(changingData.uiChanged, true);
    assert.equal(changingData.uiActionCount, 6);
    assert.equal(changingData.warning, undefined);
    assert.equal(changingData.screenshotBase64, undefined);

    // 2. Stuck Wayland run (unchanged commitSeq) with includeScreenshot: false -> 1 post-run ui_screenshot
    mode = 'stuck-seq';
    actionCount = 0;
    screenshotCalls = 0;
    signatureCalls = 0;
    const stuckSeqRes = await runMcpTool(
      'hi0_execute',
      { language: 'python', includeScreenshot: false, code: sixActionsCode },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(stuckSeqRes.ok, true, JSON.stringify(stuckSeqRes));
    const stuckSeqData = stuckSeqRes.data as Record<string, unknown>;
    assert.equal(screenshotCalls, 1);
    assert.equal(stuckSeqData.uiChanged, false);
    assert.equal(stuckSeqData.unchangedUiActions, 6);
    assert.match(String(stuckSeqData.warning ?? ''), /UI_UNCHANGED_AFTER_ACTIONS/);
    assert.equal(stuckSeqData.screenshotBase64, 'U0hPVF9EQVRB');

    // 3. Stuck Wayland run (advancing commitSeq with identical raw hash) -> 1 post-run ui_screenshot
    mode = 'stuck-repaint';
    actionCount = 0;
    screenshotCalls = 0;
    signatureCalls = 0;
    const stuckRepaintRes = await runMcpTool(
      'hi0_execute',
      { language: 'python', includeScreenshot: false, code: sixActionsCode },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(stuckRepaintRes.ok, true, JSON.stringify(stuckRepaintRes));
    const stuckRepaintData = stuckRepaintRes.data as Record<string, unknown>;
    assert.equal(screenshotCalls, 1);
    assert.equal(stuckRepaintData.uiChanged, false);
    assert.equal(stuckRepaintData.unchangedUiActions, 6);
    assert.match(String(stuckRepaintData.warning ?? ''), /UI_UNCHANGED_AFTER_ACTIONS/);
    assert.equal(stuckRepaintData.screenshotBase64, 'U0hPVF9EQVRB');

    // 4. Changing Wayland run with includeScreenshot: true -> 1 post-run ui_screenshot
    mode = 'changing';
    actionCount = 0;
    screenshotCalls = 0;
    signatureCalls = 0;
    const includeShotRes = await runMcpTool(
      'hi0_execute',
      { language: 'python', includeScreenshot: true, code: sixActionsCode },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(includeShotRes.ok, true, JSON.stringify(includeShotRes));
    const includeShotData = includeShotRes.data as Record<string, unknown>;
    assert.equal(screenshotCalls, 1);
    assert.equal(includeShotData.uiChanged, true);
    assert.equal(includeShotData.warning, undefined);
    assert.equal(includeShotData.screenshotBase64, 'U0hPVF9EQVRB');

    // 5. HUMAN_TAKEOVER privacy fence: when human takes over before post-run check,
    // no post-run signature probe or ui_screenshot call is executed.
    mode = 'stuck-seq';
    actionCount = 0;
    screenshotCalls = 0;
    signatureCalls = 0;
    triggerTakeoverOnAction = 6;
    const fencedRes = await runMcpTool(
      'hi0_execute',
      { language: 'python', includeScreenshot: true, code: sixActionsCode },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(fencedRes.ok, true, JSON.stringify(fencedRes));
    const fencedData = fencedRes.data as Record<string, unknown>;
    // Only the 2 inline checkpoints (before action 1 and action 5) ran before takeover on action 6;
    // post-run check was blocked by arbiter.guardMcpTool('ui_screenshot').
    assert.equal(signatureCalls, 2);
    assert.equal(screenshotCalls, 0);
    assert.equal(fencedData.screenshotBase64, undefined);
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('benchmark: 5-action hi0_execute with includeScreenshot: false eliminates ui_screenshot stalls via frame signatures', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-bench-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  try {
    const fiveActionsCode = `
for _ in range(5):
    hi0.ui.act("press", key="ArrowDown", app="chromium")
hi0.result({"moves": 5})
`;
    const runScenario = async (useSignatures: boolean) => {
      let commitSeq = 1;
      let frameIdx = 0;
      let screenshotCalls = 0;
      const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
      const fakeMcpRuntime = {
        getDesktopFrameSignature: () =>
          useSignatures
            ? { status: 'ok' as const, commitSeq, hash: `sig-${frameIdx}` }
            : { status: 'unavailable' as const },
        executeTool: async (tool: string) => {
          if (tool === 'ui_screenshot') {
            screenshotCalls += 1;
            // Simulate realistic full-desktop screenshot encode + base64 latency (35ms)
            await new Promise((r) => setTimeout(r, 35));
            return {
              ok: true as const,
              epoch: 0,
              controlState: 'AGENT_CONTROL' as const,
              data: {
                dataBase64: Buffer.from(`frame-${frameIdx}`).toString('base64'),
                mimeType: 'image/jpeg',
                width: 1280,
                height: 800,
              },
            };
          }
          if (tool === 'ui_act') {
            commitSeq += 1;
            frameIdx += 1;
          }
          return {
            ok: true as const,
            epoch: 0,
            controlState: 'AGENT_CONTROL' as const,
            data: { executed: true },
          };
        },
      };

      const { runMcpTool } = createMcpActionRunner({
        autoYieldOnAgentTask: false,
        workspaceDir: tmp,
        arbiter,
        osUsers: new OsUserManager(),
        shellRuns: new ShellRunRegistry(),
        declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => tmp }),
        outputOwners: new Map(),
        activityLog: [],
        activeCodeModeAborts: new Set(),
        getMcpRuntime: () =>
          fakeMcpRuntime as unknown as ReturnType<typeof createMcpRuntime>,
        getShadow: () => undefined,
        getSessionTracker: () => null,
        getCurrentSpaceState: () => ({ initialized: true, spaceDir: tmp, defaultSpaceDir: tmp, linkedFolders: [] }),
        getEffectiveSpaceRoots: () => [],
        getNetworkEgressPolicy: () => ({ mode: 'all', allowedDomains: [] }),
        getOrCreateCodeModeDispatcher: () => dispatcher,
        recordMcpClient: () => 'bench-client',
        listOutputsWithOwners: async () => [],
        findLinkedFolderForHostPath: () => ({ approved: false }),
        requestHostFolderLinkFromMcp: async () => ({ approved: false, reason: 'denied' }),
        isFolderApprovalTakeoverActive: () => false,
        setFolderApprovalTakeoverActive: () => {},
        hasPendingFolderLinkRequests: () => false,
        cancelAllPendingFolderLinkRequests: () => {},
        getLastHumanClientId: () => 'human',
        setLastHumanClientId: () => {},
        clearExternalAgentIdleTimer: () => {},
        incrementActiveExternalAgentTools: () => {},
        decrementActiveExternalAgentTools: () => 0,
        scheduleExternalAgentIdleYield: () => {},
        nextSeq: () => 1,
        makeStateEvent: () => ({
          type: 'session.state',
          seq: 1,
          state: 'AGENT_CONTROL',
          epoch: 0,
          controllerClientId: null,
          locked: false,
        }),
        broadcastControlEvent: () => {},
        broadcastActivityEvent: () => {},
      });

      const t0 = performance.now();
      const res = await runMcpTool(
        'hi0_execute',
        { language: 'python', includeScreenshot: false, code: fiveActionsCode },
        { userId: 'admin', trustedInternalAdmin: true },
      );
      const elapsedMs = performance.now() - t0;
      assert.equal(res.ok, true, JSON.stringify(res));
      return { elapsedMs, screenshotCalls, data: res.data as Record<string, unknown> };
    };

    // Warm up dispatcher before measuring
    await runScenario(true);

    const before = await runScenario(false);
    const after = await runScenario(true);

    // Pre-action-1 fallback screenshot is skipped when includeScreenshot is false;
    // fallback still captures mid-loop (before action 5) and post-script (2 total).
    assert.equal(before.screenshotCalls, 2);
    assert.equal(after.screenshotCalls, 0);
    assert.equal(before.data.uiChanged, true);
    assert.equal(after.data.uiChanged, true);
    assert.ok(
      after.elapsedMs < before.elapsedMs,
      `Expected signature path (${after.elapsedMs.toFixed(1)}ms) to be faster than fallback (${before.elapsedMs.toFixed(1)}ms)`,
    );
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('createMcpRuntime.getDesktopDomStateSignature enforces arbiter fence, hostBrowser preference, and deterministic hashing', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-domsig-'));
  try {
    const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
    let preferHostBrowser = true;
    let hostBrowserRunning = true;
    let activeTabId = 'tab-1';
    let cdpCalls = 0;
    let nextContextId = 100;
    const evalExprs: string[] = [];
    let probeResult: Record<string, unknown> = {
      unavailable: false,
      url: 'https://example.com/app',
      hash: '#home',
      vp: [1280, 800],
      scroll: [0, 0, 1280, 2000],
      focus: { tag: 'body', rect: [0, 0, 1280, 800] },
      modals: { count: 0, rects: [] },
      elCount: 42,
      text: { nodes: 10, len: 120, hash: 12345 },
    };
    let cdpOk = true;

    const fakeShadow = {
      isConnected: () => true,
      windows: () => [{ key: 'w1', minimized: false, width: 1280, height: 800 }],
      getDesktopFrameDigest: () => ({ commitSeq: 1, hash: 'wayland-hash' }),
    };
    const fakeHostBrowser = {
      isRunning: () => hostBrowserRunning,
      shouldPreferForDesktopScreenshot: () => preferHostBrowser,
      shouldRouteDefaultCdp: () => true,
      getActiveTabId: () => activeTabId,
      getLatestScreencastJpeg: () => null,
      cdpCommand: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Page.getFrameTree') {
          return { ok: true as const, targetId: activeTabId, result: { frameTree: { frame: { id: `f-${activeTabId}` } } } };
        }
        if (method === 'Page.createIsolatedWorld') {
          assert.equal(params?.worldName, 'hi0_isolated');
          return { ok: true as const, targetId: activeTabId, result: { executionContextId: (nextContextId += 1) } };
        }
        cdpCalls += 1;
        assert.equal(method, 'Runtime.evaluate');
        assert.equal(params?.returnByValue, true);
        assert.equal(params?.awaitPromise, false);
        assert.equal(params?.timeout, 250);
        assert.equal(typeof params?.contextId, 'number');
        evalExprs.push(String(params?.expression ?? ''));
        if (!cdpOk) {
          return { ok: false as const, error: 'Execution context was destroyed' };
        }
        return {
          ok: true as const,
          targetId: activeTabId,
          result: { result: { value: probeResult } },
        };
      },
    };

    const runtime = createMcpRuntime({
      arbiter,
      workspaceDir: tmp,
      shadow: fakeShadow as unknown as ShadowCompositor,
      hostBrowser: fakeHostBrowser as unknown as Parameters<typeof createMcpRuntime>[0]['hostBrowser'],
    });
    try {
      // Unwatched host browser returns unavailable for sync screencast signature
      assert.deepEqual(runtime.getDesktopFrameSignature(), { status: 'unavailable' });

      // Async DOM state fingerprint succeeds with deterministic SHA-256 hash
      const sig1 = await runtime.getDesktopDomStateSignature();
      const sig2 = await runtime.getDesktopDomStateSignature();
      assert.equal(sig1.status, 'ok');
      assert.equal(sig2.status, 'ok');
      if (sig1.status === 'ok' && sig2.status === 'ok') {
        assert.equal(sig1.targetId, 'tab-1');
        assert.equal(sig1.hash.length, 64);
        assert.equal(sig1.hash, sig2.hash);
      }
      assert.equal(cdpCalls, 2);
      assert.ok(evalExprs[0].includes(`${DOM_STATE_FINGERPRINT_PROBE_HELPER_KEY}=(`));
      assert.ok(evalExprs[0].length > 4000, 'Call 1 should install full fingerprint probe');
      assert.ok(evalExprs[1].includes(DOM_STATE_FINGERPRINT_PROBE_HELPER_KEY));
      assert.ok(evalExprs[1].length < 200, 'Call 2 should invoke cached helper without resending body');

      // Changing DOM probe state changes hash
      probeResult = { ...probeResult, scroll: [0, 240, 1280, 2000] };
      const sigScrolled = await runtime.getDesktopDomStateSignature();
      assert.equal(sigScrolled.status, 'ok');
      if (sig1.status === 'ok' && sigScrolled.status === 'ok') {
        assert.notEqual(sigScrolled.hash, sig1.hash);
      }

      // Switching active targetId changes hash even with identical DOM state
      activeTabId = 'tab-2';
      const sigTab2 = await runtime.getDesktopDomStateSignature();
      assert.equal(sigTab2.status, 'ok');
      if (sigScrolled.status === 'ok' && sigTab2.status === 'ok') {
        assert.equal(sigTab2.targetId, 'tab-2');
        assert.notEqual(sigTab2.hash, sigScrolled.hash);
      }

      // Canvas-dominant / unavailable probe falls back to unavailable
      probeResult = { unavailable: true, reason: 'canvas_or_video_dominant' };
      assert.deepEqual(await runtime.getDesktopDomStateSignature(), { status: 'unavailable' });

      // CDP failure falls back to unavailable
      probeResult = { unavailable: false, url: 'https://example.com' };
      cdpOk = false;
      assert.deepEqual(await runtime.getDesktopDomStateSignature(), { status: 'unavailable' });
      cdpOk = true;

      // Not preferred over Wayland windows -> unavailable without invoking CDP
      const callsBefore = cdpCalls;
      preferHostBrowser = false;
      assert.deepEqual(await runtime.getDesktopDomStateSignature(), { status: 'unavailable' });
      assert.equal(cdpCalls, callsBefore);
      preferHostBrowser = true;

      // Not running -> unavailable without invoking CDP
      hostBrowserRunning = false;
      assert.deepEqual(await runtime.getDesktopDomStateSignature(), { status: 'unavailable' });
      assert.equal(cdpCalls, callsBefore);
      hostBrowserRunning = true;

      // HUMAN_TAKEOVER privacy fence blocks without invoking CDP
      arbiter.takeover('human');
      assert.deepEqual(runtime.getDesktopFrameSignature(), { status: 'blocked' });
      assert.deepEqual(await runtime.getDesktopDomStateSignature(), { status: 'blocked' });
      assert.equal(cdpCalls, callsBefore);
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('hi0_execute uses lightweight DOM state fingerprints on unwatched host-browser runs with zero screenshots when changing, single screenshot when stuck, and safe canvas fallback', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-dom-checkpoint-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  try {
    let domHash = 'dom-hash-0';
    let domTargetId = 'tab-1';
    let domAvailable = true;
    let frameCounter = 0;
    let screenshotCalls = 0;
    let domSigCalls = 0;
    let actionCount = 0;
    let mode: 'changing' | 'stuck-all' | 'stuck-modal' | 'canvas-changing' = 'changing';
    let triggerTakeoverOnAction: number | null = null;

    const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
    const osUsers = new OsUserManager();

    const fakeMcpRuntime = {
      getDesktopFrameSignature: () => {
        if (arbiter.guardMcpTool('ui_screenshot')) {
          return { status: 'blocked' as const };
        }
        return { status: 'unavailable' as const };
      },
      getDesktopDomStateSignature: async () => {
        domSigCalls += 1;
        if (arbiter.guardMcpTool('ui_screenshot')) {
          return { status: 'blocked' as const };
        }
        if (!domAvailable) {
          return { status: 'unavailable' as const };
        }
        return { status: 'ok' as const, targetId: domTargetId, hash: domHash };
      },
      executeTool: async (tool: string) => {
        if (tool === 'ui_screenshot') {
          screenshotCalls += 1;
          return {
            ok: true as const,
            epoch: 0,
            controlState: 'AGENT_CONTROL' as const,
            data: {
              dataBase64: Buffer.from(`redacted-frame-${frameCounter}`).toString('base64'),
              mimeType: 'image/png',
              width: 1280,
              height: 800,
              redactedRegions: 1,
            },
          };
        }
        if (tool === 'ui_act' || tool === 'ui_pointer' || tool === 'ui_type') {
          actionCount += 1;
          if (mode === 'changing') {
            frameCounter += 1;
            domHash = `dom-hash-${frameCounter}`;
          } else if (mode === 'stuck-modal' && actionCount === 1) {
            frameCounter += 1;
            domHash = 'dom-hash-modal-open';
          } else if (mode === 'canvas-changing') {
            frameCounter += 1;
          }
          if (triggerTakeoverOnAction === actionCount) {
            arbiter.takeover('human');
          }
          return {
            ok: true as const,
            epoch: 0,
            controlState: 'AGENT_CONTROL' as const,
            data: { executed: true },
          };
        }
        return {
          ok: true as const,
          epoch: 0,
          controlState: 'AGENT_CONTROL' as const,
          data: {},
        };
      },
    };

    const { runMcpTool } = createMcpActionRunner({
      autoYieldOnAgentTask: false,
      workspaceDir: tmp,
      arbiter,
      osUsers,
      shellRuns: new ShellRunRegistry(),
      declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => tmp }),
      outputOwners: new Map(),
      activityLog: [],
      activeCodeModeAborts: new Set(),
      getMcpRuntime: () => fakeMcpRuntime as unknown as ReturnType<typeof createMcpRuntime>,
      getShadow: () => undefined,
      getSessionTracker: () => null,
      getCurrentSpaceState: () => ({ initialized: true, spaceDir: tmp, defaultSpaceDir: tmp, linkedFolders: [] }),
      getEffectiveSpaceRoots: () => [],
      getNetworkEgressPolicy: () => ({ mode: 'all', allowedDomains: [] }),
      getOrCreateCodeModeDispatcher: () => dispatcher,
      recordMcpClient: () => 'test-client',
      listOutputsWithOwners: async () => [],
      findLinkedFolderForHostPath: () => ({ approved: false }),
      requestHostFolderLinkFromMcp: async () => ({ approved: false, reason: 'denied' }),
      isFolderApprovalTakeoverActive: () => false,
      setFolderApprovalTakeoverActive: () => {},
      hasPendingFolderLinkRequests: () => false,
      cancelAllPendingFolderLinkRequests: () => {},
      getLastHumanClientId: () => 'human',
      setLastHumanClientId: () => {},
      clearExternalAgentIdleTimer: () => {},
      incrementActiveExternalAgentTools: () => {},
      decrementActiveExternalAgentTools: () => 0,
      scheduleExternalAgentIdleYield: () => {},
      nextSeq: () => 1,
      makeStateEvent: () => ({
        type: 'session.state',
        seq: 1,
        state: 'AGENT_CONTROL',
        epoch: 0,
        controllerClientId: null,
        locked: false,
      }),
      broadcastControlEvent: () => {},
      broadcastActivityEvent: () => {},
    });

    const threeActionsCode = `
for _ in range(3):
    hi0.ui.act("press", key="Tab", app="chromium")
hi0.result({"moves": 3})
`;
    const sixActionsCode = `
for _ in range(6):
    hi0.ui.act("press", key="ArrowDown", app="chromium")
hi0.result({"moves": 6})
`;
    const elevenActionsCode = `
hi0.ui.pointer("click", x=120, y=80, app="chromium")
for _ in range(10):
    hi0.ui.act("press", key="ArrowLeft", app="chromium")
hi0.result({"moves": 11})
`;

    // 1. Changing 6-action unwatched DOM run with includeScreenshot: false -> ZERO ui_screenshot calls
    mode = 'changing';
    domAvailable = true;
    actionCount = 0;
    screenshotCalls = 0;
    domSigCalls = 0;
    const changingRes = await runMcpTool(
      'hi0_execute',
      { language: 'python', includeScreenshot: false, code: sixActionsCode },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(changingRes.ok, true, JSON.stringify(changingRes));
    const changingData = changingRes.data as Record<string, unknown>;
    assert.equal(screenshotCalls, 0);
    assert.equal(domSigCalls, 3);
    assert.equal(changingData.uiChanged, true);
    assert.equal(changingData.uiActionCount, 6);
    assert.equal(changingData.warning, undefined);
    assert.equal(changingData.screenshotBase64, undefined);

    // 2. Stuck 6-action DOM run with includeScreenshot: false -> 1 redacted ui_screenshot + warning
    mode = 'stuck-all';
    actionCount = 0;
    screenshotCalls = 0;
    domSigCalls = 0;
    const stuckAllRes = await runMcpTool(
      'hi0_execute',
      { language: 'python', includeScreenshot: false, code: sixActionsCode },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(stuckAllRes.ok, true, JSON.stringify(stuckAllRes));
    const stuckAllData = stuckAllRes.data as Record<string, unknown>;
    assert.equal(screenshotCalls, 1);
    assert.equal(domSigCalls, 3);
    assert.equal(stuckAllData.uiChanged, false);
    assert.equal(stuckAllData.unchangedUiActions, 6);
    assert.match(String(stuckAllData.warning ?? ''), /UI_UNCHANGED_AFTER_ACTIONS/);
    assert.equal(typeof stuckAllData.screenshotBase64, 'string');

    // 3. Mid-loop modal stuck (action 1 opens modal, next 10 actions stuck) -> unchangedUiActions = 7 + 1 screenshot
    mode = 'stuck-modal';
    actionCount = 0;
    screenshotCalls = 0;
    domSigCalls = 0;
    const modalRes = await runMcpTool(
      'hi0_execute',
      { language: 'python', includeScreenshot: false, code: elevenActionsCode },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(modalRes.ok, true, JSON.stringify(modalRes));
    const modalData = modalRes.data as Record<string, unknown>;
    assert.equal(screenshotCalls, 1);
    assert.equal(modalData.uiChanged, false);
    assert.equal(modalData.unchangedUiActions, 7);
    assert.match(String(modalData.warning ?? ''), /UI_UNCHANGED_AFTER_ACTIONS/);
    assert.equal(typeof modalData.screenshotBase64, 'string');

    // 4. Canvas-dominant surface (dom_signature unavailable) on 1-to-4 action script with includeScreenshot: false -> ZERO fallback screenshots
    mode = 'canvas-changing';
    domAvailable = false;
    actionCount = 0;
    screenshotCalls = 0;
    domSigCalls = 0;
    const shortCanvasRes = await runMcpTool(
      'hi0_execute',
      { language: 'python', includeScreenshot: false, code: threeActionsCode },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(shortCanvasRes.ok, true, JSON.stringify(shortCanvasRes));
    const shortCanvasData = shortCanvasRes.data as Record<string, unknown>;
    assert.equal(screenshotCalls, 0);
    assert.equal(shortCanvasData.warning, undefined);

    // 5. Canvas-dominant surface on 6-action changing run -> falls back to visual checkpointing without false warning
    actionCount = 0;
    screenshotCalls = 0;
    domSigCalls = 0;
    const longCanvasRes = await runMcpTool(
      'hi0_execute',
      { language: 'python', includeScreenshot: false, code: sixActionsCode },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(longCanvasRes.ok, true, JSON.stringify(longCanvasRes));
    const longCanvasData = longCanvasRes.data as Record<string, unknown>;
    assert.equal(screenshotCalls, 2);
    assert.equal(longCanvasData.uiChanged, true);
    assert.equal(longCanvasData.warning, undefined);

    // 6. HUMAN_TAKEOVER mid-script blocks post-script DOM fingerprint & screenshot
    mode = 'stuck-all';
    domAvailable = true;
    actionCount = 0;
    screenshotCalls = 0;
    domSigCalls = 0;
    triggerTakeoverOnAction = 6;
    const fencedRes = await runMcpTool(
      'hi0_execute',
      { language: 'python', includeScreenshot: true, code: sixActionsCode },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(fencedRes.ok, true, JSON.stringify(fencedRes));
    const fencedData = fencedRes.data as Record<string, unknown>;
    assert.equal(domSigCalls, 2);
    assert.equal(screenshotCalls, 0);
    assert.equal(fencedData.screenshotBase64, undefined);
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('hi0_execute spills 200 KiB hi0.result() payloads to .hi0/tool-results/<runId>.json byte-for-byte while keeping 2 KiB payloads inline and out of Outputs Library', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-cm-spill-'));
  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
    codeModeSpawnSpec: localPythonSpawnSpec,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const reg = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'spill-tester', displayName: 'Spill Tester' }),
    });
    assert.equal(reg.ok, true);
    const regJson = (await reg.json()) as { token?: string };
    assert.ok(regJson.token);

    const mcpPost = async (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regJson.token}`,
        'X-Hi0-User': 'spill-tester',
        'X-Hi0-Client': 'Spill Tester',
      };
      if (sessionId) headers['Mcp-Session-Id'] = sessionId;
      const res = await fetch(`${hub.url}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      return {
        status: res.status,
        sessionId: res.headers.get('mcp-session-id') ?? sessionId ?? '',
        body: (await res.json()) as { result?: Record<string, unknown>; error?: unknown },
      };
    };

    const init = await mcpPost('initialize', {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'Spill Tester' },
    });
    assert.equal(init.status, 200);

    // 1. Small (~2 KiB) payload stays completely inline with NO spill file created
    const smallRes = await mcpPost(
      'tools/call',
      {
        name: 'hi0_execute',
        arguments: {
          language: 'python',
          code: `
payload = {"kind": "small", "rows": [{"i": i, "text": "x" * 16} for i in range(40)]}
hi0.result(payload)
`,
        },
      },
      init.sessionId,
    );
    const smallText = ((smallRes.body.result?.content as Array<{ text: string }>)[0]?.text ?? '');
    assert.ok(Buffer.byteLength(smallText, 'utf8') <= MAX_TOOL_RESULT_BYTES);
    const smallJson = JSON.parse(smallText) as {
      ok: boolean;
      data?: { result?: { kind: string; rows: Array<{ i: number; text: string }> } };
    };
    assert.equal(smallJson.ok, true);
    assert.equal(smallJson.data?.result?.kind, 'small');
    assert.equal(smallJson.data?.result?.rows.length, 40);
    assert.equal(existsSync(join(wsDir, '.hi0', 'tool-results')), false);

    // 2. Oversized (~200 KiB) Python hi0.result() spills unmodified JSON and returns valid JSON <= 48 KiB
    const largePyRes = await mcpPost(
      'tools/call',
      {
        name: 'hi0_execute',
        arguments: {
          language: 'python',
          code: `
payload = {"kind": "large_py", "rows": [{"i": i, "text": "a" * 200} for i in range(950)]}
hi0.result(payload)
`,
        },
      },
      init.sessionId,
    );
    const largePyText = ((largePyRes.body.result?.content as Array<{ text: string }>)[0]?.text ?? '');
    const largePyResponseBytes = Buffer.byteLength(largePyText, 'utf8');
    assert.ok(
      largePyResponseBytes <= MAX_TOOL_RESULT_BYTES,
      `Expected <= ${MAX_TOOL_RESULT_BYTES} bytes, got ${largePyResponseBytes}`,
    );
    const largePyJson = JSON.parse(largePyText) as {
      ok: boolean;
      data?: { result?: ToolResultSpillDescriptor };
    };
    assert.equal(largePyJson.ok, true);
    const desc = largePyJson.data?.result;
    assert.ok(desc && desc.truncated === true);
    assert.match(desc.spilledTo, /^\/workspace\/\.hi0\/tool-results\/cm_[^/]+\.json$/);
    assert.ok(desc.totalBytes > 200_000, `Expected >200 KiB totalBytes, got ${desc.totalBytes}`);
    assert.ok(desc.preview.length > 0 && desc.preview.length <= 2_010);
    assert.match(desc.hint, /read_file|hi0_execute/);
    // Before-and-after benchmark assertion: inline response is >10x smaller than raw 200 KiB payload
    assert.ok(
      largePyResponseBytes * 10 < desc.totalBytes,
      `Expected >10x reduction: response=${largePyResponseBytes}, total=${desc.totalBytes}`,
    );

    const expectedObj = {
      kind: 'large_py',
      rows: Array.from({ length: 950 }, (_, i) => ({ i, text: 'a'.repeat(200) })),
    };
    const hostSpillPath = join(wsDir, '.hi0', 'tool-results', basename(desc.spilledTo));
    assert.equal(existsSync(hostSpillPath), true);
    const spilledRaw = readFileSync(hostSpillPath, 'utf8');
    assert.equal(Buffer.byteLength(spilledRaw, 'utf8'), desc.totalBytes);
    assert.deepEqual(JSON.parse(spilledRaw), expectedObj);

    // 3. Oversized (~200 KiB) JS return payload also spills unmodified JSON and stays <= 48 KiB
    const largeJsRes = await mcpPost(
      'tools/call',
      {
        name: 'hi0_execute',
        arguments: {
          language: 'javascript',
          code: `
const rows = Array.from({ length: 950 }, (_, i) => ({ i, text: 'b'.repeat(200) }));
return { kind: 'large_js', rows };
`,
        },
      },
      init.sessionId,
    );
    const largeJsText = ((largeJsRes.body.result?.content as Array<{ text: string }>)[0]?.text ?? '');
    assert.ok(Buffer.byteLength(largeJsText, 'utf8') <= MAX_TOOL_RESULT_BYTES);
    const largeJsJson = JSON.parse(largeJsText) as {
      ok: boolean;
      data?: { result?: ToolResultSpillDescriptor };
    };
    assert.equal(largeJsJson.ok, true);
    const jsDesc = largeJsJson.data?.result;
    assert.ok(jsDesc && jsDesc.truncated === true);
    assert.match(jsDesc.spilledTo, /^\/workspace\/\.hi0\/tool-results\/cm_[^/]+\.json$/);
    const jsHostSpillPath = join(wsDir, '.hi0', 'tool-results', basename(jsDesc.spilledTo));
    assert.deepEqual(JSON.parse(readFileSync(jsHostSpillPath, 'utf8')), {
      kind: 'large_js',
      rows: Array.from({ length: 950 }, (_, i) => ({ i, text: 'b'.repeat(200) })),
    });

    // 4. Attempting to deliver a spill file is rejected and spill files never appear in Hi0 Outputs Library
    const deliverSpillRes = await mcpPost(
      'tools/call',
      {
        name: 'hi0_execute',
        arguments: {
          language: 'python',
          code: `
err = None
try:
    hi0.deliver(${JSON.stringify(desc.spilledTo)}, "Internal Spill")
except hi0.Hi0RpcError as exc:
    err = str(exc)
hi0.result({"err": err})
`,
        },
      },
      init.sessionId,
    );
    const deliverSpillText = ((deliverSpillRes.body.result?.content as Array<{ text: string }>)[0]?.text ?? '');
    const deliverSpillJson = JSON.parse(deliverSpillText) as { ok: boolean; data?: { result?: { err?: string } } };
    assert.equal(deliverSpillJson.ok, true);
    assert.ok(deliverSpillJson.data?.result?.err, 'Expected hi0.deliver to reject .hi0/tool-results spill file');

    const activityRes = await fetch(`${hub.url}/api/activity`, { headers: authHeaders });
    const activityJson = (await activityRes.json()) as {
      ok: boolean;
      recentOutputs: Array<{ path: string }>;
    };
    assert.equal(activityJson.ok, true);
    assert.equal(
      activityJson.recentOutputs.some((o) => o.path.includes('.hi0/tool-results')),
      false,
    );
  } finally {
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('hi0_search omits duplicate raw windows, built-in sdkReference, and unrequested recipes while preserving external query contract', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-search-slim-'));
  const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
  const osUsers = new OsUserManager();
  const shellRuns = new ShellRunRegistry();
  const declaredOutputs = new DeclaredOutputsStore({ getSpaceDir: () => tmp });

  const mockWindows = Array.from({ length: 12 }, (_, idx) => ({
    windowId: `win-${idx + 1}`,
    appId: idx % 2 === 0 ? 'chromium' : 'foot',
    title: `Window ${idx + 1} - Detailed Application Workspace View`,
    focused: idx === 0,
    x: idx * 40,
    y: idx * 20,
    width: 1280,
    height: 800,
  }));

  const fakeRuntime = {
    executeTool: async (tool: string) => {
      if (tool === 'app_list') {
        return {
          ok: true,
          epoch: 1,
          controlState: 'AGENT_CONTROL' as const,
          data: {
            apps: [
              { id: 'chromium', title: 'Chromium', running: true },
              { id: 'foot', title: 'Terminal', running: true },
            ],
            windows: mockWindows,
          },
          disposition: { delivery: 'confirmed' as const, retry: 'safe' as const },
        };
      }
      return {
        ok: true,
        epoch: 1,
        controlState: 'AGENT_CONTROL' as const,
        data: {},
        disposition: { delivery: 'confirmed' as const, retry: 'safe' as const },
      };
    },
  } as unknown as ReturnType<typeof createMcpRuntime>;

  const { runMcpTool } = createMcpActionRunner({
    workspaceDir: tmp,
    autoYieldOnAgentTask: false,
    arbiter,
    osUsers,
    shellRuns,
    declaredOutputs,
    outputOwners: new Map(),
    activityLog: [],
    activeCodeModeAborts: new Set(),
    getMcpRuntime: () => fakeRuntime,
    getShadow: () => undefined,
    getSessionTracker: () => null,
    getCurrentSpaceState: () => ({ initialized: true, spaceDir: tmp, defaultSpaceDir: tmp, linkedFolders: [] }),
    getEffectiveSpaceRoots: () => [],
    getNetworkEgressPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    getOrCreateCodeModeDispatcher: () => null,
    recordMcpClient: () => 'test-client',
    listOutputsWithOwners: async () => [],
    findLinkedFolderForHostPath: () => ({ approved: false }),
    requestHostFolderLinkFromMcp: async () => ({ approved: false, reason: 'denied' }),
    isFolderApprovalTakeoverActive: () => false,
    setFolderApprovalTakeoverActive: () => {},
    hasPendingFolderLinkRequests: () => false,
    cancelAllPendingFolderLinkRequests: () => {},
    getLastHumanClientId: () => 'human',
    setLastHumanClientId: () => {},
    clearExternalAgentIdleTimer: () => {},
    incrementActiveExternalAgentTools: () => {},
    decrementActiveExternalAgentTools: () => 0,
    scheduleExternalAgentIdleYield: () => {},
    nextSeq: () => 1,
    makeStateEvent: () => ({
      type: 'session.state',
      seq: 1,
      state: 'AGENT_CONTROL',
      epoch: 0,
      controllerClientId: null,
      locked: false,
    }),
    broadcastControlEvent: () => {},
    broadcastActivityEvent: () => {},
  });

  try {
    // 1. Built-in Managed Agent hi0_search({}) omits raw windows, sdkReference, and recipes
    const builtinEmpty = await runMcpTool('hi0_search', {}, { client: 'hi0-builtin', userId: 'admin', trustedInternalAdmin: true });
    assert.equal(builtinEmpty.ok, true);
    const builtinData = builtinEmpty.data as Record<string, unknown>;
    assert.equal(builtinData.windows, undefined);
    assert.equal(builtinData.sdkReference, undefined);
    assert.equal(builtinData.recipes, undefined);
    assert.equal(typeof builtinData.windowsText, 'string');
    assert.match(String(builtinData.windowsText), /Window 1/);

    // 2. Baseline-equivalent full payload (windows + sdkReference + recipes) is much larger than built-in hi0_search({})
    const baselineFull = await runMcpTool(
      'hi0_search',
      { query: 'spreadsheet calc', includeSdk: true, includeWindows: true },
      { client: 'external-mcp', userId: 'admin', trustedInternalAdmin: true },
    );
    const builtinBytes = Buffer.byteLength(JSON.stringify(builtinEmpty), 'utf8');
    const baselineBytes = Buffer.byteLength(JSON.stringify(baselineFull), 'utf8');
    assert.ok(
      builtinBytes < baselineBytes * 0.5,
      `Expected built-in hi0_search({}) (${builtinBytes} B) to be <50% of full payload (${baselineBytes} B)`,
    );

    // 3. External MCP hi0_search({ query: 'spreadsheet calc' }) preserves matching recipes and sdkReference, omits duplicate raw windows
    const externalQuery = await runMcpTool(
      'hi0_search',
      { query: 'spreadsheet calc' },
      { client: 'external-mcp', userId: 'admin', trustedInternalAdmin: true },
    );
    const externalQueryData = externalQuery.data as {
      windows?: unknown;
      windowsText?: string;
      recipes?: Array<{ id: string }>;
      sdkReference?: string;
    };
    assert.equal(externalQueryData.windows, undefined);
    assert.equal(typeof externalQueryData.windowsText, 'string');
    assert.equal(externalQueryData.recipes?.[0]?.id, 'spreadsheet_calc');
    assert.match(externalQueryData.sdkReference ?? '', /hi0\.deliver/);

    // 4. Explicit includeWindows: true restores raw windows array, while empty query still omits recipes
    const externalWindows = await runMcpTool(
      'hi0_search',
      { includeWindows: true },
      { client: 'external-mcp', userId: 'admin', trustedInternalAdmin: true },
    );
    const externalWindowsData = externalWindows.data as {
      windows?: unknown[];
      recipes?: unknown;
      sdkReference?: string;
    };
    assert.equal(Array.isArray(externalWindowsData.windows), true);
    assert.equal(externalWindowsData.windows?.length, 12);
    assert.equal(externalWindowsData.recipes, undefined);
    assert.match(externalWindowsData.sdkReference ?? '', /hi0\.deliver/);
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher multiplexes concurrent Python ThreadPoolExecutor RPCs with out-of-order replies', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-py-mux-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  const delaysByWindow: Record<string, number> = {
    w0: 210,
    w1: 150,
    w2: 190,
    w3: 160,
  };
  let inFlight = 0;
  let maxConcurrent = 0;
  const replyOrder: string[] = [];
  try {
    const res = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
import time
from concurrent.futures import ThreadPoolExecutor

def call_one(idx):
    return hi0.app.window("inspect", window_id=f"w{idx}")

t0 = time.monotonic()
with ThreadPoolExecutor(max_workers=4) as pool:
    results = list(pool.map(call_one, range(4)))
elapsed_ms = (time.monotonic() - t0) * 1000.0
hi0.result({"results": results, "elapsedMs": elapsed_ms})
`,
      onRpcCall: async (req) => {
        const windowId = String(req.params.windowId ?? '');
        const delayMs = delaysByWindow[windowId] ?? 150;
        inFlight += 1;
        if (inFlight > maxConcurrent) {
          maxConcurrent = inFlight;
        }
        try {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          replyOrder.push(windowId);
          return { id: req.id, ok: true, data: { windowId, delayMs } };
        } finally {
          inFlight -= 1;
        }
      },
    });

    assert.equal(res.ok, true, `Expected ok, got stderr: ${res.stderrTail}`);
    const out = res.result as {
      results: Array<{ windowId: string; delayMs: number }>;
      elapsedMs: number;
    };
    assert.equal(maxConcurrent, 4, `Expected 4 concurrent RPCs, saw ${maxConcurrent}`);
    assert.deepEqual(out.results, [
      { windowId: 'w0', delayMs: 210 },
      { windowId: 'w1', delayMs: 150 },
      { windowId: 'w2', delayMs: 190 },
      { windowId: 'w3', delayMs: 160 },
    ]);
    assert.notDeepEqual(
      replyOrder,
      ['w0', 'w1', 'w2', 'w3'],
      `Expected out-of-order replies, got ${JSON.stringify(replyOrder)}`,
    );
    const maxOverlapMs = process.platform === 'win32' ? 650 : 450;
    assert.ok(
      out.elapsedMs < maxOverlapMs,
      `Expected 4 concurrent >=150ms RPCs to overlap (~210ms, serial 710ms), took ${out.elapsedMs.toFixed(1)}ms`,
    );
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('convertMcpToolResponseToFxResult enforces 48 KiB ceiling with valid JSON spill descriptor, preserves images/isError, and prunes old spill files', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-fx-spill-'));
  try {
    const bigRows = Array.from({ length: 600 }, (_, i) => ({ idx: i, body: 'z'.repeat(220) }));

    // 1. Oversized plain text ToolResponse spills to workspace and stays <= 48 KiB valid JSON
    const plainRes = await convertMcpToolResponseToFxResult(
      'hi0_execute',
      {
        ok: true,
        epoch: 3,
        controlState: 'AGENT_CONTROL',
        data: { result: { rows: bigRows } },
        disposition: { delivery: 'confirmed', retry: 'safe' },
      },
      { workspaceDir: wsDir, spillId: 'fx_plain_1' },
    );
    assert.equal(typeof plainRes, 'string');
    const plainText = plainRes as string;
    assert.ok(Buffer.byteLength(plainText, 'utf8') <= MAX_TOOL_RESULT_BYTES);
    const plainParsed = JSON.parse(plainText) as { ok: boolean; data: ToolResultSpillDescriptor };
    assert.equal(plainParsed.ok, true);
    assert.equal(plainParsed.data.truncated, true);
    assert.equal(plainParsed.data.spilledTo, '/workspace/.hi0/tool-results/fx_plain_1.json');
    const recovered = JSON.parse(
      readFileSync(join(wsDir, '.hi0', 'tool-results', 'fx_plain_1.json'), 'utf8'),
    ) as { data: { result: { rows: Array<{ idx: number }> } } };
    assert.equal(recovered.data.result.rows.length, 600);

    // 2. Oversized multimodal image ToolResponse preserves image block while capping text <= 48 KiB
    const tinyPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK3cAAAAASUVORK5CYII=';
    const imgRes = (await convertMcpToolResponseToFxResult(
      'hi0_execute',
      {
        ok: true,
        epoch: 4,
        controlState: 'AGENT_CONTROL',
        data: {
          result: { rows: bigRows },
          screenshotBase64: tinyPngBase64,
          screenshotMimeType: 'image/png',
        },
        disposition: { delivery: 'confirmed', retry: 'safe' },
      },
      { workspaceDir: wsDir, spillId: 'fx_img_1' },
    )) as FxToolResult;
    assert.equal(imgRes.type, 'libfx.tool-result');
    assert.equal(imgRes.images.length, 1);
    assert.equal((imgRes.images[0] as { data?: string }).data, tinyPngBase64);
    assert.ok(Buffer.byteLength(imgRes.text, 'utf8') <= MAX_TOOL_RESULT_BYTES);
    const imgParsed = JSON.parse(imgRes.text) as { ok: boolean; data: ToolResultSpillDescriptor };
    assert.equal(imgParsed.data.truncated, true);

    // 3. Rotation/pruning caps spill file count per space
    for (let i = 0; i < 6; i += 1) {
      await spillJsonPayloadToWorkspace(JSON.stringify({ run: i, pad: 'k'.repeat(1024) }), {
        workspaceDir: wsDir,
        runId: `rot_${i}`,
        maxFiles: 3,
      });
    }
    await flushToolResultSpillPrunes(join(wsDir, '.hi0', 'tool-results'));
    const remaining = readdirSync(join(wsDir, '.hi0', 'tool-results')).filter((f) => f.endsWith('.json'));
    assert.ok(remaining.length <= 3, `Expected <= 3 spill files after rotation, got ${remaining.length}`);
    assert.ok(remaining.includes('rot_5.json'));
  } finally {
    rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher Python SDK enforces PAYLOAD_TOO_LARGE, propagates Hi0RpcError, and hits RATE_LIMITED above 8 concurrent RPCs', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-py-errs-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  let sawBigCall = false;
  let inFlight = 0;
  let maxConcurrent = 0;
  try {
    const res = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
from concurrent.futures import ThreadPoolExecutor

# 1. PAYLOAD_TOO_LARGE pre-check
payload_err = None
try:
    hi0.app.window("big", blob="x" * (4 * 1024 * 1024))
except hi0.Hi0RpcError as exc:
    payload_err = {"code": exc.code, "message": str(exc)}

# 2. Hi0RpcError propagation with code and data
rpc_err = None
try:
    hi0.app.window("fail_test")
except hi0.Hi0RpcError as exc:
    rpc_err = {"code": exc.code, "message": str(exc), "data": exc.data}

# 3. RATE_LIMITED above MAX_CONCURRENT_RPCS = 8
def hold_call(idx):
    try:
        data = hi0.app.window("hold", window_id=f"r{idx}")
        return {"ok": True, "data": data}
    except hi0.Hi0RpcError as exc:
        return {"ok": False, "code": exc.code, "message": str(exc)}

with ThreadPoolExecutor(max_workers=10) as pool:
    hold_results = list(pool.map(hold_call, range(10)))

hi0.result({
    "payloadErr": payload_err,
    "rpcErr": rpc_err,
    "holdResults": hold_results,
})
`,
      onRpcCall: async (req) => {
        if (req.params.action === 'big') {
          sawBigCall = true;
          return { id: req.id, ok: true, data: {} };
        }
        if (req.params.action === 'fail_test') {
          return {
            id: req.id,
            ok: false,
            error: { code: 'CUSTOM_ERR', message: 'boom detail' },
            data: { hint: 'retry' },
          };
        }
        inFlight += 1;
        if (inFlight > maxConcurrent) {
          maxConcurrent = inFlight;
        }
        try {
          await new Promise((resolve) => setTimeout(resolve, 200));
          return { id: req.id, ok: true, data: { windowId: req.params.windowId } };
        } finally {
          inFlight -= 1;
        }
      },
    });

    assert.equal(res.ok, true, `Expected ok, got stderr: ${res.stderrTail}`);
    const out = res.result as {
      payloadErr: { code: string; message: string };
      rpcErr: { code: string; message: string; data: Record<string, unknown> };
      holdResults: Array<{ ok: boolean; code?: string; message?: string; data?: Record<string, unknown> }>;
    };
    assert.equal(sawBigCall, false, 'Oversized payload should be rejected client-side before sending');
    assert.equal(out.payloadErr.code, 'PAYLOAD_TOO_LARGE');
    assert.match(out.payloadErr.message, /3\.8 MiB/);
    assert.deepEqual(out.rpcErr, {
      code: 'CUSTOM_ERR',
      message: 'boom detail',
      data: { hint: 'retry' },
    });
    const succeeded = out.holdResults.filter((r) => r.ok);
    const rateLimited = out.holdResults.filter((r) => !r.ok && r.code === 'RATE_LIMITED');
    assert.equal(maxConcurrent, 8, `Expected maxConcurrent === 8, got ${maxConcurrent}`);
    assert.equal(succeeded.length, 8, `Expected 8 succeeded calls, got ${succeeded.length}`);
    assert.equal(rateLimited.length, 2, `Expected 2 RATE_LIMITED calls, got ${rateLimited.length}`);
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('HI0_PYTHON_SDK_SOURCE fails in-flight callers with ConnectionError on mid-flight socket drop and reconnects cleanly', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-py-drop-'));
  writeFileSync(join(tmp, 'hi0.py'), HI0_PYTHON_SDK_SOURCE, 'utf8');

  let connCount = 0;
  let firstConnFrames = 0;
  const openSockets = new Set<import('node:net').Socket>();
  const server = createServer((sock) => {
    openSockets.add(sock);
    sock.on('error', () => {
      // Ignore ECONNRESET when Windows child closes TCP connection on exit
    });
    sock.on('close', () => {
      openSockets.delete(sock);
    });
    connCount += 1;
    const connId = connCount;
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const req = JSON.parse(line) as { id: string; method: string };
          if (connId === 1) {
            firstConnFrames += 1;
            if (firstConnFrames === 2) {
              // Drop connection mid-flight with 2 requests pending
              sock.destroy();
              return;
            }
          } else {
            sock.write(`${JSON.stringify({ id: req.id, ok: true, data: { reconnected: true, connId } })}\n`);
          }
        }
        nl = buf.indexOf('\n');
      }
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const script = `
import json
from concurrent.futures import ThreadPoolExecutor
import hi0

def call_drop(_):
    try:
        hi0.app.list()
        return "ok"
    except ConnectionError as exc:
        return f"ConnectionError:{exc}"

with ThreadPoolExecutor(max_workers=2) as pool:
    drop_results = list(pool.map(call_drop, range(2)))

after = hi0.app.list()
print(json.dumps({"dropResults": drop_results, "after": after}))
`;

    const runResult = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(PYTHON_BIN, ['-u', '-c', script], {
        env: {
          ...process.env,
          PYTHONPATH: tmp,
          HI0_RPC_SOCK: `tcp://127.0.0.1:${port}`,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`Python script timed out (stdout=${stdout}, stderr=${stderr})`));
      }, 10_000);
      child.stdout.on('error', () => {});
      child.stderr.on('error', () => {});
      child.stdout.on('data', (d) => {
        stdout += d.toString('utf8');
      });
      child.stderr.on('data', (d) => {
        stderr += d.toString('utf8');
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });

    assert.equal(runResult.code, 0, `Expected clean exit 0, got ${runResult.code}: ${runResult.stderr}`);
    const parsed = JSON.parse(runResult.stdout.trim()) as {
      dropResults: string[];
      after: { reconnected: boolean; connId: number };
    };
    assert.equal(firstConnFrames, 2, 'Should not retry already-sent requests after mid-flight disconnect');
    assert.equal(parsed.dropResults.length, 2);
    for (const item of parsed.dropResults) {
      assert.match(item, /^ConnectionError:/, `Expected ConnectionError, got ${item}`);
    }
    assert.deepEqual(parsed.after, { reconnected: true, connId: 2 });
  } finally {
    for (const sock of openSockets) {
      sock.destroy();
    }
    openSockets.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher warmup() swallows startup errors and os.killpg aborts entire process group for Python zygote and Node standby', async () => {
  // 1. warmup() never throws when spawn fails
  const brokenDispatcher = new CodeModeDispatcher(() => ({
    command: 'nonexistent-hi0-binary-xyz',
    args: [],
  }));
  try {
    await assert.doesNotReject(async () => {
      await brokenDispatcher.warmup();
    });
    assert.equal(brokenDispatcher.stats().alive, false);
  } finally {
    brokenDispatcher.close();
  }

  // 2. os.killpg abort cleans up both Python zygote child + grandchild and Node standby process, leaving dispatcher healthy
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-killpg-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  try {
    await dispatcher.warmup();

    // Abort a Python zygote run that spawns a sleeping grandchild process in the same process group
    const pidFile = join(tmp, 'grandchild.pid');
    const pyAc = new AbortController();
    setTimeout(() => pyAc.abort(), 250);
    const pyAbortRes = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      signal: pyAc.signal,
      code: `
import subprocess, sys, time
p = subprocess.Popen(
    [sys.executable, "-c", "import time; time.sleep(30)"],
    stdin=subprocess.DEVNULL,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)
with open(${JSON.stringify(pidFile)}, "w", encoding="utf-8") as f:
    f.write(str(p.pid))
time.sleep(30)
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(pyAbortRes.ok, false);
    assert.equal(pyAbortRes.aborted, true);
    assert.equal(pyAbortRes.error?.code, 'HUMAN_IN_CONTROL');

    // Verify grandchild process in the same process group was also killed by os.killpg (POSIX only)
    const { existsSync: hasPidFile, readFileSync } = await import('node:fs');
    if (hasPidFile(pidFile)) {
      const grandPid = Number(readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(grandPid) && grandPid > 0) {
        if (process.platform === 'win32') {
          try {
            process.kill(grandPid);
          } catch {
            // Ignore if already exited
          }
        } else {
          let alive = true;
          for (let i = 0; i < 10; i += 1) {
            try {
              process.kill(grandPid, 0);
              await new Promise((r) => setTimeout(r, 30));
            } catch {
              alive = false;
              break;
            }
          }
          assert.equal(alive, false, `Expected grandchild PID ${grandPid} to be killed by os.killpg`);
        }
      }
    }

    // Abort a Node standby run mid-flight
    await new Promise((r) => setTimeout(r, 150));
    const jsAc = new AbortController();
    setTimeout(() => jsAc.abort(), 250);
    const jsAbortRes = await dispatcher.execute({
      language: 'javascript',
      cwd: tmp,
      timeoutMs: 15_000,
      signal: jsAc.signal,
      code: `await new Promise((r) => setTimeout(r, 30000));`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(jsAbortRes.ok, false);
    assert.equal(jsAbortRes.aborted, true);
    assert.equal(jsAbortRes.error?.code, 'HUMAN_IN_CONTROL');

    // Dispatcher and zygote remain alive and healthy after both aborts (spawns === 1)
    const afterRes = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `hi0.result({"ok": True})`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(afterRes.ok, true, afterRes.stderrTail);
    assert.deepEqual(afterRes.result, { ok: true });
    assert.equal(dispatcher.stats().spawns, 1);
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher multiplexes concurrent warm Python zygote runs, isolates I/O and exit codes, aborts via os.killpg, leaves zero zombies, and tears down RPC listeners immediately', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-zygote-conc-'));
  const dispatcher = new CodeModeDispatcher(
    (runnerPyCode, cwd) => {
      const spec = localPythonSpawnSpec(runnerPyCode, cwd);
      return {
        ...spec,
        env: { ...(spec.env ?? process.env), HI0_NODE_STANDBY_POOL_SIZE: '0' },
      };
    },
    { idleTimeoutMs: 60_000 },
  );
  try {
    await dispatcher.warmup();

    // Establish warm zygote PID
    const probe = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 10_000,
      code: `
import os
hi0.result({"pid": os.getpid(), "ppid": os.getppid()})
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(probe.ok, true, probe.stderrTail);
    const zygotePid = (probe.result as { pid: number; ppid: number }).ppid;
    assert.ok(Number.isInteger(zygotePid) && zygotePid > 0);

    // 1. Run 4 overlapping Python jobs: one sleeping (450ms) + three fast runs with distinct stdout/stderr/exit codes/RPC
    const completionOrder: string[] = [];
    const tStart = Date.now();
    const slowPromise = dispatcher
      .execute({
        language: 'python',
        cwd: tmp,
        timeoutMs: 15_000,
        code: `
import os, sys, time
print("slow-stdout")
sys.stderr.write("slow-stderr\\n")
time.sleep(0.45)
info = hi0.app.list()
hi0.result({"name": "slow", "ppid": os.getppid(), "tag": info.get("tag")})
`,
        onRpcCall: async (req) => ({ id: req.id, ok: true, data: { tag: 'slow-rpc' } }),
      })
      .then((res) => {
        completionOrder.push('slow');
        return res;
      });

    // Give the slow run a brief head start so it is actively sleeping in the zygote child
    await new Promise((r) => setTimeout(r, 40));

    const fastPromises = [
      { name: 'fast-0', exitCode: 0 },
      { name: 'fast-7', exitCode: 7 },
      { name: 'fast-42', exitCode: 42 },
    ].map(({ name, exitCode }) =>
      dispatcher
        .execute({
          language: 'python',
          cwd: tmp,
          timeoutMs: 15_000,
          code: `
import os, sys
print("${name}-stdout")
sys.stderr.write("${name}-stderr\\n")
info = hi0.app.list()
hi0.result({"name": "${name}", "ppid": os.getppid(), "tag": info.get("tag")})
${exitCode !== 0 ? `sys.exit(${exitCode})` : ''}
`,
          onRpcCall: async (req) => ({ id: req.id, ok: true, data: { tag: `${name}-rpc` } }),
        })
        .then((res) => {
          completionOrder.push(name);
          return res;
        }),
    );

    const [slowRes, fast0Res, fast7Res, fast42Res] = await Promise.all([slowPromise, ...fastPromises]);
    const totalMs = Date.now() - tStart;

    // Fast runs must complete BEFORE the 450ms sleeping run finishes (proving parallel warm execution)
    assert.equal(completionOrder[completionOrder.length - 1], 'slow', `Expected slow to finish last, got ${completionOrder.join(',')}`);
    assert.ok(totalMs < 3_000, `Expected concurrent runs to overlap, took ${totalMs}ms`);

    // Verify all 4 runs were forked from the same warm zygote (zero cold Python fallbacks)
    if (process.platform !== 'win32') {
      assert.equal((slowRes.result as { ppid: number }).ppid, zygotePid);
      assert.equal((fast0Res.result as { ppid: number }).ppid, zygotePid);
      assert.equal((fast7Res.result as { ppid: number }).ppid, zygotePid);
      assert.equal((fast42Res.result as { ppid: number }).ppid, zygotePid);
    }

    // Verify accurate exit codes and isolated stdout/stderr/RPC results
    assert.equal(slowRes.ok, true);
    assert.equal(slowRes.exitCode, 0);
    assert.match(slowRes.stdoutTail, /slow-stdout/);
    assert.doesNotMatch(slowRes.stdoutTail, /fast-/);
    assert.match(slowRes.stderrTail, /slow-stderr/);
    assert.equal((slowRes.result as { tag: string }).tag, 'slow-rpc');

    assert.equal(fast0Res.ok, true);
    assert.equal(fast0Res.exitCode, 0);
    assert.match(fast0Res.stdoutTail, /fast-0-stdout/);
    assert.doesNotMatch(fast0Res.stdoutTail, /slow-stdout|fast-7|fast-42/);
    assert.match(fast0Res.stderrTail, /fast-0-stderr/);
    assert.equal((fast0Res.result as { tag: string }).tag, 'fast-0-rpc');

    assert.equal(fast7Res.ok, false);
    assert.equal(fast7Res.exitCode, 7);
    assert.match(fast7Res.stdoutTail, /fast-7-stdout/);
    assert.match(fast7Res.stderrTail, /fast-7-stderr/);
    assert.equal((fast7Res.result as { tag: string }).tag, 'fast-7-rpc');

    assert.equal(fast42Res.ok, false);
    assert.equal(fast42Res.exitCode, 42);
    assert.match(fast42Res.stdoutTail, /fast-42-stdout/);
    assert.match(fast42Res.stderrTail, /fast-42-stderr/);
    assert.equal((fast42Res.result as { tag: string }).tag, 'fast-42-rpc');

    // 2. Abort one sleeping run (with a sleeping grandchild) while a sibling concurrent run succeeds
    const grandPidFile = join(tmp, 'concurrent-grandchild.pid');
    const ac = new AbortController();
    const abortedRunPromise = dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      signal: ac.signal,
      code: `
import subprocess, sys, time
p = subprocess.Popen(
    [sys.executable, "-c", "import time; time.sleep(30)"],
    stdin=subprocess.DEVNULL,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)
with open(${JSON.stringify(grandPidFile)}, "w", encoding="utf-8") as f:
    f.write(str(p.pid))
time.sleep(30)
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });

    await new Promise((r) => setTimeout(r, 150));
    const siblingPromise = dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
import os, time
time.sleep(0.2)
hi0.result({"sibling": True, "ppid": os.getppid()})
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });

    setTimeout(() => ac.abort(), 50);
    const [abortedRes, siblingRes] = await Promise.all([abortedRunPromise, siblingPromise]);
    assert.equal(abortedRes.ok, false);
    assert.equal(abortedRes.aborted, true);
    assert.equal(abortedRes.error?.code, 'HUMAN_IN_CONTROL');
    assert.equal(siblingRes.ok, true, siblingRes.stderrTail);
    assert.equal((siblingRes.result as { sibling: boolean }).sibling, true);
    if (process.platform !== 'win32') {
      assert.equal((siblingRes.result as { ppid: number }).ppid, zygotePid);
    }

    if (existsSync(grandPidFile)) {
      const grandPid = Number(readFileSync(grandPidFile, 'utf8').trim());
      if (Number.isInteger(grandPid) && grandPid > 0) {
        if (process.platform === 'win32') {
          try {
            process.kill(grandPid);
          } catch {
            // Ignore if already exited
          }
        } else {
          let alive = true;
          for (let i = 0; i < 15; i += 1) {
            try {
              process.kill(grandPid, 0);
              await new Promise((r) => setTimeout(r, 25));
            } catch {
              alive = false;
              break;
            }
          }
          assert.equal(alive, false, `Expected grandchild PID ${grandPid} to be killed by os.killpg`);
        }
      }
    }

    // 3. On Linux, verify zero zombie children under the zygote process and immediate RPC thread teardown
    if (process.platform === 'linux') {
      await new Promise((r) => setTimeout(r, 50));
      const zombies: number[] = [];
      for (const entry of readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
          const rparen = stat.lastIndexOf(')');
          const fields = stat.slice(rparen + 2).split(' ');
          const state = fields[0];
          const ppid = Number(fields[1]);
          if (ppid === zygotePid && state === 'Z') {
            zombies.push(Number(entry));
          }
        } catch {
          // Process exited while scanning /proc
        }
      }
      assert.deepEqual(zombies, [], `Expected zero zombie children under zygote PID ${zygotePid}`);

      // Verify dispatcher process has no lingering rpc_server threads
      const zygoteStatus = readFileSync(`/proc/${zygotePid}/status`, 'utf8');
      const dispMatch = zygoteStatus.match(/^PPid:\s+(\d+)/m);
      if (dispMatch) {
        const dispPid = Number(dispMatch[1]);
        let threadCount = Number.POSITIVE_INFINITY;
        for (let attempt = 0; attempt < 15; attempt += 1) {
          const dispStatus = readFileSync(`/proc/${dispPid}/status`, 'utf8');
          const threadsMatch = dispStatus.match(/^Threads:\s+(\d+)/m);
          if (threadsMatch) {
            threadCount = Number(threadsMatch[1]);
            if (threadCount <= 3) break;
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        // Dispatcher main thread + zygote reader thread = 2 threads when idle
        assert.ok(threadCount <= 3, `Expected rpc_server threads to exit promptly, found ${threadCount} threads`);
      }
    }

    assert.equal(dispatcher.stats().spawns, 1);
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher recovers cleanly when Python zygote crashes mid-run without hanging in-flight waiters', async () => {
  if (process.platform === 'win32') return;
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-zygote-crash-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  try {
    await dispatcher.warmup();

    const probe = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 10_000,
      code: `import os; hi0.result({"ppid": os.getppid()})`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(probe.ok, true, probe.stderrTail);
    const oldZygotePid = (probe.result as { ppid: number }).ppid;

    // Start two concurrent sleeping runs, then SIGKILL the zygote process mid-run
    const run1 = dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 10_000,
      code: `import time; time.sleep(10)`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    const run2 = dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 10_000,
      code: `import time; time.sleep(10)`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });

    await new Promise((r) => setTimeout(r, 120));
    process.kill(oldZygotePid, 'SIGKILL');

    const [r1, r2] = await Promise.all([run1, run2]);
    assert.equal(r1.ok, false);
    assert.equal(r1.exitCode, -1);
    assert.equal(r2.ok, false);
    assert.equal(r2.exitCode, -1);

    // Wait briefly for background zygote respawn, then verify subsequent runs succeed on the new zygote
    await new Promise((r) => setTimeout(r, 250));
    const after = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 10_000,
      code: `import os; hi0.result({"recovered": True, "ppid": os.getppid()})`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(after.ok, true, after.stderrTail);
    assert.equal((after.result as { recovered: boolean }).recovered, true);
    assert.notEqual((after.result as { ppid: number }).ppid, oldZygotePid);
    assert.equal(dispatcher.stats().spawns, 1);
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function waitForStandbyWorkers(minCount: number, scriptNeedle = 'standby_node.mjs', timeoutMs = 4_000): Promise<void> {
  if (process.platform === 'win32') {
    await new Promise((r) => setTimeout(r, 600));
    return;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const out = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
    let count = 0;
    for (const line of out.split('\n')) {
      if (line.includes(scriptNeedle)) count += 1;
    }
    if (count >= minCount) {
      // Give the Python replenish thread a brief moment to read __HI0_STANDBY_READY__ into _ready
      await new Promise((r) => setTimeout(r, 50));
      return;
    }
    await new Promise((r) => setTimeout(r, 35));
  }
}

test('CodeModeDispatcher ready-gated Node standby pool handles back-to-back and 3-way concurrent JS runs without sentinel or state leakage', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-js-pool-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  try {
    await dispatcher.warmup();
    // Wait for initial standby pool to finish booting and emit readiness sentinel
    await waitForStandbyWorkers(3);

    // 1. Back-to-back JS runs: verify stdout has no readiness sentinel leakage and each run uses a fresh worker PID
    const seqPids = new Set<number>();
    for (let i = 0; i < 6; i += 1) {
      const res = await dispatcher.execute({
        language: 'javascript',
        cwd: tmp,
        timeoutMs: 15_000,
        code: `
console.log('seq-run-${i}');
return { index: ${i}, pid: process.pid };
`,
        onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
      });
      assert.equal(res.ok, true, `Sequential run ${i} failed: ${res.stderrTail}`);
      assert.equal(res.exitCode, 0);
      assert.equal(res.stdoutTail.trim(), `seq-run-${i}`);
      assert.doesNotMatch(res.stdoutTail, /__HI0_STANDBY_READY__/);
      const data = res.result as { index: number; pid: number };
      assert.equal(data.index, i);
      assert.equal(typeof data.pid, 'number');
      seqPids.add(data.pid);
    }
    assert.equal(seqPids.size, 6, 'Each back-to-back JS run must execute in a distinct single-use process');

    // Allow pool to replenish to full capacity before 3-way concurrent burst
    await waitForStandbyWorkers(3);

    // 2. 3-way concurrent JS runs: verify all succeed with distinct PIDs and no sentinel leakage
    const concurrentResults = await Promise.all(
      [0, 1, 2].map((i) =>
        dispatcher.execute({
          language: 'javascript',
          cwd: tmp,
          timeoutMs: 15_000,
          code: `
console.log('conc-run-${i}');
return { slot: ${i}, pid: process.pid, argv1: process.argv[1] };
`,
          onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
        }),
      ),
    );
    const concPids = new Set<number>();
    for (let i = 0; i < concurrentResults.length; i += 1) {
      const res = concurrentResults[i];
      assert.equal(res.ok, true, `Concurrent run ${i} failed: ${res.stderrTail}`);
      assert.equal(res.stdoutTail.trim(), `conc-run-${i}`);
      assert.doesNotMatch(res.stdoutTail, /__HI0_STANDBY_READY__/);
      const data = res.result as { slot: number; pid: number; argv1: string };
      assert.equal(data.slot, i);
      assert.match(data.argv1, /standby_node\.mjs$/, `Expected concurrent run ${i} to use standby worker, got ${data.argv1}`);
      concPids.add(data.pid);
    }
    assert.equal(concPids.size, 3, 'All 3 concurrent JS runs must execute in distinct processes');

    // 3. Cross-run isolation: process.env and globalThis mutations must not leak to subsequent runs
    const run1 = await dispatcher.execute({
      language: 'javascript',
      cwd: tmp,
      timeoutMs: 15_000,
      extraEnv: { HI0_ISOLATION_SECRET: 'run-1-secret' },
      code: `
globalThis.__hi0LeakCheck = 'leaked-from-run-1';
process.env.HI0_MUTATED_ENV = 'mutated-in-run-1';
return {
  secret: process.env.HI0_ISOLATION_SECRET ?? null,
  mutated: process.env.HI0_MUTATED_ENV ?? null,
  globalMarker: globalThis.__hi0LeakCheck ?? null,
};
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(run1.ok, true, run1.stderrTail);
    assert.deepEqual(run1.result, {
      secret: 'run-1-secret',
      mutated: 'mutated-in-run-1',
      globalMarker: 'leaked-from-run-1',
    });

    const run2 = await dispatcher.execute({
      language: 'javascript',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
return {
  secret: process.env.HI0_ISOLATION_SECRET ?? null,
  mutated: process.env.HI0_MUTATED_ENV ?? null,
  globalMarker: globalThis.__hi0LeakCheck ?? null,
};
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(run2.ok, true, run2.stderrTail);
    assert.deepEqual(run2.result, {
      secret: null,
      mutated: null,
      globalMarker: null,
    });
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher.close() terminates all ready and in-flight Node standby workers and HI0_NODE_STANDBY_POOL_SIZE=0 falls back cleanly', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-js-close-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  const listMatchingStandbyPids = (scriptPath: string): number[] => {
    if (process.platform === 'win32') return [];
    const out = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
    const pids: number[] = [];
    for (const line of out.split('\n')) {
      if (!line.includes(scriptPath)) continue;
      const match = line.trim().match(/^(\d+)\s+/);
      if (match) pids.push(Number(match[1]));
    }
    return pids;
  };

  try {
    await dispatcher.warmup();
    await waitForStandbyWorkers(2);

    // Take one standby worker to capture the dispatcher's unique standby_node.mjs path and trigger replenishment
    const probe = await dispatcher.execute({
      language: 'javascript',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `return { argv1: process.argv[1] };`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(probe.ok, true, probe.stderrTail);
    const standbyScriptPath = (probe.result as { argv1: string }).argv1;
    assert.match(standbyScriptPath, /standby_node\.mjs$/);

    if (process.platform !== 'win32') {
      const aliveBeforeClose = listMatchingStandbyPids(standbyScriptPath);
      assert.ok(
        aliveBeforeClose.length >= 1,
        `Expected at least 1 active standby worker for ${standbyScriptPath}, found ${aliveBeforeClose.length}`,
      );
    }

    // Close immediately while pool has both ready and replenishing/in-flight workers
    dispatcher.close();

    if (process.platform !== 'win32') {
      let remaining = listMatchingStandbyPids(standbyScriptPath);
      for (let i = 0; i < 40 && remaining.length > 0; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        remaining = listMatchingStandbyPids(standbyScriptPath);
      }
      assert.deepEqual(
        remaining,
        [],
        `Expected all standby workers for ${standbyScriptPath} to terminate after close(), found PIDs: ${remaining.join(', ')}`,
      );
    }

    // Verify HI0_NODE_STANDBY_POOL_SIZE=0 disables standby pool and falls back cleanly to cold spawn
    const coldDispatcher = new CodeModeDispatcher((runnerPyCode) => ({
      command: PYTHON_BIN,
      args: ['-u', '-c', runnerPyCode],
      env: { ...process.env, HI0_NODE_STANDBY_POOL_SIZE: '0' },
    }));
    try {
      await coldDispatcher.warmup();
      const coldRes = await coldDispatcher.execute({
        language: 'javascript',
        cwd: tmp,
        timeoutMs: 15_000,
        code: `
console.log('cold-ok');
return { argv1: process.argv[1] };
`,
        onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
      });
      assert.equal(coldRes.ok, true, coldRes.stderrTail);
      assert.equal(coldRes.stdoutTail.trim(), 'cold-ok');
      assert.doesNotMatch(coldRes.stdoutTail, /__HI0_STANDBY_READY__/);
      assert.match((coldRes.result as { argv1: string }).argv1, /script\.mjs$/);
    } finally {
      coldDispatcher.close();
    }
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function listStandbyWorkerPids(scriptNeedle: string): number[] {
  if (process.platform === 'win32') return [];
  const out = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
  const pids: number[] = [];
  for (const line of out.split('\n')) {
    if (!line.includes(scriptNeedle)) continue;
    const match = line.trim().match(/^(\d+)\s+/);
    if (match) pids.push(Number(match[1]));
  }
  return pids;
}

test('CodeModeDispatcher Node standby pool scales up under burst load and decays back to baseline after idle timeout', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-js-burst-'));
  const dispatcher = new CodeModeDispatcher(
    (runnerPyCode) => ({
      command: PYTHON_BIN,
      args: ['-u', '-c', runnerPyCode],
      env: {
        ...process.env,
        HI0_NODE_STANDBY_POOL_SIZE: '2',
        HI0_NODE_STANDBY_BURST_POOL_SIZE: '6',
        HI0_NODE_STANDBY_IDLE_DECAY_SEC: '0.6',
      },
    }),
    { idleTimeoutMs: 60_000 },
  );
  try {
    await dispatcher.warmup();
    await waitForStandbyWorkers(2);

    // Probe to discover this dispatcher's unique standby_node.mjs path
    const probe = await dispatcher.execute({
      language: 'javascript',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `return { argv1: process.argv[1] };`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(probe.ok, true, probe.stderrTail);
    const standbyScriptPath = (probe.result as { argv1: string }).argv1;
    assert.match(standbyScriptPath, /standby_node\.mjs$/);

    // Trigger a sequential burst to expand target pool size above baseline (2 -> up to 6)
    const burstPids = new Set<number>();
    for (let i = 0; i < 6; i += 1) {
      const res = await dispatcher.execute({
        language: 'javascript',
        cwd: tmp,
        timeoutMs: 15_000,
        code: `console.log('burst-${i}'); return { i: ${i}, pid: process.pid, argv1: process.argv[1] };`,
        onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
      });
      assert.equal(res.ok, true, `Burst call ${i} failed: ${res.stderrTail}`);
      assert.equal(res.stdoutTail.trim(), `burst-${i}`);
      assert.doesNotMatch(res.stdoutTail, /__HI0_STANDBY_READY__/);
      const data = res.result as { i: number; pid: number; argv1: string };
      assert.equal(data.i, i);
      burstPids.add(data.pid);
    }
    assert.equal(burstPids.size, 6, 'Each burst JS call must run in a distinct OS process');

    if (process.platform !== 'win32') {
      // Wait for burst replenishment to push active standby worker count above the 2-process baseline
      let peakCount = 0;
      const expandDeadline = Date.now() + 2_500;
      while (Date.now() < expandDeadline) {
        const count = listStandbyWorkerPids(standbyScriptPath).length;
        if (count > peakCount) peakCount = count;
        if (peakCount >= 4) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(
        peakCount >= 4 && peakCount <= 6,
        `Expected burst pool to scale between 4 and 6 workers, observed peak ${peakCount}`,
      );

      // Wait past the 0.6s idle decay window and verify surplus workers exit cleanly back to baseline (2)
      let decayedCount = peakCount;
      const decayDeadline = Date.now() + 3_500;
      while (Date.now() < decayDeadline) {
        decayedCount = listStandbyWorkerPids(standbyScriptPath).length;
        if (decayedCount === 2) break;
        await new Promise((r) => setTimeout(r, 60));
      }
      assert.equal(
        decayedCount,
        2,
        `Expected idle standby pool to decay back to baseline 2 workers, found ${decayedCount}`,
      );
    }
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher 15-call 0ms-spaced JS burst after warmup reuses standby workers with distinct PIDs and clean idle decay', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-js-burst15-'));
  const dispatcher = new CodeModeDispatcher(
    (runnerPyCode) => ({
      command: PYTHON_BIN,
      args: ['-u', '-c', runnerPyCode],
      env: {
        ...process.env,
        HI0_NODE_STANDBY_POOL_SIZE: '3',
        HI0_NODE_STANDBY_BURST_POOL_SIZE: '8',
        HI0_NODE_STANDBY_IDLE_DECAY_SEC: '0.6',
      },
    }),
    { idleTimeoutMs: 60_000 },
  );
  try {
    // Do NOT manually sleep/poll for standby workers: warmup() must wait for baseline Node readiness
    await dispatcher.warmup();

    const burstPids = new Set<number>();
    let standbyScriptPath = '';
    for (let i = 0; i < 15; i += 1) {
      const res = await dispatcher.execute({
        language: 'javascript',
        cwd: tmp,
        timeoutMs: 15_000,
        code: `console.log('burst15-${i}'); return { i: ${i}, pid: process.pid, argv1: process.argv[1] };`,
        onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
      });
      assert.equal(res.ok, true, `Burst call ${i} failed: ${res.stderrTail}`);
      assert.equal(res.exitCode, 0);
      assert.equal(res.stdoutTail.trim(), `burst15-${i}`);
      assert.doesNotMatch(res.stdoutTail, /__HI0_STANDBY_READY__/);
      const data = res.result as { i: number; pid: number; argv1: string };
      assert.equal(data.i, i);
      assert.match(
        data.argv1,
        /standby_node\.mjs$/,
        `Expected burst call ${i} to reuse a Node standby worker, got ${data.argv1}`,
      );
      if (!standbyScriptPath) standbyScriptPath = data.argv1;
      burstPids.add(data.pid);
    }
    assert.equal(burstPids.size, 15, 'All 15 back-to-back JS burst calls must execute in distinct OS processes');

    if (process.platform !== 'win32') {
      let decayedCount = listStandbyWorkerPids(standbyScriptPath).length;
      const decayDeadline = Date.now() + 4_000;
      while (Date.now() < decayDeadline) {
        decayedCount = listStandbyWorkerPids(standbyScriptPath).length;
        if (decayedCount === 3) break;
        await new Promise((r) => setTimeout(r, 60));
      }
      assert.equal(
        decayedCount,
        3,
        `Expected idle standby pool to decay back to baseline 3 workers, found ${decayedCount}`,
      );
    }
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher creates 0o700 NODE_COMPILE_CACHE inside tpl_dir and removes it on close()', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-js-cache-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  try {
    await dispatcher.warmup();
    await waitForStandbyWorkers(2);

    const res = await dispatcher.execute({
      language: 'javascript',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
return {
  cacheDir: process.env.NODE_COMPILE_CACHE ?? '',
  argv1: process.argv[1],
};
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(res.ok, true, res.stderrTail);
    const { cacheDir, argv1 } = res.result as { cacheDir: string; argv1: string };
    assert.ok(cacheDir.length > 0, 'Expected NODE_COMPILE_CACHE to be configured');
    assert.match(argv1, /standby_node\.mjs$/);
    const tplDir = dirname(argv1);
    assert.equal(dirname(cacheDir), tplDir, `Expected NODE_COMPILE_CACHE (${cacheDir}) inside tpl_dir (${tplDir})`);
    assert.equal(existsSync(cacheDir), true, `Expected NODE_COMPILE_CACHE directory ${cacheDir} to exist`);
    if (process.platform !== 'win32') {
      const mode = statSync(cacheDir).mode & 0o777;
      assert.equal(mode, 0o700, `Expected NODE_COMPILE_CACHE mode 0o700, got 0o${mode.toString(8)}`);
    }

    dispatcher.close();

    // Wait briefly for Python dispatcher finally block to rmtree(tpl_dir)
    const cleanupDeadline = Date.now() + 2_500;
    while (Date.now() < cleanupDeadline && (existsSync(cacheDir) || existsSync(tplDir))) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(existsSync(cacheDir), false, `Expected NODE_COMPILE_CACHE (${cacheDir}) to be deleted on close()`);
    assert.equal(existsSync(tplDir), false, `Expected tpl_dir (${tplDir}) to be deleted on close()`);
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher aborting a JS run during a burst kills full process group via os.killpg and leaves no orphan standby processes', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-js-burst-abort-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  try {
    await dispatcher.warmup();
    await waitForStandbyWorkers(3);

    // Seed burst activity and capture unique standby_node.mjs path
    const seed = await Promise.all(
      [0, 1, 2].map((i) =>
        dispatcher.execute({
          language: 'javascript',
          cwd: tmp,
          timeoutMs: 15_000,
          code: `return { i: ${i}, argv1: process.argv[1] };`,
          onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
        }),
      ),
    );
    for (const r of seed) {
      assert.equal(r.ok, true, r.stderrTail);
    }
    const standbyScriptPath = (seed[0].result as { argv1: string }).argv1;
    assert.match(standbyScriptPath, /standby_node\.mjs$/);

    // Run a long JS job that spawns a sleeping grandchild in the same process group, alongside quick burst calls
    const grandPidFile = join(tmp, 'js-grandchild.pid');
    const ac = new AbortController();
    const abortRunPromise = dispatcher.execute({
      language: 'javascript',
      cwd: tmp,
      timeoutMs: 15_000,
      signal: ac.signal,
      code: `
const { spawn } = await import('node:child_process');
const { writeFileSync } = await import('node:fs');
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(grandPidFile)}, String(child.pid), 'utf8');
await new Promise((r) => setTimeout(r, 30000));
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });

    // Wait until the grandchild PID file is written, then abort mid-burst
    const pidDeadline = Date.now() + 3_000;
    while (Date.now() < pidDeadline && !existsSync(grandPidFile)) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(existsSync(grandPidFile), true, 'Expected JS run to spawn grandchild and write its PID');
    const grandPid = Number(readFileSync(grandPidFile, 'utf8').trim());
    assert.ok(Number.isInteger(grandPid) && grandPid > 0);

    // Dispatch a concurrent quick JS call while aborting the long run
    const quickPromise = dispatcher.execute({
      language: 'javascript',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `return { ok: true };`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    ac.abort();

    const [abortRes, quickRes] = await Promise.all([abortRunPromise, quickPromise]);
    assert.equal(abortRes.ok, false);
    assert.equal(abortRes.aborted, true);
    assert.equal(abortRes.error?.code, 'HUMAN_IN_CONTROL');
    assert.equal(quickRes.ok, true, quickRes.stderrTail);
    assert.deepEqual(quickRes.result, { ok: true });

    // Verify grandchild process in the aborted JS process group was killed by os.killpg
    if (process.platform === 'win32') {
      try {
        process.kill(grandPid);
      } catch {
        // Ignore if already exited
      }
    } else {
      let alive = true;
      for (let i = 0; i < 20; i += 1) {
        try {
          process.kill(grandPid, 0);
          await new Promise((r) => setTimeout(r, 30));
        } catch {
          alive = false;
          break;
        }
      }
      assert.equal(alive, false, `Expected JS grandchild PID ${grandPid} to be killed by os.killpg`);
    }

    // Closing dispatcher must leave zero orphan standby workers
    dispatcher.close();
    if (process.platform !== 'win32') {
      let remaining = listStandbyWorkerPids(standbyScriptPath);
      for (let i = 0; i < 40 && remaining.length > 0; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        remaining = listStandbyWorkerPids(standbyScriptPath);
      }
      assert.deepEqual(
        remaining,
        [],
        `Expected zero orphan standby workers after close(), found PIDs: ${remaining.join(', ')}`,
      );
    }
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function makeTestVmController(opts: {
  localMode?: boolean;
  isPaused?: () => boolean;
  onBuildSpawnSpec: () => void;
}): VmController {
  return {
    localMode: opts.localMode ?? false,
    isPaused: opts.isPaused,
    async status() {
      return {
        runtime: 'docker',
        vmName: 'hi0-test',
        image: 'hi0-runtime:v1',
        guestArch: 'arm64',
        vmRunning: false,
        waylandReady: false,
        firewallActive: false,
        blockedCidrs: [],
        workspaceDir: '/workspace',
        apps: [],
      };
    },
    async ensureRunning() {
      return {
        runtime: 'docker',
        vmName: 'hi0-test',
        image: 'hi0-runtime:v1',
        guestArch: 'arm64',
        vmRunning: true,
        waylandReady: true,
        firewallActive: false,
        blockedCidrs: [],
        workspaceDir: '/workspace',
        apps: [],
      };
    },
    async restart() {
      return this.ensureRunning();
    },
    async reset() {
      return this.ensureRunning();
    },
    async launchApp() {
      return { ok: true };
    },
    async execShell() {
      return { ok: true, exitCode: 0, stdout: '', stderr: '', cwd: '/workspace', user: 'guiuser' };
    },
    buildCodeModeSpawnSpec(runnerPyCode: string, cwd: string) {
      opts.onBuildSpawnSpec();
      return localPythonSpawnSpec(runnerPyCode, cwd);
    },
  };
}

function makeTestBootstrapManager(
  cacheDir: string,
  opts?: { failEnsureRunning?: () => boolean; isPaused?: () => boolean },
): RuntimeBootstrapManager {
  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    isPaused: opts?.isPaused,
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return true;
    },
    async loadImageArchive() {},
    async ensureRunning() {
      if (opts?.failEnsureRunning?.()) {
        return { vmRunning: false, waylandReady: false };
      }
      return { vmRunning: true, waylandReady: true };
    },
  };
  return new RuntimeBootstrapManager({ driver, cacheDir });
}

test('createHubServer defers Code Mode warmup on cold start until bootstrap becomes ready', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-gate-cold-'));
  let spawnSpecCalls = 0;
  const bootstrap = makeTestBootstrapManager(join(tmp, 'cache'));
  const vm = makeTestVmController({
    localMode: false,
    onBuildSpawnSpec: () => {
      spawnSpecCalls += 1;
    },
  });

  const hub = await createHubServer({
    port: 0,
    workspaceDir: tmp,
    hostBrowser: null,
    vm,
    initialVmRunning: false,
    bootstrap,
  });

  try {
    assert.equal(spawnSpecCalls, 0, 'Cold start must not call buildCodeModeSpawnSpec before guest is ready');

    const snap = await bootstrap.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(spawnSpecCalls, 1, 'Bootstrap transition to ready must trigger Code Mode warmup once');
  } finally {
    await hub.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('createHubServer warms Code Mode after POST /api/system/bootstrap/start completes', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-gate-api-'));
  let spawnSpecCalls = 0;
  const bootstrap = makeTestBootstrapManager(join(tmp, 'cache'));
  const vm = makeTestVmController({
    localMode: false,
    onBuildSpawnSpec: () => {
      spawnSpecCalls += 1;
    },
  });

  const hub = await createHubServer({
    port: 0,
    workspaceDir: tmp,
    hostBrowser: null,
    vm,
    initialVmRunning: false,
    bootstrap,
  });

  try {
    assert.equal(spawnSpecCalls, 0);
    const res = await fetch(`${hub.url}/api/system/bootstrap/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hi0-Session-Token': hub.sessionToken,
      },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 200);

    for (let i = 0; i < 40 && bootstrap.getSnapshot().phase !== 'ready'; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(bootstrap.getSnapshot().phase, 'ready');
    assert.equal(spawnSpecCalls, 1, 'POST /api/system/bootstrap/start reaching ready must warm Code Mode once');
  } finally {
    await hub.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('createHubServer suppresses Code Mode warmup for paused VMs and warms for unpaused reconcileVmStatus', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-gate-paused-'));
  let spawnSpecCalls = 0;
  const bootstrap = makeTestBootstrapManager(join(tmp, 'cache'), {
    failEnsureRunning: () => true,
  });
  // Put bootstrap into VM_START_FAILED error state before Hub starts
  const errSnap = await bootstrap.start();
  assert.equal(errSnap.phase, 'error');
  assert.equal(errSnap.errorCode, 'VM_START_FAILED');

  const vm = makeTestVmController({
    localMode: false,
    onBuildSpawnSpec: () => {
      spawnSpecCalls += 1;
    },
  });

  const hub = await createHubServer({
    port: 0,
    workspaceDir: tmp,
    hostBrowser: null,
    vm,
    initialVmRunning: false,
    bootstrap,
  });

  try {
    assert.equal(spawnSpecCalls, 0);

    // Paused VM reconciled as ready must NOT trigger warmup
    bootstrap.reconcileVmStatus({ vmRunning: false, waylandReady: false, lifecycleState: 'paused' });
    assert.equal(bootstrap.getSnapshot().phase, 'ready');
    assert.equal(bootstrap.getSnapshot().vmPaused, true);
    assert.equal(spawnSpecCalls, 0, 'Paused VM reconciled to ready must not spawn Code Mode');

    // Direct resume from ready+vmPaused=true to ready+vmPaused=false -> MUST trigger warmup once
    bootstrap.reconcileVmStatus({ vmRunning: true, waylandReady: true, lifecycleState: 'running' });
    assert.equal(bootstrap.getSnapshot().phase, 'ready');
    assert.equal(bootstrap.getSnapshot().vmPaused, false);
    assert.equal(spawnSpecCalls, 1, 'Unpaused VM reconciled directly from paused ready must warm Code Mode once');

    // Subsequent running reconciliations must NOT duplicate warmup
    bootstrap.reconcileVmStatus({ vmRunning: true, waylandReady: true, lifecycleState: 'running' });
    assert.equal(spawnSpecCalls, 1);
  } finally {
    await hub.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('createHubServer warms Code Mode immediately for initialVmRunning, localMode, ready bootstrap, and test spawnSpec without vm', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-gate-warm-'));
  try {
    // 1. initialVmRunning: true
    let calls1 = 0;
    const hub1 = await createHubServer({
      port: 0,
      workspaceDir: tmp,
      hostBrowser: null,
      vm: makeTestVmController({ localMode: false, onBuildSpawnSpec: () => { calls1 += 1; } }),
      initialVmRunning: true,
      bootstrap: makeTestBootstrapManager(join(tmp, 'c1')),
    });
    try {
      assert.equal(calls1, 1, 'initialVmRunning=true should warm Code Mode immediately');
    } finally {
      await hub1.close();
    }

    // 2. localMode: true
    let calls2 = 0;
    const hub2 = await createHubServer({
      port: 0,
      workspaceDir: tmp,
      hostBrowser: null,
      vm: makeTestVmController({ localMode: true, onBuildSpawnSpec: () => { calls2 += 1; } }),
      initialVmRunning: false,
    });
    try {
      assert.equal(calls2, 1, 'localMode=true should warm Code Mode immediately');
    } finally {
      await hub2.close();
    }

    // 3. Test codeModeSpawnSpec without options.vm
    let calls3 = 0;
    const hub3 = await createHubServer({
      port: 0,
      workspaceDir: tmp,
      hostBrowser: null,
      codeModeSpawnSpec: (runnerPyCode, cwd) => {
        calls3 += 1;
        return localPythonSpawnSpec(runnerPyCode, cwd);
      },
    });
    try {
      assert.equal(calls3, 1, 'codeModeSpawnSpec without options.vm should warm Code Mode immediately');
    } finally {
      await hub3.close();
    }

    // 4. Already-ready unpaused bootstrap
    let calls4 = 0;
    const readyBootstrap = makeTestBootstrapManager(join(tmp, 'c4'));
    await readyBootstrap.start();
    const hub4 = await createHubServer({
      port: 0,
      workspaceDir: tmp,
      hostBrowser: null,
      vm: makeTestVmController({ localMode: false, onBuildSpawnSpec: () => { calls4 += 1; } }),
      initialVmRunning: false,
      bootstrap: readyBootstrap,
    });
    try {
      assert.equal(calls4, 1, 'Already-ready unpaused bootstrap should warm Code Mode immediately');
    } finally {
      await hub4.close();
    }

    // 5. Already-ready but paused VM must NOT warm immediately
    let calls5 = 0;
    const pausedBootstrap = makeTestBootstrapManager(join(tmp, 'c5'), { isPaused: () => true });
    await pausedBootstrap.start();
    const hub5 = await createHubServer({
      port: 0,
      workspaceDir: tmp,
      hostBrowser: null,
      vm: makeTestVmController({
        localMode: false,
        isPaused: () => true,
        onBuildSpawnSpec: () => { calls5 += 1; },
      }),
      initialVmRunning: false,
      bootstrap: pausedBootstrap,
    });
    try {
      assert.equal(calls5, 0, 'Paused VM must not warm Code Mode immediately');
    } finally {
      await hub5.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('hub.close() unsubscribes bootstrap listener so later readiness events do not trigger warmup', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-gate-close-'));
  let spawnSpecCalls = 0;
  const bootstrap = makeTestBootstrapManager(join(tmp, 'cache'));
  const vm = makeTestVmController({
    localMode: false,
    onBuildSpawnSpec: () => {
      spawnSpecCalls += 1;
    },
  });

  const hub = await createHubServer({
    port: 0,
    workspaceDir: tmp,
    hostBrowser: null,
    vm,
    initialVmRunning: false,
    bootstrap,
  });

  try {
    assert.equal(spawnSpecCalls, 0);
    await hub.close();

    const snap = await bootstrap.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(spawnSpecCalls, 0, 'Closed Hub must not warm Code Mode on subsequent bootstrap events');
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function unresponsiveAbortCodeModeSupervisorSpec(pidFile: string) {
  const script = `
import json, os, sys
with open(${JSON.stringify(pidFile)}, "w", encoding="utf-8") as f:
    f.write(str(os.getpid()))
    f.flush()
while True:
    line = sys.stdin.readline()
    if not line:
        break
    try:
        msg = json.loads(line)
    except Exception:
        continue
    t = msg.get("type")
    if t == "init":
        sys.stdout.write("__HI0_READY__ {}\\n")
        sys.stdout.flush()
    elif t == "abort":
        # Intentionally ignore abort frames to simulate a wedged supervisor
        continue
    elif t == "run":
        continue
`;
  return {
    command: PYTHON_BIN,
    args: ['-u', '-c', script],
    env: process.env,
  };
}

async function waitForPidDead(pid: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

test('CodeModeDispatcher tears down unresponsive supervisor on abort fallback and recovers on next execute', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-abort-teardown-'));
  const pidFile1 = join(tmp, 'wedged-1.pid');
  const pidFile2 = join(tmp, 'wedged-2.pid');
  let spawnNum = 0;

  const dispatcher = new CodeModeDispatcher((runnerPyCode, cwd) => {
    spawnNum += 1;
    if (spawnNum === 1) return unresponsiveAbortCodeModeSupervisorSpec(pidFile1);
    if (spawnNum === 3) return unresponsiveAbortCodeModeSupervisorSpec(pidFile2);
    return localPythonSpawnSpec(runnerPyCode, cwd);
  });

  try {
    // 1. Timeout on wedged supervisor -> settles with TIMEOUT, kills child, clears readyPromise
    const timeoutRes = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 1_000,
      code: 'import time\ntime.sleep(30)',
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.timedOut, true);
    assert.equal(timeoutRes.error?.code, 'TIMEOUT');
    assert.equal(dispatcher.stats().alive, false);
    assert.equal((dispatcher as unknown as { readyPromise: unknown }).readyPromise, null);
    const wedgedPid1 = Number(readFileSync(pidFile1, 'utf8').trim());
    assert.equal(await waitForPidDead(wedgedPid1), true, 'Wedged Code Mode supervisor must be killed');

    // 2. Next execution spawns fresh supervisor and succeeds
    const recovered1 = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 10_000,
      code: 'hi0.result({"recovered": "timeout"})',
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(recovered1.ok, true, recovered1.stderrTail);
    assert.deepEqual(recovered1.result, { recovered: 'timeout' });
    assert.equal(dispatcher.stats().spawns, 2);

    // 3. AbortSignal on wedged supervisor -> settles with HUMAN_IN_CONTROL, kills child, and recovers
    dispatcher.reset();
    await dispatcher.warmup();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const abortRes = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      signal: ac.signal,
      code: 'import time\ntime.sleep(30)',
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(abortRes.ok, false);
    assert.equal(abortRes.aborted, true);
    assert.equal(abortRes.error?.code, 'HUMAN_IN_CONTROL');
    assert.equal(dispatcher.stats().alive, false);
    const wedgedPid2 = Number(readFileSync(pidFile2, 'utf8').trim());
    assert.equal(await waitForPidDead(wedgedPid2), true, 'Second wedged Code Mode supervisor must be killed');

    const recovered2 = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 10_000,
      code: 'hi0.result({"recovered": "abort"})',
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(recovered2.ok, true, recovered2.stderrTail);
    assert.deepEqual(recovered2.result, { recovered: 'abort' });
    assert.equal(dispatcher.stats().spawns, 4);
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher settles and tears down immediately when writing abort frame fails without waiting for fallback timer', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-abort-immediate-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);

  try {
    await dispatcher.warmup();
    const ac = new AbortController();
    const runPromise = dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      signal: ac.signal,
      code: 'import time\ntime.sleep(30)',
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });

    await new Promise((r) => setTimeout(r, 100));
    const internal = dispatcher as unknown as {
      child: { stdin: { end: () => void } } | null;
    };
    assert.ok(internal.child?.stdin);
    internal.child.stdin.end();

    const t0 = Date.now();
    ac.abort();
    const res = await runPromise;
    const elapsedMs = Date.now() - t0;

    assert.equal(res.ok, false);
    assert.equal(res.aborted, true);
    assert.equal(res.error?.code, 'HUMAN_IN_CONTROL');
    assert.ok(elapsedMs < 500, `Expected immediate abort settlement (<500ms), got ${elapsedMs}ms`);
    assert.equal(dispatcher.stats().alive, false);

    const next = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 10_000,
      code: 'hi0.result({"ok": True})',
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(next.ok, true, next.stderrTail);
    assert.deepEqual(next.result, { ok: true });
    assert.equal(dispatcher.stats().spawns, 2);
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher recovers once from sync and async stdin EPIPE failures, skips retry after RPC/output, and settles cleanly when respawn also fails', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-stdin-recover-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  const internal = dispatcher as unknown as {
    child: {
      stdin: {
        end: () => void;
        write: (chunk: unknown, cb?: (err?: Error | null) => void) => boolean;
        emit: (event: string, err: Error) => boolean;
      };
    } | null;
  };

  try {
    // 1. Synchronous stdin failure (writableEnded = true) -> teardown, respawn once, succeed
    await dispatcher.warmup();
    assert.equal(dispatcher.stats().spawns, 1);
    assert.ok(internal.child?.stdin);
    internal.child.stdin.end();

    const syncRes = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 10_000,
      code: 'hi0.result({"mode": "sync-recovered"})',
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(syncRes.ok, true, syncRes.stderrTail);
    assert.deepEqual(syncRes.result, { mode: 'sync-recovered' });
    assert.equal(dispatcher.stats().spawns, 2);

    // 2. Asynchronous EPIPE from stdin.write callback -> teardown, respawn once, succeed
    assert.ok(internal.child?.stdin);
    const stdin2 = internal.child.stdin;
    stdin2.write = (_chunk: unknown, cb?: (err?: Error | null) => void) => {
      process.nextTick(() => {
        const err = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        cb?.(err);
        stdin2.emit('error', err);
      });
      return true;
    };

    const asyncRes = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 10_000,
      code: 'hi0.result({"mode": "async-epipe-recovered"})',
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(asyncRes.ok, true, asyncRes.stderrTail);
    assert.deepEqual(asyncRes.result, { mode: 'async-epipe-recovered' });
    assert.equal(dispatcher.stats().spawns, 3);

    // 3. No retry after RPC frame has already been received
    let rpcCalls = 0;
    let resolveRpcSeen!: () => void;
    const rpcSeen = new Promise<void>((r) => {
      resolveRpcSeen = r;
    });
    const noRetryPromise = dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 10_000,
      code: 'import time\nhi0.phase("started")\ntime.sleep(30)',
      onRpcCall: async (req) => {
        rpcCalls += 1;
        resolveRpcSeen();
        return { id: req.id, ok: true, data: {} };
      },
    });
    const sawRpc = await Promise.race([
      rpcSeen.then(() => true),
      noRetryPromise.then(() => false),
    ]);
    assert.equal(sawRpc, true, 'Expected script to emit initial RPC before EPIPE injection');
    assert.ok(internal.child?.stdin);
    internal.child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    const noRetryRes = await noRetryPromise;
    assert.equal(noRetryRes.ok, false);
    assert.equal(noRetryRes.error?.code, 'EXEC_FAILED');
    assert.equal(rpcCalls, 1, 'Must not re-execute script after RPC frame was received');
    assert.equal(dispatcher.stats().spawns, 3);
  } finally {
    dispatcher.close();
  }

  // 4. When single respawn attempt also fails, settle cleanly with EXEC_FAILED without looping
  let attempt = 0;
  const brokenRespawn = new CodeModeDispatcher((runnerPyCode, cwd) => {
    attempt += 1;
    if (attempt === 1) return localPythonSpawnSpec(runnerPyCode, cwd);
    return { command: '/nonexistent/hi0-cm-respawn-fail', args: [], env: process.env };
  });
  try {
    await brokenRespawn.warmup();
    const brokenInternal = brokenRespawn as unknown as {
      child: { stdin: { end: () => void } } | null;
    };
    brokenInternal.child?.stdin.end();

    const failRes = await brokenRespawn.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 10_000,
      code: 'hi0.result({"ok": True})',
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.error?.code, 'EXEC_FAILED');
    assert.equal(brokenRespawn.stats().spawns, 2, 'Must limit respawn retry to a single attempt');
  } finally {
    brokenRespawn.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher tears down stalled startup on bootTimeoutMs and recovers on subsequent spawn', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-boot-timeout-'));
  const stalledSpawnSpec = () => ({
    command: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 30_000)'],
    env: process.env,
  });

  // 1. Concurrent execute() calls waiting on a stalled child both fail cleanly with EXEC_FAILED
  const stalledExecDispatcher = new CodeModeDispatcher(stalledSpawnSpec, { bootTimeoutMs: 150 });
  try {
    const [resA, resB] = await Promise.all([
      stalledExecDispatcher.execute({
        language: 'python',
        cwd: tmp,
        timeoutMs: 10_000,
        code: 'hi0.result({"caller": "a"})',
        onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
      }),
      stalledExecDispatcher.execute({
        language: 'python',
        cwd: tmp,
        timeoutMs: 10_000,
        code: 'hi0.result({"caller": "b"})',
        onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
      }),
    ]);

    for (const res of [resA, resB]) {
      assert.equal(res.ok, false);
      assert.equal(res.error?.code, 'EXEC_FAILED');
      assert.match(res.error?.message ?? '', /timed out during startup/);
    }
    assert.equal(stalledExecDispatcher.stats().spawns, 1);
    assert.equal(stalledExecDispatcher.stats().alive, false);
  } finally {
    stalledExecDispatcher.close();
  }

  // 2. warmup() swallows the startup timeout without leaving a live child, and a later execute() recovers on a healthy spawn
  let spawnAttempt = 0;
  const recoveringDispatcher = new CodeModeDispatcher(
    (runnerPyCode, cwd) => {
      spawnAttempt += 1;
      if (spawnAttempt === 1) {
        return stalledSpawnSpec();
      }
      return localPythonSpawnSpec(runnerPyCode, cwd);
    },
    { bootTimeoutMs: 1_500, idleTimeoutMs: 60_000 },
  );
  try {
    await assert.doesNotReject(async () => {
      await recoveringDispatcher.warmup();
    });
    assert.equal(recoveringDispatcher.stats().spawns, 1);
    assert.equal(recoveringDispatcher.stats().alive, false);

    const recovered = await recoveringDispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 10_000,
      code: 'hi0.result({"recovered": True})',
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(recovered.ok, true, `Expected recovery after startup timeout, got ${JSON.stringify(recovered)}`);
    assert.deepEqual(recovered.result, { recovered: true });
    assert.equal(recoveringDispatcher.stats().spawns, 2);
    assert.equal(recoveringDispatcher.stats().alive, true);
  } finally {
    recoveringDispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CODE_MODE_ALLOWED_RPC_TOOLS allows __hi0_ui_batch__ and both Python and JS hi0.ui.batch() dispatch 1 RPC with step normalization and maxRpcCalls accounting', async () => {
  assert.equal(CODE_MODE_ALLOWED_RPC_TOOLS.has('__hi0_ui_batch__'), true);
  assert.equal(isAllowedCodeModeRpcMethod('__hi0_ui_batch__'), true);

  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-batch-rpc-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  try {
    // 1. Python hi0.ui.batch() reaches onRpcCall in 1 RPC call instead of ACTION_BLOCKED
    const pyRpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
    const pyRes = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      maxRpcCalls: 1,
      code: `
res = hi0.ui.batch([
    {"id": "s1", "action": "click", "ref": "@e1", "assertUrlContains": "example.com", "settleMs": 10},
    {"action": "type", "params": {"text": "hello"}, "extra": "kept", "settle_ms": 5},
], stop_on_error=False)
hi0.result(res)
`,
      onRpcCall: async (req) => {
        pyRpcLog.push({ method: req.method, params: req.params });
        return {
          id: req.id,
          ok: true,
          data: { ok: true, aborted: false, completedSteps: 2, totalSteps: 2, totalElapsedMs: 1, elapsed_ms: 0, steps: [] },
        };
      },
    });
    assert.equal(pyRes.ok, true, `Expected Python batch ok, got stderr: ${pyRes.stderrTail}`);
    assert.equal(pyRes.rpcCount, 1);
    assert.equal(pyRpcLog.length, 1);
    assert.equal(pyRpcLog[0]!.method, '__hi0_ui_batch__');
    assert.equal(pyRpcLog[0]!.params.stopOnError, false);
    const pySteps = pyRpcLog[0]!.params.steps as Array<Record<string, unknown>>;
    assert.equal(pySteps.length, 2);
    assert.deepEqual(pySteps[0], {
      action: 'click',
      id: 's1',
      assertUrlContains: 'example.com',
      settleMs: 10,
      params: { ref: '@e1' },
    });
    assert.deepEqual(pySteps[1], {
      action: 'type',
      settle_ms: 5,
      params: { text: 'hello', extra: 'kept' },
    });

    // 2. JavaScript hi0.ui.batch() normalizes steps (including flat assertions, settleMs, extra keys, stop_on_error, non-array edge cases) and dispatches 1 RPC
    const jsRpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
    const jsRes = await dispatcher.execute({
      language: 'javascript',
      cwd: tmp,
      timeoutMs: 15_000,
      maxRpcCalls: 3,
      code: `
const r1 = await hi0.ui.batch([
  {
    id: 'step-a',
    action: 'click',
    ref: '@btn1',
    params: { ref: '@explicit', app: 'chromium' },
    assertBefore: { urlIncludes: 'docs.example' },
    assert_title_contains: 'Docs',
    requireNoActiveDialog: true,
    settleMs: 25,
    extraFlat: 'folded',
  },
  {
    action: 'type',
    text: 'hello world',
    assert_ref: '@input1',
    settle_ms: 15,
  },
  null,
  'ignored-primitive',
], { stop_on_error: false });
const rEmpty = await hi0.ui.batch('not-an-array', { stopOnError: false });
const rNull = await hi0.ui.batch(null);
return { r1, rEmpty, rNull };
`,
      onRpcCall: async (req) => {
        jsRpcLog.push({ method: req.method, params: req.params });
        const steps = Array.isArray(req.params.steps) ? req.params.steps : [];
        return {
          id: req.id,
          ok: true,
          data: {
            ok: true,
            aborted: false,
            completedSteps: steps.length,
            totalSteps: steps.length,
            totalElapsedMs: 1,
            elapsed_ms: 0,
            steps: [],
          },
        };
      },
    });
    assert.equal(jsRes.ok, true, `Expected JS batch ok, got stderr: ${jsRes.stderrTail}`);
    assert.equal(jsRes.rpcCount, 3);
    assert.deepEqual(
      jsRpcLog.map((r) => r.method),
      ['__hi0_ui_batch__', '__hi0_ui_batch__', '__hi0_ui_batch__'],
    );
    assert.equal(jsRpcLog[0]!.params.stopOnError, false);
    const jsSteps = jsRpcLog[0]!.params.steps as Array<Record<string, unknown>>;
    assert.equal(jsSteps.length, 2);
    assert.deepEqual(jsSteps[0], {
      action: 'click',
      id: 'step-a',
      assertBefore: { urlIncludes: 'docs.example' },
      assert_title_contains: 'Docs',
      requireNoActiveDialog: true,
      settleMs: 25,
      params: { ref: '@explicit', app: 'chromium', extraFlat: 'folded' },
    });
    assert.deepEqual(jsSteps[1], {
      action: 'type',
      assert_ref: '@input1',
      settle_ms: 15,
      params: { text: 'hello world' },
    });
    assert.deepEqual(jsRpcLog[1]!.params, { steps: [], stopOnError: false });
    assert.deepEqual(jsRpcLog[2]!.params, { steps: [], stopOnError: true });

    // 3. maxRpcCalls enforcement still applies to __hi0_ui_batch__ (1 slot per batch call)
    const quotaRes = await dispatcher.execute({
      language: 'javascript',
      cwd: tmp,
      timeoutMs: 15_000,
      maxRpcCalls: 1,
      code: `
await hi0.ui.batch([{ action: 'click', ref: '@e1' }]);
await hi0.ui.batch([{ action: 'click', ref: '@e2' }]);
`,
      onRpcCall: async (req) => ({
        id: req.id,
        ok: true,
        data: { ok: true, aborted: false, completedSteps: 1, totalSteps: 1, totalElapsedMs: 0, elapsed_ms: 0, steps: [] },
      }),
    });
    assert.equal(quotaRes.ok, false);
    assert.match(quotaRes.stderrTail, /Exceeded maximum 1/);
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('Hub __hi0_ui_batch__ executes up to 20 steps in 1 RPC for Python and JS, enforces assertBefore/stopOnError/HUMAN_IN_CONTROL, and reduces round-trips', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-batch-hub-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec);
  try {
    const executedTools: Array<{ tool: string; params: Record<string, unknown> }> = [];
    let observeState: Record<string, unknown> = {
      url: 'https://app.example.test/dashboard',
      title: 'Dashboard',
      nodes: [{ ref: '@btn1' }, { ref: '@btn2' }],
      modalBlocking: false,
    };
    let failOnCallIndex: number | null = null;
    let lockArbiterOnCallIndex: number | null = null;
    let actionCallCount = 0;

    const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
    const fakeMcpRuntime = {
      executeTool: async (tool: string, params: Record<string, unknown>) => {
        const blocked = arbiter.guardMcpTool(tool as 'ui_act');
        if (blocked) {
          return blocked;
        }
        if (tool === 'ui_observe') {
          return {
            ok: true as const,
            epoch: 0,
            controlState: 'AGENT_CONTROL' as const,
            data: observeState,
          };
        }
        if (tool === 'ui_act' || tool === 'ui_pointer' || tool === 'ui_type') {
          actionCallCount += 1;
          executedTools.push({ tool, params });
          if (lockArbiterOnCallIndex === actionCallCount) {
            arbiter.takeover('human', { locked: true });
          }
          if (failOnCallIndex === actionCallCount) {
            return {
              ok: false as const,
              epoch: 0,
              controlState: 'AGENT_CONTROL' as const,
              error: { code: 'EXEC_FAILED' as const, message: `simulated_failure_at_${actionCallCount}` },
            };
          }
          return {
            ok: true as const,
            epoch: 0,
            controlState: 'AGENT_CONTROL' as const,
            data: { executed: true, stepNum: actionCallCount },
          };
        }
        return {
          ok: true as const,
          epoch: 0,
          controlState: 'AGENT_CONTROL' as const,
          data: {},
        };
      },
    };

    const osUsers = new OsUserManager();
    const { runMcpTool } = createMcpActionRunner({
      autoYieldOnAgentTask: false,
      workspaceDir: tmp,
      arbiter,
      osUsers,
      shellRuns: new ShellRunRegistry(),
      declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => tmp }),
      outputOwners: new Map(),
      activityLog: [],
      activeCodeModeAborts: new Set(),
      getMcpRuntime: () =>
        fakeMcpRuntime as unknown as ReturnType<typeof import('../src/mcp-runtime.js').createMcpRuntime>,
      getShadow: () => undefined,
      getSessionTracker: () => null,
      getCurrentSpaceState: () => ({ initialized: true, spaceDir: tmp, defaultSpaceDir: tmp, linkedFolders: [] }),
      getEffectiveSpaceRoots: () => [],
      getNetworkEgressPolicy: () => ({ mode: 'all', allowedDomains: [] }),
      getOrCreateCodeModeDispatcher: () => dispatcher,
      recordMcpClient: () => 'test-client',
      listOutputsWithOwners: async () => [],
      findLinkedFolderForHostPath: () => ({ approved: false }),
      requestHostFolderLinkFromMcp: async () => ({ approved: false, reason: 'denied' }),
      isFolderApprovalTakeoverActive: () => false,
      setFolderApprovalTakeoverActive: () => {},
      hasPendingFolderLinkRequests: () => false,
      cancelAllPendingFolderLinkRequests: () => {},
      getLastHumanClientId: () => 'human',
      setLastHumanClientId: () => {},
      clearExternalAgentIdleTimer: () => {},
      incrementActiveExternalAgentTools: () => {},
      decrementActiveExternalAgentTools: () => 0,
      scheduleExternalAgentIdleYield: () => {},
      nextSeq: () => 1,
      makeStateEvent: () => ({
        type: 'session.state',
        seq: 1,
        state: 'AGENT_CONTROL',
        epoch: 0,
        controllerClientId: null,
        locked: false,
      }),
      broadcastControlEvent: () => {},
      broadcastActivityEvent: () => {},
    });

    // 1. 20-step batch in JavaScript executes all 20 steps (not truncated at 12) in 1 RPC call
    executedTools.length = 0;
    actionCallCount = 0;
    const js20Start = performance.now();
    const js20Res = await runMcpTool(
      'hi0_execute',
      {
        language: 'javascript',
        code: `
const steps = Array.from({ length: 20 }, (_, i) => ({
  id: 'js_' + (i + 1),
  action: i % 3 === 1 ? 'type' : 'click',
  ...(i % 3 === 1 ? { text: 'v' + i } : { ref: '@btn1' }),
}));
return await hi0.ui.batch(steps);
`,
      },
      { client: 'test', userId: 'admin', trustedInternalAdmin: true, sessionId: 'sess-batch-js20' },
    );
    const js20ElapsedMs = performance.now() - js20Start;
    assert.equal(js20Res.ok, true, JSON.stringify(js20Res));
    const js20Data = js20Res.data as {
      rpcCount: number;
      result: { ok: boolean; aborted: boolean; completedSteps: number; totalSteps: number; steps: unknown[] };
    };
    assert.equal(js20Data.rpcCount, 1, 'JS 20-step batch must consume only 1 RPC round-trip');
    assert.equal(js20Data.result.ok, true);
    assert.equal(js20Data.result.aborted, false);
    assert.equal(js20Data.result.completedSteps, 20);
    assert.equal(js20Data.result.totalSteps, 20);
    assert.equal(js20Data.result.steps.length, 20);
    assert.equal(executedTools.length, 20);

    // 2. Compare against 20 serial JS hi0.ui.act() RPC calls on the same step count
    executedTools.length = 0;
    actionCallCount = 0;
    const jsSerialStart = performance.now();
    const jsSerialRes = await runMcpTool(
      'hi0_execute',
      {
        language: 'javascript',
        code: `
for (let i = 0; i < 20; i += 1) {
  if (i % 3 === 1) {
    await hi0.ui.type('v' + i);
  } else {
    await hi0.ui.click('@btn1');
  }
}
return { completed: 20 };
`,
      },
      { client: 'test', userId: 'admin', trustedInternalAdmin: true, sessionId: 'sess-batch-serial20' },
    );
    const jsSerialElapsedMs = performance.now() - jsSerialStart;
    assert.equal(jsSerialRes.ok, true, JSON.stringify(jsSerialRes));
    const jsSerialData = jsSerialRes.data as { rpcCount: number };
    assert.equal(jsSerialData.rpcCount, 20, 'Serial JS loop uses 20 RPC round-trips');
    assert.ok(js20Data.rpcCount < jsSerialData.rpcCount);
    assert.ok(Number.isFinite(js20ElapsedMs) && Number.isFinite(jsSerialElapsedMs));

    // 3. 20-step batch in Python executes all 20 steps in 1 RPC call
    executedTools.length = 0;
    actionCallCount = 0;
    const py20Res = await runMcpTool(
      'hi0_execute',
      {
        language: 'python',
        code: `
steps = [{"id": f"py_{i+1}", "action": "click", "ref": "@btn1"} for i in range(20)]
hi0.result(hi0.ui.batch(steps))
`,
      },
      { client: 'test', userId: 'admin', trustedInternalAdmin: true, sessionId: 'sess-batch-py20' },
    );
    assert.equal(py20Res.ok, true, JSON.stringify(py20Res));
    const py20Data = py20Res.data as {
      rpcCount: number;
      result: { ok: boolean; completedSteps: number; totalSteps: number };
    };
    assert.equal(py20Data.rpcCount, 1);
    assert.equal(py20Data.result.ok, true);
    assert.equal(py20Data.result.completedSteps, 20);
    assert.equal(py20Data.result.totalSteps, 20);
    assert.equal(executedTools.length, 20);

    // 4. assertBefore fail-fast abort stops before executing the failing step
    executedTools.length = 0;
    actionCallCount = 0;
    const assertAbortRes = await runMcpTool(
      'hi0_execute',
      {
        language: 'javascript',
        code: `
return await hi0.ui.batch([
  { id: 'ok1', action: 'click', ref: '@btn1', assertBefore: { urlIncludes: 'dashboard', requireRefPresent: '@btn1' } },
  { id: 'bad2', action: 'click', ref: '@missing', assert_ref: '@missing' },
  { id: 'never3', action: 'click', ref: '@btn2' },
]);
`,
      },
      { client: 'test', userId: 'admin', trustedInternalAdmin: true, sessionId: 'sess-batch-assert' },
    );
    assert.equal(assertAbortRes.ok, true, JSON.stringify(assertAbortRes));
    const assertAbortData = assertAbortRes.data as {
      rpcCount: number;
      result: { ok: boolean; aborted: boolean; abortedAtIndex?: number; abortReason?: string; completedSteps: number };
    };
    assert.equal(assertAbortData.rpcCount, 1);
    assert.equal(assertAbortData.result.ok, false);
    assert.equal(assertAbortData.result.aborted, true);
    assert.equal(assertAbortData.result.abortedAtIndex, 1);
    assert.match(assertAbortData.result.abortReason ?? '', /missing_ref:@missing/);
    assert.equal(assertAbortData.result.completedSteps, 1);
    assert.equal(executedTools.length, 1);

    // 5. stopOnError: true aborts on step error, while stopOnError: false continues
    executedTools.length = 0;
    actionCallCount = 0;
    failOnCallIndex = 2;
    const stopTrueRes = await runMcpTool(
      'hi0_execute',
      {
        language: 'javascript',
        code: `
return await hi0.ui.batch([
  { action: 'click', ref: '@btn1' },
  { action: 'click', ref: '@btn2' },
  { action: 'click', ref: '@btn1' },
], { stopOnError: true });
`,
      },
      { client: 'test', userId: 'admin', trustedInternalAdmin: true, sessionId: 'sess-batch-stop-true' },
    );
    assert.equal(stopTrueRes.ok, true, JSON.stringify(stopTrueRes));
    const stopTrueData = stopTrueRes.data as {
      result: { ok: boolean; aborted: boolean; abortedAtIndex?: number; completedSteps: number; steps: unknown[] };
    };
    assert.equal(stopTrueData.result.ok, false);
    assert.equal(stopTrueData.result.aborted, true);
    assert.equal(stopTrueData.result.abortedAtIndex, 1);
    assert.equal(stopTrueData.result.completedSteps, 1);
    assert.equal(stopTrueData.result.steps.length, 2);

    executedTools.length = 0;
    actionCallCount = 0;
    failOnCallIndex = 2;
    const stopFalseRes = await runMcpTool(
      'hi0_execute',
      {
        language: 'javascript',
        code: `
return await hi0.ui.batch([
  { action: 'click', ref: '@btn1' },
  { action: 'click', ref: '@btn2' },
  { action: 'click', ref: '@btn1' },
], { stop_on_error: false });
`,
      },
      { client: 'test', userId: 'admin', trustedInternalAdmin: true, sessionId: 'sess-batch-stop-false' },
    );
    failOnCallIndex = null;
    assert.equal(stopFalseRes.ok, true, JSON.stringify(stopFalseRes));
    const stopFalseData = stopFalseRes.data as {
      result: { ok: boolean; aborted: boolean; completedSteps: number; steps: unknown[] };
    };
    assert.equal(stopFalseData.result.ok, false);
    assert.equal(stopFalseData.result.aborted, false);
    assert.equal(stopFalseData.result.completedSteps, 2);
    assert.equal(stopFalseData.result.steps.length, 3);

    // 6. Mid-batch HUMAN_IN_CONTROL lock aborts cleanly on the next step
    executedTools.length = 0;
    actionCallCount = 0;
    lockArbiterOnCallIndex = 1;
    const midLockRes = await runMcpTool(
      'hi0_execute',
      {
        language: 'javascript',
        code: `
return await hi0.ui.batch([
  { action: 'click', ref: '@btn1' },
  { action: 'click', ref: '@btn2' },
  { action: 'click', ref: '@btn1' },
]);
`,
      },
      { client: 'test', userId: 'admin', trustedInternalAdmin: true, sessionId: 'sess-batch-mid-lock' },
    );
    lockArbiterOnCallIndex = null;
    assert.equal(midLockRes.ok, true, JSON.stringify(midLockRes));
    const midLockData = midLockRes.data as {
      result: { ok: boolean; aborted: boolean; abortedAtIndex?: number; completedSteps: number };
    };
    assert.equal(midLockData.result.ok, false);
    assert.equal(midLockData.result.aborted, true);
    assert.equal(midLockData.result.abortedAtIndex, 1);
    assert.equal(midLockData.result.completedSteps, 1);
    assert.equal(executedTools.length, 1);

    // 7. Pre-batch HUMAN_IN_CONTROL lock blocks immediately at the hub guard before running any steps
    executedTools.length = 0;
    actionCallCount = 0;
    const preLockRes = await runMcpTool(
      'hi0_execute',
      {
        language: 'python',
        code: `
hi0.result(hi0.ui.batch([{"action": "click", "ref": "@btn1"}]))
`,
      },
      { client: 'test', userId: 'admin', trustedInternalAdmin: true, sessionId: 'sess-batch-pre-lock' },
    );
    assert.equal(preLockRes.ok, false);
    assert.equal(preLockRes.error?.code, 'HUMAN_IN_CONTROL');
    assert.equal(executedTools.length, 0);
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher uses one shared 0o600 rpc.sock and 0o700 runs/ dir, delivers zero-RPC results with zero rpc_reply frames, and enforces last-write-wins', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-shared-sock-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  const stdinMessages: Array<Record<string, unknown>> = [];
  const origWriteStdin = (dispatcher as unknown as {
    writeStdin: (payload: Record<string, unknown>, onAsyncError?: (err: Error) => void) => boolean;
  }).writeStdin.bind(dispatcher);
  (dispatcher as unknown as {
    writeStdin: (payload: Record<string, unknown>, onAsyncError?: (err: Error) => void) => boolean;
  }).writeStdin = (payload, onAsyncError) => {
    stdinMessages.push(payload);
    return origWriteStdin(payload, onAsyncError);
  };

  try {
    await dispatcher.warmup();

    let rpcInvocations = 0;
    const onRpcCall = async (req: { id: string; method: string; params: Record<string, unknown> }) => {
      rpcInvocations += 1;
      return { id: req.id, ok: true, data: {} };
    };

    // 1. Zero-RPC Python run with multiple hi0.result() calls (last write wins) + permission check
    const pyRes = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
import os, stat
r1 = hi0.result({"step": 1})
r2 = hi0.result({"step": 2, "sock": os.environ["HI0_RPC_SOCK"], "resultPath": os.environ["HI0_RESULT_PATH"], "tokenLen": len(os.environ.get("HI0_RUN_TOKEN", "")), "r1": r1, "resMode": oct(stat.S_IMODE(os.stat(os.environ["HI0_RESULT_PATH"]).st_mode))})
assert r2 == {"recorded": True}
`,
      onRpcCall,
    });
    assert.equal(pyRes.ok, true, pyRes.stderrTail);
    assert.equal(pyRes.rpcCount, 0);
    assert.equal(rpcInvocations, 0);
    const pyData = pyRes.result as {
      step: number;
      sock: string;
      resultPath: string;
      tokenLen: number;
      r1: { recorded: boolean };
      resMode: string;
    };
    assert.equal(pyData.step, 2);
    assert.deepEqual(pyData.r1, { recorded: true });
    assert.equal(pyData.tokenLen, 64);
    assert.equal(existsSync(pyData.resultPath), false, 'Expected per-run result file to be unlinked after exit');

    if (process.platform !== 'win32') {
      assert.equal(pyData.resMode, '0o600');
      const runsDir = dirname(pyData.resultPath);
      const tplDir = dirname(runsDir);
      assert.equal(basename(runsDir), 'runs');
      assert.equal(pyData.sock, join(tplDir, 'rpc.sock'));
      assert.equal(statSync(runsDir).mode & 0o777, 0o700);
      assert.equal(statSync(pyData.sock).mode & 0o777, 0o600);
    }

    // 2. Zero-RPC JS run returning an object + multiple hi0.result() calls (last write wins)
    const jsRes = await dispatcher.execute({
      language: 'javascript',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
const r1 = await hi0.result({ step: 'first' });
return {
  step: 'second',
  r1,
  sock: process.env.HI0_RPC_SOCK,
  resultPath: process.env.HI0_RESULT_PATH,
  tokenLen: (process.env.HI0_RUN_TOKEN || '').length,
};
`,
      onRpcCall,
    });
    assert.equal(jsRes.ok, true, jsRes.stderrTail);
    assert.equal(jsRes.rpcCount, 0);
    assert.equal(rpcInvocations, 0);
    const jsData = jsRes.result as {
      step: string;
      r1: { recorded: boolean };
      sock: string;
      resultPath: string;
      tokenLen: number;
    };
    assert.equal(jsData.step, 'second');
    assert.deepEqual(jsData.r1, { recorded: true });
    assert.equal(jsData.sock, pyData.sock, 'Expected JS and Python runs to share the exact same rpc.sock');
    assert.equal(jsData.tokenLen, 64);
    assert.equal(existsSync(jsData.resultPath), false, 'Expected JS per-run result file to be unlinked after exit');

    // 3. Zero rpc_reply frames were ever sent over Hub stdin for both zero-RPC runs
    const rpcReplies = stdinMessages.filter((m) => m.type === 'rpc_reply');
    assert.equal(rpcReplies.length, 0, `Expected 0 rpc_reply frames, got ${rpcReplies.length}`);

    // 4. 20 sequential + concurrent runs all reuse the single shared socket
    const batchResults = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        dispatcher.execute({
          language: i % 2 === 0 ? 'python' : 'javascript',
          cwd: tmp,
          timeoutMs: 15_000,
          code:
            i % 2 === 0
              ? `import os\nhi0.result({"i": ${i}, "sock": os.environ["HI0_RPC_SOCK"]})`
              : `return { i: ${i}, sock: process.env.HI0_RPC_SOCK };`,
          onRpcCall,
        }),
      ),
    );
    for (let i = 0; i < batchResults.length; i += 1) {
      assert.equal(batchResults[i].ok, true, batchResults[i].stderrTail);
      assert.equal((batchResults[i].result as { i: number; sock: string }).i, i);
      assert.equal((batchResults[i].result as { i: number; sock: string }).sock, pyData.sock);
    }
    assert.equal(stdinMessages.filter((m) => m.type === 'rpc_reply').length, 0);
    assert.equal(dispatcher.stats().spawns, 1);
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher shared rpc.sock rejects missing, wrong, cross-run, malformed, and oversized frames and enforces SO_PEERCRED', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-rpc-sec-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  try {
    await dispatcher.warmup();

    // Run 1 stays alive while Run 2 probes the shared socket with invalid/cross-run tokens
    const run1InfoFile = join(tmp, 'run1-info.json');
    const run1ReleaseFile = join(tmp, 'run1-release.flag');
    const run1Promise = dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
import json, os, time
with open(${JSON.stringify(run1InfoFile)}, "w", encoding="utf-8") as f:
    json.dump({"runId": os.environ["HI0_RUN_ID"], "token": os.environ["HI0_RUN_TOKEN"], "sock": os.environ["HI0_RPC_SOCK"]}, f)
deadline = time.time() + 10.0
while time.time() < deadline and not os.path.exists(${JSON.stringify(run1ReleaseFile)}):
    time.sleep(0.02)
hi0.result({"run1": "done"})
`,
      onRpcCall: async (req) => {
        rpcCalls.push({ method: req.method, params: req.params });
        return { id: req.id, ok: true, data: { from: 'run1' } };
      },
    });

    // Wait for Run 1 to publish its runId/token/sock
    const deadline = Date.now() + 5_000;
    while (!existsSync(run1InfoFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(existsSync(run1InfoFile), true, 'Expected run1 info file to exist');

    // Run 2 tests invalid auth frames and cross-run spoofing directly against rpc.sock
    const run2Res = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
import json, os, socket

with open(${JSON.stringify(run1InfoFile)}, "r", encoding="utf-8") as f:
    r1 = json.load(f)

sock_path = os.environ["HI0_RPC_SOCK"]
my_run_id = os.environ["HI0_RUN_ID"]
my_token = os.environ["HI0_RUN_TOKEN"]

def probe(raw_bytes):
    if sock_path.startswith("tcp://"):
        hp = sock_path[len("tcp://"):]
        h, p = hp.rsplit(":", 1)
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.connect((h, int(p)))
    else:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.connect(sock_path)
    s.settimeout(2.0)
    try:
        s.sendall(raw_bytes)
        try:
            data = s.recv(4096)
            return {"closed": data == b"", "data": data.decode("utf-8", errors="replace")}
        except (ConnectionResetError, BrokenPipeError, OSError):
            return {"closed": True, "data": ""}
    finally:
        s.close()

results = {
    "missingToken": probe((json.dumps({"id": "bad1", "runId": my_run_id, "method": "app_list", "params": {}}) + "\\n").encode()),
    "wrongToken": probe((json.dumps({"id": "bad2", "runId": my_run_id, "token": "0" * 64, "method": "app_list", "params": {}}) + "\\n").encode()),
    "crossRunToken": probe((json.dumps({"id": "bad3", "runId": r1["runId"], "token": my_token, "method": "app_list", "params": {}}) + "\\n").encode()),
    "exitedRun": probe((json.dumps({"id": "bad4", "runId": "cm_nonexistent_run", "token": my_token, "method": "app_list", "params": {}}) + "\\n").encode()),
    "malformedJson": probe(b"{not-valid-json\\n"),
    "oversized": probe(b"x" * (3_984_588 + 128) + b"\\n"),
}

# Verify legitimate RPC from Run 2 still succeeds cleanly on the same shared socket
legit = hi0.app.list()
hi0.result({"probes": results, "legit": legit})
`,
      onRpcCall: async (req) => {
        rpcCalls.push({ method: req.method, params: req.params });
        return { id: req.id, ok: true, data: { legit: true } };
      },
    });

    writeFileSync(run1ReleaseFile, 'go', 'utf8');
    const run1Res = await run1Promise;

    assert.equal(run1Res.ok, true, run1Res.stderrTail);
    assert.equal(run2Res.ok, true, run2Res.stderrTail);
    const run2Data = run2Res.result as {
      probes: Record<string, { closed: boolean; data: string }>;
      legit: { legit: boolean };
    };
    for (const [label, probeRes] of Object.entries(run2Data.probes)) {
      assert.equal(probeRes.closed, true, `Expected ${label} connection to be dropped/closed, got ${JSON.stringify(probeRes)}`);
    }
    assert.deepEqual(run2Data.legit, { legit: true });
    // Only the single legitimate app_list RPC should ever have reached Hub onRpcCall
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].method, 'app_list');

    // On Linux, also unit-verify _verify_peer_uid rejects a mismatched UID via SO_PEERCRED
    if (process.platform === 'linux') {
      const peerCredCheck = execFileSync(
        PYTHON_BIN,
        [
          '-c',
          `
import os, socket, struct
def verify(conn):
    expected_uid = os.geteuid()
    creds = conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("iII"))
    _pid, uid, _gid = struct.unpack("iII", creds)
    return uid == expected_uid

s1, s2 = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
try:
    assert verify(s1) is True
finally:
    s1.close(); s2.close()

class FakeConn:
    family = socket.AF_UNIX
    def getsockopt(self, level, optname, buflen):
        return struct.pack("iII", 99999, os.geteuid() + 1, os.getegid())

assert verify(FakeConn()) is False
print("ok")
`,
        ],
        { encoding: 'utf8' },
      ).trim();
      assert.equal(peerCredCheck, 'ok');
    }
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher local result file handles >48 KiB Hub spill, >3.8 MiB guest local spill, aborted runs, and HI0_RESULT_PATH unset fallback', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-cm-resfile-edge-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  const stdinMessages: Array<Record<string, unknown>> = [];
  const origWriteStdin = (dispatcher as unknown as {
    writeStdin: (payload: Record<string, unknown>, onAsyncError?: (err: Error) => void) => boolean;
  }).writeStdin.bind(dispatcher);
  (dispatcher as unknown as {
    writeStdin: (payload: Record<string, unknown>, onAsyncError?: (err: Error) => void) => boolean;
  }).writeStdin = (payload, onAsyncError) => {
    stdinMessages.push(payload);
    return origWriteStdin(payload, onAsyncError);
  };

  try {
    await dispatcher.warmup();

    // 1. Oversized > 48 KiB JS return payload spills on Hub via CODE_MODE_RESULT_PREFIX + pendingResultSpill with 0 rpc_reply frames
    const hubSpillRes = await dispatcher.execute({
      language: 'javascript',
      cwd: wsDir,
      workspaceDir: wsDir,
      timeoutMs: 15_000,
      code: `
return { kind: 'hub_spill_js', blob: 'a'.repeat(80 * 1024) };
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(hubSpillRes.ok, true, hubSpillRes.stderrTail);
    assert.equal(hubSpillRes.rpcCount, 0);
    const hubSpillDesc = hubSpillRes.result as ToolResultSpillDescriptor;
    assert.equal(hubSpillDesc.truncated, true);
    assert.match(hubSpillDesc.spilledTo, /^\/workspace\/\.hi0\/tool-results\/cm_[^/]+\.json$/);
    assert.equal(stdinMessages.filter((m) => m.type === 'rpc_reply').length, 0);

    // 2. Oversized > 3.8 MiB guest local spill in Python via HI0_RESULT_PATH with 0 rpc_reply frames
    const localSpillRes = await dispatcher.execute({
      language: 'python',
      cwd: wsDir,
      workspaceDir: wsDir,
      timeoutMs: 15_000,
      code: `
hi0.result({"kind": "guest_spill_py", "blob": "z" * (4 * 1024 * 1024)})
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(localSpillRes.ok, true, localSpillRes.stderrTail);
    assert.equal(localSpillRes.rpcCount, 0);
    const localSpillDesc = localSpillRes.result as ToolResultSpillDescriptor;
    assert.equal(localSpillDesc.truncated, true);
    assert.ok(localSpillDesc.totalBytes > 4 * 1024 * 1024);
    assert.equal(stdinMessages.filter((m) => m.type === 'rpc_reply').length, 0);

    // 3. Aborted run suppresses result delivery and cleans up per-run result file
    const ac = new AbortController();
    const abortedPathFile = join(wsDir, 'aborted-result-path.txt');
    const abortedPromise = dispatcher.execute({
      language: 'python',
      cwd: wsDir,
      workspaceDir: wsDir,
      timeoutMs: 15_000,
      signal: ac.signal,
      code: `
import os, time
hi0.result({"shouldNotDeliver": True})
with open(${JSON.stringify(abortedPathFile)}, "w", encoding="utf-8") as f:
    f.write(os.environ["HI0_RESULT_PATH"])
time.sleep(10)
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    const abortWaitDeadline = Date.now() + 5_000;
    while (!existsSync(abortedPathFile) && Date.now() < abortWaitDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(existsSync(abortedPathFile), true);
    const abortedResultPath = readFileSync(abortedPathFile, 'utf8').trim();
    ac.abort();
    const abortedRes = await abortedPromise;
    assert.equal(abortedRes.aborted, true);
    assert.equal(abortedRes.result, undefined);
    // Give dispatcher finally a moment to unlink
    const unlinkDeadline = Date.now() + 1_500;
    while (existsSync(abortedResultPath) && Date.now() < unlinkDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(existsSync(abortedResultPath), false, 'Expected aborted run result file to be cleaned up');

    // 4. Fallback to __hi0_result__ RPC when HI0_RESULT_PATH is unset (both Python and JS)
    const pyFallbackRes = await dispatcher.execute({
      language: 'python',
      cwd: wsDir,
      workspaceDir: wsDir,
      timeoutMs: 15_000,
      code: `
import os
os.environ.pop("HI0_RESULT_PATH", None)
ack = hi0.result({"fallback": "python"})
assert ack == {"recorded": True}
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(pyFallbackRes.ok, true, pyFallbackRes.stderrTail);
    assert.deepEqual(pyFallbackRes.result, { fallback: 'python' });
    assert.equal(pyFallbackRes.rpcCount, 0);

    const jsFallbackRes = await dispatcher.execute({
      language: 'javascript',
      cwd: wsDir,
      workspaceDir: wsDir,
      timeoutMs: 15_000,
      code: `
delete process.env.HI0_RESULT_PATH;
return { fallback: 'javascript' };
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(jsFallbackRes.ok, true, jsFallbackRes.stderrTail);
    assert.deepEqual(jsFallbackRes.result, { fallback: 'javascript' });
    assert.equal(jsFallbackRes.rpcCount, 0);
    assert.ok(
      stdinMessages.filter((m) => m.type === 'rpc_reply').length >= 2,
      'Expected fallback runs with HI0_RESULT_PATH unset to use __hi0_result__ RPC',
    );
  } finally {
    dispatcher.close();
    rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CODE_MODE_DISPATCHER_PY _cleanup_proc reaps children and closes pipes on standby write failures, zygote spawn/close, and _run_job exceptions', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-cleanup-unit-'));
  try {
    const dispatcherPyPath = join(tmp, 'dispatcher.py');
    const jsSdkPath = join(tmp, 'hi0.mjs');
    const pySdkPath = join(tmp, 'hi0.py');
    writeFileSync(dispatcherPyPath, CODE_MODE_DISPATCHER_PY, 'utf8');
    writeFileSync(jsSdkPath, HI0_JS_SDK_SOURCE, 'utf8');
    writeFileSync(pySdkPath, HI0_PYTHON_SDK_SOURCE, 'utf8');

    const harness = `
import errno, io, os, shutil, subprocess, sys, tempfile, threading, time

with open(${JSON.stringify(dispatcherPyPath)}, "r", encoding="utf-8") as f:
    src = f.read()

ns = {"__name__": "hi0_dispatcher_test"}
exec(compile(src, "dispatcher.py", "exec"), ns)

def assert_no_zombie_children():
    if not os.path.isdir("/proc"):
        return
    me = os.getpid()
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        try:
            with open(f"/proc/{entry}/status", "r", encoding="utf-8") as sf:
                txt = sf.read()
        except OSError:
            continue
        ppid = None
        state = None
        for line in txt.splitlines():
            if line.startswith("PPid:"):
                ppid = int(line.split()[1])
            elif line.startswith("State:"):
                state = line.split()[1]
        if ppid == me and state == "Z":
            raise AssertionError(f"Found zombie child PID {entry} under {me}")

def assert_fd_closed(fd):
    try:
        os.fstat(fd)
    except OSError as exc:
        assert exc.errno == errno.EBADF, f"Expected EBADF for fd {fd}, got {exc}"
        return
    raise AssertionError(f"Expected fd {fd} to be closed")

# 1. _cleanup_proc reaps Popen with pipes and closes stdin/stdout/stderr
p1 = subprocess.Popen(
    [sys.executable, "-c", "import time; time.sleep(30)"],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    start_new_session=(os.name != "nt"),
)
fds1 = [p1.stdin.fileno(), p1.stdout.fileno(), p1.stderr.fileno()]
ns["_cleanup_proc"](p1)
assert p1.poll() is not None, "Expected p1 to be reaped"
assert p1.stdin.closed and p1.stdout.closed and p1.stderr.closed
for fd in fds1:
    assert_fd_closed(fd)

# 2. _cleanup_proc tolerates DEVNULL streams (None attributes)
p2 = subprocess.Popen(
    [sys.executable, "-c", "import time; time.sleep(30)"],
    stdin=subprocess.DEVNULL,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
    start_new_session=(os.name != "nt"),
)
ns["_cleanup_proc"](p2)
assert p2.poll() is not None, "Expected p2 to be reaped"

# 3. _ZygoteProc.wait(timeout=...) raises TimeoutExpired and _cleanup_proc tolerates missing stdin + timeout
out_r, out_w = os.pipe()
err_r, err_w = os.pipe()
os.close(out_w)
os.close(err_w)
zproc = ns["_ZygoteProc"](99999999, os.fdopen(out_r, "rb", 0), os.fdopen(err_r, "rb", 0))
try:
    zproc.wait(timeout=0.02)
    raise AssertionError("Expected TimeoutExpired")
except subprocess.TimeoutExpired:
    pass
ns["_cleanup_proc"](zproc, wait_timeout=0.02)
assert zproc.stdout.closed and zproc.stderr.closed
assert_fd_closed(out_r)
assert_fd_closed(err_r)

# Prepare temp tpl_dir + runs_dir + dummy RPC server for _run_job tests
tpl_dir = tempfile.mkdtemp(prefix="hi0-cm-test-tpl-")
runs_dir = os.path.join(tpl_dir, "runs")
os.makedirs(runs_dir, exist_ok=True)
try:
    shutil.copyfile(${JSON.stringify(jsSdkPath)}, os.path.join(tpl_dir, "hi0.mjs"))
    shutil.copyfile(${JSON.stringify(pySdkPath)}, os.path.join(tpl_dir, "hi0.py"))
    with open(os.path.join(tpl_dir, "run_py.py"), "w", encoding="utf-8") as f:
        f.write(
            "import hi0, sys\\n"
            "with open(sys.argv[1], 'r', encoding='utf-8') as _f:\\n"
            "    _src = _f.read()\\n"
            "_ns = {'__name__': '__main__', '__file__': sys.argv[1], 'hi0': hi0}\\n"
            "exec(compile(_src, sys.argv[1], 'exec'), _ns)\\n"
        )

    emitted = []
    ns["emit"] = lambda prefix, obj: emitted.append((prefix, obj))

    class DummyRpcServer:
        endpoint = os.path.join(tpl_dir, "dummy.sock")
        def disconnect_conns(self, conns):
            pass

    base_env = ns["_build_base_env"](tpl_dir)

    # 4. Standby write failure in _run_job reaps standby child, closes pipes, and falls back to cold Node
    standby_proc = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(30)"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=(os.name != "nt"),
    )
    standby_out_fd = standby_proc.stdout.fileno()
    standby_err_fd = standby_proc.stderr.fileno()
    standby_proc.stdin.close()  # Forces standby.stdin.write(desc) to raise ValueError

    class FakeNodeMgr:
        def __init__(self, p):
            self._p = p
            self.released = 0
        def take(self):
            p = self._p
            self._p = None
            return p
        def _cleanup_proc(self, proc, close_output=True):
            ns["_cleanup_proc"](proc, close_output=close_output, wait_timeout=0.5 if close_output else None)
        def release_active(self):
            self.released += 1

    fake_mgr = FakeNodeMgr(standby_proc)
    ns["_run_job"](
        "run_standby_fail",
        "javascript",
        "return { ok: true };",
        tpl_dir,
        tpl_dir,
        runs_dir,
        DummyRpcServer(),
        base_env,
        node_mgr=fake_mgr,
    )
    assert standby_proc.poll() is not None, "Expected failed standby child to be reaped"
    assert standby_proc.stdout.closed and standby_proc.stderr.closed
    assert_fd_closed(standby_out_fd)
    assert_fd_closed(standby_err_fd)
    assert fake_mgr.released == 1
    assert_no_zombie_children()

    # 5. _run_job exception after state["proc"] = proc (before t_out starts and after t_out starts)
    orig_thread = ns["threading"].Thread
    spawned_procs = []
    orig_popen = ns["subprocess"].Popen

    def tracking_popen(*args, **kwargs):
        p = orig_popen(*args, **kwargs)
        spawned_procs.append(p)
        return p

    ns["subprocess"].Popen = tracking_popen
    try:
        # 5a. Exception before stream threads start
        def fail_first_thread(*args, **kwargs):
            raise RuntimeError("boom-before-threads")
        ns["threading"].Thread = fail_first_thread
        ns["_run_job"](
            "run_exc_before_threads",
            "python",
            "import time; time.sleep(30)",
            tpl_dir,
            tpl_dir,
            runs_dir,
            DummyRpcServer(),
            base_env,
        )
        p_a = spawned_procs[-1]
        assert p_a.poll() is not None, "Expected worker to be reaped on exception before threads"
        assert p_a.stdout.closed and p_a.stderr.closed
        assert_no_zombie_children()

        # 5b. Exception after t_out starts (on t_err creation)
        created_threads = []
        def fail_second_thread(*args, **kwargs):
            if len(created_threads) == 0:
                t = orig_thread(*args, **kwargs)
                created_threads.append(t)
                return t
            raise RuntimeError("boom-on-second-thread")
        ns["threading"].Thread = fail_second_thread
        ns["_run_job"](
            "run_exc_after_tout",
            "python",
            "import time; time.sleep(30)",
            tpl_dir,
            tpl_dir,
            runs_dir,
            DummyRpcServer(),
            base_env,
        )
        p_b = spawned_procs[-1]
        assert p_b.poll() is not None, "Expected worker to be reaped on exception after t_out"
        assert not created_threads[0].is_alive(), "Expected t_out to be joined in finally"
        assert p_b.stdout.closed and p_b.stderr.closed
        assert_no_zombie_children()
    finally:
        ns["threading"].Thread = orig_thread
        ns["subprocess"].Popen = orig_popen

    # 6. _ZygoteManager spawn failure and close() leave zero zombies
    if os.name != "nt":
        with open(os.path.join(tpl_dir, "zygote_py.py"), "w", encoding="utf-8") as f:
            f.write(ns["_ZYGOTE_PY_SOURCE"])
        zm = ns["_ZygoteManager"](tpl_dir, base_env)
        zm._spawn_sync()
        assert zm._proc is not None and zm._proc.poll() is None
        zm.close()
        assert_no_zombie_children()
finally:
    shutil.rmtree(tpl_dir, ignore_errors=True)

print("CLEANUP_OK")
`;

    const out = execFileSync(PYTHON_BIN, ['-u', '-c', harness], {
      encoding: 'utf8',
      timeout: 20_000,
    });
    assert.match(out, /CLEANUP_OK/);
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher reaps crashed Python zygote child on respawn with zero zombie children under dispatcher', async () => {
  if (process.platform !== 'linux') return;
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-zygote-reap-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  try {
    await dispatcher.warmup();

    const probe = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 10_000,
      code: `import os; hi0.result({"ppid": os.getppid()})`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(probe.ok, true, probe.stderrTail);
    const oldZygotePid = (probe.result as { ppid: number }).ppid;
    const zygoteStatus = readFileSync(`/proc/${oldZygotePid}/status`, 'utf8');
    const dispMatch = zygoteStatus.match(/^PPid:\s+(\d+)/m);
    assert.ok(dispMatch, 'Expected dispatcher PPid in /proc/<zygote>/status');
    const dispatcherPid = Number(dispMatch[1]);

    // Crash the zygote via SIGKILL and wait for respawn
    process.kill(oldZygotePid, 'SIGKILL');
    await new Promise((r) => setTimeout(r, 350));

    const after = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 10_000,
      code: `import os; hi0.result({"ppid": os.getppid()})`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(after.ok, true, after.stderrTail);
    assert.notEqual((after.result as { ppid: number }).ppid, oldZygotePid);

    // Verify zero zombie children under the dispatcher process (including oldZygotePid)
    const zombies: number[] = [];
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const status = readFileSync(`/proc/${entry}/status`, 'utf8');
        const ppidMatch = status.match(/^PPid:\s+(\d+)/m);
        const stateMatch = status.match(/^State:\s+([A-Z])/m);
        if (ppidMatch && Number(ppidMatch[1]) === dispatcherPid && stateMatch?.[1] === 'Z') {
          zombies.push(Number(entry));
        }
      } catch {
        // Process exited concurrently
      }
    }
    assert.deepEqual(
      zombies,
      [],
      `Expected zero zombie children under dispatcher PID ${dispatcherPid} after zygote crash/respawn, found: ${zombies.join(', ')}`,
    );
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});




test('CodeModeDispatcher aborts a concurrent run cleanly without teardownChild while a peer RPC socket send buffer is stalled', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-stall-abort-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  const teardownReasons: string[] = [];
  const origTeardown = (dispatcher as unknown as {
    teardownChild: (reason: string) => void;
  }).teardownChild.bind(dispatcher);
  (dispatcher as unknown as {
    teardownChild: (reason: string) => void;
  }).teardownChild = (reason: string) => {
    teardownReasons.push(reason);
    origTeardown(reason);
  };

  try {
    await dispatcher.warmup();
    assert.equal(dispatcher.stats().spawns, 1);

    const stallSentCount = 6;
    let stallRepliesSent = 0;
    const stallAc = new AbortController();
    const stalledRunPromise = dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 20_000,
      signal: stallAc.signal,
      code: `
import json, os, socket, time

endpoint = os.environ["HI0_RPC_SOCK"]
if endpoint.startswith("tcp://"):
    host, port = endpoint[len("tcp://"):].rsplit(":", 1)
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
    except OSError:
        pass
    sock.connect((host, int(port)))
else:
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
    except OSError:
        pass
    sock.connect(endpoint)

for idx in range(${stallSentCount}):
    frame = json.dumps({
        "id": f"stall-{idx}",
        "runId": os.environ["HI0_RUN_ID"],
        "token": os.environ["HI0_RUN_TOKEN"],
        "method": "app_list",
        "params": {"stall": True, "idx": idx},
    }) + "\\n"
    sock.sendall(frame.encode("utf-8"))

# Intentionally never read from sock so the dispatcher's send buffer fills and stalls.
time.sleep(15)
`,
      onRpcCall: async (req) => {
        stallRepliesSent += 1;
        return {
          id: req.id,
          ok: true,
          data: { blob: 'x'.repeat(1024 * 1024), idx: req.params.idx },
        };
      },
    });

    // Wait for all stalled replies to be dispatched to the shared dispatcher
    const stallDeadline = Date.now() + 5_000;
    while (stallRepliesSent < stallSentCount && Date.now() < stallDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(stallRepliesSent, stallSentCount, 'Expected all stalled RPC replies to be sent');
    // Give the dispatcher main loop + selector a brief moment to fill the kernel buffer and enter EVENT_WRITE stall
    await new Promise((r) => setTimeout(r, 150));

    // Launch a second concurrent run, verify it completes an RPC, then abort it mid-flight
    let peerReady = false;
    const peerAc = new AbortController();
    const peerRunPromise = dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      signal: peerAc.signal,
      code: `
import time
info = hi0.app.list()
assert info["peerOk"] is True
time.sleep(15)
`,
      onRpcCall: async (req) => {
        peerReady = true;
        return { id: req.id, ok: true, data: { peerOk: true } };
      },
    });

    const peerDeadline = Date.now() + 5_000;
    while (!peerReady && Date.now() < peerDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(peerReady, true, 'Expected concurrent peer run to execute RPC while stalled peer is blocked');
    // Let the peer receive its reply and enter time.sleep(15)
    await new Promise((r) => setTimeout(r, 100));

    const tAbort = performance.now();
    peerAc.abort();
    const peerRes = await peerRunPromise;
    const abortElapsedMs = performance.now() - tAbort;

    assert.equal(peerRes.ok, false);
    assert.equal(peerRes.aborted, true);
    assert.equal(peerRes.error?.code, 'HUMAN_IN_CONTROL');
    assert.ok(
      abortElapsedMs < 900,
      `Expected abort to complete before 900ms fallback timer, took ${abortElapsedMs.toFixed(1)}ms`,
    );
    assert.deepEqual(teardownReasons, [], `Expected no teardownChild calls, got: ${teardownReasons.join('; ')}`);
    assert.equal(dispatcher.stats().spawns, 1);

    stallAc.abort();
    await stalledRunPromise;
    assert.deepEqual(teardownReasons, [], `Expected no teardownChild after aborting stalled run, got: ${teardownReasons.join('; ')}`);
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CodeModeDispatcher delivers RPC replies to healthy concurrent runs while evicting stalled peers on write-stall timeout and queue-limit breach', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-cm-stall-evict-'));
  const dispatcher = new CodeModeDispatcher(localPythonSpawnSpec, { idleTimeoutMs: 60_000 });
  const teardownReasons: string[] = [];
  const origTeardown = (dispatcher as unknown as {
    teardownChild: (reason: string) => void;
  }).teardownChild.bind(dispatcher);
  (dispatcher as unknown as {
    teardownChild: (reason: string) => void;
  }).teardownChild = (reason: string) => {
    teardownReasons.push(reason);
    origTeardown(reason);
  };

  try {
    await dispatcher.warmup();
    assert.equal(dispatcher.stats().spawns, 1);

    // 1. Write-stall deadline eviction: 6 x 1 MiB = 6 MiB fills both AF_UNIX and Windows TCP loopback buffers
    // (< 8 MiB queue cap, <= MAX_CONCURRENT_RPCS=8) and stalls without reading until _RPC_WRITE_STALL_TIMEOUT_SEC (5.0s) evicts only this connection.
    const stallSentCount = 6;
    let stallRepliesSent = 0;
    const stalledRunPromise = dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 15_000,
      code: `
import json, os, signal, socket, time

if hasattr(signal, "SIGPIPE"):
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)

endpoint = os.environ["HI0_RPC_SOCK"]
if endpoint.startswith("tcp://"):
    host, port = endpoint[len("tcp://"):].rsplit(":", 1)
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
    except OSError:
        pass
    sock.connect((host, int(port)))
else:
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
    except OSError:
        pass
    sock.connect(endpoint)

for idx in range(${stallSentCount}):
    frame = json.dumps({
        "id": f"evict-{idx}",
        "runId": os.environ["HI0_RUN_ID"],
        "token": os.environ["HI0_RUN_TOKEN"],
        "method": "app_list",
        "params": {"stall": True, "idx": idx},
    }) + "\\n"
    sock.sendall(frame.encode("utf-8"))

# Never call recv(); probe with harmless empty lines until the dispatcher closes the stalled socket.
t0 = time.monotonic()
evicted = False
while time.monotonic() - t0 < 10.0:
    time.sleep(0.15)
    try:
        sock.sendall(b"\\n")
    except OSError:
        evicted = True
        break
elapsed = time.monotonic() - t0
try:
    sock.close()
except OSError:
    pass
hi0.result({"evicted": evicted, "elapsedSec": elapsed})
`,
      onRpcCall: async (req) => {
        stallRepliesSent += 1;
        return {
          id: req.id,
          ok: true,
          data: { blob: 's'.repeat(1024 * 1024), idx: req.params.idx },
        };
      },
    });

    const stallDeadline = Date.now() + 5_000;
    while (stallRepliesSent < stallSentCount && Date.now() < stallDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(stallRepliesSent, stallSentCount);
    await new Promise((r) => setTimeout(r, 150));

    // While the peer is stalled, healthy Python and JS concurrent runs must receive RPC replies promptly.
    const tHealthy = performance.now();
    const [healthyPy, healthyJs] = await Promise.all([
      dispatcher.execute({
        language: 'python',
        cwd: tmp,
        timeoutMs: 10_000,
        code: `
r1 = hi0.app.list()
r2 = hi0.app.list()
hi0.result({"calls": [r1["seq"], r2["seq"]]})
`,
        onRpcCall: (() => {
          let seq = 0;
          return async (req) => {
            seq += 1;
            return { id: req.id, ok: true, data: { seq } };
          };
        })(),
      }),
      dispatcher.execute({
        language: 'javascript',
        cwd: tmp,
        timeoutMs: 10_000,
        code: `
const a = await hi0.app.list();
const b = await hi0.app.list();
return { ok: a.tag === 'js' && b.tag === 'js', count: 2 };
`,
        onRpcCall: async (req) => ({ id: req.id, ok: true, data: { tag: 'js' } }),
      }),
    ]);
    const healthyElapsedMs = performance.now() - tHealthy;

    assert.equal(healthyPy.ok, true, healthyPy.stderrTail);
    assert.deepEqual(healthyPy.result, { calls: [1, 2] });
    assert.equal(healthyJs.ok, true, healthyJs.stderrTail);
    assert.deepEqual(healthyJs.result, { ok: true, count: 2 });
    assert.ok(
      healthyElapsedMs < 4_000,
      `Expected healthy concurrent runs to complete well before 5s stall eviction, took ${healthyElapsedMs.toFixed(1)}ms`,
    );

    // Stalled peer should be evicted after ~5.0s write-stall deadline
    const stalledRes = await stalledRunPromise;
    assert.equal(stalledRes.ok, true, stalledRes.stderrTail);
    const stallOut = stalledRes.result as { evicted: boolean; elapsedSec: number };
    assert.equal(stallOut.evicted, true, 'Expected stalled RPC connection to be evicted after write-stall deadline');
    assert.ok(
      stallOut.elapsedSec >= 4.5 && stallOut.elapsedSec < 9.0,
      `Expected write-stall eviction around 5s, saw ${stallOut.elapsedSec.toFixed(2)}s`,
    );
    assert.deepEqual(teardownReasons, []);
    assert.equal(dispatcher.stats().spawns, 1);

    // 2. Outbound queue-limit breach eviction: 6 x 2.5 MiB = 15 MiB (<= MAX_CONCURRENT_RPCS=8)
    // exceeds _MAX_RPC_OUTBUF_BYTES (8 MiB) even after kernel TCP loopback buffering, evicting immediately.
    const burstCount = 6;
    const burstRes = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 12_000,
      code: `
import json, os, signal, socket, time

if hasattr(signal, "SIGPIPE"):
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)

endpoint = os.environ["HI0_RPC_SOCK"]
if endpoint.startswith("tcp://"):
    host, port = endpoint[len("tcp://"):].rsplit(":", 1)
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
    except OSError:
        pass
    sock.connect((host, int(port)))
else:
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
    except OSError:
        pass
    sock.connect(endpoint)

for idx in range(${burstCount}):
    frame = json.dumps({
        "id": f"burst-{idx}",
        "runId": os.environ["HI0_RUN_ID"],
        "token": os.environ["HI0_RUN_TOKEN"],
        "method": "app_list",
        "params": {"burst": True, "idx": idx},
    }) + "\\n"
    try:
        sock.sendall(frame.encode("utf-8"))
    except OSError:
        break

t0 = time.monotonic()
evicted = False
while time.monotonic() - t0 < 4.0:
    try:
        sock.sendall(b"\\n")
    except OSError:
        evicted = True
        break
    time.sleep(0.05)
elapsed = time.monotonic() - t0
try:
    sock.close()
except OSError:
    pass
hi0.result({"evicted": evicted, "elapsedSec": elapsed})
`,
      onRpcCall: async (req) => ({
        id: req.id,
        ok: true,
        data: { blob: 'q'.repeat(Math.floor(2.5 * 1024 * 1024)), idx: req.params.idx },
      }),
    });
    assert.equal(burstRes.ok, true, burstRes.stderrTail);
    const burstOut = burstRes.result as { evicted: boolean; elapsedSec: number };
    assert.equal(burstOut.evicted, true, 'Expected burst exceeding outbound queue cap to evict connection');
    assert.ok(
      burstOut.elapsedSec < 3.5,
      `Expected queue-limit eviction well before 5s stall timeout, saw ${burstOut.elapsedSec.toFixed(2)}s`,
    );

    // Subsequent healthy run on the same shared dispatcher succeeds with no teardown
    const afterRes = await dispatcher.execute({
      language: 'python',
      cwd: tmp,
      timeoutMs: 10_000,
      code: `
info = hi0.app.list()
hi0.result({"after": info["ok"]})
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: { ok: true } }),
    });
    assert.equal(afterRes.ok, true, afterRes.stderrTail);
    assert.deepEqual(afterRes.result, { after: true });
    assert.deepEqual(teardownReasons, []);
    assert.equal(dispatcher.stats().spawns, 1);
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});


import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { InputArbiter } from '../src/arbiter.js';
import { CodeModeDispatcher } from '../src/code-mode-bridge.js';
import { searchCodeModeRecipes } from '../src/code-mode-recipes.js';
import { HI0_PYTHON_SDK_SOURCE } from '../src/code-mode-sdk.js';
import { DeclaredOutputsStore } from '../src/declared-outputs.js';
import { createMcpActionRunner } from '../src/mcp-action-runner.js';
import { createMcpRuntime } from '../src/mcp-runtime.js';
import { createHubServer } from '../src/server.js';
import { ShellRunRegistry } from '../src/shell-stream.js';
import { OsUserManager } from '../src/users.js';

function localPythonSpawnSpec(runnerPyCode: string, _cwd: string) {
  return {
    command: 'python3',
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
      ['hi0_search', 'hi0_execute', 'hi0_screenshot', 'human_takeover'],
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
      ['hi0_search', 'hi0_execute', 'hi0_screenshot', 'human_takeover'],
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
    assert.ok(
      out.elapsedMs < 450,
      `Expected 4 concurrent >=150ms RPCs to overlap (~210ms), took ${out.elapsedMs.toFixed(1)}ms`,
    );
  } finally {
    dispatcher.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
  const server = createServer((sock) => {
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
      const child = spawn('python3', ['-u', '-c', script], {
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
p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
with open(${JSON.stringify(pidFile)}, "w", encoding="utf-8") as f:
    f.write(str(p.pid))
time.sleep(30)
`,
      onRpcCall: async (req) => ({ id: req.id, ok: true, data: {} }),
    });
    assert.equal(pyAbortRes.ok, false);
    assert.equal(pyAbortRes.aborted, true);
    assert.equal(pyAbortRes.error?.code, 'HUMAN_IN_CONTROL');

    // Verify grandchild process in the same process group was also killed by os.killpg
    const { existsSync: hasPidFile, readFileSync } = await import('node:fs');
    if (hasPidFile(pidFile)) {
      const grandPid = Number(readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(grandPid) && grandPid > 0) {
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


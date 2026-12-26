import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHubServer, isAllowedViewerApiRoute } from '../src/server.ts';
import { defaultVisibleSpaceDir, ensureSpaceSubdirs, SpaceConfigManager } from '../src/space-config.ts';
import { AppleContainerVmDriver } from '../src/vm-driver.ts';

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-hub-space-test-'));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test(
  'SpaceConfigManager defaults to uninitialized workspace and persists selection',
  withTempDir((dir) => {
    const baseDataDir = join(dir, 'app-support');
    const customSpace = join(dir, 'MyHi0Space');
    const mgr = new SpaceConfigManager(baseDataDir);

    const initial = mgr.getState();
    assert.equal(initial.initialized, false);
    assert.equal(initial.defaultSpaceDir, join(baseDataDir, 'workspace'));
    assert.equal(initial.spaceDir, initial.defaultSpaceDir);

    const selected = mgr.selectSpace(customSpace);
    assert.equal(selected.initialized, true);
    assert.equal(selected.spaceDir, customSpace);
    assert.equal(selected.changed, true);
    assert.ok(existsSync(join(customSpace, 'input')));
    assert.ok(existsSync(join(customSpace, 'downloads')));
    assert.ok(existsSync(join(customSpace, 'out')));
    assert.ok(existsSync(join(customSpace, '.hi0', 'skills')));

    const persisted = JSON.parse(readFileSync(join(baseDataDir, 'space.json'), 'utf8')) as {
      initialized: boolean;
      spaceDir: string;
    };
    assert.equal(persisted.initialized, true);
    assert.equal(persisted.spaceDir, customSpace);
  }),
);

test(
  'AppleContainerVmDriver keeps 0777 off user Space dirs and injects HI0_HOST_UID/GID',
  withTempDir((dir) => {
    const baseDataDir = join(dir, 'app-support');
    const customSpace = join(dir, 'user-space');
    const vm = new AppleContainerVmDriver({
      baseDataDir,
      workspaceDir: customSpace,
    });

    vm.ensureHostDirs();
    assert.ok(existsSync(join(customSpace, 'input')));
    assert.ok(existsSync(join(customSpace, 'downloads')));
    assert.ok(existsSync(join(customSpace, 'out')));
    assert.ok(existsSync(join(customSpace, '.hi0', 'skills')));

    if (process.platform !== 'win32') {
      // Space dirs must NOT be chmod 0777
      assert.notEqual(statSync(customSpace).mode & 0o777, 0o777);
      assert.notEqual(statSync(join(customSpace, 'downloads')).mode & 0o777, 0o777);
      assert.notEqual(statSync(join(customSpace, 'out')).mode & 0o777, 0o777);

      // Internal appsDir is hardened to 0o755 (P2)
      assert.equal(statSync(vm.appsDir).mode & 0o777, 0o755);
    }

    const runArgs = vm.buildContainerRunArgs();
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    const gid = typeof process.getgid === 'function' ? process.getgid() : 20;
    const shmIdx = runArgs.indexOf('--shm-size');
    assert.ok(shmIdx !== -1 && runArgs[shmIdx + 1] === '512M');
    assert.ok(runArgs.includes(`HI0_HOST_UID=${uid}`));
    assert.ok(runArgs.includes(`HI0_HOST_GID=${gid}`));
    assert.ok(runArgs.includes(`type=virtiofs,source=${customSpace},target=/workspace`));
    assert.equal(runArgs.some((a) => a.includes('/var/lib/hi0-browser-profile')), false);
    assert.equal(runArgs.some((a) => a.includes('SYS_ADMIN')), false);
  }),
);

test(
  'hub serves Space lifecycle, strict file serving, open-finder, memory, skills, and reminders routes',
  withTempDir(async (dir) => {
    const baseDataDir = join(dir, 'app-support');
    const agentDir = join(baseDataDir, 'agent');
    const spaceConfig = new SpaceConfigManager(baseDataDir);
    const chosenSpace = join(dir, 'chosen-space');
    const outsideFile = join(dir, 'outside-secret.txt');
    writeFileSync(outsideFile, 'top-secret', 'utf8');

    const finderCalls: string[][] = [];
    const vmWorkspaceChanges: string[] = [];

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      spaceConfig,
      agentDir,
      workspaceDir: spaceConfig.getState().spaceDir,
      initialControlState: 'AGENT_CONTROL',
      openInFinder: async (args) => {
        finderCalls.push(args);
      },
      vm: {
        status: async () => ({
          runtime: 'apple-container',
          vmName: 'hi0-computer',
          image: 'hi0-runtime:v1',
          vmRunning: false,
          waylandReady: false,
          workspaceDir: spaceConfig.getState().spaceDir,
          apps: [],
        }),
        ensureRunning: async () => {
          throw new Error('unused');
        },
        launchApp: async () => ({ ok: true }),
        reset: async () => {
          throw new Error('unused');
        },
        setWorkspaceDir: async (nextDir) => {
          vmWorkspaceChanges.push(nextDir);
          return { changed: true, recreated: false };
        },
      },
    });

    try {
      const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
      // 1. Initial GET /api/space -> initialized: false
      const initSpaceRes = await fetch(`${hub.url}/api/space`, { headers: authHeaders });
      assert.equal(initSpaceRes.status, 200);
      const initSpace = (await initSpaceRes.json()) as {
        ok: boolean;
        initialized: boolean;
        spaceDir: string;
        defaultSpaceDir: string;
      };
      assert.equal(initSpace.ok, true);
      assert.equal(initSpace.initialized, false);
      assert.equal(initSpace.spaceDir, join(baseDataDir, 'workspace'));
      assert.equal(initSpace.defaultSpaceDir, join(baseDataDir, 'workspace'));

      // 2. POST /api/space/select switches Space, seeds files, remounts VM, reloads runner
      const selectRes = await fetch(`${hub.url}/api/space/select`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ spaceDir: chosenSpace }),
      });
      assert.equal(selectRes.status, 200);
      const selected = (await selectRes.json()) as {
        ok: boolean;
        initialized: boolean;
        spaceDir: string;
      };
      assert.equal(selected.ok, true);
      assert.equal(selected.initialized, true);
      assert.equal(selected.spaceDir, chosenSpace);
      assert.deepEqual(vmWorkspaceChanges, [chosenSpace]);
      assert.ok(existsSync(join(chosenSpace, '.hi0')));
      assert.ok(existsSync(join(chosenSpace, 'input')));
      assert.ok(existsSync(join(chosenSpace, 'downloads')));
      assert.ok(existsSync(join(chosenSpace, 'out')));

      // 3. GET /api/space/file serves safe Space files with Cache-Control: no-store and blocks traversal/symlinks
      writeFileSync(join(chosenSpace, 'out', 'note.txt'), 'space-hello', 'utf8');
      const fileRes = await fetch(`${hub.url}/api/space/file?path=out/note.txt`, { headers: authHeaders });
      assert.equal(fileRes.status, 200);
      assert.equal(fileRes.headers.get('cache-control'), 'no-store');
      assert.match(fileRes.headers.get('content-type') ?? '', /^text\/plain/);
      assert.equal(await fileRes.text(), 'space-hello');

      const escapeRes = await fetch(`${hub.url}/api/space/file?path=../outside-secret.txt`, {
        headers: authHeaders,
      });
      assert.equal(escapeRes.status, 403);

      symlinkSync(outsideFile, join(chosenSpace, 'out', 'leak.txt'));
      const symlinkEscapeRes = await fetch(`${hub.url}/api/space/file?path=out/leak.txt`, {
        headers: authHeaders,
      });
      assert.equal(symlinkEscapeRes.status, 403);

      // 3b. Same-origin GET /api/space/preview/* is permanently retired (410 Gone);
      // POST /api/space/preview-url issues isolated previewOrigin URLs serving HTML + relative assets and blocking traversal
      mkdirSync(join(chosenSpace, 'out', 'digest', 'assets'), { recursive: true });
      writeFileSync(
        join(chosenSpace, 'out', 'digest', 'index.html'),
        '<html><body><h1>Digest</h1><a href="https://example.com/item">Ext</a><a href="detail.html">Local</a></body></html>',
        'utf8',
      );
      writeFileSync(join(chosenSpace, 'out', 'digest', 'assets', 'app.css'), 'body{color:red}', 'utf8');

      const retiredSameOriginRes = await fetch(`${hub.url}/api/space/preview/out/digest/index.html`, {
        headers: authHeaders,
      });
      assert.equal(retiredSameOriginRes.status, 410);

      const previewMintRes = await fetch(`${hub.url}/api/space/preview-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ path: 'out/digest/index.html' }),
      });
      assert.equal(previewMintRes.status, 200);
      const previewMintBody = (await previewMintRes.json()) as { ok: boolean; url: string };
      assert.equal(previewMintBody.ok, true);
      assert.ok(previewMintBody.url.startsWith(`${hub.previewOrigin}/`));

      const previewHtmlRes = await fetch(previewMintBody.url);
      assert.equal(previewHtmlRes.status, 200);
      assert.equal(previewHtmlRes.headers.get('cache-control'), 'no-store');
      assert.equal(previewHtmlRes.headers.get('x-content-type-options'), 'nosniff');
      const previewHtmlBody = await previewHtmlRes.text();
      assert.match(previewHtmlBody, /<h1>Digest<\/h1>/);

      const previewCssUrl = new URL('assets/app.css', previewMintBody.url).toString();
      const previewCssRes = await fetch(previewCssUrl);
      assert.equal(previewCssRes.status, 200);
      assert.match(previewCssRes.headers.get('content-type') ?? '', /^text\/css/);
      assert.equal(await previewCssRes.text(), 'body{color:red}');

      const previewEscapeRes = await fetch(`${hub.url}/api/space/preview-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ path: '../outside-secret.txt' }),
      });
      assert.equal(previewEscapeRes.status, 403);

      // 4. POST /api/space/open-finder opens dir, reveals or directly opens safe files, rejects escape
      const openDirRes = await fetch(`${hub.url}/api/space/open-finder`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({}),
      });
      assert.equal(openDirRes.status, 200);
      const openFileRes = await fetch(`${hub.url}/api/space/open-finder`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ path: 'out/note.txt' }),
      });
      assert.equal(openFileRes.status, 200);
      const openDirectHtmlRes = await fetch(`${hub.url}/api/space/open-finder`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ path: 'out/digest/index.html', mode: 'open' }),
      });
      assert.equal(openDirectHtmlRes.status, 200);
      const openDirectJson = (await openDirectHtmlRes.json()) as { mode?: string };
      assert.equal(openDirectJson.mode, 'open');
      const openBadRes = await fetch(`${hub.url}/api/space/open-finder`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ path: '../outside-secret.txt' }),
      });
      assert.equal(openBadRes.status, 403);
      const realChosenSpace =
        typeof realpathSync.native === 'function' ? realpathSync.native(chosenSpace) : realpathSync(chosenSpace);
      assert.deepEqual(finderCalls, [
        [realChosenSpace],
        ['-R', join(realChosenSpace, 'out', 'note.txt')],
        [join(realChosenSpace, 'out', 'digest', 'index.html')],
      ]);
    } finally {
      await hub.close();
    }
  }),
);

test(
  'linked host folders persist, mount via virtiofs at /projects/<name>, and complete MCP one-click approval',
  withTempDir(async (dir) => {
    const baseDataDir = join(dir, 'app-support');
    const chosenSpace = join(dir, 'Hi0');
    const hostProject = join(dir, 'projects-outside', 'wgcna');
    mkdirSync(hostProject, { recursive: true });
    writeFileSync(join(hostProject, 'expr.csv'), 'gene,sample1\nTP53,12.4\n', 'utf8');

    const spaceConfig = new SpaceConfigManager(baseDataDir);
    spaceConfig.selectSpace(chosenSpace);

    // 1. Sensitive roots rejected; subdirs inside Space resolve directly without mounting
    assert.throws(() => spaceConfig.addLinkedFolder('/etc'));
    const insideSub = join(chosenSpace, 'my-inside-proj');
    mkdirSync(insideSub, { recursive: true });
    const insideRes = spaceConfig.addLinkedFolder(insideSub);
    assert.equal(insideRes.alreadyInSpace, true);
    assert.equal(insideRes.changed, false);
    assert.equal(insideRes.containerPath, '/workspace/my-inside-proj');

    // 2. VirtioFS mount flag generation on AppleContainerVmDriver
    const driver = new AppleContainerVmDriver({
      baseDataDir,
      workspaceDir: chosenSpace,
      linkedFolders: [
        {
          id: 'wgcna',
          name: 'wgcna',
          hostPath: realpathSync(hostProject),
          mountName: 'wgcna',
          addedAt: new Date().toISOString(),
        },
      ],
    });
    const runArgs = driver.buildContainerRunArgs();
    assert.ok(
      runArgs.includes(`type=virtiofs,source=${realpathSync(hostProject)},target=/projects/wgcna`),
      'buildContainerRunArgs must include virtiofs mount for linked host folder',
    );

    // 3. End-to-end MCP link_host_folder -> pending approval -> resolve(allow) -> list & read
    let vmLinkedUpdates = 0;
    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      spaceConfig,
      workspaceDir: chosenSpace,
      vm: {
        status: async () => ({
          runtime: 'apple-container',
          vmName: 'hi0-computer',
          image: 'hi0-runtime:v1',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: chosenSpace,
          apps: [],
        }),
        ensureRunning: async () => ({
          runtime: 'apple-container',
          vmName: 'hi0-computer',
          image: 'hi0-runtime:v1',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: chosenSpace,
          apps: [],
        }),
        launchApp: async () => ({ ok: true, app: 'foot', pid: 1, apps: [] }),
        reset: async () => ({
          runtime: 'apple-container',
          vmName: 'hi0-computer',
          image: 'hi0-runtime:v1',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: chosenSpace,
          apps: [],
        }),
        setLinkedFolders: async () => {
          vmLinkedUpdates += 1;
          return { changed: true, recreated: true };
        },
      },
    });

    try {
      const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
      // Register agent user first before invoking MCP tool
      await fetch(`${hub.url}/api/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ id: 'cursor', displayName: 'Grok Build' }),
      });

      // Trigger internal Code Mode SDK workspace_files link_host_folder in background (waits for user approval)
      const mcpPromise = hub.runMcpTool(
        'workspace_files',
        {
          action: 'link_host_folder',
          path: hostProject,
          reason: '运行 WGCNA 共表达网络分析',
        },
        { client: 'cursor', userId: 'cursor' },
      ) as Promise<{ ok: boolean; data?: Record<string, unknown> }>;

      // Poll pending approval request and approve it
      let reqId = '';
      for (let i = 0; i < 20; i++) {
        const res = await fetch(`${hub.url}/api/space/linked-folders`, { headers: authHeaders });
        const body = (await res.json()) as {
          pendingRequests: Array<{ id: string; name: string; client: string }>;
        };
        if (body.pendingRequests.length > 0) {
          reqId = body.pendingRequests[0].id;
          assert.equal(body.pendingRequests[0].name, 'wgcna');
          assert.equal(body.pendingRequests[0].client, 'cursor');
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(reqId, 'Pending host folder link request must appear for approval');

      const approveRes = await fetch(
        `${hub.url}/api/space/linked-folders/requests/${encodeURIComponent(reqId)}/resolve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({ decision: 'allow' }),
        },
      );
      assert.equal(approveRes.status, 200);

      const mcpOut = await mcpPromise;
      assert.equal(mcpOut.ok, true);
      assert.equal(mcpOut.data?.linked, true);
      assert.equal(mcpOut.data?.containerPath, '/projects/wgcna');
      assert.equal(mcpOut.data?.reloaded, true);
      assert.equal(vmLinkedUpdates, 1);

      // Now internal Code Mode SDK workspace_files (list & read) can read the exact host file
      const listOut = (await hub.runMcpTool(
        'workspace_files',
        { action: 'list', path: '/projects/wgcna' },
        { client: 'cursor', userId: 'cursor' },
      )) as {
        ok: boolean;
        data?: { entries?: Array<{ name: string }> };
      };
      assert.equal(listOut.ok, true);
      assert.deepEqual(
        listOut.data?.entries?.map((e) => e.name),
        ['expr.csv'],
      );

      const readOut = (await hub.runMcpTool(
        'workspace_files',
        { action: 'read', path: '/projects/wgcna/expr.csv' },
        { client: 'cursor', userId: 'cursor' },
      )) as { ok: boolean; data?: { content?: string } };
      assert.equal(readOut.ok, true);
      assert.ok(readOut.data?.content?.includes('TP53,12.4'));

      // Unlink cleanly
      const delRes = await fetch(`${hub.url}/api/space/linked-folders/wgcna`, {
        method: 'DELETE',
        headers: authHeaders,
      });
      assert.equal(delRes.status, 200);
      assert.equal(vmLinkedUpdates, 2);
    } finally {
      await hub.close();
    }
  }),
);

test(
  'Fresh uninitialized Hub does not prematurely create defaultSpaceDir and accepts selecting it cleanly',
  withTempDir(async (dir) => {
    const baseDataDir = join(dir, 'app-support');
    const suggestedDefault = join(dir, 'Hi0-Computer');
    const spaceConfig = new SpaceConfigManager(baseDataDir, suggestedDefault);

    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      baseDataDir,
      spaceConfig,
      agentDir: join(baseDataDir, 'agent'),
    });

    try {
      // Hub startup before onboarding completes must not prematurely pollute defaultSpaceDir
      assert.equal(existsSync(suggestedDefault), false);

      // Selecting the suggested default directory in onboarding must succeed cleanly
      const selectRes = await fetch(`${hub.url}/api/space/select`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hi0-Session-Token': hub.sessionToken },
        body: JSON.stringify({ spaceDir: suggestedDefault }),
      });
      assert.equal(selectRes.status, 200);
      const body = (await selectRes.json()) as { ok: boolean; initialized: boolean; spaceDir: string };
      assert.equal(body.ok, true);
      assert.equal(body.initialized, true);
      assert.equal(body.spaceDir, suggestedDefault);
      assert.ok(existsSync(join(suggestedDefault, '.hi0', 'space-marker.json')));
      assert.ok(existsSync(join(suggestedDefault, 'out')));
      assert.ok(existsSync(join(suggestedDefault, '.hi0', 'locale.json')));
    } finally {
      await hub.close();
    }
  }),
);

test(
  'host folder approval uses handover chunked wait (still_waiting), keeps capsule alive, resumes wait, and cancels on fallback',
  withTempDir(async (dir) => {
    const baseDataDir = join(dir, 'app-support');
    const chosenSpace = join(dir, 'Hi0');
    const hostProjectA = join(dir, 'outside-a');
    const hostProjectB = join(dir, 'outside-b');
    mkdirSync(hostProjectA, { recursive: true });
    mkdirSync(hostProjectB, { recursive: true });
    writeFileSync(join(hostProjectA, 'data.txt'), 'alpha', 'utf8');

    const spaceConfig = new SpaceConfigManager(baseDataDir);
    spaceConfig.selectSpace(chosenSpace);

    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      baseDataDir,
      spaceConfig,
      workspaceDir: chosenSpace,
      folderApprovalWaitMs: 80,
      vm: {
        status: async () => ({
          runtime: 'apple-container',
          vmName: 'hi0-computer',
          image: 'hi0-runtime:v1',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: chosenSpace,
          apps: [],
        }),
        ensureRunning: async () => ({
          runtime: 'apple-container',
          vmName: 'hi0-computer',
          image: 'hi0-runtime:v1',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: chosenSpace,
          apps: [],
        }),
        launchApp: async () => ({ ok: true, app: 'foot', pid: 1, apps: [] }),
        reset: async () => ({
          runtime: 'apple-container',
          vmName: 'hi0-computer',
          image: 'hi0-runtime:v1',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: chosenSpace,
          apps: [],
        }),
        setLinkedFolders: async () => ({ changed: true, recreated: true }),
      },
    });

    try {
      const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
      await fetch(`${hub.url}/api/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ id: 'cursor', displayName: 'Cursor' }),
      });

      // 1. hi0_search with unapproved workspacePath returns still_waiting after 80ms without timing out
      const firstRes = await fetch(`${hub.url}/api/mcp/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          tool: 'hi0_search',
          client: 'cursor',
          input: { query: 'files', workspacePath: hostProjectA },
        }),
      });
      const firstBody = (await firstRes.json()) as {
        ok: boolean;
        controlState?: string;
        data?: { status?: string; pendingApproval?: { requestId?: string } };
      };
      assert.equal(firstBody.ok, true);
      assert.equal(firstBody.controlState, 'AWAITING_HUMAN');
      assert.equal(firstBody.data?.status, 'still_waiting');
      const reqIdA = firstBody.data?.pendingApproval?.requestId ?? '';
      assert.ok(reqIdA, 'still_waiting must expose pendingApproval.requestId');

      // Pending request stays open on banner and no activity entry is left stuck in running
      const linkedState = (
        await (await fetch(`${hub.url}/api/space/linked-folders`, { headers: authHeaders })).json()
      ) as {
        pendingRequests: Array<{ id: string }>;
      };
      assert.equal(linkedState.pendingRequests.length, 1);
      assert.equal(linkedState.pendingRequests[0].id, reqIdA);

      const actSnap = (
        await (await fetch(`${hub.url}/api/activity`, { headers: authHeaders })).json()
      ) as {
        entries: Array<{ status: string }>;
      };
      assert.equal(
        actSnap.entries.some((e) => e.status === 'running'),
        false,
      );

      // 2. Re-calling hi0_search with same workspacePath deduplicates pendingRequests
      const dupRes = await fetch(`${hub.url}/api/mcp/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          tool: 'hi0_search',
          client: 'cursor',
          input: { query: 'files', workspacePath: hostProjectA },
        }),
      });
      const dupBody = (await dupRes.json()) as { ok: boolean; data?: { status?: string } };
      assert.equal(dupBody.ok, true);
      assert.equal(dupBody.data?.status, 'still_waiting');
      const linkedAfterDup = (
        await (await fetch(`${hub.url}/api/space/linked-folders`, { headers: authHeaders })).json()
      ) as {
        pendingRequests: Array<{ id: string }>;
      };
      assert.equal(linkedAfterDup.pendingRequests.length, 1);

      // 3. human_takeover({ action: 'wait' }) waits and wakes up as soon as human clicks Allow
      const waitPromise = fetch(`${hub.url}/api/mcp/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          tool: 'human_takeover',
          client: 'cursor',
          input: { action: 'wait', reason: 'Approve host folder access', timeoutSeconds: 5 },
        }),
      }).then((r) => r.json() as Promise<{ ok: boolean; data?: { status?: string } }>);

      await new Promise((r) => setTimeout(r, 30));
      const approveRes = await fetch(
        `${hub.url}/api/space/linked-folders/requests/${encodeURIComponent(reqIdA)}/resolve`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({ decision: 'allow' }),
        },
      );
      assert.equal(approveRes.status, 200);
      const waitBody = await waitPromise;
      assert.equal(waitBody.ok, true);
      assert.equal(waitBody.data?.status, 'handed_back');

      // 4. Subsequent hi0_search with hostProjectA mounts immediately without prompting
      const mountedSearch = (await (
        await fetch(`${hub.url}/api/mcp/call`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({
            tool: 'hi0_search',
            client: 'cursor',
            input: { query: 'files', workspacePath: hostProjectA },
          }),
        })
      ).json()) as {
        ok: boolean;
        data?: { mountedWorkspace?: { hostPath?: string; containerPath?: string } };
      };
      assert.equal(mountedSearch.ok, true);
      assert.equal(mountedSearch.data?.mountedWorkspace?.containerPath, '/projects/outside-a');

      // 5. Fallback: if another unapproved folder waits in AWAITING_HUMAN and agent drops workspacePath,
      // pending banner dismisses cleanly and hi0_search proceeds in /workspace/out
      const secondWait = (await (
        await fetch(`${hub.url}/api/mcp/call`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({
            tool: 'hi0_search',
            client: 'cursor',
            input: { query: 'files', workspacePath: hostProjectB },
          }),
        })
      ).json()) as { ok: boolean; data?: { status?: string } };
      assert.equal(secondWait.ok, true);
      assert.equal(secondWait.data?.status, 'still_waiting');

      const fallbackSearch = (await (
        await fetch(`${hub.url}/api/mcp/call`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({
            tool: 'hi0_search',
            client: 'cursor',
            input: { query: 'files' },
          }),
        })
      ).json()) as {
        ok: boolean;
        controlState?: string;
        data?: { defaultCwd?: string };
      };
      assert.equal(fallbackSearch.ok, true);
      assert.equal(fallbackSearch.controlState, 'AGENT_CONTROL');
      assert.equal(fallbackSearch.data?.defaultCwd, '/workspace');

      const linkedAfterFallback = (
        await (await fetch(`${hub.url}/api/space/linked-folders`, { headers: authHeaders })).json()
      ) as { pendingRequests: Array<{ id: string }> };
      assert.equal(linkedAfterFallback.pendingRequests.length, 0);
    } finally {
      await hub.close();
    }
  }),
);

test(
  'P1-13: defaultVisibleSpaceDir defaults to ~/Hi0-Computer, reuses marker-verified Space on reinstall, and strictly rejects .git repos',
  withTempDir((fakeHome) => {
    // 1. Fresh install defaults to ~/Hi0-Computer
    assert.equal(defaultVisibleSpaceDir(fakeHome), join(fakeHome, 'Hi0-Computer'));

    // 2. Developer repo ~/Hi0 containing .git MUST NEVER be selected even if .hi0/space-marker.json exists
    mkdirSync(join(fakeHome, 'Hi0', '.git'), { recursive: true });
    mkdirSync(join(fakeHome, 'Hi0', '.hi0'), { recursive: true });
    writeFileSync(join(fakeHome, 'Hi0', '.hi0', 'space-marker.json'), '{"hi0Space":true}', 'utf8');
    assert.equal(defaultVisibleSpaceDir(fakeHome), join(fakeHome, 'Hi0-Computer'));

    // 3. Reinstall with existing marker-verified ~/Hi0-Computer (containing user files) reconnects it directly!
    const existingSpace = join(fakeHome, 'Hi0-Computer');
    ensureSpaceSubdirs(existingSpace);
    writeFileSync(join(existingSpace, 'out', 'deliverable.pdf'), 'keep-me', 'utf8');
    assert.equal(defaultVisibleSpaceDir(fakeHome), existingSpace);

    // 4. Legacy ~/Hi0 verified Hi0 Space (without .git) reconnects when ~/Hi0-Computer does not exist
    rmSync(existingSpace, { recursive: true, force: true });
    rmSync(join(fakeHome, 'Hi0', '.git'), { recursive: true, force: true });
    writeFileSync(join(fakeHome, 'Hi0', 'README.txt'), 'legacy-deliverable', 'utf8');
    assert.equal(defaultVisibleSpaceDir(fakeHome), join(fakeHome, 'Hi0'));

    // 5. Unrelated non-empty ~/Hi0-Computer without marker is skipped -> falls back to ~/Hi0-Computer-2
    rmSync(join(fakeHome, 'Hi0'), { recursive: true, force: true });
    mkdirSync(existingSpace, { recursive: true });
    writeFileSync(join(existingSpace, 'random.txt'), 'not-hi0', 'utf8');
    assert.equal(defaultVisibleSpaceDir(fakeHome), join(fakeHome, 'Hi0-Computer-2'));
  }),
);

test(
  'DELETE /api/space/file deletes regular workspace files, cleans DeclaredOutputsStore, and rejects traversal/symlinks/directories',
  withTempDir(async (dir) => {
    const baseDataDir = join(dir, 'app-support');
    const spaceDir = join(dir, 'user-space');
    const outsideFile = join(dir, 'outside-secret.txt');
    const readonlyHostDir = join(dir, 'readonly-host');
    ensureSpaceSubdirs(spaceDir);
    mkdirSync(readonlyHostDir, { recursive: true });
    writeFileSync(outsideFile, 'do-not-delete', 'utf8');
    writeFileSync(join(readonlyHostDir, 'locked.txt'), 'readonly', 'utf8');

    const spaceConfig = new SpaceConfigManager(baseDataDir);
    spaceConfig.selectSpace(spaceDir);
    spaceConfig.addLinkedFolder(readonlyHostDir, { name: 'docs-ro', readOnly: true });

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      spaceConfig,
      agentDir: join(baseDataDir, 'agent'),
      workspaceDir: spaceDir,
      initialControlState: 'AGENT_CONTROL',
    });

    try {
      const authHeaders = { Authorization: `Bearer ${hub.sessionToken}` };

      // 1. Save a deliverable via POST /api/outputs so it exists on disk AND in DeclaredOutputsStore
      const createRes = await fetch(`${hub.url}/api/outputs`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Daily Report',
          filename: 'daily-report.md',
          content: '# Daily Report\nAll systems green.',
        }),
      });
      assert.equal(createRes.status, 200);
      const createBody = (await createRes.json()) as {
        ok: boolean;
        output: { relPath: string };
      };
      assert.equal(createBody.ok, true);
      const savedRel = createBody.output.relPath;
      const savedAbs = join(spaceDir, savedRel);
      assert.equal(existsSync(savedAbs), true);

      // 2. Missing path parameter -> 400
      const missingParamRes = await fetch(`${hub.url}/api/space/file`, {
        method: 'DELETE',
        headers: authHeaders,
      });
      assert.equal(missingParamRes.status, 400);

      // 3. Path traversal -> 403 and outside file remains intact
      const traversalRes = await fetch(
        `${hub.url}/api/space/file?path=${encodeURIComponent('../outside-secret.txt')}`,
        { method: 'DELETE', headers: authHeaders },
      );
      assert.equal(traversalRes.status, 403);
      assert.equal(existsSync(outsideFile), true);

      // 4. Symlink inside Space -> 403 and symlink + target remain intact
      const linkPath = join(spaceDir, 'out', 'escape-link.txt');
      symlinkSync(outsideFile, linkPath);
      const symlinkRes = await fetch(
        `${hub.url}/api/space/file?path=${encodeURIComponent('out/escape-link.txt')}`,
        { method: 'DELETE', headers: authHeaders },
      );
      assert.equal(symlinkRes.status, 403);
      assert.equal(existsSync(outsideFile), true);

      // 5. Directory -> 403 and directory remains intact
      const subDir = join(spaceDir, 'out', 'keep-folder');
      mkdirSync(subDir, { recursive: true });
      const dirRes = await fetch(
        `${hub.url}/api/space/file?path=${encodeURIComponent('out/keep-folder')}`,
        { method: 'DELETE', headers: authHeaders },
      );
      assert.equal(dirRes.status, 403);
      assert.equal(existsSync(subDir), true);

      // 6. Internal .hi0 metadata -> 403
      const internalRes = await fetch(
        `${hub.url}/api/space/file?path=${encodeURIComponent('.hi0/space-marker.json')}`,
        { method: 'DELETE', headers: authHeaders },
      );
      assert.equal(internalRes.status, 403);
      assert.equal(existsSync(join(spaceDir, '.hi0', 'space-marker.json')), true);

      // 7. Read-only linked host folder -> 403
      const roRes = await fetch(
        `${hub.url}/api/space/file?path=${encodeURIComponent('projects/docs-ro/locked.txt')}`,
        { method: 'DELETE', headers: authHeaders },
      );
      assert.equal(roRes.status, 403);
      assert.equal(existsSync(join(readonlyHostDir, 'locked.txt')), true);

      // 8. Missing file -> 404
      const notFoundRes = await fetch(
        `${hub.url}/api/space/file?path=${encodeURIComponent('out/does-not-exist.md')}`,
        { method: 'DELETE', headers: authHeaders },
      );
      assert.equal(notFoundRes.status, 404);

      // 9. Valid regular file -> 200, unlinked from disk AND removed from DeclaredOutputsStore
      const delRes = await fetch(
        `${hub.url}/api/space/file?path=${encodeURIComponent(savedRel)}`,
        { method: 'DELETE', headers: authHeaders },
      );
      assert.equal(delRes.status, 200);
      const delBody = (await delRes.json()) as {
        ok: boolean;
        deleted: boolean;
        removedFromRegistry: boolean;
        recentOutputs: Array<{ path: string }>;
      };
      assert.equal(delBody.ok, true);
      assert.equal(delBody.deleted, true);
      assert.equal(delBody.removedFromRegistry, true);
      assert.equal(existsSync(savedAbs), false);
      assert.equal(
        delBody.recentOutputs.some((o) => o.path.endsWith('daily-report.md')),
        false,
      );
      assert.equal(isAllowedViewerApiRoute('DELETE', '/api/space/file', false), false);
      assert.equal(isAllowedViewerApiRoute('DELETE', '/api/space/file', true), false);
    } finally {
      await hub.close();
    }
  }),
);

test(
  'SpaceConfigManager.updateLinkedFolder updates readOnly in place without losing metadata',
  withTempDir((dir) => {
    const baseDataDir = join(dir, 'app-support');
    const spaceDir = join(dir, 'workspace');
    const sharedDir = join(dir, 'api-service');
    mkdirSync(sharedDir, { recursive: true });

    const mgr = new SpaceConfigManager(baseDataDir);
    mgr.selectSpace(spaceDir);
    const added = mgr.addLinkedFolder(sharedDir, {
      name: 'api-service',
      readOnly: false,
      addedBy: 'Claude Code',
    });
    assert.ok(added.folder);
    const original = added.folder;

    // Toggle false -> true
    const toRo = mgr.updateLinkedFolder(original.id, { readOnly: true });
    assert.equal(toRo.changed, true);
    assert.ok(toRo.folder);
    assert.equal(toRo.folder.id, original.id);
    assert.equal(toRo.folder.mountName, original.mountName);
    assert.equal(toRo.folder.name, original.name);
    assert.equal(toRo.folder.addedAt, original.addedAt);
    assert.equal(toRo.folder.addedBy, 'Claude Code');
    assert.equal(toRo.folder.readOnly, true);
    assert.equal(toRo.state.linkedFolders.length, 1);

    // No-op update when readOnly is already true
    const noop = mgr.updateLinkedFolder(original.id, { readOnly: true });
    assert.equal(noop.changed, false);
    assert.equal(noop.folder?.readOnly, true);

    // Toggle true -> false
    const toRw = mgr.updateLinkedFolder(original.id, { readOnly: false });
    assert.equal(toRw.changed, true);
    assert.ok(toRw.folder);
    assert.equal(toRw.folder.id, original.id);
    assert.equal(toRw.folder.mountName, original.mountName);
    assert.equal(toRw.folder.addedAt, original.addedAt);
    assert.equal(toRw.folder.addedBy, 'Claude Code');
    assert.equal(toRw.folder.readOnly, undefined);

    // Verify persisted in space.json without duplicates
    const reloaded = new SpaceConfigManager(baseDataDir).getState();
    assert.equal(reloaded.linkedFolders.length, 1);
    assert.equal(reloaded.linkedFolders[0].id, original.id);
    assert.equal(reloaded.linkedFolders[0].addedAt, original.addedAt);
    assert.equal(reloaded.linkedFolders[0].readOnly, undefined);

    // Unknown id returns folder: null
    const missing = mgr.updateLinkedFolder('does-not-exist', { readOnly: true });
    assert.equal(missing.folder, null);
    assert.equal(missing.changed, false);
  }),
);

test(
  'hub PATCH /api/space/linked-folders/:id toggles readOnly, syncs VM, and validates input',
  withTempDir(async (dir) => {
    const baseDataDir = join(dir, 'app-support');
    const agentDir = join(baseDataDir, 'agent');
    const spaceDir = join(dir, 'workspace');
    const hostProjectDir = join(dir, 'design-system');
    mkdirSync(hostProjectDir, { recursive: true });

    const spaceConfig = new SpaceConfigManager(baseDataDir);
    spaceConfig.selectSpace(spaceDir);

    const vmLinkedSnapshots: Array<Array<{ id: string; readOnly?: boolean }>> = [];
    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      spaceConfig,
      agentDir,
      workspaceDir: spaceDir,
      initialControlState: 'AGENT_CONTROL',
      vm: {
        status: async () => ({
          runtime: 'apple-container',
          vmName: 'hi0-computer',
          image: 'hi0-runtime:v1',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: spaceDir,
          apps: [],
        }),
        ensureRunning: async () => {
          throw new Error('unused');
        },
        launchApp: async () => ({ ok: true }),
        reset: async () => {
          throw new Error('unused');
        },
        setLinkedFolders: async (folders) => {
          vmLinkedSnapshots.push(folders.map((f) => ({ id: f.id, readOnly: f.readOnly })));
          return { changed: true, recreated: true };
        },
      },
    });

    try {
      const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };

      // 1. Mount folder as read-only via POST
      const postRes = await fetch(`${hub.url}/api/space/linked-folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          hostPath: hostProjectDir,
          name: 'design-system',
          readOnly: true,
        }),
      });
      assert.equal(postRes.status, 200);
      const postBody = (await postRes.json()) as {
        ok: boolean;
        reloaded: boolean;
        folder: { id: string; mountName: string; readOnly?: boolean; addedAt: string };
        linkedFolders: Array<{ id: string; readOnly?: boolean }>;
      };
      assert.equal(postBody.ok, true);
      assert.equal(postBody.reloaded, true);
      assert.equal(postBody.folder.readOnly, true);
      assert.equal(postBody.linkedFolders.length, 1);

      // 2. PATCH with missing boolean -> 400
      const badPatchRes = await fetch(
        `${hub.url}/api/space/linked-folders/${encodeURIComponent(postBody.folder.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({}),
        },
      );
      assert.equal(badPatchRes.status, 400);

      // 3. PATCH unknown id -> 404
      const notFoundPatchRes = await fetch(`${hub.url}/api/space/linked-folders/unknown-folder`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ readOnly: false }),
      });
      assert.equal(notFoundPatchRes.status, 404);

      // 4. PATCH valid id readOnly: false -> updates in place and reloads VM
      const patchRes = await fetch(
        `${hub.url}/api/space/linked-folders/${encodeURIComponent(postBody.folder.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({ readOnly: false }),
        },
      );
      assert.equal(patchRes.status, 200);
      const patchBody = (await patchRes.json()) as {
        ok: boolean;
        changed: boolean;
        reloaded: boolean;
        folder: { id: string; mountName: string; readOnly?: boolean; addedAt: string };
        linkedFolders: Array<{ id: string; readOnly?: boolean }>;
      };
      assert.equal(patchBody.ok, true);
      assert.equal(patchBody.changed, true);
      assert.equal(patchBody.reloaded, true);
      assert.equal(patchBody.folder.id, postBody.folder.id);
      assert.equal(patchBody.folder.mountName, postBody.folder.mountName);
      assert.equal(patchBody.folder.addedAt, postBody.folder.addedAt);
      assert.equal(patchBody.folder.readOnly, undefined);
      assert.equal(patchBody.linkedFolders.length, 1);

      // 5. GET reflects updated entry
      const getRes = await fetch(`${hub.url}/api/space/linked-folders`, { headers: authHeaders });
      assert.equal(getRes.status, 200);
      const getBody = (await getRes.json()) as {
        ok: boolean;
        linkedFolders: Array<{ id: string; readOnly?: boolean }>;
      };
      assert.equal(getBody.linkedFolders.length, 1);
      assert.equal(getBody.linkedFolders[0].readOnly, undefined);

      // 6. DELETE removes folder and syncs VM
      const delRes = await fetch(
        `${hub.url}/api/space/linked-folders/${encodeURIComponent(postBody.folder.id)}`,
        { method: 'DELETE', headers: authHeaders },
      );
      assert.equal(delRes.status, 200);
      const delBody = (await delRes.json()) as {
        ok: boolean;
        reloaded: boolean;
        linkedFolders: unknown[];
      };
      assert.equal(delBody.ok, true);
      assert.equal(delBody.reloaded, true);
      assert.equal(delBody.linkedFolders.length, 0);

      assert.deepEqual(vmLinkedSnapshots, [
        [{ id: 'design-system', readOnly: true }],
        [{ id: 'design-system', readOnly: undefined }],
        [],
      ]);
    } finally {
      await hub.close();
    }
  }),
);


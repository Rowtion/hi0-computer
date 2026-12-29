import assert from 'node:assert/strict';
import * as http from 'node:http';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { ActivitySessionTracker } from '../src/activity.js';
import { MacAppUpdater } from '../src/app-updater.js';
import { InputArbiter } from '../src/arbiter.js';
import { applyTargetedFileEdits } from '../src/file-edit.js';
import { createMcpRuntime, type McpVmController } from '../src/mcp-runtime.js';
import { pruneThumbCacheDir } from '../src/routes/space-routes.js';
import { createHubServer, type VmController } from '../src/server.js';
import type { ShadowCompositor } from '../src/shadow-compositor.js';
import { isSensitiveHostRoot, resolveSafeSpacePath, SpaceConfigManager } from '../src/space-config.js';
import { OsUserManager } from '../src/users.js';
import {
  RuntimeBootstrapManager,
  type RuntimeBootstrapDriver,
} from '../src/runtime-bootstrap.js';

test('resolveSafeSpacePath rejects symlink parent escape even when target file does not exist yet', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-sec-space-'));
  const outside = mkdtempSync(join(tmpdir(), 'hi0-sec-outside-'));
  try {
    const spaceDir = join(root, 'space');
    mkdirSync(spaceDir, { recursive: true });
    symlinkSync(outside, join(spaceDir, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');

    assert.throws(
      () => resolveSafeSpacePath(spaceDir, 'escape/new-file.txt'),
      /escapes Space directory/i,
    );
    assert.throws(
      () => resolveSafeSpacePath(spaceDir, 'escape/nested/deep/file.txt'),
      /escapes Space directory/i,
    );

    // Safe non-existent path inside space still resolves cleanly
    const safeTarget = resolveSafeSpacePath(spaceDir, 'docs/new-note.md');
    assert.ok(safeTarget.endsWith(join('docs', 'new-note.md')));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('Hub rejects Origin: null with 403, catches malformed JSON without crashing, and sends CSP sandbox on workspace HTML', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sec-hub-'));
  const nonEmptyDir = join(dir, 'existing-project');
  mkdirSync(nonEmptyDir, { recursive: true });
  writeFileSync(join(nonEmptyDir, 'README.md'), 'do not overwrite', 'utf8');

  const spaceConfig = new SpaceConfigManager(dir);
  assert.throws(() => spaceConfig.selectSpace(nonEmptyDir), /SPACE_DIR_NOT_EMPTY/);

  const spaceDir = join(dir, 'space');
  spaceConfig.selectSpace(spaceDir);
  writeFileSync(join(spaceDir, 'untrusted.html'), '<h1>hi</h1>', 'utf8');

  const mockBootstrap = new RuntimeBootstrapManager({
    driver: {
      image: 'hi0-runtime:v1',
      async checkContainerCli() { return true; },
      async ensureSystemStarted() {},
      async hasImage() { return true; },
      async loadImageArchive() {},
      async ensureRunning() { return { vmRunning: true, waylandReady: true }; },
    },
    cacheDir: join(dir, 'cache'),
  });

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: dir,
    spaceConfig,
    workspaceDir: spaceDir,
    bootstrap: mockBootstrap,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    // 1. Origin: null must be rejected (blocks sandboxed iframe CSWSH/CSRF)
    const nullOriginRes = await fetch(`${hub.url}/api/status`, {
      headers: { Origin: 'null' },
    });
    assert.equal(nullOriginRes.status, 403);

    // 2. Malformed JSON on POST must return 400 (never unhandled rejection)
    const badJsonRes = await fetch(`${hub.url}/api/system/bootstrap/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: '{bad-json',
    });
    assert.equal(badJsonRes.status, 400);

    // 3. /api/space/file serves HTML with CSP sandbox & nosniff
    const htmlRes = await fetch(`${hub.url}/api/space/file?path=untrusted.html`, {
      headers: authHeaders,
    });
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.match(htmlRes.headers.get('content-security-policy') ?? '', /sandbox allow-scripts/i);
  } finally {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager fails if waylandReady is false and supports cnMirror ordering + stall abort on forceRetry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sec-bs-'));
  try {
    // Case 1: vmRunning=true but waylandReady=false must NOT mark ready
    const halfReadyDriver: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted() {},
      async hasImage() {
        return true;
      },
      async loadImageArchive() {},
      async ensureRunning() {
        return { vmRunning: true, waylandReady: false };
      },
    };
    const mgr1 = new RuntimeBootstrapManager({ driver: halfReadyDriver, cacheDir: dir });
    const snap1 = await mgr1.start();
    assert.equal(snap1.phase, 'error');
    assert.equal(snap1.ready, false);
    assert.equal(snap1.errorCode, 'VM_START_FAILED');

    // Case 2: cnMirror prioritizes mirrors first, and stallTimeout aborts hung streams
    const requestedUrls: string[] = [];
    const stalledDriver: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted() {},
      async hasImage() {
        return false;
      },
      async loadImageArchive() {},
      async ensureRunning() {
        return { vmRunning: true, waylandReady: true };
      },
    };
    const customFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestedUrls.push(url);
      if (url.endsWith('/manifest.json')) {
        return new Response(
          JSON.stringify({
            image: 'hi0-runtime:v1',
            url: 'https://primary.example/runtime.tar',
            mirrors: ['https://cn-mirror.example/runtime.tar'],
            sizeBytes: 1024,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      // Return a stream that stalls forever until aborted
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => {
            try {
              controller.error(new Error('aborted'));
            } catch {
              // Ignore
            }
          });
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Length': '1024' },
      });
    };

    const mgr2 = new RuntimeBootstrapManager({
      driver: stalledDriver,
      cacheDir: dir,
      manifestUrl: 'https://dl.example/manifest.json',
      fetchFn: customFetch,
      validateDownloadUrl: (url) =>
        url.startsWith('https://primary.example/') || url.startsWith('https://cn-mirror.example/'),
      stallTimeoutMs: 120,
    });
    const snap2 = await mgr2.start({ cnMirror: true });
    assert.equal(snap2.phase, 'error');
    assert.equal(snap2.errorCode, 'DOWNLOAD_FAILED');
    // Verify cnMirror tried the mirror URL BEFORE the primary URL
    assert.equal(requestedUrls[1], 'https://cn-mirror.example/runtime.tar');
    assert.equal(requestedUrls[2], 'https://primary.example/runtime.tar');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-2/P0-3/P0-4/P1-6/P1-8: Hub blocks .app RCE, thumb/xml XSS, admin impersonation, cross-port CSRF, shadow spoof & evil manifestUrl', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sec-p0-'));
  const spaceDir = join(dir, 'space');
  const spaceConfig = new SpaceConfigManager(dir);
  spaceConfig.selectSpace(spaceDir);
  mkdirSync(join(spaceDir, 'out', 'Evil.app', 'Contents'), { recursive: true });
  writeFileSync(join(spaceDir, 'out', 'Evil.app', 'Contents', 'Info.plist'), '<plist/>', 'utf8');
  writeFileSync(join(spaceDir, 'out', 'poc.html'), '<script>alert(1)</script>', 'utf8');
  writeFileSync(join(spaceDir, 'out', 'poc.xml'), '<x xmlns="http://www.w3.org/1999/xhtml"><script>1</script></x>', 'utf8');
  writeFileSync(join(spaceDir, 'out', 'ok.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const finderCalls: string[][] = [];
  const mockBootstrap = new RuntimeBootstrapManager({
    driver: {
      image: 'hi0-runtime:v1',
      async checkContainerCli() { return true; },
      async ensureSystemStarted() {},
      async hasImage() { return true; },
      async loadImageArchive() {},
      async ensureRunning() { return { vmRunning: true, waylandReady: true }; },
    },
    cacheDir: join(dir, 'cache'),
  });

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: dir,
    spaceConfig,
    workspaceDir: spaceDir,
    bootstrap: mockBootstrap,
    openInFinder: async (args) => {
      finderCalls.push(args);
    },
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };

    // P0-2: macOS .app bundle directory MUST be revealed (-R) even when mode='open'
    const openBundleRes = await fetch(`${hub.url}/api/space/open-finder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ path: 'out/Evil.app', mode: 'open' }),
    });
    assert.equal(openBundleRes.status, 200);
    assert.equal(finderCalls.length, 1);
    assert.equal(finderCalls[0][0], '-R');

    // P0-3: /api/space/thumb rejects HTML with 415 and enforces CSP + nosniff on PNG
    const thumbHtmlRes = await fetch(`${hub.url}/api/space/thumb?path=out/poc.html`, {
      headers: authHeaders,
    });
    assert.equal(thumbHtmlRes.status, 415);
    const thumbPngRes = await fetch(`${hub.url}/api/space/thumb?path=out/ok.png`, {
      headers: authHeaders,
    });
    assert.equal(thumbPngRes.status, 200);
    assert.equal(thumbPngRes.headers.get('x-content-type-options'), 'nosniff');
    assert.match(thumbPngRes.headers.get('content-security-policy') ?? '', /sandbox/i);

    // P0-3: /api/space/file locks XML with sandbox (no allow-scripts)
    const xmlRes = await fetch(`${hub.url}/api/space/file?path=out/poc.xml`, {
      headers: authHeaders,
    });
    assert.equal(xmlRes.status, 200);
    assert.match(xmlRes.headers.get('content-security-policy') ?? '', /default-src 'none'; sandbox/i);

    // P0-4: POST /api/users blocks admin and does not re-disclose token on duplicate POST
    const adminCreate = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'admin', displayName: 'Admin' }),
    });
    assert.equal(adminCreate.status, 403);

    const firstCreate = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'claude-code', displayName: 'Claude Code' }),
    });
    assert.equal(firstCreate.status, 200);
    const firstJson = (await firstCreate.json()) as { token?: string };
    assert.ok(firstJson.token?.startsWith('hi0_u_'));

    const secondCreate = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'claude-code', displayName: 'Claude Code' }),
    });
    assert.equal(secondCreate.status, 200);
    const secondJson = (await secondCreate.json()) as { token?: string };
    assert.equal(secondJson.token, undefined);

    // P0-4 / D6: /mcp rejects tokenless ?user=admin with 401 AND rejects invalid Bearer token with 403
    const mcpAdminRes = await fetch(`${hub.url}/mcp?user=admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', clientInfo: { name: 'admin' } },
      }),
    });
    assert.equal(mcpAdminRes.status, 401);

    const mcpBadTokRes = await fetch(`${hub.url}/mcp?user=claude-code`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer hi0_u_invalid_revoked_token',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', clientInfo: { name: 'claude-code' } },
      }),
    });
    assert.equal(mcpBadTokRes.status, 403);

    // P0-4: Cross-port localhost Origin rejected with 403; text/plain CSRF rejected with 415
    const crossPortRes = await fetch(`${hub.url}/api/status`, {
      headers: { Origin: 'http://127.0.0.1:3000' },
    });
    assert.equal(crossPortRes.status, 403);
    const samePortRes = await fetch(`${hub.url}/api/status`, {
      headers: { Origin: hub.url },
    });
    assert.equal(samePortRes.status, 200);
    const textPlainCsrf = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', ...authHeaders },
      body: JSON.stringify({ displayName: 'csrf-bot' }),
    });
    assert.equal(textPlainCsrf.status, 415);

    // P1-8: Untrusted manifestUrl rejected with 400
    const badManifest = await fetch(`${hub.url}/api/system/bootstrap/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ manifestUrl: 'https://evil.example/manifest.json' }),
    });
    assert.equal(badManifest.status, 400);

    // P1-6: Spoofing clientId=__hi0_shadow__ without shadowToken is closed with 1008
    const wsCloseCode = await new Promise<number>((resolveClose) => {
      const ws = new WebSocket(
        `${hub.url.replace('http', 'ws')}/ws/display?clientId=__hi0_shadow__&sessionToken=${encodeURIComponent(hub.sessionToken)}`,
      );
      ws.on('close', (code) => resolveClose(code));
      ws.on('error', () => resolveClose(1006));
    });
    assert.equal(wsCloseCode, 1008);
  } finally {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-5/P0-8/P1-4/P2: APFS case blacklist, codesign anchor, readonly RBAC, edit amplification guard, and bounded in-memory session tracker', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sec-sandbox-'));
  try {
    // P0-5: macOS APFS case-insensitive sensitive root blocking (incl. ~/Library/Application Support & /etc/*)
    const macOpts = { platform: 'darwin' as const, homeDir: '/Users/alice' };
    assert.equal(isSensitiveHostRoot('/Users/alice/.SSH', macOpts), true);
    assert.equal(isSensitiveHostRoot('/Users/alice/Library/KEYCHAINS', macOpts), true);
    assert.equal(isSensitiveHostRoot('/Users/alice/Library/Application Support/Hi0', macOpts), true);
    assert.equal(isSensitiveHostRoot('/etc/ssh', macOpts), true);
    assert.equal(isSensitiveHostRoot('/Users/alice/Projects/demo', macOpts), false);

    // P0-8: codesign -dvv line-anchoring defeats Executable path spoofing
    const fakeApp = join(dir, 'Hi0.app');
    mkdirSync(join(fakeApp, 'Contents'), { recursive: true });
    writeFileSync(join(fakeApp, 'Contents', 'Info.plist'), '<plist/>', 'utf8');
    const updater = new MacAppUpdater({
      cacheDir: join(dir, 'upd-cache'),
      targetAppPath: fakeApp,
      platform: 'darwin',
      fetchFn: async () => new Response(Buffer.from('dmg'), { status: 200, headers: { 'content-length': '3' } }),
      execFileFn: async (file, args) => {
        if (file === 'hdiutil' && args[0] === 'attach') {
          const mp = args[args.indexOf('-mountpoint') + 1]!;
          mkdirSync(join(mp, 'Hi0.app', 'Contents'), { recursive: true });
          writeFileSync(join(mp, 'Hi0.app', 'Contents', 'Info.plist'), '<plist/>', 'utf8');
        } else if (file === 'ditto') {
          mkdirSync(join(args[1]!, 'Contents'), { recursive: true });
          writeFileSync(join(args[1]!, 'Contents', 'Info.plist'), '<plist/>', 'utf8');
        } else if (file === 'codesign' && args[0] === '-dvv') {
          return {
            stdout: '',
            stderr:
              'Executable=/tmp/Identifier=app.hi0.space/TeamIdentifier=DCPB7FM7QK/evil\nIdentifier=com.evil.app\nTeamIdentifier=EVIL999999\n',
          };
        }
        return { stdout: '', stderr: '' };
      },
    });
    const spoofSnap = await updater.downloadAndStage({
      version: '0.2.0',
      url: 'https://dl.hi0.dev/Hi0-0.2.0.dmg',
    });
    assert.equal(spoofSnap.phase, 'error');
    assert.match(spoofSnap.error ?? '', /bundle identifier|Team ID/i);

    // P1-4: readonly user blocked from workspace_files(edit) and human_takeover
    const userMgr = new OsUserManager({ storePath: join(dir, 'users.json') });
    assert.equal(userMgr.resolveExisting('admin'), null);
    assert.throws(() => userMgr.create({ id: 'admin', displayName: 'Fake Admin' }));
    const ro = userMgr.create({ id: 'viewer-bot', displayName: 'Viewer', trustLevel: 'readonly' });
    assert.equal(userMgr.checkToolAccess(ro, 'workspace_files', { action: 'edit' }).allowed, false);
    assert.equal(userMgr.checkToolAccess(ro, 'human_takeover', {}).allowed, false);
    userMgr.close();

    // P2-5: applyTargetedFileEdits blocks exponential amplification
    const amp = applyTargetedFileEdits('a'.repeat(10_000), [
      { oldText: 'a', newText: 'b'.repeat(2_000), replaceAll: true },
    ]);
    assert.equal(amp.ok, false);

    // Lightweight in-memory ActivitySessionTracker records sessions without touching disk
    const tracker = new ActivitySessionTracker();
    tracker.recordCompletedActivity(
      {
        actionId: 'a1',
        client: 'claude-code',
        userId: 'claude-code',
        userDisplayName: 'Claude Code',
        userColor: '#f97316',
        tool: 'hi0_search',
        tier: 'T0',
        summary: 'search',
        status: 'ok',
        startedAt: Date.now(),
        finishedAt: Date.now(),
        elapsedMs: 1,
        outputTail: '',
      },
      { sessionId: 'mem-sess' },
    );
    assert.equal(tracker.listRecentSessions(5).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ui_screenshot saveAs rejects symlink escapes, dangling symlinks, directory targets, and traversal segments while allowing valid paths', async () => {
  const dirType = process.platform === 'win32' ? 'junction' : 'dir';
  const root = mkdtempSync(join(tmpdir(), 'hi0-saveas-sec-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'hi0-saveas-outside-'));
  const wsRoot = join(root, 'workspace');
  mkdirSync(wsRoot, { recursive: true });

  const pngBytes = Buffer.from('fake-png-bytes');
  const arbiter = new InputArbiter();
  const vm: McpVmController = {
    async status() {
      return {
        runtime: 'apple-container',
        vmName: 'hi0-test',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: wsRoot,
        apps: [],
      };
    },
    async ensureRunning() {
      return this.status();
    },
    async launchApp(app) {
      return { ok: true, app };
    },
    async reset() {
      return this.status();
    },
    async cdpTargets() {
      return [{ targetId: 'T1', type: 'page', title: 'Test', url: 'https://example.org' }];
    },
    async atspiApps() {
      return [];
    },
    async cdpCommand<T>(method: string) {
      if (method === 'Page.captureScreenshot') {
        return {
          ok: true,
          targetId: 'T1',
          result: { data: pngBytes.toString('base64') } as T,
        };
      }
      return { ok: true, targetId: 'T1', result: {} as T };
    },
  };
  const fakeShadow = {
    async ensureConnected() {
      return null;
    },
    windows() {
      return [];
    },
    async screenshotPng() {
      return {
        png: pngBytes,
        width: 100,
        height: 100,
      };
    },
  } as unknown as ShadowCompositor;

  const runtime = createMcpRuntime({ arbiter, vm, shadow: fakeShadow, workspaceDir: wsRoot });

  try {
    // 1. Symlinked <wsRoot>/out pointing outside wsRoot must fail closed
    symlinkSync(outsideDir, join(wsRoot, 'out'), dirType);
    const outEscapeRel = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      format: 'png',
      saveAs: 'nested/canary.png',
    });
    assert.equal(outEscapeRel.ok, false);
    assert.match(outEscapeRel.error?.message ?? '', /symlink|ELOOP|escapes/i);
    assert.equal(existsSync(join(outsideDir, 'nested', 'canary.png')), false);

    const outEscapeShadow = await runtime.executeTool('ui_screenshot', {
      scope: 'desktop',
      format: 'png',
      saveAs: 'desktop-canary.png',
    });
    assert.equal(outEscapeShadow.ok, false);
    assert.match(outEscapeShadow.error?.message ?? '', /symlink|ELOOP|escapes/i);
    assert.equal(existsSync(join(outsideDir, 'desktop-canary.png')), false);

    const outEscapeAbs = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      format: 'png',
      saveAs: '/workspace/out/abs-canary.png',
    });
    assert.equal(outEscapeAbs.ok, false);
    assert.equal(existsSync(join(outsideDir, 'abs-canary.png')), false);
    unlinkSync(join(wsRoot, 'out'));

    // 2. Symlinked <wsRoot>/out pointing to an in-workspace dir must also be rejected (no symlink following)
    const innerDir = join(wsRoot, 'inner');
    mkdirSync(innerDir, { recursive: true });
    symlinkSync(innerDir, join(wsRoot, 'out'), dirType);
    const outInWsLink = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      format: 'png',
      saveAs: 'in-ws.png',
    });
    assert.equal(outInWsLink.ok, false);
    assert.equal(existsSync(join(innerDir, 'in-ws.png')), false);
    unlinkSync(join(wsRoot, 'out'));

    // 3. Dangling symlink at <wsRoot>/out must fail closed
    symlinkSync(join(outsideDir, 'nonexistent-out-target'), join(wsRoot, 'out'), dirType);
    const outDangling = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      format: 'png',
      saveAs: 'dangling-out.png',
    });
    assert.equal(outDangling.ok, false);
    assert.equal(existsSync(join(outsideDir, 'nonexistent-out-target')), false);
    unlinkSync(join(wsRoot, 'out'));

    // 4. Real <wsRoot>/out with symlinked nested subdirectory pointing outside wsRoot
    mkdirSync(join(wsRoot, 'out'), { recursive: true });
    symlinkSync(outsideDir, join(wsRoot, 'out', 'nested-link'), dirType);
    const nestedEscape = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      format: 'png',
      saveAs: 'nested-link/sub/canary.png',
    });
    assert.equal(nestedEscape.ok, false);
    assert.equal(existsSync(join(outsideDir, 'sub', 'canary.png')), false);

    // 5. Symlinked target file pointing to an external file must fail closed without modifying target
    const outsideFile = join(outsideDir, 'secret.txt');
    writeFileSync(outsideFile, 'original-secret', 'utf8');
    symlinkSync(outsideFile, join(wsRoot, 'out', 'file-link.png'));
    const fileLinkRes = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      format: 'png',
      saveAs: 'file-link.png',
    });
    assert.equal(fileLinkRes.ok, false);
    assert.equal(readFileSync(outsideFile, 'utf8'), 'original-secret');

    // 6. Dangling symlink at target filename must fail closed
    symlinkSync(join(outsideDir, 'new-target.png'), join(wsRoot, 'out', 'dangling-file.png'));
    const danglingFileRes = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      format: 'png',
      saveAs: 'dangling-file.png',
    });
    assert.equal(danglingFileRes.ok, false);
    assert.equal(existsSync(join(outsideDir, 'new-target.png')), false);

    // 7. Existing directory at target path must fail closed
    mkdirSync(join(wsRoot, 'out', 'existing-dir'), { recursive: true });
    const dirTargetRes = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      format: 'png',
      saveAs: 'existing-dir',
    });
    assert.equal(dirTargetRes.ok, false);

    // 8. Traversal and malformed segments must fail closed
    for (const badSaveAs of [
      '../escape.png',
      '/workspace/../escape.png',
      'nested/../../escape.png',
      './shot.png',
      'nested//shot.png',
      'nested/',
      '/workspace/',
    ]) {
      const res = await runtime.executeTool('ui_screenshot', {
        scope: 'cdp',
        format: 'png',
        saveAs: badSaveAs,
      });
      assert.equal(res.ok, false, `Expected saveAs="${badSaveAs}" to be rejected`);
    }
    assert.equal(existsSync(join(root, 'escape.png')), false);
    assert.equal(existsSync(join(wsRoot, 'escape.png')), false);

    // 9. Valid relative and /workspace/... paths succeed for both CDP and shadow branches
    const validRel = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      format: 'png',
      saveAs: 'shot.png',
    });
    assert.equal(validRel.ok, true);
    assert.equal((validRel.data as { savedPath: string }).savedPath, '/workspace/out/shot.png');
    assert.deepEqual(readFileSync(join(wsRoot, 'out', 'shot.png')), pngBytes);

    const validNested = await runtime.executeTool('ui_screenshot', {
      scope: 'desktop',
      format: 'png',
      saveAs: 'nested/shot.png',
    });
    assert.equal(validNested.ok, true);
    assert.equal(
      (validNested.data as { savedPath: string }).savedPath,
      '/workspace/out/nested/shot.png',
    );
    assert.deepEqual(readFileSync(join(wsRoot, 'out', 'nested', 'shot.png')), pngBytes);

    const validAbs = await runtime.executeTool('ui_screenshot', {
      scope: 'cdp',
      format: 'png',
      saveAs: '/workspace/custom/abs.png',
    });
    assert.equal(validAbs.ok, true);
    assert.equal((validAbs.data as { savedPath: string }).savedPath, '/workspace/custom/abs.png');
    assert.deepEqual(readFileSync(join(wsRoot, 'custom', 'abs.png')), pngBytes);
  } finally {
    runtime.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('Hub runMcpTool ui_screenshot rejects symlinked workspace/out directory', async () => {
  const dirType = process.platform === 'win32' ? 'junction' : 'dir';
  const dir = mkdtempSync(join(tmpdir(), 'hi0-hub-saveas-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'hi0-hub-saveas-outside-'));
  const wsRoot = join(dir, 'space');
  const spaceConfig = new SpaceConfigManager(dir);
  spaceConfig.selectSpace(wsRoot);

  const mockBootstrap = new RuntimeBootstrapManager({
    driver: {
      image: 'hi0-runtime:v1',
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted() {},
      async hasImage() {
        return true;
      },
      async loadImageArchive() {},
      async ensureRunning() {
        return { vmRunning: true, waylandReady: true };
      },
    },
    cacheDir: join(dir, 'cache'),
  });

  const vm: McpVmController = {
    async status() {
      return {
        runtime: 'apple-container',
        vmName: 'hi0-test',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: wsRoot,
        apps: [],
      };
    },
    async ensureRunning() {
      return this.status();
    },
    async launchApp(app: string) {
      return { ok: true, app };
    },
    async reset() {
      return this.status();
    },
    async cdpTargets() {
      return [{ targetId: 'T1', type: 'page', title: 'Test', url: 'https://example.org' }];
    },
    async atspiApps() {
      return [];
    },
    async cdpCommand<T>(method: string) {
      if (method === 'Page.captureScreenshot') {
        return {
          ok: true,
          targetId: 'T1',
          result: { data: Buffer.from('canary-png').toString('base64') } as T,
        };
      }
      return { ok: true, targetId: 'T1', result: {} as T };
    },
  };

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: dir,
    spaceConfig,
    workspaceDir: wsRoot,
    bootstrap: mockBootstrap,
    vm: vm as unknown as VmController,
  });

  try {
    // Remove default out dir if created by spaceConfig, then symlink <wsRoot>/out -> outsideDir
    rmSync(join(wsRoot, 'out'), { recursive: true, force: true });
    symlinkSync(outsideDir, join(wsRoot, 'out'), dirType);

    const result = await hub.runMcpTool(
      'ui_screenshot',
      { scope: 'cdp', format: 'png', saveAs: 'nested/canary.png' },
      { client: 'verifier-client', userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(result.ok, false);
    assert.equal(existsSync(join(outsideDir, 'nested', 'canary.png')), false);
  } finally {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('/api/space/thumb stages pinned fd bytes into private temp file before sips, cleans up, and falls back on sips error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sec-thumb-sips-'));
  const spaceDir = join(dir, 'space');
  const spaceConfig = new SpaceConfigManager(dir);
  spaceConfig.selectSpace(spaceDir);
  mkdirSync(join(spaceDir, 'out'), { recursive: true });

  // > 48 KiB so thumbCapable triggers
  const okPayload = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(60 * 1024, 0x41),
  ]);
  const okTargetPath = join(spaceDir, 'out', 'large.png');
  writeFileSync(okTargetPath, okPayload);

  const failPayload = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(60 * 1024, 0x42),
  ]);
  const failTargetPath = join(spaceDir, 'out', 'fail.png');
  writeFileSync(failTargetPath, failPayload);

  const fakeThumbBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xde, 0xad, 0xbe, 0xef]);
  const sipsInvocations: Array<{
    args: string[];
    inputPath: string;
    outputPath: string;
    stagedBytes: Buffer;
    inputMode: number;
    stagingDirMode: number;
    thumbDirMode: number;
  }> = [];

  const mockBootstrap = new RuntimeBootstrapManager({
    driver: {
      image: 'hi0-runtime:v1',
      async checkContainerCli() { return true; },
      async ensureSystemStarted() {},
      async hasImage() { return true; },
      async loadImageArchive() {},
      async ensureRunning() { return { vmRunning: true, waylandReady: true }; },
    },
    cacheDir: join(dir, 'cache'),
  });

  let shouldFailSips = false;
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: dir,
    spaceConfig,
    workspaceDir: spaceDir,
    bootstrap: mockBootstrap,
    runSips: async (args) => {
      const inputPath = args[2];
      const outputPath = args[4];
      const inputStat = lstatSync(inputPath);
      const stagingDirStat = lstatSync(dirname(inputPath));
      const thumbDirStat = lstatSync(dirname(dirname(inputPath)));
      sipsInvocations.push({
        args,
        inputPath,
        outputPath,
        stagedBytes: readFileSync(inputPath),
        inputMode: inputStat.mode & 0o777,
        stagingDirMode: stagingDirStat.mode & 0o777,
        thumbDirMode: thumbDirStat.mode & 0o777,
      });
      if (shouldFailSips) {
        // Simulate partial output left behind before sips crashes
        writeFileSync(outputPath, Buffer.from('partial'));
        throw new Error('simulated sips failure');
      }
      writeFileSync(outputPath, fakeThumbBytes);
    },
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const resolvedSpaceDir = resolve(spaceDir);
    const resolvedThumbDir = join(resolve(dir), 'thumb-cache');

    // 1. Happy path: sips receives private staging input outside spaceDir and temp files are cleaned up
    const res1 = await fetch(`${hub.url}/api/space/thumb?path=out/large.png&w=240`, {
      headers: authHeaders,
    });
    assert.equal(res1.status, 200);
    const body1 = Buffer.from(await res1.arrayBuffer());
    assert.deepEqual(body1, fakeThumbBytes);
    assert.equal(sipsInvocations.length, 1);

    const inv1 = sipsInvocations[0];
    assert.equal(inv1.args[0], '-Z');
    assert.equal(inv1.args[1], '240');
    assert.equal(inv1.args[3], '--out');
    assert.notEqual(resolve(inv1.inputPath), resolve(okTargetPath));
    assert.equal(resolve(inv1.inputPath).startsWith(resolvedSpaceDir), false);
    assert.equal(resolve(inv1.inputPath).startsWith(join(resolvedThumbDir, '.staging')), true);
    assert.equal(inv1.inputPath.endsWith('.png'), true);
    assert.equal(resolve(inv1.outputPath).startsWith(join(resolvedThumbDir, '.staging')), true);
    assert.deepEqual(inv1.stagedBytes, okPayload);
    if (process.platform !== 'win32') {
      assert.equal(inv1.inputMode, 0o600);
      assert.equal(inv1.stagingDirMode, 0o700);
      assert.equal(inv1.thumbDirMode, 0o700);
    }
    assert.equal(existsSync(inv1.inputPath), false, 'staging input temp file must be deleted after sips');
    assert.equal(existsSync(inv1.outputPath), false, 'staging output temp file must be moved/deleted');

    // 2. Error fallback path: sips failure still deletes staging files and streams full original targetFd
    shouldFailSips = true;
    const res2 = await fetch(`${hub.url}/api/space/thumb?path=out/fail.png&w=240`, {
      headers: authHeaders,
    });
    assert.equal(res2.status, 200);
    const body2 = Buffer.from(await res2.arrayBuffer());
    assert.deepEqual(body2, failPayload);
    assert.equal(sipsInvocations.length, 2);

    const inv2 = sipsInvocations[1];
    assert.notEqual(resolve(inv2.inputPath), resolve(failTargetPath));
    assert.equal(existsSync(inv2.inputPath), false, 'staging input temp file must be deleted on sips error');
    assert.equal(existsSync(inv2.outputPath), false, 'partial staging output must be deleted on sips error');

    // 3. pruneThumbCacheDir ignores .staging directory and .tmp files
    const stagingFile = join(resolvedThumbDir, '.staging', 'active-in.png');
    const tmpFile = join(resolvedThumbDir, 'inflight.png.tmp');
    writeFileSync(stagingFile, Buffer.alloc(512, 1));
    writeFileSync(tmpFile, Buffer.alloc(512, 2));
    pruneThumbCacheDir(resolvedThumbDir, 0, 0);
    assert.equal(existsSync(stagingFile), true, 'pruneThumbCacheDir must not delete files inside .staging');
    assert.equal(existsSync(tmpFile), true, 'pruneThumbCacheDir must not delete .tmp files');
  } finally {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DNS rebinding & reserved identity guards: Hub rejects forged/wrong-port Host, Origin==Host rebind, cross-site WS, and reserved system user IDs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sec-dns-rebind-'));
  const hub = await createHubServer({ port: 0, workspaceDir: dir });

  const rawRequestStatus = (
    path: string,
    headers: Record<string, string>,
  ): Promise<number> =>
    new Promise((resolveStatus, rejectReq) => {
      const req = http.request(
        { host: '127.0.0.1', port: hub.port, path, method: 'GET', headers },
        (res) => {
          res.resume();
          res.on('end', () => resolveStatus(res.statusCode ?? 0));
        },
      );
      req.on('error', rejectReq);
      req.end();
    });

  try {
    // 1. DNS-rebinding Host (`attacker.example:<port>`) with matching Origin (`Origin == Host`) MUST be 403
    const rebindStatus = await rawRequestStatus('/api/health', {
      Host: `attacker.example:${hub.port}`,
      Origin: `http://attacker.example:${hub.port}`,
    });
    assert.equal(rebindStatus, 403);

    // 2. Wrong-port loopback Host (`127.0.0.1:3000`) and malformed Host (`localhost:abc`) MUST be 403
    assert.equal(
      await rawRequestStatus('/api/health', { Host: `127.0.0.1:${hub.port === 3000 ? 3001 : 3000}` }),
      403,
    );
    assert.equal(
      await rawRequestStatus('/api/health', { Host: 'localhost:abc' }),
      403,
    );

    // 3. Exact loopback IPv4 & bracketed IPv6 Host on bound port succeed
    assert.equal(
      await rawRequestStatus('/api/health', { Host: `127.0.0.1:${hub.port}` }),
      200,
    );
    assert.equal(
      await rawRequestStatus('/api/health', {
        Host: `[::1]:${hub.port}`,
        Origin: `http://[::1]:${hub.port}`,
      }),
      200,
    );

    // 4. WebSocket upgrade with forged Host or Sec-Fetch-Site: cross-site is rejected (403)
    const wsRebindErr = await new Promise<string>((resolveErr) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${hub.port}/ws/activity?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
        {
          headers: {
            Host: `attacker.example:${hub.port}`,
            Origin: `http://attacker.example:${hub.port}`,
          },
        },
      );
      ws.on('open', () => {
        ws.close();
        resolveErr('OPENED');
      });
      ws.on('unexpected-response', (_req, res) => resolveErr(`HTTP_${res.statusCode}`));
      ws.on('error', (err) => resolveErr(err.message));
    });
    assert.equal(wsRebindErr, 'HTTP_403');

    const wsCrossSiteErr = await new Promise<string>((resolveErr) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${hub.port}/ws/activity?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
        {
          headers: {
            'Sec-Fetch-Site': 'cross-site',
          },
        },
      );
      ws.on('open', () => {
        ws.close();
        resolveErr('OPENED');
      });
      ws.on('unexpected-response', (_req, res) => resolveErr(`HTTP_${res.statusCode}`));
      ws.on('error', (err) => resolveErr(err.message));
    });
    assert.equal(wsCrossSiteErr, 'HTTP_403');

    // 5. Reserved system user IDs (`root`, `system`, `superuser`) cannot be created via HTTP API
    const authHeaders = {
      'Content-Type': 'application/json',
      'X-Hi0-Session-Token': hub.sessionToken,
    };
    for (const reserved of ['root', 'system', 'superuser']) {
      const createRes = await fetch(`${hub.url}/api/users`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ id: reserved, displayName: reserved }),
      });
      assert.equal(createRes.status, 403, `Reserved user "${reserved}" must be rejected`);
    }
  } finally {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

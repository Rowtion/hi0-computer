import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { MacAppUpdater } from '../src/app-updater.js';
import { DockerRequestPathRewriter, rewriteDockerCreatePayload } from '../src/docker-relay.js';
import { applyTargetedFileEdits } from '../src/file-edit.js';
import { HostFsRelayManager, resolveHarnessHostPath } from '../src/hostfs-relay.js';
import { createHubServer } from '../src/server.js';
import { isSensitiveHostRoot, resolveSafeSpacePath, SpaceConfigManager } from '../src/space-config.js';
import { extractSpaceArchive, listSpaceTrash, moveEntryToTrash } from '../src/space-fs.js';
import { VisualTraceRecorder } from '../src/trace-recorder.js';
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

test('P0-5/P0-6/P0-7/P0-8/P1-4/P2: APFS case blacklist, HostFS symlink+rename & dangling create, Trash/Archive escapes, Docker fail-closed, codesign anchor & memory trace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-sec-sandbox-'));
  const outside = mkdtempSync(join(tmpdir(), 'hi0-sec-out-'));
  try {
    // P0-5: macOS APFS case-insensitive sensitive root blocking (incl. ~/Library/Application Support & /etc/*)
    const macOpts = { platform: 'darwin' as const, homeDir: '/Users/alice' };
    assert.equal(isSensitiveHostRoot('/Users/alice/.SSH', macOpts), true);
    assert.equal(isSensitiveHostRoot('/Users/alice/Library/KEYCHAINS', macOpts), true);
    assert.equal(isSensitiveHostRoot('/Users/alice/Library/Application Support/Hi0', macOpts), true);
    assert.equal(isSensitiveHostRoot('/etc/ssh', macOpts), true);
    assert.equal(isSensitiveHostRoot('/Users/alice/Projects/demo', macOpts), false);

    // P0-6: HostFS symlink + rename depth-shift jailbreak & dangling symlink O_CREAT blocked
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'a', 'b'), { recursive: true });
    const relay = new HostFsRelayManager();
    const roots = relay.setSessionRoots('s1', [{ path: repo, name: 'repo' }]);
    assert.equal(roots.length, 1);

    const rootLookup = relay.handleRpcRequest('lookup', { parent: 1, name: 'repo' });
    const rootIno = (rootLookup.attr as { ino: number }).ino;
    const aIno = (relay.handleRpcRequest('lookup', { parent: rootIno, name: 'a' }).attr as { ino: number }).ino;
    const bIno = (relay.handleRpcRequest('lookup', { parent: aIno, name: 'b' }).attr as { ino: number }).ino;

    // Create relative symlink inside a/b pointing to ../../ (valid at depth 2 -> repo root)
    const symOk = relay.handleRpcRequest('symlink', { parent: bIno, name: 'up', target: '../..' });
    assert.equal(symOk.ok, true);
    // Moving it up to root would resolve outside repo -> MUST be blocked with EACCES!
    const renEscape = relay.handleRpcRequest('rename', {
      parent: bIno,
      name: 'up',
      newParent: rootIno,
      newName: 'escaped',
    });
    assert.equal(renEscape.ok, false);
    assert.equal(renEscape.errno, 'EACCES');

    // Dangling symlink pointing outside root -> create MUST return EACCES and NOT create outside file
    const outsideTarget = join(outside, 'pwned.txt');
    symlinkSync(outsideTarget, join(repo, 'dangling'));
    const createRes = relay.handleRpcRequest('create', {
      parent: rootIno,
      name: 'dangling',
      flags: 0x42,
      mode: 0o644,
    });
    assert.equal(createRes.ok, false);
    assert.equal(createRes.errno, 'EACCES');
    assert.equal(existsSync(outsideTarget), false);
    assert.throws(() => resolveHarnessHostPath('/host/repo/dangling', roots), /escapes/i);

    // P0-6: Poisoned trash index.json with ../ name is ignored, and projects/<mount>/. cannot be trashed
    const spaceRoot = join(dir, 'space');
    mkdirSync(join(spaceRoot, '.hi0', 'trash', 'items', 'item123456'), { recursive: true });
    writeFileSync(join(spaceRoot, 'victim.txt'), 'keep', 'utf8');
    writeFileSync(
      join(spaceRoot, '.hi0', 'trash', 'index.json'),
      JSON.stringify([
        {
          id: 'item123456',
          name: '../../../../victim.txt',
          originalPath: 'out/stolen.txt',
          isDirectory: false,
          size: 4,
          ext: '.txt',
          deletedAt: new Date().toISOString(),
        },
      ]),
    );
    assert.equal(listSpaceTrash(spaceRoot).length, 0);
    assert.throws(
      () =>
        moveEntryToTrash(spaceRoot, 'projects/repo/.', [
          { id: 'repo', name: 'repo', mountName: 'repo', hostPath: repo, addedAt: '' },
        ]),
      /protected|mount root/i,
    );

    // P0-6: Tar archive containing a symlink is rejected BEFORE extraction
    const tarStage = join(dir, 'tar-stage');
    mkdirSync(tarStage, { recursive: true });
    symlinkSync(outside, join(tarStage, 'escape-link'), 'dir');
    mkdirSync(join(spaceRoot, 'downloads'), { recursive: true });
    const evilTar = join(spaceRoot, 'downloads', 'evil.tar');
    execFileSync('tar', ['-cf', 'evil.tar', 'escape-link'], { cwd: tarStage });
    renameSync(join(tarStage, 'evil.tar'), evilTar);
    await assert.rejects(
      () => extractSpaceArchive(spaceRoot, 'downloads/evil.tar'),
      /符号链接|硬链接/,
    );

    // P0-7: Docker relay blocks unmapped host binds (incl. case-insensitive JSON), privileged, host ns & chunked create
    const dockerCtx = { workspaceDir: spaceRoot, linkedFolders: [] };
    const rawHostBind = rewriteDockerCreatePayload(
      JSON.stringify({ Image: 'alpine', hostconfig: { binds: ['/:/host'] } }),
      dockerCtx,
    );
    assert.equal(rawHostBind.blocked, true);

    const privCreate = rewriteDockerCreatePayload(
      JSON.stringify({ Image: 'alpine', HostConfig: { Privileged: true } }),
      dockerCtx,
    );
    assert.equal(privCreate.blocked, true);

    const pidHost = rewriteDockerCreatePayload(
      JSON.stringify({ Image: 'alpine', HostConfig: { PidMode: 'host' } }),
      dockerCtx,
    );
    assert.equal(pidHost.blocked, true);

    const rewriter = new DockerRequestPathRewriter(() => dockerCtx);
    const chunkedOut = rewriter.push(
      Buffer.from('POST //v1.45/containers/create HTTP/1.1\r\nHost: docker\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n'),
    );
    assert.equal(chunkedOut, null);
    assert.ok(rewriter.blockedReason);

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
          // Spoofed Identifier/TeamIdentifier embedded inside Executable= path line!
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
      url: 'https://dl.hi0.app/Hi0-0.2.0.dmg',
    });
    assert.equal(spoofSnap.phase, 'error');
    assert.match(spoofSnap.error ?? '', /bundle identifier|Team ID/i);

    // P1-4: readonly user blocked from workspace_files(edit) and human_takeover
    const userMgr = new OsUserManager({ storePath: join(dir, 'users.json'), workspaceDir: spaceRoot });
    assert.equal(userMgr.resolveExisting('admin'), null);
    assert.throws(() => userMgr.create({ id: 'admin', displayName: 'Fake Admin' }));
    const ro = userMgr.create({ id: 'viewer-bot', displayName: 'Viewer', trustLevel: 'readonly' });
    assert.equal(userMgr.checkToolAccess(ro, 'workspace_files', { action: 'edit' }).allowed, false);
    assert.equal(userMgr.checkToolAccess(ro, 'human_takeover', {}).allowed, false);

    // P2-5: applyTargetedFileEdits blocks exponential amplification
    const amp = applyTargetedFileEdits('a'.repeat(10_000), [
      { oldText: 'a', newText: 'b'.repeat(2_000), replaceAll: true },
    ]);
    assert.equal(amp.ok, false);

    // P2-2: renameTrace in memory-only mode never creates __memory__ on disk
    const prevCwd = process.cwd();
    process.chdir(dir);
    try {
      const memRec = new VisualTraceRecorder({ getTracesDir: () => undefined });
      const rec = memRec.recordCompletedActivity(
        {
          id: 'a1',
          actionId: 'a1',
          client: 'claude-code',
          userId: 'claude-code',
          userDisplayName: 'Claude Code',
          userColor: '#f97316',
          tool: 'app_list',
          tier: 'T0',
          summary: 'list',
          status: 'ok',
          startedAt: Date.now(),
          finishedAt: Date.now(),
          elapsedMs: 1,
        },
        { sessionId: 'mem-sess' },
      );
      if (rec?.traceId) {
        memRec.renameTrace(rec.traceId, { title: 'Renamed In Memory' });
      }
      assert.equal(existsSync(join(dir, '__memory__')), false);
    } finally {
      process.chdir(prevCwd);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { translateContainerPathToHost } from '../src/docker-relay.ts';
import { HI0_HOSTFS_FUSE_ZLIB_B64 } from '../src/hostfs-fuse-bootstrap.ts';
import {
  HostFsRelayManager,
  mapHostPathToHarnessRoot,
  parseMcpRootUriToHostPath,
  resolveHarnessHostPath,
  validateHarnessRootPath,
} from '../src/hostfs-relay.ts';
import { isPathEqualOrInside, normalizeComparablePath } from '../src/platform.ts';
import { createHubServer } from '../src/server.ts';
import {
  isSensitiveHostRoot,
  safeReadSharedFile,
  safeWriteSharedFile,
} from '../src/space-config.ts';
import { extractSpaceArchive, isProtectedSpacePath } from '../src/space-fs.ts';
import { resolveAllowedShellCwd } from '../src/vm-driver.ts';

const HERE_DIR = dirname(fileURLToPath(import.meta.url));
const CONTAINER_FUSE_PY_PATH = resolve(HERE_DIR, '../../../container/hi0_hostfs_fuse.py');

test('parseMcpRootUriToHostPath and validateHarnessRootPath enforce sensitive root guardrails', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-root-val-'));
  const projDir = join(tmp, 'my project');
  const filePath = join(tmp, 'just-a-file.txt');
  mkdirSync(projDir, { recursive: true });
  writeFileSync(filePath, 'hi', 'utf8');

  try {
    const uri = pathToFileURL(projDir).href;
    assert.equal(parseMcpRootUriToHostPath(uri), projDir);
    assert.ok(validateHarnessRootPath(uri));
    // Files are not valid root directories
    assert.equal(validateHarnessRootPath(filePath), null);
    // Home root, filesystem root, and ~/.ssh MUST be rejected even if declared by a harness
    assert.equal(validateHarnessRootPath('/'), null);
    assert.equal(validateHarnessRootPath(homedir()), null);
    assert.equal(validateHarnessRootPath(join(homedir(), '.ssh')), null);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('HostFsRelayManager RPC handles POSIX ops, symlink anti-jailbreak, readOnly, and 0ms hot-revoke', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-hostfs-rpc-'));
  const repoA = join(tmp, 'repo-a');
  const repoB = join(tmp, 'repo-b');
  const outsideSecret = join(tmp, 'outside-secret.txt');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  writeFileSync(join(repoA, 'readme.md'), 'hello-a', 'utf8');
  writeFileSync(join(repoB, 'b.txt'), 'hello-b', 'utf8');
  writeFileSync(outsideSecret, 'DO_NOT_LEAK', 'utf8');
  symlinkSync(outsideSecret, join(repoA, 'escape.txt'));

  const relay = new HostFsRelayManager({ mountpoint: '/host' });
  try {
    // Initially empty virtual root
    const emptyDir = relay.handleRpcRequest('readdir', { ino: 1 });
    assert.equal(emptyDir.ok, true);
    assert.equal((emptyDir.entries as unknown[]).length, 2); // '.' and '..'

    // Hot-add repo-a
    const rootsA = relay.setSessionRoots('s1', [{ path: repoA, name: 'repo-a' }]);
    assert.equal(rootsA.length, 1);
    assert.equal(rootsA[0].containerPath, '/host/repo-a');

    // Lookup /host/repo-a and /host/repo-a/readme.md
    const luRoot = relay.handleRpcRequest('lookup', { parent: 1, name: 'repo-a' });
    assert.equal(luRoot.ok, true);
    const rootIno = (luRoot.attr as { ino: number }).ino;

    const luFile = relay.handleRpcRequest('lookup', { parent: rootIno, name: 'readme.md' });
    assert.equal(luFile.ok, true);
    const fileIno = (luFile.attr as { ino: number }).ino;

    // Open & read
    const openRes = relay.handleRpcRequest('open', { ino: fileIno, flags: 0 });
    assert.equal(openRes.ok, true);
    const fh = openRes.fh as number;
    const readRes = relay.handleRpcRequest('read', { ino: fileIno, fh, offset: 0, size: 64 });
    assert.equal(readRes.ok, true);
    assert.equal(Buffer.from(readRes.dataB64 as string, 'base64').toString('utf8'), 'hello-a');
    relay.handleRpcRequest('release', { fh });

    // Create, write, setattr truncate, rename, unlink
    const createRes = relay.handleRpcRequest('create', {
      parent: rootIno,
      name: 'new.txt',
      flags: 0o102, // O_RDWR | O_CREAT
      mode: 0o644,
    });
    assert.equal(createRes.ok, true);
    const wFh = createRes.fh as number;
    const wIno = (createRes.attr as { ino: number }).ino;
    const writeRes = relay.handleRpcRequest('write', {
      ino: wIno,
      fh: wFh,
      offset: 0,
      dataB64: Buffer.from('abcdef').toString('base64'),
    });
    assert.equal(writeRes.ok, true);
    assert.equal(writeRes.written, 6);
    assert.equal(relay.handleRpcRequest('setattr', { ino: wIno, fh: wFh, size: 3 }).ok, true);
    relay.handleRpcRequest('release', { fh: wFh });
    assert.equal(readFileSync(join(repoA, 'new.txt'), 'utf8'), 'abc');

    assert.equal(
      relay.handleRpcRequest('rename', {
        parent: rootIno,
        name: 'new.txt',
        newParent: rootIno,
        newName: 'moved.txt',
      }).ok,
      true,
    );
    assert.equal(relay.handleRpcRequest('unlink', { parent: rootIno, name: 'moved.txt' }).ok, true);

    // Anti-jailbreak: symlink pointing outside repo-a MUST fail on open, create (O_NOFOLLOW), and readlink
    const luEscape = relay.handleRpcRequest('lookup', { parent: rootIno, name: 'escape.txt' });
    assert.equal(luEscape.ok, true);
    const escIno = (luEscape.attr as { ino: number }).ino;
    const openEsc = relay.handleRpcRequest('open', { ino: escIno, flags: 0 });
    assert.equal(openEsc.ok, false);
    assert.equal(openEsc.errno, 'EACCES');
    const createOverEsc = relay.handleRpcRequest('create', {
      parent: rootIno,
      name: 'escape.txt',
      flags: 0o101, // O_WRONLY | O_CREAT (without O_EXCL)
      mode: 0o644,
    });
    assert.equal(createOverEsc.ok, false);
    assert.equal(createOverEsc.errno, 'EACCES');
    assert.equal(readFileSync(outsideSecret, 'utf8'), 'DO_NOT_LEAK');
    const readlinkEsc = relay.handleRpcRequest('readlink', { ino: escIno });
    assert.equal(readlinkEsc.ok, false);
    assert.equal(readlinkEsc.errno, 'EACCES');

    // Directory rename cascades to nested cached child inodes
    assert.equal(relay.handleRpcRequest('mkdir', { parent: rootIno, name: 'dir-old', mode: 0o755 }).ok, true);
    const dirOldIno = (relay.handleRpcRequest('lookup', { parent: rootIno, name: 'dir-old' }).attr as { ino: number }).ino;
    const nestedCreate = relay.handleRpcRequest('create', {
      parent: dirOldIno,
      name: 'nested.txt',
      flags: 0o102,
      mode: 0o644,
    });
    assert.equal(nestedCreate.ok, true);
    const nestedIno = (nestedCreate.attr as { ino: number }).ino;
    relay.handleRpcRequest('write', {
      ino: nestedIno,
      fh: nestedCreate.fh,
      offset: 0,
      dataB64: Buffer.from('nested-ok').toString('base64'),
    });
    relay.handleRpcRequest('release', { fh: nestedCreate.fh });
    assert.equal(
      relay.handleRpcRequest('rename', {
        parent: rootIno,
        name: 'dir-old',
        newParent: rootIno,
        newName: 'dir-new',
      }).ok,
      true,
    );
    // Previously cached nestedIno MUST still resolve after parent directory rename!
    const nestedAfter = relay.handleRpcRequest('open', { ino: nestedIno, flags: 0 });
    assert.equal(nestedAfter.ok, true);
    const nestedRead = relay.handleRpcRequest('read', {
      ino: nestedIno,
      fh: nestedAfter.fh,
      offset: 0,
      size: 32,
    });
    assert.equal(Buffer.from(nestedRead.dataB64 as string, 'base64').toString('utf8'), 'nested-ok');
    relay.handleRpcRequest('release', { fh: nestedAfter.fh });

    // Session TTL expiry automatically prunes stale sessions
    const expiringRelay = new HostFsRelayManager({ sessionTtlMs: 1_000 });
    expiringRelay.setSessionRoots('stale-s', [{ path: repoA, name: 'repo-a' }]);
    assert.equal(expiringRelay.getActiveRoots().length, 1);
    assert.equal(expiringRelay.pruneExpiredSessions(Date.now() + 2_000), 1);
    assert.equal(expiringRelay.getActiveRoots().length, 0);

    // Anti-jailbreak: creating a symlink escaping repo-a is rejected
    const badSym = relay.handleRpcRequest('symlink', {
      parent: rootIno,
      name: 'bad-link',
      target: '../../etc/passwd',
    });
    assert.equal(badSym.ok, false);
    assert.equal(badSym.errno, 'EACCES');

    // Virtual /host root is read-only
    assert.equal(relay.handleRpcRequest('mkdir', { parent: 1, name: 'evil', mode: 0o755 }).errno, 'EROFS');

    // Hot-swap to read-only repo-b: old repo-a inodes immediately fail, writes to repo-b fail with EROFS
    relay.setSessionRoots('s1', [{ path: repoB, name: 'repo-b', readOnly: true }]);
    assert.equal(relay.handleRpcRequest('getattr', { ino: fileIno }).ok, false);
    const luB = relay.handleRpcRequest('lookup', { parent: 1, name: 'repo-b' });
    assert.equal(luB.ok, true);
    const bIno = (luB.attr as { ino: number }).ino;
    assert.equal(
      relay.handleRpcRequest('mkdir', { parent: bIno, name: 'blocked', mode: 0o755 }).errno,
      'EROFS',
    );

    // Clear session -> completely empty again
    relay.clearSessionRoots('s1');
    assert.equal(relay.getActiveRoots().length, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Hub MCP isolates harness roots per session, translates paths for workspace_files and Docker, and allows /host cwd', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-hostfs-hub-'));
  const wsDir = join(tmp, 'space');
  const repoA = join(tmp, 'alpha');
  const repoB = join(tmp, 'beta');
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  writeFileSync(join(repoA, 'a.txt'), 'alpha-content', 'utf8');
  writeFileSync(join(repoB, 'b.txt'), 'beta-content', 'utf8');

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: join(tmp, 'data'),
    workspaceDir: wsDir,
    vm: {
      status: async () => ({ vmRunning: true, waylandReady: true, apps: [] }),
      launchApp: async () => ({ ok: true }),
    },
  });

  try {
    // Register agents and approve both host folders via human-confirmed Space API first
    for (const [id, name] of [
      ['claude-code', 'Claude Code'],
      ['cursor', 'Cursor'],
    ] as const) {
      const uRes = await fetch(`${hub.url}/api/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, displayName: name }),
      });
      assert.equal(uRes.status, 200);
    }
    for (const [hostPath, name] of [
      [repoA, 'alpha'],
      [repoB, 'beta'],
    ] as const) {
      const linkRes = await fetch(`${hub.url}/api/space/linked-folders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hostPath, name }),
      });
      assert.equal(linkRes.status, 200);
    }

    // Register two separate sessions with distinct harness roots
    const regA = await fetch(`${hub.url}/api/mcp/session/roots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-alpha',
        client: 'claude-code',
        roots: [{ uri: pathToFileURL(repoA).href, name: 'alpha' }],
      }),
    });
    assert.equal(regA.status, 200);
    const regABody = (await regA.json()) as { roots: Array<{ containerPath: string }> };
    assert.equal(regABody.roots[0].containerPath, '/host/alpha');

    const regB = await fetch(`${hub.url}/api/mcp/session/roots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'sess-beta',
        client: 'cursor',
        roots: [{ uri: pathToFileURL(repoB).href, name: 'beta' }],
      }),
    });
    assert.equal(regB.status, 200);

    // sess-alpha can read its own /host/alpha/a.txt AND raw host path without linking
    const readOwn = await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': 'sess-alpha',
      },
      body: JSON.stringify({
        tool: 'workspace_files',
        input: { action: 'read', path: join(repoA, 'a.txt') },
      }),
    });
    const readOwnBody = (await readOwn.json()) as { ok: boolean; data?: { content?: string } };
    assert.equal(readOwnBody.ok, true);
    assert.equal(readOwnBody.data?.content, 'alpha-content');

    // Cross-session anti-jailbreak: sess-alpha MUST NOT read sess-beta's repo via workspace_files!
    const readOther = await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': 'sess-alpha',
      },
      body: JSON.stringify({
        tool: 'workspace_files',
        input: { action: 'read', path: '/host/beta/b.txt' },
      }),
    });
    const readOtherBody = (await readOther.json()) as { ok: boolean };
    assert.equal(readOtherBody.ok, false);

    // app_list surfaces ONLY sess-alpha's harnessRoots
    const listRes = await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': 'sess-alpha',
      },
      body: JSON.stringify({ tool: 'app_list', input: {} }),
    });
    const listBody = (await listRes.json()) as {
      ok: boolean;
      data?: { harnessRoots?: Array<{ containerPath: string }> };
    };
    assert.equal(listBody.ok, true);
    assert.deepEqual(
      listBody.data?.harnessRoots?.map((r) => r.containerPath),
      ['/host/alpha'],
    );

    // Shell cwd and Docker bind path translation support /host/<name>
    assert.equal(resolveAllowedShellCwd('/host/alpha/src'), '/host/alpha/src');
    assert.throws(() => resolveAllowedShellCwd('/host/../etc'), /Working directory must stay inside/);

    const statusRes = await fetch(`${hub.url}/api/hostfs/status`);
    const statusBody = (await statusRes.json()) as { activeRoots: Array<{ mountName: string; hostPath: string; containerPath: string; name: string; source: 'mcp_roots'; readOnly: boolean }> };
    assert.equal(
      translateContainerPathToHost('/host/alpha/src', {
        workspaceDir: wsDir,
        linkedFolders: [],
        harnessRoots: statusBody.activeRoots,
      }),
      join(statusBody.activeRoots.find((r) => r.mountName === 'alpha')!.hostPath, 'src'),
    );

    // Helper mapping tests
    const mapped = mapHostPathToHarnessRoot(join(repoA, 'a.txt'), statusBody.activeRoots);
    assert.equal(mapped?.containerPath, '/host/alpha/a.txt');
    assert.equal(
      resolveHarnessHostPath('/host/alpha/a.txt', statusBody.activeRoots),
      join(statusBody.activeRoots.find((r) => r.mountName === 'alpha')!.hostPath, 'a.txt'),
    );

    // DELETE cleans up session roots cleanly
    const delRes = await fetch(`${hub.url}/api/mcp/session/roots?sessionId=sess-alpha`, {
      method: 'DELETE',
    });
    assert.equal(((await delRes.json()) as { cleared: boolean }).cleared, true);
  } finally {
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0-4 & P1-4: HostFsRelay blocks 2-hop lexical-cancellation symlinks, rejects dangling/escaping symlinks on setattr, normalizes darwin/win32 inodeKey case, and matches HI0_HOSTFS_FUSE_ZLIB_B64 byte-for-byte', () => {
  // 1. HI0_HOSTFS_FUSE_ZLIB_B64 decompression parity check against container/hi0_hostfs_fuse.py
  const decompressedFuse = inflateSync(Buffer.from(HI0_HOSTFS_FUSE_ZLIB_B64, 'base64'));
  const rawDiskFuse = readFileSync(CONTAINER_FUSE_PY_PATH);
  const onDiskFuse =
    process.platform === 'win32'
      ? Buffer.from(rawDiskFuse.toString('utf8').replace(/\r\n/g, '\n'), 'utf8')
      : rawDiskFuse;
  assert.equal(
    decompressedFuse.equals(onDiskFuse),
    true,
    'HI0_HOSTFS_FUSE_ZLIB_B64 must match container/hi0_hostfs_fuse.py byte-for-byte',
  );

  const tmp = mkdtempSync(join(tmpdir(), 'hi0-hostfs-2hop-'));
  const repo = join(tmp, 'repo');
  const outsideFile = join(tmp, 'outside.txt');
  const outsideDangling = join(tmp, 'outside-dangling.txt');
  mkdirSync(join(repo, 'a', 'b'), { recursive: true });
  writeFileSync(join(repo, 'Readme.MD'), 'mixed-case', 'utf8');
  writeFileSync(outsideFile, 'HOST_OUTSIDE', 'utf8');
  symlinkSync(outsideFile, join(repo, 'escape-existing'));
  symlinkSync(outsideDangling, join(repo, 'escape-dangling'));

  const relay = new HostFsRelayManager({ mountpoint: '/host', platform: 'darwin' });
  try {
    relay.setSessionRoots('s-sec', [{ path: repo, name: 'repo' }]);
    const rootIno = (relay.handleRpcRequest('lookup', { parent: 1, name: 'repo' }).attr as { ino: number }).ino;
    const aIno = (relay.handleRpcRequest('lookup', { parent: rootIno, name: 'a' }).attr as { ino: number }).ino;
    const bIno = (relay.handleRpcRequest('lookup', { parent: aIno, name: 'b' }).attr as { ino: number }).ino;

    // 2. Two-hop lexical-cancellation symlink escape:
    //    Hop 1: a/b/up -> ../.. (legitimate: points to repo root)
    const hop1 = relay.handleRpcRequest('symlink', {
      parent: bIno,
      name: 'up',
      target: '../..',
    });
    assert.equal(hop1.ok, true);

    //    Hop 2: a/b/escape -> up/../outside.txt (lexically resolve('.../a/b', 'up/../outside.txt') cancels `up/..`,
    //           but kernel follows `up` to repo root and then `..` escapes to tmp/outside.txt!)
    const hop2 = relay.handleRpcRequest('symlink', {
      parent: bIno,
      name: 'escape',
      target: 'up/../outside.txt',
    });
    assert.equal(hop2.ok, false, 'Two-hop lexical-cancellation symlink MUST be rejected');
    assert.equal(hop2.errno, 'EACCES');

    //    Rename depth-shift + 2-hop symlink inside moved directory MUST also be rejected
    mkdirSync(join(repo, 'a', 'b', 'pkg'), { recursive: true });
    symlinkSync('..', join(repo, 'a', 'b', 'pkg', 'step_up'));
    // Inside a/b/pkg, `step_up/..` resolves to `a` (inside repo). If `pkg` is renamed to `repo/pkg`,
    // `step_up` -> `repo`, and `step_up/..` escapes to `tmp`!
    symlinkSync('step_up/../Readme.MD', join(repo, 'a', 'b', 'pkg', 'sneaky'));
    const renameEsc = relay.handleRpcRequest('rename', {
      parent: bIno,
      name: 'pkg',
      newParent: rootIno,
      newName: 'pkg-moved',
    });
    assert.equal(renameEsc.ok, false, 'Rename causing two-hop symlink to escape root MUST fail with EACCES');
    assert.equal(renameEsc.errno, 'EACCES');

    // 3. setattr on BOTH escaping existing symlink AND dangling symlink MUST fail with EACCES
    const escExistingIno = (
      relay.handleRpcRequest('lookup', { parent: rootIno, name: 'escape-existing' }).attr as { ino: number }
    ).ino;
    const escDanglingIno = (
      relay.handleRpcRequest('lookup', { parent: rootIno, name: 'escape-dangling' }).attr as { ino: number }
    ).ino;

    const setattrEsc = relay.handleRpcRequest('setattr', { ino: escExistingIno, size: 0 });
    assert.equal(setattrEsc.ok, false);
    assert.equal(setattrEsc.errno, 'EACCES');
    assert.equal(readFileSync(outsideFile, 'utf8'), 'HOST_OUTSIDE');

    const setattrDangling = relay.handleRpcRequest('setattr', { ino: escDanglingIno, mode: 0o777 });
    assert.equal(setattrDangling.ok, false);
    assert.equal(setattrDangling.errno, 'EACCES');

    // 4. Case-insensitive inodeKey on darwin/win32 deduplicates mixed-case lookups to the same inode
    if (process.platform === 'darwin' || process.platform === 'win32') {
      const luUpper = relay.handleRpcRequest('lookup', { parent: rootIno, name: 'README.md' });
      const luOrig = relay.handleRpcRequest('lookup', { parent: rootIno, name: 'Readme.MD' });
      assert.equal(luUpper.ok, true);
      assert.equal(luOrig.ok, true);
      assert.equal(
        (luUpper.attr as { ino: number }).ino,
        (luOrig.attr as { ino: number }).ino,
        'Case-variant lookups on case-insensitive host FS must share one canonical inode',
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0-4 & P1-4: NFC path normalization, expanded isSensitiveHostRoot, safeReadSharedFile/safeWriteSharedFile, case-insensitive isProtectedSpacePath, and FAT-zip extractSpaceArchive guard', async () => {
  // 1. NFC normalization in normalizeComparablePath & isPathEqualOrInside
  const nfd = '/home/alice/Caf\u0065\u0301/notes';
  const nfc = '/home/alice/Caf\u00e9';
  assert.equal(normalizeComparablePath(nfd, 'darwin'), normalizeComparablePath(`${nfc}/notes`, 'darwin'));
  assert.equal(isPathEqualOrInside(nfd, nfc, 'darwin'), true);
  assert.equal(isPathEqualOrInside(nfd, nfc, 'linux'), true);

  // 2. Expanded sensitive host dotfiles/directories on POSIX & Windows
  const fakeHome = '/home/tester';
  for (const dotDir of ['.vscode', '.local', '.agents', '.orbstack', '.colima', '.rd', '.oh-my-zsh']) {
    assert.equal(
      isSensitiveHostRoot(`${fakeHome}/${dotDir}`, { platform: 'darwin', homeDir: fakeHome }),
      true,
      `Expected ~/${dotDir} to be sensitive on darwin`,
    );
    assert.equal(
      isSensitiveHostRoot(`${fakeHome}/${dotDir}/sub`, { platform: 'linux', homeDir: fakeHome }),
      true,
      `Expected ~/${dotDir}/sub to be sensitive on linux`,
    );
    assert.equal(
      isSensitiveHostRoot(`C:\\Users\\tester\\${dotDir}`, { platform: 'win32', homeDir: 'C:\\Users\\tester' }),
      true,
      `Expected %USERPROFILE%\\${dotDir} to be sensitive on win32`,
    );
  }

  // 3. safeReadSharedFile & safeWriteSharedFile block dangling/existing/ancestor symlinks and write atomically
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-shared-fs-'));
  const sharedRoot = join(tmp, 'shared');
  const outsideTarget = join(tmp, 'outside-secret.txt');
  mkdirSync(join(sharedRoot, 'sub'), { recursive: true });
  writeFileSync(outsideTarget, 'ORIGINAL', 'utf8');

  try {
    safeWriteSharedFile(sharedRoot, 'sub/state.json', '{"ok":true}');
    assert.equal(safeReadSharedFile(sharedRoot, 'sub/state.json').toString('utf8'), '{"ok":true}');

    // Symlink file target (existing and dangling) MUST throw ELOOP
    symlinkSync(outsideTarget, join(sharedRoot, 'sub', 'sym.json'));
    assert.throws(() => safeReadSharedFile(sharedRoot, 'sub/sym.json'), /symlink|symbolic link/i);
    assert.throws(() => safeWriteSharedFile(sharedRoot, 'sub/sym.json', 'PWN'), /symlink|symbolic link/i);
    assert.equal(readFileSync(outsideTarget, 'utf8'), 'ORIGINAL');

    symlinkSync(join(tmp, 'dangling-out.json'), join(sharedRoot, 'sub', 'dangling.json'));
    assert.throws(() => safeWriteSharedFile(sharedRoot, 'sub/dangling.json', 'PWN'), /symlink|symbolic link/i);

    // Ancestor symlink directory MUST throw ELOOP
    const outsideDir = join(tmp, 'out-dir');
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(sharedRoot, 'linked-dir'));
    assert.throws(() => safeWriteSharedFile(sharedRoot, 'linked-dir/a.txt', 'PWN'), /symlink|EACCES/i);

    // 4. Case-insensitive isProtectedSpacePath
    assert.equal(isProtectedSpacePath('.HI0'), true);
    assert.equal(isProtectedSpacePath('.Hi0/settings.json'), true);
    assert.equal(isProtectedSpacePath('INPUT'), true);
    assert.equal(isProtectedSpacePath('Out'), true);
    assert.equal(isProtectedSpacePath('PROJECTS/my-repo'), true);
    assert.equal(isProtectedSpacePath('HOST/my-repo'), true);
    assert.equal(isProtectedSpacePath('out/report.pdf'), false);

    // 5. extractSpaceArchive rejects symlink archive AND catches 7-char MS-DOS/FAT zip symlink/size metadata
    const spaceDir = join(tmp, 'space');
    mkdirSync(join(spaceDir, 'downloads'), { recursive: true });

    // Create a Python zipfile with MS-DOS create_system=0 (7-char mode `-rw-a--` in `unzip -Zl`)
    // AND test symlink archive rejection
    const realZip = join(spaceDir, 'downloads', 'ok.zip');
    execFileSync('python3', [
      '-c',
      `import zipfile
with zipfile.ZipFile(${JSON.stringify(realZip)}, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    zi = zipfile.ZipInfo("hello.txt")
    zi.create_system = 0  # FAT / MS-DOS 7-char attributes in unzip -Zl
    zf.writestr(zi, b"hello world")
`,
    ]);
    const extracted = await extractSpaceArchive(spaceDir, 'downloads/ok.zip');
    assert.equal(extracted.entryCount, 1);
    assert.equal(readFileSync(join(spaceDir, extracted.extractedPath, 'hello.txt'), 'utf8'), 'hello world');

    // Symlinked archive inside space MUST be rejected before extraction
    const outsideZip = join(tmp, 'outside.zip');
    writeFileSync(outsideZip, readFileSync(realZip));
    symlinkSync(outsideZip, join(spaceDir, 'downloads', 'sym.zip'));
    await assert.rejects(() => extractSpaceArchive(spaceDir, 'downloads/sym.zip'));

    // MS-DOS/FAT create_system=0 + external_attr=0x20 (7-char `-rw-a--` mode in `unzip -Zl`) zip-bomb (>512 MB uncompressed)
    // AND Unix zip symlink MUST both be rejected pre-extraction!
    if (process.platform !== 'win32') {
      const fatBombZip = join(spaceDir, 'downloads', 'fat-bomb.zip');
      execFileSync('python3', [
        '-c',
        `import zipfile
chunk = b"\\x00" * (32 * 1024 * 1024)
with zipfile.ZipFile(${JSON.stringify(fatBombZip)}, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=1) as zf:
    for i in range(17):  # 17 * 32 MiB = 544 MiB > 512 MiB cap
        zi = zipfile.ZipInfo(f"part_{i}.bin")
        zi.create_system = 0
        zi.external_attr = 0x20  # 7-char "-rw-a--" FAT attribute in unzip -Zl!
        zf.writestr(zi, chunk, compress_type=zipfile.ZIP_DEFLATED, compresslevel=1)
`,
      ]);
      await assert.rejects(() => extractSpaceArchive(spaceDir, 'downloads/fat-bomb.zip'), /512 MB/);

      const unixSymZip = join(spaceDir, 'downloads', 'unix-sym.zip');
      execFileSync('python3', [
        '-c',
        `import zipfile
with zipfile.ZipFile(${JSON.stringify(unixSymZip)}, "w") as zf:
    zi = zipfile.ZipInfo("evil_link")
    zi.create_system = 3
    zi.external_attr = (0o120777 << 16)
    zf.writestr(zi, b"/etc/passwd")
`,
      ]);
      await assert.rejects(() => extractSpaceArchive(spaceDir, 'downloads/unix-sym.zip'), /符号链接/);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

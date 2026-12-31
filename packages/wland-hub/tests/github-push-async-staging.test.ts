import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { GitHubAppConnector, HostConnectorVault } from '../src/connectors/index.js';
import {
  copySafeFileNoFollow,
  DEFAULT_MAX_STAGED_BYTES,
  DEFAULT_MAX_STAGED_FILES,
  DEFAULT_STAGING_COPY_CONCURRENCY,
  lstatOrNull,
  stageIsolatedBareGitDir,
  validateWorkspaceGitDirectory,
} from '../src/connectors/git-push-staging.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONNECTORS_DIR = join(__dirname, '..', 'src', 'connectors');

const { privateKey: TEST_GH_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function createMockGitHubFetch(): typeof fetch {
  return async (input) => {
    const url = String(input);
    if (url.includes('/installations')) {
      if (url.endsWith('/access_tokens')) {
        return new Response(
          JSON.stringify({
            token: 'ghs_async_stage_ephemeral_token_0123456789',
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify([{ id: 991 }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('{}', { status: 404 });
  };
}

function isConnectorError(
  err: unknown,
  code: string,
  statusCode: number,
): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      (err as { code?: unknown }).code === code &&
      (err as { statusCode?: unknown }).statusCode === statusCode,
  );
}

test('pushBranchFromWorkspace hot path contains zero synchronous node:fs calls', () => {
  const connectorSrc = readFileSync(join(CONNECTORS_DIR, 'github-app-connector.ts'), 'utf8');
  const stagingSrc = readFileSync(join(CONNECTORS_DIR, 'git-push-staging.ts'), 'utf8');
  const syncFsRe =
    /\b(?:lstatSync|statSync|fstatSync|mkdtempSync|mkdirSync|chmodSync|readdirSync|openSync|readFileSync|writeFileSync|closeSync|rmSync)\b/;

  assert.equal(
    syncFsRe.test(connectorSrc),
    false,
    'github-app-connector.ts must not use synchronous node:fs calls',
  );
  assert.equal(
    syncFsRe.test(stagingSrc),
    false,
    'git-push-staging.ts must not use synchronous node:fs calls',
  );
  assert.equal(DEFAULT_MAX_STAGED_FILES, 50_000);
  assert.equal(DEFAULT_MAX_STAGED_BYTES, 256 * 1024 * 1024);
  assert.ok(
    DEFAULT_STAGING_COPY_CONCURRENCY >= 8 && DEFAULT_STAGING_COPY_CONCURRENCY <= 16,
    'staging copy concurrency should be bounded between 8 and 16',
  );
});

test('validateWorkspaceGitDirectory and stageIsolatedBareGitDir reject symlinks, gitdir, commondir, alternates, ELOOP, non-regular files, and depth > 16', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-git-stage-sec-'));
  try {
    const outsideDir = join(root, 'outside');
    mkdirSync(join(outsideDir, '.git'), { recursive: true });
    writeFileSync(join(outsideDir, 'secret.txt'), 'secret-data\n', 'utf8');

    // 1. .git symlink
    const repoSymlinkGit = join(root, 'repo-symlink-git');
    mkdirSync(repoSymlinkGit, { recursive: true });
    symlinkSync(join(outsideDir, '.git'), join(repoSymlinkGit, '.git'));
    await assert.rejects(
      () => validateWorkspaceGitDirectory(repoSymlinkGit, join(repoSymlinkGit, '.git')),
      (err: unknown) => isConnectorError(err, 'UNSAFE_GIT_DIRECTORY', 403),
    );

    // 2. gitdir: file
    const repoGitdir = join(root, 'repo-gitdir');
    mkdirSync(repoGitdir, { recursive: true });
    writeFileSync(join(repoGitdir, '.git'), `gitdir: ${join(outsideDir, '.git')}\n`, 'utf8');
    await assert.rejects(
      () => validateWorkspaceGitDirectory(repoGitdir, join(repoGitdir, '.git')),
      (err: unknown) => isConnectorError(err, 'UNSAFE_GIT_DIRECTORY', 403),
    );

    // 3. .git/commondir
    const repoCommonDir = join(root, 'repo-commondir');
    mkdirSync(join(repoCommonDir, '.git'), { recursive: true });
    writeFileSync(join(repoCommonDir, '.git', 'commondir'), '../outside/.git\n', 'utf8');
    await assert.rejects(
      () => validateWorkspaceGitDirectory(repoCommonDir, join(repoCommonDir, '.git')),
      (err: unknown) => isConnectorError(err, 'UNSAFE_GIT_DIRECTORY', 403),
    );

    // 4. .git/objects/info/alternates
    const repoAlternates = join(root, 'repo-alternates');
    mkdirSync(join(repoAlternates, '.git', 'objects', 'info'), { recursive: true });
    writeFileSync(
      join(repoAlternates, '.git', 'objects', 'info', 'alternates'),
      `${join(outsideDir, '.git', 'objects')}\n`,
      'utf8',
    );
    await assert.rejects(
      () => validateWorkspaceGitDirectory(repoAlternates, join(repoAlternates, '.git')),
      (err: unknown) => isConnectorError(err, 'UNSAFE_GIT_DIRECTORY', 403),
    );
    // Also rejected inside stageIsolatedBareGitDir directly
    await assert.rejects(
      () =>
        stageIsolatedBareGitDir({
          dotGitPath: join(repoAlternates, '.git'),
          stagedGitDir: join(root, 'staged-alternates'),
        }),
      (err: unknown) => isConnectorError(err, 'UNSAFE_GIT_DIRECTORY', 403),
    );

    // 5. .git/config symlink
    const repoConfigSymlink = join(root, 'repo-config-symlink');
    mkdirSync(join(repoConfigSymlink, '.git'), { recursive: true });
    symlinkSync(join(outsideDir, 'secret.txt'), join(repoConfigSymlink, '.git', 'config'));
    await assert.rejects(
      () => validateWorkspaceGitDirectory(repoConfigSymlink, join(repoConfigSymlink, '.git')),
      (err: unknown) => isConnectorError(err, 'UNSAFE_GIT_DIRECTORY', 403),
    );

    // 6. Nested symlink inside .git/objects
    const repoNestedSymlink = join(root, 'repo-nested-symlink');
    mkdirSync(join(repoNestedSymlink, '.git', 'objects', 'ab'), { recursive: true });
    writeFileSync(join(repoNestedSymlink, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    symlinkSync(
      join(outsideDir, 'secret.txt'),
      join(repoNestedSymlink, '.git', 'objects', 'ab', 'cdef'),
    );
    await assert.rejects(
      () =>
        stageIsolatedBareGitDir({
          dotGitPath: join(repoNestedSymlink, '.git'),
          stagedGitDir: join(root, 'staged-nested-symlink'),
        }),
      (err: unknown) => isConnectorError(err, 'UNSAFE_GIT_DIRECTORY', 403),
    );

    // 7. Direct ELOOP via O_NOFOLLOW in copySafeFileNoFollow
    const directSymlink = join(root, 'direct-symlink');
    symlinkSync(join(outsideDir, 'secret.txt'), directSymlink);
    await assert.rejects(
      () =>
        copySafeFileNoFollow(directSymlink, join(root, 'direct-symlink-out'), {
          stagedFiles: 0,
          stagedBytes: 0,
          pendingBytes: 0,
          maxStagedFiles: 10,
          maxStagedBytes: 1024 * 1024,
        }),
      (err: unknown) => isConnectorError(err, 'UNSAFE_GIT_DIRECTORY', 403),
    );

    // 8. Nesting depth > 16 inside .git/objects
    const repoDeep = join(root, 'repo-deep');
    let deepDir = join(repoDeep, '.git', 'objects');
    for (let i = 0; i < 18; i += 1) {
      deepDir = join(deepDir, `d${i}`);
    }
    mkdirSync(deepDir, { recursive: true });
    writeFileSync(join(deepDir, 'leaf'), 'x', 'utf8');
    await assert.rejects(
      () =>
        stageIsolatedBareGitDir({
          dotGitPath: join(repoDeep, '.git'),
          stagedGitDir: join(root, 'staged-deep'),
        }),
      (err: unknown) => isConnectorError(err, 'UNSAFE_GIT_DIRECTORY', 403),
    );

    // 9. Non-regular file (FIFO on POSIX) inside .git/objects and at .git/HEAD
    if (process.platform !== 'win32') {
      const repoFifoObj = join(root, 'repo-fifo-obj');
      mkdirSync(join(repoFifoObj, '.git', 'objects', 'aa'), { recursive: true });
      writeFileSync(join(repoFifoObj, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      execFileSync('mkfifo', [join(repoFifoObj, '.git', 'objects', 'aa', 'fifo-entry')]);
      await assert.rejects(
        () =>
          stageIsolatedBareGitDir({
            dotGitPath: join(repoFifoObj, '.git'),
            stagedGitDir: join(root, 'staged-fifo-obj'),
          }),
        (err: unknown) => isConnectorError(err, 'UNSAFE_GIT_DIRECTORY', 403),
      );

      const repoFifoHead = join(root, 'repo-fifo-head');
      mkdirSync(join(repoFifoHead, '.git'), { recursive: true });
      execFileSync('mkfifo', [join(repoFifoHead, '.git', 'HEAD')]);
      await assert.rejects(
        () =>
          stageIsolatedBareGitDir({
            dotGitPath: join(repoFifoHead, '.git'),
            stagedGitDir: join(root, 'staged-fifo-head'),
          }),
        (err: unknown) => isConnectorError(err, 'UNSAFE_GIT_DIRECTORY', 403),
      );
    }

    // 10. lstatOrNull returns null for missing entries
    assert.equal(await lstatOrNull(join(root, 'does-not-exist', 'nested')), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('stageIsolatedBareGitDir enforces MAX_STAGED_FILES and MAX_STAGED_BYTES with HTTP 413 across concurrent copies', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-git-stage-limits-'));
  try {
    const dotGit = join(root, 'repo', '.git');
    mkdirSync(join(dotGit, 'objects', 'aa'), { recursive: true });
    mkdirSync(join(dotGit, 'refs', 'heads'), { recursive: true });
    writeFileSync(join(dotGit, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    writeFileSync(join(dotGit, 'refs', 'heads', 'main'), `${'a'.repeat(40)}\n`, 'utf8');

    const payload = Buffer.alloc(16 * 1024, 0x42);
    for (let i = 0; i < 20; i += 1) {
      writeFileSync(join(dotGit, 'objects', 'aa', `obj-${String(i).padStart(2, '0')}`), payload);
    }

    // File count overflow -> HTTP 413 UNSAFE_GIT_DIRECTORY
    await assert.rejects(
      () =>
        stageIsolatedBareGitDir({
          dotGitPath: dotGit,
          stagedGitDir: join(root, 'staged-file-limit'),
          maxStagedFiles: 10,
          copyConcurrency: 8,
        }),
      (err: unknown) => isConnectorError(err, 'UNSAFE_GIT_DIRECTORY', 413),
    );

    // Byte total overflow across concurrent copies -> HTTP 413 UNSAFE_GIT_DIRECTORY
    await assert.rejects(
      () =>
        stageIsolatedBareGitDir({
          dotGitPath: dotGit,
          stagedGitDir: join(root, 'staged-byte-limit'),
          maxStagedBytes: 128 * 1024,
          copyConcurrency: 8,
        }),
      (err: unknown) => isConnectorError(err, 'UNSAFE_GIT_DIRECTORY', 413),
    );

    // Exact quota within limits succeeds with accurate counts and copy-isolated inodes
    const stagedOk = join(root, 'staged-ok');
    const result = await stageIsolatedBareGitDir({
      dotGitPath: dotGit,
      stagedGitDir: stagedOk,
      maxStagedFiles: 50,
      maxStagedBytes: 1024 * 1024,
      copyConcurrency: 8,
    });
    assert.equal(result.stagedFiles, 22);
    assert.equal(
      result.stagedBytes,
      20 * payload.length + 'ref: refs/heads/main\n'.length + 41,
    );

    const srcObjStat = statSync(join(dotGit, 'objects', 'aa', 'obj-00'));
    const dstObjStat = statSync(join(stagedOk, 'objects', 'aa', 'obj-00'));
    assert.notEqual(srcObjStat.ino, dstObjStat.ino, 'staged files must be copy-isolated, not hardlinked');
    assert.equal(dstObjStat.nlink, 1);
    if (process.platform !== 'win32') {
      assert.equal(statSync(stagedOk).mode & 0o777, 0o700);
      assert.equal(dstObjStat.mode & 0o777, 0o600);
      assert.equal(statSync(join(stagedOk, 'config')).mode & 0o777, 0o600);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pushBranchFromWorkspace halts staging on AbortSignal and removes askPassDir without leaking files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-git-stage-abort-'));
  const vaultDir = join(root, 'vault');
  const wsRoot = join(root, 'workspace');
  const repoDir = join(wsRoot, 'big-repo');
  mkdirSync(join(repoDir, '.git', 'refs', 'heads'), { recursive: true });
  mkdirSync(join(repoDir, '.git', 'objects', 'pack'), { recursive: true });
  writeFileSync(join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  writeFileSync(join(repoDir, '.git', 'refs', 'heads', 'main'), `${'1'.repeat(40)}\n`, 'utf8');

  // Create several multi-MB pack files so staging takes long enough to abort mid-flight
  const chunk = randomBytes(1024 * 1024);
  for (let i = 0; i < 16; i += 1) {
    const filePath = join(repoDir, '.git', 'objects', 'pack', `pack-${i}.pack`);
    writeFileSync(filePath, Buffer.concat([chunk, chunk]));
  }

  const listAskPassDirs = (): Set<string> =>
    new Set(readdirSync(tmpdir()).filter((entry) => entry.startsWith('hi0-git-askpass-')));

  const beforeDirs = listAskPassDirs();

  try {
    const vault = new HostConnectorVault({ dataDir: vaultDir, masterKey: randomBytes(32) });
    vault.setGitHubConnection({
      appId: 888,
      appSlug: 'hi0-abort-bot',
      installationId: 991,
      allowedRepos: ['acme/webapp'],
      secrets: { pem: TEST_GH_PEM },
    });

    let gitExecCalls = 0;
    const gh = new GitHubAppConnector({
      vault,
      getWorkspaceDir: () => wsRoot,
      fetchImpl: createMockGitHubFetch(),
      gitExecImpl: async () => {
        gitExecCalls += 1;
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });

    // 1. Pre-aborted signal rejects before staging or git exec
    const preAborted = new AbortController();
    preAborted.abort(new Error('cancelled-before-stage'));
    await assert.rejects(
      () =>
        gh.pushBranchFromWorkspace({
          repo: 'acme/webapp',
          branch: 'hi0/pre-abort',
          cwd: '/workspace/big-repo',
          signal: preAborted.signal,
        }),
      /cancelled-before-stage|abort/i,
    );
    assert.equal(gitExecCalls, 0);

    // 2. Mid-staging abort halts staging promptly and cleans up askPassDir
    const midAbort = new AbortController();
    const timer = setTimeout(() => {
      midAbort.abort(new Error('cancelled-mid-stage'));
    }, 5);
    try {
      await assert.rejects(
        () =>
          gh.pushBranchFromWorkspace({
            repo: 'acme/webapp',
            branch: 'hi0/mid-abort',
            cwd: '/workspace/big-repo',
            signal: midAbort.signal,
          }),
        /cancelled-mid-stage|abort/i,
      );
    } finally {
      clearTimeout(timer);
    }

    assert.equal(gitExecCalls, 0, 'git push must not execute when staging is aborted');
    const afterDirs = listAskPassDirs();
    const leaked = [...afterDirs].filter((d) => !beforeDirs.has(d));
    assert.deepEqual(leaked, [], `Leaked askPassDir entries after abort: ${leaked.join(', ')}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pushBranchFromWorkspace preserves 0700/0600 permissions, omits workspace config/hooks, and cleans up askPassDir after real git push', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-git-stage-push-'));
  const vaultDir = join(root, 'vault');
  const wsRoot = join(root, 'workspace');
  const repoDir = join(wsRoot, 'app-repo');
  const bareRemote = join(root, 'remote.git');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(bareRemote, { recursive: true });

  try {
    execFileSync('git', ['init', '--bare', bareRemote], { stdio: 'ignore' });
    execFileSync('git', ['init', repoDir], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test User']);
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
    writeFileSync(join(repoDir, 'hello.txt'), 'async staging works\n', 'utf8');
    execFileSync('git', ['-C', repoDir, 'add', 'hello.txt']);
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'initial commit'], { stdio: 'ignore' });

    const vault = new HostConnectorVault({ dataDir: vaultDir, masterKey: randomBytes(32) });
    vault.setGitHubConnection({
      appId: 889,
      appSlug: 'hi0-push-bot',
      installationId: 991,
      allowedRepos: ['acme/webapp'],
      secrets: { pem: TEST_GH_PEM },
    });

    let observedAskPassDir = '';
    const gh = new GitHubAppConnector({
      vault,
      getWorkspaceDir: () => wsRoot,
      fetchImpl: createMockGitHubFetch(),
      gitRemoteBase: 'https://github.com',
      gitExecImpl: async (req) => {
        observedAskPassDir = req.cwd;
        const stagedGitDir = req.env.GIT_DIR!;
        const askPassScript = req.env.GIT_ASKPASS!;
        assert.equal(existsSync(join(stagedGitDir, 'hooks')), false);
        assert.match(readFileSync(join(stagedGitDir, 'config'), 'utf8'), /bare = true/);
        if (process.platform !== 'win32') {
          assert.equal(statSync(observedAskPassDir).mode & 0o777, 0o700);
          assert.equal(statSync(stagedGitDir).mode & 0o777, 0o700);
          assert.equal(statSync(askPassScript).mode & 0o777, 0o700);
          assert.equal(statSync(join(stagedGitDir, 'config')).mode & 0o777, 0o600);
          assert.equal(statSync(join(stagedGitDir, 'HEAD')).mode & 0o777, 0o600);
        }
        const localArgs = [
          '-c',
          'protocol.file.allow=always',
          ...req.args.slice(0, -2),
          bareRemote,
          req.args[req.args.length - 1]!,
        ];
        execFileSync('git', localArgs, {
          cwd: req.cwd,
          env: req.env,
          stdio: 'pipe',
        });
        return { exitCode: 0, stdout: 'pushed', stderr: '' };
      },
    });

    const res = await gh.pushBranchFromWorkspace({
      repo: 'acme/webapp',
      branch: 'hi0/async-stage',
      cwd: '/workspace/app-repo',
    });
    assert.equal(res.ok, true);
    assert.ok(observedAskPassDir.length > 0);
    assert.equal(
      existsSync(observedAskPassDir),
      false,
      'askPassDir must be removed asynchronously in finally',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

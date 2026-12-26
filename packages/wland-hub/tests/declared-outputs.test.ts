import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, promises as fsPromises, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DeclaredOutputsStore,
  normalizeDeclaredOutputPath,
  parseWorkDeclaration,
} from '../src/index.js';
import type { LinkedHostFolder } from '../src/space-config.js';

test('normalizeDeclaredOutputPath normalizes workspace, host, and projects paths safely', () => {
  assert.deepEqual(normalizeDeclaredOutputPath('/workspace/out/solar/index.html'), {
    relPath: 'out/solar/index.html',
    canonicalPath: '/workspace/out/solar/index.html',
    area: 'out',
  });
  assert.deepEqual(normalizeDeclaredOutputPath('/host/my-repo/report.pdf'), {
    relPath: 'host/my-repo/report.pdf',
    canonicalPath: '/host/my-repo/report.pdf',
    area: 'user',
  });
  assert.equal(normalizeDeclaredOutputPath('../etc/passwd'), null);
  assert.equal(normalizeDeclaredOutputPath('/workspace/out/../../secret'), null);
  assert.equal(normalizeDeclaredOutputPath('/workspace/.hi0/tool-results/cm_1.json'), null);
  assert.equal(normalizeDeclaredOutputPath('.hi0/tool-results/cm_1.json'), null);
  assert.equal(normalizeDeclaredOutputPath('/workspace/.hi0/tool-results'), null);
});

test('parseWorkDeclaration accepts outputs with or without explicit action', () => {
  const onlyOutputs = parseWorkDeclaration({
    outputs: [{ path: '/workspace/out/solar/index.html', title: '太阳系交互网页' }],
  });
  assert.ok(onlyOutputs);
  assert.equal(onlyOutputs.action, 'continue_turn');
  assert.deepEqual(onlyOutputs.outputs, [
    { path: '/workspace/out/solar/index.html', title: '太阳系交互网页' },
  ]);

  const completed = parseWorkDeclaration({
    action: 'complete_turn',
    outputs: [{ path: 'out/report.pdf', title: 'Q3 调研报告' }],
  });
  assert.ok(completed);
  assert.equal(completed.action, 'continue_turn');
  assert.equal(completed.outputs?.[0]?.title, 'Q3 调研报告');
});

test('DeclaredOutputsStore enforces Strategy A purity, deduplicates updates, persists, and removes without deleting disk files', () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-declared-outputs-'));
  try {
    mkdirSync(join(wsDir, 'out', 'solar'), { recursive: true });
    writeFileSync(join(wsDir, 'out', 'solar', 'index.html'), '<h1>Solar</h1>');
    writeFileSync(join(wsDir, 'out', 'solar', 'style.css'), 'body{}');
    writeFileSync(join(wsDir, 'out', 'debug_01.png'), 'fake-png');

    const store = new DeclaredOutputsStore({ getSpaceDir: () => wsDir });

    // Before any declaration, Strategy A list is strictly empty (scratch/CSS/screenshots excluded!)
    assert.deepEqual(store.list(wsDir), []);

    // Declare ONLY the final webpage
    const t1 = 1_700_000_000_000;
    store.declareOutputs(
      [{ path: '/workspace/out/solar/index.html', title: '太阳系交互网页' }],
      {
        owner: { userId: 'claude-code', displayName: 'Claude Code', color: '#d97706' },
        now: t1,
        wsRoot: wsDir,
      },
    );

    const list1 = store.list(wsDir);
    assert.equal(list1.length, 1);
    assert.equal(list1[0].path, '/workspace/out/solar/index.html');
    assert.equal(list1[0].title, '太阳系交互网页');
    assert.equal(list1[0].createdAtMs, t1);
    assert.equal(list1[0].ownerDisplayName, 'Claude Code');

    // Re-declaring the same path preserves createdAtMs and updates title without duplicating
    const t2 = t1 + 60_000;
    store.declareOutputs(
      [{ path: 'out/solar/index.html', title: '太阳系 3D 交互网页' }],
      { now: t2, wsRoot: wsDir },
    );

    const list2 = store.list(wsDir);
    assert.equal(list2.length, 1);
    assert.equal(list2[0].title, '太阳系 3D 交互网页');
    assert.equal(list2[0].createdAtMs, t1);
    assert.ok(list2[0].mtimeMs >= t2);

    // Persisted cleanly across fresh store instance
    const reloaded = new DeclaredOutputsStore({ getSpaceDir: () => wsDir });
    const list3 = reloaded.list(wsDir);
    assert.equal(list3.length, 1);
    assert.equal(list3[0].title, '太阳系 3D 交互网页');

    // Removing from library keeps underlying file intact on disk
    assert.equal(reloaded.remove('/workspace/out/solar/index.html'), true);
    assert.equal(reloaded.list(wsDir).length, 0);
    assert.equal(existsSync(join(wsDir, 'out', 'solar', 'index.html')), true);
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('DeclaredOutputsStore.listAsync matches list() ordering and early-exits at limit = 6 with 200 records', async (t) => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-declared-outputs-async-'));
  try {
    mkdirSync(join(wsDir, 'out'), { recursive: true });
    const store = new DeclaredOutputsStore({ getSpaceDir: () => wsDir });
    const baseTime = 1_700_000_000_000;

    // Declare 200 live files with distinct createdAtMs values
    for (let i = 0; i < 200; i += 1) {
      const name = `item-${String(i).padStart(3, '0')}.txt`;
      writeFileSync(join(wsDir, 'out', name), `payload-${i}`);
      store.declareOutputs([{ path: `/workspace/out/${name}`, title: `Item ${i}` }], {
        now: baseTime + i * 1000,
        wsRoot: wsDir,
      });
    }

    // Reload from disk via a fresh store to exercise ensureLoadedAsync()
    const reloaded = new DeclaredOutputsStore({ getSpaceDir: () => wsDir });
    const statSpy = t.mock.method(fsPromises, 'stat');

    const top6Async = await reloaded.listAsync(wsDir, [], undefined, 6);
    assert.equal(top6Async.length, 6);
    assert.equal(statSpy.mock.callCount(), 6);
    assert.deepEqual(
      top6Async.map((o) => o.name),
      ['item-199.txt', 'item-198.txt', 'item-197.txt', 'item-196.txt', 'item-195.txt', 'item-194.txt'],
    );

    // Exact parity between listAsync() and synchronous list()
    const top6Sync = reloaded.list(wsDir, [], undefined, 6);
    assert.deepEqual(top6Async, top6Sync);

    const fullAsync = await reloaded.listAsync(wsDir, [], undefined, 120);
    const fullSync = reloaded.list(wsDir, [], undefined, 120);
    assert.equal(fullAsync.length, 120);
    assert.deepEqual(fullAsync, fullSync);

    // Removing 2 of the top 6 files should skip missing entries and still return 6 live items
    rmSync(join(wsDir, 'out', 'item-199.txt'));
    rmSync(join(wsDir, 'out', 'item-197.txt'));
    const filled6Async = await reloaded.listAsync(wsDir, [], undefined, 6);
    const filled6Sync = reloaded.list(wsDir, [], undefined, 6);
    assert.deepEqual(
      filled6Async.map((o) => o.name),
      ['item-198.txt', 'item-196.txt', 'item-195.txt', 'item-194.txt', 'item-193.txt', 'item-192.txt'],
    );
    assert.deepEqual(filled6Async, filled6Sync);
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('DeclaredOutputsStore.listAsync and list omit missing files, directories, missing roots, and escaping or dangling symlinks while supporting linked host folders', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'hi0-declared-outputs-sec-'));
  const wsDir = join(baseDir, 'space');
  const linkedDir = join(baseDir, 'linked-repo');
  const outsideDir = join(baseDir, 'outside');
  const missingLinkedDir = join(baseDir, 'does-not-exist-linked');
  try {
    mkdirSync(join(wsDir, 'out'), { recursive: true });
    mkdirSync(join(linkedDir, 'reports'), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    // Valid files in workspace and linked host folder
    writeFileSync(join(wsDir, 'out', 'valid.html'), '<h1>ok</h1>');
    writeFileSync(join(linkedDir, 'reports', 'summary.pdf'), 'pdf-bytes');
    writeFileSync(join(outsideDir, 'secret.txt'), 'top-secret');

    // Files that will later be deleted or replaced with a directory / symlinks
    writeFileSync(join(wsDir, 'out', 'deleted.txt'), 'will-delete');
    writeFileSync(join(wsDir, 'out', 'turned-dir'), 'will-become-dir');
    writeFileSync(join(wsDir, 'out', 'escape-link.txt'), 'will-become-escape-symlink');
    writeFileSync(join(wsDir, 'out', 'dangling-link.txt'), 'will-become-dangling-symlink');
    writeFileSync(join(linkedDir, 'reports', 'linked-escape.txt'), 'will-become-linked-escape');

    const linkedFolders: LinkedHostFolder[] = [
      {
        id: 'repo-1',
        name: 'Linked Repo',
        hostPath: linkedDir,
        mountName: 'repo',
        addedAt: new Date().toISOString(),
      },
      {
        id: 'missing-1',
        name: 'Missing Repo',
        hostPath: missingLinkedDir,
        mountName: 'missing-repo',
        addedAt: new Date().toISOString(),
      },
    ];

    const store = new DeclaredOutputsStore({ getSpaceDir: () => wsDir });
    const t0 = 1_700_000_000_000;
    store.declareOutputs(
      [
        { path: '/workspace/out/valid.html', title: 'Valid Workspace Output' },
        { path: '/host/repo/reports/summary.pdf', title: 'Linked Host Output' },
        { path: '/workspace/out/deleted.txt', title: 'Deleted Output' },
        { path: '/workspace/out/turned-dir', title: 'Turned Into Directory' },
        { path: '/workspace/out/escape-link.txt', title: 'Escaping Symlink' },
        { path: '/workspace/out/dangling-link.txt', title: 'Dangling Symlink' },
        { path: '/host/repo/reports/linked-escape.txt', title: 'Linked Escaping Symlink' },
        { path: '/host/missing-repo/missing.txt', title: 'Missing Linked Root Output' },
      ],
      { now: t0, wsRoot: wsDir, extraRoots: linkedFolders },
    );

    // Mutate disk state after declaration to exercise list/listAsync filtering
    rmSync(join(wsDir, 'out', 'deleted.txt'));
    rmSync(join(wsDir, 'out', 'turned-dir'));
    mkdirSync(join(wsDir, 'out', 'turned-dir'));
    rmSync(join(wsDir, 'out', 'escape-link.txt'));
    symlinkSync(join(outsideDir, 'secret.txt'), join(wsDir, 'out', 'escape-link.txt'));
    rmSync(join(wsDir, 'out', 'dangling-link.txt'));
    symlinkSync(join(wsDir, 'out', 'non-existent-target.txt'), join(wsDir, 'out', 'dangling-link.txt'));
    rmSync(join(linkedDir, 'reports', 'linked-escape.txt'));
    symlinkSync(join(outsideDir, 'secret.txt'), join(linkedDir, 'reports', 'linked-escape.txt'));

    const asyncItems = await store.listAsync(wsDir, linkedFolders);
    const syncItems = store.list(wsDir, linkedFolders);

    assert.deepEqual(
      asyncItems.map((o) => o.path),
      ['/workspace/out/valid.html', '/host/repo/reports/summary.pdf'],
    );
    assert.deepEqual(asyncItems, syncItems);

    // Non-existent workspace root omits all entries without throwing
    const missingWsRoot = join(baseDir, 'non-existent-space');
    assert.deepEqual(await store.listAsync(missingWsRoot, linkedFolders), [
      asyncItems[1],
    ]);
    assert.deepEqual(store.list(missingWsRoot, linkedFolders), [
      syncItems[1],
    ]);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('DeclaredOutputsStore.declareOutputsAsync serializes concurrent writes and supports removeAsync and clearAsync', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-declared-outputs-concurrent-'));
  try {
    mkdirSync(join(wsDir, 'out'), { recursive: true });
    const store = new DeclaredOutputsStore({ getSpaceDir: () => wsDir });
    const baseTime = 1_700_000_000_000;
    const total = 25;

    for (let i = 0; i < total; i += 1) {
      writeFileSync(join(wsDir, 'out', `doc-${i}.txt`), `body-${i}`);
    }

    await Promise.all(
      Array.from({ length: total }, (_, i) =>
        store.declareOutputsAsync(
          [{ path: `/workspace/out/doc-${i}.txt`, title: `Doc ${i}` }],
          { now: baseTime + i * 100, wsRoot: wsDir },
        ),
      ),
    );

    const raw = JSON.parse(await fsPromises.readFile(join(wsDir, '.hi0', 'outputs.json'), 'utf8')) as {
      version: number;
      items: Array<{ relPath: string; title: string }>;
    };
    assert.equal(raw.version, 1);
    assert.equal(raw.items.length, total);

    const reloaded = new DeclaredOutputsStore({ getSpaceDir: () => wsDir });
    const listed = await reloaded.listAsync(wsDir, [], undefined, 120);
    assert.equal(listed.length, total);

    // removeAsync persists without deleting disk file
    assert.equal(await reloaded.removeAsync('/workspace/out/doc-0.txt'), true);
    assert.equal(existsSync(join(wsDir, 'out', 'doc-0.txt')), true);
    const afterRemove = new DeclaredOutputsStore({ getSpaceDir: () => wsDir });
    assert.equal((await afterRemove.listAsync(wsDir, [], undefined, 120)).length, total - 1);

    // clearAsync empties persisted manifest
    await afterRemove.clearAsync();
    const afterClear = new DeclaredOutputsStore({ getSpaceDir: () => wsDir });
    assert.deepEqual(await afterClear.listAsync(wsDir, [], undefined, 120), []);
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('DeclaredOutputsStore.declareOutputsAsync rejects symlinked .hi0, symlinked outputs.json, directories, and escaping paths', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'hi0-declared-outputs-guard-'));
  const wsDir = join(baseDir, 'space');
  const outsideDir = join(baseDir, 'outside');
  try {
    mkdirSync(join(wsDir, 'out', 'nested-dir'), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(wsDir, 'out', 'good.txt'), 'ok');
    writeFileSync(join(outsideDir, 'secret.txt'), 'nope');
    symlinkSync(join(outsideDir, 'secret.txt'), join(wsDir, 'out', 'escape.txt'));

    const store = new DeclaredOutputsStore({ getSpaceDir: () => wsDir });
    const res = await store.declareOutputsAsync(
      [
        { path: '/workspace/out/nested-dir', title: 'Directory Should Reject' },
        { path: '/workspace/out/escape.txt', title: 'Escaping Symlink Should Reject' },
        { path: '../outside/secret.txt', title: 'Traversal Should Reject' },
        { path: '/workspace/out/good.txt', title: 'Good File' },
      ],
      { wsRoot: wsDir },
    );
    assert.deepEqual(
      res.map((r) => r.path),
      ['/workspace/out/good.txt'],
    );

    // Symlinked .hi0 directory must NOT be written through
    const symSpace = join(baseDir, 'sym-hi0-space');
    const symTarget = join(baseDir, 'sym-hi0-target');
    mkdirSync(join(symSpace, 'out'), { recursive: true });
    mkdirSync(symTarget, { recursive: true });
    writeFileSync(join(symSpace, 'out', 'a.txt'), 'a');
    symlinkSync(symTarget, join(symSpace, '.hi0'));

    const symStore = new DeclaredOutputsStore({ getSpaceDir: () => symSpace });
    await symStore.declareOutputsAsync([{ path: '/workspace/out/a.txt', title: 'A' }], { wsRoot: symSpace });
    assert.equal(existsSync(join(symTarget, 'outputs.json')), false);

    // Symlinked outputs.json must NOT be overwritten
    const symFileSpace = join(baseDir, 'sym-file-space');
    const outsideOutputs = join(baseDir, 'outside-outputs.json');
    mkdirSync(join(symFileSpace, 'out'), { recursive: true });
    mkdirSync(join(symFileSpace, '.hi0'), { recursive: true });
    writeFileSync(join(symFileSpace, 'out', 'b.txt'), 'b');
    writeFileSync(outsideOutputs, '{"sentinel":true}\n');
    symlinkSync(outsideOutputs, join(symFileSpace, '.hi0', 'outputs.json'));

    const symFileStore = new DeclaredOutputsStore({ getSpaceDir: () => symFileSpace });
    await symFileStore.declareOutputsAsync([{ path: '/workspace/out/b.txt', title: 'B' }], { wsRoot: symFileSpace });
    assert.equal(await fsPromises.readFile(outsideOutputs, 'utf8'), '{"sentinel":true}\n');
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('DeclaredOutputsStore.declareOutputsAsync guards queued writes against space directory switches', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'hi0-declared-outputs-switch-'));
  const spaceA = join(baseDir, 'space-a');
  const spaceB = join(baseDir, 'space-b');
  try {
    mkdirSync(join(spaceA, 'out'), { recursive: true });
    mkdirSync(join(spaceB, 'out'), { recursive: true });
    writeFileSync(join(spaceA, 'out', 'from-a.txt'), 'a');
    writeFileSync(join(spaceB, 'out', 'from-b.txt'), 'b');

    let activeSpace = spaceA;
    const store = new DeclaredOutputsStore({ getSpaceDir: () => activeSpace });

    // Start a write for spaceA, then immediately switch activeSpace to spaceB and write for spaceB
    const pendingA = store.declareOutputsAsync(
      [{ path: '/workspace/out/from-a.txt', title: 'From A' }],
      { wsRoot: spaceA },
    );
    activeSpace = spaceB;
    const pendingB = store.declareOutputsAsync(
      [{ path: '/workspace/out/from-b.txt', title: 'From B' }],
      { wsRoot: spaceB },
    );
    await Promise.all([pendingA, pendingB]);

    // spaceB must only contain from-b.txt (never contaminated by spaceA)
    const spaceBStore = new DeclaredOutputsStore({ getSpaceDir: () => spaceB });
    const spaceBItems = await spaceBStore.listAsync(spaceB);
    assert.deepEqual(
      spaceBItems.map((i) => i.path),
      ['/workspace/out/from-b.txt'],
    );
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

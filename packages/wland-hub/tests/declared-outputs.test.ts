import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DeclaredOutputsStore,
  normalizeDeclaredOutputPath,
  parseWorkDeclaration,
} from '../src/index.js';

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

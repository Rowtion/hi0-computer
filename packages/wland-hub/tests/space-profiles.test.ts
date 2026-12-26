import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHubServer, type VmController } from '../src/server.ts';
import {
  resolveSpaceUserStateDir,
  SpaceConfigManager,
} from '../src/space-config.ts';
import type { VmStatus } from '../src/vm-driver.ts';

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-hub-space-profiles-test-'));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function makeFakeVm(initialWorkspaceDir: string): {
  vm: VmController;
  events: string[];
  state: {
    running: boolean;
    waylandReady: boolean;
    workspaceDir: string;
    userStateDir: string;
    linkedFoldersCount: number;
    egressMode: string;
  };
} {
  const events: string[] = [];
  const state = {
    running: true,
    waylandReady: true,
    workspaceDir: initialWorkspaceDir,
    userStateDir: '',
    linkedFoldersCount: 0,
    egressMode: 'all',
  };

  const makeStatus = (): VmStatus => ({
    runtime: 'docker',
    vmName: 'hi0-computer',
    image: 'hi0-runtime:v1',
    guestArch: 'amd64',
    vmRunning: state.running,
    waylandReady: state.waylandReady,
    lifecycleState: state.running ? 'running' : 'stopped',
    firewallActive: true,
    blockedCidrs: [],
    workspaceDir: state.workspaceDir,
    apps: [],
  });

  const vm: VmController = {
    vmName: 'hi0-computer',
    async status() {
      return makeStatus();
    },
    async launchApp() {
      return { ok: true };
    },
    async reset() {
      events.push('reset');
      state.running = true;
      state.waylandReady = true;
      return makeStatus();
    },
    async ensureRunning() {
      events.push('ensureRunning');
      state.running = true;
      state.waylandReady = true;
      return makeStatus();
    },
    async start() {
      events.push('start');
      state.running = true;
      state.waylandReady = true;
      return makeStatus();
    },
    async stop() {
      events.push('stop');
      state.running = false;
      state.waylandReady = false;
      return makeStatus();
    },
    async switchSpaceProfile(target) {
      events.push(`switch:${target.workspaceDir}`);
      state.running = false;
      state.waylandReady = false;
      state.workspaceDir = target.workspaceDir;
      state.userStateDir = target.userStateDir ?? '';
      state.linkedFoldersCount = target.linkedFolders.length;
      state.egressMode = target.egressPolicy?.mode ?? 'all';
      if (target.startAfterSwitch !== false) {
        state.running = true;
        state.waylandReady = true;
      }
      return makeStatus();
    },
    setEgressPolicy(policy) {
      state.egressMode = policy.mode;
    },
    async applyNetworkEgressPolicy(policy) {
      state.egressMode = policy.mode;
      events.push(`egress:${policy.mode}`);
      return {
        ok: true,
        firewallActive: true,
        mode: policy.mode,
        allowedDomains: [...policy.allowedDomains],
      };
    },
  };

  return { vm, events, state };
}

test(
  'legacy single-space space.json migrates automatically to Default Space profile with zero data loss',
  withTempDir((dir) => {
    const baseDataDir = join(dir, 'app-support');
    const legacySpaceDir = join(dir, 'legacy-space');
    const linkedDir = join(dir, 'linked-docs');
    mkdirSync(baseDataDir, { recursive: true });
    mkdirSync(legacySpaceDir, { recursive: true });
    mkdirSync(linkedDir, { recursive: true });
    writeFileSync(join(legacySpaceDir, 'important.txt'), 'keep-me', 'utf8');

    // Write legacy v1 space.json without `spaces` or `activeSpaceId`
    writeFileSync(
      join(baseDataDir, 'space.json'),
      JSON.stringify({
        initialized: true,
        spaceDir: legacySpaceDir,
        linkedFolders: [
          {
            id: 'docs',
            name: 'Docs',
            hostPath: linkedDir,
            mountName: 'docs',
            addedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
      'utf8',
    );

    const mgr = new SpaceConfigManager(baseDataDir);
    assert.equal(mgr.migrateIfNeeded(), true);
    assert.equal(mgr.migrateIfNeeded(), false); // idempotent

    const state = mgr.getState();
    assert.equal(state.initialized, true);
    assert.equal(state.activeSpaceId, 'default');
    assert.equal(state.activeSpace.name, 'Default');
    assert.equal(state.activeSpace.spaceDir, legacySpaceDir);
    assert.equal(state.spaceDir, legacySpaceDir);
    assert.equal(state.linkedFolders.length, 1);
    assert.equal(state.linkedFolders[0].hostPath, linkedDir);
    assert.equal(state.spaces.length, 1);
    assert.equal(readFileSync(join(legacySpaceDir, 'important.txt'), 'utf8'), 'keep-me');

    // Default profile reuses existing <baseDataDir>/user-state; named profiles are isolated
    assert.equal(resolveSpaceUserStateDir(baseDataDir, 'default'), join(baseDataDir, 'user-state'));
    assert.equal(
      resolveSpaceUserStateDir(baseDataDir, 'client-api'),
      join(baseDataDir, 'spaces', 'client-api', 'user-state'),
    );
  }),
);

test(
  'SpaceConfigManager supports creating, renaming, persisting across restarts, and deleting 5+ named profiles',
  withTempDir((dir) => {
    const baseDataDir = join(dir, 'app-support');
    const defaultDir = join(dir, 'default-space');
    const mgr = new SpaceConfigManager(baseDataDir);
    mgr.selectSpace(defaultDir);

    const createdIds: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const folder = join(dir, `space-${i}`);
      const res = mgr.createSpace({
        name: `Project ${i}`,
        spaceDir: folder,
        networkEgress:
          i === 1
            ? { mode: 'none', allowedDomains: [] }
            : i === 2
              ? { mode: 'allowlist', allowedDomains: ['api.github.com'] }
              : { mode: 'all', allowedDomains: [] },
        preferredModelProvider: i === 1 ? 'ollama' : 'anthropic',
      });
      createdIds.push(res.space.id);
    }

    assert.equal(mgr.listSpaces().length, 6);

    // Restart SpaceConfigManager from disk and verify persistence
    const restarted = new SpaceConfigManager(baseDataDir);
    assert.equal(restarted.listSpaces().length, 6);
    const p1 = restarted.getSpaceById(createdIds[0]);
    assert.ok(p1);
    assert.equal(p1.networkEgress.mode, 'none');
    assert.equal(p1.preferredModelProvider, 'ollama');

    // Rename a profile
    const renamed = restarted.updateSpace(createdIds[0], { name: 'Research Sandbox' });
    assert.equal(renamed.space.name, 'Research Sandbox');

    // Attempting to delete active profile fails with CANNOT_DELETE_ACTIVE_SPACE
    assert.throws(
      () => restarted.deleteSpace('default'),
      (err: unknown) =>
        Boolean(err && typeof err === 'object' && (err as { code?: string }).code === 'CANNOT_DELETE_ACTIVE_SPACE'),
    );

    // Deleting an inactive profile succeeds
    const deleted = restarted.deleteSpace(createdIds[4]);
    assert.equal(deleted.deleted.id, createdIds[4]);
    assert.equal(restarted.listSpaces().length, 5);
  }),
);

test(
  'Hub /api/spaces endpoints support CRUD, cold-switch VM reuse, stop/start, missing-dir abort, and /api/status metadata',
  withTempDir(async (dir) => {
    const baseDataDir = join(dir, 'app-support');
    const defaultDir = join(dir, 'default-space');
    const clientApiDir = join(dir, 'client-api-space');
    const offlineDir = join(dir, 'offline-space');
    const spaceConfig = new SpaceConfigManager(baseDataDir);
    spaceConfig.selectSpace(defaultDir);

    const fakeVm = makeFakeVm(defaultDir);
    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      spaceConfig,
      workspaceDir: defaultDir,
      vm: fakeVm.vm,
      hostBrowser: null,
    });

    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${hub.sessionToken}`,
    };

    try {
      // 1. /api/status includes activeSpace metadata
      const statusRes = await fetch(`${hub.url}/api/status`, { headers });
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as {
        activeSpaceId: string;
        activeSpace: { id: string; name: string; spaceDir: string };
        spaces: Array<{ id: string }>;
      };
      assert.equal(statusBody.activeSpaceId, 'default');
      assert.equal(statusBody.activeSpace.name, 'Default');
      assert.equal(statusBody.activeSpace.spaceDir, defaultDir);
      assert.equal(statusBody.spaces.length, 1);

      // 2. Create Client API space with allowlist policy
      const createRes = await fetch(`${hub.url}/api/spaces`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: 'Client API',
          spaceDir: clientApiDir,
          networkEgress: { mode: 'allowlist', allowedDomains: ['api.anthropic.com'] },
          preferredModelProvider: 'anthropic',
        }),
      });
      assert.equal(createRes.status, 201);
      const createBody = (await createRes.json()) as {
        ok: boolean;
        space: { id: string; name: string; networkEgress: { mode: string } };
      };
      assert.equal(createBody.ok, true);
      assert.equal(createBody.space.id, 'client-api');
      assert.equal(createBody.space.networkEgress.mode, 'allowlist');

      // 3. Create Offline space
      const offlineRes = await fetch(`${hub.url}/api/spaces`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: 'Offline Lab',
          spaceDir: offlineDir,
          networkEgress: { mode: 'none', allowedDomains: [] },
        }),
      });
      assert.equal(offlineRes.status, 201);

      // 4. Deleting active space is blocked with 409 CANNOT_DELETE_ACTIVE_SPACE
      const delActiveRes = await fetch(`${hub.url}/api/spaces/default`, {
        method: 'DELETE',
        headers,
      });
      assert.equal(delActiveRes.status, 409);
      const delActiveBody = (await delActiveRes.json()) as { ok: boolean; code: string };
      assert.equal(delActiveBody.code, 'CANNOT_DELETE_ACTIVE_SPACE');

      // 5. Cold-switch to Client API
      const switchRes = await fetch(`${hub.url}/api/spaces/client-api/switch`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      assert.equal(switchRes.status, 200);
      const switchBody = (await switchRes.json()) as {
        ok: boolean;
        activeSpaceId: string;
        activeSpace: { id: string; name: string; spaceDir: string };
      };
      assert.equal(switchBody.ok, true);
      assert.equal(switchBody.activeSpaceId, 'client-api');
      assert.equal(fakeVm.state.workspaceDir, clientApiDir);
      assert.equal(fakeVm.state.userStateDir, join(baseDataDir, 'spaces', 'client-api', 'user-state'));
      assert.equal(fakeVm.state.egressMode, 'allowlist');
      assert.equal(fakeVm.state.running, true);

      // 6. Missing target directory aborts switch and keeps previous profile intact
      rmSync(offlineDir, { recursive: true, force: true });
      const badSwitchRes = await fetch(`${hub.url}/api/spaces/offline-lab/switch`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      assert.equal(badSwitchRes.status, 400);
      const badSwitchBody = (await badSwitchRes.json()) as { ok: boolean; code: string };
      assert.equal(badSwitchBody.code, 'SPACE_DIR_UNAVAILABLE');
      assert.equal(spaceConfig.getState().activeSpaceId, 'client-api');
      assert.equal(fakeVm.state.workspaceDir, clientApiDir);
      assert.equal(fakeVm.state.running, true);

      // 7. Stop and Start active Space
      const stopRes = await fetch(`${hub.url}/api/spaces/stop`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      assert.equal(stopRes.status, 200);
      assert.equal(fakeVm.state.running, false);

      const startRes = await fetch(`${hub.url}/api/spaces/start`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      assert.equal(startRes.status, 200);
      assert.equal(fakeVm.state.running, true);
      assert.equal(fakeVm.state.waylandReady, true);

      // 8. Deleting inactive Offline Lab succeeds
      const delInactiveRes = await fetch(`${hub.url}/api/spaces/offline-lab`, {
        method: 'DELETE',
        headers,
      });
      assert.equal(delInactiveRes.status, 200);
      assert.equal(existsSync(join(baseDataDir, 'space.json')), true);
    } finally {
      await hub.close();
    }
  }),
);

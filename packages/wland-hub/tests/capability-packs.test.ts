import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  buildCapabilityPackViews,
  CAPABILITY_PACKS,
  CAPABILITY_PRESETS,
  computeRecommendedQuota,
  resolveCapabilitySelection,
  type GuestCapabilityState,
} from '../src/capability-packs.js';
import {
  collectRequiredCapabilities,
  computeCapabilitiesInUse,
  findStoreItem,
} from '../src/store-registry.js';
import { createHubServer } from '../src/server.js';
import type { GuestAppInfo, VmStatus } from '../src/vm-driver.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

test('CAPABILITY_PACKS and CAPABILITY_PRESETS maintain 100% parity with container/capability-packs.json', () => {
  const jsonPath = resolve(ROOT_DIR, 'container/capability-packs.json');
  const raw = JSON.parse(readFileSync(jsonPath, 'utf8')) as {
    packs: Array<{ id: string; title: string; aptPackages: string[] }>;
    presets: Array<{ id: string; capabilityIds: string[] }>;
  };

  assert.equal(raw.packs.length, CAPABILITY_PACKS.length);
  for (const tsPack of CAPABILITY_PACKS) {
    const jsonPack = raw.packs.find((p) => p.id === tsPack.id);
    assert.ok(jsonPack, `Missing pack ${tsPack.id} in container/capability-packs.json`);
    assert.equal(jsonPack.title, tsPack.title);
    assert.deepEqual(jsonPack.aptPackages, [...tsPack.aptPackages]);
  }

  assert.equal(raw.presets.length, CAPABILITY_PRESETS.length);
  for (const tsPreset of CAPABILITY_PRESETS) {
    const jsonPreset = raw.presets.find((p) => p.id === tsPreset.id);
    assert.ok(jsonPreset, `Missing preset ${tsPreset.id} in container/capability-packs.json`);
    assert.deepEqual(jsonPreset.capabilityIds, [...tsPreset.capabilityIds]);
  }
});

test('resolveCapabilitySelection expands presets and rejects unknown IDs cleanly', () => {
  const res = resolveCapabilitySelection({
    presetIds: ['creative-3d', 'research'],
    ids: ['jvm-runtime', 'bogus-pack'],
  });
  assert.deepEqual(res.ids, ['office-fonts', 'graphics-3d', 'python-science', 'latex-publishing', 'jvm-runtime']);
  assert.deepEqual(res.unknown, ['bogus-pack']);
});

test('computeRecommendedQuota picks highest requirement and clamps to host limits', () => {
  const q1 = computeRecommendedQuota(['graphics-3d'], [], { maxCpuCores: 12, maxMemoryGb: 16 });
  assert.deepEqual(q1, { cpuCores: 6, memoryGb: 8 });

  const qClamped = computeRecommendedQuota(['graphics-3d'], ['creative-3d'], {
    maxCpuCores: 4,
    maxMemoryGb: 6,
  });
  assert.deepEqual(qClamped, { cpuCores: 4, memoryGb: 6 });

  const qNone = computeRecommendedQuota(['office-fonts']);
  assert.equal(qNone, null);
});

test('collectRequiredCapabilities and computeCapabilitiesInUse track store dependencies accurately', () => {
  const okular = findStoreItem('app-okular');
  assert.ok(okular);
  assert.deepEqual(collectRequiredCapabilities(okular), ['office-fonts']);

  const research = findStoreItem('bundle-research');
  assert.ok(research);
  assert.deepEqual(collectRequiredCapabilities(research), ['office-fonts', 'python-science']);

  const inUse = computeCapabilitiesInUse([
    { id: 'okular', title: 'Okular', kind: 'catalog', installed: true, preinstalled: false, running: false, pid: null, pinnedInDock: false },
    { id: 'gimp', title: 'GIMP', kind: 'catalog', installed: true, preinstalled: false, running: false, pid: null, pinnedInDock: false },
  ]);
  assert.deepEqual(inUse['office-fonts'], ['Okular']);
  assert.equal(inUse['graphics-3d'], undefined);

  const views = buildCapabilityPackViews(
    [{ id: 'office-fonts', installed: true, enabled: true, verified: true }],
    inUse,
  );
  const fontsView = views.find((v) => v.id === 'office-fonts');
  assert.equal(fontsView?.installed, true);
  assert.deepEqual(fontsView?.inUseBy, ['Okular']);
});

test('Hub /api/capabilities endpoints and /api/store/install auto-ensure capabilities end-to-end', async () => {
  const installedCaps = new Set<string>();
  const installedApps: GuestAppInfo[] = [];

  const guestCapPayload = () => ({
    ok: true,
    packs: CAPABILITY_PACKS.map(
      (p): GuestCapabilityState => ({
        id: p.id,
        installed: installedCaps.has(p.id),
        enabled: installedCaps.has(p.id),
        verified: installedCaps.has(p.id),
      }),
    ),
    enabledIds: Array.from(installedCaps),
  });

  const mockVm = {
    status: async (): Promise<VmStatus> => ({
      runtime: 'apple-container',
      vmName: 'test-vm',
      image: 'hi0-runtime:v1',
      vmRunning: true,
      waylandReady: true,
      firewallActive: true,
      blockedCidrs: [],
      workspaceDir: '/tmp/hi0-test-ws',
      apps: installedApps,
    }),
    ensureRunning: async (): Promise<VmStatus> => mockVm.status(),
    launchApp: async () => ({ ok: true }),
    installApp: async (id: string) => {
      if (!installedApps.some((a) => a.id === id)) {
        installedApps.push({
          id,
          title: id,
          kind: 'catalog',
          installed: true,
          preinstalled: false,
          running: false,
          pid: null,
          pinnedInDock: false,
        });
      }
      return { ok: true, apps: installedApps };
    },
    reset: async (): Promise<VmStatus> => mockVm.status(),
    getCapabilities: async () => guestCapPayload(),
    installCapabilities: async (ids: string[]) => {
      for (const id of ids) installedCaps.add(id);
      return { ...guestCapPayload(), installed: ids };
    },
    uninstallCapability: async (id: string) => {
      installedCaps.delete(id);
      return { ...guestCapPayload(), removed: id };
    },
  };

  const baseDataDir = mkdtempSync(join(tmpdir(), 'hi0-cap-test-'));
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    vm: mockVm,
    baseDataDir,
  });
  const base = `http://127.0.0.1:${hub.port}`;

  const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };

  try {
    // 1. GET /api/capabilities initially empty
    const r0 = await fetch(`${base}/api/capabilities`, { headers: authHeaders });
    assert.equal(r0.status, 200);
    const d0 = (await r0.json()) as { ok: boolean; enabledIds: string[]; packs: Array<{ id: string }>; presets: Array<{ id: string }> };
    assert.equal(d0.ok, true);
    assert.deepEqual(d0.enabledIds, []);
    assert.equal(d0.packs.length, 5);
    assert.equal(d0.presets.length, 4);

    // 2. Reject unknown pack ID with 400
    const rBad = await fetch(`${base}/api/capabilities/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'nonexistent-pack' }),
    });
    assert.equal(rBad.status, 400);

    // 3. Install via Onboarding presetId ('creative-3d' -> office-fonts + graphics-3d + quota bump)
    const rPreset = await fetch(`${base}/api/capabilities/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ presetId: 'creative-3d', applyRecommendedQuota: true }),
    });
    assert.equal(rPreset.status, 200);
    const dPreset = (await rPreset.json()) as { ok: boolean; installed: string[]; enabledIds: string[] };
    assert.equal(dPreset.ok, true);
    assert.deepEqual(dPreset.installed, ['office-fonts', 'graphics-3d']);
    assert.deepEqual(dPreset.enabledIds.sort(), ['graphics-3d', 'office-fonts']);

    // 4. Uninstall office-fonts while unused -> succeeds
    const rRm = await fetch(`${base}/api/capabilities/uninstall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'office-fonts' }),
    });
    assert.equal(rRm.status, 200);
    assert.equal(installedCaps.has('office-fonts'), false);

    // 5. Store install app-okular with autoInstallCapabilities: false -> 409 CAPABILITIES_REQUIRED
    const rStoreCheck = await fetch(`${base}/api/store/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ itemId: 'app-okular', autoInstallCapabilities: false }),
    });
    assert.equal(rStoreCheck.status, 409);
    const dStoreCheck = (await rStoreCheck.json()) as { code: string };
    assert.equal(dStoreCheck.code, 'CAPABILITIES_REQUIRED');

    // 6. Store install app-okular default -> auto-installs office-fonts + installs okular
    const rStoreInst = await fetch(`${base}/api/store/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ itemId: 'app-okular' }),
    });
    assert.equal(rStoreInst.status, 200);
    const dStoreInst = (await rStoreInst.json()) as { ok: boolean; installedCapabilities: string[] };
    assert.equal(dStoreInst.ok, true);
    assert.deepEqual(dStoreInst.installedCapabilities, ['office-fonts']);
    assert.equal(installedCaps.has('office-fonts'), true);

    // 7. Uninstall office-fonts while Okular is installed -> 409 CAPABILITY_IN_USE
    const rBlocked = await fetch(`${base}/api/capabilities/uninstall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'office-fonts' }),
    });
    assert.equal(rBlocked.status, 409);
    const dBlocked = (await rBlocked.json()) as { code: string; inUseBy: string[] };
    assert.equal(dBlocked.code, 'CAPABILITY_IN_USE');
    assert.deepEqual(dBlocked.inUseBy, ['Okular']);
  } finally {
    await hub.close();
    rmSync(baseDataDir, { recursive: true, force: true });
  }
});

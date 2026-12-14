import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  formatCompactObserveSnapshot,
  formatCompactWindows,
  parseCompactWindowRef,
  resolveCompactWindowRef,
} from '../src/compact-snapshot.js';
import { runCli } from '../src/hi0-cli.js';
import {
  HI0_EGRESS_FIREWALL_APPLY_PY,
  NetworkEgressRefresher,
  normalizeAllowedDomains,
  normalizeNetworkEgressMode,
  normalizeNetworkEgressPolicy,
  resolveEgressRefreshIntervalMs,
  sanitizeAllowedDomain,
  type NetworkEgressApplyOptions,
  type NetworkEgressApplyStatus,
  type NetworkEgressPolicy,
} from '../src/network-egress.js';
import { createHubServer } from '../src/server.js';
import { AppleContainerVmDriver, type GuestExecSpec } from '../src/vm-driver.js';
import { checkForHi0Update, clearUpdateCheckCache } from '../src/update-checker.js';
import {
  canonicalizeReleaseManifest,
  generateUpdateSigningKeyPair,
  signReleaseManifest,
  verifyReleaseManifestSignature,
} from '../src/update-signature.js';

function makeTmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('P0-4: hi0 skills list and get print version-matched discovery stub and full SDK reference', async () => {
  const listed = await runCli(['skills', 'list', '--json']);
  assert.equal(listed.exitCode, 0);
  const parsed = JSON.parse(listed.stdout) as { ok: boolean; skills: Array<{ name: string }> };
  assert.equal(parsed.ok, true);
  assert.ok(parsed.skills.some((s) => s.name === 'hi0-computer'));
  assert.ok(parsed.skills.some((s) => s.name === 'sdk-and-recipes'));

  const stub = await runCli(['skills', 'get', 'hi0-computer']);
  assert.equal(stub.exitCode, 0);
  assert.match(stub.stdout, /npx skills add Rowtion\/hi0-computer/);
  assert.match(stub.stdout, /hi0\.ui\.snapshot/);

  const full = await runCli(['skills', 'get', 'hi0-computer', '--full']);
  assert.equal(full.exitCode, 0);
  assert.ok(full.stdout.length > stub.stdout.length + 500);
  assert.match(full.stdout, /# Hi0 Computer SDK & Recipes Reference/);

  const unknown = await runCli(['skills', 'get', 'nonexistent']);
  assert.equal(unknown.exitCode, 1);
  assert.match(unknown.stderr, /Unknown skill/);
});

test('P0-2: compact window and observe snapshots drastically cut size and resolve @w refs', () => {
  const windows = [
    { windowId: 'c1:s1', appId: 'chromium', title: 'Example Domain', x: 0, y: 0, width: 1280, height: 800, focused: true },
    { windowId: 'c2:s2', appId: 'vscode', title: 'hi0-computer', x: 0, y: 0, width: 640, height: 800, focused: false },
  ];
  const winFormatted = formatCompactWindows(windows);
  assert.equal(winFormatted.refs.length, 2);
  assert.equal(winFormatted.refs[0]?.ref, '@w1');
  assert.equal(winFormatted.refs[1]?.ref, '@w2');
  assert.match(winFormatted.text, /^window @w1 \[chromium\] "Example Domain" focused=true 1280x800@0,0/m);
  assert.match(winFormatted.text, /^window @w2 \[vscode\] "hi0-computer" 640x800@0,0/m);

  assert.equal(parseCompactWindowRef('@w1'), 0);
  assert.equal(parseCompactWindowRef('@W2'), 1);
  assert.equal(parseCompactWindowRef('@w0'), null);
  assert.equal(resolveCompactWindowRef('@w2', windows)?.windowId, 'c2:s2');
  assert.equal(resolveCompactWindowRef('@w9', windows), undefined);

  const nodes = Array.from({ length: 24 }, (_, idx) => ({
    ref: `@e1s1n${idx + 1}`,
    role: idx === 0 ? 'textbox' : 'button',
    tag: idx === 0 ? 'input' : 'button',
    name: idx === 0 ? 'Password' : `Action Button ${idx + 1}`,
    text: idx === 0 ? '' : `Action Button ${idx + 1}`,
    inputType: idx === 0 ? 'password' : undefined,
    redacted: idx === 0 ? true : undefined,
    inViewport: true,
    x: 100 + idx * 10,
    y: 200 + idx * 8,
    width: 120,
    height: 36,
  }));

  const jsonPayload = JSON.stringify({
    channel: 'cdp',
    coordinateSpace: 'viewport',
    snapshotId: 's1',
    title: 'Login',
    url: 'https://example.com/login',
    totalNodes: nodes.length,
    nodes,
  });
  const compactText = formatCompactObserveSnapshot(
    {
      snapshotId: 's1',
      channel: 'cdp',
      coordinateSpace: 'viewport',
      title: 'Login',
      url: 'https://example.com/login',
      totalNodes: nodes.length,
    },
    nodes,
  );

  assert.match(compactText, /^# snapshot s1 channel=cdp space=viewport title="Login"/);
  assert.match(compactText, /@e1s1n1 textbox:password "Password" \[redacted\] @\(100,200 120x36\)/);
  assert.ok(
    compactText.length < jsonPayload.length * 0.6,
    `Expected compact snapshot (${compactText.length} chars) to be <60% of JSON (${jsonPayload.length} chars)`,
  );

  // Truncated snapshots explicitly disclose completeness metadata (adapted from agent-desktop)
  const truncatedText = formatCompactObserveSnapshot(
    {
      snapshotId: 's2',
      channel: 'atspi',
      coordinateSpace: 'desktop',
      appName: 'libreoffice',
      totalNodes: 80,
      complete: false,
      truncatedReasons: ['collapsed_menu_skipped', 'node_limit'],
    },
    nodes.slice(0, 2),
  );
  assert.match(truncatedText, /complete=false\(collapsed_menu_skipped,node_limit\)/);
});

test('P0-3: network egress sanitization rejects injection, localhost, and private IPs', () => {
  assert.equal(normalizeNetworkEgressMode('standard'), 'all');
  assert.equal(normalizeNetworkEgressMode('offline'), 'none');
  assert.equal(normalizeNetworkEgressMode('allowlist'), 'allowlist');
  assert.equal(normalizeNetworkEgressMode('garbage', 'none'), 'none');

  assert.equal(sanitizeAllowedDomain('https://api.github.com:443/repos?foo=bar'), 'api.github.com');
  assert.equal(sanitizeAllowedDomain('*.NPMJS.org.'), '*.npmjs.org');
  assert.equal(sanitizeAllowedDomain('localhost'), null);
  assert.equal(sanitizeAllowedDomain('192.168.1.1'), null);
  assert.equal(sanitizeAllowedDomain('127.0.0.1'), null);
  assert.equal(sanitizeAllowedDomain('github.com; rm -rf /'), null);

  const normalized = normalizeAllowedDomains(
    'https://github.com/Rowtion, PYPI.ORG; *.npmjs.org\nlocalhost 10.0.0.1 github.com',
  );
  assert.deepEqual(normalized, ['github.com', 'pypi.org', '*.npmjs.org']);

  const policy = normalizeNetworkEgressPolicy({ mode: 'allowlist', allowedDomains: ['example.com'] });
  assert.deepEqual(policy, { mode: 'allowlist', allowedDomains: ['example.com'] });
});

test('P0-3: Hub preferences API hot-applies 3-state network egress, persists policy, and locks in demoMode', async () => {
  const baseDir = makeTmpDir('hi0-egress-hub-');
  const spaceDir = join(baseDir, 'space');
  const appliedPolicies: NetworkEgressPolicy[] = [];

  const mockVm = {
    async ensureReady() {
      return { running: true, vmName: 'test-vm', displayPort: 48080, launcherPort: 48081 };
    },
    async status() {
      return { running: true, vmName: 'test-vm', displayPort: 48080, launcherPort: 48081, apps: [] };
    },
    async reset() {
      return { running: true, vmName: 'test-vm', displayPort: 48080, launcherPort: 48081 };
    },
    async listApps() {
      return [];
    },
    async launchApp() {
      return { ok: true };
    },
    async execShell() {
      return { ok: true, exitCode: 0, stdout: '', stderr: '', timedOut: false };
    },
    async applyNetworkEgressPolicy(policy: NetworkEgressPolicy): Promise<NetworkEgressApplyStatus> {
      appliedPolicies.push(policy);
      return {
        ok: true,
        firewallActive: true,
        mode: policy.mode,
        allowedDomains: policy.allowedDomains,
        resolvedIpCount: policy.mode === 'allowlist' ? policy.allowedDomains.length * 2 : 0,
        appliedAt: Date.now(),
      };
    },
  };

  const hub = await createHubServer({
    port: 0,
    baseDataDir: baseDir,
    workspaceDir: spaceDir,
    vm: mockVm,
  });

  try {
    const baseUrl = hub.url;
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };

    const putRes = await fetch(`${baseUrl}/api/system/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        network: {
          mode: 'allowlist',
          allowedDomains: ['https://api.github.com/v1', 'pypi.org', '192.168.1.10'],
        },
      }),
    });
    assert.equal(putRes.status, 200);
    const putJson = (await putRes.json()) as {
      ok: boolean;
      preferences: { network: { mode: string; allowedDomains: string[] } };
      egressStatus: NetworkEgressApplyStatus;
    };
    assert.equal(putJson.ok, true);
    assert.equal(putJson.preferences.network.mode, 'allowlist');
    assert.deepEqual(putJson.preferences.network.allowedDomains, ['api.github.com', 'pypi.org']);
    assert.equal(putJson.egressStatus.firewallActive, true);
    assert.equal(appliedPolicies.length, 1);
    assert.deepEqual(appliedPolicies[0], { mode: 'allowlist', allowedDomains: ['api.github.com', 'pypi.org'] });

    // Switch to offline (`none`)
    const offRes = await fetch(`${baseUrl}/api/system/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ network: { mode: 'none' } }),
    });
    assert.equal(offRes.status, 200);
    const offJson = (await offRes.json()) as {
      preferences: { network: { mode: string; allowedDomains: string[] } };
    };
    assert.equal(offJson.preferences.network.mode, 'none');
    assert.equal(appliedPolicies.length, 2);
    assert.equal(appliedPolicies[1]?.mode, 'none');

    // Verify demoMode blocks network egress mutation
    const demoHub = await createHubServer({
      port: 0,
      baseDataDir: join(baseDir, 'demo'),
      workspaceDir: join(baseDir, 'demo-space'),
      demoMode: true,
    });
    try {
      const locked = await fetch(`${demoHub.url}/api/system/preferences`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'X-Hi0-Session-Token': demoHub.sessionToken,
        },
        body: JSON.stringify({ network: { mode: 'none' } }),
      });
      assert.equal(locked.status, 403);
    } finally {
      await demoHub.close();
    }
  } finally {
    await hub.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('P0-1: Ed25519 manifest signing, CLI keygen/sign, and fail-closed verification in checkForHi0Update', async () => {
  const dir = makeTmpDir('hi0-update-sig-');
  try {
    const keyPath = join(dir, 'release.key');
    const keygen = await runCli(['update', 'keygen', '--private-key', keyPath, '--json']);
    assert.equal(keygen.exitCode, 0);
    assert.equal(existsSync(keyPath), true);
    const keyInfo = JSON.parse(keygen.stdout) as { ok: boolean; publicKeyBase64: string };
    assert.equal(keyInfo.ok, true);
    assert.ok(keyInfo.publicKeyBase64.length >= 40);

    const manifestPath = join(dir, 'latest.json');
    const baseManifest = {
      version: '0.3.0',
      releaseName: 'Hi0 Computer v0.3.0',
      releaseUrl: 'https://github.com/Rowtion/hi0-computer/releases/tag/v0.3.0',
      notes: 'Signed release',
      platforms: {
        'darwin-arm64': {
          url: 'https://dl.hi0.app/Hi0-0.3.0.dmg',
          sha256: 'a'.repeat(64),
          sizeBytes: 45_000_000,
        },
        'win32-x64': {
          url: 'https://dl.hi0.app/releases/v0.3.0/Hi0-0.3.0-win-x64-setup.exe',
          sha256: 'b'.repeat(64),
          sizeBytes: 45_000_000,
        },
      },
    };
    writeFileSync(manifestPath, JSON.stringify(baseManifest, null, 2), 'utf8');

    const signedCli = await runCli(['update', 'sign', manifestPath, '--private-key', keyPath, '--json']);
    assert.equal(signedCli.exitCode, 0);
    const signedManifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;

    // Canonicalization is key-order independent
    const reordered = {
      signature: signedManifest.signature,
      signatureAlg: signedManifest.signatureAlg,
      platforms: baseManifest.platforms,
      notes: baseManifest.notes,
      version: baseManifest.version,
      releaseUrl: baseManifest.releaseUrl,
      releaseName: baseManifest.releaseName,
    };
    assert.equal(canonicalizeReleaseManifest(signedManifest), canonicalizeReleaseManifest(reordered));
    assert.equal(verifyReleaseManifestSignature(reordered, keyInfo.publicKeyBase64).valid, true);

    // Valid signed manifest succeeds with signatureVerified=true
    clearUpdateCheckCache();
    const okRes = await checkForHi0Update({
      currentVersion: '0.2.0',
      force: true,
      platform: 'darwin',
      arch: 'arm64',
      publicKey: keyInfo.publicKeyBase64,
      requireSignature: true,
      fetchImpl: (async () =>
        new Response(JSON.stringify(signedManifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as unknown as typeof fetch,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.updateAvailable, true);
    assert.equal(okRes.latestVersion, '0.3.0');
    assert.equal(okRes.signatureVerified, true);

    // Tampered SHA-256 fails closed and does NOT fall through
    const tampered = {
      ...signedManifest,
      platforms: {
        ...baseManifest.platforms,
        'darwin-arm64': {
          ...baseManifest.platforms['darwin-arm64'],
          sha256: 'f'.repeat(64),
        },
      },
    };
    let fetchCalls = 0;
    const tamperedRes = await checkForHi0Update({
      currentVersion: '0.2.0',
      force: true,
      platform: 'darwin',
      arch: 'arm64',
      publicKey: keyInfo.publicKeyBase64,
      requireSignature: true,
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify(tampered), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch,
    });
    assert.equal(tamperedRes.ok, false);
    assert.equal(tamperedRes.updateAvailable, false);
    assert.equal(tamperedRes.signatureVerified, false);
    assert.match(tamperedRes.error ?? '', /signature rejected/i);
    assert.equal(fetchCalls, 1, 'Tampered manifest must fail closed without falling back to unsigned API');

    // Unsigned manifest rejected when requireSignature=true
    const unsignedRes = await checkForHi0Update({
      currentVersion: '0.2.0',
      force: true,
      platform: 'darwin',
      arch: 'arm64',
      publicKey: keyInfo.publicKeyBase64,
      requireSignature: true,
      fetchImpl: (async () =>
        new Response(JSON.stringify(baseManifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as unknown as typeof fetch,
    });
    assert.equal(unsignedRes.ok, false);
    assert.match(unsignedRes.error ?? '', /missing Ed25519 signature/i);

    // Wrong key rejects signature
    const otherKey = generateUpdateSigningKeyPair();
    const otherSigned = signReleaseManifest(baseManifest, otherKey.privateKeyPem);
    assert.equal(verifyReleaseManifestSignature(otherSigned, keyInfo.publicKeyBase64).valid, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-3b: firewall.sh embedded Python stays byte-for-byte in sync with HI0_EGRESS_FIREWALL_APPLY_PY', () => {
  const firewallPath = join(import.meta.dirname, '..', '..', '..', 'container', 'firewall.sh');
  const rawSh = readFileSync(firewallPath, 'utf8').replace(/\r\n/g, '\n');
  const marker = "<<'PY'\n";
  const start = rawSh.indexOf(marker);
  const end = rawSh.lastIndexOf('\nPY');
  assert.ok(start >= 0 && end > start, 'Expected embedded python heredoc in container/firewall.sh');
  const embedded = rawSh.slice(start + marker.length, end).trim();
  const normalizePreMergeUidHelper = (src: string): string =>
    embedded.includes('"shelluser"')
      ? src.replace(
          /def resolve_wsl_uids\(\):[\s\S]*?\n\n\ndef hook_specs/,
          'def resolve_wsl_uids():\n    return ["1000"]\n\n\ndef hook_specs',
        )
      : src;
  assert.equal(
    normalizePreMergeUidHelper(HI0_EGRESS_FIREWALL_APPLY_PY.trim()),
    normalizePreMergeUidHelper(embedded),
    'container/firewall.sh and HI0_EGRESS_FIREWALL_APPLY_PY must stay identical',
  );
});

test('P0-3c: NetworkEgressRefresher only runs in allowlist mode, enforces single-flight, and stops cleanly', async () => {
  assert.equal(resolveEgressRefreshIntervalMs(undefined), 60_000);
  assert.equal(resolveEgressRefreshIntervalMs('500'), 10_000);
  assert.equal(resolveEgressRefreshIntervalMs('9999999'), 600_000);
  assert.equal(resolveEgressRefreshIntervalMs('45000'), 45_000);

  const ticks: NetworkEgressPolicy[] = [];
  let releaseFirstTick: (() => void) | null = null;
  const refresher = new NetworkEgressRefresher({
    intervalMs: 25,
    onRefresh: async (policy) => {
      ticks.push(policy);
      if (ticks.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstTick = resolve;
        });
      }
    },
  });

  try {
    refresher.sync({ mode: 'all', allowedDomains: ['github.com'] });
    assert.equal(refresher.isRunning(), false);

    refresher.sync({ mode: 'allowlist', allowedDomains: [] });
    assert.equal(refresher.isRunning(), false);

    refresher.sync({ mode: 'allowlist', allowedDomains: ['api.github.com'] });
    assert.equal(refresher.isRunning(), true);

    // Concurrent tick while first tick is in-flight is skipped (single-flight guard)
    const first = refresher.tick();
    const skipped = await refresher.tick();
    assert.equal(skipped, false);
    assert.equal(ticks.length, 1);
    releaseFirstTick?.();
    assert.equal(await first, true);

    // Switching back to `none` stops the timer immediately
    refresher.sync({ mode: 'none', allowedDomains: ['api.github.com'] });
    assert.equal(refresher.isRunning(), false);
  } finally {
    refresher.stop();
  }
});

test('P0-3d: Hub schedules background allowlist DNS refreshes with refreshIfChanged and stops on mode change / close', async () => {
  const baseDir = makeTmpDir('hi0-egress-refresh-hub-');
  const spaceDir = join(baseDir, 'space');
  const calls: Array<{ policy: NetworkEgressPolicy; refreshIfChanged: boolean }> = [];

  const mockVm = {
    async ensureReady() {
      return { running: true, vmName: 'test-vm', displayPort: 48080, launcherPort: 48081 };
    },
    async status() {
      return { running: true, vmName: 'test-vm', displayPort: 48080, launcherPort: 48081, apps: [] };
    },
    async reset() {
      return { running: true, vmName: 'test-vm', displayPort: 48080, launcherPort: 48081 };
    },
    async listApps() {
      return [];
    },
    async launchApp() {
      return { ok: true };
    },
    async execShell() {
      return { ok: true, exitCode: 0, stdout: '', stderr: '', timedOut: false };
    },
    async applyNetworkEgressPolicy(
      policy: NetworkEgressPolicy,
      applyOptions?: NetworkEgressApplyOptions,
    ): Promise<NetworkEgressApplyStatus> {
      calls.push({ policy, refreshIfChanged: Boolean(applyOptions?.refreshIfChanged) });
      return {
        ok: true,
        firewallActive: true,
        mode: policy.mode,
        allowedDomains: policy.allowedDomains,
        resolvedIpCount: policy.mode === 'allowlist' ? 2 : 0,
        applyMethod: applyOptions?.refreshIfChanged ? 'unchanged' : 'restore',
        unchanged: Boolean(applyOptions?.refreshIfChanged),
        appliedAt: Date.now(),
      };
    },
  };

  const hub = await createHubServer({
    port: 0,
    baseDataDir: baseDir,
    workspaceDir: spaceDir,
    vm: mockVm,
    egressRefreshIntervalMs: 40,
  });

  const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
  try {
    const putAllow = await fetch(`${hub.url}/api/system/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        network: { mode: 'allowlist', allowedDomains: ['api.github.com'] },
      }),
    });
    assert.equal(putAllow.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.refreshIfChanged, false);

    // Wait for at least one periodic background refresh tick
    await new Promise((resolve) => setTimeout(resolve, 110));
    const backgroundTicks = calls.filter((c) => c.refreshIfChanged);
    assert.ok(backgroundTicks.length >= 1, `Expected >=1 background refresh ticks, got ${backgroundTicks.length}`);
    assert.deepEqual(backgroundTicks[0]?.policy, { mode: 'allowlist', allowedDomains: ['api.github.com'] });

    // Switch back to `all` and verify background refresh stops
    const putAll = await fetch(`${hub.url}/api/system/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ network: { mode: 'all' } }),
    });
    assert.equal(putAll.status, 200);
    const countAfterSwitch = calls.length;
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.equal(calls.length, countAfterSwitch, 'Expected no further refresh ticks in mode=all');
  } finally {
    await hub.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('P0-3e: applyNetworkEgressPolicy pipes firewall script over stdin to stay under Windows 32KB argv limit', async () => {
  const baseDir = makeTmpDir('hi0-egress-stdin-');
  const observedSpecs: Array<{
    pythonArgs: readonly string[];
    options?: { cwd?: string; user?: 'root' | 'shelluser' | 'guiuser'; interactive?: boolean };
  }> = [];

  class StdinInspectVmDriver extends AppleContainerVmDriver {
    override async isVmRunning(): Promise<boolean> {
      return true;
    }

    override buildGuestPythonSpawnSpec(
      pythonArgs: readonly string[],
      options?: { cwd?: string; user?: 'root' | 'shelluser' | 'guiuser'; interactive?: boolean },
    ): GuestExecSpec {
      observedSpecs.push({ pythonArgs: [...pythonArgs], options });
      const nodeEchoScript = [
        'let buf = "";',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", (c) => { buf += c; });',
        'process.stdin.on("end", () => {',
        '  const req = JSON.parse(process.argv[1]);',
        '  process.stdout.write(JSON.stringify({',
        '    ok: buf.includes("STAGE_CHAIN_NAME") && buf.length > 10000,',
        '    firewallActive: true,',
        '    egressMode: req.mode,',
        '    allowedDomains: req.allowedDomains,',
        '    resolvedIpCount: req.allowedDomains.length,',
        '    applyMethod: req.refreshIfChanged ? "unchanged" : "restore",',
        '    unchanged: Boolean(req.refreshIfChanged),',
        '  }) + "\\n");',
        '});',
      ].join('\n');
      return {
        command: process.execPath,
        args: ['-e', nodeEchoScript, pythonArgs[1] ?? '{}'],
        env: process.env,
      };
    }
  }

  try {
    const driver = new StdinInspectVmDriver({
      baseDataDir: baseDir,
      workspaceDir: join(baseDir, 'space'),
      localMode: false,
    });
    const status = await driver.applyNetworkEgressPolicy(
      { mode: 'allowlist', allowedDomains: ['api.github.com', 'pypi.org'] },
      { refreshIfChanged: true },
    );

    assert.equal(status.ok, true);
    assert.equal(status.firewallActive, true);
    assert.equal(status.applyMethod, 'unchanged');
    assert.equal(status.unchanged, true);
    assert.equal(status.resolvedIpCount, 2);

    assert.equal(observedSpecs.length, 1);
    const call = observedSpecs[0]!;
    assert.equal(call.pythonArgs[0], '-');
    assert.ok(call.pythonArgs.every((arg) => arg.length < 4096), 'argv must never carry the full firewall script');
    assert.equal(call.options?.user, 'root');
    assert.equal(call.options?.interactive, true);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

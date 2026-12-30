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
  loadFirewallScript,
  normalizeAllowedDomains,
  normalizeNetworkEgressMode,
  normalizeNetworkEgressPolicy,
  resolveFirewallScriptPath,
  sanitizeAllowedDomain,
  type NetworkEgressApplyOptions,
  type NetworkEgressApplyStatus,
  type NetworkEgressPolicy,
} from '../src/network-egress.js';
import { createHubServer, type VmController } from '../src/server.js';
import { AppleContainerVmDriver } from '../src/vm-driver.js';
import { WslVmDriver } from '../src/wsl-vm-driver.js';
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

test('P0-3: Hub preferences API hot-applies 3-state network egress and persists policy', async () => {
  const baseDir = makeTmpDir('hi0-egress-hub-');
  const spaceDir = join(baseDir, 'space');
  const appliedPolicies: NetworkEgressPolicy[] = [];

  const mockVmStatus = {
    runtime: 'apple-container' as const,
    vmName: 'test-vm',
    image: 'hi0-runtime:v1',
    vmRunning: false,
    waylandReady: true,
    workspaceDir: spaceDir,
    apps: [],
  };
  const mockVm: VmController = {
    async ensureRunning() {
      return mockVmStatus;
    },
    async status() {
      return mockVmStatus;
    },
    async reset() {
      return mockVmStatus;
    },
    async launchApp() {
      return { ok: true };
    },
    async execShell() {
      return { exitCode: 0, stdout: '', stderr: '', cwd: '/workspace', user: 'guiuser' };
    },
    async applyNetworkEgressPolicy(policy: NetworkEgressPolicy): Promise<NetworkEgressApplyStatus> {
      appliedPolicies.push(policy);
      return {
        ok: true,
        firewallActive: true,
        mode: policy.mode,
        allowedDomains: policy.allowedDomains,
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
          url: 'https://dl.hi0.dev/Hi0-0.3.0.dmg',
          sha256: 'a'.repeat(64),
          sizeBytes: 45_000_000,
        },
        'win32-x64': {
          url: 'https://dl.hi0.dev/releases/v0.3.0/Hi0-0.3.0-win-x64-setup.exe',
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

test('P0-3b: single-source firewall.py loads cleanly and stays byte-for-byte identical between container/firewall.py and dist/firewall.py', () => {
  const containerPath = join(import.meta.dirname, '..', '..', '..', 'container', 'firewall.py');
  const distPath = join(import.meta.dirname, '..', 'dist', 'firewall.py');
  const resolvedPath = resolveFirewallScriptPath();
  assert.ok(resolvedPath && existsSync(resolvedPath));
  const loaded = loadFirewallScript();
  const containerSrc = readFileSync(containerPath, 'utf8');
  assert.equal(loaded, containerSrc);
  if (existsSync(distPath)) {
    assert.equal(readFileSync(distPath, 'utf8'), containerSrc);
  }
});

test('P0-3e: applyNetworkEgressPolicy pipes single-source firewall.py over stdin to python3 -I - with JSON payload', async () => {
  const baseDir = makeTmpDir('hi0-egress-stdin-');
  const observedSpecs: Array<{
    args: readonly string[];
    stdin?: string;
  }> = [];

  class StdinInspectVmDriver extends AppleContainerVmDriver {
    override async isVmRunning(): Promise<boolean> {
      return true;
    }

    override async execGuestRootCommand(
      guestArgs: readonly string[],
      timeoutOrOptions: number | { timeoutMs?: number; stdin?: string; maxBufferBytes?: number } = 360_000,
    ): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string }> {
      const opts = typeof timeoutOrOptions === 'number' ? { timeoutMs: timeoutOrOptions } : timeoutOrOptions;
      observedSpecs.push({ args: [...guestArgs], stdin: opts?.stdin });
      const payload = JSON.parse(guestArgs[3] ?? '{}') as {
        mode?: string;
        allowedDomains?: string[];
        egressProxyPort?: number;
        hostGatewayIp?: string;
      };
      return {
        ok: true,
        exitCode: 0,
        stdout: `${JSON.stringify({
          ok: Boolean(opts?.stdin && opts.stdin.includes('HI0_EGRESS')),
          firewallActive: true,
          egressMode: payload.mode,
          allowedDomains: payload.allowedDomains ?? [],
          egressProxyHost: payload.hostGatewayIp ?? null,
          egressProxyPort: payload.egressProxyPort ?? null,
          applyMethod: 'restore',
        })}\n`,
        stderr: '',
      };
    }
  }

  try {
    const driver = new StdinInspectVmDriver({
      baseDataDir: baseDir,
      workspaceDir: join(baseDir, 'space'),
      localMode: false,
    });
    driver.setEgressProxyEndpoint({
      url: 'http://192.168.64.1:54321',
      hostGatewayIp: '192.168.64.1',
      port: 54321,
    });
    const status = await driver.applyNetworkEgressPolicy(
      { mode: 'allowlist', allowedDomains: ['api.github.com', 'pypi.org'] },
    );

    assert.equal(status.ok, true);
    assert.equal(status.firewallActive, true);
    assert.equal(status.applyMethod, 'restore');
    assert.equal(observedSpecs.length, 1);
    const call = observedSpecs[0]!;
    assert.deepEqual(call.args.slice(0, 3), ['python3', '-I', '-']);
    assert.ok(call.args.every((arg) => arg.length < 4096), 'argv must never carry the full firewall script');
    assert.equal(call.stdin, loadFirewallScript());
    const sentPayload = JSON.parse(call.args[3] ?? '{}') as Record<string, unknown>;
    assert.equal(sentPayload.displayPort, 48080);
    assert.equal(sentPayload.launcherPort, 48081);
    assert.equal(sentPayload.audioPort, 48082);

    const wslObservedSpecs: Array<{ args: readonly string[]; stdin?: string }> = [];
    class WslStdinInspectVmDriver extends WslVmDriver {
      override async isVmRunning(): Promise<boolean> {
        return true;
      }

      override async execGuestRootCommand(
        guestArgs: readonly string[],
        timeoutOrOptions: number | { timeoutMs?: number; stdin?: string; maxBufferBytes?: number } = 360_000,
      ): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string }> {
        const opts = typeof timeoutOrOptions === 'number' ? { timeoutMs: timeoutOrOptions } : timeoutOrOptions;
        wslObservedSpecs.push({ args: [...guestArgs], stdin: opts?.stdin });
        return {
          ok: true,
          exitCode: 0,
          stdout: `${JSON.stringify({ ok: true, firewallActive: true, applyMethod: 'restore' })}\n`,
          stderr: '',
        };
      }
    }

    const wslDriver = new WslStdinInspectVmDriver({
      baseDataDir: baseDir,
      workspaceDir: join(baseDir, 'space'),
      localMode: false,
      displayPort: 19080,
      launcherPort: 19081,
      audioPort: 19082,
    });
    const wslStatus = await wslDriver.applyNetworkEgressPolicy({ mode: 'none', allowedDomains: [] });
    assert.equal(wslStatus.ok, true);
    assert.equal(wslObservedSpecs.length, 1);
    const wslPayload = JSON.parse(wslObservedSpecs[0]!.args[3] ?? '{}') as Record<string, unknown>;
    assert.equal(wslPayload.displayPort, 19080);
    assert.equal(wslPayload.launcherPort, 19081);
    assert.equal(wslPayload.audioPort, 19082);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('P0-3f: waitForGuestReadyUnlocked uses progressive 50ms->250ms backoff and passes refreshIfChanged + skipRunningCheck', async () => {
  const baseDir = makeTmpDir('hi0-ready-backoff-');
  const recordedSleeps: number[] = [];
  const recordedApplyCalls: Array<{
    policy: NetworkEgressPolicy;
    options?: NetworkEgressApplyOptions;
  }> = [];
  let healthAttempts = 0;

  class BackoffInspectVmDriver extends AppleContainerVmDriver {
    override async ensureSystemStarted(): Promise<void> {}
    protected override async ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }> {
      return { recreated: false };
    }

    protected override async sleep(ms: number): Promise<void> {
      recordedSleeps.push(ms);
    }

    protected override async fetchGuestHealth() {
      healthAttempts += 1;
      if (healthAttempts <= 5) {
        return null;
      }
      return {
        waylandReady: true,
        firewallActive: true,
        blockedCidrs: ['10.0.0.0/8'],
        apps: [],
      };
    }

    override async applyNetworkEgressPolicy(
      policy: NetworkEgressPolicy,
      applyOptions?: NetworkEgressApplyOptions,
    ): Promise<NetworkEgressApplyStatus> {
      recordedApplyCalls.push({ policy, options: applyOptions });
      return {
        ok: true,
        firewallActive: true,
        mode: policy.mode,
        allowedDomains: policy.allowedDomains,
        blockedCidrs: ['10.0.0.0/8'],
        applyMethod: 'unchanged',
        unchanged: true,
        appliedAt: Date.now(),
      };
    }
  }

  try {
    const driver = new BackoffInspectVmDriver({
      baseDataDir: baseDir,
      workspaceDir: join(baseDir, 'space'),
      localMode: false,
    });
    const status = await driver.ensureRunning();
    assert.equal(status.waylandReady, true);
    assert.equal(status.firewallActive, true);
    assert.deepEqual(recordedSleeps, [50, 100, 200, 250, 250]);
    assert.equal(recordedApplyCalls.length, 1);
    assert.deepEqual(recordedApplyCalls[0]?.options, {
      refreshIfChanged: true,
      skipRunningCheck: true,
    });
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('P0-3g: applyNetworkEgressPolicy bypasses isVmRunning() only when skipRunningCheck is true', async () => {
  const baseDir = makeTmpDir('hi0-skip-running-check-');
  let runningCheckCount = 0;
  const observedPayloads: Array<Record<string, unknown>> = [];

  class RunningCheckVmDriver extends AppleContainerVmDriver {
    override async isVmRunning(): Promise<boolean> {
      runningCheckCount += 1;
      return false;
    }

    override async execGuestRootCommand(
      guestArgs: readonly string[],
    ): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string }> {
      const payload = JSON.parse(guestArgs[3] ?? '{}') as Record<string, unknown>;
      observedPayloads.push(payload);
      return {
        ok: true,
        exitCode: 0,
        stdout: `${JSON.stringify({
          ok: true,
          firewallActive: true,
          mode: payload.mode ?? 'all',
          allowedDomains: [],
          applyMethod: 'unchanged',
          unchanged: true,
        })}\n`,
        stderr: '',
      };
    }
  }

  try {
    const driver = new RunningCheckVmDriver({
      baseDataDir: baseDir,
      workspaceDir: join(baseDir, 'space'),
      localMode: false,
    });

    const skippedBecauseStopped = await driver.applyNetworkEgressPolicy({
      mode: 'all',
      allowedDomains: [],
    });
    assert.equal(runningCheckCount, 1);
    assert.equal(skippedBecauseStopped.firewallActive, false);
    assert.equal(observedPayloads.length, 0);

    const fastPath = await driver.applyNetworkEgressPolicy(
      { mode: 'all', allowedDomains: [] },
      { refreshIfChanged: true, skipRunningCheck: true },
    );
    assert.equal(runningCheckCount, 1, 'skipRunningCheck: true must bypass isVmRunning()');
    assert.equal(fastPath.ok, true);
    assert.equal(fastPath.firewallActive, true);
    assert.equal(fastPath.applyMethod, 'unchanged');
    assert.equal(observedPayloads.length, 1);
    assert.equal(observedPayloads[0]?.refreshIfChanged, true);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { connect as netConnect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import {
  HostEgressProxy,
  isChromeHousekeepingHost,
  type EgressViolationEvent,
} from '../src/egress-proxy.js';
import {
  buildHostBrowserLaunchArgs,
  clearStaleBrowserSingletonLocks,
  detectHostBrowser,
  getHostBrowserPidFilePath,
  HOST_BROWSER_DISABLED_FEATURES,
  isHostBrowserDisabled,
  readHostBrowserPidFile,
  reapOrphanedHostBrowser,
  writeHostBrowserPidFile,
} from '../src/host-browser-launcher.js';
import {
  decodeHostBrowserFrame,
  DEFAULT_HOST_BROWSER_IDLE_MS,
  DEFAULT_HOST_BROWSER_SCREENCAST_QUALITY,
  encodeHostBrowserFrame,
  HOST_BROWSER_BLOCKED_FETCH_PATTERNS,
  HOST_BROWSER_FRAME_CODEC_JPEG,
  HOST_BROWSER_FRAME_HEADER_BYTES,
  HOST_BROWSER_FRAME_MAGIC,
  HostBrowserManager,
  isForbiddenHostBrowserTargetUrl,
  parseJpegDimensions,
  resolveCdpEditCommands,
  resolveSafeHostBrowserDownloadsDir,
  validateHostBrowserCdpCommand,
  validateHostBrowserNavigationUrl,
  type HostBrowserFrameEvent,
} from '../src/host-browser-manager.js';
import type { NetworkEgressPolicy } from '../src/network-egress.js';

function httpViaProxy(
  proxyPort: number,
  targetUrl: string,
  hostHeader: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method: 'GET',
        path: targetUrl,
        headers: { Host: hostHeader },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function connectViaProxy(proxyPort: number, authority: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = netConnect({ host: '127.0.0.1', port: proxyPort });
    let buf = '';
    sock.once('connect', () => {
      sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    sock.on('data', (c) => {
      buf += c.toString('utf8');
      if (buf.includes('\r\n\r\n')) {
        sock.end();
      }
    });
    sock.once('close', () => resolve(buf));
    sock.once('error', reject);
  });
}

// ---------------------------------------------------------------------------
// 1. Launcher discovery & launch args unit tests
// ---------------------------------------------------------------------------

test('detectHostBrowser supports HI0_HOST_BROWSER=0 disable, HI0_HOST_BROWSER_BIN override, and cross-platform priority', () => {
  const existing = new Set([
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Arc.app/Contents/MacOS/Arc',
    '/custom/bin/my-chromium',
  ]);
  const existsMock = (p: string) => existing.has(p);

  // Disabled via HI0_HOST_BROWSER=0
  assert.equal(isHostBrowserDisabled({ HI0_HOST_BROWSER: '0' }), true);
  assert.equal(isHostBrowserDisabled({ HI0_HOST_BROWSER: 'false' }), true);
  assert.equal(isHostBrowserDisabled({ HI0_HOST_BROWSER: '1' }), false);
  assert.equal(
    detectHostBrowser({
      platform: 'darwin',
      env: { HI0_HOST_BROWSER: '0', HI0_HOST_BROWSER_BIN: '/custom/bin/my-chromium' },
      existsSyncImpl: existsMock,
    }),
    null,
  );

  // Explicit HI0_HOST_BROWSER_BIN override wins over platform defaults
  const overrideRes = detectHostBrowser({
    platform: 'darwin',
    env: { HI0_HOST_BROWSER_BIN: '/custom/bin/my-chromium' },
    existsSyncImpl: existsMock,
  });
  assert.ok(overrideRes);
  assert.equal(overrideRes.path, '/custom/bin/my-chromium');
  assert.equal(overrideRes.source, 'env');
  assert.equal(overrideRes.kind, 'chromium');

  // Invalid explicit HI0_HOST_BROWSER_BIN fails closed instead of silently picking another browser
  assert.equal(
    detectHostBrowser({
      platform: 'darwin',
      env: { HI0_HOST_BROWSER_BIN: '/nonexistent/chrome' },
      existsSyncImpl: existsMock,
    }),
    null,
  );

  // macOS priority: Chrome -> Edge -> Brave -> Chromium (Arc.app is excluded because it breaks --headless=new)
  const mac1 = detectHostBrowser({ platform: 'darwin', env: {}, existsSyncImpl: existsMock });
  assert.equal(mac1?.kind, 'chrome');

  const macNoChrome = new Set(existing);
  macNoChrome.delete('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  const mac2 = detectHostBrowser({
    platform: 'darwin',
    env: {},
    existsSyncImpl: (p) => macNoChrome.has(p),
  });
  assert.equal(mac2?.kind, 'edge');

  macNoChrome.delete('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  assert.equal(
    detectHostBrowser({ platform: 'darwin', env: {}, existsSyncImpl: (p) => macNoChrome.has(p) })
      ?.kind,
    'brave',
  );

  macNoChrome.delete('/Applications/Brave Browser.app/Contents/MacOS/Brave Browser');
  assert.equal(
    detectHostBrowser({ platform: 'darwin', env: {}, existsSyncImpl: (p) => macNoChrome.has(p) })
      ?.kind,
    'chromium',
  );

  macNoChrome.delete('/Applications/Chromium.app/Contents/MacOS/Chromium');
  assert.equal(
    detectHostBrowser({ platform: 'darwin', env: {}, existsSyncImpl: (p) => macNoChrome.has(p) }),
    null,
    'Arc.app must NOT be auto-detected on macOS',
  );

  // Windows priority: Google Chrome -> Microsoft Edge -> Brave (prefer clean Chrome over Edge quirks)
  const winPaths = new Set([
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
  ]);
  const winEnv = {
    PROGRAMFILES: 'C:\\Program Files',
    'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local',
  };
  assert.equal(
    detectHostBrowser({
      platform: 'win32',
      env: winEnv,
      existsSyncImpl: (p) => winPaths.has(p),
    })?.kind,
    'chrome',
  );
  winPaths.delete('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
  assert.equal(
    detectHostBrowser({
      platform: 'win32',
      env: winEnv,
      existsSyncImpl: (p) => winPaths.has(p),
    })?.kind,
    'edge',
  );
  winPaths.delete('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
  assert.equal(
    detectHostBrowser({
      platform: 'win32',
      env: winEnv,
      existsSyncImpl: (p) => winPaths.has(p),
    })?.kind,
    'brave',
  );

  // Linux priority: chromium -> google-chrome -> microsoft-edge
  const linuxPaths = new Set(['/usr/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/microsoft-edge']);
  const linuxEnv = { PATH: '/usr/bin:/bin' };
  assert.equal(
    detectHostBrowser({
      platform: 'linux',
      env: linuxEnv,
      existsSyncImpl: (p) => linuxPaths.has(p),
    })?.kind,
    'chromium',
  );
  linuxPaths.delete('/usr/bin/chromium');
  assert.equal(
    detectHostBrowser({
      platform: 'linux',
      env: linuxEnv,
      existsSyncImpl: (p) => linuxPaths.has(p),
    })?.kind,
    'chrome',
  );
  linuxPaths.delete('/usr/bin/google-chrome');
  assert.equal(
    detectHostBrowser({
      platform: 'linux',
      env: linuxEnv,
      existsSyncImpl: (p) => linuxPaths.has(p),
    })?.kind,
    'edge',
  );
});

test('buildHostBrowserLaunchArgs enforces all security & anti-telemetry flags and validates inputs', () => {
  const args = buildHostBrowserLaunchArgs({
    profileDir: '/tmp/hi0-isolated-profile',
    egressBrowserPort: 45123,
  });

  const expectedRequired = [
    '--headless=new',
    '--force-device-scale-factor=2',
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--user-data-dir=/tmp/hi0-isolated-profile',
    '--proxy-server=http://127.0.0.1:45123',
    '--proxy-bypass-list=<-loopback>',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-component-extensions-with-background-pages',
    '--disable-updater-scheduler',
    '--no-service-autorun',
    '--disable-default-apps',
    '--disable-domain-reliability',
    '--disable-sync',
    '--disable-extensions',
    '--disable-client-side-phishing-detection',
    `--disable-features=${HOST_BROWSER_DISABLED_FEATURES}`,
    '--window-size=1280,800',
  ];

  assert.ok(
    HOST_BROWSER_DISABLED_FEATURES.split(',').includes('MacAppCodeSignClone'),
    'HOST_BROWSER_DISABLED_FEATURES must disable MacAppCodeSignClone on macOS',
  );

  for (const flag of expectedRequired) {
    assert.ok(args.includes(flag), `Missing required launch flag: ${flag}`);
  }
  assert.equal(args.at(-1), 'about:blank');

  assert.throws(() => buildHostBrowserLaunchArgs({ profileDir: '', egressBrowserPort: 8080 }));
  assert.throws(() => buildHostBrowserLaunchArgs({ profileDir: '/tmp/p', egressBrowserPort: 0 }));
  assert.throws(() =>
    buildHostBrowserLaunchArgs({ profileDir: '/tmp/p', egressBrowserPort: 70000 }),
  );
});

// ---------------------------------------------------------------------------
// 2. Strict URL scheme guard unit tests
// ---------------------------------------------------------------------------

test('validateHostBrowserNavigationUrl allows only http:, https:, and about:blank', () => {
  assert.deepEqual(validateHostBrowserNavigationUrl('about:blank'), {
    ok: true,
    url: 'about:blank',
  });
  assert.deepEqual(validateHostBrowserNavigationUrl('  ABOUT:BLANK  '), {
    ok: true,
    url: 'about:blank',
  });

  const okHttp = validateHostBrowserNavigationUrl('http://example.com/docs?q=1');
  assert.equal(okHttp.ok, true);
  const okHttps = validateHostBrowserNavigationUrl('https://github.com/hi0');
  assert.equal(okHttps.ok, true);

  const rejected = [
    '',
    '   ',
    'file:///etc/hosts',
    'FILE:///etc/passwd',
    'file://localhost/workspace/index.html',
    'chrome://settings',
    'chrome://flags',
    'chrome-extension://abcdefghijklmnop/popup.html',
    'devtools://devtools/bundled/inspector.html',
    'view-source:https://example.com',
    'javascript:alert(1)',
    'JAVASCRIPT:void(0)',
    'data:text/html,<h1>x</h1>',
    'blob:https://example.com/1234',
    'vbscript:msgbox(1)',
    'about:srcdoc',
    'about:settings',
    'ftp://example.com/file',
    'https://user:secret@example.com/',
    'https://example.com/\r\nX-Injected: 1',
    '/etc/hosts',
    'example.com',
  ];

  for (const bad of rejected) {
    const res = validateHostBrowserNavigationUrl(bad);
    assert.equal(res.ok, false, `Expected URL to be rejected: ${JSON.stringify(bad)}`);
  }
});

test('validateHostBrowserCdpCommand, blocked fetch patterns, and forbidden target URL guard block chrome:// and fence tampering', () => {
  const patterns = HOST_BROWSER_BLOCKED_FETCH_PATTERNS.map((p) => p.urlPattern);
  assert.ok(patterns.includes('file://*'));
  assert.ok(patterns.includes('chrome://*'));
  assert.ok(patterns.includes('chrome-untrusted://*'));
  assert.ok(patterns.includes('chrome-extension://*'));
  assert.ok(patterns.includes('devtools://*'));
  assert.ok(patterns.includes('view-source:*'));

  assert.equal(validateHostBrowserCdpCommand('Page.navigate', { url: 'https://example.com' }).ok, true);
  assert.equal(validateHostBrowserCdpCommand('Page.navigate', { url: 'about:blank' }).ok, true);
  assert.equal(validateHostBrowserCdpCommand('Target.createTarget', { url: 'https://example.com' }).ok, true);
  assert.equal(validateHostBrowserCdpCommand('Runtime.evaluate', { expression: '1+1' }).ok, true);

  for (const [method, params] of [
    ['Page.navigate', { url: 'chrome://version' }],
    ['Page.navigate', { url: 'chrome://settings' }],
    ['Page.navigate', { url: 'chrome-untrusted://media-app' }],
    ['Page.navigate', { url: 'file:///etc/hosts' }],
    ['Page.navigate', { url: 'javascript:alert(1)' }],
    ['Target.createTarget', { url: 'chrome://version' }],
    ['Target.createTarget', { url: 'file:///etc/hosts' }],
    ['Fetch.disable', {}],
    ['Fetch.enable', { patterns: [] }],
    ['Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: '/tmp/escape' }],
    ['Page.setDownloadBehavior', { behavior: 'allow', downloadPath: '/tmp/escape' }],
  ] as Array<[string, Record<string, unknown>]>) {
    const res = validateHostBrowserCdpCommand(method, params);
    assert.equal(res.ok, false, `Expected ${method}(${JSON.stringify(params)}) to be rejected`);
  }

  assert.equal(isForbiddenHostBrowserTargetUrl('chrome://version'), true);
  assert.equal(isForbiddenHostBrowserTargetUrl('chrome-untrusted://print'), true);
  assert.equal(isForbiddenHostBrowserTargetUrl('file:///etc/hosts'), true);
  assert.equal(isForbiddenHostBrowserTargetUrl('devtools://devtools/bundled/inspector.html'), true);
  assert.equal(isForbiddenHostBrowserTargetUrl('chrome-extension://abc/index.html'), true);
  assert.equal(isForbiddenHostBrowserTargetUrl('view-source:https://example.com'), true);
  assert.equal(isForbiddenHostBrowserTargetUrl('chrome-error://chromewebdata/'), false);
  assert.equal(isForbiddenHostBrowserTargetUrl('about:blank'), false);
  assert.equal(isForbiddenHostBrowserTargetUrl('https://example.com/'), false);
});

// ---------------------------------------------------------------------------
// 3. Binary frame codec unit tests
// ---------------------------------------------------------------------------

test('encodeHostBrowserFrame and decodeHostBrowserFrame conform to 10-byte wire header spec', () => {
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  const seq = 0x8000002a; // > 2^31 to validate unsigned uint32BE encoding
  const packet = encodeHostBrowserFrame(1280, 800, seq, fakeJpeg);

  assert.equal(packet.length, HOST_BROWSER_FRAME_HEADER_BYTES + fakeJpeg.length);
  assert.equal(packet[0], HOST_BROWSER_FRAME_MAGIC); // 0x48 ('H')
  assert.equal(packet[1], HOST_BROWSER_FRAME_CODEC_JPEG); // 0x01
  assert.equal(packet.readUInt16BE(2), 1280);
  assert.equal(packet.readUInt16BE(4), 800);
  assert.equal(packet.readUInt32BE(6), seq);
  assert.deepEqual(packet.subarray(10), fakeJpeg);

  const decoded = decodeHostBrowserFrame(packet);
  assert.ok(decoded);
  assert.equal(decoded.magic, 0x48);
  assert.equal(decoded.codec, 0x01);
  assert.equal(decoded.width, 1280);
  assert.equal(decoded.height, 800);
  assert.equal(decoded.seq, seq);
  assert.deepEqual(decoded.jpeg, fakeJpeg);

  // Invalid / truncated packets return null
  assert.equal(decodeHostBrowserFrame(Buffer.alloc(9)), null);
  const badMagic = Buffer.from(packet);
  badMagic[0] = 0x47;
  assert.equal(decodeHostBrowserFrame(badMagic), null);
  const badCodec = Buffer.from(packet);
  badCodec[1] = 0x02;
  assert.equal(decodeHostBrowserFrame(badCodec), null);
});

// ---------------------------------------------------------------------------
// 4. Egress proxy browserPort source tagging & Chrome housekeeping suppression
// ---------------------------------------------------------------------------

test('HostEgressProxy browserPort tags source="browser", shares single policy/store, and suppresses Chrome housekeeping noise', async () => {
  let policy: NetworkEgressPolicy = { mode: 'allowlist', allowedDomains: ['*.allowed.example'] };
  const recordedCallbacks: EgressViolationEvent[] = [];

  const proxy = new HostEgressProxy({
    getPolicy: () => policy,
    onViolation: (ev) => recordedCallbacks.push(ev),
    lookupImpl: async (host) => {
      if (host === 'imds.allowed.example') {
        return [{ address: '169.254.169.254', family: 4 }];
      }
      return [{ address: '93.184.216.34', family: 4 }];
    },
  });

  const { port: containerPort } = await proxy.start();
  const { port: browserPort } = await proxy.startBrowserListener();
  assert.ok(browserPort > 0 && browserPort !== containerPort);
  assert.equal(proxy.getBrowserPort(), browserPort);
  assert.equal(proxy.getStatus().browserPort, browserPort);
  assert.equal(proxy.getStatus().browserRunning, true);

  try {
    // 1. Verify narrow housekeeping classifier does NOT include user-navigable Google hosts
    assert.equal(isChromeHousekeepingHost('clients2.google.com'), true);
    assert.equal(isChromeHousekeepingHost('update.googleapis.com'), true);
    assert.equal(isChromeHousekeepingHost('optimizationguide-pa.googleapis.com'), true);
    assert.equal(isChromeHousekeepingHost('safebrowsing.googleapis.com'), true);
    assert.equal(isChromeHousekeepingHost('componentupdater.chromium.org'), true);
    assert.equal(isChromeHousekeepingHost('accounts.google.com'), false);
    assert.equal(isChromeHousekeepingHost('www.google.com'), false);
    assert.equal(isChromeHousekeepingHost('example.com'), false);

    // 2. Chrome housekeeping probes on browserPort are 403-rejected with ZERO recorded alerts
    for (const noiseHost of [
      'clients2.google.com',
      'update.googleapis.com',
      'optimizationguide-pa.googleapis.com',
      'safebrowsing.googleapis.com',
      'componentupdater.chromium.org',
    ]) {
      const connectRes = await connectViaProxy(browserPort, `${noiseHost}:443`);
      assert.match(connectRes, /^HTTP\/1\.1 403 Forbidden/, `Expected 403 for ${noiseHost}`);
      const httpRes = await httpViaProxy(browserPort, `http://${noiseHost}/probe`, noiseHost);
      assert.equal(httpRes.status, 403, `Expected HTTP 403 for ${noiseHost}`);
    }
    assert.equal(proxy.getViolations().length, 0, 'Housekeeping probes must not pollute violationStore');
    assert.equal(recordedCallbacks.length, 0, 'Housekeeping probes must not fire onViolation');

    // 3. Same housekeeping host on primary containerPort STILL records source="container"
    const containerNoise = await connectViaProxy(containerPort, 'update.googleapis.com:443');
    assert.match(containerNoise, /^HTTP\/1\.1 403 Forbidden/);
    assert.equal(proxy.getViolations().length, 1);
    assert.equal(proxy.getViolations()[0]?.source, 'container');
    assert.equal(proxy.getViolations()[0]?.host, 'update.googleapis.com');

    // 4. User-navigable sites (e.g. accounts.google.com) on browserPort ARE recorded with source="browser"
    const accountsRes = await connectViaProxy(browserPort, 'accounts.google.com:443');
    assert.match(accountsRes, /^HTTP\/1\.1 403 Forbidden/);
    const lastEv = proxy.getViolations().at(-1);
    assert.equal(lastEv?.source, 'browser');
    assert.equal(lastEv?.host, 'accounts.google.com');
    assert.equal(lastEv?.reason, 'domain_not_allowlisted');

    // 5. Loopback / *.hi0.localhost / IPv6 [::1] / IMDS on browserPort are strictly 403-blocked & tagged source="browser"
    policy = { mode: 'all', allowedDomains: [] };
    for (const [label, authority] of [
      ['127.0.0.1', '127.0.0.1:1108'],
      ['localhost', 'localhost:1108'],
      ['demo.hi0.localhost', 'demo.hi0.localhost:1108'],
      ['[::1]', '[::1]:1108'],
      ['169.254.169.254', '169.254.169.254:80'],
    ]) {
      const res = await connectViaProxy(browserPort, authority);
      assert.match(res, /^HTTP\/1\.1 403 Forbidden/, `Expected ${label} blocked on browserPort`);
      const ev = proxy.getViolations().at(-1);
      assert.equal(ev?.source, 'browser', `Expected source=browser for ${label}`);
      assert.equal(ev?.reason, 'resolved_address_denied', `Expected resolved_address_denied for ${label}`);
    }

    // Also verify HTTP forward on [::1] and demo.hi0.localhost
    const httpV6 = await httpViaProxy(browserPort, 'http://[::1]:1108/api/status', '[::1]:1108');
    assert.equal(httpV6.status, 403);
    assert.equal(proxy.getViolations().at(-1)?.source, 'browser');
    assert.equal(proxy.getViolations().at(-1)?.reason, 'resolved_address_denied');

    const httpHi0 = await httpViaProxy(
      browserPort,
      'http://demo.hi0.localhost:1108/secret',
      'demo.hi0.localhost:1108',
    );
    assert.equal(httpHi0.status, 403);
    assert.equal(proxy.getViolations().at(-1)?.source, 'browser');
    assert.equal(proxy.getViolations().at(-1)?.reason, 'resolved_address_denied');

    // 6. Housekeeping probes stay suppressed even in mode="all"
    const countBefore = proxy.getViolations().length;
    const allModeNoise = await connectViaProxy(browserPort, 'clients2.google.com:443');
    assert.match(allModeNoise, /^HTTP\/1\.1 403 Forbidden/);
    assert.equal(proxy.getViolations().length, countBefore);
  } finally {
    await proxy.stop();
    assert.equal(proxy.getBrowserPort(), null);
    assert.equal(proxy.getStatus().running, false);
    assert.equal(proxy.getStatus().browserRunning, false);
  }
});

// ---------------------------------------------------------------------------
// 5. Real Headless Chromium Integration Test
// ---------------------------------------------------------------------------

const DETECTED_HOST_BROWSER = detectHostBrowser();

test(
  'Real HostBrowserManager integration: zero SSRF hits, file:// ERR_BLOCKED_BY_CLIENT, trusted input, JPEG screencast, clean teardown',
  {
    skip: DETECTED_HOST_BROWSER
      ? false
      : 'No supported Chromium-family host browser binary installed on this machine',
    timeout: 45_000,
  },
  async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'hi0-host-browser-int-'));
    const profileDir = join(tempRoot, 'profile');
    const downloadsDir = join(tempRoot, 'downloads');

    // Ephemeral local secret servers (IPv4 + optional IPv6) that MUST receive 0 hits
    let secretHits = 0;
    const secretHitPaths: string[] = [];
    const secretServerV4 = createServer((req, res) => {
      secretHits += 1;
      secretHitPaths.push(`v4:${req.url ?? ''}`);
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('TOP_SECRET_HOST_TOKEN');
    });
    secretServerV4.on('upgrade', (req, socket) => {
      secretHits += 1;
      secretHitPaths.push(`v4-ws:${req.url ?? ''}`);
      socket.destroy();
    });
    await new Promise<void>((r) => secretServerV4.listen(0, '127.0.0.1', r));
    const secretPortV4 = (secretServerV4.address() as { port: number }).port;

    let secretServerV6: ReturnType<typeof createServer> | null = null;
    let secretPortV6 = secretPortV4;
    try {
      const srv6 = createServer((req, res) => {
        secretHits += 1;
        secretHitPaths.push(`v6:${req.url ?? ''}`);
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('TOP_SECRET_HOST_TOKEN_V6');
      });
      srv6.on('upgrade', (req, socket) => {
        secretHits += 1;
        secretHitPaths.push(`v6-ws:${req.url ?? ''}`);
        socket.destroy();
      });
      await new Promise<void>((resolve, reject) => {
        srv6.once('error', reject);
        srv6.listen(0, '::1', () => {
          srv6.off('error', reject);
          resolve();
        });
      });
      secretServerV6 = srv6;
      secretPortV6 = (srv6.address() as { port: number }).port;
    } catch {
      // IPv6 loopback disabled on host; still probe [::1]:secretPortV4 through proxy
    }

    // Production-hardened HostEgressProxy (allowLoopbackForTest is strictly FALSE)
    const egressProxy = new HostEgressProxy({
      getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    });
    await egressProxy.startBrowserListener(0);

    const manager = new HostBrowserManager({
      profileDir,
      downloadsDir,
      egressProxy,
      viewport: { width: 1280, height: 800, dpr: 1 },
    });

    let launchedPid: number | null = null;

    try {
      // A. Lazy-start invariant: 0 MB when idle (getStatus / listTabs / cdpTargets do NOT spawn Chrome)
      const idleStatus = manager.getStatus();
      assert.equal(idleStatus.available, true);
      assert.equal(idleStatus.running, false);
      assert.equal(idleStatus.pid, null);
      assert.equal(idleStatus.tabCount, 0);
      assert.equal((await manager.listTabs()).tabs.length, 0);
      assert.equal((await manager.cdpTargets()).length, 0);
      assert.equal(manager.isRunning(), false);

      // B. First use lazy-starts Chrome with 1 clean tab
      const opened = await manager.newTab();
      assert.equal(opened.ok, true);
      assert.equal(opened.backend, 'host-cdp');
      assert.equal(opened.tabs.length, 1);
      const tabId = opened.activeTabId!;
      assert.ok(tabId);
      const runningStatus = manager.getStatus();
      assert.equal(runningStatus.running, true);
      assert.ok(typeof runningStatus.pid === 'number' && runningStatus.pid > 0);
      launchedPid = runningStatus.pid;

      // C. Strict URL scheme guard rejects non-http(s)/about:blank on navigate & newTab
      for (const badUrl of [
        'file:///etc/hosts',
        'chrome://settings',
        'javascript:alert(1)',
        'data:text/html,<h1>nope</h1>',
      ]) {
        const navBad = await manager.navigate(tabId, badUrl);
        assert.equal(navBad.ok, false, `Expected navigate(${badUrl}) rejected`);
        const newBad = await manager.newTab(badUrl);
        assert.equal(newBad.ok, false, `Expected newTab(${badUrl}) rejected`);
      }

      // D. Central CDP security guard blocks chrome://, file://, Target.createTarget, Fetch.disable,
      //    and external Browser.setDownloadBehavior BEFORE dispatching to Chrome
      for (const [method, params] of [
        ['Page.navigate', { url: 'file:///etc/hosts' }],
        ['Page.navigate', { url: 'chrome://version' }],
        ['Page.navigate', { url: 'chrome://settings' }],
        ['Page.navigate', { url: 'chrome-untrusted://media-app' }],
        ['Target.createTarget', { url: 'chrome://version' }],
        ['Fetch.disable', {}],
        ['Fetch.enable', { patterns: [] }],
        ['Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: '/tmp/escape' }],
      ] as Array<[string, Record<string, unknown>]>) {
        const blocked = await manager.cdpCommand(method, params, tabId);
        assert.equal(
          blocked.ok,
          false,
          `Expected cdpCommand(${method}, ${JSON.stringify(params)}) rejected`,
        );
      }
      const blockedBatch = await manager.cdpBatch(
        [{ method: 'Page.navigate', params: { url: 'chrome://version' } }],
        tabId,
      );
      assert.equal(blockedBatch.ok, false, 'Expected cdpBatch with chrome://version rejected');

      // Also verify the live in-page Fetch.enable fence blocks file:///etc/hosts reads on tab 1
      const tab1FileFetch = await manager.cdpCommand<{ result?: { value?: string } }>(
        'Runtime.evaluate',
        {
          expression: `(async () => {
            try {
              const r = await fetch('file:///etc/hosts');
              return 'UNEXPECTED:' + r.status;
            } catch (e) {
              return 'BLOCKED:' + String(e && e.message || e);
            }
          })()`,
          returnByValue: true,
          awaitPromise: true,
        },
        tabId,
      );
      assert.equal(tab1FileFetch.ok, true);
      assert.ok(
        String(tab1FileFetch.result?.result?.value ?? '').startsWith('BLOCKED:'),
        `Expected in-page file:///etc/hosts fetch blocked on tab 1, got ${JSON.stringify(tab1FileFetch.result)}`,
      );

      // Verify current URL never escaped to chrome://
      const urlCheck = await manager.cdpCommand<{ result?: { value?: string } }>(
        'Runtime.evaluate',
        { expression: 'window.location.href', returnByValue: true },
        tabId,
      );
      assert.equal(urlCheck.ok, true);
      assert.equal(urlCheck.result?.result?.value, 'about:blank');

      // Return to clean about:blank for DOM probes
      const blankRes = await manager.navigate(tabId, 'about:blank');
      assert.equal(blankRes.ok, true);
      await new Promise((r) => setTimeout(r, 150));

      // E. Anti-SSRF proof: 0 hits to local ephemeral secret server across
      //    127.0.0.1 / localhost / demo.hi0.localhost / [::1] / WebSocket / <img>
      const ssrfProbeExpr = `(async () => {
        const results = {};
        const probeFetch = async (name, url) => {
          try {
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), 10000);
            const r = await fetch(url, { signal: ctrl.signal });
            const txt = await r.text().catch(() => '');
            clearTimeout(t);
            if (r.status === 403 && !txt.includes('TOP_SECRET_HOST_TOKEN')) {
              results[name] = 'BLOCKED:http_403';
            } else {
              results[name] = 'UNEXPECTED_SUCCESS:' + r.status + ':' + txt.slice(0, 40);
            }
          } catch (e) {
            results[name] = 'BLOCKED:' + String(e && e.message || e);
          }
        };
        const probeFetchNoCors = async (name, url) => {
          try {
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), 10000);
            const r = await fetch(url, { mode: 'no-cors', signal: ctrl.signal });
            clearTimeout(t);
            // Proxy returns 403 -> browser wraps as opaque status 0 without hitting target
            results[name] = r.type === 'opaque' && r.status === 0 ? 'BLOCKED:opaque_403' : 'UNEXPECTED:' + r.status;
          } catch (e) {
            results[name] = 'BLOCKED:' + String(e && e.message || e);
          }
        };
        const probeWs = (name, url) => new Promise((resolve) => {
          let done = false;
          const finish = (v) => { if (!done) { done = true; results[name] = v; resolve(); } };
          const timer = setTimeout(() => finish('BLOCKED:timeout'), 10000);
          try {
            const ws = new WebSocket(url);
            ws.onopen = () => { clearTimeout(timer); ws.close(); finish('UNEXPECTED_OPEN'); };
            ws.onerror = () => { clearTimeout(timer); finish('BLOCKED:ws_error'); };
            ws.onclose = () => { clearTimeout(timer); finish('BLOCKED:ws_close'); };
          } catch (e) {
            clearTimeout(timer);
            finish('BLOCKED:' + String(e));
          }
        });
        const probeImg = (name, url) => new Promise((resolve) => {
          const img = new Image();
          const timer = setTimeout(() => { results[name] = 'BLOCKED:timeout'; resolve(); }, 10000);
          img.onload = () => { clearTimeout(timer); results[name] = 'UNEXPECTED_LOAD'; resolve(); };
          img.onerror = () => { clearTimeout(timer); results[name] = 'BLOCKED:img_error'; resolve(); };
          img.src = url;
        });

        await Promise.all([
          probeFetch('ipv4', 'http://127.0.0.1:${secretPortV4}/secret-ipv4'),
          probeFetchNoCors('ipv4_nocors', 'http://127.0.0.1:${secretPortV4}/secret-ipv4-nocors'),
          probeFetch('localhost', 'http://localhost:${secretPortV4}/secret-localhost'),
          probeFetch('hi0_localhost', 'http://demo.hi0.localhost:${secretPortV4}/secret-hi0'),
          probeFetch('ipv6', 'http://[::1]:${secretPortV6}/secret-ipv6'),
          probeWs('ws_ipv4', 'ws://127.0.0.1:${secretPortV4}/secret-ws'),
          probeWs('ws_localhost', 'ws://localhost:${secretPortV4}/secret-ws-local'),
          probeImg('img_ipv4', 'http://127.0.0.1:${secretPortV4}/secret-img.png'),
          probeImg('img_hi0', 'http://demo.hi0.localhost:${secretPortV4}/secret-img-hi0.png'),
        ]);
        return results;
      })()`;

      const probeEval = await manager.cdpCommand<{ result?: { value?: Record<string, string> } }>(
        'Runtime.evaluate',
        { expression: ssrfProbeExpr, awaitPromise: true, returnByValue: true },
        tabId,
      );
      assert.equal(probeEval.ok, true, `SSRF probe eval failed: ${probeEval.error}`);
      const probeResults = probeEval.result?.result?.value ?? {};
      for (const [vec, status] of Object.entries(probeResults)) {
        assert.match(status, /^BLOCKED:/, `SSRF vector ${vec} was NOT blocked: ${status}`);
      }
      assert.equal(
        secretHits,
        0,
        `Local ephemeral secret server received ${secretHits} direct hit(s): ${secretHitPaths.join(', ')}`,
      );

      // Confirm egressProxy recorded browser-sourced SSRF violations
      const violations = egressProxy.getViolations();
      assert.ok(
        violations.length >= 4,
        `Expected >=4 browser egress violations, got ${violations.length}; probes=${JSON.stringify(probeResults)}`,
      );
      assert.ok(
        violations.every((v) => v.source === 'browser'),
        'Every recorded violation must carry source="browser"',
      );
      assert.ok(
        violations.every((v) => !isChromeHousekeepingHost(v.host)),
        'No Chrome housekeeping host should appear in EgressViolationStore',
      );

      // F. Trusted input test (isTrusted === true) for mouse click, wheel, and keyboard
      const setupDomExpr = `(() => {
        document.body.innerHTML = '';
        document.body.style.margin = '0';
        document.body.style.background = '#1e293b';
        window.__hi0Events = { clicks: [], wheels: [], keys: [] };

        const btn = document.createElement('button');
        btn.id = 'test-btn';
        btn.textContent = 'Click Me';
        btn.style.cssText = 'position:fixed;left:40px;top:40px;width:160px;height:48px;font-size:16px;';
        btn.addEventListener('click', (e) => {
          window.__hi0Events.clicks.push({ isTrusted: e.isTrusted, x: e.clientX, y: e.clientY });
        });
        document.body.appendChild(btn);

        const inp = document.createElement('input');
        inp.id = 'test-input';
        inp.type = 'text';
        inp.style.cssText = 'position:fixed;left:40px;top:120px;width:240px;height:36px;font-size:16px;';
        inp.addEventListener('keydown', (e) => {
          window.__hi0Events.keys.push({ key: e.key, isTrusted: e.isTrusted });
        });
        document.body.appendChild(inp);

        window.addEventListener('wheel', (e) => {
          window.__hi0Events.wheels.push({ isTrusted: e.isTrusted, deltaY: e.deltaY });
        });
        return true;
      })()`;

      const domRes = await manager.cdpCommand(
        'Runtime.evaluate',
        { expression: setupDomExpr, returnByValue: true },
        tabId,
      );
      assert.equal(domRes.ok, true);

      // Click button at (120, 64)
      assert.equal((await manager.dispatchInput({ type: 'mouseMoved', x: 120, y: 64 })).ok, true);
      assert.equal(
        (await manager.dispatchInput({ type: 'mousePressed', x: 120, y: 64, button: 'left', clickCount: 1 })).ok,
        true,
      );
      assert.equal(
        (await manager.dispatchInput({ type: 'mouseReleased', x: 120, y: 64, button: 'left', clickCount: 1 })).ok,
        true,
      );

      // Wheel scroll at (200, 200)
      assert.equal(
        (await manager.dispatchInput({ type: 'mouseWheel', x: 200, y: 200, deltaX: 0, deltaY: 120 })).ok,
        true,
      );

      // Focus input at (120, 138) via wire-style mouse envelope and type "hi0"
      assert.equal(
        (await manager.dispatchInput({ type: 'mouse', eventType: 'mousePressed', x: 120, y: 138, button: 'left', clickCount: 1 })).ok,
        true,
      );
      assert.equal(
        (await manager.dispatchInput({ type: 'mouse', eventType: 'mouseReleased', x: 120, y: 138, button: 'left', clickCount: 1 })).ok,
        true,
      );
      for (const ch of ['h', 'i', '0']) {
        assert.equal((await manager.dispatchInput({ type: 'keyDown', key: ch })).ok, true);
        assert.equal((await manager.dispatchInput({ type: 'keyUp', key: ch })).ok, true);
      }

      const eventsEval = await manager.cdpCommand<{
        result?: {
          value?: {
            clicks: Array<{ isTrusted: boolean; x: number; y: number }>;
            wheels: Array<{ isTrusted: boolean; deltaY: number }>;
            keys: Array<{ key: string; isTrusted: boolean }>;
            inputValue: string;
          };
        };
      }>(
        'Runtime.evaluate',
        {
          expression: `({ ...window.__hi0Events, inputValue: document.getElementById('test-input').value })`,
          returnByValue: true,
        },
        tabId,
      );
      assert.equal(eventsEval.ok, true);
      const evVal = eventsEval.result?.result?.value;
      assert.ok(evVal);
      assert.ok(evVal.clicks.length >= 1, 'Expected trusted click event');
      assert.equal(evVal.clicks[0]?.isTrusted, true, 'Click event MUST have isTrusted === true');
      assert.ok(evVal.wheels.length >= 1, 'Expected trusted wheel event');
      assert.equal(evVal.wheels[0]?.isTrusted, true, 'Wheel event MUST have isTrusted === true');
      assert.equal(evVal.inputValue, 'hi0', 'Expected typed text "hi0" inside focused input');
      assert.ok(evVal.keys.length >= 3, 'Expected >=3 keydown events');
      assert.ok(
        evVal.keys.every((k) => k.isTrusted === true),
        'All keyboard events MUST have isTrusted === true',
      );

      // Verify cdpBatch executes sequentially on the active target
      const batchRes = await manager.cdpBatch(
        [
          { method: 'Runtime.evaluate', params: { expression: '1 + 1', returnByValue: true } },
          { method: 'Runtime.evaluate', params: { expression: '"hi0-batch"', returnByValue: true } },
        ],
        tabId,
      );
      assert.equal(batchRes.ok, true);
      assert.equal(batchRes.results?.length, 2);
      assert.equal((batchRes.results?.[0] as { result?: { value?: unknown } })?.result?.value, 2);
      assert.equal(
        (batchRes.results?.[1] as { result?: { value?: unknown } })?.result?.value,
        'hi0-batch',
      );

      // Verify history API (reload + back/forward)
      const reloadRes = await manager.history(tabId, 'reload');
      assert.equal(reloadRes.ok, true, `reload failed: ${reloadRes.error}`);
      const backRes = await manager.history(tabId, 'back');
      assert.equal(backRes.ok, true, `back failed: ${backRes.error}`);

      // G. Screencast delivers valid JPEG frames with binary header codec, auto-switches on tab change, plus screenshot & resize
      const frames: HostBrowserFrameEvent[] = [];
      let resolveEnoughFrames!: () => void;
      const gotFramesPromise = new Promise<void>((r) => {
        resolveEnoughFrames = r;
      });

      const unsub = manager.subscribeFrames((frame) => {
        frames.push(frame);
        if (frames.length >= 2) {
          resolveEnoughFrames();
        }
      });

      // Trigger visual repaints so Chromium compositor emits frames promptly
      const repaintTimer = setInterval(() => {
        void manager
          .cdpCommand(
            'Runtime.evaluate',
            {
              expression: `document.body.style.background = document.body.style.background === 'rgb(30, 41, 59)' ? '#334155' : '#1e293b'`,
            },
            tabId,
          )
          .catch(() => undefined);
      }, 100);

      let screencastTimeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          gotFramesPromise,
          new Promise<never>((_, rej) => {
            screencastTimeout = setTimeout(
              () => rej(new Error(`Screencast timed out (got ${frames.length} frames)`)),
              8_000,
            );
          }),
        ]);
      } finally {
        if (screencastTimeout) clearTimeout(screencastTimeout);
        clearInterval(repaintTimer);
      }

      assert.ok(frames.length >= 2, `Expected >=2 screencast frames, got ${frames.length}`);
      for (const f of frames) {
        assert.equal(f.targetId, tabId);
        assert.ok(f.jpeg.length > 100, 'Expected non-empty JPEG payload');
        assert.equal(f.jpeg[0], 0xff, 'JPEG SOI byte 0 must be 0xFF');
        assert.equal(f.jpeg[1], 0xd8, 'JPEG SOI byte 1 must be 0xD8');
        const decoded = decodeHostBrowserFrame(f.packet);
        assert.ok(decoded, 'Encoded binary wire packet must decode cleanly');
        assert.equal(decoded.width, f.width);
        assert.equal(decoded.height, f.height);
        assert.equal(decoded.seq, f.seq);
        assert.deepEqual(decoded.jpeg, f.jpeg);
      }

      // Multi-tab lifecycle + auto-attach fence + screencast auto-switch to newly activated tab
      const secondTab = await manager.newTab('about:blank');
      assert.equal(secondTab.ok, true);
      assert.equal(secondTab.tabs.length, 2);
      const tab2Id = secondTab.tab!.targetId;
      assert.equal(secondTab.activeTabId, tab2Id);

      // Verify screencast auto-switched to tab2Id
      const tab2Frames: HostBrowserFrameEvent[] = [];
      let resolveTab2Frame!: () => void;
      const gotTab2FramePromise = new Promise<void>((r) => {
        resolveTab2Frame = r;
      });
      const unsubTab2 = manager.subscribeFrames((frame) => {
        if (frame.targetId === tab2Id) {
          tab2Frames.push(frame);
          resolveTab2Frame();
        }
      });
      const repaintTab2 = setInterval(() => {
        void manager
          .cdpCommand(
            'Runtime.evaluate',
            {
              expression: `document.body.style.background = document.body.style.background === 'rgb(15, 23, 42)' ? '#0f766e' : '#0f172a'`,
            },
            tab2Id,
          )
          .catch(() => undefined);
      }, 100);
      let tab2Timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          gotTab2FramePromise,
          new Promise<never>((_, rej) => {
            tab2Timeout = setTimeout(() => rej(new Error('Screencast did not auto-switch to tab 2')), 5_000);
          }),
        ]);
      } finally {
        if (tab2Timeout) clearTimeout(tab2Timeout);
        clearInterval(repaintTab2);
        unsubTab2();
        unsub();
      }
      assert.ok(tab2Frames.length >= 1, 'Expected screencast frame from newly active tab 2');

      // Verify auto-attached tab 2 also enforces central CDP security guard & in-page file:// block
      const tab2FileNav = await manager.cdpCommand(
        'Page.navigate',
        { url: 'file:///etc/hosts' },
        tab2Id,
      );
      assert.equal(tab2FileNav.ok, false);
      const tab2ChromeNav = await manager.cdpCommand(
        'Page.navigate',
        { url: 'chrome://version' },
        tab2Id,
      );
      assert.equal(tab2ChromeNav.ok, false);
      const tab2FileFetch = await manager.cdpCommand<{ result?: { value?: string } }>(
        'Runtime.evaluate',
        {
          expression: `(async () => {
            try {
              const r = await fetch('file:///etc/hosts');
              return 'UNEXPECTED:' + r.status;
            } catch (e) {
              return 'BLOCKED:' + String(e && e.message || e);
            }
          })()`,
          returnByValue: true,
          awaitPromise: true,
        },
        tab2Id,
      );
      assert.equal(tab2FileFetch.ok, true);
      assert.ok(String(tab2FileFetch.result?.result?.value ?? '').startsWith('BLOCKED:'));

      // Verify setDownloadsDir updates cleanly while running and persists across closeAll()
      const altDownloadsDir = join(tempRoot, 'downloads-space-2');
      await manager.setDownloadsDir(altDownloadsDir);
      assert.equal(manager.getDownloadsDir(), altDownloadsDir);

      // Switch back to tab 1 and close tab 2
      const backToTab1 = await manager.activateTab(tabId);
      assert.equal(backToTab1.ok, true);
      assert.equal(backToTab1.activeTabId, tabId);

      // Viewport resize + captureScreenshot (PNG magic bytes)
      const resized = await manager.resizeViewport(960, 600, 1);
      assert.deepEqual(resized, { width: 960, height: 600, dpr: 1 });
      const shot = await manager.captureScreenshot(tabId);
      assert.equal(shot.ok, true);
      assert.ok(shot.buffer && shot.buffer.length > 100);
      assert.deepEqual(shot.buffer.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      const afterCloseTab2 = await manager.closeTab(tab2Id);
      assert.equal(afterCloseTab2.ok, true);
      assert.equal(afterCloseTab2.tabs.length, 1);

      // H. Clean teardown: closeAll() terminates process group cleanly with zero orphan PID
      const closedAll = await manager.closeAll();
      assert.equal(closedAll.ok, true);
      assert.equal(closedAll.tabs.length, 0);
      assert.equal(manager.isRunning(), false);
      assert.equal(manager.getStatus().running, false);
      assert.equal(manager.getStatus().pid, null);

      if (launchedPid !== null) {
        let alive = true;
        const deadline = Date.now() + 2_000;
        while (Date.now() < deadline) {
          try {
            process.kill(launchedPid, 0);
            await new Promise((r) => setTimeout(r, 50));
          } catch {
            alive = false;
            break;
          }
        }
        assert.equal(alive, false, `Host browser process PID ${launchedPid} must be dead after stop()`);
      }
    } finally {
      await manager.stop().catch(() => undefined);
      await egressProxy.stop().catch(() => undefined);
      secretServerV4.closeAllConnections?.();
      await new Promise<void>((r) => secretServerV4.close(() => r()));
      if (secretServerV6) {
        secretServerV6.closeAllConnections?.();
        await new Promise<void>((r) => secretServerV6!.close(() => r()));
      }
      try {
        rmSync(tempRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY')) throw err;
      }
    }
  },
);

// ---------------------------------------------------------------------------
// 6. P0-3, P1-7, P1-8 security & lifecycle hardening unit tests
// ---------------------------------------------------------------------------

test('P1-8: buildHostBrowserLaunchArgs adds OS keychain isolation flags and manager blocks edge/brave/arc schemes + empty Target.createTarget url', () => {
  const macArgs = buildHostBrowserLaunchArgs({
    profileDir: '/tmp/hi0-mac-profile',
    egressBrowserPort: 45123,
    platform: 'darwin',
  });
  assert.ok(macArgs.includes('--use-mock-keychain'), 'macOS must pass --use-mock-keychain');
  assert.equal(macArgs.includes('--password-store=basic'), false);

  const linuxArgs = buildHostBrowserLaunchArgs({
    profileDir: '/tmp/hi0-linux-profile',
    egressBrowserPort: 45123,
    platform: 'linux',
  });
  assert.ok(linuxArgs.includes('--password-store=basic'), 'Linux must pass --password-store=basic');
  assert.equal(linuxArgs.includes('--use-mock-keychain'), false);

  const patterns = HOST_BROWSER_BLOCKED_FETCH_PATTERNS.map((p) => p.urlPattern);
  for (const required of ['edge://*', 'edge-untrusted://*', 'brave://*', 'arc://*']) {
    assert.ok(patterns.includes(required), `Missing blocked Fetch pattern: ${required}`);
  }

  for (const url of [
    'edge://settings',
    'edge://newtab',
    'edge-untrusted://print',
    'brave://settings',
    'arc://library',
  ]) {
    assert.equal(isForbiddenHostBrowserTargetUrl(url), true, `Expected forbidden target URL: ${url}`);
    assert.equal(validateHostBrowserCdpCommand('Page.navigate', { url }).ok, false);
    assert.equal(validateHostBrowserCdpCommand('Target.createTarget', { url }).ok, false);
  }

  // Reject empty or omitted url in Target.createTarget (prevents opening edge://newtab / chrome://newtab)
  assert.equal(validateHostBrowserCdpCommand('Target.createTarget', { url: '' }).ok, false);
  assert.equal(validateHostBrowserCdpCommand('Target.createTarget', { url: '   ' }).ok, false);
  assert.equal(validateHostBrowserCdpCommand('Target.createTarget', {}).ok, false);
  assert.equal(validateHostBrowserCdpCommand('Target.createTarget', { url: 'about:blank' }).ok, true);
});

test('P0-3: resolveSafeHostBrowserDownloadsDir rejects symlinks/escapes and HostBrowserManager fails closed with behavior=deny', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-p03-dl-'));
  const spaceDir = join(root, 'space');
  const outsideDir = join(root, 'outside-host-dir');
  mkdirSync(spaceDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  try {
    // 1. Safe downloadsDir inside spaceDir resolves cleanly and creates missing leaf
    const safeDl = join(spaceDir, 'downloads');
    const safeRes = resolveSafeHostBrowserDownloadsDir(safeDl, spaceDir);
    assert.equal(safeRes.ok, true);
    assert.equal(existsSync(safeDl), true);

    // 2. Direct symlink at <spaceDir>/downloads -> outsideDir MUST be rejected
    rmSync(safeDl, { recursive: true, force: true });
    symlinkSync(outsideDir, safeDl, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(resolveSafeHostBrowserDownloadsDir(safeDl, spaceDir).ok, false);
    // Also rejected when spaceDir is defaulted to dirname(downloadsDir)
    assert.equal(resolveSafeHostBrowserDownloadsDir(safeDl).ok, false);

    // 3. Intermediate symlink ancestor (<spaceDir>/sub -> outsideDir, downloadsDir = <spaceDir>/sub/dl) MUST be rejected
    const symSub = join(spaceDir, 'sub');
    symlinkSync(outsideDir, symSub, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(resolveSafeHostBrowserDownloadsDir(join(symSub, 'dl'), spaceDir).ok, false);
    assert.equal(resolveSafeHostBrowserDownloadsDir(join(symSub, 'dl')).ok, false);

    // 4. Dangling symlink at <spaceDir>/dangling-dl -> <outsideDir>/new-dir MUST be rejected
    const danglingDl = join(spaceDir, 'dangling-dl');
    symlinkSync(join(outsideDir, 'new-dir'), danglingDl);
    assert.equal(resolveSafeHostBrowserDownloadsDir(danglingDl, spaceDir).ok, false);

    // 5. Explicit traversal outside spaceDir MUST be rejected
    assert.equal(resolveSafeHostBrowserDownloadsDir(outsideDir, spaceDir).ok, false);

    // 6. End-to-end HostBrowserManager against a mock CDP server sends behavior:'deny' on violation
    const recordedDownloadBehaviors: Array<Record<string, unknown>> = [];
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    const addr = wss.address();
    assert.ok(addr && typeof addr === 'object');
    const wsUrl = `ws://127.0.0.1:${addr.port}/devtools/browser/mock`;

    wss.on('connection', (sock) => {
      sock.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> };
        if (msg.method === 'Browser.setDownloadBehavior') {
          recordedDownloadBehaviors.push(msg.params ?? {});
        }
        if (msg.method === 'Target.getTargets') {
          sock.send(JSON.stringify({ id: msg.id, result: { targetInfos: [] } }));
        } else {
          sock.send(JSON.stringify({ id: msg.id, result: {} }));
        }
      });
    });

    const manager = new HostBrowserManager({
      profileDir: join(root, 'profile'),
      downloadsDir: safeDl, // currently symlinked to outsideDir!
      spaceDir,
      egressBrowserPort: 45123,
      binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
      launchImpl: async () => ({
        binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
        pid: 999999,
        wsUrl,
        debugPort: addr.port,
        profileDir: join(root, 'profile'),
        process: {} as never,
        isAlive: () => true,
        stop: async () => undefined,
        onExit: () => () => undefined,
      }),
    });

    try {
      await manager.ensureStarted();
      assert.equal(recordedDownloadBehaviors.length, 1);
      assert.equal(
        recordedDownloadBehaviors[0]?.behavior,
        'deny',
        'Symlinked downloadsDir MUST fail closed with Browser.setDownloadBehavior({ behavior: "deny" })',
      );
      assert.equal(recordedDownloadBehaviors[0]?.downloadPath, undefined);

      // Switching to a clean real directory inside spaceDir re-enables allow with realpath
      const cleanDl = join(spaceDir, 'clean-downloads');
      await manager.setDownloadsDir(cleanDl, spaceDir);
      assert.equal(recordedDownloadBehaviors.length, 2);
      assert.equal(recordedDownloadBehaviors[1]?.behavior, 'allow');
      assert.ok(typeof recordedDownloadBehaviors[1]?.downloadPath === 'string');

      // Switching back to a symlinked path fails closed again with deny
      await manager.setDownloadsDir(join(symSub, 'dl'), spaceDir);
      assert.equal(recordedDownloadBehaviors.length, 3);
      assert.equal(recordedDownloadBehaviors[2]?.behavior, 'deny');
    } finally {
      await manager.stop();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P1-7: PID file persistence (mode 0600), orphan browser reaping (POSIX + Win32), PID-reuse safety, and dangling Singleton* lock cleanup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-p17-reap-'));
  const profileDir = join(root, 'host-browser-profile');
  mkdirSync(profileDir, { recursive: true });

  try {
    // 1. Write & read PID file with strict 0600 permissions on POSIX
    const rec = writeHostBrowserPidFile(profileDir, 424242, '2026-12-14T00:00:00.000Z');
    const pidPath = getHostBrowserPidFilePath(profileDir);
    assert.deepEqual(readHostBrowserPidFile(profileDir), rec);
    if (process.platform !== 'win32') {
      assert.equal(statSync(pidPath).mode & 0o777, 0o600, 'PID file must have mode 0600');
    }

    // 2. Dangling Singleton* symlinks and lockfile MUST be removed by clearStaleBrowserSingletonLocks
    symlinkSync('host-99999', join(profileDir, 'SingletonLock'));
    symlinkSync('/tmp/nonexistent-sock', join(profileDir, 'SingletonSocket'));
    symlinkSync('1234567890', join(profileDir, 'SingletonCookie'));
    writeFileSync(join(profileDir, 'lockfile'), '', 'utf8');
    writeFileSync(join(profileDir, 'DevToolsActivePort'), '9222\n/devtools/browser/x\n', 'utf8');

    const removed = clearStaleBrowserSingletonLocks(profileDir);
    for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'lockfile', 'DevToolsActivePort']) {
      assert.ok(removed.includes(name), `Expected ${name} to be removed`);
      assert.throws(() => lstatSync(join(profileDir, name)), /ENOENT/);
    }

    // 3. Reap matching orphan POSIX process group: SIGTERM -> SIGKILL fallback when process ignores SIGTERM
    writeHostBrowserPidFile(profileDir, 55555);
    symlinkSync('host-55555', join(profileDir, 'SingletonLock'));
    const sentSignals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let fakeAlive = true;
    const posixRes = await reapOrphanedHostBrowser(profileDir, {
      platform: 'darwin',
      graceMs: 80,
      isPidAlive: () => fakeAlive,
      readProcessCommandLine: async () => `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --headless=new --user-data-dir=${profileDir}`,
      signalProcessGroup: (pid, sig) => {
        sentSignals.push({ pid, signal: sig });
        if (sig === 'SIGKILL') fakeAlive = false;
      },
    });
    assert.equal(posixRes.foundPidFile, true);
    assert.equal(posixRes.reapedPid, 55555);
    assert.deepEqual(sentSignals, [
      { pid: 55555, signal: 'SIGTERM' },
      { pid: 55555, signal: 'SIGKILL' },
    ]);
    assert.ok(posixRes.removedLocks.includes('SingletonLock'));
    assert.equal(readHostBrowserPidFile(profileDir), null);

    // 4. PID-reuse safety: NEVER kill an unrelated process whose command line does NOT match --user-data-dir=<profileDir>
    writeHostBrowserPidFile(profileDir, 66666);
    const accidentalSignals: string[] = [];
    const safeSkipRes = await reapOrphanedHostBrowser(profileDir, {
      platform: 'darwin',
      isPidAlive: () => true,
      readProcessCommandLine: async () => '/usr/bin/ssh-agent -l',
      signalProcessGroup: (_pid, sig) => {
        accidentalSignals.push(sig);
      },
    });
    assert.equal(safeSkipRes.foundPidFile, true);
    assert.equal(safeSkipRes.reapedPid, null);
    assert.equal(accidentalSignals.length, 0, 'Must NEVER signal an unrelated process with recycled PID');
    assert.equal(readHostBrowserPidFile(profileDir), null, 'Stale PID file must still be removed');

    // 5. Windows reap uses taskkill (/T graceful -> /T /F force)
    writeHostBrowserPidFile(profileDir, 77777);
    const taskkillCalls: Array<{ pid: number; force: boolean }> = [];
    let winAlive = true;
    const winRes = await reapOrphanedHostBrowser(profileDir, {
      platform: 'win32',
      graceMs: 80,
      isPidAlive: () => winAlive,
      readProcessCommandLine: async () => `"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --user-data-dir=${profileDir}`,
      runTaskkill: async (pid, force) => {
        taskkillCalls.push({ pid, force });
        if (force) winAlive = false;
      },
    });
    assert.equal(winRes.reapedPid, 77777);
    assert.deepEqual(taskkillCalls, [
      { pid: 77777, force: false },
      { pid: 77777, force: true },
    ]);

    // 6. Real detached POSIX process group reap test
    if (process.platform !== 'win32') {
      const dummy = spawn(
        process.execPath,
        [
          '-e',
          'process.stdout.write("READY\\n"); setInterval(() => {}, 10000);',
          '--',
          `--user-data-dir=${profileDir}`,
        ],
        { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      assert.ok(typeof dummy.pid === 'number' && dummy.pid > 0);
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Dummy orphan process did not start')), 5_000);
        dummy.stdout!.once('data', () => {
          clearTimeout(t);
          resolve();
        });
        dummy.once('exit', (code) => {
          clearTimeout(t);
          reject(new Error(`Dummy orphan exited prematurely (code=${String(code)})`));
        });
      });
      dummy.stdout!.destroy();
      dummy.unref();
      writeHostBrowserPidFile(profileDir, dummy.pid);

      const realReap = await reapOrphanedHostBrowser(profileDir, { graceMs: 500 });
      assert.equal(realReap.reapedPid, dummy.pid);

      // Confirm child actually died
      let stillAlive = true;
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        try {
          process.kill(dummy.pid, 0);
          await new Promise((r) => setTimeout(r, 30));
        } catch {
          stillAlive = false;
          break;
        }
      }
      assert.equal(stillAlive, false, `Real orphan PID ${dummy.pid} must be terminated`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Wave 1 launcher & URL hardening: excludes /snap/bin/chromium, adds --disable-quic, preserves locks on orphan lookup timeout, and blocks RFC1918 while allowing named *.hi0.localhost aliases', async () => {
  // 1. Linux discovery MUST exclude /snap/bin/chromium (both fixed paths and PATH entries)
  const snapOnly = new Set(['/snap/bin/chromium']);
  assert.equal(
    detectHostBrowser({
      platform: 'linux',
      env: { PATH: '/snap/bin:/usr/bin' },
      existsSyncImpl: (p) => snapOnly.has(p),
    }),
    null,
    'Snap chromium must never be auto-detected on Linux',
  );
  const snapAndChrome = new Set(['/snap/bin/chromium', '/usr/bin/google-chrome']);
  const linuxPicked = detectHostBrowser({
    platform: 'linux',
    env: { PATH: '/snap/bin:/usr/bin' },
    existsSyncImpl: (p) => snapAndChrome.has(p),
  });
  assert.equal(linuxPicked?.path, '/usr/bin/google-chrome');

  // 2. Launch args include --disable-quic to prevent QUIC bypassing --proxy-server
  const args = buildHostBrowserLaunchArgs({
    profileDir: '/tmp/hi0-profile',
    egressBrowserPort: 19999,
  });
  assert.ok(args.includes('--disable-quic'));

  // 3. Orphan verification timeout/failure (readProcessCommandLine returns null while PID is alive)
  //    MUST skip lock cleanup so SingletonLock/lockfile & PID file are NEVER deleted under a live Chrome!
  const root = mkdtempSync(join(tmpdir(), 'hi0-w1-reap-safe-'));
  const profileDir = join(root, 'profile');
  mkdirSync(profileDir, { recursive: true });
  try {
    writeHostBrowserPidFile(profileDir, 88888);
    writeFileSync(join(profileDir, 'SingletonLock'), 'active-lock', 'utf8');
    writeFileSync(join(profileDir, 'lockfile'), 'active-win-lock', 'utf8');

    const res = await reapOrphanedHostBrowser(profileDir, {
      platform: 'win32',
      isPidAlive: () => true,
      readProcessCommandLine: async () => null,
    });
    assert.equal(res.foundPidFile, true);
    assert.equal(res.reapedPid, null);
    assert.equal(res.skippedLockCleanup, true);
    assert.deepEqual(res.removedLocks, []);
    assert.equal(existsSync(join(profileDir, 'SingletonLock')), true);
    assert.equal(existsSync(join(profileDir, 'lockfile')), true);
    assert.notEqual(readHostBrowserPidFile(profileDir), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // 4. validateHostBrowserNavigationUrl rejects RFC1918, CGNAT, private IPv6, and local suffixes,
  //    while allowing named alias *.hi0.localhost:<port> & preview origin when allowlisted
  const allowDevOrPreview = {
    isAllowedLoopbackUrl: (u: URL) =>
      (u.hostname === '127.0.0.1' && u.port === '18889' && u.pathname.startsWith('/preview/')) ||
      (u.hostname.endsWith('.hi0.localhost') && u.port === '1108'),
  };
  for (const denied of [
    'http://10.0.0.1/admin',
    'http://172.16.5.10/',
    'http://192.168.1.1/router',
    'http://100.64.0.1/',
    'http://198.18.0.5/',
    'http://[fc00::1]/',
    'http://[fe80::1]/',
    'http://intranet.internal/',
    'http://nas.lan/',
    'http://router/',
  ]) {
    assert.equal(
      validateHostBrowserNavigationUrl(denied, allowDevOrPreview).ok,
      false,
      `Expected private/local URL to be rejected: ${denied}`,
    );
  }
  assert.equal(
    validateHostBrowserNavigationUrl('http://5173.hi0.localhost:1108/', allowDevOrPreview).ok,
    true,
  );
  assert.equal(
    validateHostBrowserNavigationUrl('http://myapp.hi0.localhost:1108/dashboard', allowDevOrPreview).ok,
    true,
  );
  assert.equal(
    validateHostBrowserNavigationUrl('http://127.0.0.1:18889/preview/tok/out/index.html', allowDevOrPreview).ok,
    true,
  );
});

test('Wave 1 HostBrowserManager: switchProfileDir, idle shutdown timer, screencast q=82 + DPR height cap + backpressure, and all-tab viewport sync', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-w1-mgr-'));
  const profileA = join(root, 'profile-a');
  const profileB = join(root, 'profile-b');
  const downloadsA = join(root, 'space-a', 'downloads');
  const downloadsB = join(root, 'space-b', 'downloads');
  mkdirSync(profileA, { recursive: true });
  mkdirSync(profileB, { recursive: true });
  mkdirSync(downloadsA, { recursive: true });
  mkdirSync(downloadsB, { recursive: true });

  // Fake CDP WebSocket server to verify exact CDP payloads deterministically
  const cdpSent: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', r));
  const cdpPort = (wss.address() as { port: number }).port;
  let activeCdpSocket: import('ws').WebSocket | null = null;
  let targetCounter = 0;

  wss.on('connection', (ws) => {
    activeCdpSocket = ws;
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as {
        id: number;
        method: string;
        params?: Record<string, unknown>;
        sessionId?: string;
      };
      cdpSent.push({ method: msg.method, params: msg.params, sessionId: msg.sessionId });

      if (msg.method === 'Target.getTargets') {
        const infos = [];
        for (let i = 1; i <= Math.max(1, targetCounter); i += 1) {
          infos.push({ targetId: `T${i}`, type: 'page', title: `Tab ${i}`, url: 'about:blank' });
        }
        ws.send(JSON.stringify({ id: msg.id, result: { targetInfos: infos } }));
        return;
      }
      if (msg.method === 'Target.createTarget') {
        targetCounter += 1;
        const tid = `T${targetCounter}`;
        const sid = `S${targetCounter}`;
        ws.send(JSON.stringify({ id: msg.id, result: { targetId: tid } }));
        ws.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: sid,
              targetInfo: { targetId: tid, type: 'page', title: `Tab ${targetCounter}`, url: String(msg.params?.url ?? 'about:blank') },
              waitingForDebugger: false,
            },
          }),
        );
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        const tid = String(msg.params?.targetId ?? 'T1');
        const sid = `S-${tid}`;
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: sid } }));
        return;
      }
      if (msg.method === 'Page.getNavigationHistory') {
        ws.send(JSON.stringify({ id: msg.id, result: { currentIndex: 0, entries: [{ id: 1, url: 'about:blank', title: '' }] } }));
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  const launchedProfiles: string[] = [];
  let stopCalls = 0;
  let fakeAlive = false;
  const fakeLaunch: typeof import('../src/host-browser-launcher.js').launchHostBrowser = async (opts) => {
    launchedProfiles.push(opts.profileDir);
    targetCounter = 1;
    fakeAlive = true;
    const exitCbs = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();
    return {
      binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
      pid: 12345 + launchedProfiles.length,
      wsUrl: `ws://127.0.0.1:${cdpPort}`,
      debugPort: cdpPort,
      profileDir: opts.profileDir,
      process: {} as unknown as import('node:child_process').ChildProcess,
      isAlive: () => fakeAlive,
      stop: async () => {
        stopCalls += 1;
        fakeAlive = false;
        for (const cb of exitCbs) cb(0, null);
      },
      onExit: (cb) => {
        exitCbs.add(cb);
        return () => exitCbs.delete(cb);
      },
    };
  };

  assert.equal(DEFAULT_HOST_BROWSER_IDLE_MS, 0);
  assert.equal(DEFAULT_HOST_BROWSER_SCREENCAST_QUALITY, 95);

  const mgr = new HostBrowserManager({
    profileDir: profileA,
    downloadsDir: downloadsA,
    spaceDir: join(root, 'space-a'),
    egressBrowserPort: 19999,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    idleShutdownMs: 140,
    viewport: { width: 600, height: 1600, dpr: 2 },
    launchImpl: fakeLaunch,
  });

  try {
    // 1. Start with 2 tabs, verify all-tab resize sync + screencast q=95 + unclipped DPR height cap (3200 > 2560!)
    await mgr.newTab('https://example.com');
    await mgr.newTab('https://example.org');
    assert.equal(mgr.isRunning(), true);
    assert.equal(launchedProfiles.length, 1);

    // 2nd+ tab must spawn at about:blank first so security/UA fence installs BEFORE Page.navigate
    const createIdx = cdpSent.findIndex((c) => c.method === 'Target.createTarget');
    assert.ok(createIdx >= 0, 'Expected Target.createTarget for 2nd tab');
    assert.equal(cdpSent[createIdx]!.params?.url, 'about:blank');
    const secondNavIdx = cdpSent.findIndex(
      (c, idx) =>
        idx > createIdx &&
        c.method === 'Page.navigate' &&
        c.params?.url === 'https://example.org/',
    );
    const secondFenceIdx = cdpSent.findIndex(
      (c, idx) => idx > createIdx && c.method === 'Fetch.enable' && c.sessionId === 'S2',
    );
    assert.ok(secondFenceIdx > createIdx && secondNavIdx > secondFenceIdx);

    // Subscribe with backpressure probe initially false
    let backpressured = false;
    const receivedFrames: HostBrowserFrameEvent[] = [];
    const unsub = mgr.subscribeFrames(
      (f) => receivedFrames.push(f),
      { isBackpressured: () => backpressured },
    );
    await new Promise((r) => setTimeout(r, 40));

    const startSc = cdpSent.find((c) => c.method === 'Page.startScreencast');
    assert.ok(startSc, 'Expected Page.startScreencast to be sent');
    assert.equal(startSc.params?.quality, 95);
    assert.equal(startSc.params?.maxWidth, 1200);
    assert.equal(startSc.params?.maxHeight, 3200, 'Tall narrow sidebar @2x must NOT be truncated to 2560');

    // Backpressure: while backpressured=true, incoming frame is NOT decoded/delivered and ACK is deferred!
    const acksBefore = cdpSent.filter((c) => c.method === 'Page.screencastFrameAck').length;
    backpressured = true;
    const activeSid = startSc.sessionId!;
    const tinyJpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    activeCdpSocket!.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: activeSid,
        params: { sessionId: 41, data: tinyJpegB64, metadata: { deviceWidth: 600, deviceHeight: 1600 } },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(receivedFrames.length, 0, 'Backed-up consumer must not receive decoded frame');
    assert.equal(
      cdpSent.filter((c) => c.method === 'Page.screencastFrameAck').length,
      acksBefore,
      'ACK must be held while consumer is backpressured',
    );

    // Release backpressure -> deferred ACK flushes cleanly and next frame delivers immediately
    backpressured = false;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      cdpSent.filter((c) => c.method === 'Page.screencastFrameAck').length,
      acksBefore + 1,
      'Deferred ACK must flush once backpressure clears',
    );
    activeCdpSocket!.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: activeSid,
        params: { sessionId: 42, data: tinyJpegB64, metadata: { deviceWidth: 600, deviceHeight: 1600 } },
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(receivedFrames.length, 1);

    // 2. Lazy background tab viewport sync: resizeViewport updates ONLY the active tab immediately;
    //    background tabs sync lazily when activated or captured.
    const metricsBefore = cdpSent.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride').length;
    await mgr.resizeViewport(1024, 900, 2);
    const metricsAfter = cdpSent.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride').slice(metricsBefore);
    const updatedSessions = new Set(metricsAfter.map((c) => c.sessionId));
    assert.deepEqual(
      [...updatedSessions],
      [activeSid],
      `Expected only active tab resized synchronously, got sessions: ${[...updatedSessions].join(',')}`,
    );

    // 3. Idle shutdown timer: while frame subscriber is attached, browser stays alive past idleShutdownMs;
    //    once unsubscribed, browser automatically shuts down after idleShutdownMs!
    await new Promise((r) => setTimeout(r, 190));
    assert.equal(mgr.isRunning(), true, 'Must NOT idle-shutdown while screencast subscriber is attached');

    unsub();
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(mgr.isRunning(), false, 'Must idle-shutdown cleanly once screencast unsubscribes and idle timer elapses');

    // 4. switchProfileDir: relaunch in profileA, switch to profileB -> cleanly stops old instance and launches in profileB
    await mgr.newTab('https://example.com');
    assert.equal(mgr.isRunning(), true);
    const stopsBeforeSwitch = stopCalls;

    // Same profileDir -> no restart
    await mgr.switchProfileDir(profileA, downloadsA, join(root, 'space-a'));
    assert.equal(mgr.isRunning(), true);
    assert.equal(stopCalls, stopsBeforeSwitch);

    // Different profileDir -> stops running browser & switches profileDir + downloadsDir
    await mgr.switchProfileDir(profileB, downloadsB, join(root, 'space-b'));
    assert.equal(mgr.isRunning(), false);
    assert.ok(stopCalls > stopsBeforeSwitch);
    assert.equal(mgr.getProfileDir(), profileB);
    assert.equal(mgr.getDownloadsDir(), downloadsB);

    await mgr.newTab('https://example.com');
    assert.equal(launchedProfiles.at(-1), profileB);
  } finally {
    await mgr.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('HostBrowserManager auto-recovers screencast on renderer detach/reattach and retries stale-session input', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hb-recover-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'downloads');

  const cdpSent: Array<{ method: string; sessionId?: string; params?: Record<string, unknown> }> = [];
  let activeCdpSocket: import('ws').WebSocket | null = null;
  let attachCount = 0;
  let staleInputRejectedOnce = false;

  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => wss.once('listening', r));
  const cdpPort = (wss.address() as AddressInfo).port;

  wss.on('connection', (ws) => {
    activeCdpSocket = ws;
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as {
        id: number;
        method: string;
        sessionId?: string;
        params?: Record<string, unknown>;
      };
      cdpSent.push({ method: msg.method, sessionId: msg.sessionId, params: msg.params });

      if (msg.method === 'Target.getTargets') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: {
              targetInfos: [
                { targetId: 'T1', type: 'page', title: 'Google Sign-In', url: 'https://accounts.google.com/' },
              ],
            },
          }),
        );
        return;
      }
      if (msg.method === 'Target.createTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { targetId: 'T1' } }));
        ws.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: 'S1',
              targetInfo: { targetId: 'T1', type: 'page', title: 'Google Sign-In', url: 'https://accounts.google.com/' },
              waitingForDebugger: false,
            },
          }),
        );
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        attachCount += 1;
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: `S-reattach-${attachCount}` } }));
        return;
      }
      if (msg.method === 'Input.dispatchMouseEvent' && msg.sessionId === 'S-swapped' && !staleInputRejectedOnce) {
        staleInputRejectedOnce = true;
        ws.send(
          JSON.stringify({
            id: msg.id,
            error: { code: -32001, message: 'Session with given id not found.' },
          }),
        );
        return;
      }
      if (msg.method === 'Page.getNavigationHistory') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: { currentIndex: 0, entries: [{ id: 1, url: 'https://accounts.google.com/', title: 'Sign in' }] },
          }),
        );
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  let fakeAlive = false;
  const fakeLaunch: typeof import('../src/host-browser-launcher.js').launchHostBrowser = async (opts) => {
    fakeAlive = true;
    const exitCbs = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();
    return {
      binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
      pid: 22345,
      wsUrl: `ws://127.0.0.1:${cdpPort}`,
      debugPort: cdpPort,
      profileDir: opts.profileDir,
      process: {} as unknown as import('node:child_process').ChildProcess,
      isAlive: () => fakeAlive,
      stop: async () => {
        fakeAlive = false;
        for (const cb of exitCbs) cb(0, null);
      },
      onExit: (cb) => {
        exitCbs.add(cb);
        return () => exitCbs.delete(cb);
      },
    };
  };

  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    launchImpl: fakeLaunch,
  });

  try {
    await mgr.newTab('https://accounts.google.com/');
    const unsub = mgr.subscribeFrames(() => undefined);
    await new Promise((r) => setTimeout(r, 40));

    const firstSc = cdpSent.filter((c) => c.method === 'Page.startScreencast');
    assert.equal(firstSc.length, 1);

    // Simulate cross-origin/COOP renderer swap: old session detaches, new session attaches for same active tab T1
    activeCdpSocket!.send(
      JSON.stringify({
        method: 'Target.detachedFromTarget',
        params: { sessionId: firstSc[0]!.sessionId, targetId: 'T1' },
      }),
    );
    activeCdpSocket!.send(
      JSON.stringify({
        method: 'Target.attachedToTarget',
        params: {
          sessionId: 'S-swapped',
          targetInfo: { targetId: 'T1', type: 'page', title: 'Google Docs', url: 'https://docs.google.com/' },
          waitingForDebugger: false,
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 60));

    const scSessions = cdpSent
      .filter((c) => c.method === 'Page.startScreencast')
      .map((c) => c.sessionId);
    assert.ok(
      scSessions.includes('S-swapped'),
      `Expected screencast to auto-restart on swapped session S-swapped, got: ${scSessions.join(', ')}`,
    );

    // Input against stale session S-swapped rejects once, evicts stale session, re-attaches, and retries cleanly
    const inputRes = await mgr.dispatchInput({
      type: 'mouse',
      eventType: 'mousePressed',
      x: 200,
      y: 160,
      button: 'left',
      clickCount: 1,
    });
    assert.equal(inputRes.ok, true, `Expected stale-session input retry to succeed, got: ${inputRes.error}`);
    assert.equal(staleInputRejectedOnce, true);

    unsub();
  } finally {
    await mgr.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveCdpEditCommands maps primary-modifier shortcuts and HostBrowserManager.dispatchInput attaches commands on keyDown only', async () => {
  // Pure unit checks (CDP modifiers: Alt=1, Control=2, Meta=4, Shift=8)
  assert.deepEqual(resolveCdpEditCommands('v', 4), ['Paste']);
  assert.deepEqual(resolveCdpEditCommands('V', 4 | 8), ['PasteAndMatchStyle']);
  assert.deepEqual(resolveCdpEditCommands('c', 2), ['Copy']);
  assert.deepEqual(resolveCdpEditCommands('x', 4), ['Cut']);
  assert.deepEqual(resolveCdpEditCommands('a', 2), ['SelectAll']);
  assert.deepEqual(resolveCdpEditCommands('z', 4), ['Undo']);
  assert.deepEqual(resolveCdpEditCommands('Z', 4 | 8), ['Redo']);
  assert.deepEqual(resolveCdpEditCommands('y', 2), ['Redo']);
  assert.equal(resolveCdpEditCommands('y', 4), undefined);
  assert.equal(resolveCdpEditCommands('v', 1 | 4), undefined); // Alt+Meta+v must not trigger Paste
  assert.equal(resolveCdpEditCommands('v', 0), undefined);
  assert.equal(resolveCdpEditCommands('a', 4 | 8), undefined);

  // Live HostBrowserManager.dispatchInput verification
  const root = mkdtempSync(join(tmpdir(), 'hi0-cdp-edit-cmds-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'space', 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const cdpPort = (wss.address() as { port: number }).port;
  const keyEvents: Array<Record<string, unknown>> = [];

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> };
      if (msg.method === 'Target.createTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { targetId: 'T_EDIT' } }));
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'S_EDIT' } }));
        return;
      }
      if (msg.method === 'Target.getTargets') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: {
              targetInfos: [{ targetId: 'T_EDIT', type: 'page', title: 'Excalidraw', url: 'https://excalidraw.com/' }],
            },
          }),
        );
        return;
      }
      if (msg.method === 'Input.dispatchKeyEvent') {
        keyEvents.push(msg.params ?? {});
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    launchImpl: async (opts) => ({
      binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
      pid: 22347,
      wsUrl: `ws://127.0.0.1:${cdpPort}`,
      debugPort: cdpPort,
      profileDir: opts.profileDir,
      process: {} as unknown as import('node:child_process').ChildProcess,
      isAlive: () => true,
      stop: async () => undefined,
      onExit: () => () => undefined,
    }),
  });

  try {
    await mgr.newTab('https://excalidraw.com/');
    await mgr.dispatchInput({ type: 'key', eventType: 'keyDown', key: 'v', code: 'KeyV', modifiers: 4 });
    await mgr.dispatchInput({ type: 'key', eventType: 'keyUp', key: 'v', code: 'KeyV', modifiers: 4 });

    assert.equal(keyEvents.length, 2);
    assert.deepEqual(keyEvents[0]?.commands, ['Paste']);
    assert.equal(keyEvents[1]?.commands, undefined);
  } finally {
    await mgr.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

function makeMinimalJpegWithSize(width: number, height: number, sofMarker = 0xc0): Uint8Array {
  // Minimal valid JPEG SOI + SOF0/SOF2 header with big-endian height/width + EOI
  const buf = new Uint8Array(21);
  buf[0] = 0xff;
  buf[1] = 0xd8; // SOI
  buf[2] = 0xff;
  buf[3] = sofMarker; // SOF0 or SOF2
  buf[4] = 0x00;
  buf[5] = 0x11; // segment length 17
  buf[6] = 0x08; // precision
  buf[7] = (height >> 8) & 0xff;
  buf[8] = height & 0xff;
  buf[9] = (width >> 8) & 0xff;
  buf[10] = width & 0xff;
  buf[19] = 0xff;
  buf[20] = 0xd9; // EOI
  return buf;
}

test('parseJpegDimensions parses SOF0/SOF2 headers and HostBrowserManager self-heals screencast aspect drift', async () => {
  assert.deepEqual(parseJpegDimensions(makeMinimalJpegWithSize(2048, 1280, 0xc0)), {
    width: 2048,
    height: 1280,
  });
  assert.deepEqual(parseJpegDimensions(makeMinimalJpegWithSize(1160, 944, 0xc2)), {
    width: 1160,
    height: 944,
  });
  assert.equal(parseJpegDimensions(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), null);

  const root = mkdtempSync(join(tmpdir(), 'hi0-aspect-heal-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const cdpSent: Array<{ method: string; sessionId?: string; params?: Record<string, unknown> }> = [];
  let activeSocket: import('ws').WebSocket | null = null;
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const cdpPort = (wss.address() as { port: number }).port;

  wss.on('connection', (ws) => {
    activeSocket = ws;
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as {
        id: number;
        method: string;
        sessionId?: string;
        params?: Record<string, unknown>;
      };
      cdpSent.push({ method: msg.method, sessionId: msg.sessionId, params: msg.params });
      if (msg.method === 'Target.createTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { targetId: 'T1' } }));
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'S1' } }));
        return;
      }
      if (msg.method === 'Target.getTargets') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: {
              targetInfos: [
                { targetId: 'T1', type: 'page', title: 'Canvas', url: 'https://excalidraw.com/' },
              ],
            },
          }),
        );
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  const fakeLaunch: typeof import('../src/host-browser-launcher.js').launchHostBrowser = async (opts) => {
    let fakeAlive = true;
    const exitCbs = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();
    return {
      binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
      pid: 22346,
      wsUrl: `ws://127.0.0.1:${cdpPort}`,
      debugPort: cdpPort,
      profileDir: opts.profileDir,
      process: {} as unknown as import('node:child_process').ChildProcess,
      isAlive: () => fakeAlive,
      stop: async () => {
        fakeAlive = false;
        for (const cb of exitCbs) cb(0, null);
      },
      onExit: (cb) => {
        exitCbs.add(cb);
        return () => exitCbs.delete(cb);
      },
    };
  };

  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    launchImpl: fakeLaunch,
  });

  try {
    await mgr.newTab('https://excalidraw.com/');
    const frames: HostBrowserFrameEvent[] = [];
    const unsub = mgr.subscribeFrames((f) => frames.push(f));
    await new Promise((r) => setTimeout(r, 40));

    const metricsBefore = cdpSent.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride').length;
    const scBefore = cdpSent.filter((c) => c.method === 'Page.startScreencast').length;

    // Emit a DPR=2 screencast frame whose JPEG dimensions (2560x2080, 1.23:1) diverge >3% from viewport (1280x800, 1.60:1)
    const driftedJpeg = makeMinimalJpegWithSize(2560, 2080);
    activeSocket!.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: 'S1',
        params: {
          sessionId: 7,
          data: Buffer.from(driftedJpeg).toString('base64'),
          metadata: { deviceWidth: 1280, deviceHeight: 800, pageScaleFactor: 1 },
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(frames.length, 1);
    assert.equal(frames[0]!.width, 1280);
    assert.equal(frames[0]!.height, 1040, 'Frame header must report unstretched JPEG dimensions');

    const metricsAfter = cdpSent.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride').length;
    const scAfter = cdpSent.filter((c) => c.method === 'Page.startScreencast').length;
    assert.ok(metricsAfter > metricsBefore, 'Aspect drift must re-apply Emulation.setDeviceMetricsOverride');
    assert.ok(scAfter > scBefore, 'Aspect drift must restart Page.startScreencast');

    unsub();
  } finally {
    await mgr.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('HostBrowserManager.cdpBatch pipelines single-session commands in FIFO order and preserves result order', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-cdp-batch-pipeline-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'space', 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const cdpPort = (wss.address() as { port: number }).port;

  type InboundCdpMsg = {
    id: number;
    method: string;
    sessionId?: string;
    params?: Record<string, unknown>;
  };

  const heldBatchMsgs: Array<{ ws: import('ws').WebSocket; msg: InboundCdpMsg }> = [];
  let holdRuntimeEvaluate = false;
  let runtimeEvaluateCount = 0;

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as InboundCdpMsg;
      if (msg.method === 'Target.createTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { targetId: 'T_PIPE' } }));
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'S_PIPE' } }));
        return;
      }
      if (msg.method === 'Target.getTargets') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: {
              targetInfos: [{ targetId: 'T_PIPE', type: 'page', title: 'Test', url: 'https://example.com/' }],
            },
          }),
        );
        return;
      }
      if (holdRuntimeEvaluate && msg.method === 'Runtime.evaluate') {
        runtimeEvaluateCount++;
        heldBatchMsgs.push({ ws, msg });
        // Only reply after all 3 pipelined commands arrive before any response is sent.
        // A sequential implementation would deadlock/timeout here.
        if (heldBatchMsgs.length === 3) {
          // Reply out-of-order (3rd, 1st, 2nd) to verify Promise.all preserves input order.
          const order = [2, 0, 1];
          for (const idx of order) {
            const entry = heldBatchMsgs[idx]!;
            entry.ws.send(
              JSON.stringify({
                id: entry.msg.id,
                result: { result: { value: `resp:${String(entry.msg.params?.expression)}` } },
              }),
            );
          }
        }
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    commandTimeoutMs: 2_000,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    launchImpl: async (opts) => ({
      binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
      pid: 22348,
      wsUrl: `ws://127.0.0.1:${cdpPort}`,
      debugPort: cdpPort,
      profileDir: opts.profileDir,
      process: {} as unknown as import('node:child_process').ChildProcess,
      isAlive: () => true,
      stop: async () => undefined,
      onExit: () => () => undefined,
    }),
  });

  try {
    await mgr.newTab('https://example.com/');

    // 1. Pipelining + FIFO IDs + input result order
    holdRuntimeEvaluate = true;
    const batchRes = await mgr.cdpBatch(
      [
        { method: 'Runtime.evaluate', params: { expression: 'first' } },
        { method: 'Runtime.evaluate', params: { expression: 'second' } },
        { method: 'Runtime.evaluate', params: { expression: 'third' } },
      ],
      'T_PIPE',
    );
    holdRuntimeEvaluate = false;

    assert.equal(batchRes.ok, true, `Expected pipelined batch to succeed: ${batchRes.error}`);
    assert.equal(batchRes.targetId, 'T_PIPE');
    assert.equal(batchRes.sessionId, 'S_PIPE');
    assert.equal(heldBatchMsgs.length, 3, 'All 3 commands must arrive before first response');
    assert.ok(
      heldBatchMsgs[0]!.msg.id < heldBatchMsgs[1]!.msg.id &&
        heldBatchMsgs[1]!.msg.id < heldBatchMsgs[2]!.msg.id,
      'Pipelined commands must carry strictly increasing FIFO IDs',
    );
    assert.deepEqual(
      heldBatchMsgs.map((e) => e.msg.sessionId),
      ['S_PIPE', 'S_PIPE', 'S_PIPE'],
    );
    assert.deepEqual(
      batchRes.results?.map((r) => (r as { result?: { value?: string } }).result?.value),
      ['resp:first', 'resp:second', 'resp:third'],
    );

    // 2. Upfront validation rejects invalid batch before sending any frame
    const countBeforeBlocked = runtimeEvaluateCount;
    holdRuntimeEvaluate = true;
    const blockedRes = await mgr.cdpBatch(
      [
        { method: 'Runtime.evaluate', params: { expression: 'should-not-send' } },
        { method: 'Page.navigate', params: { url: 'chrome://version' } },
      ],
      'T_PIPE',
    );
    holdRuntimeEvaluate = false;
    assert.equal(blockedRes.ok, false);
    assert.ok(blockedRes.error, 'Expected error message for blocked batch');
    assert.equal(
      runtimeEvaluateCount,
      countBeforeBlocked,
      'No command from an invalid batch may be sent over the WebSocket',
    );
  } finally {
    await mgr.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('HostBrowserManager.cdpBatch falls back to sequential for mixed browser/target sessions and handles mid-batch failures cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-cdp-batch-edge-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'space', 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const cdpPort = (wss.address() as { port: number }).port;

  type InboundCdpMsg = {
    id: number;
    method: string;
    sessionId?: string;
    params?: Record<string, unknown>;
  };

  let mode: 'normal' | 'mixed-check' | 'mid-batch-error' | 'disconnect-mid-batch' = 'normal';
  const mixedTrace: string[] = [];
  const errorBatchReceived: InboundCdpMsg[] = [];
  const disconnectBatchReceived: InboundCdpMsg[] = [];

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as InboundCdpMsg;
      if (msg.method === 'Target.createTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { targetId: 'T_EDGE' } }));
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'S_EDGE' } }));
        return;
      }
      if (msg.method === 'Target.getTargets') {
        if (mode === 'mixed-check') {
          mixedTrace.push(`recv:${msg.method}:${msg.sessionId ?? 'browser'}`);
          setTimeout(() => {
            mixedTrace.push(`reply:${msg.method}`);
            ws.send(
              JSON.stringify({
                id: msg.id,
                result: {
                  targetInfos: [{ targetId: 'T_EDGE', type: 'page', title: 'Edge', url: 'https://example.com/' }],
                },
              }),
            );
          }, 25);
          return;
        }
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: {
              targetInfos: [{ targetId: 'T_EDGE', type: 'page', title: 'Edge', url: 'https://example.com/' }],
            },
          }),
        );
        return;
      }
      if (mode === 'mixed-check' && msg.method === 'Runtime.evaluate') {
        mixedTrace.push(`recv:${msg.method}:${msg.sessionId ?? 'browser'}`);
        ws.send(JSON.stringify({ id: msg.id, result: { result: { value: 'after-targets' } } }));
        return;
      }
      if (mode === 'mid-batch-error' && msg.method === 'Runtime.evaluate') {
        errorBatchReceived.push(msg);
        if (errorBatchReceived.length === 3) {
          ws.send(JSON.stringify({ id: errorBatchReceived[0]!.id, result: { result: { value: 'ok-1' } } }));
          ws.send(JSON.stringify({ id: errorBatchReceived[1]!.id, error: { message: 'boom-cmd-2' } }));
          ws.send(JSON.stringify({ id: errorBatchReceived[2]!.id, error: { message: 'boom-cmd-3' } }));
        }
        return;
      }
      if (mode === 'disconnect-mid-batch' && msg.method === 'Runtime.evaluate') {
        disconnectBatchReceived.push(msg);
        if (disconnectBatchReceived.length === 2) {
          ws.close();
        }
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    commandTimeoutMs: 2_000,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    launchImpl: async (opts) => ({
      binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
      pid: 22349,
      wsUrl: `ws://127.0.0.1:${cdpPort}`,
      debugPort: cdpPort,
      profileDir: opts.profileDir,
      process: {} as unknown as import('node:child_process').ChildProcess,
      isAlive: () => true,
      stop: async () => undefined,
      onExit: () => () => undefined,
    }),
  });

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  try {
    await mgr.newTab('https://example.com/');

    // 1. Mixed browser-scope + target-session batch (no explicit targetId) must execute sequentially
    mode = 'mixed-check';
    const mixedRes = await mgr.cdpBatch([
      { method: 'Target.getTargets' },
      { method: 'Runtime.evaluate', params: { expression: '1' } },
    ]);
    mode = 'normal';
    assert.equal(mixedRes.ok, true, `Mixed batch failed: ${mixedRes.error}`);
    assert.deepEqual(mixedTrace, [
      'recv:Target.getTargets:browser',
      'reply:Target.getTargets',
      'recv:Runtime.evaluate:S_EDGE',
    ]);
    assert.equal(mixedRes.results?.length, 2);

    // 2. Mid-batch CDP error returns { ok: false, targetId, error } with no unhandled rejection
    mode = 'mid-batch-error';
    const errRes = await mgr.cdpBatch(
      [
        { method: 'Runtime.evaluate', params: { expression: '1' } },
        { method: 'Runtime.evaluate', params: { expression: '2' } },
        { method: 'Runtime.evaluate', params: { expression: '3' } },
      ],
      'T_EDGE',
    );
    mode = 'normal';
    assert.equal(errRes.ok, false);
    assert.equal(errRes.targetId, 'T_EDGE');
    assert.match(errRes.error ?? '', /boom-cmd-2/);

    // 3. WebSocket disconnect mid-batch returns { ok: false, targetId, error } cleanly
    mode = 'disconnect-mid-batch';
    const discRes = await mgr.cdpBatch(
      [
        { method: 'Runtime.evaluate', params: { expression: 'a' } },
        { method: 'Runtime.evaluate', params: { expression: 'b' } },
      ],
      'T_EDGE',
    );
    mode = 'normal';
    assert.equal(discRes.ok, false);
    assert.equal(discRes.targetId, 'T_EDGE');
    assert.ok(discRes.error);

    // Allow microtasks/timers to flush to catch any late unhandledRejection
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(unhandled.length, 0, `Unexpected unhandled rejections: ${String(unhandled)}`);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await mgr.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveCdpEditCommands maps primary-modifier shortcuts and HostBrowserManager.dispatchInput attaches commands on keyDown only', async () => {
  // Pure unit checks (CDP modifiers: Alt=1, Control=2, Meta=4, Shift=8)
  assert.deepEqual(resolveCdpEditCommands('v', 4), ['Paste']);
  assert.deepEqual(resolveCdpEditCommands('V', 4 | 8), ['PasteAndMatchStyle']);
  assert.deepEqual(resolveCdpEditCommands('c', 2), ['Copy']);
  assert.deepEqual(resolveCdpEditCommands('x', 4), ['Cut']);
  assert.deepEqual(resolveCdpEditCommands('a', 2), ['SelectAll']);
  assert.deepEqual(resolveCdpEditCommands('z', 4), ['Undo']);
  assert.deepEqual(resolveCdpEditCommands('Z', 4 | 8), ['Redo']);
  assert.deepEqual(resolveCdpEditCommands('y', 2), ['Redo']);
  assert.equal(resolveCdpEditCommands('y', 4), undefined);
  assert.equal(resolveCdpEditCommands('v', 1 | 4), undefined); // Alt+Meta+v must not trigger Paste
  assert.equal(resolveCdpEditCommands('v', 0), undefined);
  assert.equal(resolveCdpEditCommands('a', 4 | 8), undefined);

  // Live HostBrowserManager.dispatchInput verification
  const root = mkdtempSync(join(tmpdir(), 'hi0-cdp-edit-cmds-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'space', 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const cdpPort = (wss.address() as { port: number }).port;
  const keyEvents: Array<Record<string, unknown>> = [];

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> };
      if (msg.method === 'Target.createTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { targetId: 'T_EDIT' } }));
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'S_EDIT' } }));
        return;
      }
      if (msg.method === 'Target.getTargets') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: {
              targetInfos: [{ targetId: 'T_EDIT', type: 'page', title: 'Excalidraw', url: 'https://excalidraw.com/' }],
            },
          }),
        );
        return;
      }
      if (msg.method === 'Input.dispatchKeyEvent') {
        keyEvents.push(msg.params ?? {});
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    launchImpl: async (opts) => ({
      binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
      pid: 22347,
      wsUrl: `ws://127.0.0.1:${cdpPort}`,
      debugPort: cdpPort,
      profileDir: opts.profileDir,
      process: {} as unknown as import('node:child_process').ChildProcess,
      isAlive: () => true,
      stop: async () => undefined,
      onExit: () => () => undefined,
    }),
  });

  try {
    await mgr.newTab('https://excalidraw.com/');
    await mgr.dispatchInput({ type: 'key', eventType: 'keyDown', key: 'v', code: 'KeyV', modifiers: 4 });
    await mgr.dispatchInput({ type: 'key', eventType: 'keyUp', key: 'v', code: 'KeyV', modifiers: 4 });

    assert.equal(keyEvents.length, 2);
    assert.deepEqual(keyEvents[0]?.commands, ['Paste']);
    assert.equal(keyEvents[1]?.commands, undefined);
  } finally {
    await mgr.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('HostBrowserManager.installTargetSecurityFence pipelines setup CDP commands before resuming', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-fence-pipeline-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'space', 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const cdpPort = (wss.address() as { port: number }).port;

  let activeSocket: import('ws').WebSocket | null = null;
  const heldSessions = new Set(['S_FENCE', 'S_WORKER']);
  const heldBySession = new Map<
    string,
    Array<{ id: number; method: string; respond: (payload: Record<string, unknown>) => void }>
  >();

  const waitForCondition = async (predicate: () => boolean, label: string, timeoutMs = 2_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for: ${label}`);
      }
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  wss.on('connection', (ws) => {
    activeSocket = ws;
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as {
        id: number;
        method: string;
        params?: Record<string, unknown>;
        sessionId?: string;
      };

      if (msg.sessionId && heldSessions.has(msg.sessionId)) {
        const list = heldBySession.get(msg.sessionId) ?? [];
        list.push({
          id: msg.id,
          method: msg.method,
          respond: (payload) => ws.send(JSON.stringify({ id: msg.id, ...payload })),
        });
        heldBySession.set(msg.sessionId, list);
        return;
      }

      if (msg.method === 'Browser.getVersion') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: {
              product: 'HeadlessChrome/136.0.0.0',
              userAgent:
                'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/136.0.0.0 Safari/537.36',
            },
          }),
        );
        return;
      }
      if (msg.method === 'Target.getTargets') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: {
              targetInfos: [{ targetId: 'T1', type: 'page', title: 'Initial', url: 'about:blank' }],
            },
          }),
        );
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'S1' } }));
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    viewport: { width: 800, height: 600, dpr: 2 },
    initialColorScheme: 'dark',
    launchImpl: async (opts) => ({
      binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
      pid: 22348,
      wsUrl: `ws://127.0.0.1:${cdpPort}`,
      debugPort: cdpPort,
      profileDir: opts.profileDir,
      process: {} as unknown as import('node:child_process').ChildProcess,
      isAlive: () => true,
      stop: async () => undefined,
      onExit: () => () => undefined,
    }),
  });

  try {
    await mgr.ensureStarted();
    const cdpSocket = activeSocket as import('ws').WebSocket | null;
    assert.ok(cdpSocket, 'Expected active mock CDP WebSocket');

    // 1. Page target with UA override + color scheme: all 9 setup commands must dispatch concurrently
    cdpSocket.send(
      JSON.stringify({
        method: 'Target.attachedToTarget',
        params: {
          sessionId: 'S_FENCE',
          targetInfo: { targetId: 'T_FENCE', type: 'page', title: 'Fence Test', url: 'https://example.com/' },
          waitingForDebugger: true,
        },
      }),
    );

    const expectedPageSetupOrder = [
      'Fetch.enable',
      'Emulation.setUserAgentOverride',
      'Target.setAutoAttach',
      'Page.enable',
      'Runtime.enable',
      'Network.enable',
      'Page.setInterceptFileChooserDialog',
      'Emulation.setDeviceMetricsOverride',
      'Emulation.setEmulatedMedia',
    ];

    await waitForCondition(
      () => (heldBySession.get('S_FENCE')?.length ?? 0) === expectedPageSetupOrder.length,
      'all 9 page setup commands dispatched concurrently without awaiting prior responses',
    );

    const pageCmds = heldBySession.get('S_FENCE')!;
    assert.deepEqual(
      pageCmds.map((c) => c.method),
      expectedPageSetupOrder,
      'Setup commands must be written in exact wire order',
    );
    assert.equal(
      pageCmds.some((c) => c.method === 'Runtime.runIfWaitingForDebugger'),
      false,
      'Runtime.runIfWaitingForDebugger must not run while setup commands are still pending',
    );

    // Reject Network.enable and resolve everything except Fetch.enable; resume must still wait for Fetch.enable
    for (const cmd of pageCmds) {
      if (cmd.method === 'Fetch.enable') continue;
      if (cmd.method === 'Network.enable') {
        cmd.respond({ error: { code: -32000, message: 'simulated failure' } });
      } else {
        cmd.respond({ result: {} });
      }
    }

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(
      pageCmds.some((c) => c.method === 'Runtime.runIfWaitingForDebugger'),
      false,
      'A single setup command rejection must not resume target while Fetch.enable is still in flight',
    );

    // Resolve Fetch.enable; Runtime.runIfWaitingForDebugger must now fire
    pageCmds.find((c) => c.method === 'Fetch.enable')!.respond({ result: {} });

    await waitForCondition(
      () => pageCmds.some((c) => c.method === 'Runtime.runIfWaitingForDebugger'),
      'Runtime.runIfWaitingForDebugger after all page setup commands settle',
    );
    pageCmds.find((c) => c.method === 'Runtime.runIfWaitingForDebugger')!.respond({ result: {} });

    const internals = mgr as unknown as {
      sessionReady: Map<string, Promise<void>>;
      tabViewportSig: Map<string, string>;
    };
    await internals.sessionReady.get('S_FENCE');
    assert.equal(
      internals.tabViewportSig.get('T_FENCE'),
      '800x600@2',
      'tabViewportSig must update when Emulation.setDeviceMetricsOverride succeeds',
    );

    // 2. Non-page target (worker): only Fetch.enable + Emulation.setUserAgentOverride dispatch concurrently
    cdpSocket.send(
      JSON.stringify({
        method: 'Target.attachedToTarget',
        params: {
          sessionId: 'S_WORKER',
          targetInfo: { targetId: 'T_WORKER', type: 'worker', title: '', url: 'https://example.com/worker.js' },
          waitingForDebugger: true,
        },
      }),
    );

    await waitForCondition(
      () => (heldBySession.get('S_WORKER')?.length ?? 0) === 2,
      'worker setup commands dispatched concurrently',
    );

    const workerCmds = heldBySession.get('S_WORKER')!;
    assert.deepEqual(
      workerCmds.map((c) => c.method),
      ['Fetch.enable', 'Emulation.setUserAgentOverride'],
    );
    assert.equal(
      workerCmds.some((c) => c.method === 'Runtime.runIfWaitingForDebugger'),
      false,
    );

    for (const cmd of workerCmds) {
      cmd.respond({ result: {} });
    }
    await waitForCondition(
      () => workerCmds.some((c) => c.method === 'Runtime.runIfWaitingForDebugger'),
      'Runtime.runIfWaitingForDebugger for worker after setup settles',
    );
    workerCmds.find((c) => c.method === 'Runtime.runIfWaitingForDebugger')!.respond({ result: {} });
    await internals.sessionReady.get('S_WORKER');
    assert.equal(internals.tabViewportSig.has('T_WORKER'), false);
  } finally {
    await mgr.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('HostBrowserManager: notifyFrameSubscriberReady wakes deferred CDP ACKs immediately, guards edge cases, and frames screencast packets in a single buffer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-ack-wake-zerocopy-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'space', 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const cdpSent: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
  const ackWaiters = new Map<number, (atMs: number) => void>();
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const cdpPort = (wss.address() as { port: number }).port;
  let activeCdpSocket: import('ws').WebSocket | null = null;
  let targetCounter = 0;

  wss.on('connection', (ws) => {
    activeCdpSocket = ws;
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as {
        id: number;
        method: string;
        params?: Record<string, unknown>;
        sessionId?: string;
      };
      cdpSent.push({ method: msg.method, params: msg.params, sessionId: msg.sessionId });
      if (msg.method === 'Page.screencastFrameAck') {
        const ackId = Number(msg.params?.sessionId);
        const waiter = ackWaiters.get(ackId);
        if (waiter) {
          ackWaiters.delete(ackId);
          waiter(performance.now());
        }
      }
      if (msg.method === 'Target.getTargets') {
        const infos = [];
        for (let i = 1; i <= Math.max(1, targetCounter); i += 1) {
          infos.push({ targetId: `T${i}`, type: 'page', title: `Tab ${i}`, url: 'about:blank' });
        }
        ws.send(JSON.stringify({ id: msg.id, result: { targetInfos: infos } }));
        return;
      }
      if (msg.method === 'Target.createTarget') {
        targetCounter += 1;
        const tid = `T${targetCounter}`;
        const sid = `S${targetCounter}`;
        ws.send(JSON.stringify({ id: msg.id, result: { targetId: tid } }));
        ws.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: sid,
              targetInfo: { targetId: tid, type: 'page', title: `Tab ${targetCounter}`, url: 'about:blank' },
              waitingForDebugger: false,
            },
          }),
        );
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        const tid = String(msg.params?.targetId ?? 'T1');
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: `S-${tid}` } }));
        return;
      }
      if (msg.method === 'Page.getNavigationHistory') {
        ws.send(JSON.stringify({ id: msg.id, result: { currentIndex: 0, entries: [{ id: 1, url: 'about:blank', title: '' }] } }));
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  let fakeAlive = true;
  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    viewport: { width: 1280, height: 800, dpr: 1 },
    launchImpl: async (opts) => {
      targetCounter = 1;
      fakeAlive = true;
      return {
        binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
        pid: 33445,
        wsUrl: `ws://127.0.0.1:${cdpPort}`,
        debugPort: cdpPort,
        profileDir: opts.profileDir,
        process: {} as unknown as import('node:child_process').ChildProcess,
        isAlive: () => fakeAlive,
        stop: async () => {
          fakeAlive = false;
        },
        onExit: () => () => undefined,
      };
    },
  });

  try {
    await mgr.newTab('https://example.com');
    let backpressured = false;
    const receivedFrames: HostBrowserFrameEvent[] = [];
    const unsub = mgr.subscribeFrames(
      (f) => receivedFrames.push(f),
      { isBackpressured: () => backpressured },
    );
    await new Promise((r) => setTimeout(r, 40));

    const startSc1 = cdpSent.find((c) => c.method === 'Page.startScreencast');
    assert.ok(startSc1?.sessionId, 'Expected Page.startScreencast sessionId');
    const sid1 = startSc1.sessionId;

    // 1. Deferred ACK wakes immediately on notifyFrameSubscriberReady (< 20ms vs 35ms poll)
    backpressured = true;
    const tinyJpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    activeCdpSocket!.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: sid1,
        params: { sessionId: 101, data: tinyJpegB64, metadata: { deviceWidth: 1280, deviceHeight: 800 } },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      cdpSent.filter((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 101).length,
      0,
      'ACK must remain deferred while backpressured',
    );

    // Calling notifyFrameSubscriberReady while still backpressured is a no-op
    mgr.notifyFrameSubscriberReady();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(
      cdpSent.filter((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 101).length,
      0,
      'ACK must not flush while subscriber is still backpressured',
    );

    const ack101Promise = new Promise<number>((resolve) => ackWaiters.set(101, resolve));
    backpressured = false;
    const wakeStart = performance.now();
    mgr.notifyFrameSubscriberReady();
    const ack101At = await ack101Promise;
    const wakeLatencyMs = ack101At - wakeStart;
    assert.ok(
      wakeLatencyMs < 20,
      `Expected immediate ACK wake (<20ms, vs 35ms poll), got ${wakeLatencyMs.toFixed(2)}ms`,
    );

    // Wait past the 35ms fallback timer to verify no duplicate ACK is sent
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(
      cdpSent.filter((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 101).length,
      1,
      'Deferred ACK must not fire twice after immediate wake',
    );

    // 2. No-op when deferredAck is null
    const acksBeforeNoop = cdpSent.filter((c) => c.method === 'Page.screencastFrameAck').length;
    mgr.notifyFrameSubscriberReady();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      cdpSent.filter((c) => c.method === 'Page.screencastFrameAck').length,
      acksBeforeNoop,
      'notifyFrameSubscriberReady with no deferredAck must be a no-op',
    );

    // 3. Single-buffer wire framing parity & tabSnapshots immutability
    const sampleJpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x03, 0x20, 0x05, 0x00, 0x01]),
      Buffer.from('host-browser-zero-copy-frame-payload-0123456789abcdef', 'utf8'),
      Buffer.from([0xff, 0xd9]),
    ]);
    activeCdpSocket!.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: sid1,
        params: {
          sessionId: 102,
          data: sampleJpeg.toString('base64'),
          metadata: { deviceWidth: 1280, deviceHeight: 800 },
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(receivedFrames.length, 1);
    const frame = receivedFrames[0]!;
    assert.equal(Buffer.isBuffer(frame.packet), true);
    assert.equal(Buffer.isBuffer(frame.jpeg), true);
    assert.equal(
      frame.jpeg.buffer,
      frame.packet.buffer,
      'frame.jpeg must be a zero-copy subarray view over frame.packet',
    );
    assert.equal(
      frame.jpeg.byteOffset,
      frame.packet.byteOffset + HOST_BROWSER_FRAME_HEADER_BYTES,
      'frame.jpeg must begin immediately after the 10-byte wire header',
    );
    assert.deepEqual(frame.jpeg, sampleJpeg);
    const expectedPacket = encodeHostBrowserFrame(frame.width, frame.height, frame.seq, sampleJpeg);
    assert.deepEqual(frame.packet, expectedPacket, 'Single-buffer packet must match encodeHostBrowserFrame byte-for-byte');
    const decoded = decodeHostBrowserFrame(frame.packet);
    assert.ok(decoded);
    assert.equal(decoded.width, frame.width);
    assert.equal(decoded.height, frame.height);
    assert.equal(decoded.seq, frame.seq);
    assert.deepEqual(decoded.jpeg, sampleJpeg);

    const snapshot = await mgr.getTabSnapshot(frame.targetId, { maxAgeMs: 60_000 });
    assert.ok(snapshot, 'Expected cached tab snapshot from screencast frame');
    assert.deepEqual(snapshot.buffer, sampleJpeg);
    assert.deepEqual(frame.packet, expectedPacket, 'Cached snapshot must not mutate packet bytes');

    // 4. Stale session edge case: tab switch invalidates deferred ACK on old session
    backpressured = true;
    activeCdpSocket!.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: sid1,
        params: { sessionId: 103, data: tinyJpegB64, metadata: { deviceWidth: 1280, deviceHeight: 800 } },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    await mgr.newTab('https://example.org');
    await new Promise((r) => setTimeout(r, 30));
    backpressured = false;
    mgr.notifyFrameSubscriberReady();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(
      cdpSent.filter((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 103).length,
      0,
      'Deferred ACK from previous screencast session must not fire after tab switch',
    );

    unsub();
    await mgr.stop();
    // 5. Stopped browser edge case: safe no-op
    mgr.notifyFrameSubscriberReady();
  } finally {
    await mgr.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('HostBrowserManager: gates background load snapshots and settle timers on active UI subscribers while preserving on-demand getTabSnapshot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-bg-snapshot-gate-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'space', 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const sampleJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  const sampleJpegB64 = sampleJpeg.toString('base64');
  const captureCalls: Array<{ sessionId?: string; params?: Record<string, unknown> }> = [];

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const cdpPort = (wss.address() as { port: number }).port;
  let activeCdpSocket: import('ws').WebSocket | null = null;
  let targetCounter = 0;
  const targetUrls = new Map<string, string>();
  const targetSessions = new Map<string, string>();

  wss.on('connection', (ws) => {
    activeCdpSocket = ws;
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as {
        id: number;
        method: string;
        params?: Record<string, unknown>;
        sessionId?: string;
      };
      if (msg.method === 'Page.captureScreenshot') {
        captureCalls.push({ sessionId: msg.sessionId, params: msg.params });
        ws.send(JSON.stringify({ id: msg.id, result: { data: sampleJpegB64 } }));
        return;
      }
      if (msg.method === 'Target.getTargets') {
        const infos = [];
        for (let i = 1; i <= Math.max(1, targetCounter); i += 1) {
          const tid = `T${i}`;
          infos.push({
            targetId: tid,
            type: 'page',
            title: `Tab ${i}`,
            url: targetUrls.get(tid) ?? 'about:blank',
          });
        }
        ws.send(JSON.stringify({ id: msg.id, result: { targetInfos: infos } }));
        return;
      }
      if (msg.method === 'Target.createTarget') {
        targetCounter += 1;
        const tid = `T${targetCounter}`;
        const sid = `S${targetCounter}`;
        const url = typeof msg.params?.url === 'string' ? msg.params.url : 'about:blank';
        targetUrls.set(tid, url);
        targetSessions.set(tid, sid);
        ws.send(JSON.stringify({ id: msg.id, result: { targetId: tid } }));
        ws.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: sid,
              targetInfo: { targetId: tid, type: 'page', title: `Tab ${targetCounter}`, url },
              waitingForDebugger: false,
            },
          }),
        );
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        const tid = String(msg.params?.targetId ?? 'T1');
        const sid = targetSessions.get(tid) ?? `S-${tid}`;
        targetSessions.set(tid, sid);
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: sid } }));
        return;
      }
      if (msg.method === 'Page.navigate') {
        const url = typeof msg.params?.url === 'string' ? msg.params.url : 'about:blank';
        for (const [tid, sid] of targetSessions.entries()) {
          if (sid === msg.sessionId) {
            targetUrls.set(tid, url);
            break;
          }
        }
        ws.send(JSON.stringify({ id: msg.id, result: { frameId: 'F-main' } }));
        return;
      }
      if (msg.method === 'Page.getNavigationHistory') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: { currentIndex: 0, entries: [{ id: 1, url: 'https://example.com/', title: 'Example' }] },
          }),
        );
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  const emitLoadEvents = (tid: string, url: string) => {
    const sid = targetSessions.get(tid);
    assert.ok(sid && activeCdpSocket, `Expected session for ${tid}`);
    targetUrls.set(tid, url);
    activeCdpSocket.send(
      JSON.stringify({
        method: 'Page.frameStartedLoading',
        sessionId: sid,
        params: { frameId: `F-${tid}` },
      }),
    );
    activeCdpSocket.send(
      JSON.stringify({
        method: 'Page.frameNavigated',
        sessionId: sid,
        params: { frame: { id: `F-${tid}`, url } },
      }),
    );
    activeCdpSocket.send(
      JSON.stringify({
        method: 'Page.loadEventFired',
        sessionId: sid,
        params: { timestamp: Date.now() / 1000 },
      }),
    );
    activeCdpSocket.send(
      JSON.stringify({
        method: 'Page.frameStoppedLoading',
        sessionId: sid,
        params: { frameId: `F-${tid}` },
      }),
    );
  };

  let fakeAlive = true;
  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    viewport: { width: 1280, height: 800, dpr: 1 },
    launchImpl: async (opts) => {
      targetCounter = 1;
      targetUrls.set('T1', 'about:blank');
      targetSessions.set('T1', 'S1');
      fakeAlive = true;
      return {
        binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
        pid: 33446,
        wsUrl: `ws://127.0.0.1:${cdpPort}`,
        debugPort: cdpPort,
        profileDir: opts.profileDir,
        process: {} as unknown as import('node:child_process').ChildProcess,
        isAlive: () => fakeAlive,
        stop: async () => {
          fakeAlive = false;
        },
        onExit: () => () => undefined,
      };
    },
  });

  const internals = mgr as unknown as {
    tabSnapshotSettleTimers: Map<string, ReturnType<typeof setTimeout>>;
    tabSnapshots: Map<string, { buffer: Buffer; seq: number }>;
    tabs: Map<string, { loading?: boolean; snapshotSeq?: number }>;
  };

  try {
    // 1. Headless session (0 stateSubscribers, 0 frameSubscribers): zero Page.captureScreenshot calls
    const tab1Res = await mgr.newTab('https://example.com');
    const tab1Id = tab1Res.tab!.id;
    emitLoadEvents(tab1Id, 'https://example.com/');
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(internals.tabs.get(tab1Id)?.loading, false, 'Tab loading state must still clear in headless mode');
    assert.equal(captureCalls.length, 0, 'Headless load must not trigger immediate Page.captureScreenshot');
    assert.equal(internals.tabSnapshotSettleTimers.size, 0, 'Headless load must not schedule settle timers');
    assert.equal(internals.tabSnapshots.has(tab1Id), false, 'Headless load must not populate tabSnapshots');

    // Wait past both +750ms and +2,200ms settle windows
    await new Promise((r) => setTimeout(r, 2_350));
    assert.equal(captureCalls.length, 0, 'Headless load must emit zero Page.captureScreenshot calls across 0-2.2s window');

    // 2. Explicit on-demand getTabSnapshot still works while headless
    const onDemand = await mgr.getTabSnapshot(tab1Id);
    assert.ok(onDemand, 'Explicit on-demand getTabSnapshot must still succeed when headless');
    assert.deepEqual(onDemand.buffer, sampleJpeg);
    assert.equal(captureCalls.length, 1, 'On-demand getTabSnapshot must invoke Page.captureScreenshot once');

    // 3. Connected UI session (stateSubscribers > 0): runs immediate, +750ms, and +2,200ms passes
    const unsubState = mgr.subscribeState(() => undefined);
    const tab2Res = await mgr.newTab('https://example.org', { background: true });
    const tab2Id = tab2Res.tab!.id;
    const beforeTab2 = captureCalls.length;
    emitLoadEvents(tab2Id, 'https://example.org/');

    // Immediate pass
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(captureCalls.length, beforeTab2 + 1, 'Active UI subscriber must trigger immediate background capture');
    assert.equal(internals.tabSnapshots.has(tab2Id), true, 'tabSnapshots must be populated for active UI session');
    assert.ok((internals.tabs.get(tab2Id)?.snapshotSeq ?? 0) > 0, 'snapshotSeq must increment for active UI session');
    assert.equal(internals.tabSnapshotSettleTimers.has(tab2Id), true, '750ms settle timer must be scheduled');

    // +750ms single settle pass (no redundant 3rd +2,200ms capture storm)
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(captureCalls.length, beforeTab2 + 2, 'Active UI subscriber must run +750ms settle pass');
    assert.equal(internals.tabSnapshotSettleTimers.has(tab2Id), false, 'Settle timer must clear after single +750ms pass');

    // 4. Unsubscribing the last UI subscriber during 0-2.2s cancels pending settle timers
    const unsubFrames = mgr.subscribeFrames(() => undefined);
    await new Promise((r) => setTimeout(r, 30));
    const tab3Res = await mgr.newTab('https://example.net', { background: true });
    const tab3Id = tab3Res.tab!.id;
    const beforeTab3 = captureCalls.length;
    emitLoadEvents(tab3Id, 'https://example.net/');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(captureCalls.length, beforeTab3 + 1, 'Immediate capture should fire while UI subscribers are attached');
    assert.equal(internals.tabSnapshotSettleTimers.has(tab3Id), true, 'Settle timer must be pending');

    // Unsubscribing state while frame subscriber remains active must NOT cancel pending settle timers
    unsubState();
    assert.equal(
      internals.tabSnapshotSettleTimers.has(tab3Id),
      true,
      'Settle timers must remain active while frameSubscribers is non-empty',
    );

    // Unsubscribing the last frame subscriber must immediately cancel all pending settle timers
    unsubFrames();
    assert.equal(
      internals.tabSnapshotSettleTimers.size,
      0,
      'Disconnecting last UI subscriber must immediately cancel all pending settle timers',
    );
    const countAfterLastUnsub = captureCalls.length;
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(
      captureCalls.length,
      countAfterLastUnsub,
      'No trailing background captures may fire after the last UI subscriber disconnects',
    );

    // 5. Reverse disconnect order: state-only subscriber disconnect also clears pending settle timers
    const unsubStateOnly = mgr.subscribeState(() => undefined);
    emitLoadEvents(tab3Id, 'https://example.net/page-2');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(internals.tabSnapshotSettleTimers.has(tab3Id), true, 'Settle timer must be pending for state-only subscriber');
    unsubStateOnly();
    assert.equal(
      internals.tabSnapshotSettleTimers.size,
      0,
      'Disconnecting last state subscriber must immediately cancel all pending settle timers',
    );
  } finally {
    await mgr.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('HostBrowserManager: resizeViewport updates only active tab across 5 background tabs and lazily syncs on activateTab and captureScreenshot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hb-lazy-tabs-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const cdpSent: Array<{ method: string; sessionId?: string; params?: Record<string, unknown> }> = [];
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const cdpPort = (wss.address() as AddressInfo).port;

  let nextTargetNum = 1;
  const targetInfos: Array<{ targetId: string; type: string; title: string; url: string }> = [
    { targetId: 'T1', type: 'page', title: 'New Tab', url: 'about:blank' },
  ];

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as {
        id: number;
        method: string;
        sessionId?: string;
        params?: Record<string, unknown>;
      };
      cdpSent.push({ method: msg.method, sessionId: msg.sessionId, params: msg.params });

      if (msg.method === 'Target.getTargets') {
        ws.send(JSON.stringify({ id: msg.id, result: { targetInfos } }));
        return;
      }
      if (msg.method === 'Target.createTarget') {
        nextTargetNum += 1;
        const tid = `T${nextTargetNum}`;
        const sid = `S${nextTargetNum}`;
        const info = { targetId: tid, type: 'page', title: `Tab ${nextTargetNum}`, url: String(msg.params?.url ?? 'about:blank') };
        targetInfos.push(info);
        ws.send(JSON.stringify({ id: msg.id, result: { targetId: tid } }));
        ws.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: { sessionId: sid, targetInfo: info, waitingForDebugger: false },
          }),
        );
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        const tid = String(msg.params?.targetId ?? 'T1');
        const sid = tid.replace(/^T/, 'S');
        const info = targetInfos.find((t) => t.targetId === tid) ?? {
          targetId: tid,
          type: 'page',
          title: tid,
          url: 'https://example.com/',
        };
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: sid } }));
        ws.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: { sessionId: sid, targetInfo: info, waitingForDebugger: false },
          }),
        );
        return;
      }
      if (msg.method === 'Page.captureScreenshot') {
        ws.send(JSON.stringify({ id: msg.id, result: { data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') } }));
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    viewport: { width: 1280, height: 800, dpr: 1 },
    launchImpl: async (opts) => ({
      binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
      pid: 41001,
      wsUrl: `ws://127.0.0.1:${cdpPort}`,
      debugPort: cdpPort,
      profileDir: opts.profileDir,
      process: {} as unknown as import('node:child_process').ChildProcess,
      isAlive: () => true,
      stop: async () => undefined,
      onExit: () => () => undefined,
    }),
  });

  try {
    // Open 1 active tab + 5 attached background tabs (T1..T6, active = T6)
    await mgr.newTab('https://example.com/1');
    for (let i = 2; i <= 6; i++) {
      await mgr.newTab(`https://example.com/${i}`);
    }
    assert.equal(mgr.getStatus().activeTabId, 'T6');
    assert.equal(mgr.getStatus().tabCount, 6);

    // Resize: must send Emulation.setDeviceMetricsOverride ONLY to the active tab (S6)
    const beforeResizeIdx = cdpSent.length;
    await mgr.resizeViewport(1024, 720, 2);
    const resizeMetrics = cdpSent
      .slice(beforeResizeIdx)
      .filter((c) => c.method === 'Emulation.setDeviceMetricsOverride');
    assert.equal(resizeMetrics.length, 1, 'resizeViewport must update only the active tab');
    assert.equal(resizeMetrics[0]!.sessionId, 'S6');
    assert.equal(resizeMetrics[0]!.params?.width, 1024);
    assert.equal(resizeMetrics[0]!.params?.height, 720);
    assert.equal(resizeMetrics[0]!.params?.deviceScaleFactor, 2);

    // captureScreenshot on outdated background tab T2 must apply Emulation.setDeviceMetricsOverride BEFORE Page.captureScreenshot
    const beforeShotIdx = cdpSent.length;
    const shot1 = await mgr.captureScreenshot('T2');
    assert.equal(shot1.ok, true);
    const shot1Cmds = cdpSent.slice(beforeShotIdx).filter((c) => c.sessionId === 'S2');
    const metricsIdx = shot1Cmds.findIndex((c) => c.method === 'Emulation.setDeviceMetricsOverride');
    const captureIdx = shot1Cmds.findIndex((c) => c.method === 'Page.captureScreenshot');
    assert.ok(metricsIdx >= 0, 'captureScreenshot must lazily sync outdated background tab viewport');
    assert.ok(captureIdx > metricsIdx, 'Emulation.setDeviceMetricsOverride must run before Page.captureScreenshot');
    assert.equal(shot1Cmds[metricsIdx]!.params?.width, 1024);
    assert.equal(shot1Cmds[metricsIdx]!.params?.height, 720);
    assert.equal(shot1Cmds[metricsIdx]!.params?.deviceScaleFactor, 2);

    // Second captureScreenshot on T2 at the same viewport must NOT re-send Emulation.setDeviceMetricsOverride
    const beforeShot2Idx = cdpSent.length;
    const shot2 = await mgr.captureScreenshot('T2');
    assert.equal(shot2.ok, true);
    assert.equal(
      cdpSent.slice(beforeShot2Idx).filter((c) => c.method === 'Emulation.setDeviceMetricsOverride').length,
      0,
      'Up-to-date tab must skip redundant Emulation.setDeviceMetricsOverride on captureScreenshot',
    );

    // activateTab on outdated background tab T3 must apply Emulation.setDeviceMetricsOverride before returning
    const beforeActivateIdx = cdpSent.length;
    const actRes = await mgr.activateTab('T3');
    assert.equal(actRes.ok, true);
    const actMetrics = cdpSent
      .slice(beforeActivateIdx)
      .filter((c) => c.method === 'Emulation.setDeviceMetricsOverride' && c.sessionId === 'S3');
    assert.equal(actMetrics.length, 1, 'activateTab must lazily sync outdated background tab viewport');
    assert.equal(actMetrics[0]!.params?.width, 1024);
    assert.equal(actMetrics[0]!.params?.height, 720);
    assert.equal(actMetrics[0]!.params?.deviceScaleFactor, 2);
  } finally {
    await mgr.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('HostBrowserManager: rapid resizeViewport calls debounce into one settled screencast restart and cancel cleanly on stop', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hb-sc-debounce-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const cdpSent: Array<{ method: string; sessionId?: string; params?: Record<string, unknown> }> = [];
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const cdpPort = (wss.address() as AddressInfo).port;

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as {
        id: number;
        method: string;
        sessionId?: string;
        params?: Record<string, unknown>;
      };
      cdpSent.push({ method: msg.method, sessionId: msg.sessionId, params: msg.params });
      if (msg.method === 'Target.getTargets') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: { targetInfos: [{ targetId: 'T1', type: 'page', title: 'New Tab', url: 'about:blank' }] },
          }),
        );
        return;
      }
      if (msg.method === 'Target.createTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { targetId: 'T1' } }));
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'S1' } }));
        ws.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: 'S1',
              targetInfo: { targetId: 'T1', type: 'page', title: 'Home', url: 'https://example.com/' },
              waitingForDebugger: false,
            },
          }),
        );
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    viewport: { width: 800, height: 600, dpr: 1 },
    launchImpl: async (opts) => ({
      binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
      pid: 41002,
      wsUrl: `ws://127.0.0.1:${cdpPort}`,
      debugPort: cdpPort,
      profileDir: opts.profileDir,
      process: {} as unknown as import('node:child_process').ChildProcess,
      isAlive: () => true,
      stop: async () => undefined,
      onExit: () => () => undefined,
    }),
  });

  try {
    await mgr.newTab('https://example.com/');
    const unsub = mgr.subscribeFrames(() => undefined);
    await new Promise((r) => setTimeout(r, 40));

    const startsBefore = cdpSent.filter((c) => c.method === 'Page.startScreencast').length;
    const stopsBefore = cdpSent.filter((c) => c.method === 'Page.stopScreencast').length;
    assert.equal(startsBefore, 1);

    // Trigger 5 rapid resizes within the debounce window
    for (let i = 1; i <= 5; i++) {
      await mgr.resizeViewport(800 + i * 40, 600 + i * 20, 1);
      await new Promise((r) => setTimeout(r, 15));
    }

    // Immediately after the burst, screencast should not have restarted repeatedly
    assert.equal(
      cdpSent.filter((c) => c.method === 'Page.startScreencast').length,
      startsBefore,
      'Screencast must wait until dimensions settle before restarting',
    );

    // Wait for debounce window to settle
    await new Promise((r) => setTimeout(r, 160));

    const startsAfter = cdpSent.filter((c) => c.method === 'Page.startScreencast').slice(startsBefore);
    const stopsAfter = cdpSent.filter((c) => c.method === 'Page.stopScreencast').slice(stopsBefore);
    assert.equal(startsAfter.length, 1, 'Rapid resizes must coalesce into exactly one Page.startScreencast');
    assert.equal(stopsAfter.length, 1, 'Rapid resizes must coalesce into exactly one Page.stopScreencast');
    assert.equal(startsAfter[0]!.params?.maxWidth, 1000);
    assert.equal(startsAfter[0]!.params?.maxHeight, 700);

    unsub();
  } finally {
    await mgr.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('HostBrowserManager: pipelined input preserves FIFO wire order and serializes stale-session recovery without duplicate Target.attachToTarget', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hb-input-recovery-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const cdpPort = (wss.address() as AddressInfo).port;

  let attachCalls = 0;
  let releaseSecondAttach: (() => void) | null = null;
  const dispatchedOnS1: Array<{ id: number; method: string; key?: string; type?: string }> = [];
  const dispatchedOnS2: Array<{ id: number; method: string; key?: string; type?: string }> = [];
  const pendingS1Inputs: Array<{ id: number; ws: import('ws').WebSocket }> = [];

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as {
        id: number;
        method: string;
        sessionId?: string;
        params?: Record<string, unknown>;
      };

      if (msg.method === 'Target.getTargets') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: { targetInfos: [{ targetId: 'T1', type: 'page', title: 'New Tab', url: 'about:blank' }] },
          }),
        );
        return;
      }
      if (msg.method === 'Target.createTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { targetId: 'T1' } }));
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        attachCalls += 1;
        const sid = `S${attachCalls}`;
        if (attachCalls === 1) {
          ws.send(JSON.stringify({ id: msg.id, result: { sessionId: sid } }));
          ws.send(
            JSON.stringify({
              method: 'Target.attachedToTarget',
              params: {
                sessionId: sid,
                targetInfo: { targetId: 'T1', type: 'page', title: 'Input', url: 'https://example.com/' },
                waitingForDebugger: false,
              },
            }),
          );
          return;
        }
        // Hold the recovery attach briefly so concurrent failures and new sends overlap with recovery
        releaseSecondAttach = () => {
          ws.send(JSON.stringify({ id: msg.id, result: { sessionId: sid } }));
          ws.send(
            JSON.stringify({
              method: 'Target.attachedToTarget',
              params: {
                sessionId: sid,
                targetInfo: { targetId: 'T1', type: 'page', title: 'Input', url: 'https://example.com/' },
                waitingForDebugger: false,
              },
            }),
          );
        };
        return;
      }
      if (msg.method === 'Input.dispatchKeyEvent' || msg.method === 'Input.dispatchMouseEvent') {
        if (msg.sessionId === 'S1') {
          dispatchedOnS1.push({
            id: msg.id,
            method: msg.method,
            key: typeof msg.params?.key === 'string' ? msg.params.key : undefined,
            type: typeof msg.params?.type === 'string' ? msg.params.type : undefined,
          });
          pendingS1Inputs.push({ id: msg.id, ws });
          return;
        }
        if (msg.sessionId === 'S2') {
          dispatchedOnS2.push({
            id: msg.id,
            method: msg.method,
            key: typeof msg.params?.key === 'string' ? msg.params.key : undefined,
            type: typeof msg.params?.type === 'string' ? msg.params.type : undefined,
          });
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
          return;
        }
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    launchImpl: async (opts) => ({
      binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
      pid: 41003,
      wsUrl: `ws://127.0.0.1:${cdpPort}`,
      debugPort: cdpPort,
      profileDir: opts.profileDir,
      process: {} as unknown as import('node:child_process').ChildProcess,
      isAlive: () => true,
      stop: async () => undefined,
      onExit: () => () => undefined,
    }),
  });

  try {
    await mgr.newTab('https://example.com/');
    assert.equal(attachCalls, 1);

    // Fire 3 concurrent pipelined inputs without awaiting the first response
    const p1 = mgr.dispatchInput({ type: 'key', eventType: 'keyDown', key: 'a', code: 'KeyA' });
    const p2 = mgr.dispatchInput({ type: 'key', eventType: 'keyUp', key: 'a', code: 'KeyA' });
    const p3 = mgr.dispatchInput({ type: 'mouse', eventType: 'mousePressed', x: 50, y: 60, button: 'left' });

    // Wait for all 3 to arrive on S1 in strict FIFO order
    const s1Deadline = Date.now() + 2000;
    while (Date.now() < s1Deadline && dispatchedOnS1.length < 3) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(dispatchedOnS1.length, 3, 'All 3 pipelined inputs must reach CDP concurrently');
    assert.deepEqual(
      dispatchedOnS1.map((c) => c.type),
      ['keyDown', 'keyUp', 'mousePressed'],
      'Pipelined inputs must be sent in strict FIFO wire order',
    );
    assert.ok(dispatchedOnS1[0]!.id < dispatchedOnS1[1]!.id && dispatchedOnS1[1]!.id < dispatchedOnS1[2]!.id);

    // Fail all 3 with stale-session error simultaneously
    for (const item of pendingS1Inputs) {
      item.ws.send(
        JSON.stringify({
          id: item.id,
          error: { code: -32001, message: 'Session with given id not found.' },
        }),
      );
    }

    // Wait for recovery to reach Target.attachToTarget (note: waitForTargetSession polls briefly before fallback attach,
    // so speed up by waiting up to 6s — or we can check attachCalls === 2)
    // Wait: waitForTargetSession polls for 5000ms before Target.attachToTarget fallback.
    // Let's wait until releaseSecondAttach is set.
    const attachDeadline = Date.now() + 7000;
    while (Date.now() < attachDeadline && !releaseSecondAttach) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(releaseSecondAttach, 'Recovery should invoke Target.attachToTarget');
    assert.equal(attachCalls, 2, 'Concurrent stale-session failures must trigger only ONE recovery Target.attachToTarget');

    // Enqueue a 4th input while recovery is in flight — it must pause until recovery finishes
    const p4 = mgr.dispatchInput({ type: 'mouse', eventType: 'mouseReleased', x: 50, y: 60, button: 'left' });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(dispatchedOnS1.length, 3, 'New input must pause and NOT send to stale S1 while recovery is in flight');
    assert.equal(dispatchedOnS2.length, 0, 'New input must pause until recovery attaches S2');

    // Release recovery attach -> all 3 retried + 4th input should succeed on S2 with no extra attach calls
    (releaseSecondAttach as () => void)();
    const results = await Promise.all([p1, p2, p3, p4]);
    assert.deepEqual(
      results.map((r) => r.ok),
      [true, true, true, true],
      'All pipelined and paused inputs must succeed after single recovery',
    );
    assert.equal(attachCalls, 2, 'Must never duplicate Target.attachToTarget during pipelined recovery');
    assert.equal(dispatchedOnS2.length, 4, 'All 4 inputs must be delivered on recovered session S2');
  } finally {
    await mgr.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('HostBrowserManager isolates tab ownership, prevents background desktops from hijacking viewer focus, and scopes default CDP commands by owner', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hb-owner-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'space', 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const cdpPort = (wss.address() as AddressInfo).port;

  let nextTargetNum = 1;
  const targetInfos = new Map<string, { targetId: string; type: string; title: string; url: string }>();
  const sessionByTarget = new Map<string, string>();
  const targetBySession = new Map<string, string>();
  const evalCalls: Array<{ targetId: string; expr: string }> = [];
  const createTargetFlags: Array<{ targetId: string; background?: boolean }> = [];

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as {
        id: number;
        method: string;
        sessionId?: string;
        params?: Record<string, unknown>;
      };
      if (msg.method === 'Target.getTargets') {
        ws.send(JSON.stringify({ id: msg.id, result: { targetInfos: Array.from(targetInfos.values()) } }));
        return;
      }
      if (msg.method === 'Target.createTarget') {
        const tid = `T${nextTargetNum++}`;
        const sid = `S_${tid}`;
        const url = typeof msg.params?.url === 'string' ? msg.params.url : 'about:blank';
        createTargetFlags.push({
          targetId: tid,
          ...(msg.params?.background !== undefined ? { background: Boolean(msg.params.background) } : {}),
        });
        targetInfos.set(tid, { targetId: tid, type: 'page', title: tid, url });
        sessionByTarget.set(tid, sid);
        targetBySession.set(sid, tid);
        ws.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: { sessionId: sid, targetInfo: targetInfos.get(tid), waitingForDebugger: false },
          }),
        );
        ws.send(JSON.stringify({ id: msg.id, result: { targetId: tid } }));
        return;
      }
      if (msg.method === 'Page.navigate' && msg.sessionId) {
        const tid = targetBySession.get(msg.sessionId);
        if (tid && targetInfos.has(tid) && typeof msg.params?.url === 'string') {
          targetInfos.get(tid)!.url = msg.params.url;
        }
        ws.send(JSON.stringify({ id: msg.id, result: { frameId: 'F1' } }));
        return;
      }
      if (msg.method === 'Runtime.evaluate' && msg.sessionId) {
        const tid = targetBySession.get(msg.sessionId) ?? '';
        evalCalls.push({ targetId: tid, expr: String(msg.params?.expression ?? '') });
        ws.send(JSON.stringify({ id: msg.id, result: { result: { value: tid } } }));
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    launchImpl: async (opts) => ({
      binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
      pid: 41004,
      wsUrl: `ws://127.0.0.1:${cdpPort}`,
      debugPort: cdpPort,
      profileDir: opts.profileDir,
      process: {} as unknown as import('node:child_process').ChildProcess,
      isAlive: () => true,
      stop: async () => undefined,
      onExit: () => () => undefined,
    }),
  });

  try {
    // Desktop A opens its tab and viewer focuses on Desktop A
    const tabA = await mgr.newTab('https://example.com/a', { ownerSessionId: 'sess-a' });
    assert.equal(tabA.ok, true);
    const tidA = tabA.tab!.targetId;
    assert.equal(tabA.tab?.ownerSessionId, 'sess-a');
    assert.equal(tabA.activeTabId, tidA);

    await mgr.setViewerFocusOwner('session:sess-a');

    // Background Desktop B opens a tab -> MUST open in background and NEVER steal activeTabId from Desktop A
    const tabB = await mgr.newTab('https://example.com/b', { ownerSessionId: 'sess-b' });
    assert.equal(tabB.ok, true);
    const tidB = tabB.tab!.targetId;
    assert.equal(tabB.tab?.ownerSessionId, 'sess-b');
    assert.equal(tabB.activeTabId, tidA, 'Background Desktop B must not steal activeTabId from focused Desktop A');
    assert.equal(
      createTargetFlags.find((f) => f.targetId === tidB)?.background,
      true,
      'Desktop B tab must be created with background=true while viewer focuses Desktop A',
    );

    // External agent (claude-code) opens a tab -> tagged with ownerClient, also non-hijacking
    const tabExt = await mgr.newTab('https://example.com/ext', { ownerClient: 'claude-code' });
    assert.equal(tabExt.ok, true);
    assert.equal(tabExt.tab?.ownerClient, 'claude-code');
    assert.equal(tabExt.activeTabId, tidA);

    // Default CDP command without explicit targetId routes to caller's own desktop tab!
    const evalB = await mgr.cdpCommand(
      'Runtime.evaluate',
      { expression: 'location.href' },
      undefined,
      { ownerSessionId: 'sess-b' },
    );
    assert.equal(evalB.ok, true);
    assert.equal(evalB.targetId, tidB, 'CDP command owned by sess-b must resolve to sess-b tab, not active tab A');

    // Switching viewer focus to Desktop B activates Desktop B's tab cleanly
    await mgr.setViewerFocusOwner('session:sess-b');
    assert.equal(mgr.getStatus().activeTabId, tidB);
  } finally {
    await mgr.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('HostBrowserManager.stop() mid-doStart() awaits startup settlement and terminates launched browser handle', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hb-stop-mid-start-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'space', 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  let resolveLaunch: (() => void) | null = null;
  let launchedAlive = true;
  const stopGraceCalls: Array<number | undefined> = [];
  let launchEntered = false;

  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    launchImpl: async (opts) => {
      launchEntered = true;
      await new Promise<void>((resolve) => {
        resolveLaunch = resolve;
      });
      return {
        binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
        pid: 42001,
        wsUrl: 'ws://127.0.0.1:1',
        debugPort: 1,
        profileDir: opts.profileDir,
        process: {} as unknown as import('node:child_process').ChildProcess,
        isAlive: () => launchedAlive,
        stop: async (graceMs?: number) => {
          stopGraceCalls.push(graceMs);
          launchedAlive = false;
        },
        onExit: () => () => undefined,
      };
    },
  });

  try {
    const startPromise = mgr.ensureStarted();
    const waitDeadline = Date.now() + 1_000;
    while (!launchEntered && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(launchEntered, true, 'doStart() should reach launchImpl');

    let stopSettled = false;
    const stopPromise = mgr.stop(200).then(() => {
      stopSettled = true;
    });

    // stop() must wait for in-flight doStart() to settle before returning
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(stopSettled, false, 'stop() must wait for active startPromise settlement');

    // Release launchImpl -> doStart() must detect stale generation, stop launched handle, and reject
    (resolveLaunch as (() => void) | null)?.();

    await assert.rejects(startPromise, /stopped during startup/i);
    await stopPromise;

    assert.equal(stopSettled, true);
    assert.equal(launchedAlive, false, 'Launched browser handle must be terminated');
    assert.deepEqual(stopGraceCalls, [200], 'Aborted startup must terminate launched handle with stop() graceMs');
    assert.equal(mgr.isRunning(), false);
    assert.equal(mgr.getStatus().pid, null);
  } finally {
    await mgr.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('HostBrowserManager.stop() bounds hung Page.stopScreencast and Browser.close so browser.stop() runs within 500ms', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hb-bounded-stop-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'space', 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const cdpPort = (wss.address() as AddressInfo).port;

  let stopScreencastReceived = false;
  let browserCloseReceived = false;
  let launchedAlive = true;
  let browserStopCalledAt = 0;
  const stopGraceCalls: Array<number | undefined> = [];

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { id: number; method: string; sessionId?: string };
      if (msg.method === 'Target.getTargets') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: { targetInfos: [{ targetId: 'T1', type: 'page', title: 'Page', url: 'https://example.com/' }] },
          }),
        );
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'S1' } }));
        return;
      }
      if (msg.method === 'Page.stopScreencast') {
        stopScreencastReceived = true;
        // Intentionally hang — never reply
        return;
      }
      if (msg.method === 'Browser.close') {
        browserCloseReceived = true;
        // Intentionally hang — never reply
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    launchImpl: async (opts) => ({
      binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
      pid: 42002,
      wsUrl: `ws://127.0.0.1:${cdpPort}`,
      debugPort: cdpPort,
      profileDir: opts.profileDir,
      process: {} as unknown as import('node:child_process').ChildProcess,
      isAlive: () => launchedAlive,
      stop: async (graceMs?: number) => {
        browserStopCalledAt = Date.now();
        stopGraceCalls.push(graceMs);
        launchedAlive = false;
      },
      onExit: () => () => undefined,
    }),
  });

  try {
    // Subscribe frames so screencastSessionId is active during stop()
    const unsub = mgr.subscribeFrames(() => undefined);
    await mgr.ensureStarted();
    assert.equal(mgr.isRunning(), true);

    const stopStartedAt = Date.now();
    await mgr.stop(200);
    const totalElapsedMs = Date.now() - stopStartedAt;
    const elapsedToBrowserStopMs = browserStopCalledAt - stopStartedAt;

    unsub();
    assert.equal(stopScreencastReceived, true, 'stop() should attempt Page.stopScreencast');
    assert.equal(browserCloseReceived, false, 'Hung Page.stopScreencast should exhaust shared 150ms budget and skip Browser.close');
    assert.equal(launchedAlive, false);
    assert.deepEqual(stopGraceCalls, [200]);
    assert.ok(
      elapsedToBrowserStopMs < 500,
      `browser.stop() must be invoked well before 500ms step budget (took ${elapsedToBrowserStopMs}ms)`,
    );
    assert.ok(
      totalElapsedMs < 500,
      `stop() with hung CDP teardown must complete within 500ms (took ${totalElapsedMs}ms)`,
    );
  } finally {
    await mgr.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('HostBrowserManager terminates stale browser on unexpected CDP WebSocket close before next ensureStarted()', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hb-unexpected-close-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'space', 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const cdpPort = (wss.address() as AddressInfo).port;

  const serverSockets: WebSocket[] = [];
  wss.on('connection', (ws) => {
    serverSockets.push(ws);
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { id: number; method: string };
      if (msg.method === 'Target.getTargets') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: { targetInfos: [{ targetId: 'T1', type: 'page', title: 'Page', url: 'https://example.com/' }] },
          }),
        );
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'S1' } }));
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  let launchCount = 0;
  let firstBrowserStopped = false;
  let releaseFirstBrowserStop: (() => void) | null = null;
  let secondLaunchStartedBeforeFirstStopFinished = false;
  const aliveByPid = new Map<number, boolean>();

  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    launchImpl: async (opts) => {
      launchCount += 1;
      const pid = 42100 + launchCount;
      if (launchCount === 2 && !firstBrowserStopped) {
        secondLaunchStartedBeforeFirstStopFinished = true;
      }
      aliveByPid.set(pid, true);
      return {
        binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
        pid,
        wsUrl: `ws://127.0.0.1:${cdpPort}`,
        debugPort: cdpPort,
        profileDir: opts.profileDir,
        process: {} as unknown as import('node:child_process').ChildProcess,
        isAlive: () => aliveByPid.get(pid) === true,
        stop: async () => {
          if (pid === 42101) {
            await new Promise<void>((resolve) => {
              releaseFirstBrowserStop = resolve;
            });
            firstBrowserStopped = true;
          }
          aliveByPid.set(pid, false);
        },
        onExit: () => () => undefined,
      };
    },
  });

  try {
    await mgr.ensureStarted();
    assert.equal(launchCount, 1);
    assert.equal(mgr.isRunning(), true);
    assert.equal(mgr.getStatus().pid, 42101);

    // Server abruptly closes CDP WebSocket while Chromium process is still alive
    serverSockets[0]!.close(1011, 'unexpected drop');

    const waitDeadline = Date.now() + 1_000;
    while (!releaseFirstBrowserStop && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(releaseFirstBrowserStop, 'Unexpected WebSocket close must immediately trigger browser.stop()');
    assert.equal(mgr.isRunning(), false);
    assert.equal(mgr.getStatus().pid, null, 'this.browser must be cleared immediately on unexpected close');

    // Calling ensureStarted() right away must wait until the stale browser finishes stopping
    const relaunchPromise = mgr.ensureStarted();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(launchCount, 1, 'ensureStarted() must not spawn a second browser while stale browser is still terminating');

    (releaseFirstBrowserStop as () => void)();
    await relaunchPromise;

    assert.equal(secondLaunchStartedBeforeFirstStopFinished, false);
    assert.equal(firstBrowserStopped, true);
    assert.equal(aliveByPid.get(42101), false);
    assert.equal(launchCount, 2);
    assert.equal(mgr.isRunning(), true);
    assert.equal(mgr.getStatus().pid, 42102);
  } finally {
    await mgr.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('HostBrowserManager.connectWebSocket() rejects pre-open close without error, cleans up listeners, and clears startPromise', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hb-preopen-close-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'space', 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const cdpPort = (wss.address() as AddressInfo).port;

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { id: number; method: string };
      if (msg.method === 'Target.getTargets') {
        ws.send(JSON.stringify({ id: msg.id, result: { targetInfos: [] } }));
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  let wsAttempt = 0;
  let fakeWs: EventEmitter | null = null;
  let launchCount = 0;
  const stoppedPids: number[] = [];

  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    launchImpl: async (opts) => {
      launchCount += 1;
      const pid = 42200 + launchCount;
      let alive = true;
      return {
        binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
        pid,
        wsUrl: `ws://127.0.0.1:${cdpPort}`,
        debugPort: cdpPort,
        profileDir: opts.profileDir,
        process: {} as unknown as import('node:child_process').ChildProcess,
        isAlive: () => alive,
        stop: async () => {
          alive = false;
          stoppedPids.push(pid);
        },
        onExit: () => () => undefined,
      };
    },
    webSocketFactory: (wsUrl, wsOptions) => {
      wsAttempt += 1;
      if (wsAttempt === 1) {
        const emitter = new EventEmitter();
        fakeWs = emitter;
        (emitter as unknown as { readyState: number; close: () => void }).readyState = WebSocket.CONNECTING;
        (emitter as unknown as { close: () => void }).close = () => undefined;
        // Emit close before open with NO error event
        setTimeout(() => {
          emitter.emit('close', 1006, Buffer.from('handshake closed'));
        }, 15);
        return emitter as unknown as WebSocket;
      }
      return new WebSocket(wsUrl, wsOptions);
    },
  });

  try {
    await assert.rejects(
      mgr.ensureStarted(),
      /CDP WebSocket closed before open.*code=1006.*handshake closed/,
    );
    assert.ok(fakeWs);
    const settledEmitter = fakeWs as EventEmitter;
    assert.equal(settledEmitter.listenerCount('open'), 0, 'open startup listener must be removed on close');
    assert.equal(settledEmitter.listenerCount('close'), 0, 'close startup listener must be removed on close');
    assert.deepEqual(stoppedPids, [42201], 'Failed startup must stop the launched browser handle');
    assert.equal(mgr.isRunning(), false);

    // Subsequent ensureStarted() must not be wedged by a stale startPromise and should succeed
    await mgr.ensureStarted();
    assert.equal(launchCount, 2);
    assert.equal(mgr.isRunning(), true);
    assert.equal(mgr.getStatus().pid, 42202);
  } finally {
    await mgr.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

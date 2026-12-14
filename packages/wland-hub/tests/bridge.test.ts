import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MCP_TOOL_NAMES } from '@hi0/protocol';
import { WebSocket } from 'ws';
import { InputArbiter } from '../src/index.ts';
import { createMcpRuntime, MCP_TOOL_DEFINITIONS } from '../src/mcp-runtime.ts';
import { createHubServer } from '../src/server.ts';
import { AppleContainerVmDriver, type GuestAppInfo } from '../src/vm-driver.ts';

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-hub-bridge-test-'));
    const prevKeyfile = process.env.HI0_VAULT_KEYFILE_ONLY;
    process.env.HI0_VAULT_KEYFILE_ONLY = '1';
    try {
      await fn(dir);
    } finally {
      if (prevKeyfile === undefined) {
        delete process.env.HI0_VAULT_KEYFILE_ONLY;
      } else {
        process.env.HI0_VAULT_KEYFILE_ONLY = prevKeyfile;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test(
  'AppleContainerVmDriver injects CAP_NET_ADMIN, reads firewall health, filters legacy webapps, and routes URLs to Chromium',
  withTempDir(async (dir) => {
    const apps: GuestAppInfo[] = [
      {
        id: 'chromium',
        title: 'Chromium',
        kind: 'builtin',
        installed: true,
        preinstalled: true,
        running: true,
        pid: 101,
        pinnedInDock: true,
      },
      {
        id: 'mousepad',
        title: 'Mousepad',
        kind: 'catalog',
        installed: false,
        preinstalled: false,
        running: false,
        pid: null,
        pinnedInDock: false,
      },
    ];
    const recordedRequests: Array<{ method: string; url: string; body: unknown }> = [];

    const mockLauncher = createHttpServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
      recordedRequests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        body: parsed,
      });

      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            waylandReady: true,
            firewallActive: true,
            blockedCidrs: ['10.0.0.0/8', '192.168.0.0/16'],
            apps,
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/install') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            app: parsed?.app,
            pkg: parsed?.pkg ?? parsed?.app,
            alreadyInstalled: false,
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/launch') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, app: parsed?.app, pid: 222 }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/browser/tabs/new') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            tab: { id: 't1', url: String(parsed?.url ?? ''), targetId: 'T-1' },
            tabs: [{ id: 't1', url: String(parsed?.url ?? ''), targetId: 'T-1' }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolveListen) => {
      mockLauncher.listen(0, '127.0.0.1', resolveListen);
    });
    const addr = mockLauncher.address();
    const launcherPort = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const vm = new AppleContainerVmDriver({
        baseDataDir: join(dir, 'app-support'),
        workspaceDir: join(dir, 'space'),
        launcherPort,
      });

      const runArgs = vm.buildContainerRunArgs();
      const capIdx = runArgs.indexOf('--cap-add');
      assert.ok(capIdx !== -1 && runArgs[capIdx + 1] === 'CAP_NET_ADMIN');

      const st = await vm.status();
      assert.equal(st.waylandReady, true);
      assert.equal(st.firewallActive, true);
      assert.deepEqual(st.blockedCidrs, ['10.0.0.0/8', '192.168.0.0/16']);
      assert.equal(st.apps[0]?.title, 'Chromium');
      assert.equal(st.apps[0]?.kind, 'builtin');

      const installRes = await vm.installApp('mousepad', 'mousepad');
      assert.equal(installRes.ok, true);
      assert.equal(installRes.pkg, 'mousepad');

      const launchUrlRes = await vm.launchApp('https://www.notion.so');
      assert.equal(launchUrlRes.ok, true);
      assert.equal(launchUrlRes.app, 'chromium');
      assert.equal(launchUrlRes.openedUrl, 'https://www.notion.so');

      // Verify offline status defaults firewall fields cleanly
      const offlineVm = new AppleContainerVmDriver({
        baseDataDir: join(dir, 'app-support'),
        workspaceDir: join(dir, 'space'),
        launcherPort: 1,
      });
      const offlineStatus = await offlineVm.status();
      assert.equal(offlineStatus.firewallActive, false);
      assert.deepEqual(offlineStatus.blockedCidrs, []);
    } finally {
      await new Promise<void>((resolveClose, rejectClose) => {
        mockLauncher.close((err) => (err ? rejectClose(err) : resolveClose()));
      });
    }
  }),
);

test('MCP runtime keeps 12 frozen V1 tools and relaxes app_launch to dynamic app IDs', async () => {
  assert.deepEqual(
    MCP_TOOL_DEFINITIONS.map((d) => d.name),
    [...MCP_TOOL_NAMES],
  );
  const appLaunchDef = MCP_TOOL_DEFINITIONS.find((d) => d.name === 'app_launch');
  assert.ok(appLaunchDef);
  const props = appLaunchDef.inputSchema.properties as {
    app: { type: string; enum?: unknown; description?: string };
  };
  assert.equal(props.app.type, 'string');
  assert.equal(props.app.enum, undefined);
  assert.ok(props.app.description);

  const launched: Array<{ app: string; args?: string[] }> = [];
  const installed: string[] = [];
  const arbiter = new InputArbiter();
  const runtime = createMcpRuntime({
    arbiter,
    vm: {
      status: async () => ({
        runtime: 'apple-container',
        vmName: 'hi0-computer',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        firewallActive: true,
        blockedCidrs: [],
        workspaceDir: '/tmp/ws',
        apps: [
          {
            id: 'chromium',
            title: 'Chromium',
            kind: 'builtin',
            installed: true,
            preinstalled: true,
            running: false,
            pid: null,
          },
          {
            id: 'mousepad',
            title: 'Mousepad',
            kind: 'catalog',
            installed: false,
            preinstalled: false,
            running: false,
            pid: null,
          },
        ],
      }),
      ensureRunning: async () => {
        throw new Error('unused');
      },
      launchApp: async (app, args) => {
        launched.push({ app, args });
        return { ok: true };
      },
      installApp: async (app) => {
        installed.push(app);
        return { ok: true };
      },
      reset: async () => {
        throw new Error('unused');
      },
    },
  });

  const urlRes = await runtime.executeTool('app_launch', { app: 'https://www.notion.so' });
  assert.equal(urlRes.ok, true);

  const catalogRes = await runtime.executeTool('app_launch', {
    app: 'mousepad',
    installIfMissing: true,
  });
  assert.equal(catalogRes.ok, true);
  assert.deepEqual(installed, ['mousepad']);
  assert.deepEqual(launched, [
    { app: 'https://www.notion.so', args: undefined },
    { app: 'mousepad', args: undefined },
  ]);
});

test(
  'Hub serves app install, Vault zero-secret, Handoff resume routes + /ws/control events while retiring /ws/agent',
  withTempDir(async (dir) => {
    const baseDataDir = join(dir, 'app-support');
    const agentDir = join(baseDataDir, 'agent');
    const spaceDir = join(dir, 'space');

    const appsList: GuestAppInfo[] = [];
    const installCalls: Array<{ app: string; pkg?: string }> = [];

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      agentDir,
      workspaceDir: spaceDir,
      initialControlState: 'AGENT_CONTROL',
      vm: {
        status: async () => ({
          runtime: 'apple-container',
          vmName: 'hi0-computer',
          image: 'hi0-runtime:v1',
          vmRunning: true,
          waylandReady: true,
          firewallActive: true,
          blockedCidrs: ['10.0.0.0/8'],
          workspaceDir: spaceDir,
          apps: appsList,
        }),
        ensureRunning: async () => {
          throw new Error('unused');
        },
        launchApp: async () => ({ ok: true }),
        installApp: async (app, pkg) => {
          installCalls.push({ app, pkg });
          return { ok: true };
        },
        reset: async () => {
          throw new Error('unused');
        },
      },
    });

    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const controlStates: string[] = [];
    const controlWs = new WebSocket(
      `${hub.url.replace('http', 'ws')}/ws/control?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
    );
    const initialControlMsg = new Promise<void>((resolveWs, rejectWs) => {
      controlWs.once('message', () => resolveWs());
      controlWs.once('error', rejectWs);
    });
    controlWs.on('message', (data) => {
      const ev = JSON.parse(data.toString('utf8')) as { state?: string };
      if (ev.state) controlStates.push(ev.state);
    });
    try {
      await initialControlMsg;
      const removedWebApp = await fetch(`${hub.url}/api/apps/webapp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ title: 'Notion', url: 'https://www.notion.so' }),
      });
      assert.equal(removedWebApp.status, 404);

      const installPkgRes = await fetch(`${hub.url}/api/apps/install`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ app: 'mousepad', pkg: 'mousepad' }),
      });
      assert.equal(installPkgRes.status, 200);
      assert.deepEqual(installCalls, [{ app: 'mousepad', pkg: 'mousepad' }]);

      const removedStateRes = await fetch(`${hub.url}/api/agent/state`, { headers: authHeaders });
      assert.equal(removedStateRes.status, 404);

      // Retired /ws/agent must not upgrade
      const retiredWsRejected = await new Promise<boolean>((resolveWs) => {
        const retiredWs = new WebSocket(
          `${hub.url.replace('http', 'ws')}/ws/agent?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
        );
        retiredWs.once('open', () => {
          retiredWs.close();
          resolveWs(false);
        });
        retiredWs.once('error', () => resolveWs(true));
        retiredWs.once('close', () => resolveWs(true));
      });
      assert.equal(retiredWsRejected, true);

      // Retired /api/agent/vault tombstones removed -> clean 404
      const vaultListRes = await fetch(`${hub.url}/api/agent/vault`, { headers: authHeaders });
      assert.equal(vaultListRes.status, 404);

      hub.arbiter.requestHumanTakeover({
        windowId: 'chromium',
        kind: 'review',
        reason: 'Please review the page',
      });
      assert.equal(hub.arbiter.getSnapshot().state, 'AWAITING_HUMAN');
      const extResumeRes = await fetch(`${hub.url}/api/agent/handoff/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ mode: 'external_ready' }),
      });
      assert.equal(extResumeRes.status, 200);
      const extResumeBody = (await extResumeRes.json()) as { ok: boolean; mode?: string };
      assert.equal(extResumeBody.ok, true);
      assert.equal(extResumeBody.mode, 'external_ready');
      assert.equal(hub.arbiter.getSnapshot().state, 'HUMAN_TAKEOVER');
      assert.equal(hub.arbiter.getSnapshot().locked, false);
      assert.ok(controlStates.includes('AGENT_CONTROL'));
    } finally {
      controlWs.close();
      await hub.close();
    }
  }),
);

test(
  'Hub requestHumanHandoff transitions arbiter to AWAITING_HUMAN from HUMAN_TAKEOVER',
  withTempDir(async (dir) => {
    const baseDataDir = join(dir, 'app-support');
    const agentDir = join(baseDataDir, 'agent');
    const spaceDir = join(dir, 'space');

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      agentDir,
      workspaceDir: spaceDir,
      initialControlState: 'HUMAN_TAKEOVER',
      vm: {
        status: async () => ({
          runtime: 'apple-container',
          vmName: 'hi0-computer',
          image: 'hi0-runtime:v1',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: spaceDir,
          apps: [],
        }),
        ensureRunning: async () => {
          throw new Error('unused');
        },
        launchApp: async () => ({ ok: true }),
        installApp: async () => ({ ok: true }),
        reset: async () => {
          throw new Error('unused');
        },
      },
    });

    try {
      // requestHumanHandoff transitions even from HUMAN_TAKEOVER -> AWAITING_HUMAN
      await hub.requestHumanHandoff({
        reason: 'Please solve CAPTCHA',
        app: 'chromium',
        url: 'https://gist.github.com/login',
      });
      const snap = hub.arbiter.getSnapshot();
      assert.equal(snap.state, 'AWAITING_HUMAN');
      assert.equal(snap.takeover?.kind, 'captcha');
      assert.equal(snap.takeover?.reason, 'Please solve CAPTCHA');
    } finally {
      await hub.close();
    }
  }),
);

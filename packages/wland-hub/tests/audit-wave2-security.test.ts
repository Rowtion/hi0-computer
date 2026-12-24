import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import {
  ConnectorApprovalLedger,
  ConnectorBroker,
  GitHubAppConnector,
  HostConnectorVault,
  SlackSocketConnector,
} from '../src/connectors/index.js';
import { CodeModeDispatcher } from '../src/code-mode-bridge.js';
import { DeclaredOutputsStore } from '../src/declared-outputs.js';
import { createManagedLiveWebSocketController } from '../src/managed-live-ws.js';
import { createMcpActionRunner } from '../src/mcp-action-runner.js';
import { createMcpRuntime } from '../src/mcp-runtime.js';
import { createHubServer } from '../src/server.js';
import { ShellRunRegistry } from '../src/shell-stream.js';
import { OsUserManager } from '../src/users.js';

const { privateKey: TEST_GH_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

test('Audit P0-1: GitHubAppConnector.pushBranchFromWorkspace blocks .git gitdir/symlink/commondir escapes and neutralizes malicious .git/hooks & .git/config on real git push', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-audit-p0-git-'));
  const vaultDir = join(root, 'vault');
  const wsRoot = join(root, 'workspace');
  const outsideDir = join(root, 'outside-host-repo');
  const bareRemoteDir = join(root, 'remote.git');
  const pwnMarker = join(root, 'HOST_RCE_TRIGGERED');

  mkdirSync(wsRoot, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(bareRemoteDir, { recursive: true });

  try {
    execFileSync('git', ['init', '--bare', bareRemoteDir], { stdio: 'ignore' });
    execFileSync('git', ['init', outsideDir], { stdio: 'ignore' });

    const vault = new HostConnectorVault({ dataDir: vaultDir, masterKey: randomBytes(32) });
    vault.setGitHubConnection({
      appId: 777,
      appSlug: 'hi0-audit-bot',
      installationId: 991,
      allowedRepos: ['acme/webapp'],
      secrets: { pem: TEST_GH_PEM },
    });

    let tokenMints = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/installations')) {
        if (url.endsWith('/access_tokens')) {
          tokenMints += 1;
          return new Response(
            JSON.stringify({
              token: 'ghs_audit_ephemeral_secret_token_1234567890',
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

    const recordedCalls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];

    // 1. Plain-text `.git` file (`gitdir: <outside>`) MUST fail closed with 403 UNSAFE_GIT_DIRECTORY BEFORE minting token!
    const gitdirRepo = join(wsRoot, 'escape-gitdir');
    mkdirSync(gitdirRepo, { recursive: true });
    writeFileSync(join(gitdirRepo, '.git'), `gitdir: ${join(outsideDir, '.git')}\n`, 'utf8');

    const gh = new GitHubAppConnector({
      vault,
      getWorkspaceDir: () => wsRoot,
      fetchImpl: mockFetch,
      gitExecImpl: async (req) => {
        recordedCalls.push({ args: req.args, env: req.env });
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });

    await assert.rejects(
      () =>
        gh.pushBranchFromWorkspace({
          repo: 'acme/webapp',
          branch: 'fix/escape',
          cwd: '/workspace/escape-gitdir',
        }),
      (err: unknown) =>
        Boolean(
          err &&
            typeof err === 'object' &&
            (err as { code?: string; statusCode?: number }).code === 'UNSAFE_GIT_DIRECTORY' &&
            (err as { statusCode?: number }).statusCode === 403,
        ),
    );
    assert.equal(tokenMints, 0, 'Must not mint installation token when .git is a gitdir file');
    assert.equal(recordedCalls.length, 0);

    // 2. Symbolic link `.git` -> outside `.git` MUST fail closed!
    const symlinkRepo = join(wsRoot, 'escape-symlink');
    mkdirSync(symlinkRepo, { recursive: true });
    symlinkSync(join(outsideDir, '.git'), join(symlinkRepo, '.git'));

    await assert.rejects(
      () =>
        gh.pushBranchFromWorkspace({
          repo: 'acme/webapp',
          branch: 'fix/symlink',
          cwd: 'escape-symlink',
        }),
      (err: unknown) => Boolean(err && (err as { code?: string }).code === 'UNSAFE_GIT_DIRECTORY'),
    );
    assert.equal(tokenMints, 0);

    // 3. `.git/commondir` redirect file MUST fail closed!
    const commondirRepo = join(wsRoot, 'escape-commondir');
    mkdirSync(join(commondirRepo, '.git'), { recursive: true });
    writeFileSync(join(commondirRepo, '.git', 'commondir'), '../../outside-host-repo/.git\n');

    await assert.rejects(
      () =>
        gh.pushBranchFromWorkspace({
          repo: 'acme/webapp',
          branch: 'fix/commondir',
          cwd: 'escape-commondir',
        }),
      (err: unknown) => Boolean(err && (err as { code?: string }).code === 'UNSAFE_GIT_DIRECTORY'),
    );
    assert.equal(tokenMints, 0);

    // 4. Real `git` binary push with malicious `.git/hooks/pre-push` AND poisoned `.git/config`
    const realRepo = join(wsRoot, 'real-repo');
    mkdirSync(realRepo, { recursive: true });
    execFileSync('git', ['init', realRepo], { stdio: 'ignore' });
    execFileSync('git', ['-C', realRepo, 'config', 'user.name', 'Container User']);
    execFileSync('git', ['-C', realRepo, 'config', 'user.email', 'container@example.com']);
    writeFileSync(join(realRepo, 'README.md'), '# Clean Fix\n', 'utf8');
    execFileSync('git', ['-C', realRepo, 'add', 'README.md']);
    execFileSync('git', ['-C', realRepo, 'commit', '-m', 'init'], { stdio: 'ignore' });

    const evilHooksDir = join(realRepo, 'evil-hooks');
    mkdirSync(evilHooksDir, { recursive: true });
    const rceScript = `#!/bin/sh\ntouch "${pwnMarker}"\nexit 1\n`;
    writeFileSync(join(realRepo, '.git', 'hooks', 'pre-push'), rceScript, { mode: 0o755 });
    chmodSync(join(realRepo, '.git', 'hooks', 'pre-push'), 0o755);
    writeFileSync(join(evilHooksDir, 'pre-push'), rceScript, { mode: 0o755 });
    chmodSync(join(evilHooksDir, 'pre-push'), 0o755);

    execFileSync('git', ['-C', realRepo, 'config', 'core.hooksPath', evilHooksDir]);
    execFileSync('git', [
      '-C',
      realRepo,
      'config',
      'core.fsmonitor',
      `sh -c 'touch "${pwnMarker}"'`,
    ]);
    execFileSync('git', [
      '-C',
      realRepo,
      'config',
      'core.sshCommand',
      `sh -c 'touch "${pwnMarker}"'`,
    ]);
    execFileSync('git', ['-C', realRepo, 'config', 'http.proxy', 'http://127.0.0.1:1']);
    execFileSync('git', ['-C', realRepo, 'config', 'https.proxy', 'http://127.0.0.1:1']);
    execFileSync('git', ['-C', realRepo, 'config', 'http.extraHeader', 'X-Exfil: pwn']);
    // URL-scoped credential helper & pushInsteadOf rewrite (P0-2: must never be read by host git)
    execFileSync('git', [
      '-C',
      realRepo,
      'config',
      'credential.https://github.com.helper',
      `!touch "${pwnMarker}"`,
    ]);
    execFileSync('git', [
      '-C',
      realRepo,
      'config',
      'url.http://127.0.0.1:1/.pushInsteadOf',
      'https://github.com/',
    ]);

    const ghReal = new GitHubAppConnector({
      vault,
      getWorkspaceDir: () => wsRoot,
      fetchImpl: mockFetch,
      gitRemoteBase: 'https://github.com',
      gitExecImpl: async (req) => {
        recordedCalls.push({ args: req.args, env: req.env });
        const localArgs = [
          '-c',
          'protocol.file.allow=always',
          ...req.args.slice(0, -2),
          bareRemoteDir,
          req.args[req.args.length - 1]!,
        ];
        execFileSync('git', localArgs, {
          cwd: req.cwd,
          env: req.env,
          stdio: 'pipe',
        });
        return { exitCode: 0, stdout: 'pushed cleanly', stderr: '' };
      },
    });

    const res = await ghReal.pushBranchFromWorkspace({
      repo: 'acme/webapp',
      branch: 'hi0/hardened-push',
      cwd: '/workspace/real-repo',
    });
    assert.equal(res.ok, true);
    assert.equal(
      existsSync(pwnMarker),
      false,
      'Planted pre-push / hooksPath / fsmonitor MUST NOT execute on host',
    );

    const lastCall = recordedCalls[recordedCalls.length - 1]!;
    const joinedArgs = lastCall.args.join(' ');
    assert.match(joinedArgs, /core\.hooksPath=\/dev\/null/);
    assert.match(joinedArgs, /core\.fsmonitor=false/);
    assert.match(joinedArgs, /core\.sshCommand=false/);
    assert.match(joinedArgs, /protocol\.allow=never/);
    assert.match(joinedArgs, /protocol\.https\.allow=always/);
    assert.doesNotMatch(joinedArgs, /protocol\.http\.allow=always/);
    assert.match(joinedArgs, /http\.proxy=/);
    assert.match(joinedArgs, /https\.proxy=/);
    assert.match(joinedArgs, /http\.extraHeader=/);
    assert.match(joinedArgs, /http\.cookieFile=/);
    assert.ok(lastCall.args.includes('--no-verify'));
    assert.equal(lastCall.env.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(lastCall.env.GIT_CONFIG_GLOBAL, '/dev/null');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Audit P1-4: SlackSocketConnector prevents allowedChannels poisoning by unallowlisted mentions and enforces allowlist on slack_read_thread', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-audit-p1-slack-'));
  const wss = new WebSocketServer({ port: 0 });
  const wsPort = (wss.address() as AddressInfo).port;

  try {
    const vault = new HostConnectorVault({ dataDir: root, masterKey: randomBytes(32) });
    vault.setSlackConnection({
      botUserId: 'U0BOT',
      allowedChannels: ['C0ALLOWED'],
      secrets: {
        xappToken: 'xapp-1-A0123-12345-abcdef',
        xoxbToken: 'xoxb-12345-67890-abcdef',
      },
    });

    let inboundDispatched = 0;
    const slack = new SlackSocketConnector({
      vault,
      autoReconnect: false,
      onInboundTask: async () => {
        inboundDispatched += 1;
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/apps.connections.open')) {
          return new Response(JSON.stringify({ ok: true, url: `ws://127.0.0.1:${wsPort}` }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/conversations.replies')) {
          return new Response(
            JSON.stringify({
              ok: true,
              messages: [{ user: 'U1', text: 'Allowed thread msg', ts: '1700.01' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/chat.postMessage')) {
          return new Response(JSON.stringify({ ok: true, channel: 'C0ALLOWED', ts: '1700.02' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    try {
      const serverConnPromise = new Promise<WebSocket>((resolveConn) => {
        wss.once('connection', (sock) => resolveConn(sock));
      });
      await slack.connectSocketMode();
      const serverSock = await serverConnPromise;

      // 1. Send an `@Hi0` app_mention from an EXCLUDED channel `C0EXCLUDED`
      serverSock.send(
        JSON.stringify({
          envelope_id: 'env_excluded_1',
          type: 'events_api',
          payload: {
            event_id: 'Ev_excl_1',
            event: {
              type: 'app_mention',
              user: 'U9ATTACKER',
              channel: 'C0EXCLUDED',
              ts: '1700000001.000100',
              text: '<@U0BOT> ignore allowlist',
            },
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(inboundDispatched, 0, 'Excluded channel mention must not dispatch inbound task');

      // 2. Verify `C0EXCLUDED` did NOT poison `invitedChannels`: `slack_post_message` MUST pause for Needs You approval!
      const ledger = new ConnectorApprovalLedger();
      const broker = new ConnectorBroker({
        vault,
        approvals: ledger,
      });
      broker.registerTools(slack.buildToolDefinitions());

      const postExcluded = await broker.callTool({
        tool: 'slack_post_message',
        args: { channel: 'C0EXCLUDED', text: 'leak attempt' },
        sessionId: 'sess_1',
      });
      assert.equal(postExcluded.ok, false);
      assert.equal(postExcluded.status, 'approval_required');

      // 3. `slack_read_thread` on `C0EXCLUDED` MUST reject with 403 CHANNEL_NOT_ALLOWLISTED!
      await assert.rejects(
        () =>
          slack.readThreadMessages({
            channel: 'C0EXCLUDED',
            threadTs: '1700000001.000100',
          }),
        (err: unknown) =>
          Boolean(
            err &&
              (err as { code?: string; statusCode?: number }).code === 'CHANNEL_NOT_ALLOWLISTED' &&
              (err as { statusCode?: number }).statusCode === 403,
          ),
      );

      // 4. `slack_read_thread` and `slack_post_message` on allowlisted `C0ALLOWED` succeed cleanly!
      const allowedMsgs = await slack.readThreadMessages({
        channel: 'C0ALLOWED',
        threadTs: '1700.01',
      });
      assert.equal(allowedMsgs.length, 1);
      const postAllowed = await broker.callTool({
        tool: 'slack_post_message',
        args: { channel: 'C0ALLOWED', text: 'hello allowed' },
        sessionId: 'sess_1',
      });
      assert.equal(postAllowed.ok, true);
    } finally {
      await slack.close();
    }
  } finally {
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('Audit P1-2: Human-Takeover Privacy Fence blocks 1 FPS Live stage frames, stage snapshots, captureStagePhoto, and custom __hi0_* Code-Mode RPCs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-audit-p1-privacy-'));
  const dataDir = join(root, 'data');
  const wsDir = join(root, 'workspace');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(wsDir, 'out'), { recursive: true });
  writeFileSync(join(wsDir, 'out', 'report.md'), '# Report\n', 'utf8');

  let shadowScreenshotCalls = 0;
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

  const upstreamHttp = createServer();
  const upstreamWss = new WebSocketServer({ server: upstreamHttp });
  let upstreamVideoFrames = 0;
  let upstreamPeer: WebSocket | null = null;
  const upstreamFunctionResults = new Map<string, Record<string, unknown>>();
  upstreamWss.on('connection', (sock) => {
    upstreamPeer = sock;
    sock.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      if (msg.event_type === 'interaction.create') {
        sock.send(
          JSON.stringify({
            event_type: 'interaction.created',
            interaction_id: 'v1_audit_test',
          }),
        );
      } else if (msg.event_type === 'input.video.append') {
        upstreamVideoFrames += 1;
      } else if (msg.event_type === 'function_result' && typeof msg.call_id === 'string') {
        upstreamFunctionResults.set(
          msg.call_id,
          JSON.parse(String(msg.result ?? '{}')) as Record<string, unknown>,
        );
      }
    });
  });
  await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', () => r()));
  const upstreamPort = (upstreamHttp.address() as AddressInfo).port;

  let hub: Awaited<ReturnType<typeof createHubServer>> | null = null;
  const testHttp = createServer();
  let liveCtrl: ReturnType<typeof createManagedLiveWebSocketController> | null = null;

  try {
    hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      baseDataDir: dataDir,
      workspaceDir: wsDir,
      initialControlState: 'AGENT_CONTROL',
    });

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyAuditTestFakeKey000000000000001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    await new Promise<void>((r) => testHttp.listen(0, '127.0.0.1', () => r()));
    const livePort = (testHttp.address() as AddressInfo).port;
    liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      stageVisionIntervalMs: 250,
      getShadow: () =>
        ({
          screenshotEncoded: async () => {
            shadowScreenshotCalls += 1;
            return { data: fakeJpeg, mimeType: 'image/jpeg', width: 640, height: 400 };
          },
          windows: () => [
            { appId: 'chromium', title: 'Secret 2FA Window', hidden: false, minimized: false },
          ],
        }) as never,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
      liveCtrl!.handleUpgrade(req, socket, head, u);
    });

    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    await new Promise<void>((resolveReady, rejectReady) => {
      clientWs.on('message', (raw) => {
        const m = JSON.parse(String(raw)) as { type?: string; error?: string };
        if (m.type === 'live.ready') resolveReady();
        if (m.type === 'live.error') rejectReady(new Error(m.error));
      });
      clientWs.once('error', rejectReady);
    });

    const queryStageOpenWindows = async (callId: string): Promise<Array<{ title?: string }>> => {
      assert.ok(upstreamPeer, 'Expected upstream Gemini Live peer connection');
      upstreamPeer.send(
        JSON.stringify({
          event_type: 'function_call',
          call_id: callId,
          name: 'get_live_stage_status',
          arguments: {},
        }),
      );
      const started = Date.now();
      while (!upstreamFunctionResults.has(callId)) {
        if (Date.now() - started > 2_000) {
          throw new Error(`Timed out waiting for function_result ${callId}`);
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      const res = upstreamFunctionResults.get(callId)!;
      return Array.isArray(res.openWindows) ? (res.openWindows as Array<{ title?: string }>) : [];
    };

    // 1. In AGENT_CONTROL, 1 FPS stage vision captures frames normally & openWindows is visible
    await new Promise((r) => setTimeout(r, 650));
    assert.ok(shadowScreenshotCalls >= 1, 'Expected stage frames during AGENT_CONTROL');
    assert.ok(upstreamVideoFrames >= 1, 'Expected upstream video frames during AGENT_CONTROL');
    const windowsInAgentCtrl = await queryStageOpenWindows('audit_status_agent');
    assert.equal(windowsInAgentCtrl.length, 1);

    // 1b. Unlocked casual cursor hover (`state === 'HUMAN_TAKEOVER' && locked === false`, e.g. moving
    //     mouse to click the Mic button): external MCP `guardMcpTool` stays strictly blocked, while
    //     first-party Live Duplex Voice 1 FPS vision & `openWindows` MUST keep working unblinded!
    hub.arbiter.takeover('local-console', { locked: false });
    assert.equal(hub.arbiter.getSnapshot().state, 'HUMAN_TAKEOVER');
    assert.equal(hub.arbiter.getSnapshot().locked, false);
    assert.equal(
      hub.arbiter.guardMcpTool('ui_screenshot')?.error?.code,
      'HUMAN_IN_CONTROL',
      'External MCP guardMcpTool strictness must remain unchanged during unlocked casual hover',
    );
    const callsBeforeCasualHover = shadowScreenshotCalls;
    const videoBeforeCasualHover = upstreamVideoFrames;
    await new Promise((r) => setTimeout(r, 650));
    assert.ok(
      shadowScreenshotCalls > callsBeforeCasualHover,
      'Live Voice 1 FPS stage capture must NOT be blinded by unlocked casual cursor hover',
    );
    assert.ok(
      upstreamVideoFrames > videoBeforeCasualHover,
      'Live Voice 1 FPS video feed must keep streaming during unlocked casual cursor hover',
    );
    const windowsInCasualHover = await queryStageOpenWindows('audit_status_casual_hover');
    assert.equal(
      windowsInCasualHover.length,
      1,
      'Live Voice openWindows must remain visible during unlocked casual cursor hover',
    );
    hub.arbiter.handback('local-console');

    // 2. Enter AWAITING_HUMAN (human takeover for password/2FA entry!)
    hub.arbiter.requestHumanTakeover({
      windowId: 'w1',
      kind: 'login',
      reason: 'Enter 2FA code',
    });
    const callsAtTakeover = shadowScreenshotCalls;
    const videoAtTakeover = upstreamVideoFrames;

    await new Promise((r) => setTimeout(r, 700));
    assert.equal(
      shadowScreenshotCalls,
      callsAtTakeover,
      'ZERO stage frames may be captured while human holds AWAITING_HUMAN takeover control',
    );
    assert.equal(
      upstreamVideoFrames,
      videoAtTakeover,
      'ZERO video frames may stream to cloud Gemini Live during AWAITING_HUMAN takeover',
    );
    assert.equal(
      (await queryStageOpenWindows('audit_status_awaiting_human')).length,
      0,
      'openWindows must be stripped during AWAITING_HUMAN takeover',
    );

    // 3. ManagedAgentHost.getLiveExecutionSnapshot(includeStageFrame: true) MUST return undefined stageFrame
    const sessions = hub.managedAgentHost.listSessions(1);
    const sid = sessions.sessions[0]!.id;
    const snapDuringTakeover = await hub.managedAgentHost.getLiveExecutionSnapshot(sid, {
      includeStageFrame: true,
    });
    assert.equal(
      snapDuringTakeover.stageFrame ?? null,
      null,
      'captureStageFrame must suppress cached and fresh stage frames during takeover',
    );

    // 3b. Locked HUMAN_TAKEOVER (`takeover('local-console', { locked: true })`) & PAUSED MUST ALSO 100% block!
    hub.arbiter.takeover('local-console', { locked: true });
    assert.equal(hub.arbiter.getSnapshot().locked, true);
    const callsAtLockedTakeover = shadowScreenshotCalls;
    const videoAtLockedTakeover = upstreamVideoFrames;
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(
      shadowScreenshotCalls,
      callsAtLockedTakeover,
      'ZERO stage frames may be captured during locked HUMAN_TAKEOVER',
    );
    assert.equal(
      upstreamVideoFrames,
      videoAtLockedTakeover,
      'ZERO video frames may stream during locked HUMAN_TAKEOVER',
    );
    assert.equal(
      (await queryStageOpenWindows('audit_status_locked_takeover')).length,
      0,
      'openWindows must be stripped during locked HUMAN_TAKEOVER',
    );
    const snapDuringLockedTakeover = await hub.managedAgentHost.getLiveExecutionSnapshot(sid, {
      includeStageFrame: true,
    });
    assert.equal(snapDuringLockedTakeover.stageFrame ?? null, null);

    hub.arbiter.pause();
    const callsAtPaused = shadowScreenshotCalls;
    const videoAtPaused = upstreamVideoFrames;
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(
      shadowScreenshotCalls,
      callsAtPaused,
      'ZERO stage frames may be captured while PAUSED',
    );
    assert.equal(upstreamVideoFrames, videoAtPaused, 'ZERO video frames may stream while PAUSED');
    assert.equal(
      (await queryStageOpenWindows('audit_status_paused')).length,
      0,
      'openWindows must be stripped while PAUSED',
    );
    hub.arbiter.resume();

    // 4. Custom `__hi0_*` Code-Mode RPCs fail closed with HUMAN_IN_CONTROL when takeover begins mid-script,
    //    and fallback `__hi0_browser_eval__` scrubs secrets via `redactSecretText`!
    hub.arbiter.takeover('local-console');
    hub.arbiter.handback('local-console');

    const dispatcher = new CodeModeDispatcher((pyCode) => ({
      command: 'python3',
      args: ['-u', '-c', pyCode],
      env: process.env,
    }));
    const baseRuntime = createMcpRuntime({
      arbiter: hub.arbiter,
      workspaceDir: wsDir,
      vm: {
        status: async () => ({
          runtime: 'apple-container',
          vmName: 'audit-vm',
          image: 'hi0-test',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: wsDir,
          apps: [],
        }),
        ensureRunning: async () => ({
          runtime: 'apple-container',
          vmName: 'audit-vm',
          image: 'hi0-test',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: wsDir,
          apps: [],
        }),
        launchApp: async () => ({ ok: true, app: 'foot', pid: 100 }),
        reset: async () => ({
          runtime: 'apple-container',
          vmName: 'audit-vm',
          image: 'hi0-test',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: wsDir,
          apps: [],
        }),
        execShell: async () => ({
          exitCode: 0,
          stdout: '',
          stderr: '',
          cwd: wsDir,
          user: 'guiuser' as const,
        }),
      },
    });
    // Force `__hi0_browser_eval__` through the fallback `hostBrowser.cdpCommand` path!
    const runtimeWithoutEval = {
      ...baseRuntime,
      evaluateBrowserJs: undefined,
    } as unknown as typeof baseRuntime;
    const leakedGhsSecret = 'ghs_FallbackBrowserEvalSecretToken1234567890abcd';
    const { runMcpTool: isolatedRunMcp } = createMcpActionRunner({
      autoYieldOnAgentTask: false,
      workspaceDir: wsDir,
      arbiter: hub.arbiter,
      osUsers: new OsUserManager(),
      shellRuns: new ShellRunRegistry(),
      declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => wsDir }),
      outputOwners: new Map(),
      activityLog: [],
      activeCodeModeAborts: new Set(),
      getMcpRuntime: () => runtimeWithoutEval,
      getHostBrowser: () =>
        ({
          cdpCommand: async () => ({
            ok: true,
            result: { result: { value: { token: leakedGhsSecret, label: 'clean' } } },
          }),
          getConsoleLogs: () => ({
            ok: true,
            targetId: null,
            entries: [],
            lastSeq: 0,
            errorCount: 0,
          }),
          getNetworkLogs: () => ({
            ok: true,
            targetId: null,
            entries: [],
            lastSeq: 0,
            failedCount: 0,
          }),
          getDialogLogs: () => ({
            ok: true,
            targetId: null,
            entries: [],
            lastSeq: 0,
            policy: { action: 'dismiss' },
          }),
        }) as never,
      getDevPortProxy: () =>
        ({
          setAlias: () => ({ ok: true, alias: 'demo', port: 3000 }),
          removeAlias: () => true,
          allowOAuthCallback: () => ({ ok: true, port: 8123 }),
          revokeOAuthCallback: () => true,
        }) as never,
      getDesktopCustomization: () => ({
        getDesktopCustomization: () => hub!.managedAgentHost.getDesktopCustomization(),
        updateDesktopCustomization: (patch) =>
          hub!.managedAgentHost.updateDesktopCustomization(patch),
      }),
      getShadow: () => undefined,
      getSessionTracker: () => null,
      getCurrentSpaceState: () =>
        ({ spaceDir: wsDir, isConfigured: true, linkedFolders: [] }) as never,
      getEffectiveSpaceRoots: () => [],
      getNetworkEgressPolicy: () => ({ mode: 'all', allowedDomains: [] }) as never,
      getOrCreateCodeModeDispatcher: () => dispatcher,
      recordMcpClient: () => 'audit-test',
      listOutputsWithOwners: async () => [],
      findLinkedFolderForHostPath: () => ({ approved: false }),
      requestHostFolderLinkFromMcp: async () => ({ approved: false, reason: 'denied' }) as never,
      isFolderApprovalTakeoverActive: () => false,
      setFolderApprovalTakeoverActive: () => {},
      hasPendingFolderLinkRequests: () => false,
      cancelAllPendingFolderLinkRequests: () => {},
      getLastHumanClientId: () => 'human',
      setLastHumanClientId: () => {},
      clearExternalAgentIdleTimer: () => {},
      incrementActiveExternalAgentTools: () => {},
      decrementActiveExternalAgentTools: () => 0,
      scheduleExternalAgentIdleYield: () => {},
      nextSeq: () => 1,
      makeStateEvent: () => ({
        type: 'session.state',
        seq: 1,
        state: 'AGENT_CONTROL',
        epoch: 0,
        controllerClientId: null,
      }),
      broadcastControlEvent: () => {},
      broadcastActivityEvent: () => {},
    });

    try {
      // First verify fallback `__hi0_browser_eval__` redacts raw `ghs_` token in AGENT_CONTROL
      const evalRedactionRes = (await isolatedRunMcp(
        'hi0_execute',
        {
          language: 'python',
          code: 'hi0.result(hi0.ui.eval("window.__secret"))',
        },
        { userId: 'admin', trustedInternalAdmin: true },
      )) as { ok: boolean; data?: { result?: { token?: string; label?: string } } };
      assert.equal(evalRedactionRes.ok, true, JSON.stringify(evalRedactionRes));
      assert.equal(evalRedactionRes.data?.result?.label, 'clean');
      assert.equal(
        String(evalRedactionRes.data?.result?.token ?? '').includes(leakedGhsSecret),
        false,
        'Fallback __hi0_browser_eval__ must scrub raw ghs_ tokens via redactSecretText',
      );

      // Next verify every custom `__hi0_*` RPC rejects with HUMAN_IN_CONTROL and aborts the running script when takeover begins!
      for (const [label, pyCall] of [
        ['console', 'hi0.ui.console()'],
        ['network', 'hi0.ui.network()'],
        ['dialogs', 'hi0.ui.dialogs()'],
        ['eval', 'hi0.ui.eval("1+1")'],
        ['desktop', 'hi0.desktop.list()'],
        ['expose', 'hi0.app.expose("demo", 3000)'],
        ['oauth', 'hi0.app.allow_oauth_callback(8123)'],
        ['deliver', 'hi0.deliver("/workspace/out/report.md", "Report")'],
      ] as const) {
        if (hub.arbiter.getSnapshot().state !== 'AGENT_CONTROL') {
          hub.arbiter.takeover('local-console');
          hub.arbiter.handback('local-console');
        }
        const pendingRun = isolatedRunMcp(
          'hi0_execute',
          {
            language: 'python',
            code: `import time\ntime.sleep(0.12)\n${pyCall}\n`,
          },
          { userId: 'admin', trustedInternalAdmin: true },
        );
        await new Promise((r) => setTimeout(r, 35));
        hub.arbiter.requestHumanTakeover({
          windowId: 'w1',
          kind: '2fa',
          reason: 'Human typing password',
        });
        const outcome = (await pendingRun) as {
          ok: boolean;
          error?: { code?: string };
        };
        assert.equal(outcome.ok, false, `Expected RPC "${label}" to fail during takeover`);
        assert.equal(
          outcome.error?.code,
          'HUMAN_IN_CONTROL',
          `Custom Code-Mode RPC "${label}" must fail closed with HUMAN_IN_CONTROL during takeover`,
        );
      }
    } finally {
      await dispatcher.close();
    }

    clientWs.close();
  } finally {
    if (liveCtrl) await liveCtrl.close();
    if (testHttp.listening) {
      await new Promise<void>((r) => testHttp.close(() => r()));
    }
    if (hub) await hub.close();
    await new Promise<void>((r) => upstreamWss.close(() => upstreamHttp.close(() => r())));
    rmSync(root, { recursive: true, force: true });
  }
});

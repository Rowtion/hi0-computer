import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { createCoalescedBackgroundTask } from '../src/live/async-output-persistence.js';
import { createManagedLiveWebSocketController } from '../src/managed-live-ws.js';
import { createHubServer } from '../src/server.js';
import { createHubSharedCapabilities } from '../src/shared-runtime-capabilities.js';

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

describe('Asynchronous persistence metadata patches', () => {
  const closers: Array<() => Promise<void> | void> = [];
  const tempDirs: string[] = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), `hi0-${prefix}-`));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    while (closers.length > 0) {
      const fn = closers.pop()!;
      await fn();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('coalesces rapid background snapshot schedules into single-flight runs and cancels cleanly on dispose', async () => {
    const calls: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const task = createCoalescedBackgroundTask<string>(async (wsRoot) => {
      calls.push(wsRoot);
      if (calls.length === 1) {
        await firstGate;
      }
    });

    task.schedule('/ws/a');
    task.schedule('/ws/b');
    task.schedule('/ws/c');
    await waitForCondition(() => calls.length === 1, 1_000, 'first coalesced run');
    assert.deepEqual(calls, ['/ws/c']);

    task.schedule('/ws/d');
    task.schedule('/ws/e');
    releaseFirst();
    await waitForCondition(() => calls.length === 2, 1_000, 'trailing coalesced run');
    assert.deepEqual(calls, ['/ws/c', '/ws/e']);

    task.schedule('/ws/cancelled');
    task.dispose();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(calls, ['/ws/c', '/ws/e']);
  });

  it('does not stall text-agent HTML or dashboard completion on slow publishLiveHtmlArtifact or saveCanvasOutput, and drops stale superseded patches', async () => {
    const dir = makeTempDir('async-cap');
    const broadcasts: Array<Record<string, unknown>> = [];
    const publishResolvers: Array<
      (val: { artifactId: string; version: number; previewUrl: string; title: string } | null) => void
    > = [];
    const saveResolvers: Array<
      (val: { path: string; relPath: string; title: string; previewUrl?: string } | null) => void
    > = [];

    const htmlV1 =
      '<!DOCTYPE html><html><head><style data-hi0-tokens></style></head><body><div id="v1">v1</div></body></html>';
    const htmlV2 =
      '<!DOCTYPE html><html><head><style data-hi0-tokens></style></head><body><div id="v2">v2</div></body></html>';
    let appRun = 0;

    const bundle = createHubSharedCapabilities({
      dataDir: dir,
      getWorkspaceDir: () => dir,
      resolveGeminiCredentials: () => null,
      getPlaybackVolume: () => 1,
      setPlaybackVolume: () => {},
      recallHistory: () => [],
      rememberPreference: () => ({ ok: true }),
      enableOsNotification: false,
      getCurrentTheme: () => 'dark',
      broadcastSpatialDeliverable: (payload) => {
        broadcasts.push(payload as unknown as Record<string, unknown>);
      },
      publishLiveHtmlArtifact: () =>
        new Promise((resolve) => {
          publishResolvers.push(resolve);
        }),
      saveCanvasOutput: () =>
        new Promise((resolve) => {
          saveResolvers.push(resolve);
        }),
      synthesizeIntelligentUi: async (sessionId, opts) => {
        if (opts.kind === 'app') {
          appRun += 1;
          return {
            ok: true,
            outputId: opts.outputId ?? 'iui_app',
            sessionId,
            mode: 'app',
            rawText: '',
            safeHtml: appRun === 1 ? htmlV1 : htmlV2,
            durationMs: 10,
            model: 'mock-frontier',
          };
        }
        return {
          ok: true,
          outputId: opts.outputId ?? 'iui_dash',
          sessionId,
          mode: 'dashboard',
          rawText: JSON.stringify({
            version: 1,
            id: 'async-dash',
            title: 'Async Dash',
            root: { type: 'stack', children: [{ type: 'hero-stat', value: 42, label: 'Score' }] },
          }),
          durationMs: 10,
          model: 'mock-frontier',
        };
      },
    });
    closers.push(() => bundle.timerManager.dispose());

    const appRes1 = await bundle.registry.execute(
      'synthesize_intelligent_ui',
      { goal: 'Build async app v1', kind: 'app', title: 'Async App' },
      { surface: 'text_worker', sessionId: 'sess_async_1' },
    );
    assert.equal(appRes1.ok, true);
    const appOutputId = String(appRes1.outputId);
    assert.equal(publishResolvers.length, 1);
    assert.equal(saveResolvers.length, 1);

    const v1Completed = broadcasts.find(
      (b) => b.outputId === appOutputId && b.status === 'completed' && b.html === htmlV1,
    );
    assert.ok(v1Completed);
    assert.equal(v1Completed.artifactId, undefined);
    assert.equal(v1Completed.savedOutputPath, undefined);

    const appRes2 = await bundle.registry.execute(
      'synthesize_intelligent_ui',
      { goal: 'Refine async app v2', kind: 'app', targetOutputId: appOutputId, title: 'Async App' },
      { surface: 'text_worker', sessionId: 'sess_async_1' },
    );
    assert.equal(appRes2.ok, true);
    assert.equal(appRes2.outputId, appOutputId);

    const countBeforeStale = broadcasts.length;
    publishResolvers[0]!({
      artifactId: 'art_stale_1',
      version: 1,
      previewUrl: 'http://127.0.0.1:59001/a/art_stale_1/',
      title: 'Async App',
    });
    saveResolvers[0]!({
      path: '/workspace/out/stale-v1.html',
      relPath: 'out/stale-v1.html',
      title: 'Async App',
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(broadcasts.length, countBeforeStale);

    publishResolvers[1]!({
      artifactId: 'art_active_2',
      version: 2,
      previewUrl: 'http://127.0.0.1:59001/a/art_active_2/',
      title: 'Async App',
    });
    saveResolvers[1]!({
      path: '/workspace/out/active-v2.html',
      relPath: 'out/active-v2.html',
      title: 'Async App',
    });
    await new Promise((r) => setTimeout(r, 20));

    const finalV2Patch = broadcasts[broadcasts.length - 1]!;
    assert.equal(finalV2Patch.outputId, appOutputId);
    assert.equal(finalV2Patch.artifactId, 'art_active_2');
    assert.equal(finalV2Patch.artifactVersion, 2);
    assert.equal(finalV2Patch.previewUrl, 'http://127.0.0.1:59001/a/art_active_2/');
    assert.equal(finalV2Patch.savedOutputPath, '/workspace/out/active-v2.html');
    assert.equal('html' in finalV2Patch, false);

    const beforeDash = broadcasts.length;
    const dashRes = await bundle.registry.execute(
      'synthesize_intelligent_ui',
      { goal: 'Show KPI score', kind: 'dashboard', title: 'Async Dash' },
      { surface: 'text_worker', sessionId: 'sess_async_1' },
    );
    assert.equal(dashRes.ok, true);
    const dashOutputId = String(dashRes.outputId);
    const dashCompleted = broadcasts
      .slice(beforeDash)
      .find((b) => b.outputId === dashOutputId && b.status === 'completed' && typeof b.text === 'string');
    assert.ok(dashCompleted);
    assert.equal(dashCompleted.savedOutputPath, undefined);

    saveResolvers[2]!({
      path: '/workspace/out/async-dash.md',
      relPath: 'out/async-dash.md',
      title: 'Async Dash',
    });
    await new Promise((r) => setTimeout(r, 20));

    const dashPatch = broadcasts[broadcasts.length - 1]!;
    assert.equal(dashPatch.outputId, dashOutputId);
    assert.equal(dashPatch.kind, 'hi0-ui');
    assert.equal(dashPatch.savedOutputPath, '/workspace/out/async-dash.md');
    assert.equal('text' in dashPatch, false);
  });

  it('delivers voice HTML, dashboard, and progressive renderLiveOutput frames without blocking on slow persistence, and drops stale patches', async () => {
    const baseDir = makeTempDir('async-voice-data');
    const workspaceDir = makeTempDir('async-voice-ws');

    let upstreamClient: WebSocket | null = null;
    const upstreamServer = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamServer });
    upstreamWss.on('connection', (ws) => {
      upstreamClient = ws;
      ws.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          ws.send(
            Buffer.from(
              JSON.stringify({ interaction_id: 'v1_async_01', event_type: 'interaction.created' }),
              'utf8',
            ),
          );
        }
      });
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', () => resolve()));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => {
      upstreamClient?.close();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    });

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyFakeAsyncVoiceKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const publishResolvers: Array<
      (val: { artifactId: string; version: number; previewUrl: string; title: string } | null) => void
    > = [];
    const saveResolvers: Array<
      (val: { path: string; relPath: string; title: string; previewUrl?: string } | null) => void
    > = [];

    const htmlV1 =
      '<!DOCTYPE html><html><head><style data-hi0-tokens></style></head><body><div id="voice-v1">v1</div></body></html>';
    const htmlV2 =
      '<!DOCTYPE html><html><head><style data-hi0-tokens></style></head><body><div id="voice-v2">v2</div></body></html>';
    let htmlRun = 0;

    const wrappedHost = Object.create(hub.managedAgentHost) as typeof hub.managedAgentHost;
    wrappedHost.synthesizeIntelligentUi = async (sid, opts) => {
      if (opts.kind === 'app') {
        htmlRun += 1;
        return {
          ok: true,
          outputId: opts.outputId ?? 'iui_voice_app',
          sessionId: sid,
          mode: 'app',
          rawText: '',
          safeHtml: htmlRun === 1 ? htmlV1 : htmlV2,
          durationMs: 10,
          model: 'mock-frontier',
        };
      }
      return {
        ok: true,
        outputId: opts.outputId ?? 'iui_voice_dash',
        sessionId: sid,
        mode: 'dashboard',
        rawText: JSON.stringify({
          version: 1,
          id: 'voice-dash',
          title: 'Voice Dash',
          root: { type: 'stack', children: [{ type: 'hero-stat', value: 99, label: 'Ready' }] },
        }),
        durationMs: 10,
        model: 'mock-frontier',
      };
    };

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: wrappedHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      outputStreamIntervalMs: 15,
      publishLiveHtmlArtifact: () =>
        new Promise((resolve) => {
          publishResolvers.push(resolve);
        }),
      saveLiveOutput: () =>
        new Promise((resolve) => {
          saveResolvers.push(resolve);
        }),
    });
    testHttp.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
      liveCtrl.handleUpgrade(req, socket, head, u);
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const browserMsgs: Array<Record<string, unknown>> = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (d, isBinary) => {
      if (!isBinary) browserMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.ready') && Boolean(upstreamClient),
      2_000,
      'live.ready',
    );

    const t0 = performance.now();
    upstreamClient!.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_voice_html_1',
        name: 'synthesize_intelligent_ui',
        arguments: { goal: 'Build voice async app v1', kind: 'app', title: 'Voice App' },
      }),
    );
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.output' && m.status === 'completed' && m.html === htmlV1),
      1_000,
      'completed voice HTML before publish settles',
    );
    assert.ok(performance.now() - t0 < 800);
    const htmlOutputId = String(
      browserMsgs.find((m) => m.type === 'live.output' && m.html === htmlV1)!.outputId,
    );

    upstreamClient!.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_voice_html_2',
        name: 'synthesize_intelligent_ui',
        arguments: {
          goal: 'Refine voice async app v2',
          kind: 'app',
          targetOutputId: htmlOutputId,
          title: 'Voice App',
        },
      }),
    );
    await waitForCondition(
      () => browserMsgs.some((m) => m.type === 'live.output' && m.status === 'completed' && m.html === htmlV2),
      1_000,
      'v2 voice HTML completed',
    );

    const countBeforeStale = browserMsgs.length;
    publishResolvers[0]!({
      artifactId: 'art_voice_stale',
      version: 1,
      previewUrl: 'http://127.0.0.1:59011/a/art_voice_stale/',
      title: 'Voice App',
    });
    saveResolvers[0]!({ path: '/workspace/out/voice-stale.html', relPath: 'out/voice-stale.html', title: 'Voice App' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(
      browserMsgs.slice(countBeforeStale).filter((m) => m.type === 'live.output').length,
      0,
    );

    publishResolvers[1]!({
      artifactId: 'art_voice_v2',
      version: 2,
      previewUrl: 'http://127.0.0.1:59011/a/art_voice_v2/',
      title: 'Voice App',
    });
    await waitForCondition(
      () =>
        browserMsgs.some(
          (m) => m.type === 'live.output' && m.outputId === htmlOutputId && m.artifactId === 'art_voice_v2',
        ),
      1_000,
      'v2 artifact metadata patch',
    );
    const v2ArtPatch = browserMsgs.find(
      (m) => m.type === 'live.output' && m.outputId === htmlOutputId && m.artifactId === 'art_voice_v2',
    )!;
    assert.equal(v2ArtPatch.artifactVersion, 2);
    assert.equal('html' in v2ArtPatch, false);

    upstreamClient!.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_voice_dash_1',
        name: 'synthesize_intelligent_ui',
        arguments: { goal: 'Show voice KPI dashboard', kind: 'dashboard', title: 'Voice Dash' },
      }),
    );
    await waitForCondition(
      () =>
        browserMsgs.some(
          (m) =>
            m.type === 'live.output' &&
            m.kind === 'hi0-ui' &&
            typeof m.text === 'string' &&
            m.text.includes('"value": 99'),
        ),
      1_000,
      'completed voice dashboard before save settles',
    );
    const dashFrame = browserMsgs.find(
      (m) => m.type === 'live.output' && m.kind === 'hi0-ui' && typeof m.text === 'string' && m.text.includes('"value": 99'),
    )!;
    assert.equal(dashFrame.savedOutputPath, undefined);

    saveResolvers[2]!({ path: '/workspace/out/voice-dash.md', relPath: 'out/voice-dash.md', title: 'Voice Dash' });
    await waitForCondition(
      () =>
        browserMsgs.some(
          (m) =>
            m.type === 'live.output' &&
            m.outputId === dashFrame.outputId &&
            m.savedOutputPath === '/workspace/out/voice-dash.md',
        ),
      1_000,
      'dashboard savedOutputPath patch',
    );
    const dashPatch = browserMsgs.find(
      (m) =>
        m.type === 'live.output' &&
        m.outputId === dashFrame.outputId &&
        m.savedOutputPath === '/workspace/out/voice-dash.md',
    )!;
    assert.equal('text' in dashPatch, false);

    const longMarkdown = `# Progressive Report\n\n${'Detailed progressive chunk content for async save validation. '.repeat(8)}`;
    upstreamClient!.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_render_live_1',
        name: 'render_live_output',
        arguments: { title: 'Progressive Report', markdown: longMarkdown, save_to_outputs: true },
      }),
    );
    await waitForCondition(
      () =>
        browserMsgs.some(
          (m) => m.type === 'live.output' && m.title === 'Progressive Report' && m.final === false,
        ),
      1_000,
      'first progressive chunk while save is pending',
    );
    const progOutputId = String(
      browserMsgs.find(
        (m) => m.type === 'live.output' && m.title === 'Progressive Report' && m.final === false,
      )!.outputId,
    );
    await waitForCondition(
      () =>
        browserMsgs.some(
          (m) =>
            m.type === 'live.output' &&
            m.outputId === progOutputId &&
            m.final === true &&
            typeof m.text === 'string',
        ),
      2_000,
      'final progressive chunk before slow save settles',
    );
    saveResolvers[3]!({
      path: '/workspace/out/prog-report.md',
      relPath: 'out/prog-report.md',
      title: 'Progressive Report',
    });
    await waitForCondition(
      () =>
        browserMsgs.some(
          (m) =>
            m.type === 'live.output' &&
            m.outputId === progOutputId &&
            m.savedOutputPath === '/workspace/out/prog-report.md',
        ),
      1_000,
      'delayed savedOutputPath patch for renderLiveOutput',
    );
    const progPatch = browserMsgs.find(
      (m) =>
        m.type === 'live.output' &&
        m.outputId === progOutputId &&
        m.savedOutputPath === '/workspace/out/prog-report.md',
    )!;
    assert.equal(progPatch.delta, '');
    assert.equal(progPatch.final, true);
    assert.equal('text' in progPatch, false);
  });
});

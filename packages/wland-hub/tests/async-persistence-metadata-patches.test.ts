import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHubSharedCapabilities } from '../src/shared-runtime-capabilities.js';
import { LiveUiSynthesisBridge, type LiveUiSynthesisBridgeDeps } from '../src/live/live-ui-synthesis-bridge.js';
import { createHubServer } from '../src/server.js';
import { WebSocket } from 'ws';

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const SAMPLE_HTML =
  '<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\';" /><style data-hi0-tokens></style></head><body><div id="app">Ready</div><script>const ok=true;</script></body></html>';

const SAMPLE_DASHBOARD_JSON = JSON.stringify({
  version: 1,
  id: 'perf-dash',
  title: 'Latency Dashboard',
  root: {
    type: 'stack',
    children: [{ type: 'hero-stat', icon: 'zap', value: 12, unit: 'ms', label: 'TTFB' }],
  },
});

function createTestBridge(overrides: Partial<LiveUiSynthesisBridgeDeps> = {}) {
  const sentFrames: Array<Record<string, unknown>> = [];
  const voiceNotices: string[] = [];
  let activeSessionId = 'sess_voice_1';
  let cleanedUp = false;
  let clientOpen = true;

  const deps: LiveUiSynthesisBridgeDeps = {
    host: {
      synthesizeIntelligentUi: async (
        sid: string,
        req: { outputId?: string; kind?: string },
      ) => ({
        ok: true,
        outputId: req.outputId ?? 'iui_1',
        sessionId: sid,
        mode: req.kind === 'app' ? 'app' : 'dashboard',
        rawText: req.kind === 'app' ? SAMPLE_HTML : SAMPLE_DASHBOARD_JSON,
        ...(req.kind === 'app' ? { safeHtml: SAMPLE_HTML } : {}),
        durationMs: 5,
        model: 'mock-model',
      }),
      appendLiveMessage: () => {},
    } as unknown as LiveUiSynthesisBridgeDeps['host'],
    outputStreamIntervalMs: 15,
    stagePruneTargetsTimeoutMs: 100,
    stageHydrationTargetsTimeoutMs: 100,
    stageHydrationEvalTimeoutMs: 100,
    isCleanedUp: () => cleanedUp,
    isClientOpen: () => clientOpen,
    getActiveSessionId: () => activeSessionId,
    ensureSessionForSynthesis: () => activeSessionId,
    getLatestUserTranscript: () => 'Build an interactive widget',
    getCurrentTheme: () => 'dark',
    buildStageOpenWindows: async () => [],
    sendClientJson: (payload) => {
      sentFrames.push(payload);
      return true;
    },
    emitLiveActivity: () => {},
    emitLiveAgentCursor: () => {},
    notifyVoiceSystemEvent: (text) => {
      voiceNotices.push(text);
      return true;
    },
    ...overrides,
  };

  return {
    bridge: new LiveUiSynthesisBridge(deps),
    sentFrames,
    voiceNotices,
    setActiveSessionId: (sid: string) => {
      activeSessionId = sid;
    },
    setCleanedUp: (v: boolean) => {
      cleanedUp = v;
    },
    setClientOpen: (v: boolean) => {
      clientOpen = v;
    },
  };
}

describe('Async persistence metadata patches', () => {
  it('delivers voice HTML completion and voice readiness immediately while publishArtifact is pending, then patches artifactId/previewUrl and reuses artifactId on refinement', async () => {
    const firstPublish = makeDeferred<{
      artifactId: string;
      version: number;
      previewUrl: string;
      title: string;
    } | null>();
    const secondPublish = makeDeferred<{
      artifactId: string;
      version: number;
      previewUrl: string;
      title: string;
    } | null>();
    const saveGate = makeDeferred<{ path: string; relPath: string; title: string; previewUrl: string } | null>();
    const publishCalls: Array<{ artifactId?: string; title?: string }> = [];

    const harness = createTestBridge({
      publishLiveHtmlArtifact: async (input) => {
        publishCalls.push({ artifactId: input.artifactId, title: input.title });
        return publishCalls.length === 1 ? firstPublish.promise : secondPublish.promise;
      },
      saveLiveOutput: async () => saveGate.promise,
    });

    const startRes = await harness.bridge.synthesizeIntelligentUi({
      goal: 'Build a pendulum simulator',
      kind: 'app',
      title: 'Pendulum Lab',
    });
    const outputId = String(startRes.outputId);

    // Completed HTML frame and voice readiness notice must arrive immediately BEFORE publishArtifact or saveLiveOutput resolves
    await waitFor(
      () =>
        harness.sentFrames.some(
          (f) => f.type === 'live.output' && f.outputId === outputId && f.status === 'completed' && f.html === SAMPLE_HTML,
        ) && harness.voiceNotices.length > 0,
      500,
      'immediate voice HTML completion and voice notice',
    );
    assert.equal(publishCalls.length, 1);

    const initialCompleted = harness.sentFrames.find(
      (f) => f.type === 'live.output' && f.outputId === outputId && f.status === 'completed' && typeof f.html === 'string',
    )!;
    assert.equal(initialCompleted.artifactId, undefined);
    assert.equal(initialCompleted.savedOutputPath, undefined);

    // Resolve publishArtifact first (saveLiveOutput still pending) -> lightweight metadata patch without html
    firstPublish.resolve({
      artifactId: 'art_pendulum_1',
      version: 1,
      previewUrl: 'http://127.0.0.1:59100/a/art_pendulum_1/',
      title: 'Pendulum Lab',
    });
    await waitFor(
      () =>
        harness.sentFrames.some(
          (f) => f.type === 'live.output' && f.outputId === outputId && f.artifactId === 'art_pendulum_1',
        ),
      500,
      'async publish metadata patch',
    );
    const publishPatch = harness.sentFrames.find(
      (f) => f.type === 'live.output' && f.outputId === outputId && f.artifactId === 'art_pendulum_1',
    )!;
    assert.equal(publishPatch.artifactVersion, 1);
    assert.equal(publishPatch.previewUrl, 'http://127.0.0.1:59100/a/art_pendulum_1/');
    assert.equal('html' in publishPatch, false, 'Metadata patch must omit duplicate html');

    // Resolve saveLiveOutput later -> lightweight metadata patch carries savedOutputPath + artifact metadata without html
    saveGate.resolve({
      path: '/workspace/out/pendulum-lab.html',
      relPath: 'out/pendulum-lab.html',
      title: 'Pendulum Lab',
      previewUrl: 'http://127.0.0.1:59101/preview/tok/out/pendulum-lab.html',
    });
    await waitFor(
      () =>
        harness.sentFrames.some(
          (f) => f.type === 'live.output' && f.outputId === outputId && f.savedOutputPath === '/workspace/out/pendulum-lab.html',
        ),
      500,
      'async save metadata patch',
    );
    const savePatch = harness.sentFrames.find(
      (f) => f.type === 'live.output' && f.outputId === outputId && f.savedOutputPath === '/workspace/out/pendulum-lab.html',
    )!;
    assert.equal(savePatch.previewUrl, 'http://127.0.0.1:59100/a/art_pendulum_1/');
    assert.equal(savePatch.artifactId, 'art_pendulum_1');
    assert.equal('html' in savePatch, false);

    // Trigger in-place refinement -> must pass recorded existingArtifactId to publishArtifact
    await harness.bridge.synthesizeIntelligentUi({
      goal: 'Add friction slider',
      kind: 'app',
      title: 'Pendulum Lab',
      targetOutputId: outputId,
    });
    await waitFor(() => publishCalls.length === 2, 500, 'second publish call on refinement');
    assert.equal(publishCalls[1]?.artifactId, 'art_pendulum_1');
    secondPublish.resolve(null);
    harness.bridge.dispose();
  });

  it('does not stall text-agent HTML or dashboard synthesis on slow publishArtifact or saveCanvasOutput, and patches metadata asynchronously', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-async-cap-'));
    const broadcasts: Array<Record<string, unknown>> = [];
    const publishGate = makeDeferred<{
      artifactId: string;
      version: number;
      previewUrl: string;
      title: string;
    } | null>();
    const appSaveGate = makeDeferred<{ path: string; relPath: string; title: string; previewUrl?: string } | null>();
    const dashSaveGate = makeDeferred<{ path: string; relPath: string; title: string } | null>();
    let saveCallIndex = 0;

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
      publishLiveHtmlArtifact: async () => publishGate.promise,
      saveCanvasOutput: async () => {
        saveCallIndex += 1;
        return saveCallIndex === 1 ? appSaveGate.promise : dashSaveGate.promise;
      },
      synthesizeIntelligentUi: async (sid, opts) => ({
        ok: true,
        outputId: opts.outputId ?? 'iui_text',
        sessionId: sid,
        mode: opts.kind === 'app' ? 'app' : 'dashboard',
        rawText: opts.kind === 'app' ? SAMPLE_HTML : SAMPLE_DASHBOARD_JSON,
        ...(opts.kind === 'app' ? { safeHtml: SAMPLE_HTML } : {}),
        durationMs: 5,
        model: 'mock-model',
      }),
    });

    try {
      // 1. HTML app returns immediately even while publishArtifact and saveCanvasOutput are unresolved
      const appRes = await bundle.registry.execute(
        'synthesize_intelligent_ui',
        { goal: 'Build an orbital map', kind: 'app', title: 'Orbital Map' },
        { surface: 'text_worker', sessionId: 'sess_text_async' },
      );
      assert.equal(appRes.ok, true);
      assert.equal(appRes.mode, 'app');
      const appOutputId = String(appRes.outputId);
      const completedApp = broadcasts.find(
        (b) => b.outputId === appOutputId && b.status === 'completed' && b.html === SAMPLE_HTML,
      );
      assert.ok(completedApp, 'Text-agent HTML completion must broadcast before publishArtifact settles');
      assert.equal(completedApp.artifactId, undefined);

      // Resolve publishArtifact -> lightweight metadata patch without html
      publishGate.resolve({
        artifactId: 'art_orbital_9',
        version: 2,
        previewUrl: 'http://127.0.0.1:59200/a/art_orbital_9/',
        title: 'Orbital Map',
      });
      await waitFor(
        () => broadcasts.some((b) => b.outputId === appOutputId && b.artifactId === 'art_orbital_9'),
        500,
        'text-agent async publish patch',
      );
      const pubPatch = broadcasts.find((b) => b.outputId === appOutputId && b.artifactId === 'art_orbital_9')!;
      assert.equal(pubPatch.artifactVersion, 2);
      assert.equal(pubPatch.previewUrl, 'http://127.0.0.1:59200/a/art_orbital_9/');
      assert.equal('html' in pubPatch, false);

      appSaveGate.resolve({
        path: '/workspace/out/orbital-map.html',
        relPath: 'out/orbital-map.html',
        title: 'Orbital Map',
      });
      await waitFor(
        () => broadcasts.some((b) => b.outputId === appOutputId && b.savedOutputPath === '/workspace/out/orbital-map.html'),
        500,
        'text-agent async app save patch',
      );

      // 2. Dashboard returns immediately even while saveCanvasOutput is unresolved
      const dashRes = await bundle.registry.execute(
        'synthesize_intelligent_ui',
        { goal: 'Show latency metrics', kind: 'dashboard', title: 'Latency Dashboard' },
        { surface: 'text_worker', sessionId: 'sess_text_async' },
      );
      assert.equal(dashRes.ok, true);
      assert.equal(dashRes.mode, 'dashboard');
      const dashOutputId = String(dashRes.outputId);
      const completedDash = broadcasts.find(
        (b) => b.outputId === dashOutputId && b.status === 'completed' && typeof b.text === 'string',
      );
      assert.ok(completedDash, 'Text-agent dashboard completion must broadcast before saveCanvasOutput settles');
      assert.equal(completedDash.savedOutputPath, undefined);

      dashSaveGate.resolve({
        path: '/workspace/out/latency-dashboard.md',
        relPath: 'out/latency-dashboard.md',
        title: 'Latency Dashboard',
      });
      await waitFor(
        () => broadcasts.some((b) => b.outputId === dashOutputId && b.savedOutputPath === '/workspace/out/latency-dashboard.md'),
        500,
        'text-agent async dashboard save patch',
      );
      const dashPatch = broadcasts.find(
        (b) => b.outputId === dashOutputId && b.savedOutputPath === '/workspace/out/latency-dashboard.md',
      )!;
      assert.equal('text' in dashPatch, false);
    } finally {
      bundle.timerManager.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('delivers voice dashboard completion and voice notice before saveLiveOutput finishes, then patches savedOutputPath', async () => {
    const saveGate = makeDeferred<{ path: string; relPath: string; title: string } | null>();
    const harness = createTestBridge({
      saveLiveOutput: async () => saveGate.promise,
    });

    const startRes = await harness.bridge.synthesizeIntelligentUi({
      goal: 'Show latency dashboard',
      kind: 'dashboard',
      title: 'Latency Dashboard',
    });
    const outputId = String(startRes.outputId);

    await waitFor(
      () =>
        harness.sentFrames.some(
          (f) => f.type === 'live.output' && f.outputId === outputId && f.kind === 'hi0-ui' && f.final === true && typeof f.text === 'string',
        ) && harness.voiceNotices.length > 0,
      500,
      'immediate voice dashboard completion and voice notice',
    );
    const completedFrame = harness.sentFrames.find(
      (f) => f.type === 'live.output' && f.outputId === outputId && f.final === true && typeof f.text === 'string',
    )!;
    assert.equal(completedFrame.savedOutputPath, undefined);

    saveGate.resolve({
      path: '/workspace/out/voice-latency.md',
      relPath: 'out/voice-latency.md',
      title: 'Latency Dashboard',
    });
    await waitFor(
      () =>
        harness.sentFrames.some(
          (f) => f.type === 'live.output' && f.outputId === outputId && f.savedOutputPath === '/workspace/out/voice-latency.md',
        ),
      500,
      'async voice dashboard savedOutputPath patch',
    );
    const patch = harness.sentFrames.find(
      (f) => f.type === 'live.output' && f.outputId === outputId && f.savedOutputPath === '/workspace/out/voice-latency.md',
    )!;
    assert.equal('text' in patch, false);
    harness.bridge.dispose();
  });

  it('starts renderLiveOutput first progressive chunk immediately before saveLiveOutput finishes, attaching savedOutputPath on final chunk or follow-up patch', async () => {
    const longMarkdown = Array.from({ length: 8 }, (_, i) => `Section ${i + 1}: ` + 'alpha beta gamma '.repeat(4)).join('\n\n');

    // Case A: saveLiveOutput settles AFTER the final chunk -> lightweight metadata patch emitted
    const lateSave = makeDeferred<{ path: string; relPath: string; title: string } | null>();
    const harnessA = createTestBridge({
      outputStreamIntervalMs: 5,
      saveLiveOutput: async () => lateSave.promise,
    });
    await harnessA.bridge.renderLiveOutput({
      id: 'out_prog_late',
      title: 'Late Save Report',
      markdown: longMarkdown,
      mode: 'replace',
      updatedAt: Date.now(),
      saveToOutputs: true,
    });
    // First chunk must already be emitted synchronously before lateSave resolves
    assert.ok(
      harnessA.sentFrames.some((f) => f.type === 'live.output' && f.outputId === 'out_prog_late' && f.final === false),
      'First progressive chunk must emit immediately before saveLiveOutput finishes',
    );
    await waitFor(
      () => harnessA.sentFrames.some((f) => f.type === 'live.output' && f.outputId === 'out_prog_late' && f.final === true),
      1_000,
      'final progressive chunk before late save',
    );
    lateSave.resolve({ path: '/workspace/out/late-report.md', relPath: 'out/late-report.md', title: 'Late Save Report' });
    await waitFor(
      () =>
        harnessA.sentFrames.some(
          (f) => f.type === 'live.output' && f.outputId === 'out_prog_late' && f.savedOutputPath === '/workspace/out/late-report.md',
        ),
      500,
      'follow-up savedOutputPath metadata patch for renderLiveOutput',
    );
    const latePatch = harnessA.sentFrames.find(
      (f) => f.type === 'live.output' && f.outputId === 'out_prog_late' && f.savedOutputPath === '/workspace/out/late-report.md',
    )!;
    assert.equal('text' in latePatch, false);
    harnessA.bridge.dispose();

    // Case B: saveLiveOutput settles BEFORE the final chunk -> savedOutputPath attached directly to final chunk
    const earlySave = makeDeferred<{ path: string; relPath: string; title: string } | null>();
    const harnessB = createTestBridge({
      outputStreamIntervalMs: 25,
      saveLiveOutput: async () => earlySave.promise,
    });
    await harnessB.bridge.renderLiveOutput({
      id: 'out_prog_early',
      title: 'Early Save Report',
      markdown: longMarkdown,
      mode: 'replace',
      updatedAt: Date.now(),
      saveToOutputs: true,
    });
    assert.equal(harnessB.sentFrames.length, 1);
    assert.equal(harnessB.sentFrames[0]?.final, false);
    earlySave.resolve({ path: '/workspace/out/early-report.md', relPath: 'out/early-report.md', title: 'Early Save Report' });
    await waitFor(
      () => harnessB.sentFrames.some((f) => f.type === 'live.output' && f.outputId === 'out_prog_early' && f.final === true),
      1_000,
      'final chunk with early savedOutputPath attached',
    );
    const finalFramesB = harnessB.sentFrames.filter(
      (f) => f.type === 'live.output' && f.outputId === 'out_prog_early' && f.final === true,
    );
    assert.equal(finalFramesB.length, 1);
    assert.equal(finalFramesB[0]?.savedOutputPath, '/workspace/out/early-report.md');
    harnessB.bridge.dispose();
  });

  it('discards stale background publish and save callbacks after superseding refinement or reset', async () => {
    const stalePublish = makeDeferred<{
      artifactId: string;
      version: number;
      previewUrl: string;
      title: string;
    } | null>();
    const staleSave = makeDeferred<{ path: string; relPath: string; title: string } | null>();
    let callNum = 0;

    const harness = createTestBridge({
      publishLiveHtmlArtifact: async () => {
        callNum += 1;
        return callNum === 1 ? stalePublish.promise : null;
      },
      saveLiveOutput: async () => staleSave.promise,
    });

    const first = await harness.bridge.synthesizeIntelligentUi({
      goal: 'Build app v1',
      kind: 'app',
      title: 'App v1',
    });
    const outputId = String(first.outputId);
    await waitFor(
      () => harness.sentFrames.some((f) => f.outputId === outputId && f.status === 'completed'),
      500,
      'first app completion',
    );

    // Reset session before stale promises settle
    harness.bridge.reset();
    const countAfterReset = harness.sentFrames.length;

    stalePublish.resolve({
      artifactId: 'art_stale_1',
      version: 1,
      previewUrl: 'http://127.0.0.1:59300/a/art_stale_1/',
      title: 'App v1',
    });
    staleSave.resolve({
      path: '/workspace/out/stale-app.html',
      relPath: 'out/stale-app.html',
      title: 'App v1',
    });
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(
      harness.sentFrames.length,
      countAfterReset,
      'Stale background publish/save after reset must emit zero metadata patches',
    );
    harness.bridge.dispose();
  });

  it('server publishLiveHtmlArtifact does not emit duplicate openOnStage card and saveCanvasOutput broadcasts activity.snapshot asynchronously', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'hi0-srv-async-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'hi0-srv-async-ws-'));
    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
    });
    const activityEvents: Array<Record<string, unknown>> = [];
    const controlEvents: Array<Record<string, unknown>> = [];

    const tokenParam = encodeURIComponent(hub.sessionToken);
    const activityWs = new WebSocket(`ws://127.0.0.1:${hub.port}/ws/activity?sessionToken=${tokenParam}`, {
      headers: { Origin: `http://127.0.0.1:${hub.port}` },
    });
    const controlWs = new WebSocket(`ws://127.0.0.1:${hub.port}/ws/control?sessionToken=${tokenParam}`, {
      headers: { Origin: `http://127.0.0.1:${hub.port}` },
    });
    activityWs.on('message', (d) => activityEvents.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>));
    controlWs.on('message', (d) => controlEvents.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>));

    try {
      await waitFor(
        () => activityWs.readyState === WebSocket.OPEN && controlWs.readyState === WebSocket.OPEN,
        2_000,
        'activity and control WS open',
      );
      await waitFor(
        () => activityEvents.some((e) => e.type === 'activity.snapshot'),
        2_000,
        'initial activity snapshot',
      );
      const initialSnapshots = activityEvents.filter((e) => e.type === 'activity.snapshot').length;

      // Save via hub's POST /api/outputs and verify activity snapshot refreshes asynchronously
      const res = await fetch(`http://127.0.0.1:${hub.port}/api/outputs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hi0-Session-Token': hub.sessionToken,
        },
        body: JSON.stringify({ title: 'Async Output Check', content: '# Hello Async', filename: 'async-check.md' }),
      });
      assert.equal(res.status, 200);
      await waitFor(
        () => activityEvents.filter((e) => e.type === 'activity.snapshot').length > initialSnapshots,
        2_000,
        'background activity.snapshot after output save',
      );

      // Verify control stream received no duplicate art_* stage card from background publish
      const duplicateStageArt = controlEvents.filter(
        (e) => e.type === 'ui.spatial_deliverable' && typeof e.outputId === 'string' && e.outputId.startsWith('art_'),
      );
      assert.equal(duplicateStageArt.length, 0);
    } finally {
      activityWs.close();
      controlWs.close();
      await hub.close();
      rmSync(baseDir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});

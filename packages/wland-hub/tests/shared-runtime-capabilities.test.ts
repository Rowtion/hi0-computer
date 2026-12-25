import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  buildHi0SystemSettingsParametersSchema,
  buildSynthesizeIntelligentUiParametersSchema,
} from '@hi0/managed-agent';
import {
  createHubSharedCapabilities,
  createVerifiedLocationResolver,
  executeHostClipboard,
  executeStageControl,
  Hi0TimerManager,
  resolveCleanSearchSourceDomain,
  runSilentQuickWebSearch,
  type FiredHi0Timer,
  type StageControlBroadcastPayload,
} from '../src/shared-runtime-capabilities.js';
import { createHi0SystemSettingsTool } from '../src/system-agent-control.js';

describe('Hub shared runtime capabilities', () => {
  it('Hi0TimerManager sets, lists, cancels, persists, and fires timers cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-timers-'));
    const persistPath = join(dir, 'hi0-timers.json');
    const fired: FiredHi0Timer[] = [];
    const manager = new Hi0TimerManager({
      persistPath,
      enableOsNotification: false,
      onTimerFired: (t) => fired.push(t),
    });

    try {
      const setFast = manager.execute({
        action: 'set',
        label: '泡茶',
        durationSeconds: 1,
      });
      assert.equal(setFast.ok, true);

      const setLater = manager.execute({
        action: 'set',
        label: '开会',
        durationSeconds: 600,
      });
      assert.equal(setLater.ok, true);

      const listed = manager.execute({ action: 'list' });
      assert.equal(listed.ok, true);
      assert.equal(listed.count, 2);

      // Cancel the 10-minute timer by label substring
      const cancelled = manager.execute({ action: 'cancel', label: '开会' });
      assert.equal(cancelled.ok, true);
      assert.equal(cancelled.cancelledCount, 1);
      assert.equal(cancelled.activeCount, 1);

      // Wait for the 1s timer to fire
      await new Promise((r) => setTimeout(r, 1_150));
      assert.equal(fired.length, 1);
      assert.equal(fired[0]?.label, '泡茶');
      assert.equal(manager.execute({ action: 'list' }).count, 0);
    } finally {
      manager.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runSilentQuickWebSearch uses Gemini google_search grounding first and falls back to DuckDuckGo Lite', async () => {
    let geminiHit = 0;
    let seenUrl = '';
    let seenBody: Record<string, unknown> | null = null;
    const mockGeminiFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes(':generateContent')) {
        geminiHit += 1;
        seenUrl = u;
        seenBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: 'internal reasoning to omit', thought: true },
                    { text: 'Shanghai is currently 12°C and clear.' },
                  ],
                },
                groundingMetadata: {
                  groundingChunks: [
                    { web: { title: 'Weather.com', uri: 'https://weather.com/shanghai' } },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const primary = await runSilentQuickWebSearch(
      { query: '上海天气', maxResults: 3 },
      { surface: 'live_voice', sessionId: 's1' },
      {
        resolveGeminiCredentials: () => ({ apiKey: 'AIzaSyFakeKey_001' }),
        fetchImpl: mockGeminiFetch,
      },
    );
    assert.equal(primary.ok, true);
    assert.equal(primary.engine, 'gemini_google_search');
    assert.equal(geminiHit, 1);
    assert.match(seenUrl, /gemini-3\.5-flash-lite:generateContent/);
    const capturedBody = seenBody as Record<string, unknown> | null;
    assert.deepEqual(
      (capturedBody?.generationConfig as { thinkingConfig?: unknown } | undefined)?.thinkingConfig,
      { thinkingLevel: 'MINIMAL' },
    );
    assert.match(String(primary.answer), /12°C/);
    assert.doesNotMatch(String(primary.answer), /internal reasoning to omit/);

    // Fallback when Gemini credentials are absent
    const mockDdgFetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes('api.duckduckgo.com')) {
        return new Response(
          JSON.stringify({
            AbstractText: 'USD to CNY is about 7.25.',
            AbstractURL: 'https://example.com/fx',
            Heading: 'USD/CNY',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (u.includes('html.duckduckgo.com')) {
        return new Response(
          '<a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fxe.com%2Fusd-cny">XE USD to CNY</a><a class="result__snippet">Live mid-market rate 7.25</a>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const fallback = await runSilentQuickWebSearch(
      { query: 'USD to CNY', maxResults: 3 },
      { surface: 'text_worker', sessionId: 's2' },
      {
        resolveGeminiCredentials: () => null,
        fetchImpl: mockDdgFetch,
      },
    );
    assert.equal(fallback.ok, true);
    assert.equal(fallback.engine, 'duckduckgo_lite');
    assert.match(String(fallback.answer), /7\.25/);
  });

  it('executeHostClipboard disables host clipboard read and allows write safely through adapter', async () => {
    let buf = 'initial text';
    const adapter = {
      async writeText(text: string) {
        buf = text;
      },
    };

    const r1 = await executeHostClipboard({ action: 'read' }, adapter);
    assert.equal(r1.ok, false);
    assert.equal(r1.error, 'clipboard_read_disabled');

    const w1 = await executeHostClipboard({ action: 'write', text: '你好 Hi0' }, adapter);
    assert.equal(w1.ok, true);
    assert.equal(buf, '你好 Hi0');
  });

  it('executeStageControl closes tabs, clears stage, adjusts volume, and requests graceful end_voice', async () => {
    let volume = 1.0;
    const broadcasts: StageControlBroadcastPayload[] = [];
    const livePushes: Array<{ action: string; volume?: number }> = [];
    const closedTabs: string[] = [];
    const tabs = [
      { targetId: 'tab_1', type: 'page', title: 'Google', url: 'https://google.com' },
      { targetId: 'tab_2', type: 'page', title: 'GitHub', url: 'https://github.com' },
    ];

    const deps = {
      getHostBrowser: () => ({
        isEnabled: () => true,
        isRunning: () => true,
        getActiveTabId: () => 'tab_1',
        launchApp: async () => null,
        cdpTargets: async () => [...tabs],
        cdpCommand: async () => ({ ok: true }),
        closeTab: async (id: string) => {
          closedTabs.push(id);
          const idx = tabs.findIndex((t) => t.targetId === id);
          if (idx >= 0) tabs.splice(idx, 1);
          return { ok: true, activeTabId: tabs[0]?.targetId ?? null };
        },
        activateTab: async (id: string) => ({ ok: true, activeTabId: id }),
      }),
      getPlaybackVolume: () => volume,
      setPlaybackVolume: (v: number) => {
        volume = v;
      },
      broadcastStageControl: (payload: StageControlBroadcastPayload) => broadcasts.push(payload),
      sendLiveStageControl: (payload: { action: 'set_volume' | 'end_voice'; volume?: number }) => {
        livePushes.push(payload);
        return 1;
      },
    };
    const ctx = { surface: 'live_voice' as const, sessionId: 's_live' };

    // Close by 1-based tile index (2 -> GitHub)
    const closed = await executeStageControl({ action: 'close_window', index: 2 }, ctx, deps);
    assert.equal(closed.ok, true);
    assert.deepEqual(closedTabs, ['tab_2']);

    // Lower volume
    const volRes = await executeStageControl({ action: 'set_volume', volumeAction: 'down' }, ctx, deps);
    assert.equal(volRes.ok, true);
    assert.equal(volRes.volume, 0.8);
    assert.equal(volume, 0.8);

    // Graceful end_voice
    const endRes = await executeStageControl({ action: 'end_voice' }, ctx, deps);
    assert.equal(endRes.ok, true);
    assert.equal(endRes.graceful, true);
    assert.ok(livePushes.some((p) => p.action === 'end_voice'));

    // Clear remaining stage
    const cleared = await executeStageControl({ action: 'clear_stage' }, ctx, deps);
    assert.equal(cleared.ok, true);
    assert.equal(cleared.closedBrowserTabs, 1);
    assert.ok(broadcasts.some((b) => b.action === 'clear_deliverables'));
  });

  it('createVerifiedLocationResolver accepts matching timezone and rejects cross-timezone VPN exits', async () => {
    const matchResolver = createVerifiedLocationResolver({
      hostOffsetMinutes: () => 480,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            success: true,
            city: 'Shanghai',
            region: 'Shanghai',
            country: 'China',
            timezone: { offset: 28800 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch,
    });
    assert.equal(await matchResolver.refresh(), 'Shanghai, China');
    assert.equal(matchResolver.getCached(), 'Shanghai, China');

    const vpnResolver = createVerifiedLocationResolver({
      hostOffsetMinutes: () => 480,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            success: true,
            city: 'Los Angeles',
            region: 'California',
            country: 'United States',
            timezone: { offset: -28800 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch,
    });
    assert.equal(await vpnResolver.refresh(), null);
    assert.equal(vpnResolver.getCached(), null);
  });

  it('createHubSharedCapabilities builds a unified registry exporting identically to voice and text', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-hub-cap-'));
    const bundle = createHubSharedCapabilities({
      dataDir: dir,
      getWorkspaceDir: () => dir,
      resolveGeminiCredentials: () => null,
      getPlaybackVolume: () => 1,
      setPlaybackVolume: () => {},
      recallHistory: () => [],
      rememberPreference: () => ({ ok: true }),
      enableOsNotification: false,
    });
    try {
      const liveNames = bundle.registry.toLiveFunctionSpecs().map((t) => t.name).sort();
      const fxNames = bundle.registry.toFxHostTools().map((t) => t.name).sort();
      assert.deepEqual(liveNames, fxNames);
      assert.equal(liveNames.length, 9);
    } finally {
      bundle.timerManager.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caches quick_web_search results per session and resolves clean publisher domains for grounding redirects', async () => {
    assert.equal(
      resolveCleanSearchSourceDomain(
        'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc123',
        'nvidianews.nvidia.com',
      ),
      'nvidianews.nvidia.com',
    );
    assert.equal(
      resolveCleanSearchSourceDomain('https://www.sec.gov/Archives/edgar/data/1045810/10k.htm', 'SEC 10-K'),
      'sec.gov',
    );

    const dir = mkdtempSync(join(tmpdir(), 'hi0-hub-search-cache-'));
    const bundle = createHubSharedCapabilities({
      dataDir: dir,
      getWorkspaceDir: () => dir,
      resolveGeminiCredentials: () => ({ apiKey: 'test-key' }),
      getPlaybackVolume: () => 1,
      setPlaybackVolume: () => {},
      recallHistory: () => [],
      rememberPreference: () => ({ ok: true }),
      enableOsNotification: false,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: { parts: [{ text: 'NVIDIA FY2026 revenue reached $215.94B (+65% YoY).' }] },
                groundingMetadata: {
                  groundingChunks: [
                    {
                      web: {
                        title: 'nvidianews.nvidia.com',
                        uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/nvda-fy26',
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch,
    });
    try {
      const res = await bundle.registry.execute(
        'quick_web_search',
        { query: 'NVIDIA FY2026 earnings' },
        { surface: 'live_voice', sessionId: 'sess_nvda' },
      );
      assert.equal(res.ok, true);
      const cached = bundle.getRecentWebSearches('sess_nvda');
      assert.equal(cached.length, 1);
      assert.match(cached[0]!.answer, /215\.94B/);
      assert.equal(cached[0]!.sources[0]?.title, 'nvidianews.nvidia.com');

      const autoRec = await bundle.runWebSearch('NVIDIA FY2026 data center revenue', 'sess_auto');
      assert.ok(autoRec);
      assert.equal(bundle.getRecentWebSearches('sess_auto').length, 1);
    } finally {
      bundle.timerManager.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('unifies text worker synthesize_intelligent_ui with Spatial Canvas broadcast, cross-modal targetOutputId refinement, and freeform HTML token injection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-hub-canvas-'));
    const broadcasts: Array<Record<string, unknown>> = [];
    const seenSynthOpts: Array<Record<string, unknown>> = [];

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
      saveCanvasOutput: async ({ title, filename }) => ({
        path: `/workspace/out/${filename || 'card.md'}`,
        relPath: `out/${filename || 'card.md'}`,
        title: title || 'Card',
        ...(filename?.endsWith('.html')
          ? { previewUrl: `http://127.0.0.1:59001/preview/abc123/out/${filename}` }
          : {}),
      }),
      synthesizeIntelligentUi: async (sessionId, opts) => {
        seenSynthOpts.push({ ...opts });
        if (opts.kind === 'app') {
          return {
            ok: true,
            outputId: opts.outputId ?? 'iui_html',
            sessionId,
            mode: 'app',
            rawText:
              '<!DOCTYPE html><html><head><title>Arch</title></head><body><svg id="arch-diagram"></svg></body></html>',
            durationMs: 12,
            model: 'mock-frontier',
          };
        }
        const tempUnit = opts.goal.includes('华氏') ? '°F' : '°C';
        const tempVal = tempUnit === '°F' ? 50 : 10;
        const json = JSON.stringify({
          version: 1,
          id: 'tokyo-weather',
          title: '东京未来一周天气',
          root: {
            type: 'stack',
            children: [
              { type: 'hero-stat', icon: 'sun', value: tempVal, unit: tempUnit, label: '晴朗' },
            ],
          },
        });
        await opts.onDelta?.(json, json);
        return {
          ok: true,
          outputId: opts.outputId ?? 'iui_dash',
          sessionId,
          mode: 'dashboard',
          rawText: json,
          durationMs: 15,
          model: 'mock-frontier',
        };
      },
    });

    try {
      const fxToolNames = bundle.registry.toFxHostTools().map((t) => t.name);
      assert.ok(fxToolNames.includes('synthesize_intelligent_ui'));
      assert.ok(!bundle.registry.toLiveFunctionSpecs().some((t) => t.name === 'synthesize_intelligent_ui'));

      // 1. Text worker creates Apple Editorial weather card on Spatial Canvas
      const firstRes = await bundle.registry.execute(
        'synthesize_intelligent_ui',
        { goal: '东京未来一周天气预报', title: '东京未来一周天气' },
        { surface: 'text_worker', sessionId: 'sess_text_1' },
      );
      assert.equal(firstRes.ok, true);
      assert.equal(firstRes.ready, true);
      assert.equal(firstRes.renderedOnCanvas, true);
      assert.equal(firstRes.mode, 'dashboard');
      const cardId = String(firstRes.outputId);
      assert.ok(cardId.startsWith('iui_'));
      assert.ok(bundle.canvasArtifacts.getArtifact(cardId), 'Artifact must be cached in shared cross-modal store');
      assert.equal(broadcasts[0]?.status, 'synthesizing');
      assert.equal(broadcasts[broadcasts.length - 1]?.status, 'completed');
      assert.match(String(broadcasts[broadcasts.length - 1]?.text ?? ''), /"unit": "°C"/);

      // 2. Refine same card in place via targetOutputId (as if Voice or follow-up text asked to switch to °F)
      const refineRes = await bundle.registry.execute(
        'synthesize_intelligent_ui',
        { goal: '把温度全部换成华氏度', targetOutputId: cardId },
        { surface: 'text_worker', sessionId: 'sess_text_1' },
      );
      assert.equal(refineRes.ok, true);
      assert.equal(refineRes.outputId, cardId);
      assert.equal(refineRes.inPlaceUpdate, true);
      assert.match(String(seenSynthOpts[1]?.previousContent ?? ''), /"unit": "°C"/);
      assert.match(String(broadcasts[broadcasts.length - 1]?.text ?? ''), /"unit": "°F"/);

      // 3. Freeform HTML app via text worker delivers inline HTML immediately and attaches isolated previewUrl asynchronously
      const beforeAppBroadcastCount = broadcasts.length;
      const appRes = await bundle.registry.execute(
        'synthesize_intelligent_ui',
        { goal: '画一张微服务架构图', kind: 'app', title: '系统架构图' },
        { surface: 'text_worker', sessionId: 'sess_text_1' },
      );
      assert.equal(appRes.ok, true);
      assert.equal(appRes.mode, 'app');
      await new Promise((r) => setTimeout(r, 20));
      const appBroadcasts = broadcasts.slice(beforeAppBroadcastCount);
      const appHtmlBroadcast = appBroadcasts.find(
        (b) => b.kind === 'html' && b.status === 'completed' && typeof b.html === 'string' && b.html.length > 0,
      );
      assert.ok(appHtmlBroadcast, 'Must broadcast completed inline HTML frame immediately');
      assert.match(String(appHtmlBroadcast.html ?? ''), /<style data-hi0-tokens>/);
      const appMetaBroadcast = appBroadcasts.find(
        (b) => b.kind === 'html' && b.status === 'completed' && typeof b.previewUrl === 'string',
      );
      assert.ok(appMetaBroadcast, 'Must broadcast lightweight metadata update with previewUrl once saved');
      assert.match(String(appMetaBroadcast.previewUrl ?? ''), /^http:\/\/127\.0\.0\.1:59001\/preview\//);
    } finally {
      bundle.timerManager.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('streams phased app synthesis progress and broadcasts completed HTML before async saveCanvasOutput finishes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-early-html-cap-'));
    const broadcasts: Array<Record<string, unknown>> = [];
    let releaseSave: (() => void) | null = null;
    const saveStarted = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    let resolveSaveResult!: (val: { path: string; relPath: string; title: string; previewUrl: string }) => void;
    const saveGate = new Promise<{ path: string; relPath: string; title: string; previewUrl: string }>(
      (resolve) => {
        resolveSaveResult = resolve;
      },
    );
    const preSanitizedHtml =
      '<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\';" /><style data-hi0-tokens></style></head><body><canvas id="sim"></canvas><script>const x=1;</script></body></html>';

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
      saveCanvasOutput: async () => {
        releaseSave?.();
        return await saveGate;
      },
      synthesizeIntelligentUi: async (sessionId, opts) => {
        await opts.onProgress?.({
          phase: 'generating',
          milestone: 'markup',
          charsReceived: 120,
          attempt: 1,
          elapsedMs: 10,
        });
        await opts.onProgress?.({
          phase: 'validating',
          charsReceived: 480,
          attempt: 1,
          elapsedMs: 40,
        });
        await opts.onProgress?.({
          phase: 'repairing',
          milestone: 'logic',
          charsReceived: 510,
          attempt: 2,
          elapsedMs: 80,
        });
        return {
          ok: true,
          outputId: opts.outputId ?? 'iui_sim',
          sessionId,
          mode: 'app',
          rawText: 'RAW_SHOULD_NOT_BE_RESANITIZED',
          safeHtml: preSanitizedHtml,
          durationMs: 90,
          model: 'mock-frontier',
        };
      },
    });

    try {
      const res = await bundle.registry.execute(
        'synthesize_intelligent_ui',
        { goal: 'Build an interactive orbital simulator', kind: 'app', title: 'Orbital Sim' },
        { surface: 'text_worker', sessionId: 'sess_early_1' },
      );
      assert.equal(res.ok, true);
      await saveStarted;

      // Completed HTML must already be broadcast BEFORE saveCanvasOutput resolves!
      const streamingFrames = broadcasts.filter((b) => b.status === 'streaming');
      assert.deepEqual(
        streamingFrames.map((f) => f.phase),
        ['generating', 'validating', 'repairing'],
      );
      for (const frame of streamingFrames) {
        assert.equal('html' in frame, false, 'Streaming progress frame must never send partial html');
      }

      const completedBeforeSave = broadcasts.find((b) => b.status === 'completed');
      assert.ok(completedBeforeSave, 'Completed HTML broadcast must arrive before saveCanvasOutput finishes');
      assert.equal(completedBeforeSave.html, preSanitizedHtml, 'Must reuse pre-sanitized safeHtml directly');
      assert.equal(completedBeforeSave.savedOutputPath, undefined);
      assert.equal(completedBeforeSave.previewUrl, undefined);

      // Now let disk persistence finish and verify lightweight metadata update arrives
      resolveSaveResult({
        path: '/workspace/out/orbital-sim.html',
        relPath: 'out/orbital-sim.html',
        title: 'Orbital Sim',
        previewUrl: 'http://127.0.0.1:59001/preview/tok1/out/orbital-sim.html',
      });
      await new Promise((r) => setTimeout(r, 20));

      const metadataFrame = broadcasts[broadcasts.length - 1]!;
      assert.equal(metadataFrame.status, 'completed');
      assert.equal(metadataFrame.final, true);
      assert.equal(metadataFrame.savedOutputPath, '/workspace/out/orbital-sim.html');
      assert.equal(
        metadataFrame.previewUrl,
        'http://127.0.0.1:59001/preview/tok1/out/orbital-sim.html',
      );
      assert.equal('html' in metadataFrame, false, 'Lightweight metadata update must omit duplicate html');
    } finally {
      bundle.timerManager.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps hi0_system_settings and synthesize_intelligent_ui schemas aligned with @hi0/managed-agent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-schema-parity-'));
    const bundle = createHubSharedCapabilities({
      dataDir: dir,
      getWorkspaceDir: () => dir,
      resolveGeminiCredentials: () => null,
      getPlaybackVolume: () => 1,
      setPlaybackVolume: () => {},
      enableOsNotification: false,
      recallHistory: () => [],
      rememberPreference: () => ({ ok: true }),
      broadcastSpatialDeliverable: () => {},
      synthesizeIntelligentUi: async () => ({
        ok: true,
        outputId: 'iui_test',
        sessionId: 'sess_test',
        mode: 'dashboard',
        rawText: '{}',
        durationMs: 1,
        model: 'mock',
      }),
    });

    try {
      const systemSettingsTool = createHi0SystemSettingsTool({
        getSystemPreferences: () => ({
          language: 'en',
          resourceQuota: { cpuCores: 4, memoryGb: 4 },
          network: { mode: 'all', allowedDomains: [], followHostProxy: false, cnMirror: false },
          scenes: [],
        }),
        saveSystemPreferences: () => {},
        getCurrentTheme: () => 'dark',
      });

      const voiceSystemSchema = buildHi0SystemSettingsParametersSchema();
      const workerSystemSchema = buildHi0SystemSettingsParametersSchema({
        additionalProperties: true,
      });
      assert.deepEqual(systemSettingsTool.inputSchema, workerSystemSchema);
      assert.deepEqual(
        (systemSettingsTool.inputSchema as { properties?: Record<string, unknown> }).properties,
        (voiceSystemSchema as { properties?: Record<string, unknown> }).properties,
      );
      const props = (systemSettingsTool.inputSchema as { properties: Record<string, unknown> })
        .properties;
      assert.ok('inspect' in props);
      assert.ok('action' in props);
      assert.ok('orbDefaultInteraction' in props);
      assert.ok('subtitleScale' in props);

      const synthSpec = bundle.registry.get('synthesize_intelligent_ui');
      assert.ok(synthSpec);
      assert.equal(synthSpec.exposure, 'worker_only');
      assert.deepEqual(synthSpec.parameters, buildSynthesizeIntelligentUiParametersSchema());
      assert.ok(
        bundle.registry.toFxHostTools().some((tool) => tool.name === 'synthesize_intelligent_ui'),
      );
      assert.ok(
        !bundle.registry
          .toLiveFunctionSpecs()
          .some((tool) => tool.name === 'synthesize_intelligent_ui'),
      );
    } finally {
      bundle.timerManager.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

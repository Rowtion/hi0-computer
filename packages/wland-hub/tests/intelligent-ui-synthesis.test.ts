import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { IntelligentUiSynthesisRequest } from '@hi0/managed-agent';
import {
  buildHtmlAppFilename,
  prepareIntelligentUiSynthesis,
  runIntelligentUiSynthesisPipeline,
  type IntelligentUiSynthesisTransportAdapter,
  type UiSynthesisCardSource,
  type UiSynthesisOutputFrame,
} from '../src/intelligent-ui-synthesis.js';
import { resolveCleanSearchSourceDomain } from '../src/shared-runtime-capabilities.js';

describe('intelligent-ui-synthesis shared pipeline', () => {
  it('slugifies HTML app filenames and falls back cleanly to outputId', () => {
    assert.equal(buildHtmlAppFilename('Orbital Sim v2!', 'iui_1234'), 'orbital-sim-v2.html');
    assert.equal(buildHtmlAppFilename('系统架构图', 'iui_arch99'), 'iui_arch99.html');
    assert.equal(buildHtmlAppFilename('   ', 'IUI_AB12'), 'iui_ab12.html');
  });

  it('validates targetOutputId, inherits previous artifact metadata, and redacts secrets in prepareIntelligentUiSynthesis', () => {
    const prev = {
      outputId: 'iui_prev1234',
      kind: 'html' as const,
      title: 'Pendulum Lab',
      content: '<html><body><canvas></canvas></body></html>',
    };
    const plan = prepareIntelligentUiSynthesis({
      goal: 'Add friction slider using sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
      targetOutputId: '  iui_prev1234  ',
      kind: 'auto',
      theme: 'dark',
      getPreviousArtifact: (id) => (id === prev.outputId ? prev : null),
    });

    assert.equal(plan.outputId, 'iui_prev1234');
    assert.equal(plan.isInPlaceUpdate, true);
    assert.equal(plan.cleanTitle, 'Pendulum Lab');
    assert.equal(plan.synthMode, 'app');
    assert.equal(plan.deliverableKind, 'html');
    assert.doesNotMatch(plan.cleanGoal, /sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456/);

    const invalidTargetPlan = prepareIntelligentUiSynthesis({
      goal: 'Weather forecast',
      targetOutputId: '../escape',
      theme: 'light',
      getPreviousArtifact: () => prev,
    });
    assert.equal(invalidTargetPlan.isInPlaceUpdate, false);
    assert.match(invalidTargetPlan.outputId, /^iui_[a-f0-9-]{8}$/);
  });

  it('auto-grounds dashboard goals, deduplicates comparable URLs, filters search-engine pages, and truncates contextNotes', async () => {
    const emittedFrames: Array<{ frame: UiSynthesisOutputFrame; priority?: 'droppable' }> = [];
    const emittedSources: UiSynthesisCardSource[][] = [];
    let capturedReq: IntelligentUiSynthesisRequest | null = null;
    let autoQuerySeen = '';

    const plan = prepareIntelligentUiSynthesis({
      goal: 'NVDA stock price and latest earnings summary',
      title: 'NVDA Briefing',
      kind: 'dashboard',
      contextNotes: 'A'.repeat(2000),
      theme: 'dark',
      saveToOutputs: false,
      getPreviousArtifact: () => null,
    });

    const abort = new AbortController();
    const adapter: IntelligentUiSynthesisTransportAdapter = {
      signal: abort.signal,
      saveGenerationByOutputId: new Map(),
      resolveSourceDomain: resolveCleanSearchSourceDomain,
      isStopped: () => abort.signal.aborted,
      isOutputOpen: () => !abort.signal.aborted,
      emitFrame: (frame, priority) => {
        emittedFrames.push({ frame, ...(priority ? { priority } : {}) });
      },
      emitSources: (sources) => {
        emittedSources.push(sources);
      },
      runAutoGroundWebSearch: async (query) => {
        autoQuerySeen = query;
        return {
          query,
          answer: 'B'.repeat(1200),
          timestamp: Date.now(),
          sources: [
            {
              title: 'Google Search',
              url: 'https://www.google.com/search?q=nvda',
              snippet: 'Search results page',
            },
            {
              title: 'SEC Filing',
              url: 'https://www.sec.gov/Archives/edgar/data/1045810/10k.htm#top',
              snippet: 'Revenue grew strongly',
            },
            {
              title: 'SEC Filing Duplicate',
              url: 'https://www.sec.gov/Archives/edgar/data/1045810/10k.htm/',
              snippet: 'Duplicate URL after normalization',
            },
          ],
        };
      },
      rememberArtifact: () => {},
      canEmitSavedHtmlMetadata: () => true,
      synthesize: async (sessionId, opts) => {
        capturedReq = opts;
        const json = JSON.stringify({
          version: 1,
          id: 'nvda',
          title: 'NVDA Briefing',
          root: {
            type: 'stack',
            children: [{ type: 'hero-stat', value: '140', unit: 'USD', label: 'NVDA' }],
          },
        });
        return {
          ok: true,
          outputId: opts.outputId ?? plan.outputId,
          sessionId,
          mode: 'dashboard',
          rawText: json,
          durationMs: 10,
          model: 'mock',
        };
      },
    };

    const res = await runIntelligentUiSynthesisPipeline('sess_1', plan, adapter);
    assert.equal(res.status, 'completed');
    assert.ok(autoQuerySeen.includes('NVDA Briefing'));
    assert.ok(capturedReq);
    const req = capturedReq as IntelligentUiSynthesisRequest;
    assert.ok((req.contextNotes?.length ?? 0) <= 2400);
    // Duplicate SEC URL deduplicated via normalizeComparableUrl
    assert.equal(req.stageSources?.length, 2);
    // Google search page filtered out of cardSources via isSearchEnginePageUrl
    assert.equal(emittedSources.length, 1);
    assert.equal(emittedSources[0]?.length, 1);
    assert.equal(emittedSources[0]?.[0]?.domain, 'sec.gov');
  });

  it('delivers validated HTML immediately before async save and suppresses stale saveGenerationByOutputId metadata', async () => {
    const emittedFrames: Array<{ frame: UiSynthesisOutputFrame; priority?: 'droppable' }> = [];
    const saveGenMap = new Map<string, number>();
    let resolveSave!: (val: { path: string; previewUrl: string }) => void;
    const savePromise = new Promise<{ path: string; previewUrl: string }>((resolve) => {
      resolveSave = resolve;
    });

    const plan = prepareIntelligentUiSynthesis({
      goal: 'Build an interactive pendulum lab',
      title: 'Pendulum Lab',
      kind: 'app',
      theme: 'dark',
      saveToOutputs: true,
      getPreviousArtifact: () => null,
    });

    const abort = new AbortController();
    const res = await runIntelligentUiSynthesisPipeline('sess_html', plan, {
      signal: abort.signal,
      saveGenerationByOutputId: saveGenMap,
      resolveSourceDomain: resolveCleanSearchSourceDomain,
      isStopped: () => abort.signal.aborted,
      isOutputOpen: () => !abort.signal.aborted,
      emitFrame: (frame, priority) => {
        emittedFrames.push({ frame, ...(priority ? { priority } : {}) });
      },
      rememberArtifact: () => {},
      saveOutput: () => savePromise,
      canEmitSavedHtmlMetadata: (id, saveGen) => saveGenMap.get(id) === saveGen,
      synthesize: async (sessionId, opts) => {
        await opts.onProgress?.({
          phase: 'generating',
          milestone: 'markup',
          charsReceived: 80,
          attempt: 1,
          elapsedMs: 5,
        });
        return {
          ok: true,
          outputId: opts.outputId ?? plan.outputId,
          sessionId,
          mode: 'app',
          rawText: '<html><body><canvas id="c"></canvas></body></html>',
          durationMs: 12,
          model: 'mock',
        };
      },
    });

    assert.equal(res.status, 'completed');
    assert.equal(res.mode, 'app');
    assert.equal(emittedFrames[0]?.frame.status, 'synthesizing');
    assert.equal(emittedFrames[1]?.frame.status, 'streaming');
    assert.equal(emittedFrames[1]?.priority, 'droppable');
    assert.equal(emittedFrames[1]?.frame.text, undefined);
    assert.equal(emittedFrames[2]?.frame.status, 'completed');
    assert.ok(typeof emittedFrames[2]?.frame.html === 'string' && emittedFrames[2].frame.html.includes('<canvas'));

    // Simulate a newer save superseding this generation before the first save resolves
    saveGenMap.set(plan.outputId, (saveGenMap.get(plan.outputId) ?? 0) + 1);
    resolveSave({
      path: '/workspace/out/pendulum-lab.html',
      previewUrl: 'http://127.0.0.1:59001/preview/tok/out/pendulum-lab.html',
    });
    await new Promise((r) => setTimeout(r, 15));

    // Stale metadata frame must NOT be emitted
    assert.equal(emittedFrames.length, 3);
  });

  it('redacts secrets split across hi0-ui streaming chunks and falls back cleanly on invalid JSON', async () => {
    const emittedFrames: Array<{ frame: UiSynthesisOutputFrame; priority?: 'droppable' }> = [];
    const plan = prepareIntelligentUiSynthesis({
      goal: 'Show cluster status',
      title: 'Cluster Status',
      kind: 'dashboard',
      theme: 'dark',
      saveToOutputs: false,
      getPreviousArtifact: () => null,
    });

    const abort = new AbortController();
    const res = await runIntelligentUiSynthesisPipeline('sess_dash', plan, {
      signal: abort.signal,
      saveGenerationByOutputId: new Map(),
      resolveSourceDomain: resolveCleanSearchSourceDomain,
      isStopped: () => abort.signal.aborted,
      isOutputOpen: () => !abort.signal.aborted,
      emitFrame: (frame, priority) => {
        emittedFrames.push({ frame, ...(priority ? { priority } : {}) });
      },
      rememberArtifact: () => {},
      canEmitSavedHtmlMetadata: () => true,
      synthesize: async (sessionId, opts) => {
        // Split a secret token across two streaming chunks and return malformed JSON so fallback triggers
        opts.onDelta?.('{"note":"token sk-proj-ABCDEF', '{"note":"token sk-proj-ABCDEF');
        opts.onDelta?.('GHIJKLMNOPQRSTUVWXYZ123456"}', '{"note":"token sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456"}');
        return {
          ok: true,
          outputId: opts.outputId ?? plan.outputId,
          sessionId,
          mode: 'dashboard',
          rawText: 'not-valid-json',
          durationMs: 8,
          model: 'mock',
        };
      },
    });

    assert.equal(res.status, 'completed');
    assert.equal(res.mode, 'dashboard');
    const streamingFrames = emittedFrames.filter((e) => e.frame.status === 'streaming');
    const combinedStreamed = streamingFrames.map((e) => e.frame.delta).join('');
    assert.doesNotMatch(combinedStreamed, /sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456/);
    for (const sf of streamingFrames) {
      assert.equal(sf.frame.text, undefined);
      assert.equal(sf.priority, 'droppable');
    }
    const finalFrame = emittedFrames.find((e) => e.frame.status === 'completed')?.frame;
    assert.ok(finalFrame?.text?.startsWith('```hi0-ui\n'));
  });
});

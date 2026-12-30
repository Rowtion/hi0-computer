import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import {
  ManagedDuplexSidecar,
  type ManagedResolvedProviderConfig,
  type UiSynthesisProgressEvent,
} from '../src/index.js';

function sendOpenAiSseChunks(res: ServerResponse, contentChunks: readonly string[]): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
  });
  const id = `cmpl_${Date.now()}`;
  const writeChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
    res.write(
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`,
    );
  };
  writeChunk({ role: 'assistant' });
  for (const part of contentChunks) {
    writeChunk({ content: part });
  }
  writeChunk({}, 'stop');
  res.write('data: [DONE]\n\n');
  res.end();
}

describe('ManagedDuplexSidecar HTML synthesis incremental milestone tracking', () => {
  const cleanups: Array<() => Promise<void>> = [];

  after(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('tracks milestones incrementally across generation and repair passes and resets to markup on repair', async () => {
    let requestCount = 0;
    const server = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        requestCount += 1;
        req.resume();
        req.on('end', () => {
          if (requestCount === 1) {
            sendOpenAiSseChunks(res, [
              '<!DOCTYPE html><html><head><title>Broken App</title><sty',
              'le>body{margin:0;background:#111}</style></head>',
              '<body><div id="app">loading</div><scr',
              'ipt>throw new Error("boot crash");</script></body></html>',
            ]);
          } else {
            sendOpenAiSseChunks(res, [
              '<!DOCTYPE html><html><head><title>Fixed App</title><sty',
              'le>body{margin:0;color:#fff}</style></head>',
              '<body><div id="app">ok</div><scr',
              'ipt>document.getElementById("app").textContent = "ready";</script></body></html>',
            ]);
          }
        });
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const providerConfig: ManagedResolvedProviderConfig = {
      providerId: 'openai',
      model: 'gpt-5.4',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      effortMode: 'low',
      apiKey: 'sk-test-milestone-repair',
    };

    const sidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: () => providerConfig,
      buildSnapshot: (sessionId) => ({ sessionId, isRunning: false, recentMessages: [] }),
    });
    cleanups.push(() => sidecar.close());

    const progressEvents: UiSynthesisProgressEvent[] = [];
    const result = await sidecar.synthesizeIntelligentUi({
      sessionId: 'sess_milestone_repair',
      goal: 'Build a playable interactive demo',
      kind: 'app',
      progressThrottleMs: 60_000,
      onProgress: (ev) => {
        progressEvents.push(ev);
      },
    });

    assert.equal(requestCount, 2, 'Expected initial generation plus 1 repair attempt');
    assert.equal(result.mode, 'app');
    assert.ok(result.safeHtml?.includes('ready'), 'Expected repaired HTML to pass smoke test');

    const generatingMilestones = progressEvents
      .filter((ev) => ev.phase === 'generating')
      .map((ev) => ev.milestone);
    assert.deepEqual(generatingMilestones, ['markup', 'styles', 'logic']);

    const repairingMilestones = progressEvents
      .filter((ev) => ev.phase === 'repairing')
      .map((ev) => ev.milestone);
    assert.deepEqual(repairingMilestones, ['markup', 'styles', 'logic']);

    const phases = progressEvents.map((ev) => ev.phase);
    assert.ok(phases.includes('validating'));
    assert.ok(phases.includes('revalidating'));
  });

  it('skips milestone scanning when onProgress is omitted', async () => {
    let requestCount = 0;
    const server = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        requestCount += 1;
        req.resume();
        req.on('end', () => {
          sendOpenAiSseChunks(res, [
            '<!DOCTYPE html><html><head><sty',
            'le>body{margin:0}</style></head><body><div id="app">hi</div><scr',
            'ipt>document.getElementById("app").dataset.ready = "1";</script></body></html>',
          ]);
        });
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const sidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: () => ({
        providerId: 'openai',
        model: 'gpt-5.4',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        effortMode: 'low',
        apiKey: 'sk-test-no-progress',
      }),
      buildSnapshot: (sessionId) => ({ sessionId, isRunning: false, recentMessages: [] }),
    });
    cleanups.push(() => sidecar.close());

    const originalTest = RegExp.prototype.test;
    let milestoneRegexCallsDuringStreaming = 0;
    let streamingDeltasSeen = 0;
    let trackingWindowOpen = true;

    RegExp.prototype.test = function (this: RegExp, str: string): boolean {
      if (
        trackingWindowOpen &&
        (this.source === '<script\\b' || this.source === '<style\\b')
      ) {
        milestoneRegexCallsDuringStreaming += 1;
      }
      return originalTest.call(this, str);
    };

    try {
      const result = await sidecar.synthesizeIntelligentUi({
        sessionId: 'sess_no_progress',
        goal: 'Build a playable interactive demo',
        kind: 'app',
        onDelta: (_delta, accumulated) => {
          streamingDeltasSeen += 1;
          if (accumulated.includes('</html>')) {
            trackingWindowOpen = false;
          }
        },
      });

      assert.equal(requestCount, 1);
      assert.equal(result.mode, 'app');
      assert.ok(result.safeHtml?.includes('dataset.ready'));
      assert.ok(streamingDeltasSeen >= 3, 'Expected multiple streamed deltas');
      assert.equal(
        milestoneRegexCallsDuringStreaming,
        0,
        'Expected zero milestone regex scans during streaming when onProgress is omitted',
      );
    } finally {
      RegExp.prototype.test = originalTest;
    }
  });
});

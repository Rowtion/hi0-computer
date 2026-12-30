import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createDurableManagedAgentBackend } from '../src/managed-agent-durable-backend.js';
import type { ManagedAgentBackendFactoryContext } from '../src/managed-agent-host.js';

function makeFactoryCtx(baseDataDir: string): ManagedAgentBackendFactoryContext {
  return {
    baseDataDir,
    getSpaceDir: () => baseDataDir,
    tools: [],
    onTurnStarted: () => undefined,
    onTurnFinished: () => undefined,
  };
}

function parseRequestBodyJson(body: RequestInit['body']): Record<string, unknown> {
  if (!body) return {};
  if (typeof body === 'string') return JSON.parse(body) as Record<string, unknown>;
  if (body instanceof Uint8Array) {
    return JSON.parse(
      Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8'),
    ) as Record<string, unknown>;
  }
  if (body instanceof ArrayBuffer) {
    return JSON.parse(Buffer.from(body).toString('utf8')) as Record<string, unknown>;
  }
  if (ArrayBuffer.isView(body)) {
    return JSON.parse(
      Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8'),
    ) as Record<string, unknown>;
  }
  return JSON.parse(String(body)) as Record<string, unknown>;
}

function makeModelsListResponse(models: readonly string[]): Response {
  return new Response(
    JSON.stringify({
      models: models.map((id) => ({
        name: `models/${id}`,
        supportedGenerationMethods: ['generateContent'],
      })),
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function makeGoogleInteractionsSseResponse(text: string): Response {
  const interId = `inter_${Math.random().toString(36).slice(2, 10)}`;
  const events = [
    {
      event_type: 'interaction.created',
      interaction: { id: interId, status: 'in_progress' },
    },
    {
      event_type: 'step.start',
      index: 0,
      step: { type: 'model_output', content: [] },
    },
    {
      event_type: 'step.delta',
      index: 0,
      delta: { type: 'text', text },
    },
    {
      event_type: 'step.stop',
      index: 0,
    },
    {
      event_type: 'interaction.completed',
      interaction: {
        id: interId,
        status: 'completed',
        usage: { total_input_tokens: 24, total_output_tokens: 16, total_tokens: 40 },
      },
    },
  ];
  const sseBody = events
    .map((ev) => `event: ${ev.event_type}\ndata: ${JSON.stringify(ev)}\n\n`)
    .join('');
  return new Response(sseBody, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

describe('Durable backend auxiliary Gemini model resolution', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const origGeminiKey = process.env.GEMINI_API_KEY;
  const origGoogleKey = process.env.GOOGLE_API_KEY;

  afterEach(async () => {
    if (origGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = origGeminiKey;
    if (origGoogleKey === undefined) delete process.env.GOOGLE_API_KEY;
    else process.env.GOOGLE_API_KEY = origGoogleKey;

    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('propagates discoveredModels through resolveLiveVoiceCredentials', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-aux-creds-'));
    const discovered = ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
    const backend = createDurableManagedAgentBackend(makeFactoryCtx(dir), {
      dbPath: join(dir, 'managed.sqlite'),
      fetchImpl: (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/v1beta/models')) {
          return makeModelsListResponse(discovered);
        }
        return new Response('', { status: 404 });
      }) as typeof fetch,
    });
    cleanups.push(async () => {
      await backend.close?.();
      rmSync(dir, { recursive: true, force: true });
    });

    await backend.updateProviderConfig({
      activeProvider: 'gemini',
      provider: 'gemini',
      apiKey: 'AIzaSyPublicCredsKey',
      model: 'gemini-2.5-pro',
    });
    await backend.fetchProviderModels({ provider: 'gemini', apiKey: 'AIzaSyPublicCredsKey' });
    const session = backend.createSession({ provider: 'gemini', model: 'gemini-2.5-pro' });

    const bySession = backend.resolveLiveVoiceCredentials?.(session.id);
    assert.ok(bySession);
    assert.equal(bySession.apiKey, 'AIzaSyPublicCredsKey');
    assert.deepEqual([...(bySession.discoveredModels ?? [])].sort(), [...discovered].sort());

    const byDefault = backend.resolveLiveVoiceCredentials?.();
    assert.ok(byDefault);
    assert.deepEqual([...(byDefault.discoveredModels ?? [])].sort(), [...discovered].sort());
  });

  it('resolves public Gemini models for UI synthesis on sanitizeNonLiveModel and env-only keys, while preserving gemini-4-carbon for internal stack', async () => {
    const makeSynthFetch = (capturedModels: string[], discovered: readonly string[]) =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/v1beta/models')) {
          return makeModelsListResponse(discovered);
        }
        if (url.includes('/v1beta/interactions')) {
          const body = parseRequestBodyJson(init?.body) as { model?: string };
          if (body.model) capturedModels.push(body.model);
          return makeGoogleInteractionsSseResponse(
            '```hi0-ui\n{"version":"1.0","title":"Test","summary":"Ok","blocks":[{"type":"metric_grid","items":[{"label":"A","value":"1"}]}]}\n```',
          );
        }
        return new Response('', { status: 404 });
      }) as typeof fetch;

    // 1. Public discoveredModels with a live session model -> sanitizeNonLiveModel picks gemini-2.5-pro
    {
      const dir = mkdtempSync(join(tmpdir(), 'hi0-aux-synth-pub-'));
      const models: string[] = [];
      const discovered = ['gemini-2.5-pro', 'gemini-2.5-flash'];
      const backend = createDurableManagedAgentBackend(makeFactoryCtx(dir), {
        dbPath: join(dir, 'managed.sqlite'),
        fetchImpl: makeSynthFetch(models, discovered),
      });
      cleanups.push(async () => {
        await backend.close?.();
        rmSync(dir, { recursive: true, force: true });
      });

      await backend.updateProviderConfig({
        activeProvider: 'gemini',
        provider: 'gemini',
        apiKey: 'AIzaSyPublicSynth',
        model: 'gemini-live-1',
      });
      await backend.fetchProviderModels({ provider: 'gemini', apiKey: 'AIzaSyPublicSynth' });
      const session = backend.createSession({ provider: 'gemini', model: 'gemini-live-1' });
      const res = await backend.synthesizeIntelligentUi!(session.id, {
        goal: 'Show a quick summary card',
      });
      assert.ok(res.outputId);
      assert.equal(models[0], 'gemini-2.5-pro');
    }

    // 2. Internal Google-stack discoveredModels with a live session model -> preserves gemini-4-carbon
    {
      const dir = mkdtempSync(join(tmpdir(), 'hi0-aux-synth-int-'));
      const models: string[] = [];
      const discovered = ['gemini-helium', 'gemini-4-neon', 'gemini-4-carbon'];
      const backend = createDurableManagedAgentBackend(makeFactoryCtx(dir), {
        dbPath: join(dir, 'managed.sqlite'),
        fetchImpl: makeSynthFetch(models, discovered),
      });
      cleanups.push(async () => {
        await backend.close?.();
        rmSync(dir, { recursive: true, force: true });
      });

      await backend.updateProviderConfig({
        activeProvider: 'gemini',
        provider: 'gemini',
        apiKey: 'AIzaSyInternalSynth',
        model: 'gemini-live-1',
      });
      await backend.fetchProviderModels({ provider: 'gemini', apiKey: 'AIzaSyInternalSynth' });
      const session = backend.createSession({ provider: 'gemini', model: 'gemini-live-1' });
      const res = await backend.synthesizeIntelligentUi!(session.id, {
        goal: 'Show an internal stack dashboard',
      });
      assert.ok(res.outputId);
      assert.equal(models[0], 'gemini-4-carbon');
    }

    // 3. Env-only GEMINI_API_KEY (no stored providers, empty discoveredModels) -> resolves gemini-2.5-pro
    {
      const dir = mkdtempSync(join(tmpdir(), 'hi0-aux-synth-env-'));
      const models: string[] = [];
      process.env.GEMINI_API_KEY = 'AIzaSyEnvOnlySynth';
      delete process.env.GOOGLE_API_KEY;
      const backend = createDurableManagedAgentBackend(makeFactoryCtx(dir), {
        dbPath: join(dir, 'managed.sqlite'),
        fetchImpl: makeSynthFetch(models, []),
      });
      cleanups.push(async () => {
        await backend.close?.();
        rmSync(dir, { recursive: true, force: true });
      });

      const session = backend.createSession({ provider: 'gemini', model: 'gemini-live-1' });
      const res = await backend.synthesizeIntelligentUi!(session.id, {
        goal: 'Show an env-key dashboard',
      });
      assert.ok(res.outputId);
      assert.equal(models[0], 'gemini-2.5-pro');
    }
  });

  it('uses discovered public Flash with :generateContent fallback for compaction, preserves gemini-helium for internal stack, and retries on 404 when discoveredModels is empty', async () => {
    // 1. Public discoveredModels: /v1beta/interactions returns 404 -> falls back to :generateContent on gemini-2.5-flash without thinkingConfig
    {
      const dir = mkdtempSync(join(tmpdir(), 'hi0-aux-compact-pub-'));
      const discovered = ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
      const compactionCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
      let mainTurnCalls = 0;

      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/v1beta/models') && !url.includes(':generateContent')) {
          return makeModelsListResponse(discovered);
        }
        const body = parseRequestBodyJson(init?.body);

        if (url.includes('/v1beta/interactions') && body.store === false && !body.system_instruction) {
          compactionCalls.push({ url, body });
          return new Response('{"error":{"code":404,"message":"interactions unsupported"}}', {
            status: 404,
          });
        }
        if (url.includes(':generateContent')) {
          compactionCalls.push({ url, body });
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [{ text: 'Goal: finish report.\nCompleted: step 1.' }],
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/v1beta/interactions')) {
          mainTurnCalls += 1;
          if (mainTurnCalls === 1) {
            return new Response(
              JSON.stringify({
                error: { code: 'context_length_exceeded', message: 'token count exceeds maximum' },
              }),
              { status: 413, headers: { 'content-type': 'application/json' } },
            );
          }
          return makeGoogleInteractionsSseResponse('Recovered after compaction.');
        }
        return new Response('', { status: 404 });
      }) as typeof fetch;

      const backend = createDurableManagedAgentBackend(makeFactoryCtx(dir), {
        dbPath: join(dir, 'managed.sqlite'),
        fetchImpl,
      });
      cleanups.push(async () => {
        await backend.close?.();
        rmSync(dir, { recursive: true, force: true });
      });

      await backend.updateProviderConfig({
        activeProvider: 'gemini',
        provider: 'gemini',
        apiKey: 'AIzaSyPublicCompact',
        model: 'gemini-2.5-pro',
      });
      await backend.fetchProviderModels({ provider: 'gemini', apiKey: 'AIzaSyPublicCompact' });
      const session = backend.createSession({ provider: 'gemini', model: 'gemini-2.5-pro' });
      backend.appendLiveMessage?.(session.id, { role: 'user', text: 'First turn prompt' });
      backend.appendLiveMessage?.(session.id, { role: 'assistant', text: 'First turn reply' });

      const done = new Promise<void>((resolve) => {
        const unsub = backend.subscribeEvents((ev) => {
          if (
            ev.sessionId === session.id &&
            (ev.type === 'turn.completed' || ev.type === 'turn.failed')
          ) {
            unsub();
            resolve();
          }
        });
      });

      await backend.submitInput(session.id, 'Continue the report');
      await done;

      assert.equal(compactionCalls.length, 2);
      assert.equal(compactionCalls[0]!.body.model, 'gemini-2.5-flash');
      assert.equal(compactionCalls[0]!.body.generation_config, undefined);
      assert.match(compactionCalls[1]!.url, /\/models\/gemini-2\.5-flash:generateContent$/);
      assert.equal(
        (compactionCalls[1]!.body.generationConfig as Record<string, unknown> | undefined)
          ?.thinkingConfig,
        undefined,
      );
    }

    // 2. Internal Google-stack discoveredModels: uses gemini-helium with thinking_level: 'low' on /v1beta/interactions
    {
      const dir = mkdtempSync(join(tmpdir(), 'hi0-aux-compact-int-'));
      const discovered = ['gemini-helium', 'gemini-4-neon', 'gemini-4-carbon'];
      const compactionCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
      let mainTurnCalls = 0;

      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/v1beta/models') && !url.includes(':generateContent')) {
          return makeModelsListResponse(discovered);
        }
        const body = parseRequestBodyJson(init?.body);

        if (url.includes('/v1beta/interactions') && body.store === false && !body.system_instruction) {
          compactionCalls.push({ url, body });
          return new Response(
            JSON.stringify({
              outputs: [{ type: 'text', text: 'Internal compaction summary.' }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/v1beta/interactions')) {
          mainTurnCalls += 1;
          if (mainTurnCalls === 1) {
            return new Response(
              JSON.stringify({
                error: { code: 'context_length_exceeded', message: 'token count exceeds maximum' },
              }),
              { status: 413, headers: { 'content-type': 'application/json' } },
            );
          }
          return makeGoogleInteractionsSseResponse('Recovered internal turn.');
        }
        return new Response('', { status: 404 });
      }) as typeof fetch;

      const backend = createDurableManagedAgentBackend(makeFactoryCtx(dir), {
        dbPath: join(dir, 'managed.sqlite'),
        fetchImpl,
      });
      cleanups.push(async () => {
        await backend.close?.();
        rmSync(dir, { recursive: true, force: true });
      });

      await backend.updateProviderConfig({
        activeProvider: 'gemini',
        provider: 'gemini',
        apiKey: 'AIzaSyInternalCompact',
        model: 'gemini-4-neon',
      });
      await backend.fetchProviderModels({ provider: 'gemini', apiKey: 'AIzaSyInternalCompact' });
      const session = backend.createSession({ provider: 'gemini', model: 'gemini-4-neon' });
      backend.appendLiveMessage?.(session.id, { role: 'user', text: 'First internal prompt' });
      backend.appendLiveMessage?.(session.id, { role: 'assistant', text: 'First internal reply' });

      const done = new Promise<void>((resolve) => {
        const unsub = backend.subscribeEvents((ev) => {
          if (
            ev.sessionId === session.id &&
            (ev.type === 'turn.completed' || ev.type === 'turn.failed')
          ) {
            unsub();
            resolve();
          }
        });
      });

      await backend.submitInput(session.id, 'Continue internal task');
      await done;

      assert.equal(compactionCalls.length, 1);
      assert.equal(compactionCalls[0]!.body.model, 'gemini-helium');
      assert.deepEqual(compactionCalls[0]!.body.generation_config, { thinking_level: 'low' });
    }

    // 3. Empty discoveredModels: gemini-helium 404 -> bounded single retry to gemini-2.5-flash (:generateContent)
    {
      const dir = mkdtempSync(join(tmpdir(), 'hi0-aux-compact-empty-'));
      const compactionCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
      let mainTurnCalls = 0;

      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const body = parseRequestBodyJson(init?.body);

        if (url.includes('/v1beta/interactions') && body.store === false && !body.system_instruction) {
          compactionCalls.push({ url, body });
          return new Response('{"error":{"code":404,"message":"Model not found"}}', { status: 404 });
        }
        if (url.includes(':generateContent')) {
          compactionCalls.push({ url, body });
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: 'Fallback compaction summary.' }] } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/v1beta/interactions')) {
          mainTurnCalls += 1;
          if (mainTurnCalls === 1) {
            return new Response(
              JSON.stringify({
                error: { code: 'context_length_exceeded', message: 'token count exceeds maximum' },
              }),
              { status: 413, headers: { 'content-type': 'application/json' } },
            );
          }
          return makeGoogleInteractionsSseResponse('Recovered after fallback compaction.');
        }
        return new Response('', { status: 404 });
      }) as typeof fetch;

      const backend = createDurableManagedAgentBackend(makeFactoryCtx(dir), {
        dbPath: join(dir, 'managed.sqlite'),
        fetchImpl,
      });
      cleanups.push(async () => {
        await backend.close?.();
        rmSync(dir, { recursive: true, force: true });
      });

      await backend.updateProviderConfig({
        activeProvider: 'gemini',
        provider: 'gemini',
        apiKey: 'AIzaSyEmptyCompact',
        model: 'gemini-2.5-pro',
      });
      const session = backend.createSession({ provider: 'gemini', model: 'gemini-2.5-pro' });
      backend.appendLiveMessage?.(session.id, { role: 'user', text: 'First prompt' });
      backend.appendLiveMessage?.(session.id, { role: 'assistant', text: 'First reply' });

      const done = new Promise<void>((resolve) => {
        const unsub = backend.subscribeEvents((ev) => {
          if (
            ev.sessionId === session.id &&
            (ev.type === 'turn.completed' || ev.type === 'turn.failed')
          ) {
            unsub();
            resolve();
          }
        });
      });

      await backend.submitInput(session.id, 'Continue task');
      await done;

      assert.equal(compactionCalls.length, 3);
      assert.equal(compactionCalls[0]!.body.model, 'gemini-helium');
      assert.equal(compactionCalls[1]!.body.model, 'gemini-2.5-flash');
      assert.match(compactionCalls[2]!.url, /\/models\/gemini-2\.5-flash:generateContent$/);
    }
  });
});

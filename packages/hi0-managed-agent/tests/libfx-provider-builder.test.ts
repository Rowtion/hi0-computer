import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { memory, type FxAgentHostTool, type FxProviderCredentials } from 'libfx/node';
import * as publicExports from '../src/index.js';
import { GoogleToolImageRegistry } from '../src/google-interactions-fetch.js';
import { buildLibfxAgentOptionsAndSignature } from '../src/libfx-provider-builder.js';
import { formatOmittedToolScreenshotsPlaceholder } from '../src/screenshot-retention.js';
import type { ManagedResolvedProviderConfig } from '../src/types.js';

const SAMPLE_TOOLS: readonly FxAgentHostTool[] = [
  {
    name: 'read_file',
    description: 'Read a file',
    idempotent: true,
    writes: false,
    inputSchema: { type: 'object', properties: {} },
    execute: async () => ({ ok: true }),
  },
  {
    name: 'run_bash',
    description: 'Run shell command',
    idempotent: false,
    writes: true,
    inputSchema: { type: 'object', properties: {} },
    execute: async () => ({ ok: true }),
  },
];

const EXPECTED_TOOL_KEY = 'read_file:1,run_bash:0';

function makeBaseParams(
  overrides: Partial<Parameters<typeof buildLibfxAgentOptionsAndSignature>[0]> & {
    config: ManagedResolvedProviderConfig;
  },
): Parameters<typeof buildLibfxAgentOptionsAndSignature>[0] {
  return {
    agentName: 'hi0-managed',
    durability: memory(),
    tools: SAMPLE_TOOLS,
    getLatestConfig: () => null,
    googleToolImages: new GoogleToolImageRegistry(),
    resolveGoogleRequestedModel: (effectiveDefaultModel) => effectiveDefaultModel,
    signaturePrefix: '',
    includeToolKeyInSignature: true,
    customProviderNamePrefix: 'hi0_',
    ...overrides,
  };
}

describe('buildLibfxAgentOptionsAndSignature', () => {
  it('is package-internal and not re-exported from src/index.ts', () => {
    assert.equal(
      'buildLibfxAgentOptionsAndSignature' in publicExports,
      false,
      'buildLibfxAgentOptionsAndSignature must remain package-internal',
    );
  });

  describe('Vercel AI Gateway branch', () => {
    it('builds gateway options and signatures for both driver and sidecar modes', () => {
      const config: ManagedResolvedProviderConfig = {
        providerId: 'gateway',
        model: '  ',
        baseUrl: '',
        effortMode: 'auto_fast',
        apiKey: '  gw-secret-key  ',
      };

      const driverResult = buildLibfxAgentOptionsAndSignature(makeBaseParams({ config }));
      assert.equal(driverResult.signature, `gateway::gw-secret-key::${EXPECTED_TOOL_KEY}`);
      assert.equal(driverResult.agentOptions.provider, 'gateway');
      assert.equal(driverResult.agentOptions.name, 'hi0-managed');
      assert.equal(driverResult.agentOptions.handOffOnSigterm, false);
      assert.equal(driverResult.agentOptions.tools, SAMPLE_TOOLS);
      if (driverResult.agentOptions.provider === 'gateway') {
        assert.equal(driverResult.agentOptions.apiKey, 'gw-secret-key');
      }

      const sidecarResult = buildLibfxAgentOptionsAndSignature(
        makeBaseParams({
          config,
          agentName: 'hi0-duplex-sidecar',
          tools: [],
          signaturePrefix: 'sidecar::',
          includeToolKeyInSignature: false,
          customProviderNamePrefix: 'hi0_sidecar_',
        }),
      );
      assert.equal(sidecarResult.signature, 'sidecar::gateway::gw-secret-key');
      assert.equal(sidecarResult.agentOptions.name, 'hi0-duplex-sidecar');
      assert.deepEqual(sidecarResult.agentOptions.tools, []);
    });

    it('throws exact error when gateway API key is missing', () => {
      assert.throws(
        () =>
          buildLibfxAgentOptionsAndSignature(
            makeBaseParams({
              config: {
                providerId: 'gateway',
                model: 'openai/gpt-5',
                baseUrl: '',
                effortMode: 'auto_fast',
                apiKey: '   ',
              },
            }),
          ),
        { message: 'AI Gateway API key is not configured.' },
      );
    });
  });

  describe('OAuth branch (codex and grok)', () => {
    it('builds codex and grok options, reads latest credentials dynamically, and propagates refreshes', async () => {
      const initialCreds: FxProviderCredentials = {
        accessToken: 'tok-initial',
        refreshToken: 'ref-initial',
      };
      const rotatedCreds: FxProviderCredentials = {
        accessToken: 'tok-rotated',
        refreshToken: 'ref-rotated',
      };
      const baseCodexConfig: ManagedResolvedProviderConfig = {
        providerId: 'codex',
        model: 'gpt-5.3-codex',
        baseUrl: '',
        effortMode: 'auto_fast',
        oauth: rotatedCreds,
      };
      let latestConfig: ManagedResolvedProviderConfig | null = baseCodexConfig;
      const refreshCalls: Array<{ providerId: 'codex' | 'grok'; creds: FxProviderCredentials }> =
        [];

      const codexResult = buildLibfxAgentOptionsAndSignature(
        makeBaseParams({
          config: {
            providerId: 'codex',
            model: 'gpt-5.3-codex',
            baseUrl: '',
            effortMode: 'auto_fast',
            oauth: initialCreds,
          },
          getLatestConfig: () => latestConfig,
          onOAuthCredentialsRefreshed: (providerId, creds) => {
            refreshCalls.push({ providerId, creds });
          },
        }),
      );

      assert.equal(codexResult.signature, `oauth::codex::${EXPECTED_TOOL_KEY}`);
      assert.equal(codexResult.agentOptions.provider, 'codex');
      if (codexResult.agentOptions.provider === 'codex') {
        assert.equal(typeof codexResult.agentOptions.credentials, 'function');
        const loaded = await (
          codexResult.agentOptions.credentials as () => Promise<FxProviderCredentials>
        )();
        assert.deepEqual(loaded, rotatedCreds);

        const refreshed: FxProviderCredentials = { accessToken: 'tok-new' };
        await (
          codexResult.agentOptions.onCredentials as (
            credentials: FxProviderCredentials,
          ) => Promise<void>
        )?.(refreshed);
        assert.deepEqual(refreshCalls, [{ providerId: 'codex', creds: refreshed }]);

        // Missing accessToken in latest config should throw the dynamic error
        latestConfig = {
          ...baseCodexConfig,
          oauth: { accessToken: '' },
        };
        await assert.rejects(
          () =>
            (codexResult.agentOptions.credentials as () => Promise<FxProviderCredentials>)(),
          { message: 'Missing OAuth credentials for provider "codex".' },
        );
      }

      const grokSidecarResult = buildLibfxAgentOptionsAndSignature(
        makeBaseParams({
          config: {
            providerId: 'grok',
            model: 'grok-4',
            baseUrl: '',
            effortMode: 'auto_fast',
            oauth: initialCreds,
          },
          agentName: 'hi0-duplex-sidecar',
          tools: [],
          signaturePrefix: 'sidecar::',
          includeToolKeyInSignature: false,
          customProviderNamePrefix: 'hi0_sidecar_',
        }),
      );
      assert.equal(grokSidecarResult.signature, 'sidecar::oauth::grok');
      assert.equal(grokSidecarResult.agentOptions.provider, 'grok');
    });

    it('throws exact error when initial OAuth sign-in is missing', () => {
      assert.throws(
        () =>
          buildLibfxAgentOptionsAndSignature(
            makeBaseParams({
              config: {
                providerId: 'grok',
                model: 'grok-4',
                baseUrl: '',
                effortMode: 'auto_fast',
                oauth: null,
              },
            }),
          ),
        { message: 'OAuth sign-in is required for provider "grok".' },
      );
    });
  });

  describe('Native Google Gemini branch', () => {
    it('builds native google options, resolves dynamic apiKey, and invokes resolveGoogleRequestedModel', async () => {
      let latestConfig: ManagedResolvedProviderConfig | null = {
        providerId: 'gemini',
        model: 'gemini-3-flash-preview',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        effortMode: 'auto_fast',
        apiKey: 'gem-rotated-key',
      };
      const seenFallbackDefaults: string[] = [];
      let capturedUrl = '';
      let capturedBody = '';

      const fakeFetch: typeof fetch = async (input, init) => {
        capturedUrl = String(input);
        capturedBody = typeof init?.body === 'string' ? init.body : '';
        return new Response(JSON.stringify({ id: 'int_1', outputs: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };

      const driverResult = buildLibfxAgentOptionsAndSignature(
        makeBaseParams({
          config: {
            providerId: 'gemini',
            model: 'gemini-3-flash-preview',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
            effortMode: 'auto_fast',
            apiKey: 'gem-initial-key',
          },
          fetchImpl: fakeFetch,
          getLatestConfig: () => latestConfig,
          resolveGoogleRequestedModel: (effectiveDefaultModel) => {
            seenFallbackDefaults.push(effectiveDefaultModel);
            return 'gemini-3.1-pro-preview';
          },
        }),
      );

      assert.equal(driverResult.signature, `google::native::${EXPECTED_TOOL_KEY}`);
      assert.equal(driverResult.agentOptions.provider, 'google');
      if (driverResult.agentOptions.provider === 'google') {
        const creds = await (
          driverResult.agentOptions.credentials as () => Promise<{ apiKey?: string }>
        )();
        assert.deepEqual(creds, { apiKey: 'gem-rotated-key' });

        latestConfig = null;
        const fallbackCreds = await (
          driverResult.agentOptions.credentials as () => Promise<{ apiKey?: string }>
        )();
        assert.deepEqual(fallbackCreds, { apiKey: 'gem-initial-key' });
      }

      // Exercise the wrapped googleFetch to verify resolveGoogleRequestedModel is wired
      await driverResult.agentOptions.fetch?.(
        'https://generativelanguage.googleapis.com/v1beta/interactions',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: driverResult.agentOptions.model, input: 'hi' }),
        },
      );
      assert.equal(seenFallbackDefaults.length, 1);
      assert.ok(capturedUrl.includes('/v1beta/interactions'));
      assert.equal(JSON.parse(capturedBody).model, 'gemini-3.1-pro-preview');

      const sidecarResult = buildLibfxAgentOptionsAndSignature(
        makeBaseParams({
          config: {
            providerId: 'gemini',
            model: 'gemini-3-flash-preview',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
            effortMode: 'auto_fast',
            apiKey: 'gem-initial-key',
          },
          agentName: 'hi0-duplex-sidecar',
          tools: [],
          signaturePrefix: 'sidecar::',
          includeToolKeyInSignature: false,
          customProviderNamePrefix: 'hi0_sidecar_',
        }),
      );
      assert.equal(sidecarResult.signature, 'sidecar::google::native');
    });

    it('throws exact error when native Gemini API key is missing', () => {
      assert.throws(
        () =>
          buildLibfxAgentOptionsAndSignature(
            makeBaseParams({
              config: {
                providerId: 'gemini',
                model: 'gemini-3-flash-preview',
                baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
                effortMode: 'auto_fast',
                apiKey: '',
              },
            }),
          ),
        { message: 'Google Gemini API key is not configured.' },
      );
    });
  });

  describe('Custom provider branch', () => {
    it('throws exact errors when baseUrl or required API key is missing', () => {
      assert.throws(
        () =>
          buildLibfxAgentOptionsAndSignature(
            makeBaseParams({
              config: {
                providerId: 'custom:my-relay',
                model: 'gpt-4o',
                baseUrl: '   ',
                effortMode: 'auto_fast',
                apiKey: 'sk-test',
              },
            }),
          ),
        { message: 'Base URL is required for provider "custom:my-relay".' },
      );

      assert.throws(
        () =>
          buildLibfxAgentOptionsAndSignature(
            makeBaseParams({
              config: {
                providerId: 'openai',
                model: 'gpt-5',
                baseUrl: 'https://api.openai.com/v1',
                effortMode: 'auto_fast',
                apiKey: '  ',
              },
            }),
          ),
        { message: 'API key is not configured for provider "openai".' },
      );
    });

    it('allows omitting API key for loopback URLs and optional_key presets', () => {
      const loopbackResult = buildLibfxAgentOptionsAndSignature(
        makeBaseParams({
          config: {
            providerId: 'openai',
            model: 'local-model',
            baseUrl: 'http://127.0.0.1:8080/v1/',
            effortMode: 'auto_fast',
            apiKey: '',
          },
        }),
      );
      assert.ok(loopbackResult.signature.includes('::http://127.0.0.1:8080/v1::key=0::'));
      assert.ok(loopbackResult.signature.endsWith(`::${EXPECTED_TOOL_KEY}`));
      assert.equal('credentials' in loopbackResult.agentOptions, false);

      const ollamaResult = buildLibfxAgentOptionsAndSignature(
        makeBaseParams({
          config: {
            providerId: 'ollama',
            model: 'qwen3:8b',
            baseUrl: 'http://ollama.internal:11434/v1',
            effortMode: 'auto_fast',
            apiKey: '',
          },
          agentName: 'hi0-duplex-sidecar',
          tools: [],
          signaturePrefix: 'sidecar::',
          includeToolKeyInSignature: false,
          customProviderNamePrefix: 'hi0_sidecar_',
        }),
      );
      assert.ok(ollamaResult.signature.startsWith('sidecar::custom::ollama::'));
      assert.ok(ollamaResult.signature.includes('::key=0::'));
      assert.equal('credentials' in ollamaResult.agentOptions, false);
    });

    it('selects Anthropic bridge for anthropic provider and anthropic-messages protocol with proper auth headers', async () => {
      const seenHeaders: Array<Headers> = [];
      const fakeFetch: typeof fetch = async (_input, init) => {
        seenHeaders.push(new Headers(init?.headers));
        return new Response(
          JSON.stringify({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };

      // Native Anthropic provider: x-api-key only (sendBearerAuthorization: false)
      const anthropicResult = buildLibfxAgentOptionsAndSignature(
        makeBaseParams({
          config: {
            providerId: 'anthropic',
            model: 'claude-sonnet-4-5',
            baseUrl: 'https://api.anthropic.com/v1',
            effortMode: 'auto_fast',
            apiKey: 'sk-ant-native',
          },
          fetchImpl: fakeFetch,
        }),
      );
      await anthropicResult.agentOptions.fetch?.('https://api.anthropic.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-sonnet-4-5',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      assert.equal(seenHeaders.length, 1);
      assert.equal(seenHeaders[0]?.get('x-api-key'), 'sk-ant-native');
      assert.equal(seenHeaders[0]?.get('authorization'), null);

      // Custom relay using anthropic-messages protocol: sends both x-api-key and Bearer auth
      const relayResult = buildLibfxAgentOptionsAndSignature(
        makeBaseParams({
          config: {
            providerId: 'custom:claude-relay',
            protocol: 'anthropic-messages',
            model: 'claude-sonnet-4-5',
            baseUrl: 'https://relay.example.com/v1',
            effortMode: 'auto_fast',
            apiKey: 'sk-relay-token',
          },
          fetchImpl: fakeFetch,
        }),
      );
      await relayResult.agentOptions.fetch?.('https://relay.example.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-sonnet-4-5',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      assert.equal(seenHeaders.length, 2);
      assert.equal(seenHeaders[1]?.get('x-api-key'), 'sk-relay-token');
      assert.equal(seenHeaders[1]?.get('authorization'), 'Bearer sk-relay-token');
    });

    it('preserves exact custom provider naming and 48/56 slug caps for sidecar and driver', () => {
      const longProviderId =
        `custom:${'relay.seg-'.repeat(5)}end` as ManagedResolvedProviderConfig['providerId'];
      const config: ManagedResolvedProviderConfig = {
        providerId: longProviderId,
        model: 'gpt-4o',
        baseUrl: 'https://relay.example.com/v1',
        effortMode: 'auto_fast',
        apiKey: 'sk-long-key',
      };

      const sidecarResult = buildLibfxAgentOptionsAndSignature(
        makeBaseParams({
          config,
          agentName: 'hi0-duplex-sidecar',
          tools: [],
          signaturePrefix: 'sidecar::',
          includeToolKeyInSignature: false,
          customProviderNamePrefix: 'hi0_sidecar_',
        }),
      );
      assert.equal(typeof sidecarResult.agentOptions.provider, 'object');
      if (typeof sidecarResult.agentOptions.provider === 'object') {
        assert.ok(sidecarResult.agentOptions.provider.name.startsWith('hi0_sidecar_custom_'));
        assert.equal(sidecarResult.agentOptions.provider.name.length, 12 + 48);
        assert.match(sidecarResult.agentOptions.provider.name, /^hi0_sidecar_[A-Za-z0-9_-]{48}$/);
      }

      const driverResult = buildLibfxAgentOptionsAndSignature(makeBaseParams({ config }));
      assert.equal(typeof driverResult.agentOptions.provider, 'object');
      if (typeof driverResult.agentOptions.provider === 'object') {
        assert.ok(driverResult.agentOptions.provider.name.startsWith('hi0_custom_'));
        assert.equal(driverResult.agentOptions.provider.name.length, 4 + 56);
        assert.match(driverResult.agentOptions.provider.name, /^hi0_[A-Za-z0-9_-]{56}$/);
      }
    });
  });

  describe('Shared wire-level screenshot retention fetch wrapping', () => {
    it('wraps upstreamFetch for gateway, codex, grok, and non-Anthropic custom providers', async () => {
      const dummyB64 = 'A'.repeat(128);
      const dataUrl = `data:image/png;base64,${dummyB64}`;

      const runWithCapture = async (
        config: ManagedResolvedProviderConfig,
        url: string,
        body: Record<string, unknown>,
      ): Promise<{ body: Record<string, unknown>; headers: Headers }> => {
        let capturedBody = '';
        let capturedHeaders = new Headers();
        const fakeFetch: typeof fetch = async (_input, init) => {
          capturedBody = typeof init?.body === 'string' ? init.body : '';
          capturedHeaders = new Headers(init?.headers);
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        };
        const result = buildLibfxAgentOptionsAndSignature(
          makeBaseParams({ config, fetchImpl: fakeFetch }),
        );
        const raw = JSON.stringify(body);
        await result.agentOptions.fetch?.(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': String(raw.length),
          },
          body: raw,
        });
        return {
          body: JSON.parse(capturedBody) as Record<string, unknown>,
          headers: capturedHeaders,
        };
      };

      // 1. Gateway (`prompt` array)
      const gatewayCaptured = await runWithCapture(
        {
          providerId: 'gateway',
          model: 'openai/gpt-5',
          baseUrl: '',
          effortMode: 'auto_fast',
          apiKey: 'gw-key',
        },
        'https://ai-gateway.vercel.sh/v4/ai/language-model',
        {
          prompt: Array.from({ length: 6 }, (_, idx) => ({
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: `call_${idx + 1}`,
                toolName: 'screenshot',
                output: {
                  type: 'content',
                  value: [
                    { type: 'text', text: `gw-${idx + 1}` },
                    { type: 'media', mediaType: 'image/png', data: dummyB64 },
                  ],
                },
              },
            ],
          })),
        },
      );
      assert.equal(gatewayCaptured.headers.has('content-length'), false);
      const gwPrompt = gatewayCaptured.body.prompt as Array<{
        content: Array<{ output: { value: Array<Record<string, unknown>> } }>;
      }>;
      assert.deepEqual(gwPrompt[0]!.content[0]!.output.value, [
        { type: 'text', text: 'gw-1' },
        { type: 'text', text: formatOmittedToolScreenshotsPlaceholder(1) },
      ]);
      assert.equal(
        gwPrompt[5]!.content[0]!.output.value.some((p) => p.type === 'media'),
        true,
      );

      // 2. Codex and Grok (`input` array)
      for (const oauthProvider of ['codex', 'grok'] as const) {
        const oauthCaptured = await runWithCapture(
          {
            providerId: oauthProvider,
            model: oauthProvider === 'codex' ? 'gpt-5.3-codex' : 'grok-4',
            baseUrl: '',
            effortMode: 'auto_fast',
            oauth: { accessToken: 'tok-123' },
          },
          oauthProvider === 'codex'
            ? 'https://chatgpt.com/backend-api/codex/responses'
            : 'https://api.x.ai/v1/responses',
          {
            model: oauthProvider === 'codex' ? 'gpt-5.3-codex' : 'grok-4',
            input: Array.from({ length: 6 }, (_, idx) => ({
              type: 'function_call_output',
              call_id: `call_${idx + 1}`,
              output: [
                { type: 'input_text', text: `${oauthProvider}-${idx + 1}` },
                { type: 'input_image', detail: 'auto', image_url: dataUrl },
              ],
            })),
          },
        );
        assert.equal(oauthCaptured.headers.has('content-length'), false);
        const items = oauthCaptured.body.input as Array<{
          output: Array<Record<string, unknown>>;
        }>;
        assert.deepEqual(items[0]!.output, [
          { type: 'input_text', text: `${oauthProvider}-1` },
          { type: 'input_text', text: formatOmittedToolScreenshotsPlaceholder(1) },
        ]);
        assert.equal(
          items[5]!.output.some((p) => p.type === 'input_image'),
          true,
        );
      }

      // 3. Non-Anthropic custom providers (`openai`, `openrouter`, `custom:*`)
      for (const customConfig of [
        {
          providerId: 'openai' as const,
          model: 'gpt-5',
          baseUrl: 'https://api.openai.com/v1',
          effortMode: 'auto_fast' as const,
          apiKey: 'sk-oai',
        },
        {
          providerId: 'openrouter' as const,
          model: 'openai/gpt-5',
          baseUrl: 'https://openrouter.ai/api/v1',
          effortMode: 'auto_fast' as const,
          apiKey: 'sk-or',
        },
        {
          providerId: 'custom:my-vllm' as ManagedResolvedProviderConfig['providerId'],
          model: 'qwen-vl',
          baseUrl: 'https://vllm.example.com/v1',
          effortMode: 'auto_fast' as const,
          apiKey: 'sk-custom',
        },
      ]) {
        const customCaptured = await runWithCapture(
          customConfig,
          `${customConfig.baseUrl}/chat/completions`,
          {
            model: customConfig.model,
            messages: Array.from({ length: 6 }, (_, idx) => ({
              role: 'tool',
              tool_call_id: `call_${idx + 1}`,
              content: [
                { type: 'text', text: `msg-${idx + 1}` },
                { type: 'image_url', image_url: { url: dataUrl } },
              ],
            })),
          },
        );
        assert.equal(customCaptured.headers.has('content-length'), false);
        const msgs = customCaptured.body.messages as Array<{
          content: Array<Record<string, unknown>>;
        }>;
        assert.deepEqual(msgs[0]!.content, [
          { type: 'text', text: 'msg-1' },
          { type: 'text', text: formatOmittedToolScreenshotsPlaceholder(1) },
        ]);
        assert.equal(
          msgs[5]!.content.some((p) => p.type === 'image_url'),
          true,
        );
      }
    });
  });
});

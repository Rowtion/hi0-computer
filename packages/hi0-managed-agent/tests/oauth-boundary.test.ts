import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  GEMINI_LIVE_DEFAULT_MODEL,
  GeminiLiveTransport,
  ManagedOAuthRefreshCoordinator,
  ManagedOAuthSessionManager,
  UNSUPPORTED_UNOFFICIAL_OAUTH_ERROR_CODE,
  UnsupportedManagedOAuthError,
  probeProviderConnection,
  type LiveTransportDiagnosticEvent,
  type LiveWebSocketLike,
  type ManagedDuplexAudioEvent,
} from '../src/index.js';
import { GoogleToolImageRegistry } from '../src/google-interactions-fetch.js';
import { buildLibfxAgentOptionsAndSignature } from '../src/libfx-provider-builder.js';
import { memory } from 'libfx/node';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..', '..');

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs']);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.git', 'tests']);
const UNOFFICIAL_OAUTH_IMPORT_RE =
  /(?:from\s+['"]libfx\/(?:chatgpt|grok)['"]|import\s*\(\s*['"]libfx\/(?:chatgpt|grok)['"]\s*\)|require\s*\(\s*['"]libfx\/(?:chatgpt|grok)['"]\s*\))/;
const BARE_CATCH_RE = /\bcatch\s*\{/;

function collectProductionSourceFiles(baseDir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(baseDir)) return out;

  const walk = (dir: string, insideSrc: boolean) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, insideSrc || entry.name === 'src');
      } else if (insideSrc && entry.isFile()) {
        const ext = path.extname(entry.name);
        if (SOURCE_EXTENSIONS.has(ext) && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts')) {
          out.push(fullPath);
        }
      }
    }
  };

  walk(baseDir, false);
  return out;
}

class FakeLiveWebSocket implements LiveWebSocketLike {
  readyState = 0;
  binaryType = 'arraybuffer';
  readonly sent: string[] = [];
  private readonly handlers = new Map<string, Set<(ev: unknown) => void>>();

  addEventListener(
    type: 'open' | 'message' | 'close' | 'error',
    listener: (event: unknown) => void,
  ): void {
    let set = this.handlers.get(type);
    if (!set) {
      set = new Set();
      this.handlers.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(
    type: 'open' | 'message' | 'close' | 'error',
    listener: (event: unknown) => void,
  ): void {
    this.handlers.get(type)?.delete(listener);
  }

  emitEvent(type: 'open' | 'message' | 'close' | 'error', event: unknown): void {
    for (const listener of Array.from(this.handlers.get(type) ?? [])) {
      listener(event);
    }
  }

  open(): void {
    this.readyState = 1;
    this.emitEvent('open', {});
  }

  receiveRaw(data: unknown): void {
    this.emitEvent('message', { data });
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    this.sent.push(typeof data === 'string' ? data : Buffer.from(data as Uint8Array).toString('utf8'));
  }

  close(code = 1000, reason = ''): void {
    this.readyState = 3;
    this.emitEvent('close', { code, reason });
  }
}

describe('HIGH-07 OAuth Boundary & GeminiLiveTransport Error Surfacing', () => {
  it('enforces ZERO production source imports of libfx/chatgpt or libfx/grok across packages/ and apps/', () => {
    const prodFiles = [
      ...collectProductionSourceFiles(path.join(REPO_ROOT, 'packages')),
      ...collectProductionSourceFiles(path.join(REPO_ROOT, 'apps')),
    ];
    assert.ok(prodFiles.length > 50, `Expected to scan >50 production files, found ${prodFiles.length}`);

    const violations: string[] = [];
    for (const filePath of prodFiles) {
      const content = fs.readFileSync(filePath, 'utf8');
      if (UNOFFICIAL_OAUTH_IMPORT_RE.test(content)) {
        violations.push(path.relative(REPO_ROOT, filePath));
      }
    }
    assert.deepEqual(
      violations,
      [],
      `Unofficial third-party OAuth imports (libfx/chatgpt or libfx/grok) found in: ${violations.join(', ')}`,
    );
  });

  it('rejects unofficial codex/grok OAuth flows with structured 410 error while preserving official Google & API key auth', async () => {
    const manager = new ManagedOAuthSessionManager();
    const coordinator = new ManagedOAuthRefreshCoordinator();

    await assert.rejects(
      () => manager.start('codex', { mode: 'pkce' }),
      (err: unknown) => {
        assert.ok(err instanceof UnsupportedManagedOAuthError);
        assert.equal(err.code, UNSUPPORTED_UNOFFICIAL_OAUTH_ERROR_CODE);
        assert.equal(err.statusCode, 410);
        assert.match(err.recommendedPath, /codex app-server/i);
        return true;
      },
    );

    await assert.rejects(
      () => manager.start('grok', { mode: 'device' }),
      (err: unknown) => {
        assert.ok(err instanceof UnsupportedManagedOAuthError);
        assert.equal(err.code, UNSUPPORTED_UNOFFICIAL_OAUTH_ERROR_CODE);
        assert.equal(err.statusCode, 410);
        assert.match(err.recommendedPath, /official xAI API key/i);
        return true;
      },
    );

    await assert.rejects(
      () => coordinator.refresh('codex', { accessToken: 'tok', refreshToken: 'rt' }),
      UnsupportedManagedOAuthError,
    );

    // Official Google Gemini native builder and official API key probe remain intact
    const googleBuilt = buildLibfxAgentOptionsAndSignature({
      config: {
        providerId: 'gemini',
        model: 'gemini-3-flash-preview',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        effortMode: 'auto_fast',
        apiKey: 'AIza-official-key',
      },
      agentName: 'hi0-test',
      durability: memory(),
      tools: [],
      getLatestConfig: () => null,
      googleToolImages: new GoogleToolImageRegistry(),
      resolveGoogleRequestedModel: (m) => m,
      includeToolKeyInSignature: false,
      customProviderNamePrefix: 'hi0_',
    });
    assert.equal(googleBuilt.agentOptions.provider, 'google');

    const officialProbe = await probeProviderConnection({
      providerId: 'openai',
      apiKey: 'sk-official-test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5',
      verifyInference: false,
      fetchImpl: async () =>
        new Response(JSON.stringify({ data: [{ id: 'gpt-5' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    assert.equal(officialProbe.ok, true);
    assert.equal(GEMINI_LIVE_DEFAULT_MODEL, 'gemini-live-duplex-1');
  });

  it('has ZERO bare catch {} blocks remaining in gemini-live-transport.ts', () => {
    const transportSrcPath = path.join(
      REPO_ROOT,
      'packages',
      'hi0-managed-agent',
      'src',
      'live',
      'gemini-live-transport.ts',
    );
    const lines = fs.readFileSync(transportSrcPath, 'utf8').split('\n');
    const bareCatchLines: number[] = [];
    lines.forEach((line, idx) => {
      if (BARE_CATCH_RE.test(line)) {
        bareCatchLines.push(idx + 1);
      }
    });
    assert.deepEqual(
      bareCatchLines,
      [],
      `Found bare catch {} blocks in gemini-live-transport.ts at lines: ${bareCatchLines.join(', ')}`,
    );
  });

  it('surfaces WebSocket frame-parse, malformed tool-args, WebRTC send, and WebRTC switch errors instead of swallowing them', async () => {
    const secretApiKey = 'AIzaSyTestSecretKeyNeverLeak12345';
    const diagnostics: LiveTransportDiagnosticEvent[] = [];
    const audioEvents: ManagedDuplexAudioEvent[] = [];
    const wsHolder: { current: FakeLiveWebSocket | null } = { current: null };

    const wsTransport = new GeminiLiveTransport({
      resolveCredentials: () => ({ apiKey: secretApiKey }),
      onError: (ev) => diagnostics.push(ev),
      createWebSocket: () => {
        const sock = new FakeLiveWebSocket();
        wsHolder.current = sock;
        queueMicrotask(() => {
          sock.open();
          queueMicrotask(() => {
            sock.receiveRaw(
              JSON.stringify({
                event_type: 'interaction.created',
                interaction_id: 'int_diag_ws_1',
              }),
            );
          });
        });
        return sock;
      },
      workerBridge: {
        dispatchOrSteer: async () => ({
          accepted: true,
          sessionId: 'sess_diag',
          action: 'dispatched',
          status: 'running',
        }),
        stopWorker: async () => ({ stopped: true, sessionId: 'sess_diag', status: 'idle' }),
      },
    });
    wsTransport.subscribe((ev) => audioEvents.push(ev));

    await wsTransport.attach(
      { sessionId: 'sess_diag_ws' },
      () => ({ sessionId: 'sess_diag_ws', isRunning: false, recentMessages: [] }),
    );
    const activeWs = wsHolder.current;
    assert.ok(activeWs);

    // 1. Malformed upstream JSON frame must be surfaced via onError, counter, AND audio.error
    activeWs.receiveRaw('{invalid-json-frame');
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(wsTransport.getDiagnosticStats().byCategory.frame_parse_error, 1);
    assert.ok(
      diagnostics.some((d) => d.category === 'frame_parse_error' && d.context === 'ws_upstream_json_parse'),
      'Expected frame_parse_error diagnostic event',
    );
    assert.ok(
      audioEvents.some((e) => e.type === 'audio.error' && e.error.includes('ws_upstream_json_parse')),
      'Expected frame_parse_error to emit audio.error',
    );

    // 2. Malformed tool JSON arguments must be surfaced instead of silently dropped
    activeWs.receiveRaw(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'call_bad_args_1',
        name: 'get_live_stage_status',
        arguments: '{broken-tool-args',
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(wsTransport.getDiagnosticStats().byCategory.tool_args_parse_error, 1);
    assert.ok(
      diagnostics.some((d) => d.category === 'tool_args_parse_error'),
      'Expected tool_args_parse_error diagnostic event',
    );

    await wsTransport.detach();

    // 3. WebRTC DataChannel send failure + WebRTC switch failure must be surfaced and scrub API keys
    const rtcDiagnostics: LiveTransportDiagnosticEvent[] = [];
    const rtcAudioEvents: ManagedDuplexAudioEvent[] = [];
    let fetchAttempt = 0;

    const rtcTransport = new GeminiLiveTransport({
      model: 'gemini-live-duplex-1',
      resolveCredentials: () => ({ apiKey: secretApiKey }),
      onError: (ev) => rtcDiagnostics.push(ev),
      fetchImpl: async () => {
        fetchAttempt += 1;
        if (fetchAttempt === 1) {
          return new Response(JSON.stringify({ id: 'int_rtc_1' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`network fail with key=${secretApiKey}`);
      },
      workerBridge: {
        dispatchOrSteer: async () => ({
          accepted: true,
          sessionId: 'sess_rtc_diag',
          action: 'dispatched',
          status: 'running',
        }),
        stopWorker: async () => ({ stopped: true, sessionId: 'sess_rtc_diag', status: 'idle' }),
      },
    });
    rtcTransport.subscribe((ev) => rtcAudioEvents.push(ev));

    await rtcTransport.prepareWebRtcInteraction(
      { sessionId: 'sess_rtc_diag', voiceName: 'Aoede' },
      () => ({ sessionId: 'sess_rtc_diag', isRunning: false, recentMessages: [] }),
    );
    rtcTransport.attachWebRtcDataChannelBridge(() => {
      throw new Error(`datachannel send exploded for ${secretApiKey}`);
    });

    // Trigger WebRTC DataChannel send error through tool function_result delivery
    rtcTransport.handleExternalUpstreamEvent({
      event_type: 'function_call',
      call_id: 'call_rtc_send_err',
      name: 'get_current_time',
      arguments: '{}',
    });
    await new Promise((r) => setTimeout(r, 30));

    assert.ok(
      (rtcTransport.getDiagnosticStats().byCategory.webrtc_send_error ?? 0) >= 1,
      'Expected webrtc_send_error counter to increment',
    );
    const sendDiag = rtcDiagnostics.find((d) => d.category === 'webrtc_send_error');
    assert.ok(sendDiag, 'Expected webrtc_send_error diagnostic callback');
    assert.equal(sendDiag.message.includes(secretApiKey), false, 'API key must be scrubbed from diagnostics');

    // Re-attach working sender so switchVoice enters WebRTC swap path, then fail the swap fetch
    rtcTransport.attachWebRtcDataChannelBridge(() => true);
    const switched = await rtcTransport.switchVoice('Puck');
    assert.equal(switched, false);

    assert.equal(rtcTransport.getDiagnosticStats().byCategory.webrtc_switch_error, 1);
    const switchDiag = rtcDiagnostics.find((d) => d.category === 'webrtc_switch_error');
    assert.ok(switchDiag, 'Expected webrtc_switch_error diagnostic callback');
    assert.equal(switchDiag.message.includes(secretApiKey), false, 'API key must be scrubbed from switch diagnostics');
    assert.ok(
      rtcAudioEvents.some((e) => e.type === 'audio.error'),
      'Expected WebRTC switch error to surface audio.error',
    );

    await rtcTransport.detach();
  });
});

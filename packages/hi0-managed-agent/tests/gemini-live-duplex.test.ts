import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { after, describe, it } from 'node:test';
import type { Duplex } from 'node:stream';
import { SETTINGS_OPEN_TARGETS } from '@hi0/protocol';
import {
  applySubtitleStylePatch,
  buildBootstrapSystemInstruction,
  BOOTSTRAP_IDENTITY_TOOL,
  buildDeliverableMarkdownFilename,
  buildGroundedFallbackHi0UiDocument,
  buildHi0SystemSettingsParametersSchema,
  buildLiveVoiceSystemInstruction,
  buildRecallHistoryParametersSchema,
  buildRememberPreferenceParametersSchema,
  buildSynthesizeIntelligentUiParametersSchema,
  classifyNonRetryableLiveError,
  compileStreamingHi0Ui,
  composeIntelligentUiSynthesisInstructions,
  composeInteractiveHtmlAppInstructions,
  DEFAULT_LIVE_SUBTITLE_STYLE,
  disposeSmokeTestWorkerPool,
  extractInteractiveHtmlFromStream,
  extractRawHi0UiJsonFromStream,
  GEMINI_LIVE_DEFAULT_MODEL,
  GEMINI_LIVE_DUPLEX_DEFAULT_MODEL,
  GEMINI_LIVE_MAX_PRECONNECT_AUDIO_BYTES,
  GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES,
  GEMINI_LIVE_SILENCE_20MS_BASE64,
  GEMINI_LIVE_SILENCE_20MS_BYTES,
  GEMINI_LIVE_VAD_PRIME_40MS_BASE64,
  GEMINI_LIVE_VAD_PRIME_MS,
  GeminiLiveDuplexTransport,
  GeminiLiveTransport,
  LivePreconnectPool,
  inferIntelligentUiSynthesisMode,
  INTERACTIVE_HTML_APP_CSP,
  isNonRetryableCloseCode,
  isNonRetryableErrorMessage,
  ManagedDuplexSidecar,
  matchInstantLiveSystemReflex,
  normalizeLiveVisualOutputInput,
  normalizeExactHi0VoiceId,
  normalizeHi0SystemControlPatch,
  normalizeSubtitleStylePatch,
  resolveHi0VoiceSelection,
  sanitizeInteractiveHtmlApp,
  sanitizeLiveTranscriptText,
  smokeTestInteractiveHtmlApp,
  splitProgressiveOutputDeltas,
  warmSmokeTestWorkerPool,
  DEFAULT_HI0_LIVE_VOICE,
  HI0_LIVE_VOICE_CATALOG,
  LIVE_VOICE_SYSTEM_INSTRUCTION,
  type GeminiLiveToolCallTelemetry,
  type Hi0LiveVoiceDescriptor,
  type Hi0SystemControlPatch,
  type LiveSubtitleStylePatch,
  type LiveVisualOutputPayload,
  type ManagedDuplexAudioEvent,
  type ManagedLiveExecutionSnapshot,
} from '../src/index.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

interface MockWsPeer {
  readonly url: string;
  sendJson(payload: Record<string, unknown>, asBinary?: boolean): void;
  close(code?: number, reason?: string): void;
}

interface MockWsServer {
  readonly baseUrl: string;
  close(): Promise<void>;
}

function encodeServerWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  if (len < 126) {
    const header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
    return Buffer.concat([header, payload]);
  }
  if (len < 65_536) {
    const header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x80 | (opcode & 0x0f);
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([header, payload]);
}

async function startMockWsServer(
  onConnect: (
    peer: MockWsPeer,
    hooks: {
      onJson: (fn: (msg: Record<string, unknown>) => void) => void;
      onClose: (fn: () => void) => void;
    },
  ) => void,
): Promise<MockWsServer> {
  const sockets = new Set<Duplex>();
  const server = createServer((_req, res) => {
    res.writeHead(426);
    res.end('Upgrade Required');
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string') {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));

    const accept = createHash('sha1')
      .update(key + WS_GUID)
      .digest('base64');

    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n'),
    );

    const jsonListeners: Array<(msg: Record<string, unknown>) => void> = [];
    const closeListeners: Array<() => void> = [];
    let rxBuf = Buffer.alloc(0);
    let fragParts: Buffer[] = [];
    let fragOpcode = 0;

    const peer: MockWsPeer = {
      url: req.url ?? '/',
      sendJson(payload, asBinary = true) {
        if (socket.destroyed) return;
        const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
        socket.write(encodeServerWsFrame(asBinary ? 0x02 : 0x01, bytes));
      },
      close(code = 1000, reason = '') {
        if (socket.destroyed) return;
        const reasonBytes = Buffer.from(reason, 'utf8');
        const payload = Buffer.alloc(2 + reasonBytes.length);
        payload.writeUInt16BE(code, 0);
        reasonBytes.copy(payload, 2);
        socket.write(encodeServerWsFrame(0x08, payload));
        socket.end();
      },
    };

    onConnect(peer, {
      onJson: (fn) => jsonListeners.push(fn),
      onClose: (fn) => closeListeners.push(fn),
    });

    socket.on('data', (chunk: Buffer) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      while (rxBuf.length >= 2) {
        const first = rxBuf[0]!;
        const second = rxBuf[1]!;
        const fin = (first & 0x80) !== 0;
        const opcode = first & 0x0f;
        const masked = (second & 0x80) !== 0;
        let payloadLen = second & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (rxBuf.length < 4) return;
          payloadLen = rxBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (rxBuf.length < 10) return;
          payloadLen = Number(rxBuf.readBigUInt64BE(2));
          offset = 10;
        }

        const maskBytes = masked ? 4 : 0;
        if (rxBuf.length < offset + maskBytes + payloadLen) {
          return;
        }

        let payload = rxBuf.subarray(offset + maskBytes, offset + maskBytes + payloadLen);
        if (masked) {
          const mask = rxBuf.subarray(offset, offset + 4);
          const unmasked = Buffer.alloc(payloadLen);
          for (let i = 0; i < payloadLen; i += 1) {
            unmasked[i] = payload[i]! ^ mask[i % 4]!;
          }
          payload = unmasked;
        }

        rxBuf = rxBuf.subarray(offset + maskBytes + payloadLen);

        if (opcode === 0x08) {
          for (const fn of closeListeners) fn();
          socket.end();
          return;
        }
        if (opcode === 0x09) {
          socket.write(encodeServerWsFrame(0x0a, payload));
          continue;
        }
        if (opcode === 0x01 || opcode === 0x02) {
          if (!fin) {
            fragOpcode = opcode;
            fragParts = [Buffer.from(payload)];
            continue;
          }
          try {
            const parsed = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
            for (const fn of jsonListeners) fn(parsed);
          } catch {
            // Ignore non-JSON test frames
          }
        } else if (opcode === 0x00 && fragOpcode !== 0) {
          fragParts.push(Buffer.from(payload));
          if (fin) {
            const fullPayload = Buffer.concat(fragParts);
            fragParts = [];
            fragOpcode = 0;
            try {
              const parsed = JSON.parse(fullPayload.toString('utf8')) as Record<string, unknown>;
              for (const fn of jsonListeners) fn(parsed);
            } catch {
              // Ignore non-JSON test frames
            }
          }
        }
      }
    });

    socket.on('close', () => {
      for (const fn of closeListeners) fn();
    });
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const port = (server.address() as AddressInfo).port;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1beta`,
    async close() {
      for (const sock of sockets) {
        (sock as Socket).destroy();
      }
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2_500,
  label = 'condition',
): Promise<void> {
  const started = Date.now();
  return new Promise((resolveWait, rejectWait) => {
    const tick = () => {
      if (predicate()) {
        resolveWait();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        rejectWait(new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`));
        return;
      }
      setTimeout(tick, 15);
    };
    tick();
  });
}

describe('GeminiLiveDuplexTransport (Pure gemini-live-duplex-1 Interactions Live)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  after(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('runs primary gemini-live-duplex-1 over /v1beta/interactions/live with silence keepalive, 1 FPS JPEG vision, async <50ms worker dispatch, transcripts, 24kHz audio, and barge-in', async () => {
    const receivedWireMessages: Array<{ url: string; msg: Record<string, unknown> }> = [];
    const peers: MockWsPeer[] = [];

    const mockServer = await startMockWsServer((peer, hooks) => {
      peers.push(peer);
      hooks.onJson((msg) => {
        receivedWireMessages.push({ url: peer.url, msg });
        if (msg.event_type === 'interaction.create') {
          peer.sendJson(
            {
              interaction_id: 'v1_live_test_001',
              event_type: 'interaction.created',
            },
            true,
          );
        }
      });
    });
    cleanups.push(() => mockServer.close());

    let backgroundWorkerResolve!: () => void;
    let backgroundWorkerRunning = false;
    let dispatchedInstruction = '';
    let stopCalled = false;
    const toolTelemetries: GeminiLiveToolCallTelemetry[] = [];

    const transport = new GeminiLiveDuplexTransport({
      model: 'gemini-live-duplex-1',
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeTestLiveDuplexKey_001',
        baseUrl: mockServer.baseUrl,
      }),
      silenceThresholdMs: 70,
      keepaliveCheckIntervalMs: 25,
      minVideoIntervalMs: 100,
      onToolCall: (t) => toolTelemetries.push(t),
      workerBridge: {
        openUrlOrApp: async ({ url, app }) => ({
          ok: true,
          elapsedMs: 18,
          ...(url ? { url, pageTitle: 'Hacker News', topHeadlinesOrTextPreview: ['Show HN: Hi0 Reflex'] } : {}),
          ...(app ? { app } : {}),
        }),
        browserAction: async ({ action, direction }) => ({
          ok: true,
          action,
          ...(direction ? { direction } : {}),
          elapsedMs: 11,
        }),
        desktopInput: async ({ action, key, x, y }) => ({
          ok: true,
          action,
          ...(key ? { key } : {}),
          ...(x !== undefined ? { x } : {}),
          ...(y !== undefined ? { y } : {}),
          elapsedMs: 7,
        }),
        dispatchOrSteer: async ({ sessionId, instruction }) => {
          dispatchedInstruction = instruction;
          const action = backgroundWorkerRunning ? 'steered' : 'dispatched';
          backgroundWorkerRunning = true;
          // Simulate long-running background container job WITHOUT blocking the return!
          void new Promise<void>((r) => {
            backgroundWorkerResolve = r;
          }).then(() => {
            backgroundWorkerRunning = false;
          });
          return {
            accepted: true,
            sessionId,
            action,
            status: 'running',
          };
        },
        stopWorker: async (sessionId) => {
          stopCalled = true;
          backgroundWorkerRunning = false;
          backgroundWorkerResolve?.();
          return {
            stopped: true,
            sessionId,
            status: 'cancelled',
          };
        },
        getStageExtras: () => ({
          openWindows: [{ appId: 'chromium', title: 'Hi0 Stage Dashboard', active: true }],
          recentOutputs: [{ path: 'report.pdf', name: 'report.pdf' }],
        }),
      },
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    const snapshot: ManagedLiveExecutionSnapshot = {
      sessionId: 'msess_voice_01',
      sessionTitle: '打把 2048试试',
      isRunning: false,
      recentMessages: [
        {
          id: 'm_stale_1',
          sessionId: 'msess_voice_01',
          role: 'assistant',
          text: '已经打开 2048 网页了...现在开始自动打这一局 2048！',
          createdAt: Date.now() - 86_400_000,
        },
      ],
      activeTurn: null,
    };

    await transport.attach({ sessionId: 'msess_voice_01' }, () => ({
      ...snapshot,
      isRunning: backgroundWorkerRunning,
    }));

    assert.equal(transport.connected, true);
    assert.equal(transport.protocolMode, 'interactions_live');
    assert.equal(transport.modelId, GEMINI_LIVE_DUPLEX_DEFAULT_MODEL);
    assert.equal(transport.currentInteractionId, 'v1_live_test_001');
    assert.equal(events[0]?.type, 'audio.ready');

    // Verify wire URL and `interaction.create` structure + pure Duplex 1 invariants
    const createWire = receivedWireMessages[0]!;
    assert.match(createWire.url, /^\/v1beta\/interactions\/live\?key=/);
    assert.equal(createWire.msg.event_type, 'interaction.create');
    assert.equal(createWire.msg.model, 'gemini-live-duplex-1');
    assert.equal(createWire.msg.store, false);
    assert.deepEqual(createWire.msg.generation_config, {
      thinking_level: 'medium',
    });
    const sysInst = String(createWire.msg.system_instruction ?? '');
    assert.equal(
      /per turn/i.test(sysInst),
      false,
      'system_instruction must never use walkie-talkie "per turn" phrasing on full-duplex timeline',
    );
    assert.equal(
      /\bRULE:/i.test(sysInst),
      false,
      'system_instruction must stay lean with zero bloated uppercase RULE: prompt banners',
    );
    assert.ok(
      sysInst.length < 1400,
      `Expected concise system_instruction (<1400 chars), got ${sysInst.length} chars`,
    );
    assert.ok(
      sysInst.includes('real-time full-duplex co-pilot') &&
        sysInst.includes('Ground every factual claim in tool results'),
      'system_instruction must stay proactive, full-duplex, and grounded in tool results',
    );
    assert.ok(
      sysInst.includes('Model backchannel frequency: LOW'),
      'Duplex 1 system_instruction must include Google verbatim backchannel tuning block',
    );
    assert.ok(sysInst.includes('worker_running: false'));
    assert.ok(sysInst.includes('open_windows_count: 1'));
    assert.equal(
      sysInst.includes('<recent_conversation>'),
      false,
      'system_instruction must NEVER inject stale <recent_conversation>',
    );
    assert.equal(
      sysInst.includes('2048'),
      false,
      'system_instruction must NEVER inject stale session title or prior 2048 messages',
    );
    const wireTools = createWire.msg.tools as Array<{
      type: string;
      name: string;
      parameters?: { properties?: Record<string, { description?: string }> };
    }>;
    assert.ok(Array.isArray(wireTools));
    assert.ok(wireTools.some((t) => t.type === 'function' && t.name === 'open_url_or_app'));
    assert.ok(wireTools.some((t) => t.type === 'function' && t.name === 'browser_action'));
    assert.ok(wireTools.some((t) => t.type === 'function' && t.name === 'desktop_input'));
    assert.ok(wireTools.some((t) => t.type === 'function' && t.name === 'get_current_time'));
    assert.ok(wireTools.some((t) => t.type === 'function' && t.name === 'get_live_stage_status'));
    assert.ok(wireTools.some((t) => t.type === 'function' && t.name === 'dispatch_or_steer_worker'));
    assert.ok(wireTools.some((t) => t.type === 'function' && t.name === 'stop_active_worker'));
    assert.match(
      sysInst,
      /local_time:\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\s+\(/,
      'system_instruction must include current local date, time, weekday, and timezone',
    );
    assert.ok(
      sysInst.includes('spoken language'),
      'system_instruction must match the user spoken language concisely without rule bloat',
    );
    const dispatchToolSpec = wireTools.find((t) => t.name === 'dispatch_or_steer_worker')!;
    assert.ok(
      String(dispatchToolSpec.parameters?.properties?.instruction?.description ?? '').includes(
        'VERBATIM',
      ),
      'dispatch_or_steer_worker instruction schema must enforce verbatim spoken language preservation',
    );

    // 1. Send real 16kHz PCM audio input chunk
    const sampleChunk = Buffer.alloc(640, 7);
    transport.sendAudioFrame({
      pcm16: sampleChunk,
      sampleRateHz: 16_000,
      channels: 1,
      timestamp: Date.now(),
    });

    await waitForCondition(
      () =>
        receivedWireMessages.some(
          (m) =>
            m.msg.event_type === 'input.audio.append' &&
            m.msg.data === sampleChunk.toString('base64'),
        ),
      1_500,
      'client PCM audio append',
    );

    // 2. Stop sending audio and verify automatic 20ms zero-PCM silence keepalive fires
    await waitForCondition(
      () =>
        receivedWireMessages.some(
          (m) =>
            m.msg.event_type === 'input.audio.append' &&
            m.msg.data === GEMINI_LIVE_SILENCE_20MS_BASE64,
        ),
      1_500,
      '20ms zero-PCM silence keepalive frame',
    );
    assert.equal(
      Buffer.from(GEMINI_LIVE_SILENCE_20MS_BASE64, 'base64').length,
      GEMINI_LIVE_SILENCE_20MS_BYTES,
    );

    // 3. Verify 1 FPS Stage Vision (`input.video.append` < 44 KiB accepted, > 44 KiB rejected)
    const validJpegBase64 = Buffer.alloc(1_024, 0xff).toString('base64');
    const oversizedJpegBase64 = Buffer.alloc(GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES + 512, 0xaa).toString(
      'base64',
    );
    assert.equal(
      transport.sendVideoFrame({ mimeType: 'image/jpeg', data: oversizedJpegBase64 }),
      false,
    );
    assert.equal(
      transport.sendVideoFrame({ mimeType: 'image/jpeg', data: validJpegBase64 }),
      true,
    );
    // Immediate back-to-back frame within throttle interval is skipped unless forced
    assert.equal(
      transport.sendVideoFrame({ mimeType: 'image/jpeg', data: validJpegBase64 }),
      false,
    );

    await waitForCondition(
      () =>
        receivedWireMessages.some(
          (m) =>
            m.msg.event_type === 'input.video.append' &&
            m.msg.mime_type === 'image/jpeg' &&
            m.msg.data === validJpegBase64,
        ),
      1_500,
      'input.video.append 1 FPS frame',
    );

    // 4. Server streams user ASR + model rolling captions + 24kHz audio + async function_call
    const activePeer = peers[0]!;
    activePeer.sendJson({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_u_1',
      source: 'user',
    });
    activePeer.sendJson({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_u_1',
      text: 'Build a revenue chart in Python',
    });
    activePeer.sendJson({
      event_type: 'output.transcript.stop',
      transcript_id: 'tr_u_1',
    });

    const dispatchSentAt = Date.now();
    activePeer.sendJson({
      event_type: 'function_call',
      call_id: 'fc_dispatch_01',
      name: 'dispatch_or_steer_worker',
      arguments: {
        instruction: 'Generate a Q4 revenue chart in /workspace/revenue.png using matplotlib.',
      },
    });

    // Immediately stream 24kHz model speech audio while background worker is still running
    const outPcm24k = Buffer.alloc(1_920, 3).toString('base64');
    activePeer.sendJson({
      event_type: 'output.audio.start',
      stream_id: 'out_0',
      mime_type: 'audio/pcm;rate=24000',
    });
    activePeer.sendJson({
      event_type: 'output.audio.append',
      stream_id: 'out_0',
      data: outPcm24k,
    });
    activePeer.sendJson({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_m_1',
      source: 'model',
    });
    activePeer.sendJson({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_m_1',
      text: 'On it — rendering your Q4 chart in the background.',
    });

    await waitForCondition(
      () =>
        receivedWireMessages.some(
          (m) =>
            m.msg.event_type === 'function_result' && m.msg.call_id === 'fc_dispatch_01',
        ),
      1_500,
      'async dispatch_or_steer_worker function_result',
    );
    const dispatchRoundTripMs = Date.now() - dispatchSentAt;
    assert.equal(dispatchedInstruction.includes('revenue.png'), true);
    assert.equal(backgroundWorkerRunning, true);
    const completedDispatchTelemetry = toolTelemetries.find(
      (t) => t.callId === 'fc_dispatch_01' && t.status === 'completed',
    );
    assert.ok(completedDispatchTelemetry);
    assert.ok(
      (completedDispatchTelemetry.durationMs ?? dispatchRoundTripMs) < 50,
      `Expected async worker dispatch handler < 50ms, got ${completedDispatchTelemetry.durationMs}ms`,
    );

    const fnResultMsg = receivedWireMessages.find(
      (m) => m.msg.event_type === 'function_result' && m.msg.call_id === 'fc_dispatch_01',
    )!.msg;
    const parsedFnResult = JSON.parse(String(fnResultMsg.result)) as Record<string, unknown>;
    assert.equal(parsedFnResult.accepted, true);
    assert.equal(parsedFnResult.action, 'dispatched');
    assert.equal(parsedFnResult.status, 'running');
    assert.equal(parsedFnResult.openWindowsCount, 1);
    assert.equal(
      'note' in parsedFnResult,
      false,
      'function_result must never inject English imperative note prose that hijacks spoken language',
    );

    // 4b. Verify millisecond fast-reflex tools (`open_url_or_app`, `browser_action`, `desktop_input`)
    activePeer.sendJson({
      event_type: 'function_call',
      call_id: 'fc_reflex_open_01',
      name: 'open_url_or_app',
      arguments: { url: 'https://news.ycombinator.com' },
    });
    activePeer.sendJson({
      event_type: 'function_call',
      call_id: 'fc_reflex_scroll_01',
      name: 'browser_action',
      arguments: { action: 'scroll', direction: 'down' },
    });
    activePeer.sendJson({
      event_type: 'function_call',
      call_id: 'fc_reflex_key_01',
      name: 'desktop_input',
      arguments: { action: 'key', key: 'ArrowDown' },
    });
    await waitForCondition(
      () =>
        receivedWireMessages.some(
          (m) => m.msg.event_type === 'function_result' && m.msg.call_id === 'fc_reflex_open_01',
        ) &&
        receivedWireMessages.some(
          (m) => m.msg.event_type === 'function_result' && m.msg.call_id === 'fc_reflex_scroll_01',
        ) &&
        receivedWireMessages.some(
          (m) => m.msg.event_type === 'function_result' && m.msg.call_id === 'fc_reflex_key_01',
        ),
      1_500,
      'fast-reflex function_result roundtrips',
    );
    const openReflexRes = JSON.parse(
      String(
        receivedWireMessages.find(
          (m) => m.msg.event_type === 'function_result' && m.msg.call_id === 'fc_reflex_open_01',
        )!.msg.result,
      ),
    ) as Record<string, unknown>;
    assert.equal(openReflexRes.ok, true);
    assert.equal(openReflexRes.pageTitle, 'Hacker News');
    assert.equal('note' in openReflexRes, false);

    // Query `get_current_time` (zero-latency local clock)
    activePeer.sendJson({
      event_type: 'function_call',
      call_id: 'fc_time_01',
      name: 'get_current_time',
      arguments: {},
    });
    await waitForCondition(
      () =>
        receivedWireMessages.some(
          (m) => m.msg.event_type === 'function_result' && m.msg.call_id === 'fc_time_01',
        ),
      1_500,
      'get_current_time function_result',
    );
    const timeResultMsg = receivedWireMessages.find(
      (m) => m.msg.event_type === 'function_result' && m.msg.call_id === 'fc_time_01',
    )!.msg;
    const parsedTimeResult = JSON.parse(String(timeResultMsg.result)) as {
      ok: boolean;
      date: string;
      time: string;
      weekday: string;
      timezone: string;
      utcOffset: string;
      formatted: string;
    };
    assert.equal(parsedTimeResult.ok, true);
    assert.match(parsedTimeResult.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(parsedTimeResult.time, /^\d{2}:\d{2}:\d{2}$/);
    assert.ok(parsedTimeResult.weekday.length > 0);
    assert.ok(parsedTimeResult.timezone.length > 0);
    assert.match(parsedTimeResult.utcOffset, /^UTC[+-]\d{2}:\d{2}$/);
    assert.ok(parsedTimeResult.formatted.includes(parsedTimeResult.date));

    // Push worker milestone & query `get_live_stage_status`
    transport.pushWorkerMilestone({
      kind: 'turn.completed',
      sessionId: 'msess_voice_01',
      summary: 'Saved /workspace/revenue.png',
      timestamp: Date.now(),
    });

    activePeer.sendJson({
      event_type: 'function_call',
      call_id: 'fc_status_01',
      name: 'get_live_stage_status',
      arguments: {},
    });

    await waitForCondition(
      () =>
        receivedWireMessages.some(
          (m) => m.msg.event_type === 'function_result' && m.msg.call_id === 'fc_status_01',
        ),
      1_500,
      'get_live_stage_status function_result',
    );
    const statusResultMsg = receivedWireMessages.find(
      (m) => m.msg.event_type === 'function_result' && m.msg.call_id === 'fc_status_01',
    )!.msg;
    const parsedStatusResult = JSON.parse(String(statusResultMsg.result)) as {
      currentTime?: { date: string; time: string; timezone: string; formatted: string };
      workerRunning: boolean;
      openWindows: Array<{ title: string }>;
      openWindowsCount: number;
      recentMilestones: Array<{ summary: string }>;
      snapshot: string;
    };
    assert.match(parsedStatusResult.currentTime?.date ?? '', /^\d{4}-\d{2}-\d{2}$/);
    assert.match(parsedStatusResult.currentTime?.time ?? '', /^\d{2}:\d{2}:\d{2}$/);
    assert.equal(parsedStatusResult.workerRunning, true);
    assert.equal(parsedStatusResult.openWindowsCount, 1);
    assert.equal(parsedStatusResult.openWindows[0]?.title, 'Hi0 Stage Dashboard');
    assert.equal(parsedStatusResult.recentMilestones[0]?.summary, 'Saved /workspace/revenue.png');
    assert.equal(
      parsedStatusResult.snapshot.includes('2048'),
      false,
      'get_live_stage_status snapshot must not leak stale prior conversation text',
    );

    // 5. Verify `stop_active_worker` tool call
    activePeer.sendJson({
      event_type: 'function_call',
      call_id: 'fc_stop_01',
      name: 'stop_active_worker',
      arguments: {},
    });
    await waitForCondition(
      () =>
        receivedWireMessages.some(
          (m) => m.msg.event_type === 'function_result' && m.msg.call_id === 'fc_stop_01',
        ),
      1_500,
      'stop_active_worker function_result',
    );
    assert.equal(stopCalled, true);

    // 6. Verify `output.interrupted` instant barge-in event
    activePeer.sendJson({
      event_type: 'output.interrupted',
    });

    await waitForCondition(
      () => events.some((e) => e.type === 'audio.barge_in'),
      1_500,
      'audio.barge_in event',
    );

    assert.ok(
      events.some(
        (e) =>
          e.type === 'audio.output' &&
          e.frame.sampleRateHz === 24_000 &&
          e.frame.pcm16 === outPcm24k,
      ),
    );
    assert.ok(
      events.some(
        (e) =>
          e.type === 'audio.transcript.input' &&
          e.text.includes('Build a revenue chart') &&
          e.final === true,
      ),
    );
    assert.ok(
      events.some(
        (e) =>
          e.type === 'audio.transcript.output' && e.delta.includes('rendering your Q4 chart'),
      ),
    );

    // 7. Verify `interaction.requires_reconnection` seamless reconnect
    activePeer.sendJson({
      event_type: 'interaction.requires_reconnection',
    });
    await waitForCondition(
      () => peers.length >= 2 && transport.connected,
      1_500,
      'seamless reconnection',
    );
    assert.equal(transport.connected, true);

    await transport.detach();
    assert.equal(transport.connected, false);
  });

  it('seeds recent main-session conversation silently via create-time input_mode="silent", sends interaction.complete on detach, never falls back to Bidi, and scrubs API keys on failure', async () => {
    const wireMessages: Array<{ url: string; msg: Record<string, unknown> }> = [];
    const mockServer = await startMockWsServer((peer, hooks) => {
      hooks.onJson((msg) => {
        wireMessages.push({ url: peer.url, msg });
        if (msg.event_type === 'interaction.create') {
          peer.sendJson({
            event_type: 'interaction.created',
            interaction_id: 'v1_duplex_seed_01',
          });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      model: 'gemini-live-duplex-1',
      resolveCredentials: () => ({
        apiKey: 'AIzaSySecretKeyNeverLeak_999',
        baseUrl: mockServer.baseUrl,
      }),
      workerBridge: {
        dispatchOrSteer: async ({ sessionId }) => ({
          accepted: true,
          sessionId,
          action: 'dispatched',
          status: 'running',
        }),
        stopWorker: async (sessionId) => ({
          stopped: true,
          sessionId,
          status: 'cancelled',
        }),
        getStageExtras: () => ({
          openWindows: [],
          recentConversationTurns: [
            { role: 'user', text: '帮我做个暗夜幸存者小游戏' },
            { role: 'model', text: '好，已经在新空间帮你开工了。' },
          ],
        }),
      },
    });
    cleanups.push(() => transport.detach());

    await transport.attach({ sessionId: 'msess_seed_01', voiceName: 'Aoede' }, () => ({
      sessionId: 'msess_seed_01',
      isRunning: false,
      recentMessages: [],
    }));

    assert.equal(transport.connected, true);
    assert.equal(transport.protocolMode, 'interactions_live');
    assert.equal(transport.modelId, GEMINI_LIVE_DUPLEX_DEFAULT_MODEL);
    const createMsg = wireMessages.find((m) => m.msg.event_type === 'interaction.create')?.msg;
    assert.ok(createMsg);
    assert.equal(createMsg.input_mode, 'silent');
    const seededInput = createMsg.input as Array<{
      type: string;
      content: Array<{ type: string; text: string }>;
    }>;
    assert.equal(seededInput.length, 2);
    assert.equal(seededInput[0]?.type, 'user_input');
    assert.equal(
      seededInput.some((item) => item.type === 'model_output'),
      false,
      'Archived silent history must never emit raw model_output turns that lock the voice language prior',
    );
    assert.match(seededInput[0]?.content[0]?.text ?? '', /User: 帮我做个暗夜幸存者小游戏/);
    assert.match(seededInput[0]?.content[0]?.text ?? '', /Assistant: 好，已经在新空间帮你开工了。/);
    assert.equal(seededInput[1]?.type, 'user_input');
    assert.match(
      seededInput[1]?.content[0]?.text ?? '',
      /0 open windows \(empty desktop\).*Hello\?.*reply strictly in English/i,
    );

    await transport.detach();
    await waitForCondition(
      () => wireMessages.some((m) => m.msg.event_type === 'interaction.complete'),
      1_000,
      'interaction.complete sent on clean WS detach',
    );

    // Zero Bidi fallback & zero raw API key leakage when Duplex 1 rejects
    const secretKey = 'AIzaSyTopSecretMustBeScrubbed123456';
    const seenUrls: string[] = [];
    const rejectServer = await startMockWsServer((peer) => {
      seenUrls.push(peer.url);
      peer.close(1008, `Rejected key ${secretKey}`);
    });
    cleanups.push(() => rejectServer.close());

    const failEvents: ManagedDuplexAudioEvent[] = [];
    const failingTransport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: secretKey,
        baseUrl: rejectServer.baseUrl,
      }),
    });
    failingTransport.subscribe((e) => failEvents.push(e));

    await assert.rejects(
      () =>
        failingTransport.attach({ sessionId: 'msess_fail' }, () => ({
          sessionId: 'msess_fail',
          isRunning: false,
          recentMessages: [],
        })),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.equal(msg.includes(secretKey), false, 'Error must never expose raw API key');
        return true;
      },
    );
    assert.equal(seenUrls.length, 1, 'Must never fall back to BidiGenerateContent');
    assert.equal(seenUrls[0]?.includes('BidiGenerateContent'), false);
    for (const ev of failEvents) {
      assert.equal(JSON.stringify(ev).includes(secretKey), false);
    }
  });

  it(
    'performs a non-destructive live handshake against Google AI Studio when GEMINI_API_KEY is set',
    { skip: !process.env.GEMINI_API_KEY?.trim() },
    async () => {
      const apiKey = process.env.GEMINI_API_KEY!.trim();
      const transport = new GeminiLiveDuplexTransport({
        resolveCredentials: () => ({ apiKey }),
      });
      cleanups.push(() => transport.detach());

      await transport.attach({ sessionId: 'msess_live_ping' }, () => ({
        sessionId: 'msess_live_ping',
        isRunning: false,
        recentMessages: [],
      }));
      assert.equal(transport.connected, true);
      await transport.detach();
      assert.equal(transport.connected, false);
    },
  );

  it('keeps system prompts and tool schemas concise with zero single-scenario website/game anchors and supports multi-URL open_url_or_app', async () => {
    const { composeManagedAgentInstructions } = await import('../src/prompts.js');
    const managedPrompt = composeManagedAgentInstructions({
      workspaceRoot: '/workspace',
      containerOnline: true,
    });

    // Capture the live wire setup payload sent to Gemini Interactions Live
    let createdMsg: Record<string, unknown> | null = null;
    const capturedOpenInputs: Array<Record<string, unknown>> = [];
    const mockServer = await startMockWsServer((peer, hooks) => {
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          createdMsg = msg;
          peer.sendJson({ interaction_id: 'v1_prompt_audit', event_type: 'interaction.created' });
          peer.sendJson({
            event_type: 'function_call',
            call_id: 'fc_multi_1',
            name: 'open_url_or_app',
            arguments: {
              urls: ['https://example.com/ai-report', 'https://example.org/model-hub'],
              replaceActive: false,
            },
          });
          peer.sendJson({
            event_type: 'function_call',
            call_id: 'fc_search_2',
            name: 'open_url_or_app',
            arguments: {
              query: 'Wayland color management HDR protocol',
              queries: ['Wayland color management HDR protocol', 'Niri scrollable tiling release'],
            },
          });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyPromptAuditKey_001',
        baseUrl: mockServer.baseUrl,
      }),
      workerBridge: {
        openUrlOrApp: async (input) => {
          capturedOpenInputs.push(input as unknown as Record<string, unknown>);
          return { ok: true, mode: 'multi_source_parallel', tabCount: 2 };
        },
        dispatchOrSteer: async ({ sessionId }) => ({
          accepted: true,
          sessionId,
          action: 'dispatched',
          status: 'running',
        }),
        stopWorker: async (sessionId) => ({ stopped: true, sessionId, status: 'cancelled' }),
      },
    });
    cleanups.push(() => transport.detach());

    await transport.attach({ sessionId: 'msess_audit' }, () => ({
      sessionId: 'msess_audit',
      isRunning: false,
      recentMessages: [],
    }));

    const deadline = Date.now() + 1_500;
    while (capturedOpenInputs.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.ok(createdMsg, 'interaction.create payload must be sent');
    const wireText = `${JSON.stringify(createdMsg)}\n${managedPrompt}`;
    const forbiddenAnchors = [
      /news\.ycombinator\.com/i,
      /hacker\s*news/i,
      /play2048/i,
      /\b2048\b/,
      /点新游戏/,
      /这边滑不动/,
      /Start New Game,\s*Cancel/i,
      /tile-sliding puzzle/i,
      /daily[-\s]?briefing/i,
      /news[-\s]?digest/i,
      /日报/,
    ];
    for (const anchor of forbiddenAnchors) {
      assert.doesNotMatch(
        wireText,
        anchor,
        `System instructions and tool schemas must contain zero single-scenario anchor ${anchor}`,
      );
    }
    assert.ok(managedPrompt.length < 1_600, `managedPrompt must stay minimal (<1600 chars), got ${managedPrompt.length}`);
    assert.match(managedPrompt, /resourcefully/);
    assert.equal(capturedOpenInputs.length, 2);
    assert.deepEqual(capturedOpenInputs[0]?.urls, [
      'https://example.com/ai-report',
      'https://example.org/model-hub',
    ]);
    assert.equal(capturedOpenInputs[0]?.replaceActive, false);
    assert.equal(capturedOpenInputs[1]?.query, 'Wayland color management HDR protocol');
    assert.deepEqual(capturedOpenInputs[1]?.queries, [
      'Wayland color management HDR protocol',
      'Niri scrollable tiling release',
    ]);

    await transport.detach();
  });

  it('supports general-purpose render_live_output (Markdown + any hi0-ui Intelligent UI spec + progressive chunking + empty-input validation)', async () => {
    // 1. Rejects empty / malformed inputs cleanly
    assert.equal(normalizeLiveVisualOutputInput(null), null);
    assert.equal(normalizeLiveVisualOutputInput({}), null);
    assert.equal(normalizeLiveVisualOutputInput({ title: 'Title Only Without Body' }), null);
    assert.equal(normalizeLiveVisualOutputInput({ markdown: '   ' }), null);

    // 2. General Markdown + general hi0-ui object document combines into clean single deliverable
    const combined = normalizeLiveVisualOutputInput({
      title: 'GPU Cluster Sizing & Cost Matrix',
      markdown: '### Key Findings\n- Compare **FP8** throughput vs memory bandwidth across [Benchmarks](https://example.org/benchmarks).',
      ui: {
        type: 'card',
        title: 'Cluster Estimator',
        children: [
          {
            type: 'row',
            children: [
              { type: 'metric', label: 'Nodes', value: '8', delta: '+2', trend: 'up' },
              { type: 'metric', label: 'VRAM', value: '640 GB' },
            ],
          },
          {
            type: 'table',
            columns: ['Config', 'Throughput', 'Cost/hr'],
            rows: [
              ['8x H200', '31.6 PFLOPS', '$26.40'],
              ['8x B200', '72.0 PFLOPS', '$38.00'],
            ],
          },
          {
            type: 'action-button',
            label: 'Inspect Benchmark Source',
            action: { type: 'open_url', url: 'https://example.org/benchmarks' },
          },
        ],
      },
      mode: 'append',
      saveToOutputs: true,
    });
    assert.ok(combined);
    assert.equal(combined.mode, 'replace');
    assert.equal(combined.saveToOutputs, true);
    assert.equal(combined.title, 'GPU Cluster Sizing & Cost Matrix');
    assert.match(combined.markdown, /```hi0-ui\n/);
    assert.match(combined.markdown, /"type": "table"/);

    // Follow-up with `mode: 'append'` merges cleanly onto previous output while keeping its id & title
    const appended = normalizeLiveVisualOutputInput(
      {
        markdown: '### Addendum\n- FP4 quantization halves memory footprint.',
        mode: 'append',
      },
      combined,
    );
    assert.ok(appended);
    assert.equal(appended.mode, 'append');
    assert.equal(appended.id, combined.id);
    assert.equal(appended.title, 'GPU Cluster Sizing & Cost Matrix');
    assert.match(appended.markdown, /Key Findings/);
    assert.match(appended.markdown, /FP4 quantization/);

    // Does not double-wrap if markdown already contains ```hi0-ui
    const preFenced = normalizeLiveVisualOutputInput({
      markdown: 'Intro\n\n```hi0-ui\n{"type":"metric","label":"Latency","value":"18ms"}\n```',
      ui: { type: 'metric', label: 'Latency', value: '18ms' },
    });
    assert.ok(preFenced);
    assert.equal((preFenced.markdown.match(/```hi0-ui/g) ?? []).length, 1);

    // Progressive chunk splitter preserves exact original string on concatenation
    const deltas = splitProgressiveOutputDeltas(combined.markdown, 64);
    assert.ok(deltas.length >= 4);
    assert.equal(deltas.join(''), combined.markdown);

    // Filename generator produces safe `.md` filenames across Latin & CJK titles
    const fname = buildDeliverableMarkdownFilename('架构对比 / Wayland vs X11!', 1_766_200_000_000);
    assert.match(fname, /^\d{4}-\d{2}-\d{2}-架构对比-wayland-vs-x11\.md$/);
    assert.equal(fname.includes('/'), false);

    // 3. Verify live wire `render_live_output` tool call dispatches through `workerBridge.renderLiveOutput`
    const renderedPayloads: LiveVisualOutputPayload[] = [];
    const wireFrames: Record<string, unknown>[] = [];
    const mockServer = await startMockWsServer((peer, hooks) => {
      hooks.onJson((msg) => {
        wireFrames.push(msg);
        if (msg.event_type === 'interaction.create') {
          peer.sendJson({ interaction_id: 'v1_render_out', event_type: 'interaction.created' });
          peer.sendJson({
            event_type: 'function_call',
            call_id: 'fc_render_out_1',
            name: 'render_live_output',
            arguments: {
              title: 'Interactive Amortization Explorer',
              markdown: '- Monthly schedule ready.',
              ui: {
                type: 'card',
                title: 'Loan Parameters',
                children: [
                  { type: 'slider', id: 'rate', label: 'APR (%)', min: 1, max: 12, step: 0.25, defaultValue: 4.5 },
                  { type: 'checklist', id: 'steps', items: [{ id: 's1', label: 'Verify escrow', checked: true }] },
                ],
              },
              saveToOutputs: true,
            },
          });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyRenderLiveOutTest_01',
        baseUrl: mockServer.baseUrl,
      }),
      workerBridge: {
        renderLiveOutput: async ({ output }) => {
          renderedPayloads.push(output);
          return {
            ok: true,
            rendered: true,
            outputId: 'lout_test_1',
            savedOutputPath: 'out/interactive-amortization-explorer.md',
          };
        },
        dispatchOrSteer: async ({ sessionId }) => ({
          accepted: true,
          sessionId,
          action: 'dispatched',
          status: 'running',
        }),
        stopWorker: async (sessionId) => ({ stopped: true, sessionId, status: 'cancelled' }),
      },
    });
    cleanups.push(() => transport.detach());

    await transport.attach({ sessionId: 'msess_render_out' }, () => ({
      sessionId: 'msess_render_out',
      isRunning: false,
      recentMessages: [],
    }));

    await waitForCondition(
      () =>
        wireFrames.some(
          (m) => m.event_type === 'function_result' && m.call_id === 'fc_render_out_1',
        ),
      1_500,
      'render_live_output function_result',
    );

    assert.equal(renderedPayloads.length, 1);
    assert.equal(renderedPayloads[0]?.title, 'Interactive Amortization Explorer');
    assert.equal(renderedPayloads[0]?.saveToOutputs, true);
    assert.match(renderedPayloads[0]!.markdown, /"type": "slider"/);

    const fnRes = JSON.parse(
      String(
        wireFrames.find(
          (m) => m.event_type === 'function_result' && m.call_id === 'fc_render_out_1',
        )!.result,
      ),
    ) as Record<string, unknown>;
    assert.equal(fnRes.ok, true);
    assert.equal(fnRes.rendered, true);
    assert.equal(fnRes.savedOutputPath, 'out/interactive-amortization-explorer.md');

    await transport.detach();
  });

  it('detaches cleanly while WebSocket is still CONNECTING (readyState === 0) without throwing an unhandled ws error event', async () => {
    const { EventEmitter } = await import('node:events');
    let createdSocketCount = 0;

    class ConnectingNodeWsStub extends EventEmitter {
      readyState = 0; // CONNECTING
      addEventListener(event: string, fn: (...args: unknown[]) => void) {
        this.on(event, fn);
      }
      removeEventListener(event: string, fn: (...args: unknown[]) => void) {
        this.off(event, fn);
      }
      send() {}
      close() {
        if (this.readyState === 0) {
          this.readyState = 2;
          process.nextTick(() => {
            this.emit('error', new Error('WebSocket was closed before the connection was established'));
            this.readyState = 3;
            this.emit('close', 1006, '');
          });
        }
      }
    }

    const transport = new GeminiLiveDuplexTransport({
      createWebSocket: () => {
        createdSocketCount += 1;
        return new ConnectingNodeWsStub() as never;
      },
      resolveCredentials: () => ({
        apiKey: 'AIzaSyConnectingDetachTest_01',
        baseUrl: 'http://127.0.0.1:9/v1beta',
      }),
    });

    const attachPromise = transport
      .attach({ sessionId: 'msess_connecting_detach' }, () => ({
        sessionId: 'msess_connecting_detach',
        isRunning: false,
        recentMessages: [],
      }))
      .catch(() => undefined);

    await waitForCondition(() => createdSocketCount >= 1, 500, 'ConnectingNodeWsStub created');
    await transport.detach();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(transport.connected, false);
    void attachPromise;
  });

  it('supports configure_subtitles fast-reflex voice styling and dual-engine synthesize_intelligent_ui (zero plain-markdown shortcut, zero single-scenario prompt anchors)', async () => {
    // 1. Subtitle style patch normalization & reducer (English + Chinese voice commands + bounds)
    assert.equal(normalizeSubtitleStylePatch(null), null);
    assert.equal(normalizeSubtitleStylePatch({}), null);

    let style = { ...DEFAULT_LIVE_SUBTITLE_STYLE };
    assert.equal(style.fontSizePx, 24);
    assert.equal(style.color, 'auto');
    assert.equal(style.placement, 'top');
    assert.equal(style.visible, true);

    const biggerRedBottom = normalizeSubtitleStylePatch({
      sizeAction: '放大',
      color: '亮红色',
      placement: '下面',
    });
    assert.deepEqual(biggerRedBottom, {
      sizeAction: 'increase',
      color: '#EF4444',
      placement: 'bottom',
    });
    style = applySubtitleStylePatch(style, biggerRedBottom!);
    assert.equal(style.fontSizePx, 28);
    assert.equal(style.color, '#EF4444');
    assert.equal(style.placement, 'bottom');

    // Clamp extreme font sizes to [16, 64]
    style = applySubtitleStylePatch(style, normalizeSubtitleStylePatch({ fontSize: 120 })!);
    assert.equal(style.fontSizePx, 64);
    style = applySubtitleStylePatch(style, normalizeSubtitleStylePatch({ fontSize: 6 })!);
    assert.equal(style.fontSizePx, 16);

    // Relative `scale` compounds across consecutive "make it bigger again" commands + `fontSizeDelta`
    style = applySubtitleStylePatch(style, normalizeSubtitleStylePatch({ reset: true })!);
    style = applySubtitleStylePatch(style, normalizeSubtitleStylePatch({ scale: 1.25 })!);
    assert.equal(style.fontSizePx, 30);
    style = applySubtitleStylePatch(style, normalizeSubtitleStylePatch({ scale: 1.25 })!);
    assert.equal(style.fontSizePx, 38);
    style = applySubtitleStylePatch(style, normalizeSubtitleStylePatch({ fontSizeDelta: -10 })!);
    assert.equal(style.fontSizePx, 28);

    // Hide & reset
    style = applySubtitleStylePatch(style, normalizeSubtitleStylePatch({ visible: false })!);
    assert.equal(style.visible, false);
    style = applySubtitleStylePatch(style, normalizeSubtitleStylePatch({ reset: true })!);
    assert.deepEqual(style, DEFAULT_LIVE_SUBTITLE_STYLE);

    // 2. Zero single-scenario / daily-briefing prompt overfitting in synthesizer instructions
    const synthSys = composeIntelligentUiSynthesisInstructions();
    assert.doesNotMatch(synthSys, /日报|daily\s+briefing|hacker\s*news|2048/i);
    assert.match(synthSys, /"version":\s*1/);

    // Stream extractor handles both fenced ```hi0-ui and raw JSON streams
    assert.deepEqual(
      extractRawHi0UiJsonFromStream('```hi0-ui\n{"version":1,"root":{"type":"text","content":"ok"}}'),
      {
        closed: false,
        jsonBody: '{"version":1,"root":{"type":"text","content":"ok"}}',
      },
    );
    const fallbackDoc = buildGroundedFallbackHi0UiDocument({
      goal: 'Compare open engineering specs',
      title: 'Spec Synthesis',
      stageSources: [
        {
          url: 'https://wayland.freedesktop.org/docs/html/',
          domain: 'wayland.freedesktop.org',
          title: 'Wayland Protocol Architecture',
          headings: ['Compositor & KMS'],
          topItems: ['Zero-copy direct scanout pipeline'],
        },
      ],
    });
    const validatedFallback = compileStreamingHi0Ui(JSON.stringify(fallbackDoc), {
      fenceClosed: true,
    });
    assert.equal(validatedFallback.ok, true);

    // 3. ManagedDuplexSidecar.synthesizeIntelligentUi streams frontier hi0-ui JSON tokens progressively via real libfx
    const streamedJson = JSON.stringify({
      version: 1,
      id: 'latency-calc',
      title: 'Frame Budget Explorer',
      root: {
        type: 'stack',
        children: [
          {
            type: 'slider',
            stateKey: 'fps',
            label: 'Target Refresh Rate',
            unit: 'Hz',
            min: 30,
            max: 240,
            step: 30,
            defaultValue: 120,
          },
          {
            type: 'metric',
            label: 'Frame Budget',
            expression: '1000 / fps',
            unit: 'ms',
            decimals: 2,
          },
          {
            type: 'card',
            title: 'Wayland Scanout Spec',
            sourceUrl: 'https://wayland.freedesktop.org/docs/html/',
            children: [{ type: 'text', content: 'Atomic pageflip path' }],
          },
        ],
      },
    });
    const sseServer = createServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });
      const mid = Math.floor(streamedJson.length / 2);
      const first = streamedJson.slice(0, mid);
      const second = streamedJson.slice(mid);
      const writeChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
        res.write(
          `data: ${JSON.stringify({
            id: 'resp_1',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`,
        );
      };
      writeChunk({ role: 'assistant' });
      writeChunk({ content: first });
      writeChunk({ content: second });
      writeChunk({}, 'stop');
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise<void>((r) => sseServer.listen(0, '127.0.0.1', r));
    cleanups.push(
      () =>
        new Promise<void>((r) => {
          sseServer.close(() => r());
        }),
    );
    const ssePort = (sseServer.address() as AddressInfo).port;

    const sidecarDeltas: string[] = [];
    const sidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: async () => ({
        providerId: 'openai',
        model: 'gpt-5.4',
        apiKey: 'sk-test-sidecar-synth',
        baseUrl: `http://127.0.0.1:${ssePort}/v1`,
        effortMode: 'low',
      }),
      buildSnapshot: () => ({
        sessionId: 'msess_synth_unit',
        isRunning: false,
        recentMessages: [],
      }),
    });
    cleanups.push(() => sidecar.close());

    const synthResult = await sidecar.synthesizeIntelligentUi({
      sessionId: 'msess_synth_unit',
      goal: 'Build an interactive frame budget calculator grounded on the open Wayland spec',
      title: 'Frame Budget Explorer',
      stageSources: [
        {
          url: 'https://wayland.freedesktop.org/docs/html/',
          domain: 'wayland.freedesktop.org',
          title: 'Wayland Docs',
        },
      ],
      onDelta: (delta) => {
        sidecarDeltas.push(delta);
      },
    });
    assert.ok(sidecarDeltas.length >= 2);
    assert.equal(
      compileStreamingHi0Ui(synthResult.rawText, { fenceClosed: true }).ok,
      true,
    );

    // 4. Wire check: LIVE_STAGE_TOOLS exposes `configure_subtitles` & `synthesize_intelligent_ui`,
    //    omits `render_live_output` plain-markdown shortcut, and upgrades legacy plain-markdown calls
    const receivedPatches: LiveSubtitleStylePatch[] = [];
    const synthGoals: string[] = [];
    const wireFrames: Record<string, unknown>[] = [];
    const mockServer = await startMockWsServer((peer, hooks) => {
      hooks.onJson((msg) => {
        wireFrames.push(msg);
        if (msg.event_type === 'interaction.create') {
          peer.sendJson({ interaction_id: 'v1_sub_synth', event_type: 'interaction.created' });
          peer.sendJson({
            event_type: 'function_call',
            call_id: 'fc_sub_1',
            name: 'configure_subtitles',
            arguments: { sizeAction: 'increase', color: 'red' },
          });
          peer.sendJson({
            event_type: 'function_call',
            call_id: 'fc_synth_1',
            name: 'synthesize_intelligent_ui',
            arguments: {
              goal: 'Interactive frame budget and scanout comparison matrix',
              title: 'Scanout Matrix',
              saveToOutputs: true,
            },
          });
          peer.sendJson({
            event_type: 'function_call',
            call_id: 'fc_legacy_md_1',
            name: 'render_live_output',
            arguments: {
              title: 'Plain Markdown Shortcut Attempt',
              markdown: '- bullet 1\n- bullet 2',
            },
          });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSySubSynthWireTest_01',
        baseUrl: mockServer.baseUrl,
      }),
      workerBridge: {
        configureSubtitles: async ({ patch }) => {
          receivedPatches.push(patch);
          return { ok: true, applied: patch };
        },
        synthesizeIntelligentUi: async ({ goal }) => {
          synthGoals.push(goal);
          return { ok: true, accepted: true, outputId: `ui_${synthGoals.length}`, status: 'synthesizing' };
        },
        dispatchOrSteer: async ({ sessionId }) => ({
          accepted: true,
          sessionId,
          action: 'dispatched',
          status: 'running',
        }),
        stopWorker: async (sessionId) => ({ stopped: true, sessionId, status: 'cancelled' }),
      },
    });
    cleanups.push(() => transport.detach());

    await transport.attach({ sessionId: 'msess_sub_synth' }, () => ({
      sessionId: 'msess_sub_synth',
      isRunning: false,
      recentMessages: [],
    }));

    const createFrame = wireFrames.find((m) => m.event_type === 'interaction.create')!;
    const toolSpecs = createFrame.tools as Array<{
      name: string;
      parameters?: { properties?: Record<string, unknown> };
    }>;
    const toolNames = toolSpecs.map((t) => t.name);
    assert.equal(
      toolNames.includes('configure_subtitles'),
      false,
      'subtitle controls should be consolidated into configure_system without duplicate tool bloat',
    );
    const systemTool = toolSpecs.find((t) => t.name === 'configure_system');
    assert.deepEqual(
      systemTool?.parameters,
      buildHi0SystemSettingsParametersSchema(),
      'configure_system schema must match shared buildHi0SystemSettingsParametersSchema()',
    );
    assert.ok(
      systemTool?.parameters?.properties &&
        'subtitleScale' in systemTool.parameters.properties &&
        'orbDefaultInteraction' in systemTool.parameters.properties &&
        'inspect' in systemTool.parameters.properties &&
        'action' in systemTool.parameters.properties,
      'configure_system schema must expose inspect, action, orbDefaultInteraction, and subtitleScale',
    );
    const openSettingsProp = systemTool?.parameters?.properties?.openSettings as
      | { enum?: unknown[] }
      | undefined;
    assert.deepEqual(
      openSettingsProp?.enum,
      [...SETTINGS_OPEN_TARGETS],
      'configure_system.openSettings enum must match shared SETTINGS_OPEN_TARGETS registry',
    );
    const openSettingsEnum: readonly unknown[] | undefined = openSettingsProp?.enum;
    assert.equal(
      openSettingsEnum?.includes('resources'),
      false,
      'configure_system.openSettings must not advertise retired resources route',
    );
    assert.ok(toolNames.includes('synthesize_intelligent_ui'));
    const synthTool = toolSpecs.find((t) => t.name === 'synthesize_intelligent_ui');
    assert.deepEqual(synthTool?.parameters, buildSynthesizeIntelligentUiParametersSchema());
    const recallTool = toolSpecs.find((t) => t.name === 'recall_history');
    assert.deepEqual(recallTool?.parameters, buildRecallHistoryParametersSchema());
    const rememberTool = toolSpecs.find((t) => t.name === 'remember_preference');
    assert.deepEqual(rememberTool?.parameters, buildRememberPreferenceParametersSchema());
    assert.equal(
      toolNames.includes('render_live_output'),
      false,
      'LIVE_STAGE_TOOLS must not expose plain-markdown render_live_output shortcut to the audio model',
    );
    assert.doesNotMatch(String(createFrame.system_instruction), /日报|daily\s+briefing/i);

    await waitForCondition(
      () =>
        wireFrames.some((m) => m.event_type === 'function_result' && m.call_id === 'fc_sub_1') &&
        wireFrames.some((m) => m.event_type === 'function_result' && m.call_id === 'fc_synth_1') &&
        wireFrames.some(
          (m) => m.event_type === 'function_result' && m.call_id === 'fc_legacy_md_1',
        ),
      1_500,
      'configure_subtitles + synthesize_intelligent_ui + plain-markdown upgrade function_results',
    );

    assert.deepEqual(receivedPatches, [{ sizeAction: 'increase', color: '#EF4444' }]);
    assert.equal(synthGoals.length, 2, 'Plain-markdown render_live_output call must upgrade to synthesizeIntelligentUi');
    assert.match(synthGoals[0]!, /Interactive frame budget/);
    assert.match(synthGoals[1]!, /Plain Markdown Shortcut Attempt/);

    await transport.detach();
  });

  it('buffers pre-handshake user speech and flushes FIFO losslessly on interaction.created', async () => {
    let interactionsCreateCount = 0;
    const receivedPcmChunks: Buffer[] = [];
    let vadPrimeCount = 0;

    const mockServer = await startMockWsServer((peer, hooks) => {
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          interactionsCreateCount += 1;
          setTimeout(() => {
            peer.sendJson({
              event_type: 'interaction.created',
              interaction_id: `int_preroll_${interactionsCreateCount}`,
            });
          }, 80);
          return;
        }
        if (msg.event_type === 'input.audio.append' && typeof msg.data === 'string') {
          if (vadPrimeCount < 8 && msg.data === GEMINI_LIVE_VAD_PRIME_40MS_BASE64) {
            vadPrimeCount += 1;
            return;
          }
          receivedPcmChunks.push(Buffer.from(msg.data, 'base64'));
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport1 = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyPreRollAndCacheTest_01',
        baseUrl: `${mockServer.baseUrl}/v1beta`,
      }),
    });
    cleanups.push(() => transport1.detach());

    assert.equal(GEMINI_LIVE_MAX_PRECONNECT_AUDIO_BYTES, 480_000);

    // User starts speaking immediately at t=0 BEFORE attach() even begins (and continues while handshake runs)
    const sentFrames: Buffer[] = [];
    for (let idx = 0; idx < 7; idx += 1) {
      const frame = Buffer.alloc(640, idx + 1); // 7 * 640B = 4,480B (140ms @ 16kHz)
      sentFrames.push(frame);
      transport1.sendAudioFrame({
        pcm16: new Uint8Array(frame),
        sampleRateHz: 16_000,
        channels: 1,
        timestamp: Date.now() + idx * 20,
      });
    }

    const attachPromise = transport1.attach({ sessionId: 'msess_preroll_1' }, () => ({
      sessionId: 'msess_preroll_1',
      isRunning: false,
      recentMessages: [],
    }));

    // 2 more speech frames arrive mid-handshake while waiting for interaction.created
    await new Promise((r) => setTimeout(r, 30));
    for (let idx = 7; idx < 9; idx += 1) {
      const frame = Buffer.alloc(640, idx + 1);
      sentFrames.push(frame);
      transport1.sendAudioFrame({
        pcm16: new Uint8Array(frame),
        sampleRateHz: 16_000,
        channels: 1,
        timestamp: Date.now() + idx * 20,
      });
    }

    await attachPromise;
    assert.equal(interactionsCreateCount, 1);

    // 1 live post-handshake frame arrives after interaction.created
    const postFrame = Buffer.alloc(640, 0x7f);
    sentFrames.push(postFrame);
    transport1.sendAudioFrame({
      pcm16: new Uint8Array(postFrame),
      sampleRateHz: 16_000,
      channels: 1,
      timestamp: Date.now() + 200,
    });

    const expectedConcat = Buffer.concat(sentFrames);
    await waitForCondition(
      () => Buffer.concat(receivedPcmChunks).byteLength >= expectedConcat.byteLength,
      1_500,
      'all 10 pre-roll + live PCM16 frames flushed losslessly in exact FIFO order',
    );
    assert.equal(
      Buffer.compare(Buffer.concat(receivedPcmChunks), expectedConcat),
      0,
      'Flushed PCM bytes must match original user speech bit-for-bit from syllable #1',
    );
    await transport1.detach();
  });

  it('passes Interactions Live speech_config voice, hot-switches voice mid-call, and normalizes bilingual system & subtitle patches', async () => {
    const catalog: readonly Hi0LiveVoiceDescriptor[] = HI0_LIVE_VOICE_CATALOG;
    assert.equal(DEFAULT_HI0_LIVE_VOICE, 'Aoede');
    assert.equal(catalog.length, 8);
    assert.equal(normalizeExactHi0VoiceId('aoede'), 'Aoede');
    assert.equal(resolveHi0VoiceSelection('换个温柔点的声音', 'Aoede'), 'Leda');
    assert.equal(resolveHi0VoiceSelection('换个男声', 'Puck'), 'Charon');
    assert.equal(resolveHi0VoiceSelection('换一个声音', 'Zephyr'), 'Aoede');
    // High-contrast generic rotation from default female Aoede -> deep male Charon
    assert.equal(resolveHi0VoiceSelection('可以改你的音色吗？音色。', 'Aoede'), 'Charon');
    assert.equal(resolveHi0VoiceSelection('换个音色', 'Charon'), 'Kore');

    // Sub-5ms local system reflex matcher (partial subtitles/theme/wallpaper + final-only voice + negation/volume safety)
    const fastSub = matchInstantLiveSystemReflex('你可以把字幕调大一点', 'Aoede', { final: false });
    assert.equal(fastSub?.category, 'subtitles');
    assert.deepEqual(fastSub?.patch, { subtitles: { sizeAction: 'increase' } });
    assert.equal(
      matchInstantLiveSystemReflex('不要把字幕调大', 'Aoede', { final: true }),
      null,
      'Negated subtitle command must never trigger instant reflex',
    );
    assert.deepEqual(matchInstantLiveSystemReflex('切换深色模式', 'Aoede')?.patch, {
      theme: 'dark',
    });
    assert.deepEqual(matchInstantLiveSystemReflex('换一张壁纸', 'Aoede')?.patch, {
      wallpaper: 'random',
    });
    assert.deepEqual(
      matchInstantLiveSystemReflex('打开设置', 'Aoede', { final: false })?.patch,
      { openSettings: 'general' },
    );
    assert.deepEqual(
      matchInstantLiveSystemReflex('关闭设置', 'Aoede', { final: false })?.patch,
      { openSettings: 'close' },
    );
    assert.equal(
      matchInstantLiveSystemReflex('换个男声', 'Aoede', { final: false }),
      null,
      'Voice switch must wait for final transcript so reconnect never cuts mid-sentence',
    );
    assert.deepEqual(matchInstantLiveSystemReflex('换个男声', 'Aoede', { final: true })?.patch, {
      voice: 'Puck',
    });
    assert.deepEqual(
      matchInstantLiveSystemReflex('可以改你的音色吗？音色。', 'Aoede', { final: true })?.patch,
      { voice: 'Charon' },
    );
    assert.equal(
      matchInstantLiveSystemReflex('把声音调大一点', 'Aoede', { final: true }),
      null,
      'Volume adjustment must never be mistaken for voice persona switch',
    );
    assert.equal(
      matchInstantLiveSystemReflex('怎么改音色', 'Aoede', { final: true }),
      null,
      'How-to question must not auto-switch voice persona',
    );

    // Natural Chinese/English subtitle patches (action / size / fontSize)
    assert.deepEqual(normalizeSubtitleStylePatch({ action: 'increase_size' }), {
      sizeAction: 'increase',
    });
    assert.deepEqual(normalizeSubtitleStylePatch({ size: '放大一点' }), {
      sizeAction: 'increase',
    });
    assert.deepEqual(normalizeSubtitleStylePatch({ action: '关闭' }), {
      visible: false,
    });

    const sysPatch: Hi0SystemControlPatch | null = normalizeHi0SystemControlPatch(
      {
        voice: '男声',
        subtitleAction: '调大',
        theme: '深色',
        wallpaper: '云海',
        language: '中文',
        orbPreset: '星环',
      },
      'Zephyr',
    );
    assert.deepEqual(sysPatch, {
      voice: 'Puck',
      subtitles: { sizeAction: 'increase' },
      theme: 'dark',
      wallpaper: 'random',
      language: 'zh-Hans',
      orbPreset: 'nebula',
    });

    // Concise system instruction: under 1200 chars, includes verbatim Duplex 1 backchannel tuning
    assert.ok(LIVE_VOICE_SYSTEM_INSTRUCTION.length < 1200);
    assert.doesNotMatch(LIVE_VOICE_SYSTEM_INSTRUCTION, /RULE:|System Settings/i);

    const createPayloads: Array<Record<string, unknown>> = [];
    const inputPayloads: Array<Record<string, unknown>> = [];
    const fnResultsByConn: Array<Array<Record<string, unknown>>> = [];
    const appliedSystemPatches: Hi0SystemControlPatch[] = [];
    const emittedEvents: ManagedDuplexAudioEvent[] = [];

    const mockServer = await startMockWsServer((peer, hooks) => {
      const connIdx = fnResultsByConn.length;
      fnResultsByConn.push([]);
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          createPayloads.push(msg);
          peer.sendJson({
            event_type: 'interaction.created',
            interaction_id: `int_voice_${createPayloads.length}`,
          });
          if (createPayloads.length === 1) {
            setTimeout(() => {
              peer.sendJson({
                event_type: 'function_call',
                call_id: 'fc_sys_1',
                name: 'configure_system',
                arguments: { voice: 'Puck', subtitleAction: 'increase', theme: 'dark' },
              });
            }, 15);
          }
        } else if (msg.event_type === 'input') {
          inputPayloads.push(msg);
        } else if (msg.event_type === 'function_result') {
          fnResultsByConn[connIdx]?.push(msg);
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      model: 'gemini-live-duplex-1',
      resolveCredentials: () => ({
        apiKey: 'AIzaSySystemVoiceTest_01',
        baseUrl: `${mockServer.baseUrl}/v1beta`,
      }),
      workerBridge: {
        configureSystem: ({ patch }) => {
          appliedSystemPatches.push(patch);
          return { applied: true, voice: patch.voice };
        },
        dispatchOrSteer: async ({ sessionId }) => ({
          accepted: true,
          sessionId,
          action: 'dispatched',
          status: 'running',
        }),
        stopWorker: async (sessionId) => ({ stopped: true, sessionId, status: 'cancelled' }),
      },
    });
    cleanups.push(() => transport.detach());
    transport.subscribe((ev) => emittedEvents.push(ev));

    await transport.attach({ sessionId: 'msess_sys_voice', voiceName: 'Aoede' }, () => ({
      sessionId: 'msess_sys_voice',
      isRunning: false,
      recentMessages: [],
    }));
    assert.equal(transport.currentVoiceName, 'Aoede');
    assert.deepEqual(createPayloads[0]?.generation_config, {
      thinking_level: 'medium',
      speech_config: [{ voice: 'Aoede' }],
    });
    assert.match(String(createPayloads[0]?.system_instruction), /current_voice: Aoede/);
    assert.ok(String(createPayloads[0]?.system_instruction).length < 1400);

    await waitForCondition(
      () => appliedSystemPatches.length === 1,
      1_500,
      'configure_system tool invoked',
    );
    assert.equal(appliedSystemPatches[0]?.voice, 'Puck');
    assert.equal(appliedSystemPatches[0]?.theme, 'dark');

    const switched = await transport.switchVoice('Puck', {
      announce: true,
      userTranscript: '换个男声',
    });
    assert.equal(switched, true);
    assert.equal(transport.currentVoiceName, 'Puck');
    assert.equal(createPayloads.length, 2);
    assert.deepEqual(createPayloads[1]?.generation_config, {
      thinking_level: 'medium',
      speech_config: [{ voice: 'Puck' }],
    });
    assert.match(String(createPayloads[1]?.system_instruction), /current_voice: Puck/);
    assert.ok(
      emittedEvents.some((ev) => ev.type === 'audio.barge_in'),
      'switchVoice must emit audio.barge_in to clear stale old-voice playback',
    );
    assert.equal(
      inputPayloads.length,
      0,
      'Pure gemini-live-duplex-1 must never emit illegal mid-session event_type="input" frames',
    );
    await transport.detach();
  });

  it('primes gemini-live-duplex-1 Interactions Live with 160ms VAD silence before paced lossless flushing of multi-second pre-roll speech', async () => {
    assert.equal(GEMINI_LIVE_VAD_PRIME_MS, 160);
    const audioAppends: string[] = [];

    const mockServer = await startMockWsServer((peer, hooks) => {
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          setTimeout(() => {
            peer.sendJson({
              interaction_id: 'int_vad_prime_1',
              event_type: 'interaction.created',
            });
          }, 40);
        } else if (msg.event_type === 'input.audio.append' && typeof msg.data === 'string') {
          audioAppends.push(msg.data);
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyVadPrimeBurstTest_01',
        baseUrl: `${mockServer.baseUrl}/v1beta`,
      }),
    });
    cleanups.push(() => transport.detach());

    // Queue 400ms (12,800 bytes > 6,400 paced threshold) of opening speech BEFORE attach resolves
    const preSpeechFrames: Buffer[] = [];
    for (let i = 0; i < 20; i += 1) {
      const f = Buffer.alloc(640, (i % 100) + 10);
      preSpeechFrames.push(f);
      transport.sendAudioFrame({
        pcm16: new Uint8Array(f),
        sampleRateHz: 16_000,
        channels: 1,
        timestamp: Date.now() + i * 20,
      });
    }
    const expectedSpeech = Buffer.concat(preSpeechFrames);

    await transport.attach({ sessionId: 'msess_vad_prime', voiceName: 'Aoede' }, () => ({
      sessionId: 'msess_vad_prime',
      isRunning: false,
      recentMessages: [],
    }));

    // All 4 VAD prime frames (160ms) + 10 paced 1280B speech frames arrive losslessly!
    await waitForCondition(
      () => audioAppends.length >= 14,
      1_500,
      '4 VAD prime frames + 10 paced pre-roll frames on gemini-live-duplex-1',
    );
    for (let i = 0; i < 4; i += 1) {
      assert.equal(
        audioAppends[i],
        GEMINI_LIVE_VAD_PRIME_40MS_BASE64,
        `Frame ${i} must be 40ms VAD priming silence before opening speech`,
      );
    }
    const flushedSpeech = Buffer.concat(
      audioAppends.slice(4, 14).map((b64) => Buffer.from(b64, 'base64')),
    );
    assert.equal(
      Buffer.compare(flushedSpeech, expectedSpeech),
      0,
      'Pre-roll speech must flush bit-for-bit immediately after 160ms VAD prime',
    );
    await transport.detach();
  });

  it('strips Live control tags (<hidden>/<noise>/<ctrl>), routes playable apps vs dashboards, hardens interactive HTML CSP, and delivers notifySystemEvent', async () => {
    // 1. Transcript control-tag stripping (including tags split across chunks or trailing whitespace)
    assert.equal(
      sanitizeLiveTranscriptText('我为您调出棋盘，我们开始吧。 <hidden>', { trim: true }),
      '我为您调出棋盘，我们开始吧。',
    );
    assert.equal(
      sanitizeLiveTranscriptText('<noise> Hello <ctrl46> world </hidden>', { trim: true }),
      'Hello world',
    );
    assert.equal(sanitizeLiveTranscriptText('<hidden>', { trim: true }), '');

    // 2. General-purpose synthesis mode router (`app` vs `dashboard`)
    assert.equal(
      inferIntelligentUiSynthesisMode({ goal: '我要下国际象棋，现场画一个棋盘跟我对弈' }),
      'app',
    );
    assert.equal(
      inferIntelligentUiSynthesisMode({ goal: 'Build a playable five-in-a-row board game' }),
      'app',
    );
    assert.equal(
      inferIntelligentUiSynthesisMode({ goal: '打开一个可以手绘涂鸦的交互画板' }),
      'app',
    );
    assert.equal(
      inferIntelligentUiSynthesisMode({ goal: '对比今年旗舰手机的价格与续航排行榜' }),
      'dashboard',
    );
    assert.equal(
      inferIntelligentUiSynthesisMode({
        goal: 'Build a chess Elo rating comparison dashboard',
        kind: 'dashboard',
      }),
      'dashboard',
    );
    assert.equal(
      inferIntelligentUiSynthesisMode({
        goal: 'Custom visual rhythm sequencer',
        kind: 'app',
      }),
      'app',
    );

    // 3. Interactive HTML app extractor + strict offline CSP hardening
    const appInstructions = composeInteractiveHtmlAppInstructions('dark');
    assert.doesNotMatch(appInstructions, /\b2048\b|hacker\s*news/i);
    assert.match(appInstructions, /ZERO external dependencies/i);

    const fencedRaw = [
      '```html',
      '<!DOCTYPE html><html><head><title>Board</title>',
      '<script src="https://evil.example/tracker.js"></script>',
      '<link rel="stylesheet" href="https://cdn.example/style.css">',
      '<style>body{margin:0;}</style></head>',
      '<body><div id="board"></div><iframe src="https://phish.example"></iframe>',
      '<script>document.getElementById("board").dataset.ready="1";</script></body></html>',
      '```',
    ].join('\n');
    const extracted = extractInteractiveHtmlFromStream(fencedRaw);
    assert.equal(extracted.complete, true);
    const hardened = sanitizeInteractiveHtmlApp(extracted.html, 'dark');
    assert.ok(hardened.includes(INTERACTIVE_HTML_APP_CSP));
    assert.doesNotMatch(hardened, /evil\.example|cdn\.example|phish\.example|<iframe\b/i);
    assert.match(hardened, /dataset\.ready="1"/);

    // 4. End-to-end wire check: stripped output transcript + milestone piggyback (zero illegal mid-session `input` frames)
    const sentInputs: Record<string, unknown>[] = [];
    const fnResults: Record<string, unknown>[] = [];
    let activePeer: MockWsPeer | null = null;
    const mockServer = await startMockWsServer((peer, hooks) => {
      activePeer = peer;
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          peer.sendJson({
            interaction_id: 'int_sanitize_1',
            event_type: 'interaction.created',
          });
          setTimeout(() => {
            peer.sendJson({
              event_type: 'output.transcript.delta',
              query_id: 'q_s1',
              delta: '我为您调出棋盘，我们开始吧。 <hidden>',
            });
            peer.sendJson({
              event_type: 'output.transcript.stop',
              query_id: 'q_s1',
            });
          }, 15);
        } else if (msg.event_type === 'input') {
          sentInputs.push(msg);
        } else if (msg.event_type === 'function_result') {
          fnResults.push(msg);
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      model: 'gemini-live-duplex-1',
      resolveCredentials: () => ({
        apiKey: 'AIzaSySanitizeLiveTest_01',
        baseUrl: `${mockServer.baseUrl}/v1beta`,
      }),
    });
    cleanups.push(() => transport.detach());

    const receivedOutputTranscripts: string[] = [];
    transport.subscribe((ev) => {
      if (ev.type === 'audio.transcript.output' && ev.delta) {
        receivedOutputTranscripts.push(ev.delta);
      }
    });

    await transport.attach({ sessionId: 'msess_sanitize', voiceName: 'Aoede' }, () => ({
      sessionId: 'msess_sanitize',
      isRunning: false,
      recentMessages: [],
    }));

    await waitForCondition(
      () => receivedOutputTranscripts.length >= 1,
      1_000,
      'sanitized output transcript',
    );
    assert.equal(receivedOutputTranscripts.join('').trim(), '我为您调出棋盘，我们开始吧。');
    assert.doesNotMatch(receivedOutputTranscripts.join(''), /<hidden>/i);

    assert.equal(
      transport.notifySystemEvent('[System event] Interactive app is now rendered on screen.'),
      true,
    );
    assert.equal(
      sentInputs.length,
      0,
      'notifySystemEvent must never emit illegal mid-session event_type="input" on gemini-live-duplex-1',
    );
    activePeer!.sendJson({
      event_type: 'function_call',
      call_id: 'fc_piggyback_1',
      name: 'get_current_time',
      arguments: {},
    });
    await waitForCondition(
      () => fnResults.some((r) => r.call_id === 'fc_piggyback_1'),
      1_000,
      'function_result piggybacks pending system updates',
    );
    const piggyResult = JSON.parse(String(fnResults[0]?.result ?? '{}')) as {
      recentBackgroundUpdates?: string[];
    };
    assert.ok(
      piggyResult.recentBackgroundUpdates?.some((n) =>
        n.includes('Interactive app is now rendered on screen'),
      ),
    );
    await transport.detach();
  });

  it('smokeTestInteractiveHtmlApp catches startup boot crashes and ManagedDuplexSidecar auto-repairs in one shot', async () => {
    const brokenHtml = [
      '<!DOCTYPE html><html><head><title>Board</title></head><body>',
      '<canvas id="board"></canvas>',
      '<script>',
      'const grid = [];',
      'function draw() { const ctx = document.getElementById("board").getContext("2d"); if (grid[0][0]) ctx.fillRect(0,0,1,1); }',
      'function init() { grid.push([0]); draw(); }',
      'draw();',
      'init();',
      '</script></body></html>',
    ].join('\n');

    const fixedHtml = [
      '<!DOCTYPE html><html><head><title>Board</title></head><body>',
      '<canvas id="board"></canvas>',
      '<script>',
      'const grid = [];',
      'function draw() { const ctx = document.getElementById("board").getContext("2d"); if (grid[0][0]) ctx.fillRect(0,0,1,1); }',
      'function init() { grid.push([0]); draw(); }',
      'init();',
      '</script></body></html>',
    ].join('\n');

    const failedCheck = await smokeTestInteractiveHtmlApp(brokenHtml);
    assert.equal(failedCheck.ok, false);
    assert.match(failedCheck.error ?? '', /TypeError:.*reading '0'/);
    assert.match(failedCheck.error ?? '', /script line \d+/);

    const passedCheck = await smokeTestInteractiveHtmlApp(fixedHtml);
    assert.equal(passedCheck.ok, true);

    // Verify ManagedDuplexSidecar automatically triggers a 1-shot repair pass when initial HTML fails smoke test
    const promptsSeen: string[] = [];
    let callCount = 0;
    const fakeAgent = {
      newSessionId: async () => `ephem_${++callCount}`,
      close: async () => {},
      session: () => ({
        prompt: (payload: string) => {
          promptsSeen.push(String(payload));
          const reply = promptsSeen.length === 1 ? brokenHtml : fixedHtml;
          const iter = (async function* () {
            yield { type: 'text_delta', delta: reply };
          })();
          return Object.assign(iter, {
            result: Promise.resolve({ stopReason: 'end_turn' as const }),
          });
        },
      }),
    };

    const sidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: () => ({
        providerId: 'gemini',
        model: 'gemini-4-neon',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIzaSyFakeRepairKey_01',
        effortMode: 'auto_fast',
      }),
      buildSnapshot: () => ({
        sessionId: 'msess_repair',
        isRunning: false,
        recentMessages: [],
      }),
      createAgent: () => fakeAgent as unknown as ReturnType<typeof import('libfx/node').createFxAgent>,
    });

    const synth = await sidecar.synthesizeIntelligentUi({
      sessionId: 'msess_repair',
      goal: 'Interactive playable board',
      kind: 'app',
      theme: 'dark',
    });

    assert.equal(promptsSeen.length, 2, 'Should trigger 1 repair turn after boot crash');
    assert.match(promptsSeen[1] ?? '', /<startup_error>/);
    assert.match(promptsSeen[1] ?? '', /TypeError/);
    assert.equal(
      (await smokeTestInteractiveHtmlApp(sanitizeInteractiveHtmlApp(synth.rawText, 'dark'))).ok,
      true,
    );

    // P0-1 Security Regression: isolated child-process smoke test must block VM constructor escape
    // and terminate infinite loops in DOMContentLoaded / rAF callbacks without hanging host.
    const escapeHtml =
      '<!DOCTYPE html><html><body><script>const p = document.constructor.constructor("return process")(); p.exit(0);</script></body></html>';
    const escapeCheck = await smokeTestInteractiveHtmlApp(escapeHtml);
    assert.equal(escapeCheck.ok, false);

    const infiniteLoopHtml =
      '<!DOCTYPE html><html><body><script>document.addEventListener("DOMContentLoaded", () => { while (true) {} });</script></body></html>';
    const loopCheck = await smokeTestInteractiveHtmlApp(infiniteLoopHtml);
    assert.equal(loopCheck.ok, false);

    await sidecar.close();
  });

  it('synthesizeIntelligentUi emits phased progress across generation, validation, and repair, returns safeHtml, and blocks unvalidated scripts', async () => {
    const progressEvents: Array<{
      phase: string;
      milestone?: string;
      charsReceived?: number;
      attempt?: number;
    }> = [];
    const brokenDraftChunks = [
      '<!DOCTYPE html><html><head>',
      '<style>body{margin:0;}</style>',
      '</head><body><canvas id="c"></canvas><iframe src="https://evil.invalid"></iframe>',
      '<script src="https://evil.invalid/steal.js"></script>',
      '<script>function boot(){ missingState.x = 1; } boot();</script></body></html>',
    ];
    const repairedDraftChunks = [
      '<!DOCTYPE html><html><head>',
      '<style>body{margin:0;}</style>',
      '</head><body><canvas id="c"></canvas><iframe src="https://evil.invalid"></iframe>',
      '<script src="https://evil.invalid/steal.js"></script>',
      '<script>const state={x:0}; function boot(){ state.x = 1; } boot();</script></body></html>',
    ];

    let turnIndex = 0;
    const makeFakeAgent = (turns: string[][]) => ({
      newSessionId: async () => `ephem_prog_${turnIndex + 1}`,
      session: () => ({
        prompt: () => {
          const chunks = turns[turnIndex] ?? turns[turns.length - 1] ?? [];
          turnIndex += 1;
          const iter = (async function* () {
            for (const chunk of chunks) {
              yield { type: 'text_delta', delta: chunk };
            }
          })();
          return Object.assign(iter, {
            result: Promise.resolve({ stopReason: 'end_turn' as const }),
          });
        },
      }),
      close: async () => {},
    });

    const sidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: () => ({
        providerId: 'gemini',
        model: 'gemini-4-neon',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIzaSyFakeProgressKey_01',
        effortMode: 'auto_fast',
      }),
      buildSnapshot: () => ({
        sessionId: 'msess_prog',
        isRunning: false,
        recentMessages: [],
      }),
      createAgent: () =>
        makeFakeAgent([brokenDraftChunks, repairedDraftChunks]) as unknown as ReturnType<
          typeof import('libfx/node').createFxAgent
        >,
    });

    const synth = await sidecar.synthesizeIntelligentUi({
      sessionId: 'msess_prog',
      goal: 'Interactive physics simulator',
      kind: 'app',
      theme: 'dark',
      progressThrottleMs: 0,
      onProgress: (ev) => {
        progressEvents.push({
          phase: ev.phase,
          ...(ev.milestone ? { milestone: ev.milestone } : {}),
          ...(typeof ev.charsReceived === 'number' ? { charsReceived: ev.charsReceived } : {}),
          ...(typeof ev.attempt === 'number' ? { attempt: ev.attempt } : {}),
        });
      },
    });

    const phases = progressEvents.map((e) => e.phase);
    assert.ok(phases.includes('generating'), 'Must emit generating phase');
    assert.ok(phases.includes('validating'), 'Must emit validating phase');
    assert.ok(phases.includes('repairing'), 'Must emit repairing phase when smoke test fails');
    assert.ok(phases.includes('revalidating'), 'Must emit revalidating phase after repair');
    const milestones = progressEvents
      .filter((e) => e.phase === 'generating')
      .map((e) => e.milestone);
    assert.ok(milestones.includes('markup'), 'Must detect markup milestone');
    assert.ok(milestones.includes('styles'), 'Must detect styles milestone');
    assert.ok(milestones.includes('logic'), 'Must detect logic milestone');

    assert.equal(typeof synth.safeHtml, 'string');
    assert.ok(synth.safeHtml && synth.safeHtml.length > 0, 'Must return pre-sanitized safeHtml');
    assert.match(synth.safeHtml, /Content-Security-Policy/);
    assert.match(synth.safeHtml, /connect-src 'self'/);
    assert.doesNotMatch(synth.safeHtml, /evil\.invalid/, 'Must strip external scripts and nested iframes');
    assert.doesNotMatch(synth.safeHtml, /<iframe\b/i, 'Must strip nested iframes');

    // Security check: if both initial and repair drafts fail smoke testing with unvalidated <script>,
    // safeHtml must be empty so unvalidated scripts never reach the client iframe.
    turnIndex = 0;
    const unvalidatedSidecar = new ManagedDuplexSidecar({
      resolveProviderConfig: () => ({
        providerId: 'gemini',
        model: 'gemini-4-neon',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIzaSyFakeProgressKey_02',
        effortMode: 'auto_fast',
      }),
      buildSnapshot: () => ({
        sessionId: 'msess_unval',
        isRunning: false,
        recentMessages: [],
      }),
      createAgent: () =>
        makeFakeAgent([brokenDraftChunks, brokenDraftChunks]) as unknown as ReturnType<
          typeof import('libfx/node').createFxAgent
        >,
    });

    const failedSynth = await unvalidatedSidecar.synthesizeIntelligentUi({
      sessionId: 'msess_unval',
      goal: 'Broken simulator',
      kind: 'app',
      theme: 'dark',
    });
    assert.equal(
      failedSynth.safeHtml,
      '',
      'Unvalidated <script> that fails both smoke test and repair must yield empty safeHtml',
    );

    await sidecar.close();
    await unvalidatedSidecar.close();
  });

  it('smokeTestInteractiveHtmlApp does not block the event loop and respects AbortSignal', async () => {
    const infiniteLoopHtml =
      '<!DOCTYPE html><html><body><script>document.addEventListener("DOMContentLoaded", () => { while (true) {} });</script></body></html>';

    // Non-blocking regression: a 5 ms timer must fire while smokeTestInteractiveHtmlApp runs
    let timerTicks = 0;
    const timer = setInterval(() => {
      timerTicks += 1;
    }, 5);
    try {
      const loopCheck = await smokeTestInteractiveHtmlApp(infiniteLoopHtml);
      assert.equal(loopCheck.ok, false);
    } finally {
      clearInterval(timer);
    }
    assert.ok(
      timerTicks >= 1,
      `Expected 5ms timer to fire while smoke test ran asynchronously (ticks=${timerTicks})`,
    );

    // AbortSignal regression: aborting terminates the child promptly and resolves cleanly
    const abortCtrl = new AbortController();
    const abortTimer = setTimeout(() => abortCtrl.abort(), 30);
    const startedAt = Date.now();
    try {
      const abortedCheck = await smokeTestInteractiveHtmlApp(infiniteLoopHtml, {
        signal: abortCtrl.signal,
      });
      assert.equal(abortedCheck.ok, false);
      assert.match(abortedCheck.error ?? '', /AbortError/i);
      assert.ok(
        Date.now() - startedAt < 700,
        'Expected aborted smoke test to terminate before the 800ms timeout',
      );
    } finally {
      clearTimeout(abortTimer);
    }
  });

  it('smokeTestInteractiveHtmlApp pre-warms two default workers, prefers ready workers, scales burst refill up to 6 and resets when spaced, isolates single-use workers, falls back to cold spawn when empty, and leaves zero processes after disposeSmokeTestWorkerPool', async () => {
    const listSmokeWorkerPids = async (): Promise<number[]> => {
      const psOutput = await new Promise<string>((resolve) => {
        execFile(
          'ps',
          ['-ww', '-A', '-o', 'pid=,ppid=,args='],
          { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
          (_err, stdout) => {
            resolve(stdout ?? '');
          },
        );
      });
      return psOutput
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((trimmed) => {
          if (!trimmed) return false;
          const parts = trimmed.split(/\s+/);
          const ppid = Number(parts[1]);
          return ppid === process.pid && trimmed.includes('hi0-smoke-bootstrap.js');
        })
        .map((trimmed) => Number(trimmed.split(/\s+/)[0]));
    };

    const waitForSmokeWorkerPids = async (
      predicate: (pids: number[]) => boolean,
      timeoutMs = 500,
    ): Promise<number[]> => {
      const deadline = Date.now() + timeoutMs;
      let latest = await listSmokeWorkerPids();
      while (!predicate(latest) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 15));
        latest = await listSmokeWorkerPids();
      }
      return latest;
    };

    try {
      disposeSmokeTestWorkerPool();

      // 1. Default warmSmokeTestWorkerPool() pre-warms two standby workers and
      //    single checkout maintains 2 workers via deferred refill while keeping 1 pre-warmed worker ready
      warmSmokeTestWorkerPool();
      await new Promise((resolve) => setTimeout(resolve, 200));

      const initialStandbyPids = process.platform !== 'win32' ? await listSmokeWorkerPids() : [];
      if (process.platform !== 'win32') {
        assert.equal(
          initialStandbyPids.length,
          2,
          `Expected default warmSmokeTestWorkerPool() to pre-warm 2 standby workers, found: ${initialStandbyPids.join(', ')}`,
        );
      }

      const mutatorHtml = [
        '<!DOCTYPE html><html><head><title>Mutator</title></head><body>',
        '<script>',
        'globalThis.__hi0LeakProbe = "leaked";',
        'Object.prototype.__hi0ProtoLeak = "leaked";',
        'localStorage.setItem("hi0_isolation_key", "leaked");',
        'document.title = "MutatedTitle";',
        '</script></body></html>',
      ].join('\n');
      const mutatorCheck = await smokeTestInteractiveHtmlApp(mutatorHtml);
      assert.equal(mutatorCheck.ok, true);

      let firstRefillPids: number[] = [];
      if (process.platform !== 'win32') {
        const afterFirstPids = await waitForSmokeWorkerPids(
          (pids) =>
            pids.length === 2 &&
            pids.filter((pid) => initialStandbyPids.includes(pid)).length === 1,
          120,
        );
        assert.equal(
          afterFirstPids.length,
          2,
          `Expected deferred refill to maintain 2 standby workers after first checkout, found: ${afterFirstPids.join(', ')}`,
        );
        const remainingInitialAfterFirst = initialStandbyPids.filter((pid) =>
          afterFirstPids.includes(pid),
        );
        assert.equal(
          remainingInitialAfterFirst.length,
          1,
          `Expected first checkout to consume 1 pre-warmed worker and keep 1 warm standby ready (initial: ${initialStandbyPids.join(', ')}, after first: ${afterFirstPids.join(', ')})`,
        );
        firstRefillPids = afterFirstPids.filter((pid) => !initialStandbyPids.includes(pid));
        assert.equal(
          firstRefillPids.length,
          1,
          `Expected 1 newly spawned refill worker after first checkout, found: ${firstRefillPids.join(', ')}`,
        );
      }

      // 2. Back-to-back checkout within the burst window stays isolated, prefers the remaining
      //    ready pre-warmed worker over the newly spawned refill worker, and scales pool up to 6
      //    via staggered deferred refills
      const verifierHtml = [
        '<!DOCTYPE html><html><head><title>Fresh</title></head><body>',
        '<script>',
        'if (typeof globalThis.__hi0LeakProbe !== "undefined") throw new Error("global leak");',
        'if (typeof ({}).__hi0ProtoLeak !== "undefined") throw new Error("prototype leak");',
        'if (localStorage.getItem("hi0_isolation_key") !== null) throw new Error("storage leak");',
        'if (document.title !== "Fresh") throw new Error("title leak: " + document.title);',
        '</script></body></html>',
      ].join('\n');
      const verifierCheck = await smokeTestInteractiveHtmlApp(verifierHtml);
      assert.equal(verifierCheck.ok, true, verifierCheck.error);

      if (process.platform !== 'win32') {
        const afterSecondPids = await waitForSmokeWorkerPids(
          (pids) =>
            pids.length === 6 &&
            initialStandbyPids.every((pid) => !pids.includes(pid)),
          600,
        );
        assert.equal(
          afterSecondPids.length,
          6,
          `Expected rapid burst checkout to scale standby pool to max size 6 via staggered refills, found: ${afterSecondPids.join(', ')}`,
        );
        const remainingInitialAfterSecond = initialStandbyPids.filter((pid) =>
          afterSecondPids.includes(pid),
        );
        assert.equal(
          remainingInitialAfterSecond.length,
          0,
          `Expected back-to-back checkouts to consume both ready pre-warmed workers (initial: ${initialStandbyPids.join(', ')}, after second: ${afterSecondPids.join(', ')})`,
        );
        assert.equal(
          afterSecondPids.includes(firstRefillPids[0]!),
          true,
          `Expected ready-first checkout to keep the newly spawned refill worker (${firstRefillPids[0]}) in standby while consuming the ready pre-warmed worker`,
        );
      }

      // 3. Once checkout spacing exceeds the burst window, refill target resets to 2 (does not
      //    spawn a 6th replacement worker when 5 ready standby workers remain)
      await new Promise((resolve) => setTimeout(resolve, 220));
      const spacedCheck = await smokeTestInteractiveHtmlApp(verifierHtml);
      assert.equal(spacedCheck.ok, true, spacedCheck.error);
      if (process.platform !== 'win32') {
        const afterSpacedPids = await waitForSmokeWorkerPids((pids) => pids.length === 5, 300);
        await new Promise((resolve) => setTimeout(resolve, 60));
        const afterSpacedSettledPids = await listSmokeWorkerPids();
        assert.equal(
          afterSpacedPids.length,
          5,
          `Expected spaced checkout after burst window to reset refill target to 2 without refilling back to 6, found: ${afterSpacedPids.join(', ')}`,
        );
        assert.equal(
          afterSpacedSettledPids.length,
          5,
          `Expected no delayed replacement spawn after spaced checkout, found: ${afterSpacedSettledPids.join(', ')}`,
        );
      }

      // 4. Cold-spawn fallback when pool is empty and under concurrent burst
      disposeSmokeTestWorkerPool();
      const burstOkHtml =
        '<!DOCTYPE html><html><body><canvas id="c"></canvas><script>const ctx = document.getElementById("c").getContext("2d"); ctx.fillRect(0, 0, 10, 10);</script></body></html>';
      const burstFailHtml =
        '<!DOCTYPE html><html><body><script>const x = null;\nx.boom();</script></body></html>';

      const [r1, r2, r3] = await Promise.all([
        smokeTestInteractiveHtmlApp(burstOkHtml),
        smokeTestInteractiveHtmlApp(burstFailHtml),
        smokeTestInteractiveHtmlApp(burstOkHtml),
      ]);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, false);
      assert.match(r2.error ?? '', /TypeError/);
      assert.match(r2.error ?? '', /script line 2/);
      assert.equal(r3.ok, true);

      // 5. Zero leftover standby or exiting worker processes after disposeSmokeTestWorkerPool(),
      //    and queued staggered refill timers are cancelled cleanly
      warmSmokeTestWorkerPool();
      disposeSmokeTestWorkerPool();
      await new Promise((resolve) => setTimeout(resolve, 100));

      if (process.platform !== 'win32') {
        const leftoverWorkers = await listSmokeWorkerPids();
        assert.equal(
          leftoverWorkers.length,
          0,
          `Expected zero leftover smoke-test workers after disposeSmokeTestWorkerPool(), found: ${leftoverWorkers.join(', ')}`,
        );
      }
    } finally {
      disposeSmokeTestWorkerPool();
    }
  });

  it('smokeTestInteractiveHtmlApp defers burst refills without blocking checkout, resolves on stdout frame, and cancels pending refill timers and exiting workers on disposal', async () => {
    const listSmokeWorkerPids = async (): Promise<number[]> => {
      const psOutput = await new Promise<string>((resolve) => {
        execFile(
          'ps',
          ['-ww', '-A', '-o', 'pid=,ppid=,args='],
          { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
          (_err, stdout) => {
            resolve(stdout ?? '');
          },
        );
      });
      return psOutput
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((trimmed) => {
          if (!trimmed) return false;
          const parts = trimmed.split(/\s+/);
          const ppid = Number(parts[1]);
          return ppid === process.pid && trimmed.includes('hi0-smoke-bootstrap.js');
        })
        .map((trimmed) => Number(trimmed.split(/\s+/)[0]));
    };

    try {
      disposeSmokeTestWorkerPool();
      warmSmokeTestWorkerPool();
      await new Promise((resolve) => setTimeout(resolve, 200));

      const okHtml =
        '<!DOCTYPE html><html><body><div id="app"></div><script>document.getElementById("app").textContent = "ready";</script></body></html>';
      const errHtml =
        '<!DOCTYPE html><html><body><script>throw new RangeError("frame-delimited error");</script></body></html>';

      // Two back-to-back checkouts trigger burst refill (target 6) asynchronously.
      // Calling disposeSmokeTestWorkerPool() immediately must cancel queued staggered refill
      // timers and terminate any exiting workers so zero workers spawn or linger afterwards.
      const res1 = await smokeTestInteractiveHtmlApp(okHtml);
      assert.equal(res1.ok, true, res1.error);
      const res2 = await smokeTestInteractiveHtmlApp(errHtml);
      assert.equal(res2.ok, false);
      assert.match(res2.error ?? '', /RangeError: frame-delimited error/);

      // Immediately dispose right after burst checkout before staggered refills finish
      disposeSmokeTestWorkerPool();

      // Wait longer than the full staggered refill window (5 * 15ms = 75ms) to confirm no late spawns
      await new Promise((resolve) => setTimeout(resolve, 160));
      if (process.platform !== 'win32') {
        const leftover = await listSmokeWorkerPids();
        assert.equal(
          leftover.length,
          0,
          `Expected disposeSmokeTestWorkerPool() right after burst checkout to cancel refill timers and kill exiting workers, found: ${leftover.join(', ')}`,
        );
      }
    } finally {
      disposeSmokeTestWorkerPool();
    }
  });

  it('keeps main-thread event-loop delay below 5 ms during warmSmokeTestWorkerPool and smokeTestInteractiveHtmlApp runs', async () => {
    const okHtml = '<!DOCTYPE html><html><body><canvas id="c"></canvas><script>document.getElementById("c").getContext("2d").fillRect(0, 0, 10, 10);</script></body></html>';
    const syncCallMs: number[] = [], p50DelaysMs: number[] = [];
    try {
      disposeSmokeTestWorkerPool(); warmSmokeTestWorkerPool(); assert.equal((await smokeTestInteractiveHtmlApp(okHtml)).ok, true);
      for (let i = 0; i < 3; i += 1) {
        const monitor = process.platform !== 'win32' ? monitorEventLoopDelay({ resolution: 1 }) : null;
        monitor?.enable(); const t0 = performance.now();
        warmSmokeTestWorkerPool(4); const runPromise = smokeTestInteractiveHtmlApp(okHtml); syncCallMs.push(performance.now() - t0);
        const res = await runPromise; await new Promise((resolve) => setTimeout(resolve, 60));
        monitor?.disable(); assert.equal(res.ok, true, res.error);
        if (monitor) p50DelaysMs.push(monitor.percentile(50) / 1e6);
      }
      const medianSyncMs = [...syncCallMs].sort((a, b) => a - b)[1]!;
      assert.ok(medianSyncMs < 5, `Expected median sync call duration < 5 ms, got ${medianSyncMs.toFixed(2)} ms (${syncCallMs.map((v) => v.toFixed(2)).join(', ')})`);
      if (p50DelaysMs.length > 0) assert.ok([...p50DelaysMs].sort((a, b) => a - b)[1]! < 5, `Expected median p50 event-loop delay < 5 ms (${p50DelaysMs.map((v) => v.toFixed(2)).join(', ')})`);
    } finally { disposeSmokeTestWorkerPool(); }
  });

  it('configures pure gemini-live-duplex-1 WebRTC with thinking_level="medium" default (and supports explicit override) without hard-cutting overlapping full-duplex speech', async () => {
    const createBodies: Array<Record<string, unknown>> = [];
    const fetchMock: typeof fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      createBodies.push(parsed);
      return new Response(
        JSON.stringify({ id: `int_test_${createBodies.length}`, status: 'idle' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const duplexTransport = new GeminiLiveDuplexTransport({
      model: 'gemini-live-duplex-1',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeWebRtcKey_02',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
    });
    const duplexEvents: ManagedDuplexAudioEvent[] = [];
    duplexTransport.subscribe((ev) => duplexEvents.push(ev));

    await duplexTransport.prepareWebRtcInteraction(
      { sessionId: 'msess_duplex', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_duplex', isRunning: false, recentMessages: [] }),
    );
    duplexTransport.attachWebRtcDataChannelBridge(() => true);
    assert.equal(createBodies[0]?.model, 'gemini-live-duplex-1');
    const duplexGenCfg = createBodies[0]?.generation_config as Record<string, unknown>;
    assert.equal(duplexGenCfg?.thinking_level, 'medium');
    assert.deepEqual(duplexGenCfg?.audio_config, {
      standby_config: { idle_timeout_seconds: 30 },
    });
    assert.equal('vad_mode' in ((duplexGenCfg?.audio_config as Record<string, unknown>) ?? {}), false);

    duplexTransport.handleExternalUpstreamEvent({ event_type: 'output.audio.start' });
    duplexTransport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_du1',
      source: 'user',
    });
    assert.equal(
      duplexEvents.filter((e) => e.type === 'audio.barge_in').length,
      0,
      'Duplex 1 full-duplex overlapping speech must not hard-cut on user transcript start',
    );
  });

  it('renegotiates WebRTC voice switches cleanly without prematurely muting old voice or emitting illegal mid-session input frames', async () => {
    let resolveSecondCreate: (() => void) | null = null;
    let createCalls = 0;
    const fetchMock: typeof fetch = async () => {
      createCalls += 1;
      if (createCalls === 2) {
        await new Promise<void>((r) => {
          resolveSecondCreate = r;
        });
      }
      return new Response(
        JSON.stringify({ id: `int_voice_${createCalls}`, status: 'idle' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const renegotiates: Array<{ interactionId: string; announcePrompt?: string }> = [];
    const sentDcPayloads: Array<Record<string, unknown>> = [];
    const events: ManagedDuplexAudioEvent[] = [];

    const transport = new GeminiLiveDuplexTransport({
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeVoiceSwitchKey',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      onWebRtcRenegotiate: (info) => renegotiates.push(info),
    });
    transport.subscribe((ev) => events.push(ev));

    await transport.prepareWebRtcInteraction(
      { sessionId: 'msess_vs', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_vs', isRunning: false, recentMessages: [] }),
    );
    transport.attachWebRtcDataChannelBridge((p) => {
      sentDcPayloads.push(p);
      return true;
    });

    // Kick off WebRTC voice switch while old voice is finishing its confirmation sentence
    const switchPromise = transport.switchVoice('Puck', {
      announce: true,
      userTranscript: '换个音色吧',
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      events.filter((e) => e.type === 'audio.barge_in').length,
      0,
      'Must NOT prematurely emit audio.barge_in while prepareWebRtcInteraction is still in flight',
    );

    resolveSecondCreate!();
    assert.equal(await switchPromise, true);
    assert.equal(renegotiates.length, 1);

    transport.attachWebRtcDataChannelBridge(
      (p) => {
        sentDcPayloads.push(p);
        return true;
      },
      { emitReady: false },
    );
    transport.handleExternalUpstreamEvent({ event_type: 'interaction.connected' });
    assert.equal(
      sentDcPayloads.filter((p) => p.event_type === 'input').length,
      0,
      'Duplex 1 WebRTC must never emit illegal mid-session event_type="input" frames',
    );
    await transport.detach();
  });

  it('[repro:reconnect-zombie] retries up to configured limit on failed reconnect and emits one terminal abnormal audio.closed', async () => {
    let wsAttempts = 0;
    let firstPeer: MockWsPeer | null = null;
    const mockServer = await startMockWsServer((peer, hooks) => {
      wsAttempts += 1;
      if (wsAttempts === 1) {
        firstPeer = peer;
        hooks.onJson((msg) => {
          if (msg.event_type === 'interaction.create') {
            peer.sendJson({ interaction_id: 'v1_zombie_1', event_type: 'interaction.created' });
          }
        });
        return;
      }
      // Every reconnect attempt fails during setup
      peer.close(1011, 'Upstream backend unavailable');
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      maxReconnectAttempts: 3,
      reconnectBaseDelayMs: 20,
      reconnectMaxDelayMs: 60,
      reconnectJitterRatio: 0,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeZombieTestKey',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.attach(
      { sessionId: 'msess_zombie_01' },
      () => ({ sessionId: 'msess_zombie_01', isRunning: false, recentMessages: [] }),
    );
    assert.equal(transport.connected, true);
    assert.equal(transport.state, 'connected');

    // Trigger server-side requires_reconnection; all 3 retries fail
    firstPeer!.sendJson({ event_type: 'interaction.requires_reconnection' });

    await waitForCondition(
      () => events.some((e) => e.type === 'audio.closed'),
      2_500,
      'terminal audio.closed after reconnect exhaustion',
    );

    // 1 initial + 3 bounded retry attempts = 4 total WS attempts
    assert.equal(wsAttempts, 4);
    assert.equal(transport.connected, false);
    assert.equal(transport.state, 'closed');

    const reconnectingEvents = events.filter((e) => e.type === 'audio.reconnecting');
    assert.equal(reconnectingEvents.length, 3);
    assert.deepEqual(
      reconnectingEvents.map((e) => (e.type === 'audio.reconnecting' ? e.attempt : 0)),
      [1, 2, 3],
    );

    const errorEvents = events.filter((e) => e.type === 'audio.error');
    assert.equal(errorEvents.length, 1);

    const closedEvents = events.filter((e) => e.type === 'audio.closed');
    assert.equal(closedEvents.length, 1);
    const closedEv = closedEvents[0]!;
    assert.equal(closedEv.type, 'audio.closed');
    if (closedEv.type === 'audio.closed') {
      assert.equal(closedEv.closeKind, 'abnormal');
      assert.equal(closedEv.code, 1011);
    }
  });

  it('recovers automatically from unexpected upstream WebSocket close and drains buffered microphone audio', async () => {
    let wsAttempts = 0;
    let firstPeer: MockWsPeer | null = null;
    const secondPeerAudio: string[] = [];

    const mockServer = await startMockWsServer((peer, hooks) => {
      wsAttempts += 1;
      const attemptNum = wsAttempts;
      if (attemptNum === 1) {
        firstPeer = peer;
      }
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          if (attemptNum === 2) {
            // Simulate one transient failure before succeeding on attempt 3
            peer.close(1011, 'Transient restart');
            return;
          }
          peer.sendJson({
            interaction_id: `v1_recover_${attemptNum}`,
            event_type: 'interaction.created',
          });
        } else if (msg.event_type === 'input.audio.append' && attemptNum === 3) {
          if (typeof msg.data === 'string' && msg.data !== GEMINI_LIVE_VAD_PRIME_40MS_BASE64 && msg.data !== GEMINI_LIVE_SILENCE_20MS_BASE64) {
            secondPeerAudio.push(msg.data);
          }
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      maxReconnectAttempts: 3,
      reconnectBaseDelayMs: 25,
      reconnectMaxDelayMs: 80,
      reconnectJitterRatio: 0,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeRecoverKey',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.attach(
      { sessionId: 'msess_recover_01' },
      () => ({ sessionId: 'msess_recover_01', isRunning: false, recentMessages: [] }),
    );
    assert.equal(events.filter((e) => e.type === 'audio.ready').length, 1);

    // Unexpected upstream socket drop (code 1006 / 1011)
    firstPeer!.close(1011, 'Transient network drop');

    await waitForCondition(
      () => events.some((e) => e.type === 'audio.reconnecting'),
      1_500,
      'audio.reconnecting emitted on unexpected close',
    );
    assert.equal(transport.state, 'reconnecting');

    // Buffer microphone speech while reconnecting
    const bufferedSpeech = Buffer.alloc(1_280, 0x33);
    transport.sendAudioFrame({
      pcm16: bufferedSpeech,
      sampleRateHz: 16_000,
      channels: 1,
      timestamp: Date.now(),
    });

    await waitForCondition(
      () => events.filter((e) => e.type === 'audio.ready').length >= 2,
      2_500,
      'second audio.ready after automatic recovery',
    );

    assert.equal(transport.connected, true);
    assert.equal(transport.state, 'connected');
    assert.equal(events.filter((e) => e.type === 'audio.closed').length, 0);
    assert.equal(wsAttempts, 3);

    await waitForCondition(
      () => secondPeerAudio.some((b64) => b64 === bufferedSpeech.toString('base64')),
      1_500,
      'buffered speech drained to recovered socket',
    );

    await transport.detach();
  });

  it('does not retry non-retryable auth failures (1008 / invalid API key) and emits abnormal audio.closed immediately', async () => {
    let wsAttempts = 0;
    let firstPeer: MockWsPeer | null = null;

    const mockServer = await startMockWsServer((peer, hooks) => {
      wsAttempts += 1;
      firstPeer = peer;
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          peer.sendJson({ interaction_id: 'v1_auth_1', event_type: 'interaction.created' });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      maxReconnectAttempts: 3,
      reconnectBaseDelayMs: 20,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeAuthFailKey',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.attach(
      { sessionId: 'msess_auth_01' },
      () => ({ sessionId: 'msess_auth_01', isRunning: false, recentMessages: [] }),
    );

    firstPeer!.close(1008, 'API key not valid');

    await waitForCondition(
      () => events.some((e) => e.type === 'audio.closed'),
      1_500,
      'immediate abnormal audio.closed on auth failure',
    );

    assert.equal(wsAttempts, 1, 'Auth failure must not trigger automatic reconnect attempts');
    assert.equal(events.filter((e) => e.type === 'audio.reconnecting').length, 0);
    assert.equal(transport.state, 'closed');
    const closedEv = events.find((e) => e.type === 'audio.closed');
    assert.ok(closedEv && closedEv.type === 'audio.closed');
    assert.equal(closedEv.closeKind, 'abnormal');
    assert.equal(closedEv.code, 1008);
  });

  it('guarantees detach() during switchVoice or prepareWebRtcInteraction leaves transport closed with zero subsequent sockets', async () => {
    // Part A: detach() during WebSocket switchVoice
    let wsAttempts = 0;
    const mockServer = await startMockWsServer((peer, hooks) => {
      wsAttempts += 1;
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create' && wsAttempts === 1) {
          peer.sendJson({ interaction_id: 'v1_sw_1', event_type: 'interaction.created' });
        }
        // Hold second handshake open without responding so switchVoice is in flight
      });
    });
    cleanups.push(() => mockServer.close());

    const wsTransport = new GeminiLiveDuplexTransport({
      handshakeTimeoutMs: 5_000,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeDetachSwitchKey',
        baseUrl: mockServer.baseUrl,
      }),
    });

    await wsTransport.attach(
      { sessionId: 'msess_detach_sw', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_detach_sw', isRunning: false, recentMessages: [] }),
    );
    const switchPromise = wsTransport.switchVoice('Puck');
    await waitForCondition(() => wsAttempts === 2, 1_500, 'second socket opened for switchVoice');

    await wsTransport.detach();
    const switchOk = await switchPromise;
    assert.equal(switchOk, false);
    assert.equal(wsTransport.state, 'closed');
    assert.equal(wsTransport.connected, false);
    const attemptsAfterDetach = wsAttempts;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(wsAttempts, attemptsAfterDetach, 'No subsequent sockets may open after detach()');

    // Part B: detach() while prepareWebRtcInteraction is in flight
    let resolveFetch: (() => void) | null = null;
    const fetchMock: typeof fetch = async () => {
      await new Promise<void>((r) => {
        resolveFetch = r;
      });
      return new Response(JSON.stringify({ id: 'int_late_01', status: 'idle' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const rtcTransport = new GeminiLiveDuplexTransport({
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeDetachRtcKey',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
    });

    const prepPromise = rtcTransport.prepareWebRtcInteraction(
      { sessionId: 'msess_detach_rtc', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_detach_rtc', isRunning: false, recentMessages: [] }),
    );
    await waitForCondition(() => resolveFetch !== null, 1_500, 'prepareWebRtcInteraction fetch started');

    await rtcTransport.detach();
    assert.equal(rtcTransport.state, 'closed');
    resolveFetch!();

    await assert.rejects(prepPromise, /aborted/i);
    assert.equal(rtcTransport.state, 'closed');
    assert.equal(rtcTransport.currentInteractionId, null);

    // Calling prepareWebRtcInteraction again after detach must stay rejected and closed
    await assert.rejects(
      rtcTransport.prepareWebRtcInteraction(
        { sessionId: 'msess_detach_rtc', voiceName: 'Aoede' },
        () => ({ sessionId: 'msess_detach_rtc', isRunning: false, recentMessages: [] }),
      ),
      /aborted/i,
    );
    assert.equal(rtcTransport.state, 'closed');
  });

  it('transitions to closed and emits abnormal audio.closed when switchVoice fails terminally', async () => {
    let wsAttempts = 0;
    const mockServer = await startMockWsServer((peer, hooks) => {
      wsAttempts += 1;
      if (wsAttempts === 1) {
        hooks.onJson((msg) => {
          if (msg.event_type === 'interaction.create') {
            peer.sendJson({ interaction_id: 'v1_sw_fail_1', event_type: 'interaction.created' });
          }
        });
        return;
      }
      peer.close(1011, 'Voice swap upstream error');
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeSwitchFailKey',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.attach(
      { sessionId: 'msess_sw_fail', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_sw_fail', isRunning: false, recentMessages: [] }),
    );

    const ok = await transport.switchVoice('Puck');
    assert.equal(ok, false);
    assert.equal(transport.state, 'closed');
    assert.equal(transport.connected, false);
    assert.equal(events.filter((e) => e.type === 'audio.error').length, 1);
    const closedEvents = events.filter((e) => e.type === 'audio.closed');
    assert.equal(closedEvents.length, 1);
    if (closedEvents[0]?.type === 'audio.closed') {
      assert.equal(closedEvents[0].closeKind, 'abnormal');
      assert.equal(closedEvents[0].code, 1011);
    }
  });

  it('rolls back WebRTC switchVoice non-fatally on HTTP 503 without closing the active call', async () => {
    const apiKey = 'AIzaSyWebRtcSwitch503Secret';
    let postCount = 0;
    const fetchMock: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/interactions')) {
        postCount += 1;
        if (postCount === 1) {
          return new Response(JSON.stringify({ id: 'int_rtc_503_1', status: 'idle' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (postCount === 2) {
          return new Response(
            JSON.stringify({
              error: { message: `Service Unavailable (key=${apiKey})` },
            }),
            {
              status: 503,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
        return new Response(JSON.stringify({ id: 'int_rtc_503_2', status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: { message: 'unexpected url' } }), { status: 404 });
    };

    const renegotiates: Array<{ interactionId: string; model: string; voice: string }> = [];
    const transport = new GeminiLiveDuplexTransport({
      model: 'gemini-live-1',
      fetchImpl: fetchMock,
      onWebRtcRenegotiate: (payload) => renegotiates.push(payload),
      resolveCredentials: () => ({
        apiKey,
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.prepareWebRtcInteraction(
      { sessionId: 'msess_rtc_503', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_rtc_503', isRunning: false, recentMessages: [] }),
    );
    transport.attachWebRtcDataChannelBridge(() => true);
    assert.equal(transport.state, 'connected');
    assert.equal(transport.currentVoiceName, 'Aoede');

    const failedOk = await transport.switchVoice('Puck');
    assert.equal(failedOk, false);
    assert.equal(transport.state, 'connected');
    assert.equal(transport.connected, true);
    assert.equal(transport.currentVoiceName, 'Aoede');
    assert.equal(renegotiates.length, 0);
    assert.equal(events.filter((e) => e.type === 'audio.closed').length, 0);
    const errorEvents = events.filter((e) => e.type === 'audio.error');
    assert.equal(errorEvents.length, 1);
    if (errorEvents[0]?.type === 'audio.error') {
      assert.equal(errorEvents[0].error.includes(apiKey), false);
    }

    // Retrying once upstream recovers must succeed cleanly on the same session
    const retryOk = await transport.switchVoice('Puck');
    assert.equal(retryOk, true);
    assert.equal(transport.state, 'connecting');
    assert.equal(transport.currentVoiceName, 'Puck');
    assert.equal(renegotiates.length, 1);
    assert.equal(renegotiates[0]?.interactionId, 'int_rtc_503_2');
    assert.equal(renegotiates[0]?.voice, 'Puck');
  });

  it('exits silently without closing WebSocket fallback when resetWebRtcBridgeOnly runs during in-flight WebRTC switchVoice', async () => {
    const mockServer = await startMockWsServer((peer, hooks) => {
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          peer.sendJson({ interaction_id: 'v1_ws_fb_after_rtc_sw', event_type: 'interaction.created' });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    let postCount = 0;
    let releaseSecondFetch: (() => void) | null = null;
    const fetchMock: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/interactions')) {
        postCount += 1;
        if (postCount === 1) {
          return new Response(JSON.stringify({ id: 'int_rtc_fb_race_1', status: 'idle' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        await new Promise<void>((resolve) => {
          releaseSecondFetch = resolve;
        });
        return new Response(JSON.stringify({ id: 'int_rtc_fb_race_stale', status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: { message: 'unexpected url' } }), { status: 404 });
    };

    const renegotiates: Array<{ interactionId: string; model: string; voice: string }> = [];
    const transport = new GeminiLiveDuplexTransport({
      model: 'gemini-live-1',
      fetchImpl: fetchMock,
      onWebRtcRenegotiate: (payload) => renegotiates.push(payload),
      resolveCredentials: () => ({
        apiKey: 'AIzaSyWebRtcFallbackRaceKey',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.prepareWebRtcInteraction(
      { sessionId: 'msess_rtc_fb_race', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_rtc_fb_race', isRunning: false, recentMessages: [] }),
    );
    transport.attachWebRtcDataChannelBridge(() => true);
    assert.equal(transport.state, 'connected');

    const switchPromise = transport.switchVoice('Puck');
    await waitForCondition(
      () => releaseSecondFetch !== null,
      1_500,
      'in-flight WebRTC switchVoice fetch started',
    );

    // Concurrent fallback resets WebRTC bridge and attaches WebSocket transport
    transport.resetWebRtcBridgeOnly();
    await transport.attach(
      { sessionId: 'msess_rtc_fb_race', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_rtc_fb_race', isRunning: false, recentMessages: [] }),
    );
    assert.equal(transport.state, 'connected');
    assert.equal(transport.transportKind, 'websocket');

    // Stale WebRTC prepare settles after fallback -> must exit silently
    releaseSecondFetch!();
    const switchOk = await switchPromise;
    assert.equal(switchOk, false);
    assert.equal(transport.state, 'connected');
    assert.equal(transport.connected, true);
    assert.equal(transport.transportKind, 'websocket');
    assert.equal(transport.currentVoiceName, 'Aoede');
    assert.equal(events.filter((e) => e.type === 'audio.error').length, 0);
    assert.equal(events.filter((e) => e.type === 'audio.closed').length, 0);
    assert.equal(renegotiates.length, 0);
  });

  it('overlaps WebSocket dialing with parallel lightweight metadata in attach, reconnect, and voice switch, and delivers legacy stageFrame asynchronously', async () => {
    const peers: MockWsPeer[] = [];
    const createPayloads: Record<string, unknown>[] = [];
    const videoPayloads: Record<string, unknown>[] = [];
    const snapshotOptsSeen: Array<{ includeStageFrame?: boolean } | undefined> = [];
    let captureStageFrameCalls = 0;
    let dialStartedBeforeMetadataSettled = false;
    let metadataResolved = false;
    let snapshotStartedAt = 0;
    let extrasStartedAt = 0;
    let maxParallelOverlapMs = 0;

    const mockServer = await startMockWsServer((peer, hooks) => {
      peers.push(peer);
      if (!metadataResolved) {
        dialStartedBeforeMetadataSettled = true;
      }
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          createPayloads.push(msg);
          peer.sendJson({
            interaction_id: `int_overlap_${createPayloads.length}`,
            event_type: 'interaction.created',
          });
        } else if (msg.event_type === 'input.video.append') {
          videoPayloads.push(msg);
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyOverlapMetadataTest_01',
        baseUrl: mockServer.baseUrl,
      }),
      workerBridge: {
        dispatchOrSteer: async ({ sessionId }) => ({
          accepted: true,
          sessionId,
          action: 'dispatched',
          status: 'running',
        }),
        stopWorker: async (sessionId) => ({
          stopped: true,
          sessionId,
          status: 'cancelled',
        }),
        getStageExtras: async () => {
          extrasStartedAt = Date.now();
          await new Promise((r) => setTimeout(r, 60));
          return {
            openWindows: [{ appId: 'browser', title: 'Docs', active: true }],
            userContextBlock: 'User prefers concise technical answers.',
            approximateLocation: 'San Francisco, CA',
          };
        },
      },
    });
    cleanups.push(() => transport.detach());

    const getSnapshot = async (opts?: { includeStageFrame?: boolean }) => {
      snapshotOptsSeen.push(opts);
      snapshotStartedAt = Date.now();
      if (opts?.includeStageFrame !== false) {
        captureStageFrameCalls += 1;
      }
      await new Promise((r) => setTimeout(r, 60));
      metadataResolved = true;
      if (extrasStartedAt > 0 && snapshotStartedAt > 0) {
        maxParallelOverlapMs = Math.max(
          maxParallelOverlapMs,
          Math.abs(extrasStartedAt - snapshotStartedAt),
        );
      }
      return {
        sessionId: 'msess_overlap',
        isRunning: true,
        recentMessages: [],
        activeTurn: {
          sessionId: 'msess_overlap',
          turnId: 't_1',
          messageId: 'm_1',
          promptText: 'test',
          phase: 'executing_tool',
          startedAt: Date.now() - 1_000,
          elapsedMs: 1_000,
          accumulatedThought: '',
          accumulatedText: '',
          activeTool: { callId: 'call_1', toolName: 'shell', startedAt: Date.now() - 500, elapsedMs: 500 },
          completedTools: [],
        },
      } satisfies ManagedLiveExecutionSnapshot;
    };

    // 1. Cold attach: WS dial overlaps metadata, zero screenshot captures, full grounding preserved
    await transport.attach({ sessionId: 'msess_overlap', voiceName: 'Aoede' }, getSnapshot);
    assert.equal(captureStageFrameCalls, 0, 'attach must never trigger captureStageFrame');
    assert.deepEqual(snapshotOptsSeen[0], { includeStageFrame: false });
    assert.equal(
      dialStartedBeforeMetadataSettled,
      true,
      'WebSocket dial must begin concurrently before metadata settles',
    );
    assert.ok(
      maxParallelOverlapMs < 40,
      `getSnapshot and getStageExtras must start in parallel (delta=${maxParallelOverlapMs}ms)`,
    );

    const sysInst = String(createPayloads[0]?.system_instruction ?? '');
    assert.match(sysInst, /worker_running: true/);
    assert.match(sysInst, /active_tool: shell/);
    assert.match(sysInst, /open_windows_count: 1/);
    assert.match(sysInst, /User prefers concise technical answers\./);
    assert.doesNotMatch(sysInst, /Usual language:/i);
    assert.match(sysInst, /bilingual in Chinese and English/i);
    assert.match(sysInst, /approximate_location: San Francisco, CA/);

    // 2. handleRequiresReconnection: parallel metadata + { includeStageFrame: false }
    snapshotStartedAt = 0;
    extrasStartedAt = 0;
    const reconnectStart = Date.now();
    peers[0]!.sendJson({ event_type: 'interaction.requires_reconnection' });
    await waitForCondition(
      () => createPayloads.length >= 2 && transport.connected,
      1_500,
      'reconnect interaction.create and connected state',
    );
    const reconnectElapsed = Date.now() - reconnectStart;
    assert.equal(captureStageFrameCalls, 0, 'reconnect must never trigger captureStageFrame');
    assert.deepEqual(snapshotOptsSeen[1], { includeStageFrame: false });
    assert.ok(
      Math.abs(extrasStartedAt - snapshotStartedAt) < 40,
      'handleRequiresReconnection must invoke getSnapshot and getStageExtras in parallel',
    );
    assert.ok(
      reconnectElapsed < 500,
      `reconnect should complete quickly with parallel metadata (took ${reconnectElapsed}ms)`,
    );

    // 3. Voice switch: parallel metadata + { includeStageFrame: false }
    snapshotStartedAt = 0;
    extrasStartedAt = 0;
    const switched = await transport.switchVoice('Puck', { announce: false });
    assert.equal(switched, true);
    assert.equal(captureStageFrameCalls, 0, 'voice switch must never trigger captureStageFrame');
    assert.deepEqual(snapshotOptsSeen[2], { includeStageFrame: false });
    assert.ok(
      Math.abs(extrasStartedAt - snapshotStartedAt) < 40,
      'switchVoice must invoke getSnapshot and getStageExtras in parallel',
    );
    await transport.detach();

    // 4. Backward compatibility: custom getSnapshot ignoring options and returning stageFrame
    // delivers stageFrame asynchronously via sendVideoFrame(frame, { force: true }) after handshake
    const legacyTransport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyLegacyStageFrameTest_01',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => legacyTransport.detach());

    const tinyJpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    await legacyTransport.attach({ sessionId: 'msess_legacy_frame' }, () => ({
      sessionId: 'msess_legacy_frame',
      isRunning: false,
      recentMessages: [],
      stageFrame: { mimeType: 'image/jpeg', data: tinyJpegB64 },
    }));
    await waitForCondition(
      () => videoPayloads.length >= 1,
      500,
      'async delivery of legacy stageFrame via sendVideoFrame',
    );
    assert.equal(videoPayloads[0]?.data, tinyJpegB64);
    await legacyTransport.detach();
  });

  it('clears buffered transcripts on output.interrupted with zero leaked text on subsequent turns', async () => {
    const events: ManagedDuplexAudioEvent[] = [];
    const transport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeInterruptKey',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
    });
    transport.subscribe((ev) => events.push(ev));

    // Attach via WebRTC DataChannel bridge so we can feed Interactions Live events synchronously
    transport.attachWebRtcDataChannelBridge(() => true, { emitReady: false });

    // Start a user transcript that gets interrupted before output.transcript.stop
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_interrupted',
      source: 'user',
    });
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_interrupted',
      source: 'user',
      text: 'stale interrupted words',
    });

    // Interrupt output -> must clear this.transcripts
    transport.handleExternalUpstreamEvent({ event_type: 'output.interrupted' });
    assert.ok(events.some((e) => e.type === 'audio.barge_in'));

    const beforeNextTurnCount = events.length;
    // A late stop for the interrupted transcript_id must NOT emit stale text
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.stop',
      transcript_id: 'tr_interrupted',
    });
    assert.equal(
      events.slice(beforeNextTurnCount).filter((e) => e.type === 'audio.transcript.input').length,
      0,
      'Late output.transcript.stop after output.interrupted must not leak stale transcript',
    );

    // Subsequent turn reusing the same transcript_id starts completely clean
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_interrupted',
      source: 'user',
      text: 'fresh turn text',
    });
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.stop',
      transcript_id: 'tr_interrupted',
    });
    const freshFinal = events
      .slice(beforeNextTurnCount)
      .find((e) => e.type === 'audio.transcript.input' && e.final);
    assert.ok(freshFinal && freshFinal.type === 'audio.transcript.input');
    assert.equal(freshFinal.text, 'fresh turn text');

    // Missing `source` with `transcription_type` must resolve to 'user' (never misattributed as 'model'),
    // and modern `transcript_id` frames with NO source/role/transcription_type must be ignored instead of
    // polluting assistant output.
    const beforeSourceGuard = events.length;
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_user_no_source',
      transcription_type: 'interim',
      text: '往左滑',
    });
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_ambiguous_missing_source',
    });
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_ambiguous_missing_source',
      text: 'should not leak as model output',
    });
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.stop',
      transcript_id: 'tr_ambiguous_missing_source',
    });
    const guardSlice = events.slice(beforeSourceGuard);
    assert.equal(
      guardSlice.filter((e) => e.type === 'audio.transcript.output').length,
      0,
      'Missing source on modern transcript_id frames must never fall back to model output',
    );
    const inferredUser = guardSlice.find((e) => e.type === 'audio.transcript.input');
    assert.ok(inferredUser && inferredUser.type === 'audio.transcript.input');
    assert.equal(inferredUser.text, '往左滑');

    await transport.detach();
  });

  it('aborts in-flight prepareWebRtcInteraction fetch via options.signal and prevents late responses from overwriting WebSocket fallback state', async () => {
    let fetchSignalAborted = false;
    let resolveLateFetch: ((res: Response) => void) | null = null;

    const mockWs = await startMockWsServer((peer, hooks) => {
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          peer.sendJson({ event_type: 'interaction.created', interaction_id: 'int_ws_fallback_1' }, false);
        }
      });
    });
    after(async () => {
      await mockWs.close();
    });

    const transport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyTestAbortGuardKey',
        baseUrl: mockWs.baseUrl,
      }),
      fetchImpl: (async (_url, init) => {
        const sig = init?.signal;
        if (sig) {
          sig.addEventListener(
            'abort',
            () => {
              fetchSignalAborted = true;
            },
            { once: true },
          );
        }
        return new Promise<Response>((resolve) => {
          resolveLateFetch = resolve;
        });
      }) as typeof fetch,
    });

    let activeEpoch = 1;
    const abortController = new AbortController();
    const prepPromise = transport.prepareWebRtcInteraction(
      {
        sessionId: 'msess_late_guard',
        voiceName: 'Aoede',
        signal: abortController.signal,
        handshakeEpoch: 1,
        isEpochCurrent: () => activeEpoch === 1,
      },
      () => ({ sessionId: 'msess_late_guard', isRunning: false, recentMessages: [] }),
    );

    await new Promise((r) => setTimeout(r, 20));
    const triggerLateFetchResolve = resolveLateFetch as ((res: Response) => void) | null;
    assert.ok(triggerLateFetchResolve, 'prepareWebRtcInteraction fetch should be in flight');

    // Simulate fallback: abort setup, advance epoch, reset WebRTC bridge, and attach WebSocket
    activeEpoch = 2;
    abortController.abort(new Error('webrtc_fallback'));
    assert.equal(fetchSignalAborted, true, 'aborting options.signal must abort the in-flight REST fetch');
    transport.resetWebRtcBridgeOnly();
    await transport.attach(
      { sessionId: 'msess_late_guard', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_late_guard', isRunning: false, recentMessages: [] }),
    );
    assert.equal(transport.transportKind, 'websocket');
    assert.equal(transport.protocolMode, 'interactions_live');
    const modelBeforeLateResolve = transport.modelId;
    const interactionBeforeLateResolve = transport.currentInteractionId;

    // Even if the underlying fetch resolves late after abort, it must reject and NEVER overwrite transport state
    triggerLateFetchResolve(
      new Response(JSON.stringify({ id: 'int_late_overwrite_attempt' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    await assert.rejects(prepPromise, /aborted/i);
    assert.equal(transport.transportKind, 'websocket');
    assert.equal(transport.protocolMode, 'interactions_live');
    assert.equal(transport.modelId, modelBeforeLateResolve);
    assert.equal(transport.currentInteractionId, interactionBeforeLateResolve);
    await transport.detach();
  });

  it('bounds hung getStageExtras in loadConnectMetadata so voice handshake completes well within 3,800ms window', async () => {
    const receivedFrames: Array<Record<string, unknown>> = [];
    const server = await startMockWsServer((peer, hooks) => {
      hooks.onJson((parsed) => {
        receivedFrames.push(parsed);
        if (parsed.event_type === 'interaction.create') {
          peer.sendJson({ event_type: 'interaction.created', interaction_id: 'int_meta_timeout' });
        }
      });
    });
    cleanups.push(() => server.close());

    const transport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeMetadataTimeoutKey00001',
        baseUrl: server.baseUrl,
      }),
      connectMetadataTimeoutMs: 80,
      workerBridge: {
        dispatchOrSteer: async ({ sessionId }) => ({
          accepted: true,
          sessionId,
          action: 'dispatched',
          status: 'running',
        }),
        stopWorker: async () => ({
          stopped: false,
          sessionId: 'sess-meta-timeout',
          status: 'idle',
        }),
        getStageExtras: () => new Promise(() => {}),
      },
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));
    const startedAt = Date.now();
    await transport.attach(
      { sessionId: 'sess-meta-timeout' },
      async () => ({
        sessionId: 'sess-meta-timeout',
        isRunning: false,
        recentMessages: [],
      }),
    );
    const elapsedMs = Date.now() - startedAt;

    assert.ok(
      elapsedMs < 1_500,
      `expected handshake to complete well below 3,800ms when getStageExtras hangs, took ${elapsedMs}ms`,
    );
    assert.ok(
      events.some((ev) => ev.type === 'audio.ready'),
      'expected audio.ready after bounded metadata timeout',
    );
    assert.ok(
      receivedFrames.some((f) => f.event_type === 'interaction.create'),
      'expected interaction.create to be sent with fallback metadata',
    );

    await transport.detach();
  });

  it('queues switchVoice during WebSocket connecting without aborting attach() and drains after audio.ready', async () => {
    const receivedVoices: string[] = [];
    let releaseFirstHandshake: (() => void) | null = null;
    let connectCount = 0;

    const server = await startMockWsServer((peer, hooks) => {
      connectCount += 1;
      const myConn = connectCount;
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          const genCfg = msg.generation_config as
            | { speech_config?: Array<{ voice?: string }> }
            | undefined;
          const voice = genCfg?.speech_config?.[0]?.voice ?? '';
          receivedVoices.push(voice);
          if (myConn === 1) {
            releaseFirstHandshake = () => {
              peer.sendJson({
                event_type: 'interaction.created',
                interaction: { id: 'int_ws_mid_connect_1' },
              });
            };
          } else {
            peer.sendJson({
              event_type: 'interaction.created',
              interaction: { id: `int_ws_mid_connect_${myConn}` },
            });
          }
        }
      });
    });
    cleanups.push(() => server.close());

    const events: ManagedDuplexAudioEvent[] = [];
    const transport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeMidConnectWsKey',
        baseUrl: server.baseUrl,
      }),
    });
    cleanups.push(() => transport.detach());
    transport.subscribe((ev) => events.push(ev));

    const attachPromise = transport.attach(
      {
        sessionId: 'sess_mid_connect_ws',
        voiceName: 'Aoede',
      },
      () => ({
        sessionId: 'sess_mid_connect_ws',
        sessionTitle: 'Mid Connect WS',
        isRunning: false,
        recentMessages: [],
      }),
    );

    await waitForCondition(
      () => releaseFirstHandshake !== null,
      2_000,
      'first WebSocket handshake in flight',
    );
    assert.equal(transport.state, 'connecting');

    // Queue a voice switch while attach() is still connecting
    const queuedOk = await transport.switchVoice('Kore', { announce: false });
    assert.equal(queuedOk, true, 'mid-connect switchVoice must queue and return true');
    assert.equal(
      transport.state,
      'connecting',
      'mid-connect switchVoice must not overwrite connecting state',
    );

    // Release the initial handshake: attach() must resolve and then drain the queued voice switch
    releaseFirstHandshake!();
    await attachPromise;

    assert.ok(
      events.some((ev) => ev.type === 'audio.ready' && ev.sessionId === 'sess_mid_connect_ws'),
      'attach() must emit audio.ready',
    );
    assert.equal(
      events.some((ev) => ev.type === 'audio.error' || ev.type === 'audio.closed'),
      false,
      'mid-connect switchVoice must not emit audio.error or close transport',
    );

    await waitForCondition(
      () => transport.currentVoiceName === 'Kore' && transport.state === 'connected',
      2_000,
      'queued voice switch drained after attach()',
    );
    assert.deepEqual(receivedVoices, ['Aoede', 'Kore']);
    await transport.detach();
  });

  it('queues switchVoice during WebRTC connecting and preserves newer pendingVoiceSwitch across WebRTC renegotiation finally', async () => {
    const requestedVoices: string[] = [];
    const renegotiations: Array<{
      interactionId: string;
      model: string;
      voice: string;
      announcePrompt?: string;
    }> = [];
    let pendingFetchResolvers: Array<(res: Response) => void> = [];
    let reqCounter = 0;

    const transport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeRapidWebRtcKey',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      onWebRtcRenegotiate: (payload) => {
        renegotiations.push(payload);
      },
      fetchImpl: (async (_url, init) => {
        reqCounter += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          generation_config?: {
            speech_config?: Array<{ voice?: string }>;
          };
        };
        const voice = body.generation_config?.speech_config?.[0]?.voice ?? '';
        requestedVoices.push(voice);
        const myId = `int_rtc_voice_${reqCounter}`;
        return await new Promise<Response>((resolve) => {
          pendingFetchResolvers.push(resolve);
          if (reqCounter === 1 || reqCounter === 2 || reqCounter === 4) {
            resolve(
              new Response(JSON.stringify({ id: myId }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }),
            );
          }
        });
      }) as typeof fetch,
    });
    cleanups.push(() => transport.detach());

    const getSnap = (): ManagedLiveExecutionSnapshot => ({
      sessionId: 'sess_webrtc_rapid_voice',
      sessionTitle: 'Rapid WebRTC Voice',
      isRunning: false,
      recentMessages: [],
    });

    // Part A: Initial prepareWebRtcInteraction leaves transport in 'connecting' until bridge attaches.
    // Calling switchVoice('Kore') during 'connecting' queues it and drains on attachWebRtcDataChannelBridge().
    await transport.prepareWebRtcInteraction(
      { sessionId: 'sess_webrtc_rapid_voice', voiceName: 'Aoede' },
      getSnap,
    );
    assert.equal(transport.state, 'connecting');
    assert.equal(await transport.switchVoice('Kore', { announce: true }), true);
    assert.equal(renegotiations.length, 0, 'Must wait for bridge attach before renegotiating');

    transport.attachWebRtcDataChannelBridge(() => true, { emitReady: true });
    await waitForCondition(
      () => renegotiations.length === 1,
      2_000,
      'queued mid-connect WebRTC voice switch applied after attachWebRtcDataChannelBridge',
    );
    assert.equal(renegotiations[0]?.voice, 'Kore');

    // Complete renegotiation for 'Kore'
    transport.attachWebRtcDataChannelBridge(() => true, { emitReady: false });
    assert.equal(transport.state, 'connected');
    assert.equal(transport.currentVoiceName, 'Kore');

    // Part B: Issue switchVoice('Puck') (deferred fetch #3) and while in flight issue switchVoice('Fenrir').
    // pendingVoiceSwitch ('Fenrir') must survive finally and drain after Puck's renegotiation completes.
    const puckPromise = transport.switchVoice('Puck', { announce: true });
    await waitForCondition(
      () => requestedVoices.length === 3,
      2_000,
      'prepareWebRtcInteraction for Puck in flight',
    );
    assert.equal(transport.state, 'reconnecting');

    const fenrirQueued = await transport.switchVoice('Fenrir', { announce: true });
    assert.equal(fenrirQueued, true);

    // Resolve deferred fetch #3 for Puck
    pendingFetchResolvers[2]!(
      new Response(JSON.stringify({ id: 'int_rtc_voice_3' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    assert.equal(await puckPromise, true);
    assert.equal(renegotiations.length, 2);
    assert.equal(renegotiations[1]?.voice, 'Puck');
    assert.equal(
      renegotiations[1]?.announcePrompt,
      undefined,
      'Superseded intermediate WebRTC voice should omit announcePrompt',
    );
    assert.equal(transport.state, 'connecting');

    // Browser finishes renegotiating Puck -> attachWebRtcDataChannelBridge drains queued Fenrir!
    transport.attachWebRtcDataChannelBridge(() => true, { emitReady: false });
    await waitForCondition(
      () => renegotiations.length === 3,
      2_000,
      'queued Fenrir voice switch applied after Puck renegotiation completed',
    );
    assert.equal(renegotiations[2]?.voice, 'Fenrir');
    assert.deepEqual(requestedVoices, ['Aoede', 'Kore', 'Puck', 'Fenrir']);
    await transport.detach();
  });

  it('rebinds attachedOptions.sessionId via setSessionId for tools and lifecycle events on WebSocket and WebRTC while ignoring teardown states', async () => {
    const executedCapabilities: Array<{ name: string; sessionId: string }> = [];
    const toolTelemetry: GeminiLiveToolCallTelemetry[] = [];
    const sharedCapabilities = {
      toLiveFunctionSpecs: () => [
        {
          name: 'probe_session_tool',
          description: 'Test tool verifying active sessionId',
          parameters: { type: 'object', properties: {} },
        },
      ],
      get: (name: string) =>
        name === 'probe_session_tool' ? { name, exposure: 'both' as const } : undefined,
      execute: async (name: string, _args: Record<string, unknown>, ctx: { sessionId: string }) => {
        executedCapabilities.push({ name, sessionId: ctx.sessionId });
        return { ok: true, sessionId: ctx.sessionId };
      },
    };

    // Part A: WebSocket path
    let wsPeer: MockWsPeer | null = null;
    const server = await startMockWsServer((peer, hooks) => {
      wsPeer = peer;
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          peer.sendJson({
            event_type: 'interaction.created',
            interaction: { id: 'int_rebind_ws_1' },
          });
        }
      });
    });
    cleanups.push(() => server.close());

    const wsEvents: ManagedDuplexAudioEvent[] = [];
    const wsTransport = new GeminiLiveDuplexTransport({
      sharedCapabilities: sharedCapabilities as never,
      onToolCall: (t) => toolTelemetry.push(t),
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeRebindWsKey',
        baseUrl: server.baseUrl,
      }),
    });
    cleanups.push(() => wsTransport.detach());
    wsTransport.subscribe((ev) => wsEvents.push(ev));

    await wsTransport.attach(
      { sessionId: 'sess_ws_a', voiceName: 'Aoede' },
      () => ({
        sessionId: 'sess_ws_a',
        sessionTitle: 'WS A',
        isRunning: false,
        recentMessages: [],
      }),
    );

    assert.equal(wsTransport.setSessionId('sess_ws_b'), true);
    wsPeer!.sendJson({
      event_type: 'function_call',
      call_id: 'call_ws_1',
      name: 'probe_session_tool',
      arguments: {},
    });
    await waitForCondition(
      () => executedCapabilities.length === 1,
      2_000,
      'WS tool call executed with rebound sessionId',
    );
    assert.equal(executedCapabilities[0]?.sessionId, 'sess_ws_b');
    assert.ok(
      toolTelemetry.some((t) => t.callId === 'call_ws_1' && t.sessionId === 'sess_ws_b'),
      'onToolCall telemetry must carry rebound sessionId',
    );

    await wsTransport.detach();
    assert.ok(
      wsEvents.some((ev) => ev.type === 'audio.closed' && ev.sessionId === 'sess_ws_b'),
      'audio.closed must carry rebound sessionId',
    );
    assert.equal(
      wsTransport.setSessionId('sess_ws_after_close'),
      false,
      'setSessionId must be ignored when transport is closed',
    );

    // Part B: WebRTC path
    const rtcTransport = new GeminiLiveDuplexTransport({
      sharedCapabilities: sharedCapabilities as never,
      onToolCall: (t) => toolTelemetry.push(t),
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeRebindRtcKey',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      fetchImpl: (async () =>
        new Response(JSON.stringify({ id: 'int_rebind_rtc_1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    });
    cleanups.push(() => rtcTransport.detach());

    await rtcTransport.prepareWebRtcInteraction(
      { sessionId: 'sess_rtc_a', voiceName: 'Aoede' },
      () => ({
        sessionId: 'sess_rtc_a',
        sessionTitle: 'RTC A',
        isRunning: false,
        recentMessages: [],
      }),
    );
    rtcTransport.attachWebRtcDataChannelBridge(() => true, { emitReady: false });
    assert.equal(rtcTransport.setSessionId('sess_rtc_b'), true);

    rtcTransport.handleExternalUpstreamEvent({
      event_type: 'function_call',
      call_id: 'call_rtc_1',
      name: 'probe_session_tool',
      arguments: {},
    });
    await waitForCondition(
      () => executedCapabilities.length === 2,
      2_000,
      'WebRTC tool call executed with rebound sessionId',
    );
    assert.equal(executedCapabilities[1]?.sessionId, 'sess_rtc_b');
    assert.ok(
      toolTelemetry.some((t) => t.callId === 'call_rtc_1' && t.sessionId === 'sess_rtc_b'),
      'WebRTC onToolCall telemetry must carry rebound sessionId',
    );
    await rtcTransport.detach();
  });

  it('runBoundedReconnect refreshes credentials via resolveCredentials, scrubs refreshed keys, and caps per-candidate timeouts to maxReconnectElapsedMs', async () => {
    const initialKey = 'AIzaSyInitialReconnectKey111';
    const refreshedKey = 'AIzaSyRefreshedReconnectSecret999';
    const resolveCalls: string[] = [];
    const seenKeysOnConnect: string[] = [];
    let firstPeer: MockWsPeer | null = null;
    let connCount = 0;

    // Scenario A: Hanging reconnect candidates stay within maxReconnectElapsedMs and scrub refreshed API key
    const hangServer = await startMockWsServer((peer, hooks) => {
      connCount += 1;
      const myConn = connCount;
      const urlKey = new URL(peer.url, 'http://localhost').searchParams.get('key') ?? '';
      seenKeysOnConnect.push(urlKey);
      if (myConn === 1) {
        firstPeer = peer;
        hooks.onJson((msg) => {
          if (msg.event_type === 'interaction.create') {
            peer.sendJson({
              event_type: 'interaction.created',
              interaction: { id: 'int_budget_1' },
            });
          }
        });
      }
      // Subsequent connections intentionally hang (never reply to interaction.create / setup)
    });
    cleanups.push(() => hangServer.close());

    const eventsA: ManagedDuplexAudioEvent[] = [];
    const transportA = new GeminiLiveDuplexTransport({
      handshakeTimeoutMs: 1_500,
      maxReconnectAttempts: 3,
      maxReconnectElapsedMs: 550,
      reconnectBaseDelayMs: 20,
      reconnectJitterRatio: 0,
      resolveCredentials: (sid) => {
        resolveCalls.push(sid);
        return {
          apiKey: resolveCalls.length === 1 ? initialKey : refreshedKey,
          baseUrl: hangServer.baseUrl,
        };
      },
    });
    cleanups.push(() => transportA.detach());
    transportA.subscribe((ev) => eventsA.push(ev));

    await transportA.attach(
      { sessionId: 'sess_budget_initial', voiceName: 'Aoede' },
      () => ({
        sessionId: 'sess_budget_initial',
        sessionTitle: 'Budget Test',
        isRunning: false,
        recentMessages: [],
      }),
    );
    transportA.setSessionId('sess_budget_rebound');

    const dropAt = Date.now();
    firstPeer!.close(1011, `upstream dropped key=${refreshedKey}`);

    await waitForCondition(
      () => eventsA.some((ev) => ev.type === 'audio.closed'),
      2_500,
      'bounded reconnect terminated within budget',
    );
    const elapsedMs = Date.now() - dropAt;
    assert.ok(
      elapsedMs < 1_000,
      `runBoundedReconnect must stay near maxReconnectElapsedMs (550ms), took ${elapsedMs}ms`,
    );
    assert.ok(
      resolveCalls.length >= 2,
      `runBoundedReconnect must call resolveCredentials before reconnecting (calls=${resolveCalls.length})`,
    );
    assert.equal(
      resolveCalls[1],
      'sess_budget_rebound',
      'resolveCredentials must be invoked with the active rebound sessionId',
    );
    assert.ok(
      seenKeysOnConnect.includes(refreshedKey),
      'Reconnect candidates must use the refreshed API key',
    );
    for (const ev of eventsA) {
      const serialized = JSON.stringify(ev);
      assert.equal(
        serialized.includes(refreshedKey),
        false,
        'Refreshed API key must be scrubbed from emitted reconnect events',
      );
    }
    await transportA.detach();

    // Scenario B: Reconnect succeeds using refreshed credentials after rotation
    const rotatedKey = 'AIzaSyRotatedReconnectKey222';
    let successConn = 0;
    let firstSuccessPeer: MockWsPeer | null = null;
    const rotatedSeenKeys: string[] = [];
    const okServer = await startMockWsServer((peer, hooks) => {
      successConn += 1;
      const myConn = successConn;
      rotatedSeenKeys.push(new URL(peer.url, 'http://localhost').searchParams.get('key') ?? '');
      if (myConn === 1) {
        firstSuccessPeer = peer;
      }
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          peer.sendJson({
            event_type: 'interaction.created',
            interaction: { id: `int_rotated_${myConn}` },
          });
        }
      });
    });
    cleanups.push(() => okServer.close());

    let credCallsB = 0;
    const eventsB: ManagedDuplexAudioEvent[] = [];
    const transportB = new GeminiLiveDuplexTransport({
      maxReconnectAttempts: 2,
      maxReconnectElapsedMs: 2_000,
      reconnectBaseDelayMs: 20,
      reconnectJitterRatio: 0,
      resolveCredentials: () => {
        credCallsB += 1;
        return {
          apiKey: credCallsB === 1 ? initialKey : rotatedKey,
          baseUrl: okServer.baseUrl,
        };
      },
    });
    cleanups.push(() => transportB.detach());
    transportB.subscribe((ev) => eventsB.push(ev));

    await transportB.attach(
      { sessionId: 'sess_rotated_creds', voiceName: 'Aoede' },
      () => ({
        sessionId: 'sess_rotated_creds',
        sessionTitle: 'Rotated Creds',
        isRunning: false,
        recentMessages: [],
      }),
    );

    firstSuccessPeer!.close(1011, 'credential rotated');
    await waitForCondition(
      () => eventsB.filter((ev) => ev.type === 'audio.ready').length === 2,
      2_000,
      'reconnected with rotated credentials',
    );
    assert.deepEqual(rotatedSeenKeys, [initialKey, rotatedKey]);
    assert.equal(transportB.state, 'connected');
    await transportB.detach();
  });

  it('guards synchronous ws.send errors in sendAudioFrame and sendVideoFrame across interactions_live and webrtc modes', async () => {
    const tinyJpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    const pcmFrame = {
      pcm16: new Uint8Array(Buffer.alloc(640, 0x1a)),
      sampleRateHz: 16_000,
      channels: 1 as const,
      timestamp: Date.now(),
    };

    const createThrowingSocketFactory = () => {
      let shouldThrow = false;
      let throwCount = 0;
      const factory = () => {
        const listeners = new Map<string, Set<(ev: unknown) => void>>();
        const emit = (type: string, ev: unknown) => {
          for (const fn of [...(listeners.get(type) ?? [])]) {
            fn(ev);
          }
        };
        const sock = {
          readyState: 0,
          binaryType: 'arraybuffer',
          addEventListener(type: 'open' | 'message' | 'close' | 'error', fn: (ev: unknown) => void) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type)!.add(fn);
          },
          removeEventListener(type: 'open' | 'message' | 'close' | 'error', fn: (ev: unknown) => void) {
            listeners.get(type)?.delete(fn);
          },
          send(data: string | Uint8Array | ArrayBuffer) {
            if (shouldThrow) {
              throwCount += 1;
              throw new Error('WebSocket is not open: readyState 2 (CLOSING)');
            }
            const parsed = JSON.parse(String(data)) as Record<string, unknown>;
            if (parsed.event_type === 'interaction.create') {
              queueMicrotask(() => {
                if (sock.readyState === 1) {
                  emit('message', {
                    data: JSON.stringify({
                      interaction_id: 'int_close_race_test',
                      event_type: 'interaction.created',
                    }),
                  });
                }
              });
            }
          },
          close() {
            sock.readyState = 3;
          },
        };
        queueMicrotask(() => {
          if (sock.readyState === 0) {
            sock.readyState = 1;
            emit('open', {});
          }
        });
        return sock;
      };
      return {
        factory,
        enableThrow: () => {
          shouldThrow = true;
        },
        getThrowCount: () => throwCount,
      };
    };

    // 1. interactions_live mode
    const ilMock = createThrowingSocketFactory();
    const ilTransport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyCloseRaceTestIL_01',
        baseUrl: 'https://mock.local/v1beta',
      }),
      createWebSocket: ilMock.factory,
    });
    cleanups.push(() => ilTransport.detach());
    await ilTransport.attach({ sessionId: 'msess_close_race_il' }, () => ({
      sessionId: 'msess_close_race_il',
      isRunning: false,
      recentMessages: [],
    }));
    ilMock.enableThrow();
    assert.doesNotThrow(() => ilTransport.sendAudioFrame(pcmFrame));
    assert.equal(
      ilTransport.sendVideoFrame({ mimeType: 'image/jpeg', data: tinyJpegB64 }, { force: true }),
      false,
    );
    assert.equal(ilMock.getThrowCount(), 2);
    await ilTransport.detach();

    // 2. webrtc mode externalEventSender throw
    const webrtcTransport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyCloseRaceTestWebRtc_01',
        baseUrl: 'https://mock.local/v1beta',
      }),
    });
    cleanups.push(() => webrtcTransport.detach());
    webrtcTransport.attachWebRtcDataChannelBridge(
      () => {
        throw new Error('RTCDataChannel is closing');
      },
      { emitReady: false },
    );
    assert.equal(
      webrtcTransport.sendVideoFrame({ mimeType: 'image/jpeg', data: tinyJpegB64 }, { force: true }),
      false,
    );
    await webrtcTransport.detach();
  });

  it('stops flushing pre-connect audio queue immediately when ws.send throws without discarding remaining queued chunks', async () => {
    let failNextPreConnectChunk = true;
    let preConnectSendAttempts = 0;
    const deliveredAudioBase64: string[] = [];

    const transport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyPreConnectThrowTest_01',
        baseUrl: 'https://mock.local/v1beta',
      }),
      createWebSocket: () => {
        const listeners = new Map<string, Set<(ev: unknown) => void>>();
        const emit = (type: string, ev: unknown) => {
          for (const fn of [...(listeners.get(type) ?? [])]) {
            fn(ev);
          }
        };
        const sock = {
          readyState: 0,
          binaryType: 'arraybuffer',
          addEventListener(type: 'open' | 'message' | 'close' | 'error', fn: (ev: unknown) => void) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type)!.add(fn);
          },
          removeEventListener(type: 'open' | 'message' | 'close' | 'error', fn: (ev: unknown) => void) {
            listeners.get(type)?.delete(fn);
          },
          send(data: string | Uint8Array | ArrayBuffer) {
            const parsed = JSON.parse(String(data)) as Record<string, unknown>;
            if (parsed.event_type === 'interaction.create') {
              queueMicrotask(() => {
                if (sock.readyState === 1) {
                  emit('message', {
                    data: JSON.stringify({
                      interaction_id: 'int_preconnect_throw',
                      event_type: 'interaction.created',
                    }),
                  });
                }
              });
              return;
            }
            if (
              parsed.event_type === 'input.audio.append' &&
              typeof parsed.data === 'string' &&
              parsed.data !== GEMINI_LIVE_VAD_PRIME_40MS_BASE64
            ) {
              preConnectSendAttempts += 1;
              if (failNextPreConnectChunk) {
                throw new Error('WebSocket is not open: readyState 2 (CLOSING)');
              }
              deliveredAudioBase64.push(parsed.data);
            }
          },
          close() {
            sock.readyState = 3;
          },
        };
        queueMicrotask(() => {
          if (sock.readyState === 0) {
            sock.readyState = 1;
            emit('open', {});
          }
        });
        return sock;
      },
    });
    cleanups.push(() => transport.detach());

    // Enqueue 3 chunks worth of pre-connect audio (6 * 640B = 3,840B; chunk size is 1,280B)
    const preConnectFrames = [
      Buffer.alloc(640, 0x11),
      Buffer.alloc(640, 0x12),
      Buffer.alloc(640, 0x21),
      Buffer.alloc(640, 0x22),
      Buffer.alloc(640, 0x31),
      Buffer.alloc(640, 0x32),
    ];
    for (let i = 0; i < preConnectFrames.length; i += 1) {
      transport.sendAudioFrame({
        pcm16: new Uint8Array(preConnectFrames[i]!),
        sampleRateHz: 16_000,
        channels: 1,
        timestamp: Date.now() + i * 20,
      });
    }

    await transport.attach({ sessionId: 'msess_preconnect_throw' }, () => ({
      sessionId: 'msess_preconnect_throw',
      isRunning: false,
      recentMessages: [],
    }));

    // Flushing must stop immediately after the first failed chunk rather than draining chunks 2 and 3
    assert.equal(preConnectSendAttempts, 1);
    assert.equal(deliveredAudioBase64.length, 0);

    // Once sends succeed again, the remaining 2 queued chunks (plus the new live frame) flush intact
    failNextPreConnectChunk = false;
    const liveTail = Buffer.alloc(640, 0x41);
    transport.sendAudioFrame({
      pcm16: new Uint8Array(liveTail),
      sampleRateHz: 16_000,
      channels: 1,
      timestamp: Date.now() + 200,
    });

    const flushedBytes = Buffer.concat(
      deliveredAudioBase64.map((b64) => Buffer.from(b64, 'base64')),
    );
    const expectedRemaining = Buffer.concat([
      preConnectFrames[2]!,
      preConnectFrames[3]!,
      preConnectFrames[4]!,
      preConnectFrames[5]!,
      liveTail,
    ]);
    assert.equal(
      Buffer.compare(flushedBytes, expectedRemaining),
      0,
      'Remaining pre-connect chunks must not be discarded when an earlier chunk fails to send',
    );
    await transport.detach();
  });

  it('deliverInitialStageFrameAsync completes quietly without uncaught exception when ws.send throws in microtask', async () => {
    const tinyJpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    let videoSendAttempts = 0;
    const uncaughtErrors: unknown[] = [];
    const onUncaught = (err: unknown) => {
      uncaughtErrors.push(err);
    };
    process.on('uncaughtException', onUncaught);

    try {
      const transport = new GeminiLiveDuplexTransport({
        resolveCredentials: () => ({
          apiKey: 'AIzaSyStageMicrotaskThrow_01',
          baseUrl: 'https://mock.local/v1beta',
        }),
        createWebSocket: () => {
          const listeners = new Map<string, Set<(ev: unknown) => void>>();
          const emit = (type: string, ev: unknown) => {
            for (const fn of [...(listeners.get(type) ?? [])]) {
              fn(ev);
            }
          };
          const sock = {
            readyState: 0,
            binaryType: 'arraybuffer',
            addEventListener(type: 'open' | 'message' | 'close' | 'error', fn: (ev: unknown) => void) {
              if (!listeners.has(type)) listeners.set(type, new Set());
              listeners.get(type)!.add(fn);
            },
            removeEventListener(type: 'open' | 'message' | 'close' | 'error', fn: (ev: unknown) => void) {
              listeners.get(type)?.delete(fn);
            },
            send(data: string | Uint8Array | ArrayBuffer) {
              const parsed = JSON.parse(String(data)) as Record<string, unknown>;
              if (parsed.event_type === 'interaction.create') {
                queueMicrotask(() => {
                  if (sock.readyState === 1) {
                    emit('message', {
                      data: JSON.stringify({
                        interaction_id: 'int_stage_microtask_throw',
                        event_type: 'interaction.created',
                      }),
                    });
                  }
                });
                return;
              }
              if (parsed.event_type === 'input.video.append') {
                videoSendAttempts += 1;
                throw new Error('WebSocket is not open: readyState 2 (CLOSING)');
              }
            },
            close() {
              sock.readyState = 3;
            },
          };
          queueMicrotask(() => {
            if (sock.readyState === 0) {
              sock.readyState = 1;
              emit('open', {});
            }
          });
          return sock;
        },
      });
      cleanups.push(() => transport.detach());

      await transport.attach({ sessionId: 'msess_stage_microtask_throw' }, () => ({
        sessionId: 'msess_stage_microtask_throw',
        isRunning: false,
        recentMessages: [],
        stageFrame: { mimeType: 'image/jpeg', data: tinyJpegB64 },
      }));

      await waitForCondition(
        () => videoSendAttempts >= 1,
        500,
        'deliverInitialStageFrameAsync microtask attempted sendVideoFrame',
      );
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(videoSendAttempts, 1);
      assert.equal(uncaughtErrors.length, 0);
      await transport.detach();
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  it('enforces concise (<1200 char) silent-command prompt, latest-utterance language matching, Task Desktop script escalation, repeat<=80 clamping, and 10-turn silent seeding', async () => {
    assert.ok(
      LIVE_VOICE_SYSTEM_INSTRUCTION.length < 1_200,
      `LIVE_VOICE_SYSTEM_INSTRUCTION must stay < 1200 chars, got ${LIVE_VOICE_SYSTEM_INSTRUCTION.length}`,
    );
    assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /latest spoken language/i);
    assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /completely silent/i);
    assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /dispatch_or_steer_worker/i);
    assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /Task Desktop/i);
    assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /CAN directly see and control/i);
    assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /never say you cannot play games/i);
    assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /cannot see the screen/i);
    assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /open it themselves/i);
    assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /open_url_or_app/i);
    assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /never press unsolicited keys/i);
    assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /Never claim to open, click, restart, play, or speed up/i);
    assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /browser_action.*click_text/i);
    assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /activeDialog/i);
    assert.doesNotMatch(LIVE_VOICE_SYSTEM_INSTRUCTION, /\b2048\b|play2048/i);

    const wireFrames: Record<string, unknown>[] = [];
    const seenDesktopInputs: Array<Record<string, unknown>> = [];
    const mockServer = await startMockWsServer((peer, hooks) => {
      hooks.onJson((msg) => {
        wireFrames.push(msg);
        if (msg.event_type === 'interaction.create') {
          peer.sendJson({ interaction_id: 'v1_skydive_01', event_type: 'interaction.created' });
          peer.sendJson({
            event_type: 'function_call',
            call_id: 'fc_repeat_cap',
            name: 'desktop_input',
            arguments: {
              action: 'key',
              keys: ['ArrowLeft', 'ArrowDown'],
              intervalMs: 10,
              repeat: 120,
            },
          });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const twelveTurns = Array.from({ length: 12 }, (_, idx) => ({
      role: (idx % 2 === 0 ? 'user' : 'model') as 'user' | 'model',
      text: `Turn ${idx + 1}`,
    }));

    const transport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSySkyDivePromptTest_01',
        baseUrl: mockServer.baseUrl,
      }),
      workerBridge: {
        desktopInput: async (input) => {
          seenDesktopInputs.push(input as unknown as Record<string, unknown>);
          return { ok: true };
        },
        dispatchOrSteer: async ({ sessionId }) => ({
          accepted: true,
          sessionId,
          action: 'dispatched',
          status: 'running',
        }),
        stopWorker: async (sessionId) => ({ stopped: true, sessionId, status: 'cancelled' }),
        getStageExtras: () => ({
          openWindows: [],
          recentConversationTurns: twelveTurns,
        }),
      },
    });
    cleanups.push(() => transport.detach());

    await transport.attach({ sessionId: 'msess_skydive_01' }, () => ({
      sessionId: 'msess_skydive_01',
      isRunning: false,
      recentMessages: [],
    }));

    await waitForCondition(
      () => seenDesktopInputs.length === 1,
      1_500,
      'desktop_input repeat clamp call',
    );
    assert.equal(seenDesktopInputs[0]?.repeat, 80);
    assert.equal(seenDesktopInputs[0]?.intervalMs, 15);

    const createFrame = wireFrames.find((m) => m.event_type === 'interaction.create')!;
    assert.equal(createFrame.input_mode, 'silent');
    const seeded = createFrame.input as Array<{ type: string; content: Array<{ text: string }> }>;
    assert.equal(
      seeded.length,
      2,
      'Must pack last 10 turns into 1 archived user_input memory block plus 1 live-desktop grounding boundary',
    );
    const archiveText = seeded[0]?.content[0]?.text ?? '';
    assert.equal(archiveText.includes('Turn 2'), false, 'Only last 10 turns (Turn 3..Turn 12) must be kept');
    assert.equal(archiveText.includes('Turn 3'), true);
    assert.equal(archiveText.includes('Turn 12'), true);
    assert.match(seeded[1]?.content[0]?.text ?? '', /Live session boundary.*0 open windows/i);

    const tools = createFrame.tools as Array<{ name: string; description: string }>;
    const dispatchTool = tools.find((t) => t.name === 'dispatch_or_steer_worker')!;
    assert.match(dispatchTool.description, /Task Desktop/i);
    assert.match(dispatchTool.description, /script/i);
    const uiActTool = tools.find((t) => t.name === 'ui_act')!;
    assert.match(uiActTool.description, /PRIMARY full Computer Use actuator/i);
    const browserActionTool = tools.find((t) => t.name === 'browser_action')!;
    assert.match(browserActionTool.description, /Lightweight browser shortcut/i);
    assert.match(browserActionTool.description, /activeDialog/i);
    const desktopInputTool = tools.find((t) => t.name === 'desktop_input')!;
    assert.match(desktopInputTool.description, /ALWAYS use `ui_act`/i);

    await transport.detach();
  });

  it('refreshes live WebSocket context via make-before-break input_mode="silent" without disrupting client audio or emitting illegal mid-session input frames', async () => {
    let connSeq = 0;
    let rejectNextRefresh = false;
    const peers: MockWsPeer[] = [];
    const seenCreates: Record<string, unknown>[] = [];
    const seenMsgsByConn: Array<Array<Record<string, unknown>>> = [];

    const mockServer = await startMockWsServer((peer, hooks) => {
      const idx = connSeq++;
      peers.push(peer);
      seenMsgsByConn[idx] = [];
      hooks.onJson((msg) => {
        seenMsgsByConn[idx]!.push(msg);
        if (msg.event_type === 'interaction.create') {
          seenCreates.push(msg);
          if (rejectNextRefresh) {
            rejectNextRefresh = false;
            peer.sendJson({ event_type: 'error', error: { message: 'transient refresh error' } });
            peer.close(1011, 'transient');
            return;
          }
          peer.sendJson({
            event_type: 'interaction.created',
            interaction_id: `v1_mbb_${idx + 1}`,
          });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const liveTurns: Array<{ role: 'user' | 'model'; text: string }> = [
      { role: 'user', text: '记住暗号蓝鲸3号' },
      { role: 'model', text: '好的，记住了蓝鲸3号。' },
    ];

    const transport = new GeminiLiveDuplexTransport({
      model: 'gemini-live-duplex-1',
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeMbbRefreshKey_01',
        baseUrl: mockServer.baseUrl,
      }),
      workerBridge: {
        dispatchOrSteer: async ({ sessionId }) => ({
          accepted: true,
          sessionId,
          action: 'dispatched',
          status: 'running',
        }),
        stopWorker: async (sessionId) => ({ stopped: true, sessionId, status: 'cancelled' }),
        getStageExtras: () => ({
          openWindows: [],
          recentConversationTurns: [...liveTurns],
        }),
      },
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.attach({ sessionId: 'msess_mbb_01', voiceName: 'Aoede' }, () => ({
      sessionId: 'msess_mbb_01',
      isRunning: false,
      recentMessages: [],
    }));
    assert.equal(transport.currentInteractionId, 'v1_mbb_1');

    // Simulate an IM text turn completing in mainSession
    liveTurns.push(
      { role: 'user', text: '把暗号改成白鸽五号' },
      { role: 'model', text: '好的，暗号已更新为白鸽五号。' },
    );

    const readyBefore = events.filter((e) => e.type === 'audio.ready').length;
    const bargeInBefore = events.filter((e) => e.type === 'audio.barge_in').length;
    const closedBefore = events.filter((e) => e.type === 'audio.closed').length;

    const swapped = await transport.refreshSilentContext();
    assert.equal(swapped, true);
    assert.equal(transport.connected, true);
    assert.equal(transport.currentInteractionId, 'v1_mbb_2');
    assert.equal(events.filter((e) => e.type === 'audio.ready').length, readyBefore);
    assert.equal(events.filter((e) => e.type === 'audio.barge_in').length, bargeInBefore);
    assert.equal(events.filter((e) => e.type === 'audio.closed').length, closedBefore);

    // Old socket received clean interaction.complete; new socket received input_mode="silent" with updated IM turn
    await waitForCondition(
      () => (seenMsgsByConn[0] ?? []).some((m) => m.event_type === 'interaction.complete'),
      1_000,
      'old socket closed cleanly with interaction.complete',
    );
    const secondCreate = seenCreates[1]!;
    assert.equal(secondCreate.input_mode, 'silent');
    assert.equal(
      JSON.stringify(secondCreate.input).includes('白鸽五号'),
      true,
      'Refreshed interaction.create must include latest IM text turn silently',
    );
    // Zero illegal mid-session event_type="input" frames on any socket
    for (const connMsgs of seenMsgsByConn) {
      assert.equal(
        connMsgs.some((m) => m.event_type === 'input'),
        false,
        'Must never emit illegal mid-session event_type="input"',
      );
    }

    // Events from the newly promoted socket flow through cleanly
    peers[1]!.sendJson({ event_type: 'output.transcript.start', transcript_id: 'tr_m_new', source: 'model' });
    peers[1]!.sendJson({ event_type: 'output.transcript.delta', transcript_id: 'tr_m_new', text: '现在是白鸽五号。' });
    peers[1]!.sendJson({ event_type: 'output.transcript.stop', transcript_id: 'tr_m_new' });
    await waitForCondition(
      () => events.some((e) => e.type === 'audio.transcript.output' && e.delta.includes('白鸽五号')),
      1_000,
      'transcript from promoted socket received',
    );

    // Failed make-before-break refresh must leave the active socket 100% intact!
    rejectNextRefresh = true;
    const failedSwap = await transport.refreshSilentContext();
    assert.equal(failedSwap, false);
    assert.equal(transport.connected, true);
    assert.equal(transport.currentInteractionId, 'v1_mbb_2');
    assert.equal(events.filter((e) => e.type === 'audio.closed').length, closedBefore);

    await transport.detach();
  });

  it('appends an explicit live-desktop grounding boundary after seeded history for BOTH empty desktop (openWindows=[]) and active windows (openWindows=[...]) while keeping system_instruction concise', async () => {
    const seenCreates: Record<string, unknown>[] = [];
    const mockServer = await startMockWsServer((peer, hooks) => {
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          seenCreates.push(msg);
          peer.sendJson({
            event_type: 'interaction.created',
            interaction_id: `v1_boundary_${seenCreates.length}`,
          });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    let mockOpenWindows: Array<{ appId?: string; title?: string; active?: boolean }> = [];
    const transport = new GeminiLiveDuplexTransport({
      model: 'gemini-live-duplex-1',
      resolveCredentials: () => ({
        apiKey: 'AIzaSyBoundaryTestKey_01',
        baseUrl: mockServer.baseUrl,
      }),
      workerBridge: {
        dispatchOrSteer: async ({ sessionId }) => ({
          accepted: true,
          sessionId,
          action: 'dispatched',
          status: 'running',
        }),
        stopWorker: async (sessionId) => ({ stopped: true, sessionId, status: 'cancelled' }),
        getStageExtras: () => ({
          openWindows: mockOpenWindows,
          recentConversationTurns: [
            { role: 'user', text: '记住秘密代号猎鹰九号' },
            { role: 'model', text: '好的，已经记住了猎鹰九号，刚才的网页已经关闭。' },
          ],
        }),
      },
    });
    cleanups.push(() => transport.detach());

    // Case 1: Empty desktop (openWindows = []) -> empty-desktop boundary + concise SI
    await transport.attach({ sessionId: 'msess_boundary_empty', voiceName: 'Aoede' }, () => ({
      sessionId: 'msess_boundary_empty',
      isRunning: false,
      recentMessages: [],
    }));
    const emptyCreate = seenCreates[0]!;
    const emptySi = String(emptyCreate.system_instruction ?? '');
    assert.ok(emptySi.length < 1400, `Expected sysInst < 1400 chars, got ${emptySi.length}`);
    assert.match(emptySi, /open_windows_count: 0 \(empty desktop; no webpage\/app open\)/);
    assert.equal(emptyCreate.input_mode, 'silent');
    const emptyInput = emptyCreate.input as Array<{
      type: string;
      content: Array<{ text: string }>;
    }>;
    assert.equal(emptyInput.length, 2);
    assert.equal(emptyInput[0]?.type, 'user_input');
    assert.equal(
      emptyInput.some((item) => item.type === 'model_output'),
      false,
      'Must never inject Chinese model_output dialogue turns that bias single-word English greetings',
    );
    assert.match(emptyInput[0]?.content[0]?.text ?? '', /记住秘密代号猎鹰九号/);
    assert.equal(emptyInput[1]?.type, 'user_input');
    assert.match(
      emptyInput[1]?.content[0]?.text ?? '',
      /0 open windows \(empty desktop\).*No previously discussed webpage, app, or game is open right now.*Hello\?.*reply strictly in English/i,
    );

    // Case 2: Active window open (openWindows = [{ appId: 'chromium', title: 'Docs Portal', active: true }])
    mockOpenWindows = [{ appId: 'chromium', title: 'Docs Portal', active: true }];
    const refreshed = await transport.refreshSilentContext();
    assert.equal(refreshed, true);
    const activeCreate = seenCreates[1]!;
    const activeSi = String(activeCreate.system_instruction ?? '');
    assert.ok(activeSi.length < 1400, `Expected active sysInst < 1400 chars, got ${activeSi.length}`);
    assert.match(activeSi, /open_windows_count: 1/);
    assert.match(activeSi, /open_windows: Docs Portal/);
    const activeInput = activeCreate.input as Array<{
      type: string;
      content: Array<{ text: string }>;
    }>;
    assert.equal(activeInput.length, 2);
    assert.equal(activeInput[1]?.type, 'user_input');
    assert.match(
      activeInput[1]?.content[0]?.text ?? '',
      /current open desktop windows right now \(1\): "Docs Portal" \(chromium\).*Hello\?.*reply strictly in English/i,
    );

    await transport.detach();
  });

  it('defaults to gemini-live-duplex-1 and supports explicit gemini-live-1 (store:false, thinking_level:"minimal", array speech_config), sends ZERO idle silence keepalive, preserves user transcript source across output.interrupted, and delivers mid-session input (queue/immediate) over WebSocket without reconnect', async () => {
    assert.equal(GEMINI_LIVE_DEFAULT_MODEL, 'gemini-live-duplex-1');
    const sentFrames: Record<string, unknown>[] = [];
    let activePeer: MockWsPeer | null = null;
    const mockServer = await startMockWsServer((peer, hooks) => {
      activePeer = peer;
      hooks.onJson((msg) => {
        sentFrames.push(msg);
        if (msg.event_type === 'interaction.create') {
          peer.sendJson({
            event_type: 'interaction.created',
            interaction_id: 'v1_live_default_01',
          });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      silenceThresholdMs: 40,
      keepaliveCheckIntervalMs: 15,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyLiveV1DefaultKey_01',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.attach({ sessionId: 'msess_live_v1_ws', voiceName: 'Fola' }, () => ({
      sessionId: 'msess_live_v1_ws',
      isRunning: false,
      recentMessages: [],
    }));

    assert.equal(transport.modelId, 'gemini-live-1');
    assert.equal(transport.capabilities.supportsMidSessionInput, true);
    assert.equal(transport.capabilities.supportsIdleAutoSuspend, true);
    assert.equal(transport.capabilities.requiresSilenceKeepalive, false);

    const createFrame = sentFrames.find((f) => f.event_type === 'interaction.create');
    assert.ok(createFrame);
    assert.equal(createFrame.model, 'gemini-live-1');
    assert.equal(createFrame.store, false);
    assert.deepEqual(createFrame.generation_config, {
      thinking_level: 'minimal',
      speech_config: [{ voice: 'Fola' }],
    });
    assert.doesNotMatch(String(createFrame.system_instruction), /Model backchannel frequency/i);

    // Regression guard: `output.interrupted` during user barge-in must NEVER wipe an in-flight
    // `source: 'user'` transcript track (otherwise subsequent deltas without `source` mislabel
    // user speech as assistant output!).
    const bargeEvents: ManagedDuplexAudioEvent[] = [];
    const unsubBarge = transport.subscribe((ev) => bargeEvents.push(ev));
    activePeer!.sendJson({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_model_active',
      source: 'model',
    });
    activePeer!.sendJson({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_user_barge',
      source: 'user',
    });
    activePeer!.sendJson({ event_type: 'output.interrupted' });
    activePeer!.sendJson({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_user_barge',
      text: 'Can you open it?',
    });
    activePeer!.sendJson({
      event_type: 'output.transcript.stop',
      transcript_id: 'tr_user_barge',
    });
    await new Promise((r) => setTimeout(r, 40));
    unsubBarge();
    assert.ok(
      bargeEvents.some(
        (ev) => ev.type === 'audio.transcript.input' && ev.text.includes('Can you open it?'),
      ),
      'User transcript must remain audio.transcript.input even after output.interrupted',
    );
    assert.equal(
      bargeEvents.some(
        (ev) => ev.type === 'audio.transcript.output' && ev.delta.includes('Can you open it?'),
      ),
      false,
      'User speech must NEVER be mislabeled as audio.transcript.output',
    );

    // Wait > 3x silenceThresholdMs: gemini-live-1 MUST emit ZERO silence keepalive frames
    await new Promise((r) => setTimeout(r, 140));
    const silenceFrames = sentFrames.filter((f) => f.event_type === 'input.audio.append');
    assert.equal(
      silenceFrames.length,
      0,
      'gemini-live-1 must never emit idle zero-PCM keepalive frames so server auto-suspend works',
    );

    // Mid-session input via notifySystemEvent (queue and immediate) emits native event_type="input"
    assert.equal(
      transport.notifySystemEvent('[IM] User asked for summary.'),
      true,
    );
    assert.equal(
      transport.notifySystemEvent('[Approval] Confirm deleting draft?', { immediate: true }),
      true,
    );
    await waitForCondition(
      () => sentFrames.filter((f) => f.event_type === 'input').length === 2,
      1_000,
      'two mid-session input frames over WS',
    );
    const inputFrames = sentFrames.filter((f) => f.event_type === 'input');
    assert.equal(inputFrames[0]?.mode, 'queue');
    assert.equal(inputFrames[1]?.mode, 'immediate');

    // refreshSilentContext must be a no-op (0 reconnects) on gemini-live-1
    assert.equal(await transport.refreshSilentContext(), false);
    assert.equal(sentFrames.filter((f) => f.event_type === 'interaction.create').length, 1);

    // interaction.status_update deduplicates usage & emits audio.turn_idle on status === 'idle'
    activePeer!.sendJson({
      event_type: 'interaction.status_update',
      interaction_id: 'v1_live_default_01',
      response_id: 'resp_1',
      status: 'idle',
      usage: { input_tokens: 120, output_tokens: 45, total_tokens: 165 },
    });
    activePeer!.sendJson({
      event_type: 'interaction.status_update',
      interaction_id: 'v1_live_default_01',
      response_id: 'resp_1',
      status: 'idle',
      usage: { input_tokens: 120, output_tokens: 45, total_tokens: 165 },
    });
    await waitForCondition(
      () => events.some((e) => e.type === 'audio.turn_idle'),
      1_000,
      'audio.turn_idle event',
    );
    const usageEvents = events.filter((e) => e.type === 'audio.usage');
    assert.equal(usageEvents.length, 1, 'Duplicate response_id usage snapshots must be deduplicated');
    assert.equal(usageEvents[0]?.totalTokens, 165);
    assert.equal(usageEvents[0]?.partial, false);

    // output.interrupted triggers audio.barge_in immediately
    activePeer!.sendJson({ event_type: 'output.interrupted' });
    await waitForCondition(
      () => events.some((e) => e.type === 'audio.barge_in'),
      1_000,
      'audio.barge_in on output.interrupted',
    );

    await transport.detach();
  });

  it('delivers native mid-session input (queue/immediate) over WebRTC DataChannel on gemini-live-1, and enforces Duplex 1 thinking + standby_config constraints', async () => {
    const createBodies: Array<Record<string, unknown>> = [];
    const fetchMock: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      createBodies.push(body);
      return new Response(
        JSON.stringify({ id: `int_v1_rtc_${createBodies.length}`, status: 'idle' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const dcSent: Array<Record<string, unknown>> = [];
    const liveV1 = new GeminiLiveTransport({
      model: 'gemini-live-1',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyWebRtcV1Key_01',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
    });
    const events: ManagedDuplexAudioEvent[] = [];
    liveV1.subscribe((ev) => events.push(ev));

    await liveV1.prepareWebRtcInteraction(
      { sessionId: 'msess_v1_rtc', voiceName: 'Fola' },
      () => ({ sessionId: 'msess_v1_rtc', isRunning: false, recentMessages: [] }),
    );
    liveV1.attachWebRtcDataChannelBridge((payload) => {
      dcSent.push(payload);
      return true;
    });

    assert.equal(createBodies[0]?.model, 'gemini-live-1');
    assert.equal(
      (createBodies[0]?.generation_config as Record<string, unknown>)?.thinking_level,
      'minimal',
    );
    assert.equal(
      liveV1.notifySystemEvent('[Task] Report finished.'),
      true,
    );
    assert.equal(
      liveV1.notifySystemEvent('[Question] Proceed with export?', { immediate: true }),
      true,
    );
    assert.equal(dcSent.length, 2);
    assert.equal(dcSent[0]?.event_type, 'input');
    assert.equal(dcSent[0]?.mode, 'queue');
    assert.equal(dcSent[1]?.event_type, 'input');
    assert.equal(dcSent[1]?.mode, 'immediate');

    // Abnormal WebRTC cancel before terminal usage emits honest partial:true usage event
    liveV1.handleExternalUpstreamEvent({ event_type: 'interaction.cancelled' });
    assert.ok(
      events.some((e) => e.type === 'audio.usage' && e.partial === true),
      'Abnormal close without terminal usage must emit partial=true usage event',
    );

    // Experimental gemini-live-duplex-1 must reject "minimal" thinking (coercing to "medium")
    // and nest `audio_config.standby_config` inside `generation_config` (clamped to [5, 60]s)
    const duplexExp = new GeminiLiveTransport({
      model: 'gemini-live-duplex-1',
      thinkingLevel: 'minimal',
      standbyIdleTimeoutSec: 120,
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyWebRtcDuplexKey_01',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
    });
    await duplexExp.prepareWebRtcInteraction(
      { sessionId: 'msess_duplex_rtc', voiceName: 'Fola' },
      () => ({ sessionId: 'msess_duplex_rtc', isRunning: false, recentMessages: [] }),
    );
    assert.equal(createBodies[1]?.model, 'gemini-live-duplex-1');
    assert.equal(createBodies[1]?.audio_config, undefined, 'audio_config must be nested inside generation_config');
    const duplexGenCfg = createBodies[1]?.generation_config as Record<string, unknown>;
    assert.equal(duplexGenCfg?.thinking_level, 'medium');
    assert.deepEqual(duplexGenCfg?.audio_config, {
      standby_config: { idle_timeout_seconds: 60 },
    });
    await duplexExp.detach();
  });

  it('gemini-live-1 marks terminal usage across deduplicated idle status and consumes preconnectPool tickets', async () => {
    let fetchCalls = 0;
    const fetchMock: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ id: `int_fallback_${fetchCalls}`, status: 'idle' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const pool = new LivePreconnectPool();
    pool.storeTicket({
      interactionId: 'int_prewarmed_99',
      model: 'gemini-live-1',
      voice: 'Fola',
      sessionId: 'msess_barge',
    });

    const live = new GeminiLiveTransport({
      model: 'gemini-live-1',
      fetchImpl: fetchMock,
      preconnectPool: pool,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyBargeKey_01',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
    });
    const events: ManagedDuplexAudioEvent[] = [];
    live.subscribe((ev) => events.push(ev));

    const prep = await live.prepareWebRtcInteraction(
      { sessionId: 'msess_barge', voiceName: 'Fola' },
      () => ({ sessionId: 'msess_barge', isRunning: false, recentMessages: [] }),
    );
    assert.equal(prep.interactionId, 'int_prewarmed_99');
    assert.equal(fetchCalls, 0, 'Valid preconnectPool ticket should bypass POST /v1beta/interactions');
    live.attachWebRtcDataChannelBridge(() => true);

    // Deduplicated usage on in_progress followed by identical cumulative usage on idle must mark terminal
    live.handleExternalUpstreamEvent({
      event_type: 'interaction.status_update',
      interaction_id: 'int_prewarmed_99',
      status: 'in_progress',
      usage: { input_tokens: 120, output_tokens: 45, total_tokens: 165 },
    });
    live.handleExternalUpstreamEvent({
      event_type: 'interaction.status_update',
      interaction_id: 'int_prewarmed_99',
      status: 'idle',
      usage: { input_tokens: 120, output_tokens: 45, total_tokens: 165 },
    });
    live.handleExternalUpstreamEvent({ event_type: 'interaction.cancelled' });
    assert.equal(
      events.some((e) => e.type === 'audio.usage' && e.partial === true),
      false,
      'Terminal idle status with matching cumulative usage must not emit spurious partial=true on close',
    );
    pool.dispose();
    await live.detach();
  });

  it('LivePreconnectPool rotates warm slots every 10s and enforces single-use ticket TTL and network generation invalidation', async () => {
    let nowMs = 1_000;
    let warmCalls = 0;
    const pool = new LivePreconnectPool({
      maxPreconnectAgeMs: 10_000,
      ticketTtlMs: 25_000,
      now: () => nowMs,
      warmEndpoint: async () => {
        warmCalls += 1;
      },
    });
    try {
      assert.equal(await pool.ensureWarm(), true);
      assert.equal(warmCalls, 1);
      // Within 10s window -> does not re-warm
      nowMs += 5_000;
      assert.equal(await pool.ensureWarm(), false);
      assert.equal(warmCalls, 1);
      // Past 10s window -> rotates proactively
      nowMs += 5_001;
      assert.equal(await pool.ensureWarm(), true);
      assert.equal(warmCalls, 2);

      // Single-use ticket consumption
      pool.storeTicket({
        interactionId: 'int_pre_1',
        model: 'gemini-live-1',
        voice: 'Fola',
        sessionId: 'sess_1',
      });
      const taken = pool.takeTicket({
        sessionId: 'sess_1',
        model: 'gemini-live-1',
        voice: 'Fola',
      });
      assert.equal(taken?.interactionId, 'int_pre_1');
      assert.equal(
        pool.takeTicket({ sessionId: 'sess_1', model: 'gemini-live-1', voice: 'Fola' }),
        null,
        'Ticket must be strictly single-use',
      );

      // Network switch invalidates ticket
      pool.storeTicket({
        interactionId: 'int_pre_2',
        model: 'gemini-live-1',
        voice: 'Fola',
        sessionId: 'sess_1',
      });
      pool.invalidateAll();
      assert.equal(
        pool.takeTicket({ sessionId: 'sess_1', model: 'gemini-live-1', voice: 'Fola' }),
        null,
      );
    } finally {
      pool.dispose();
    }
  });

  it('classifies non-retryable Gemini auth and permission errors while keeping transient errors retryable', () => {
    const invalidApiKeyMessages = [
      'API key not valid. Please pass a valid API key.',
      'API_KEY_INVALID',
      'api_key_not_found',
      'Invalid API key',
      'Invalid Gemini API key.',
      'invalid_api_key',
      'API key expired',
      'Your API key has expired',
      'expired api_key',
      'API key revoked',
      'API key was revoked',
      'revoked api-key',
      'API key disabled',
      'API key has been disabled',
      'disabled api key',
      'Missing API key',
      'API key is missing',
      'missing_api_key',
      'API key required',
      'gemini_api_key_required',
      'Google Gemini API key is not configured on the host.',
      'Google Gemini API key not configured',
      'unconfigured API key',
      'Google Gemini API key is unavailable for WebRTC SDP exchange.',
      'unavailable api key',
    ];
    for (const message of invalidApiKeyMessages) {
      assert.deepEqual(
        classifyNonRetryableLiveError({ message }),
        { code: 'invalid_api_key', wsCloseCode: 4401 },
        `expected invalid_api_key for: ${message}`,
      );
      assert.equal(
        isNonRetryableErrorMessage(message),
        true,
        `expected non-retryable for: ${message}`,
      );
    }
    assert.deepEqual(
      classifyNonRetryableLiveError({
        code: 1008,
        message: 'WebSocket closed during setup (1008: API key not valid)',
      }),
      { code: 'invalid_api_key', wsCloseCode: 4401 },
    );
    assert.deepEqual(
      classifyNonRetryableLiveError({ message: 'Unexpected server response: 401' }),
      { code: 'unauthorized', wsCloseCode: 4401 },
    );
    assert.deepEqual(
      classifyNonRetryableLiveError({ code: 4401, message: 'Unauthorized' }),
      { code: 'unauthorized', wsCloseCode: 4401 },
    );
    assert.deepEqual(
      classifyNonRetryableLiveError({ message: 'Unexpected server response: 403' }),
      { code: 'forbidden', wsCloseCode: 4403 },
    );
    assert.deepEqual(
      classifyNonRetryableLiveError({ message: 'PERMISSION_DENIED: model not enabled' }),
      { code: 'forbidden', wsCloseCode: 4403 },
    );
    assert.deepEqual(
      classifyNonRetryableLiveError({
        message: 'WebSocket closed during setup (1008: code 1008)',
      }),
      { code: 'forbidden', wsCloseCode: 4403 },
    );
    assert.deepEqual(classifyNonRetryableLiveError({ code: 1008, message: '' }), {
      code: 'forbidden',
      wsCloseCode: 4403,
    });
    assert.equal(
      isNonRetryableErrorMessage('WebSocket closed during setup (1008: code 1008)'),
      true,
    );
    assert.equal(isNonRetryableCloseCode(1008, ''), true);
    assert.equal(isNonRetryableCloseCode(4001, ''), true);
    assert.equal(isNonRetryableCloseCode(4003, ''), true);
    assert.equal(isNonRetryableCloseCode(4401, ''), true);
    assert.equal(isNonRetryableCloseCode(4403, ''), true);

    assert.equal(
      classifyNonRetryableLiveError({ message: 'Unexpected server response: 503' }),
      null,
    );
    assert.equal(classifyNonRetryableLiveError({ code: 1006, message: 'ECONNRESET' }), null);
    assert.equal(classifyNonRetryableLiveError({ code: 1011, message: 'Internal error' }), null);
    assert.equal(isNonRetryableErrorMessage('Unexpected server response: 503'), false);
    assert.equal(isNonRetryableCloseCode(1011, 'handshake timeout'), false);

    const retryableApiKeyMessages = [
      'Quota exceeded for api key',
      'Rate limit exceeded for api_key',
      'RESOURCE_EXHAUSTED: api-key quota limit reached',
      'Unexpected server response: 503 while validating api key',
      'Service temporarily unavailable while checking API key',
      'Temporary credential lookup failure for api_key',
      'ECONNRESET while refreshing api-key from vault',
    ];
    for (const message of retryableApiKeyMessages) {
      assert.equal(
        classifyNonRetryableLiveError({ message }),
        null,
        `expected retryable (null) for: ${message}`,
      );
      assert.equal(
        isNonRetryableErrorMessage(message),
        false,
        `expected retryable (false) for: ${message}`,
      );
    }
  });

  it('fences WebRTC DataChannel events by bridge attachment, handshakeEpoch, and terminal interaction_id', async () => {
    let createCount = 0;
    const fetchMock: typeof fetch = async () => {
      createCount += 1;
      return new Response(
        JSON.stringify({ id: `int_fence_${createCount}`, status: 'idle' }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    };

    const renegotiations: Array<{ interactionId: string; model: string; voice: string }> = [];
    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      fetchImpl: fetchMock,
      onWebRtcRenegotiate: (payload) => renegotiations.push(payload),
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFenceKey_01',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
    });

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    const prep1 = await transport.prepareWebRtcInteraction(
      { sessionId: 'msess_fence', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_fence', isRunning: false, recentMessages: [] }),
    );
    assert.equal(prep1.interactionId, 'int_fence_1');

    // Bridge is not yet attached -> external upstream events must be ignored
    transport.handleExternalUpstreamEvent({
      event_type: 'interaction.completed',
      interaction_id: 'int_fence_1',
    });
    assert.equal(events.some((e) => e.type === 'audio.closed'), false);

    // Attach epoch 1 bridge
    const sentEpoch1: Record<string, unknown>[] = [];
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        sentEpoch1.push(payload);
        return true;
      },
      { handshakeEpoch: 1 },
    );

    // Trigger voice switch -> prepares int_fence_2 and detaches bridge until renegotiation completes
    const switched = await transport.switchVoice('Puck', { announce: false });
    assert.equal(switched, true);
    assert.equal(renegotiations.length, 1);
    assert.equal(renegotiations[0]?.interactionId, 'int_fence_2');

    // While bridge is detached during renegotiation, late terminal events must be ignored
    transport.handleExternalUpstreamEvent({
      event_type: 'interaction.completed',
      interaction_id: 'int_fence_1',
    });
    assert.equal(events.some((e) => e.type === 'audio.closed'), false);

    // Attach epoch 2 bridge
    const sentEpoch2: Record<string, unknown>[] = [];
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        sentEpoch2.push(payload);
        return true;
      },
      { emitReady: false, handshakeEpoch: 2 },
    );

    // Stale attach with epoch 1 must NOT rebind the bridge
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        sentEpoch1.push(payload);
        return true;
      },
      { emitReady: false, handshakeEpoch: 1 },
    );
    transport.notifySystemEvent('[Check] active epoch 2 sender');
    assert.equal(sentEpoch2.length, 1);
    assert.equal(sentEpoch1.length, 0);

    // Stale epoch 1 event must be ignored
    transport.handleExternalUpstreamEvent(
      { event_type: 'interaction.completed', interaction_id: 'int_fence_2' },
      { handshakeEpoch: 1 },
    );
    assert.equal(events.some((e) => e.type === 'audio.closed'), false);

    // Mismatched terminal interaction_id must be ignored for all terminal event variants
    for (const termType of [
      'interaction.completed',
      'interaction.cancelled',
      'interaction.canceled',
    ]) {
      transport.handleExternalUpstreamEvent(
        { event_type: termType, interaction_id: 'int_fence_1' },
        { handshakeEpoch: 2 },
      );
    }
    assert.equal(events.some((e) => e.type === 'audio.closed'), false);

    // interaction.requires_reconnection detaches the bridge and triggers onWebRtcRenegotiate
    transport.handleExternalUpstreamEvent(
      { event_type: 'interaction.requires_reconnection' },
      { handshakeEpoch: 2, interactionId: 'int_fence_2' },
    );
    assert.equal(renegotiations.length, 2);
    assert.equal(renegotiations[1]?.interactionId, 'int_fence_2');

    // Late terminal event with same interaction_id while bridge is detached must be ignored
    transport.handleExternalUpstreamEvent({
      event_type: 'interaction.completed',
      interaction_id: 'int_fence_2',
    });
    assert.equal(events.some((e) => e.type === 'audio.closed'), false);

    // Re-attach epoch 3 bridge and verify matching epoch + interaction_id closes cleanly
    transport.attachWebRtcDataChannelBridge(() => true, { emitReady: false, handshakeEpoch: 3 });
    transport.handleExternalUpstreamEvent(
      { event_type: 'interaction.completed', interaction_id: 'int_fence_2' },
      { handshakeEpoch: 3, interactionId: 'int_fence_2' },
    );
    assert.ok(
      events.some((e) => e.type === 'audio.closed' && e.closeKind === 'clean'),
      'Matching epoch and interaction_id terminal event must emit audio.closed cleanly',
    );
    await transport.detach();
  });

  it('gates WebRTC sends on interaction.requires_reconnection, queues critical function_result and input events in a bounded queue, drops video frames, and flushes on reconnect', async () => {
    const fetchMock: typeof fetch = async () =>
      new Response(JSON.stringify({ id: 'int_reneg_gate_1', status: 'idle' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    let resolveTool!: (val: Record<string, unknown>) => void;
    const renegotiates: Array<{ interactionId: string }> = [];
    const dc1Payloads: Array<Record<string, unknown>> = [];
    const dc2Payloads: Array<Record<string, unknown>> = [];

    const transport = new GeminiLiveDuplexTransport({
      model: 'gemini-live-1',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeRenegGateKey',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      onWebRtcRenegotiate: (info) => renegotiates.push({ interactionId: info.interactionId }),
      workerBridge: {
        dispatchOrSteer: async () => ({
          accepted: true,
          sessionId: 'msess_reneg_gate',
          action: 'dispatched' as const,
          status: 'running',
        }),
        stopWorker: async () => ({
          stopped: false,
          sessionId: 'msess_reneg_gate',
          status: 'idle',
        }),
        uiObserve: () =>
          new Promise<Record<string, unknown>>((resolve) => {
            resolveTool = resolve;
          }),
      },
    });

    await transport.prepareWebRtcInteraction(
      { sessionId: 'msess_reneg_gate', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_reneg_gate', isRunning: false, recentMessages: [] }),
    );
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        dc1Payloads.push(payload);
        return true;
      },
      { maxMessageSize: 65_536 },
    );
    assert.equal(transport.connected, true);

    // Start a tool call before renegotiation begins
    transport.handleExternalUpstreamEvent({
      event_type: 'function_call',
      call_id: 'call_inflight_1',
      name: 'ui_observe',
      arguments: { query: 'status' },
    });
    await new Promise((r) => setTimeout(r, 10));

    // Upstream requests routine reconnection -> hub must immediately pause WebRTC emission
    transport.handleExternalUpstreamEvent({ event_type: 'interaction.requires_reconnection' });
    assert.equal(renegotiates.length, 1);
    assert.equal(renegotiates[0]?.interactionId, 'int_reneg_gate_1');
    assert.equal(transport.state, 'connecting');
    assert.equal(transport.connected, false);

    // Video frames during renegotiation must be dropped (never sent or queued)
    const videoSent = transport.sendVideoFrame(
      {
        mimeType: 'image/jpeg',
        data: Buffer.from('tiny-jpeg-bytes').toString('base64'),
      },
      { force: true },
    );
    assert.equal(videoSent, false);

    // Complete in-flight tool call during renegotiation -> queued, NOT sent on old DC
    resolveTool({ ok: true, elements: ['btn_ok'] });
    await new Promise((r) => setTimeout(r, 15));

    // Mid-session input during renegotiation -> queued, NOT sent on old DC
    assert.equal(transport.sendMidSessionInput('User follow-up during reconnect', 'queue'), true);
    assert.equal(dc1Payloads.length, 0, 'Old DataChannel must receive zero payloads after requires_reconnection');

    // Replacement DataChannel opens -> queued function_result and input flush in FIFO order
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        dc2Payloads.push(payload);
        return true;
      },
      { emitReady: false, maxMessageSize: 65_536 },
    );
    assert.equal(transport.connected, true);
    assert.equal(dc2Payloads.length, 2);
    assert.equal(dc2Payloads[0]?.event_type, 'function_result');
    assert.equal(dc2Payloads[0]?.call_id, 'call_inflight_1');
    assert.equal(dc2Payloads[1]?.event_type, 'input');

    // Bounded queue test: push > 32 inputs during renegotiation -> capped at 32 newest items
    transport.handleExternalUpstreamEvent({ event_type: 'interaction.requires_reconnection' });
    for (let i = 0; i < 40; i += 1) {
      assert.equal(transport.sendMidSessionInput(`queued-msg-${i}`, 'queue'), true);
    }
    const dc3Payloads: Array<Record<string, unknown>> = [];
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        dc3Payloads.push(payload);
        return true;
      },
      { emitReady: false, maxMessageSize: 65_536 },
    );
    assert.equal(dc3Payloads.length, 32);
    const firstFlushedText = (dc3Payloads[0]?.content as Array<{ text: string }>)[0]?.text;
    const lastFlushedText = (dc3Payloads[31]?.content as Array<{ text: string }>)[0]?.text;
    assert.equal(firstFlushedText, 'queued-msg-8');
    assert.equal(lastFlushedText, 'queued-msg-39');

    await transport.detach();
  });

  it('enforces negotiated SCTP byte budgets for 70,117-byte function_result, oversized input, and oversized video frames', async () => {
    const fetchMock: typeof fetch = async () =>
      new Response(JSON.stringify({ id: 'int_sctp_budget_1', status: 'idle' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const sentPayloads: Array<Record<string, unknown>> = [];
    const hugeBody = 'A'.repeat(70_117);

    const transport = new GeminiLiveDuplexTransport({
      model: 'gemini-live-1',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeBudgetKey',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      workerBridge: {
        dispatchOrSteer: async () => ({
          accepted: true,
          sessionId: 'msess_budget',
          action: 'dispatched' as const,
          status: 'running',
        }),
        stopWorker: async () => ({
          stopped: false,
          sessionId: 'msess_budget',
          status: 'idle',
        }),
        uiObserve: async () => ({ ok: true, huge: hugeBody }),
      },
    });

    await transport.prepareWebRtcInteraction(
      { sessionId: 'msess_budget', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_budget', isRunning: false, recentMessages: [] }),
    );
    // Attach without explicit maxMessageSize -> uses safe default margin below 65,536 bytes
    transport.attachWebRtcDataChannelBridge((payload) => {
      sentPayloads.push(payload);
      return true;
    });

    transport.handleExternalUpstreamEvent({
      event_type: 'function_call',
      call_id: 'call_huge_1',
      name: 'ui_observe',
      arguments: {},
    });
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(sentPayloads.length, 1);
    const fnPayload = sentPayloads[0]!;
    assert.equal(fnPayload.event_type, 'function_result');
    assert.equal(fnPayload.call_id, 'call_huge_1');
    const serializedFnBytes = Buffer.byteLength(JSON.stringify(fnPayload), 'utf8');
    assert.ok(
      serializedFnBytes < 65_536,
      `Compacted function_result (${serializedFnBytes}B) must fit strictly below 65,536B default margin`,
    );
    const parsedResult = JSON.parse(String(fnPayload.result)) as Record<string, unknown>;
    assert.equal(parsedResult.truncated, true);
    assert.equal(parsedResult.ok, true);
    assert.ok(typeof parsedResult.originalBytes === 'number' && parsedResult.originalBytes > 70_000);

    // Re-attach with a tighter negotiated SCTP limit (16,384 bytes)
    sentPayloads.length = 0;
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        sentPayloads.push(payload);
        return true;
      },
      { emitReady: false, maxMessageSize: 16_384 },
    );

    // Oversized input text must be truncated to fit <= 16,384 bytes
    assert.equal(transport.sendMidSessionInput('B'.repeat(25_000), 'queue'), true);
    assert.equal(sentPayloads.length, 1);
    const inputPayload = sentPayloads[0]!;
    assert.equal(inputPayload.event_type, 'input');
    const serializedInputBytes = Buffer.byteLength(JSON.stringify(inputPayload), 'utf8');
    assert.ok(serializedInputBytes <= 16_384, `Input payload (${serializedInputBytes}B) must fit <= 16,384B`);
    const truncatedText = (inputPayload.content as Array<{ text: string }>)[0]?.text ?? '';
    assert.ok(truncatedText.endsWith('... [truncated]'));

    // Oversized video frame exceeding 16,384 bytes must be dropped cleanly
    sentPayloads.length = 0;
    const oversizedVideoSent = transport.sendVideoFrame(
      {
        mimeType: 'image/jpeg',
        data: Buffer.alloc(15_000, 0x42).toString('base64'), // ~20,000 base64 bytes > 16,384
      },
      { force: true },
    );
    assert.equal(oversizedVideoSent, false);
    assert.equal(sentPayloads.length, 0);

    await transport.detach();
  });

  it('preserves executeToolCall cancellation guards so cancelled tool calls do not flush stale results after renegotiation', async () => {
    const fetchMock: typeof fetch = async () =>
      new Response(JSON.stringify({ id: 'int_cancel_guard_1', status: 'idle' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    let resolveTool!: (val: Record<string, unknown>) => void;
    const sentPayloads: Array<Record<string, unknown>> = [];

    const transport = new GeminiLiveDuplexTransport({
      model: 'gemini-live-1',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeCancelKey',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      workerBridge: {
        dispatchOrSteer: async () => ({
          accepted: true,
          sessionId: 'msess_cancel',
          action: 'dispatched' as const,
          status: 'running',
        }),
        stopWorker: async () => ({
          stopped: false,
          sessionId: 'msess_cancel',
          status: 'idle',
        }),
        uiObserve: () =>
          new Promise<Record<string, unknown>>((resolve) => {
            resolveTool = resolve;
          }),
      },
    });

    await transport.prepareWebRtcInteraction(
      { sessionId: 'msess_cancel', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_cancel', isRunning: false, recentMessages: [] }),
    );
    transport.attachWebRtcDataChannelBridge((payload) => {
      sentPayloads.push(payload);
      return true;
    });

    transport.handleExternalUpstreamEvent({
      event_type: 'function_call',
      call_id: 'call_cancelled_1',
      name: 'ui_observe',
      arguments: {},
    });
    await new Promise((r) => setTimeout(r, 10));

    // Detach cancels all in-flight tool calls
    await transport.detach();
    resolveTool({ ok: true, stale: true });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      sentPayloads.filter((p) => p.event_type === 'function_result').length,
      0,
      'Cancelled tool call must not emit function_result after detach',
    );
  });

  it('exitBootstrapMode() swaps WebSocket session in place without audio.closed, removes BOOTSTRAP_IDENTITY_TOOL, switches to desktop instructions, and keeps bootstrap disabled across switchVoice, refreshSilentContext, and runBoundedReconnect', async () => {
    const seenCreates: Record<string, unknown>[] = [];
    const seenMsgsByConn: Array<Array<Record<string, unknown>>> = [];
    const peers: MockWsPeer[] = [];

    const mockServer = await startMockWsServer((peer, hooks) => {
      peers.push(peer);
      const msgs: Record<string, unknown>[] = [];
      seenMsgsByConn.push(msgs);
      hooks.onJson((msg) => {
        msgs.push(msg);
        if (msg.event_type === 'interaction.create') {
          seenCreates.push(msg);
          peer.sendJson({
            event_type: 'interaction.created',
            interaction_id: `int_boot_exit_${seenCreates.length}`,
          });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveTransport({
      model: 'gemini-live-duplex-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      reconnectBaseDelayMs: 5,
      reconnectMaxDelayMs: 10,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyBootstrapExitWsTest',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.attach({ sessionId: 'bootstrap_abc12345', voiceName: 'Aoede' }, () => ({
      sessionId: 'bootstrap_abc12345',
      isRunning: false,
      recentMessages: [],
    }));
    assert.equal(seenCreates.length, 1);

    const hasIdentityTool = (createPayload: Record<string, unknown>): boolean => {
      const tools = Array.isArray(createPayload.tools)
        ? (createPayload.tools as Array<{ name?: string }>)
        : [];
      return tools.some((t) => t.name === BOOTSTRAP_IDENTITY_TOOL.name);
    };

    const initialCreate = seenCreates[0]!;
    assert.equal(hasIdentityTool(initialCreate), true);
    assert.ok(
      String(initialCreate.system_instruction).startsWith(buildBootstrapSystemInstruction('en')),
      'Initial bootstrap session must use buildBootstrapSystemInstruction',
    );

    const closedBefore = events.filter((e) => e.type === 'audio.closed').length;
    transport.setSessionId('main_session_1');

    // First exitBootstrapMode() swaps in place via make-before-break
    const exitedFirst = await transport.exitBootstrapMode();
    assert.equal(exitedFirst, true);
    assert.equal(transport.connected, true);
    assert.equal(transport.currentInteractionId, 'int_boot_exit_2');
    assert.equal(events.filter((e) => e.type === 'audio.closed').length, closedBefore);
    assert.equal(seenCreates.length, 2);

    const swappedCreate = seenCreates[1]!;
    assert.equal(hasIdentityTool(swappedCreate), false);
    assert.ok(
      String(swappedCreate.system_instruction).startsWith(
        buildLiveVoiceSystemInstruction('gemini-live-duplex-1'),
      ),
      'Post-exit session must use buildLiveVoiceSystemInstruction',
    );

    await waitForCondition(
      () => (seenMsgsByConn[0] ?? []).some((m) => m.event_type === 'interaction.complete'),
      1_000,
      'old bootstrap socket closed cleanly with interaction.complete',
    );

    // Second exitBootstrapMode() is strictly idempotent
    const exitedSecond = await transport.exitBootstrapMode();
    assert.equal(exitedSecond, false);
    assert.equal(seenCreates.length, 2);

    // Subsequent refreshSilentContext() stays out of bootstrap mode
    const refreshed = await transport.refreshSilentContext();
    assert.equal(refreshed, true);
    assert.equal(seenCreates.length, 3);
    assert.equal(hasIdentityTool(seenCreates[2]!), false);
    assert.ok(
      String(seenCreates[2]!.system_instruction).startsWith(
        buildLiveVoiceSystemInstruction('gemini-live-duplex-1'),
      ),
    );

    // Subsequent switchVoice() stays out of bootstrap mode
    const switched = await transport.switchVoice('Puck', { announce: false });
    assert.equal(switched, true);
    assert.equal(seenCreates.length, 4);
    assert.equal(hasIdentityTool(seenCreates[3]!), false);
    assert.ok(
      String(seenCreates[3]!.system_instruction).startsWith(
        buildLiveVoiceSystemInstruction('gemini-live-duplex-1'),
      ),
    );

    // Subsequent runBoundedReconnect() stays out of bootstrap mode
    peers[3]!.close(1011, 'transient_drop');
    await waitForCondition(
      () => seenCreates.length >= 5,
      2_000,
      'bounded reconnect created fresh upstream session',
    );
    assert.equal(hasIdentityTool(seenCreates[4]!), false);
    assert.ok(
      String(seenCreates[4]!.system_instruction).startsWith(
        buildLiveVoiceSystemInstruction('gemini-live-duplex-1'),
      ),
    );

    await transport.detach();
  });

  it('exitBootstrapMode() queues swap until active assistant speech and in-flight tool calls finish on gemini-live-1', async () => {
    const seenCreates: Record<string, unknown>[] = [];
    const seenMsgsByConn: Array<Array<Record<string, unknown>>> = [];
    const peers: MockWsPeer[] = [];

    const mockServer = await startMockWsServer((peer, hooks) => {
      peers.push(peer);
      const msgs: Record<string, unknown>[] = [];
      seenMsgsByConn.push(msgs);
      hooks.onJson((msg) => {
        msgs.push(msg);
        if (msg.event_type === 'interaction.create') {
          seenCreates.push(msg);
          peer.sendJson({
            event_type: 'interaction.created',
            interaction_id: `int_queue_${seenCreates.length}`,
          });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    // Part 1: Queued while assistant speech is active
    const transportA = new GeminiLiveTransport({
      model: 'gemini-live-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      resolveCredentials: () => ({
        apiKey: 'AIzaSyBootstrapQueueSpeech',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => transportA.detach());

    const eventsA: ManagedDuplexAudioEvent[] = [];
    transportA.subscribe((ev) => eventsA.push(ev));

    await transportA.attach({ sessionId: 'bootstrap_speech_1', voiceName: 'Aoede' }, () => ({
      sessionId: 'bootstrap_speech_1',
      isRunning: false,
      recentMessages: [],
    }));
    assert.equal(seenCreates.length, 1);

    // Assistant starts speaking
    peers[0]!.sendJson({ event_type: 'output.audio.start', mime_type: 'audio/pcm;rate=24000' });
    peers[0]!.sendJson({
      event_type: 'output.audio.append',
      data: Buffer.from([1, 2, 3, 4]).toString('base64'),
    });
    await waitForCondition(
      () => eventsA.some((e) => e.type === 'audio.output'),
      1_000,
      'audio.output received before exitBootstrapMode',
    );

    // Request exitBootstrapMode() mid-speech: must NOT swap yet
    const queued = await transportA.exitBootstrapMode();
    assert.equal(queued, true);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(seenCreates.length, 1, 'Must not swap while assistant audio is active');
    assert.equal(eventsA.filter((e) => e.type === 'audio.closed').length, 0);

    // Speech finishes -> idle turn boundary triggers make-before-break swap on gemini-live-1
    peers[0]!.sendJson({ event_type: 'output.audio.stop' });
    await waitForCondition(
      () => seenCreates.length === 2,
      1_500,
      'queued swap ran after output.audio.stop',
    );
    const secondCreate = seenCreates[1]!;
    const secondTools = (secondCreate.tools as Array<{ name?: string }>) ?? [];
    assert.equal(
      secondTools.some((t) => t.name === BOOTSTRAP_IDENTITY_TOOL.name),
      false,
    );
    assert.ok(
      String(secondCreate.system_instruction).startsWith(
        buildLiveVoiceSystemInstruction('gemini-live-1'),
      ),
    );
    assert.equal(eventsA.filter((e) => e.type === 'audio.closed').length, 0);
    await transportA.detach();

    // Part 2: Queued while a tool call is in flight
    let resolveTool!: () => void;
    const toolGate = new Promise<void>((r) => {
      resolveTool = r;
    });
    const transportB = new GeminiLiveTransport({
      model: 'gemini-live-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      resolveCredentials: () => ({
        apiKey: 'AIzaSyBootstrapQueueTool',
        baseUrl: mockServer.baseUrl,
      }),
      workerBridge: {
        dispatchOrSteer: async () => ({
          accepted: true,
          sessionId: 'bootstrap_tool_1',
          action: 'dispatched',
          status: 'running',
        }),
        stopWorker: async () => ({
          stopped: false,
          sessionId: 'bootstrap_tool_1',
          status: 'idle',
        }),
        completeBootstrapIdentity: async () => {
          await toolGate;
          return { ok: true, userName: 'Ada', agentName: 'Nova' };
        },
      },
    });
    cleanups.push(() => transportB.detach());

    const startPeerIdx = peers.length;
    const startCreateCount = seenCreates.length;
    await transportB.attach({ sessionId: 'bootstrap_tool_1', voiceName: 'Aoede' }, () => ({
      sessionId: 'bootstrap_tool_1',
      isRunning: false,
      recentMessages: [],
    }));
    assert.equal(seenCreates.length, startCreateCount + 1);

    peers[startPeerIdx]!.sendJson({
      event_type: 'function_call',
      call_id: 'call_boot_id_1',
      name: 'complete_bootstrap_identity',
      arguments: { userName: 'Ada', agentName: 'Nova' },
    });
    await new Promise((r) => setTimeout(r, 25));

    // Request exitBootstrapMode() while tool is in flight: must wait for tool completion
    await transportB.exitBootstrapMode();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      seenCreates.length,
      startCreateCount + 1,
      'Must not swap while tool call is still in flight',
    );

    // Complete tool call -> function_result is sent on original socket, then swap runs
    resolveTool();
    await waitForCondition(
      () =>
        (seenMsgsByConn[startPeerIdx] ?? []).some(
          (m) => m.event_type === 'function_result' && m.call_id === 'call_boot_id_1',
        ) && seenCreates.length === startCreateCount + 2,
      1_500,
      'tool result sent on original socket before swap completed',
    );
    const toolSwappedCreate = seenCreates[startCreateCount + 1]!;
    assert.equal(
      ((toolSwappedCreate.tools as Array<{ name?: string }>) ?? []).some(
        (t) => t.name === BOOTSTRAP_IDENTITY_TOOL.name,
      ),
      false,
    );
    await transportB.detach();
  });

  it('exitBootstrapMode() on WebRTC prepares fresh desktop interaction and emits onWebRtcRenegotiate once', async () => {
    const createdBodies: Array<Record<string, unknown>> = [];
    let createSeq = 0;
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/interactions') && init?.method === 'POST') {
        createSeq += 1;
        createdBodies.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ id: `int_rtc_boot_${createSeq}`, status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
    };

    const renegotiates: Array<{
      interactionId: string;
      model: string;
      voice: string;
      announcePrompt?: string;
    }> = [];
    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeWebRtcBootstrapExit',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      onWebRtcRenegotiate: (payload) => renegotiates.push(payload),
    });
    cleanups.push(() => transport.detach());

    await transport.prepareWebRtcInteraction(
      { sessionId: 'bootstrap_rtc_1', voiceName: 'Aoede' },
      () => ({ sessionId: 'bootstrap_rtc_1', isRunning: false, recentMessages: [] }),
    );
    transport.attachWebRtcDataChannelBridge(() => true);

    assert.equal(createdBodies.length, 1);
    assert.equal(
      ((createdBodies[0]!.tools as Array<{ name?: string }>) ?? []).some(
        (t) => t.name === BOOTSTRAP_IDENTITY_TOOL.name,
      ),
      true,
    );
    assert.ok(
      String(createdBodies[0]!.system_instruction).startsWith(
        buildBootstrapSystemInstruction('en'),
      ),
    );

    transport.setSessionId('main_rtc_1');
    const exited = await transport.exitBootstrapMode();
    assert.equal(exited, true);
    assert.equal(createdBodies.length, 2);
    assert.equal(renegotiates.length, 1);
    assert.equal(renegotiates[0]!.interactionId, 'int_rtc_boot_2');
    assert.equal(renegotiates[0]!.announcePrompt, undefined);
    assert.equal(
      ((createdBodies[1]!.tools as Array<{ name?: string }>) ?? []).some(
        (t) => t.name === BOOTSTRAP_IDENTITY_TOOL.name,
      ),
      false,
    );
    assert.ok(
      String(createdBodies[1]!.system_instruction).startsWith(
        buildLiveVoiceSystemInstruction('gemini-live-1'),
      ),
    );

    // Repeated call is idempotent
    assert.equal(await transport.exitBootstrapMode(), false);
    assert.equal(renegotiates.length, 1);

    await transport.detach();
  });

  it('coalesces concurrent exitBootstrapMode() and switchVoice() on WebRTC (both orderings) into one renegotiation without duplicate offers', async () => {
    // Part A: exitBootstrapMode() starts first, then switchVoice('Puck') arrives while fetch #2 is in flight
    {
      const createdBodies: Array<Record<string, unknown>> = [];
      const abortedSignals: boolean[] = [];
      let fetch2Started = false;
      let createSeq = 0;

      const fetchMock: typeof fetch = async (input, init) => {
        const url = String(input);
        if (!url.endsWith('/interactions') || init?.method !== 'POST') {
          return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
        }
        createSeq += 1;
        const seq = createSeq;
        createdBodies.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>);
        const sig = init.signal;
        if (seq === 2) {
          fetch2Started = true;
          return await new Promise<Response>((resolve, reject) => {
            const onAbort = () => {
              abortedSignals.push(true);
              reject(new Error('aborted'));
            };
            if (sig?.aborted) {
              onAbort();
              return;
            }
            sig?.addEventListener('abort', onAbort, { once: true });
            // Fallback resolve if never aborted (test should fail if reached)
            const t = setTimeout(() => {
              abortedSignals.push(false);
              resolve(
                new Response(JSON.stringify({ id: `int_rtc_coal_a_${seq}`, status: 'idle' }), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                }),
              );
            }, 2_000);
            t.unref?.();
          });
        }
        return new Response(JSON.stringify({ id: `int_rtc_coal_a_${seq}`, status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };

      const renegotiates: Array<{
        interactionId: string;
        model: string;
        voice: string;
        handshakeEpoch: number;
      }> = [];
      const transport = new GeminiLiveTransport({
        model: 'gemini-live-1',
        bootstrapMode: true,
        bootstrapLocale: 'en',
        fetchImpl: fetchMock,
        resolveCredentials: () => ({
          apiKey: 'AIzaSyFakeWebRtcCoalesceA',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        }),
        onWebRtcRenegotiate: (payload) => renegotiates.push(payload),
      });
      cleanups.push(() => transport.detach());

      await transport.prepareWebRtcInteraction(
        { sessionId: 'boot_coal_a', voiceName: 'Aoede' },
        () => ({ sessionId: 'boot_coal_a', isRunning: false, recentMessages: [] }),
      );
      transport.attachWebRtcDataChannelBridge(() => true, { handshakeEpoch: 1 });

      const exitPromise = transport.exitBootstrapMode();
      await waitForCondition(() => fetch2Started, 1_500, 'bootstrap exit fetch #2 started');

      const switchPromise = transport.switchVoice('Puck', { announce: false });
      const [exitOk, switchOk] = await Promise.all([exitPromise, switchPromise]);

      assert.equal(exitOk, true);
      assert.equal(switchOk, true);
      assert.deepEqual(abortedSignals, [true], 'superseded bootstrap-exit fetch must be aborted');
      assert.equal(renegotiates.length, 1, 'must emit exactly one renegotiation');
      assert.equal(renegotiates[0]!.interactionId, 'int_rtc_coal_a_3');
      assert.equal(renegotiates[0]!.voice, 'Puck');
      assert.ok(renegotiates[0]!.handshakeEpoch > 1, 'renegotiation must carry advanced epoch');
      assert.equal(transport.currentVoiceName, 'Puck');
      const finalBody = createdBodies[2]!;
      assert.equal(
        ((finalBody.tools as Array<{ name?: string }>) ?? []).some(
          (t) => t.name === BOOTSTRAP_IDENTITY_TOOL.name,
        ),
        false,
        'coalesced interaction must omit BOOTSTRAP_IDENTITY_TOOL',
      );
      assert.equal(
        (finalBody.generation_config as { speech_config?: Array<{ voice?: string }> })
          ?.speech_config?.[0]?.voice,
        'Puck',
        'coalesced interaction must use requested voice Puck',
      );
      await transport.detach();
    }

    // Part B: switchVoice('Puck') starts first during bootstrap mode, then exitBootstrapMode() arrives while fetch #2 is in flight
    {
      const createdBodies: Array<Record<string, unknown>> = [];
      const abortedSignals: boolean[] = [];
      let fetch2Started = false;
      let createSeq = 0;

      const fetchMock: typeof fetch = async (input, init) => {
        const url = String(input);
        if (!url.endsWith('/interactions') || init?.method !== 'POST') {
          return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
        }
        createSeq += 1;
        const seq = createSeq;
        createdBodies.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>);
        const sig = init.signal;
        if (seq === 2) {
          fetch2Started = true;
          return await new Promise<Response>((resolve, reject) => {
            const onAbort = () => {
              abortedSignals.push(true);
              reject(new Error('aborted'));
            };
            if (sig?.aborted) {
              onAbort();
              return;
            }
            sig?.addEventListener('abort', onAbort, { once: true });
            const t = setTimeout(() => {
              abortedSignals.push(false);
              resolve(
                new Response(JSON.stringify({ id: `int_rtc_coal_b_${seq}`, status: 'idle' }), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                }),
              );
            }, 2_000);
            t.unref?.();
          });
        }
        return new Response(JSON.stringify({ id: `int_rtc_coal_b_${seq}`, status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };

      const renegotiates: Array<{
        interactionId: string;
        model: string;
        voice: string;
        handshakeEpoch: number;
      }> = [];
      const transport = new GeminiLiveTransport({
        model: 'gemini-live-1',
        bootstrapMode: true,
        bootstrapLocale: 'en',
        fetchImpl: fetchMock,
        resolveCredentials: () => ({
          apiKey: 'AIzaSyFakeWebRtcCoalesceB',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        }),
        onWebRtcRenegotiate: (payload) => renegotiates.push(payload),
      });
      cleanups.push(() => transport.detach());

      await transport.prepareWebRtcInteraction(
        { sessionId: 'boot_coal_b', voiceName: 'Aoede' },
        () => ({ sessionId: 'boot_coal_b', isRunning: false, recentMessages: [] }),
      );
      transport.attachWebRtcDataChannelBridge(() => true, { handshakeEpoch: 1 });

      const switchPromise = transport.switchVoice('Puck', { announce: false });
      await waitForCondition(() => fetch2Started, 1_500, 'voice switch fetch #2 started');

      const exitPromise = transport.exitBootstrapMode();
      const [switchOk, exitOk] = await Promise.all([switchPromise, exitPromise]);

      assert.equal(switchOk, true);
      assert.equal(exitOk, true);
      assert.deepEqual(
        abortedSignals,
        [true],
        'superseded bootstrap-mode voice-switch fetch must be aborted',
      );
      assert.equal(renegotiates.length, 1, 'must emit exactly one renegotiation');
      assert.equal(renegotiates[0]!.interactionId, 'int_rtc_coal_b_3');
      assert.equal(renegotiates[0]!.voice, 'Puck');
      assert.equal(transport.currentVoiceName, 'Puck');
      const finalBody = createdBodies[2]!;
      assert.equal(
        ((finalBody.tools as Array<{ name?: string }>) ?? []).some(
          (t) => t.name === BOOTSTRAP_IDENTITY_TOOL.name,
        ),
        false,
        'coalesced interaction must omit BOOTSTRAP_IDENTITY_TOOL',
      );
      assert.equal(
        (finalBody.generation_config as { speech_config?: Array<{ voice?: string }> })
          ?.speech_config?.[0]?.voice,
        'Puck',
      );
      await transport.detach();
    }
  });

  it('delivers DataChannel events on old interactionId while replacement WebRTC interaction prepares and fences stale events after atomic commit', async () => {
    let createSeq = 0;
    let releaseSecondFetch: (() => void) | null = null;
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (!url.endsWith('/interactions') || init?.method !== 'POST') {
        return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
      }
      createSeq += 1;
      const seq = createSeq;
      if (seq === 2) {
        await new Promise<void>((resolve) => {
          releaseSecondFetch = resolve;
        });
      }
      return new Response(JSON.stringify({ id: `int_rtc_midswap_${seq}`, status: 'idle' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const renegotiates: Array<{ interactionId: string; voice: string; handshakeEpoch: number }> = [];
    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeWebRtcMidSwap',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      onWebRtcRenegotiate: (payload) => renegotiates.push(payload),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.prepareWebRtcInteraction(
      { sessionId: 'sess_midswap_1', voiceName: 'Aoede' },
      () => ({ sessionId: 'sess_midswap_1', isRunning: false, recentMessages: [] }),
    );
    transport.attachWebRtcDataChannelBridge(() => true, { handshakeEpoch: 1 });
    assert.equal(transport.currentInteractionId, 'int_rtc_midswap_1');

    const switchPromise = transport.switchVoice('Puck', { announce: false });
    await waitForCondition(
      () => releaseSecondFetch !== null,
      1_500,
      'replacement WebRTC interaction fetch started',
    );

    // Active state must NOT be overwritten while replacement interaction is still preparing
    assert.equal(transport.currentInteractionId, 'int_rtc_midswap_1');
    assert.equal(transport.currentVoiceName, 'Aoede');

    // DataChannel event arriving on the still-connected old interactionId MUST be delivered
    transport.handleExternalUpstreamEvent(
      {
        event_type: 'output.transcript.delta',
        id: 'tr_midswap_1',
        source: 'model',
        delta: 'Still listening cleanly',
      },
      { handshakeEpoch: 1, interactionId: 'int_rtc_midswap_1' },
    );
    const midSwapTranscripts = events.filter(
      (e) => e.type === 'audio.transcript.output' && e.delta === 'Still listening cleanly',
    );
    assert.equal(
      midSwapTranscripts.length,
      1,
      'live DataChannel events on old interactionId must still reach handleUpstreamEvent mid-swap',
    );

    // Complete preparation -> atomic commit + detach + renegotiate
    releaseSecondFetch!();
    assert.equal(await switchPromise, true);
    assert.equal(renegotiates.length, 1);
    assert.equal(renegotiates[0]!.interactionId, 'int_rtc_midswap_2');
    assert.equal(transport.currentInteractionId, 'int_rtc_midswap_2');
    assert.equal(transport.currentVoiceName, 'Puck');

    // Late event on old interactionId after handoff must be rejected
    transport.handleExternalUpstreamEvent(
      {
        event_type: 'output.transcript.delta',
        id: 'tr_midswap_stale',
        source: 'model',
        delta: 'Stale after commit',
      },
      { handshakeEpoch: 1, interactionId: 'int_rtc_midswap_1' },
    );
    assert.equal(
      events.some((e) => e.type === 'audio.transcript.output' && e.delta === 'Stale after commit'),
      false,
      'stale events after atomic commit and detach must be rejected',
    );
    await transport.detach();
  });

  it('recovers from transient WebRTC bootstrap exit failure at the next idle turn boundary without interrupting speech', async () => {
    let createSeq = 0;
    const createdBodies: Array<Record<string, unknown>> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (!url.endsWith('/interactions') || init?.method !== 'POST') {
        return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
      }
      createSeq += 1;
      createdBodies.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>);
      if (createSeq === 2) {
        return new Response(JSON.stringify({ error: { message: 'Transient 503' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ id: `int_rtc_retry_${createSeq}`, status: 'idle' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const renegotiates: Array<{ interactionId: string; voice: string; handshakeEpoch: number }> = [];
    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeWebRtcBootRetry',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      onWebRtcRenegotiate: (payload) => renegotiates.push(payload),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.prepareWebRtcInteraction(
      { sessionId: 'boot_retry_1', voiceName: 'Aoede' },
      () => ({ sessionId: 'boot_retry_1', isRunning: false, recentMessages: [] }),
    );
    transport.attachWebRtcDataChannelBridge(() => true, { handshakeEpoch: 1 });
    assert.equal(transport.currentInteractionId, 'int_rtc_retry_1');

    // First bootstrap exit attempt fails with 503 -> active call stays open and pending flag is preserved
    const firstExit = await transport.exitBootstrapMode();
    assert.equal(firstExit, false);
    assert.equal(transport.state, 'connected');
    assert.equal(transport.connected, true);
    assert.equal(transport.currentInteractionId, 'int_rtc_retry_1');
    assert.equal(renegotiates.length, 0);
    assert.equal(events.some((e) => e.type === 'audio.closed'), false);

    // Active speech must NOT be interrupted by a retry
    transport.handleExternalUpstreamEvent(
      { event_type: 'output.audio.start', mime_type: 'audio/pcm;rate=24000' },
      { handshakeEpoch: 1, interactionId: 'int_rtc_retry_1' },
    );
    assert.equal(createSeq, 2, 'must not retry while assistant is actively speaking');

    // Next idle turn boundary (audio stop) automatically retries and succeeds
    transport.handleExternalUpstreamEvent(
      { event_type: 'output.audio.stop' },
      { handshakeEpoch: 1, interactionId: 'int_rtc_retry_1' },
    );
    await waitForCondition(
      () => renegotiates.length === 1,
      1_500,
      'bootstrap exit retry succeeded at next idle turn boundary',
    );
    assert.equal(renegotiates[0]!.interactionId, 'int_rtc_retry_3');
    assert.equal(transport.currentInteractionId, 'int_rtc_retry_3');
    assert.equal(
      ((createdBodies[2]!.tools as Array<{ name?: string }>) ?? []).some(
        (t) => t.name === BOOTSTRAP_IDENTITY_TOOL.name,
      ),
      false,
      'retried interaction must exit bootstrap mode',
    );
    await transport.detach();
  });

  it('bounds repeated WebRTC bootstrap exit retries with backoff and allows recovery on fresh bridge attach', async () => {
    let createSeq = 0;
    let shouldFail = true;
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (!url.endsWith('/interactions') || init?.method !== 'POST') {
        return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
      }
      createSeq += 1;
      if (createSeq === 1) {
        return new Response(JSON.stringify({ id: 'int_rtc_backoff_1', status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (shouldFail) {
        return new Response(JSON.stringify({ error: { message: 'Still 503' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ id: `int_rtc_backoff_${createSeq}`, status: 'idle' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const renegotiates: Array<{ interactionId: string; handshakeEpoch: number }> = [];
    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeWebRtcBackoff',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      onWebRtcRenegotiate: (payload) => renegotiates.push(payload),
    });
    cleanups.push(() => transport.detach());

    await transport.prepareWebRtcInteraction(
      { sessionId: 'boot_backoff_1', voiceName: 'Aoede' },
      () => ({ sessionId: 'boot_backoff_1', isRunning: false, recentMessages: [] }),
    );
    transport.attachWebRtcDataChannelBridge(() => true, { handshakeEpoch: 1 });

    // 1st failure (count=1, nextRetryAt=0 so next turn boundary retries once)
    assert.equal(await transport.exitBootstrapMode(), false);
    assert.equal(createSeq, 2);

    // 2nd failure on immediate idle turn boundary -> enters backoff cooldown
    transport.handleExternalUpstreamEvent(
      { event_type: 'output.audio.stop' },
      { handshakeEpoch: 1, interactionId: 'int_rtc_backoff_1' },
    );
    await waitForCondition(() => createSeq === 3, 1_500, 'second attempt ran');
    await new Promise((r) => setTimeout(r, 25));

    // Rapid subsequent idle turn boundaries during backoff must NOT hammer the network
    for (let i = 0; i < 4; i += 1) {
      transport.handleExternalUpstreamEvent(
        { event_type: 'output.audio.stop' },
        { handshakeEpoch: 1, interactionId: 'int_rtc_backoff_1' },
      );
    }
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(createSeq, 3, 'backoff cooldown must prevent tight retry loops');
    assert.equal(renegotiates.length, 0);

    // Fresh bridge attach resets backoff and recovers once upstream is healthy
    shouldFail = false;
    transport.attachWebRtcDataChannelBridge(() => true, { emitReady: false, handshakeEpoch: 4 });
    await waitForCondition(
      () => renegotiates.length === 1,
      1_500,
      'bootstrap exit recovered on fresh bridge attach',
    );
    assert.equal(renegotiates[0]!.interactionId, 'int_rtc_backoff_4');
    await transport.detach();
  });

  it('never short-circuits switchVoice() retry when active WebRTC session did not apply the requested voice', async () => {
    let createSeq = 0;
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (!url.endsWith('/interactions') || init?.method !== 'POST') {
        return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
      }
      createSeq += 1;
      if (createSeq === 2) {
        return new Response(JSON.stringify({ error: { message: 'Upstream 503' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ id: `int_rtc_voice_retry_${createSeq}`, status: 'idle' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const renegotiates: Array<{ interactionId: string; voice: string }> = [];
    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeWebRtcVoiceRetry',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      onWebRtcRenegotiate: (payload) => renegotiates.push(payload),
    });
    cleanups.push(() => transport.detach());

    await transport.prepareWebRtcInteraction(
      { sessionId: 'sess_voice_retry', voiceName: 'Aoede' },
      () => ({ sessionId: 'sess_voice_retry', isRunning: false, recentMessages: [] }),
    );
    transport.attachWebRtcDataChannelBridge(() => true, { handshakeEpoch: 1 });

    // Failed voice switch leaves active voice at Aoede
    assert.equal(await transport.switchVoice('Puck', { announce: false }), false);
    assert.equal(transport.currentVoiceName, 'Aoede');
    assert.equal(renegotiates.length, 0);

    // Even if attachedOptions.voiceName were stale/divergent, retry must NOT short-circuit
    (transport as unknown as { attachedOptions: { voiceName?: string } }).attachedOptions.voiceName =
      'Puck';
    assert.equal(await transport.switchVoice('Puck', { announce: false }), true);
    assert.equal(renegotiates.length, 1);
    assert.equal(renegotiates[0]!.interactionId, 'int_rtc_voice_retry_3');
    assert.equal(renegotiates[0]!.voice, 'Puck');
    await transport.detach();
  });

  it('queues function_result and mid-session input when externalEventSender returns false or throws, without queuing oversized payloads', async () => {
    const fetchMock: typeof fetch = async () =>
      new Response(JSON.stringify({ id: 'int_fail_queue_1', status: 'idle' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    let resolveTool1!: (val: Record<string, unknown>) => void;
    let resolveTool2!: (val: Record<string, unknown>) => void;
    let observeCall = 0;

    const transport = new GeminiLiveDuplexTransport({
      model: 'gemini-live-1',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeFailQueueKey',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      workerBridge: {
        dispatchOrSteer: async () => ({
          accepted: true,
          sessionId: 'msess_fail_queue',
          action: 'dispatched' as const,
          status: 'running',
        }),
        stopWorker: async () => ({
          stopped: false,
          sessionId: 'msess_fail_queue',
          status: 'idle',
        }),
        uiObserve: () => {
          observeCall += 1;
          return new Promise<Record<string, unknown>>((resolve) => {
            if (observeCall === 1) resolveTool1 = resolve;
            else resolveTool2 = resolve;
          });
        },
      },
    });
    cleanups.push(() => transport.detach());

    await transport.prepareWebRtcInteraction(
      { sessionId: 'msess_fail_queue', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_fail_queue', isRunning: false, recentMessages: [] }),
    );

    // 1. Sender returns false (e.g., epoch mismatch) during executeToolCall -> detaches stale sender and queues function_result
    let senderShouldFail = false;
    const dc1Sent: Array<Record<string, unknown>> = [];
    transport.attachWebRtcDataChannelBridge((payload) => {
      if (senderShouldFail) return false;
      dc1Sent.push(payload);
      return true;
    });

    transport.handleExternalUpstreamEvent({
      event_type: 'function_call',
      call_id: 'call_epoch_shift_1',
      name: 'ui_observe',
      arguments: { query: 'first' },
    });
    await new Promise((r) => setTimeout(r, 10));

    senderShouldFail = true;
    resolveTool1({ ok: true, step: 'after_epoch_shift' });
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(dc1Sent.length, 0);
    assert.equal(transport.connected, false);
    assert.equal(transport.state, 'connecting');
    assert.equal(transport.canAcceptSystemEvents(), true);

    // Next bridge attach flushes queued function_result
    const dc2Sent: Array<Record<string, unknown>> = [];
    let senderShouldThrow = false;
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        if (senderShouldThrow) throw new Error('DataChannel closing');
        dc2Sent.push(payload);
        return true;
      },
      { emitReady: false },
    );
    assert.equal(dc2Sent.length, 1);
    assert.equal(dc2Sent[0]?.event_type, 'function_result');
    assert.equal(dc2Sent[0]?.call_id, 'call_epoch_shift_1');

    // 2. Sender throws during executeToolCall and sendMidSessionInput -> detaches sender and queues both
    transport.handleExternalUpstreamEvent({
      event_type: 'function_call',
      call_id: 'call_throw_2',
      name: 'ui_observe',
      arguments: { query: 'second' },
    });
    await new Promise((r) => setTimeout(r, 10));

    senderShouldThrow = true;
    resolveTool2({ ok: true, step: 'after_throw' });
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(transport.connected, false);
    assert.equal(transport.state, 'connecting');
    assert.equal(transport.sendMidSessionInput('Queued after throw', 'queue'), true);

    const dc3Sent: Array<Record<string, unknown>> = [];
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        dc3Sent.push(payload);
        return true;
      },
      { emitReady: false },
    );
    assert.equal(dc3Sent.length, 2);
    assert.equal(dc3Sent[0]?.event_type, 'function_result');
    assert.equal(dc3Sent[0]?.call_id, 'call_throw_2');
    assert.equal(dc3Sent[1]?.event_type, 'input');

    // 3. Oversized payload failing budgetWebRtcPayload must NOT detach sender or enqueue
    // Force a tiny maxMessageSize where an uncompactable custom payload fails budget validation
    const dc4Sent: Array<Record<string, unknown>> = [];
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        dc4Sent.push(payload);
        return true;
      },
      { emitReady: false, maxMessageSize: 1_024 },
    );
    const oversizedUncompactable = (
      transport as unknown as {
        sendOrQueueWebRtcPayload: (p: Record<string, unknown>) => boolean;
        pendingWebRtcEvents: unknown[];
      }
    ).sendOrQueueWebRtcPayload({
      event_type: 'custom.oversized',
      blob: 'X'.repeat(2_048),
    });
    assert.equal(oversizedUncompactable, false);
    assert.equal(transport.connected, true, 'Oversized payload must not detach healthy sender');
    assert.equal(
      (transport as unknown as { pendingWebRtcEvents: unknown[] }).pendingWebRtcEvents.length,
      0,
      'Oversized payload must not be enqueued',
    );

    // 4. suspendWebRtcDataChannelBridge() detaches bridge and preserves queued items; resetWebRtcBridgeOnly clears them
    transport.suspendWebRtcDataChannelBridge();
    assert.equal(transport.connected, false);
    assert.equal(transport.state, 'connecting');
    assert.equal(transport.canAcceptSystemEvents(), true);
    assert.equal(transport.sendMidSessionInput('Preserved across suspend', 'queue'), true);
    transport.suspendWebRtcDataChannelBridge(); // idempotent
    assert.equal(
      (transport as unknown as { pendingWebRtcEvents: unknown[] }).pendingWebRtcEvents.length,
      1,
    );

    transport.resetWebRtcBridgeOnly();
    assert.equal(transport.canAcceptSystemEvents(), false);
    assert.equal(
      (transport as unknown as { pendingWebRtcEvents: unknown[] }).pendingWebRtcEvents.length,
      0,
    );
    await transport.detach();
  });

  it('preserves unsent items and exact pendingWebRtcEventBytes when flushWebRtcRenegotiationQueue hits false, throw, or sender swap, and skips superseded interactionId items', async () => {
    const fetchMock: typeof fetch = async () =>
      new Response(JSON.stringify({ id: 'int_flush_safe_1', status: 'idle' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const transport = new GeminiLiveDuplexTransport({
      model: 'gemini-live-1',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeFlushSafeKey',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
    });
    cleanups.push(() => transport.detach());

    const internals = transport as unknown as {
      pendingWebRtcEvents: Array<{
        payload: Record<string, unknown>;
        byteLength: number;
        interactionId: string | null;
      }>;
      pendingWebRtcEventBytes: number;
    };

    const assertExactByteCount = () => {
      const expected = internals.pendingWebRtcEvents.reduce((sum, item) => sum + item.byteLength, 0);
      assert.equal(
        internals.pendingWebRtcEventBytes,
        expected,
        'pendingWebRtcEventBytes must exactly match sum of remaining queued items',
      );
    };

    await transport.prepareWebRtcInteraction(
      { sessionId: 'msess_flush_safe', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_flush_safe', isRunning: false, recentMessages: [] }),
    );
    transport.attachWebRtcDataChannelBridge(() => true);

    // 1. False return on item 1 -> items 1 and 2 remain with exact byte count and flush on next attach
    transport.suspendWebRtcDataChannelBridge();
    assert.equal(transport.sendMidSessionInput('msg-0', 'queue'), true);
    assert.equal(transport.sendMidSessionInput('msg-1', 'queue'), true);
    assert.equal(transport.sendMidSessionInput('msg-2', 'queue'), true);
    assert.equal(internals.pendingWebRtcEvents.length, 3);
    assertExactByteCount();

    const sentBeforeFalse: string[] = [];
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        const text = (payload.content as Array<{ text: string }>)[0]?.text ?? '';
        if (text === 'msg-1') return false;
        sentBeforeFalse.push(text);
        return true;
      },
      { emitReady: false },
    );
    assert.deepEqual(sentBeforeFalse, ['msg-0']);
    assert.equal(internals.pendingWebRtcEvents.length, 2);
    assertExactByteCount();
    assert.equal(transport.connected, false);
    assert.equal(transport.state, 'connecting');

    const sentAfterFalse: string[] = [];
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        sentAfterFalse.push((payload.content as Array<{ text: string }>)[0]?.text ?? '');
        return true;
      },
      { emitReady: false },
    );
    assert.deepEqual(sentAfterFalse, ['msg-1', 'msg-2']);
    assert.equal(internals.pendingWebRtcEvents.length, 0);
    assert.equal(internals.pendingWebRtcEventBytes, 0);

    // 2. Thrown error on item 1 -> items 1 and 2 remain with exact byte count and flush on next attach
    transport.suspendWebRtcDataChannelBridge();
    assert.equal(transport.sendMidSessionInput('throw-0', 'queue'), true);
    assert.equal(transport.sendMidSessionInput('throw-1', 'queue'), true);
    assert.equal(transport.sendMidSessionInput('throw-2', 'queue'), true);

    const sentBeforeThrow: string[] = [];
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        const text = (payload.content as Array<{ text: string }>)[0]?.text ?? '';
        if (text === 'throw-1') throw new Error('DC send failed');
        sentBeforeThrow.push(text);
        return true;
      },
      { emitReady: false },
    );
    assert.deepEqual(sentBeforeThrow, ['throw-0']);
    assert.equal(internals.pendingWebRtcEvents.length, 2);
    assertExactByteCount();

    const sentAfterThrow: string[] = [];
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        sentAfterThrow.push((payload.content as Array<{ text: string }>)[0]?.text ?? '');
        return true;
      },
      { emitReady: false },
    );
    assert.deepEqual(sentAfterThrow, ['throw-1', 'throw-2']);
    assert.equal(internals.pendingWebRtcEvents.length, 0);
    assert.equal(internals.pendingWebRtcEventBytes, 0);

    // 3. Sender swap mid-flush -> unsent items remain with exact byte count and flush on next attach
    transport.suspendWebRtcDataChannelBridge();
    assert.equal(transport.sendMidSessionInput('swap-0', 'queue'), true);
    assert.equal(transport.sendMidSessionInput('swap-1', 'queue'), true);
    assert.equal(transport.sendMidSessionInput('swap-2', 'queue'), true);

    const sentBeforeSwap: string[] = [];
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        const text = (payload.content as Array<{ text: string }>)[0]?.text ?? '';
        sentBeforeSwap.push(text);
        if (text === 'swap-0') {
          transport.suspendWebRtcDataChannelBridge();
        }
        return true;
      },
      { emitReady: false },
    );
    assert.deepEqual(sentBeforeSwap, ['swap-0']);
    assert.equal(internals.pendingWebRtcEvents.length, 2);
    assertExactByteCount();

    // 4. Superseded interactionId items are skipped while active interactionId items replay in FIFO order
    const stalePayload = {
      event_type: 'input',
      content: [{ type: 'text', text: 'stale-interaction-msg' }],
      mode: 'queue',
    };
    const staleBytes = Buffer.byteLength(JSON.stringify(stalePayload), 'utf8');
    internals.pendingWebRtcEvents.unshift({
      payload: stalePayload,
      byteLength: staleBytes,
      interactionId: 'int_superseded_0',
    });
    internals.pendingWebRtcEventBytes += staleBytes;
    assertExactByteCount();

    const sentAfterSwap: string[] = [];
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        sentAfterSwap.push((payload.content as Array<{ text: string }>)[0]?.text ?? '');
        return true;
      },
      { emitReady: false },
    );
    assert.deepEqual(sentAfterSwap, ['swap-1', 'swap-2']);
    assert.equal(internals.pendingWebRtcEvents.length, 0);
    assert.equal(internals.pendingWebRtcEventBytes, 0);

    await transport.detach();
  });

  it('accepts notifySystemEvent during requires_reconnection, bootstrap exit, and voice switch, recording milestones and flushing on reconnect while preserving duplex-1 fallback', async () => {
    let createSeq = 0;
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/interactions') && init?.method === 'POST') {
        createSeq += 1;
        return new Response(JSON.stringify({ id: `int_sys_ev_${createSeq}`, status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
    };

    const milestones: string[] = [];
    const transport = new GeminiLiveDuplexTransport({
      model: 'gemini-live-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      fetchImpl: fetchMock,
      onMilestone: (m) => milestones.push(m.summary),
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeSysEvKey',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
    });
    cleanups.push(() => transport.detach());

    await transport.prepareWebRtcInteraction(
      { sessionId: 'msess_sys_ev', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_sys_ev', isRunning: false, recentMessages: [] }),
    );
    transport.attachWebRtcDataChannelBridge(() => true);

    // 1. During interaction.requires_reconnection
    transport.handleExternalUpstreamEvent({ event_type: 'interaction.requires_reconnection' });
    assert.equal(transport.connected, false);
    assert.equal(transport.canAcceptSystemEvents(), true);
    assert.equal(transport.notifySystemEvent('[Worker] Build completed during reconnect'), true);
    assert.ok(milestones.includes('[Worker] Build completed during reconnect'));

    const flushedAfterReconnect: Array<Record<string, unknown>> = [];
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        flushedAfterReconnect.push(payload);
        return true;
      },
      { emitReady: false },
    );
    assert.equal(flushedAfterReconnect.length, 1);
    assert.equal(flushedAfterReconnect[0]?.event_type, 'input');
    assert.equal(
      (flushedAfterReconnect[0]?.content as Array<{ text: string }>)[0]?.text,
      '[Worker] Build completed during reconnect',
    );

    // Complete the flushed mid-session reply turn before testing the bootstrap exit renegotiation window
    transport.handleExternalUpstreamEvent({
      event_type: 'interaction.status_update',
      status: 'idle',
    });

    // 2. During bootstrap exit renegotiation window
    const exited = await transport.exitBootstrapMode();
    assert.equal(exited, true);
    assert.equal(transport.connected, false);
    assert.equal(transport.canAcceptSystemEvents(), true);
    assert.equal(transport.notifySystemEvent('[Bootstrap] User typed during exit'), true);
    assert.ok(milestones.includes('[Bootstrap] User typed during exit'));

    const flushedAfterBootstrap: Array<Record<string, unknown>> = [];
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        flushedAfterBootstrap.push(payload);
        return true;
      },
      { emitReady: false },
    );
    assert.equal(flushedAfterBootstrap.length, 1);
    assert.equal(
      (flushedAfterBootstrap[0]?.content as Array<{ text: string }>)[0]?.text,
      '[Bootstrap] User typed during exit',
    );

    // 3. During voice switch renegotiation window
    const switched = await transport.switchVoice('Puck', { announce: false });
    assert.equal(switched, true);
    assert.equal(transport.connected, false);
    assert.equal(transport.canAcceptSystemEvents(), true);
    assert.equal(transport.notifySystemEvent('[VoiceSwitch] Worker milestone arrived', { immediate: true }), true);
    assert.ok(milestones.includes('[VoiceSwitch] Worker milestone arrived'));

    const flushedAfterVoiceSwitch: Array<Record<string, unknown>> = [];
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        flushedAfterVoiceSwitch.push(payload);
        return true;
      },
      { emitReady: false },
    );
    assert.equal(flushedAfterVoiceSwitch.length, 1);
    assert.equal(flushedAfterVoiceSwitch[0]?.mode, 'immediate');
    assert.equal(
      (flushedAfterVoiceSwitch[0]?.content as Array<{ text: string }>)[0]?.text,
      '[VoiceSwitch] Worker milestone arrived',
    );

    await transport.detach();

    // 4. gemini-live-duplex-1 still records milestones/piggybacks without emitting illegal input frames
    const duplexMilestones: string[] = [];
    const duplexTransport = new GeminiLiveDuplexTransport({
      model: 'gemini-live-duplex-1',
      fetchImpl: fetchMock,
      onMilestone: (m) => duplexMilestones.push(m.summary),
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeDuplexSysEvKey',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
    });
    cleanups.push(() => duplexTransport.detach());

    await duplexTransport.prepareWebRtcInteraction(
      { sessionId: 'msess_duplex_sys_ev', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_duplex_sys_ev', isRunning: false, recentMessages: [] }),
    );
    duplexTransport.attachWebRtcDataChannelBridge(() => true);
    duplexTransport.handleExternalUpstreamEvent({ event_type: 'interaction.requires_reconnection' });
    assert.equal(duplexTransport.notifySystemEvent('[Duplex] Background task done'), true);
    assert.ok(duplexMilestones.includes('[Duplex] Background task done'));

    const duplexSent: Array<Record<string, unknown>> = [];
    duplexTransport.attachWebRtcDataChannelBridge(
      (payload) => {
        duplexSent.push(payload);
        return true;
      },
      { emitReady: false },
    );
    assert.equal(
      duplexSent.some((p) => p.event_type === 'input'),
      false,
      'gemini-live-duplex-1 must never emit illegal mid-session input frames on reconnect',
    );

    await duplexTransport.detach();
  });

  it('exitBootstrapMode() waits when notifySystemEvent() runs right before it on WebRTC and swaps after audio.turn_idle or safety timeout', async () => {
    const createdBodies: Array<Record<string, unknown>> = [];
    let createSeq = 0;
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/interactions') && init?.method === 'POST') {
        createSeq += 1;
        createdBodies.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ id: `int_rtc_defer_${createSeq}`, status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
    };

    // Part 1: notifySystemEvent right before exitBootstrapMode defers swap until audio.turn_idle
    const sentFramesA: Array<Record<string, unknown>> = [];
    const renegotiatesA: Array<{ interactionId: string }> = [];
    const eventsA: ManagedDuplexAudioEvent[] = [];
    const transportA = new GeminiLiveTransport({
      model: 'gemini-live-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      pendingMidSessionReplyTimeoutMs: 5_000,
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeWebRtcDeferIdle',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      onWebRtcRenegotiate: (payload) => renegotiatesA.push({ interactionId: payload.interactionId }),
    });
    cleanups.push(() => transportA.detach());
    transportA.subscribe((ev) => eventsA.push(ev));

    await transportA.prepareWebRtcInteraction(
      { sessionId: 'bootstrap_defer_1', voiceName: 'Aoede' },
      () => ({ sessionId: 'bootstrap_defer_1', isRunning: false, recentMessages: [] }),
    );
    transportA.attachWebRtcDataChannelBridge((payload) => {
      sentFramesA.push(payload);
      return true;
    });

    const notified = transportA.notifySystemEvent(
      'System update: "Daily Briefing" is already generating on screen.',
    );
    assert.equal(notified, true);
    assert.equal(sentFramesA.length, 1);
    assert.equal(sentFramesA[0]!.event_type, 'input');

    const exitedA = await transportA.exitBootstrapMode();
    assert.equal(exitedA, true);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      renegotiatesA.length,
      0,
      'exitBootstrapMode must wait for pending mid-session reply before tearing down WebRTC',
    );
    assert.equal(transportA.state, 'connected');

    // Upstream emits interaction.status_update(status: 'idle') -> emits audio.turn_idle and swaps
    transportA.handleExternalUpstreamEvent({
      event_type: 'interaction.status_update',
      status: 'idle',
    });
    await waitForCondition(
      () =>
        eventsA.some((ev) => ev.type === 'audio.turn_idle') && renegotiatesA.length === 1,
      1_500,
      'deferred bootstrap-exit swap runs after audio.turn_idle',
    );
    assert.equal(renegotiatesA[0]!.interactionId, 'int_rtc_defer_2');
    await transportA.detach();

    // Part 2: Silent upstream model (no audio/status ever arrives) -> safety timeout clears guard and swaps
    const renegotiatesB: Array<{ interactionId: string }> = [];
    const transportB = new GeminiLiveTransport({
      model: 'gemini-live-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      pendingMidSessionReplyTimeoutMs: 60,
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeWebRtcDeferTimeout',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      onWebRtcRenegotiate: (payload) => renegotiatesB.push({ interactionId: payload.interactionId }),
    });
    cleanups.push(() => transportB.detach());

    await transportB.prepareWebRtcInteraction(
      { sessionId: 'bootstrap_defer_timeout_1', voiceName: 'Aoede' },
      () => ({ sessionId: 'bootstrap_defer_timeout_1', isRunning: false, recentMessages: [] }),
    );
    transportB.attachWebRtcDataChannelBridge(() => true);

    assert.equal(
      transportB.notifySystemEvent('System update: card is generating.'),
      true,
    );
    assert.equal(await transportB.exitBootstrapMode(), true);
    assert.equal(renegotiatesB.length, 0, 'Must wait before safety timeout elapses');

    await waitForCondition(
      () => renegotiatesB.length === 1,
      1_500,
      'safety timeout clears pending-reply guard and completes bootstrap-exit swap',
    );
    assert.equal(renegotiatesB[0]!.interactionId, 'int_rtc_defer_4');
    await transportB.detach();
  });

  it('runPendingBootstrapExitSwap() aborts teardown and stays pending if model audio or mid-session input arrives while prepareWebRtcInteraction is in flight', async () => {
    let createSeq = 0;
    let releaseSecondCreate: () => void = () => {};
    let resolveSecondStarted!: () => void;
    const secondCreateStarted = new Promise<void>((resolve) => {
      resolveSecondStarted = resolve;
    });

    let releaseFifthCreate: () => void = () => {};
    let resolveFifthStarted!: () => void;
    const fifthCreateStarted = new Promise<void>((resolve) => {
      resolveFifthStarted = resolve;
    });

    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/interactions') && init?.method === 'POST') {
        createSeq += 1;
        const seq = createSeq;
        if (seq === 2) {
          resolveSecondStarted();
          await new Promise<void>((resolve) => {
            releaseSecondCreate = resolve;
          });
        } else if (seq === 5) {
          resolveFifthStarted();
          await new Promise<void>((resolve) => {
            releaseFifthCreate = resolve;
          });
        }
        return new Response(JSON.stringify({ id: `int_rtc_inflight_${seq}`, status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
    };

    // Case 1: Model audio arrives while prepareWebRtcInteraction is in flight
    const renegotiatesA: Array<{ interactionId: string }> = [];
    const transportA = new GeminiLiveTransport({
      model: 'gemini-live-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeWebRtcInFlightAudio',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      onWebRtcRenegotiate: (payload) => renegotiatesA.push({ interactionId: payload.interactionId }),
    });
    cleanups.push(() => transportA.detach());

    await transportA.prepareWebRtcInteraction(
      { sessionId: 'bootstrap_inflight_audio', voiceName: 'Aoede' },
      () => ({ sessionId: 'bootstrap_inflight_audio', isRunning: false, recentMessages: [] }),
    );
    transportA.attachWebRtcDataChannelBridge(() => true);

    const exitPromiseA = transportA.exitBootstrapMode();
    await secondCreateStarted;

    // Model starts speaking on the active peer while prepareWebRtcInteraction is in flight
    transportA.handleExternalUpstreamEvent(
      { event_type: 'output.audio.start', mime_type: 'audio/pcm;rate=24000' },
      { interactionId: 'int_rtc_inflight_1' },
    );
    releaseSecondCreate?.();
    assert.equal(await exitPromiseA, true);

    assert.equal(
      renegotiatesA.length,
      0,
      'Must abort teardown when model audio started during prepareWebRtcInteraction',
    );
    assert.equal(transportA.state, 'connected');
    assert.equal(
      transportA.currentInteractionId,
      'int_rtc_inflight_1',
      'Active interactionId must remain unchanged when teardown is deferred',
    );

    // Model finishes speaking on original interaction -> deferred swap now completes
    transportA.handleExternalUpstreamEvent(
      { event_type: 'output.audio.stop' },
      { interactionId: 'int_rtc_inflight_1' },
    );
    await waitForCondition(
      () => renegotiatesA.length === 1,
      1_500,
      'deferred swap completes after output.audio.stop on original interaction',
    );
    assert.equal(renegotiatesA[0]!.interactionId, 'int_rtc_inflight_3');
    await transportA.detach();

    // Case 2: Mid-session input arrives while prepareWebRtcInteraction is in flight
    const sentFramesB: Array<Record<string, unknown>> = [];
    const renegotiatesB: Array<{ interactionId: string }> = [];
    const transportB = new GeminiLiveTransport({
      model: 'gemini-live-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeWebRtcInFlightInput',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      onWebRtcRenegotiate: (payload) => renegotiatesB.push({ interactionId: payload.interactionId }),
    });
    cleanups.push(() => transportB.detach());

    await transportB.prepareWebRtcInteraction(
      { sessionId: 'bootstrap_inflight_input', voiceName: 'Aoede' },
      () => ({ sessionId: 'bootstrap_inflight_input', isRunning: false, recentMessages: [] }),
    );
    transportB.attachWebRtcDataChannelBridge((payload) => {
      sentFramesB.push(payload);
      return true;
    });

    const exitPromiseB = transportB.exitBootstrapMode();
    await fifthCreateStarted;

    assert.equal(
      transportB.notifySystemEvent('System update: starter card is now generating.'),
      true,
    );
    assert.equal(sentFramesB.length, 1);
    assert.equal(sentFramesB[0]!.event_type, 'input');

    releaseFifthCreate?.();
    assert.equal(await exitPromiseB, true);

    assert.equal(
      renegotiatesB.length,
      0,
      'Must abort teardown when mid-session input arrived during prepareWebRtcInteraction',
    );
    assert.equal(transportB.state, 'connected');
    assert.equal(transportB.currentInteractionId, 'int_rtc_inflight_4');

    // Output interrupted clears pending-reply guard and completes swap
    transportB.handleExternalUpstreamEvent(
      { event_type: 'output.interrupted' },
      { interactionId: 'int_rtc_inflight_4' },
    );
    await waitForCondition(
      () => renegotiatesB.length === 1,
      1_500,
      'deferred swap completes after output.interrupted',
    );
    assert.equal(renegotiatesB[0]!.interactionId, 'int_rtc_inflight_6');
    await transportB.detach();
  });

  it('notifySystemEvent() during WebRTC connecting renegotiation returns true, records recentMilestones, and flushes on attachWebRtcDataChannelBridge', async () => {
    let createSeq = 0;
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/interactions') && init?.method === 'POST') {
        createSeq += 1;
        return new Response(JSON.stringify({ id: `int_rtc_reneg_q_${createSeq}`, status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
    };

    const milestones: Array<{ summary: string; sessionId: string }> = [];
    const renegotiates: Array<{ interactionId: string }> = [];
    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeWebRtcRenegQueue',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      onMilestone: (m) => milestones.push({ summary: m.summary, sessionId: m.sessionId }),
      onWebRtcRenegotiate: (payload) => renegotiates.push({ interactionId: payload.interactionId }),
    });
    cleanups.push(() => transport.detach());

    // Disconnected outside WebRTC renegotiation -> must still return false
    assert.equal(transport.notifySystemEvent('Should drop while idle'), false);

    await transport.prepareWebRtcInteraction(
      { sessionId: 'bootstrap_reneg_q_1', voiceName: 'Aoede' },
      () => ({ sessionId: 'bootstrap_reneg_q_1', isRunning: false, recentMessages: [] }),
    );
    const oldChannelFrames: Array<Record<string, unknown>> = [];
    transport.attachWebRtcDataChannelBridge((payload) => {
      oldChannelFrames.push(payload);
      return true;
    });

    // Trigger bootstrap-exit swap -> transport enters 'connecting' with externalEventSender = null
    assert.equal(await transport.exitBootstrapMode(), true);
    assert.equal(renegotiates.length, 1);
    assert.equal(transport.state, 'connecting');
    assert.equal(transport.connected, false);

    // System notification arrives while renegotiating -> accepted, recorded in recentMilestones, queued
    const accepted = transport.notifySystemEvent(
      'System update: dashboard synthesis finished during renegotiation.',
    );
    assert.equal(accepted, true);
    assert.equal(oldChannelFrames.length, 0);
    assert.equal(milestones.length, 1);
    assert.ok(
      milestones[0]!.summary.includes('dashboard synthesis finished during renegotiation'),
      'notifySystemEvent during renegotiation must append to recentMilestones',
    );

    // New DataChannel binds -> queued notification flushes onto new channel
    const newChannelFrames: Array<Record<string, unknown>> = [];
    transport.attachWebRtcDataChannelBridge((payload) => {
      newChannelFrames.push(payload);
      return true;
    });
    assert.equal(newChannelFrames.length, 1);
    assert.equal(newChannelFrames[0]!.event_type, 'input');
    const content = newChannelFrames[0]!.content as Array<{ type?: string; text?: string }>;
    assert.ok(
      content[0]?.text?.includes('dashboard synthesis finished during renegotiation'),
      'Queued system notification must flush onto the incoming WebRTC DataChannel',
    );

    // After detach (tearing down / closed) -> must return false
    await transport.detach();
    assert.equal(transport.notifySystemEvent('Should drop after detach'), false);
  });
});

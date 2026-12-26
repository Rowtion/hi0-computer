import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { after, describe, it } from 'node:test';
import type { Duplex } from 'node:stream';
import { SETTINGS_OPEN_TARGETS } from '@hi0/protocol';
import {
  applySubtitleStylePatch,
  buildDeliverableMarkdownFilename,
  buildGroundedFallbackHi0UiDocument,
  buildHi0SystemSettingsParametersSchema,
  buildRecallHistoryParametersSchema,
  buildRememberPreferenceParametersSchema,
  buildSynthesizeIntelligentUiParametersSchema,
  compileStreamingHi0Ui,
  composeIntelligentUiSynthesisInstructions,
  composeInteractiveHtmlAppInstructions,
  DEFAULT_LIVE_SUBTITLE_STYLE,
  disposeSmokeTestWorkerPool,
  extractInteractiveHtmlFromStream,
  extractRawHi0UiJsonFromStream,
  GEMINI_BIDI_FALLBACK_MODELS,
  GEMINI_LIVE_DUPLEX_DEFAULT_MODEL,
  GEMINI_LIVE_MAX_PRECONNECT_AUDIO_BYTES,
  GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES,
  GEMINI_LIVE_MULTILINGUAL_MODEL,
  GEMINI_LIVE_SILENCE_20MS_BASE64,
  GEMINI_LIVE_SILENCE_20MS_BYTES,
  GEMINI_LIVE_VAD_PRIME_40MS_BASE64,
  GEMINI_LIVE_VAD_PRIME_MS,
  GeminiLiveDuplexTransport,
  inferIntelligentUiSynthesisMode,
  INTERACTIVE_HTML_APP_CSP,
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

describe('GeminiLiveDuplexTransport (gemini-live-duplex-1 Interactions Live + BidiGenerateContent fallback)', () => {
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
    assert.equal(transport.modelId, GEMINI_LIVE_MULTILINGUAL_MODEL);
    assert.equal(transport.currentInteractionId, 'v1_live_test_001');
    assert.equal(events[0]?.type, 'audio.ready');

    // Verify wire URL and `interaction.create` structure + anti-hallucination system_instruction invariants
    const createWire = receivedWireMessages[0]!;
    assert.match(createWire.url, /^\/v1beta\/interactions\/live\?key=/);
    assert.equal(createWire.msg.event_type, 'interaction.create');
    assert.equal(createWire.msg.model, 'gemini-live-1');
    assert.equal(createWire.msg.store, false);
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
      sysInst.length < 950,
      `Expected concise system_instruction (<950 chars), got ${sysInst.length} chars`,
    );
    assert.ok(
      sysInst.includes('resourcefully') &&
        sysInst.includes('ground claims in tool results'),
      'system_instruction must stay minimal, resourceful, and grounded in tool results',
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

  it('falls back automatically to BidiGenerateContent (models/gemini-4-live) when gemini-live-duplex-1 is unavailable and scrubs API keys on failure', async () => {
    const setupMessages: Array<{ url: string; msg: Record<string, unknown> }> = [];
    let activeBidiPeer: MockWsPeer | null = null;

    const mockServer = await startMockWsServer((peer, hooks) => {
      hooks.onJson((msg) => {
        setupMessages.push({ url: peer.url, msg });
        if (peer.url.includes('/interactions/live')) {
          peer.sendJson({
            event_type: 'error',
            error: { message: 'Model gemini-live-duplex-1 not enabled for this key' },
          });
          peer.close(1007, 'Unsupported model');
          return;
        }
        if ('setup' in msg) {
          activeBidiPeer = peer;
          peer.sendJson({ setupComplete: {} });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const events: ManagedDuplexAudioEvent[] = [];
    const transport = new GeminiLiveDuplexTransport({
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
      },
    });
    cleanups.push(() => transport.detach());
    transport.subscribe((e) => events.push(e));

    await transport.attach({ sessionId: 'msess_bidi_01', voiceName: 'Aoede' }, () => ({
      sessionId: 'msess_bidi_01',
      isRunning: false,
      recentMessages: [],
    }));

    assert.equal(transport.connected, true);
    assert.equal(transport.protocolMode, 'bidi');
    assert.equal(transport.modelId, GEMINI_BIDI_FALLBACK_MODELS[0]);

    // Verify `realtimeInput` audio + `serverContent` + `toolCall` -> `toolResponse` on Bidi fallback
    transport.sendAudioFrame({
      pcm16: Buffer.alloc(640, 2),
      sampleRateHz: 16_000,
      channels: 1,
      timestamp: Date.now(),
    });
    await waitForCondition(
      () => setupMessages.some((m) => 'realtimeInput' in m.msg),
      1_500,
      'bidi realtimeInput',
    );

    assert.ok(activeBidiPeer);
    (activeBidiPeer as MockWsPeer).sendJson({
      toolCall: {
        functionCalls: [
          {
            id: 'bidi_call_1',
            name: 'get_live_stage_status',
            args: {},
          },
        ],
      },
    });

    await waitForCondition(
      () => setupMessages.some((m) => 'toolResponse' in m.msg),
      1_500,
      'bidi toolResponse',
    );

    (activeBidiPeer as MockWsPeer).sendJson({
      serverContent: {
        inputTranscription: { text: 'Hello there', finished: true },
        outputTranscription: { text: 'Hi from Gemini 4 Live!', finished: false },
        modelTurn: {
          parts: [
            {
              inlineData: {
                mimeType: 'audio/pcm;rate=24000',
                data: Buffer.alloc(960, 5).toString('base64'),
              },
            },
          ],
        },
        turnComplete: true,
      },
    });

    await waitForCondition(
      () => events.some((e) => e.type === 'audio.output'),
      1_500,
      'bidi audio.output',
    );
    assert.ok(
      events.some((e) => e.type === 'audio.transcript.output' && e.delta.includes('Gemini 4 Live')),
    );
    await transport.detach();

    // Also verify zero raw API key leakage when both primary & fallback reject
    const secretKey = 'AIzaSyTopSecretMustBeScrubbed123456';
    const rejectServer = await startMockWsServer((peer) => {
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

  it('accumulates BidiGenerateContent multi-chunk inputTranscription deltas across turns without overwriting earlier words', async () => {
    let serverPeer: MockWsPeer | null = null;
    const server = await startMockWsServer((peer, hooks) => {
      serverPeer = peer;
      hooks.onJson((msg) => {
        if ('setup' in msg) {
          peer.sendJson({ setupComplete: {} });
        }
      });
    });
    cleanups.push(() => server.close());

    const inputEvents: Array<{ text: string; final: boolean }> = [];
    const transport = new GeminiLiveDuplexTransport({
      preferredMode: 'bidi',
      model: 'models/gemini-4-live',
      resolveCredentials: () => ({
        apiKey: 'AIzaSyBidiInputAccumTest_01',
        baseUrl: `${server.baseUrl}/v1beta`,
      }),
    });
    cleanups.push(() => transport.detach());

    transport.subscribe((ev) => {
      if (ev.type === 'audio.transcript.input') {
        inputEvents.push({ text: ev.text, final: ev.final });
      }
    });

    await transport.attach({ sessionId: 'msess_bidi_input' }, () => ({
      sessionId: 'msess_bidi_input',
      isRunning: false,
      recentMessages: [],
    }));
    assert.ok(serverPeer);

    // Turn 1: incremental ASR delta chunks
    (serverPeer as MockWsPeer).sendJson({
      serverContent: { inputTranscription: { text: '今天', finished: false } },
    });
    (serverPeer as MockWsPeer).sendJson({
      serverContent: { inputTranscription: { text: '科技圈', finished: false } },
    });
    (serverPeer as MockWsPeer).sendJson({
      serverContent: { inputTranscription: { text: '有什么事', finished: true } },
    });
    (serverPeer as MockWsPeer).sendJson({
      serverContent: {
        outputTranscription: { text: '我来帮你看看。', finished: true },
        turnComplete: true,
      },
    });
    // Turn 2: fresh user utterance starts cleanly without Turn 1 prefix
    (serverPeer as MockWsPeer).sendJson({
      serverContent: { inputTranscription: { text: '点开第二个', finished: true } },
    });

    await waitForCondition(() => inputEvents.length >= 4, 1_500, '4 Bidi input transcript events');
    assert.deepEqual(inputEvents, [
      { text: '今天', final: false },
      { text: '今天科技圈', final: false },
      { text: '今天科技圈有什么事', final: true },
      { text: '点开第二个', final: true },
    ]);

    await transport.detach();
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

  it('buffers pre-handshake user speech (even across candidate fallback) and flushes FIFO on setupComplete + caches verified fallback candidate across clicks', async () => {
    let interactionsCreateCount = 0;
    let bidiSetupCount = 0;
    const receivedPcmChunks: Buffer[] = [];

    const mockServer = await startMockWsServer((peer, hooks) => {
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          interactionsCreateCount += 1;
          // Simulate unavailable primary interactions_live endpoint on first click
          peer.sendJson({
            event_type: 'error',
            error: { message: 'Model gemini-live-duplex-1 unavailable in region' },
          });
          return;
        }
        if ('setup' in msg) {
          bidiSetupCount += 1;
          // Delay setupComplete by 120ms while user speech frames are actively arriving!
          setTimeout(() => {
            peer.sendJson({ setupComplete: {} });
          }, 120);
          return;
        }
        const rt = msg.realtimeInput as
          | { mediaChunks?: Array<{ mimeType?: string; data?: string }> }
          | undefined;
        if (rt?.mediaChunks) {
          for (const ch of rt.mediaChunks) {
            if (typeof ch.data === 'string' && ch.data) {
              receivedPcmChunks.push(Buffer.from(ch.data, 'base64'));
            }
          }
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

    // 2 more speech frames arrive mid-handshake while waiting for delayed setupComplete
    await new Promise((r) => setTimeout(r, 40));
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
    assert.equal(bidiSetupCount, 1);

    // 1 live post-handshake frame arrives after setupComplete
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

    // Click #2 on a brand-new transport instance skips the failing primary candidate immediately via verified candidate cache!
    const transport2 = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyPreRollAndCacheTest_01',
        baseUrl: `${mockServer.baseUrl}/v1beta`,
      }),
    });
    cleanups.push(() => transport2.detach());
    await transport2.attach({ sessionId: 'msess_preroll_2' }, () => ({
      sessionId: 'msess_preroll_2',
      isRunning: false,
      recentMessages: [],
    }));
    assert.equal(
      interactionsCreateCount,
      1,
      'Second voice click must promote verified Bidi candidate without re-failing on dead primary endpoint',
    );
    assert.equal(bidiSetupCount, 2);
    await transport2.detach();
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
      wallpaper: 'alpine-mist',
      language: 'zh-Hans',
      orbPreset: 'nebula',
    });

    // Concise system instruction: under 500 chars, zero RULE: bloat, no awkward "system settings" self-advertisement
    assert.ok(LIVE_VOICE_SYSTEM_INSTRUCTION.length < 300);
    assert.doesNotMatch(LIVE_VOICE_SYSTEM_INSTRUCTION, /RULE:|System Settings|configure_system/i);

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
      thinking_level: 'minimal',
      speech_config: [{ voice: 'Aoede' }],
    });
    assert.match(String(createPayloads[0]?.system_instruction), /current_voice: Aoede/);
    assert.ok(String(createPayloads[0]?.system_instruction).length < 950);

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
      thinking_level: 'minimal',
      speech_config: [{ voice: 'Puck' }],
    });
    assert.match(String(createPayloads[1]?.system_instruction), /current_voice: Puck/);
    assert.ok(
      emittedEvents.some((ev) => ev.type === 'audio.barge_in'),
      'switchVoice must emit audio.barge_in to clear stale old-voice playback',
    );
    await waitForCondition(
      () => inputPayloads.length === 1,
      1_000,
      'interactions_live input confirmation prompt sent on new voice socket',
    );
    assert.ok(
      Array.isArray(inputPayloads[0]?.content) &&
        String((inputPayloads[0]?.content as Array<{ text?: string }>)[0]?.text ?? '').includes('Puck'),
      'New interactions_live socket must receive confirmation prompt naming the new voice',
    );
    await transport.detach();
  });

  it('primes gemini-live-1 Interactions Live with 320ms VAD silence before 0ms-burst flushing multi-second pre-roll speech', async () => {
    assert.equal(GEMINI_LIVE_VAD_PRIME_MS, 320);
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
      model: GEMINI_LIVE_MULTILINGUAL_MODEL,
      preferredMode: 'interactions_live',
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

    // All 8 VAD prime frames (320ms) + 10 burst-flushed 1280B speech frames arrive immediately!
    await waitForCondition(
      () => audioAppends.length >= 18,
      500,
      '8 VAD prime frames + 10 burst-flushed pre-roll frames on gemini-live-1',
    );
    for (let i = 0; i < 8; i += 1) {
      assert.equal(
        audioAppends[i],
        GEMINI_LIVE_VAD_PRIME_40MS_BASE64,
        `Frame ${i} must be 40ms VAD priming silence before opening speech`,
      );
    }
    const flushedSpeech = Buffer.concat(
      audioAppends.slice(8, 18).map((b64) => Buffer.from(b64, 'base64')),
    );
    assert.equal(
      Buffer.compare(flushedSpeech, expectedSpeech),
      0,
      'Pre-roll speech must burst-flush bit-for-bit immediately after 320ms VAD prime',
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

    // 4. End-to-end wire check: stripped output transcript + notifySystemEvent over interactions_live
    const sentInputs: Record<string, unknown>[] = [];
    const mockServer = await startMockWsServer((peer, hooks) => {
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
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      model: GEMINI_LIVE_MULTILINGUAL_MODEL,
      preferredMode: 'interactions_live',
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
    await waitForCondition(
      () => sentInputs.length >= 1,
      500,
      'notifySystemEvent input frame on interactions_live',
    );
    assert.match(JSON.stringify(sentInputs[0]), /Interactive app is now rendered on screen/);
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
    assert.match(synth.safeHtml, /connect-src 'none'/);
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

  it('smokeTestInteractiveHtmlApp isolates consecutive single-use workers, falls back to cold spawn when empty, and leaves zero processes after disposeSmokeTestWorkerPool', async () => {
    try {
      // 1. Pre-warm standby pool and verify strict single-use isolation across consecutive calls
      warmSmokeTestWorkerPool(2);
      await new Promise((resolve) => setTimeout(resolve, 150));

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

      // 2. Cold-spawn fallback when pool is empty and under concurrent burst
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

      // 3. Zero leftover standby worker processes after disposeSmokeTestWorkerPool()
      warmSmokeTestWorkerPool(2);
      disposeSmokeTestWorkerPool();
      await new Promise((resolve) => setTimeout(resolve, 100));

      if (process.platform !== 'win32') {
        const psOutput = await new Promise<string>((resolve) => {
          execFile('ps', ['-o', 'pid=,ppid=,args=', '-A'], { encoding: 'utf8' }, (_err, stdout) => {
            resolve(stdout ?? '');
          });
        });
        const leftoverWorkers = psOutput
          .split(/\r?\n/)
          .filter((line) => {
            const trimmed = line.trim();
            if (!trimmed) return false;
            const parts = trimmed.split(/\s+/);
            const ppid = Number(parts[1]);
            return ppid === process.pid && trimmed.includes('hi0-smoke-bootstrap.js');
          });
        assert.equal(
          leftoverWorkers.length,
          0,
          `Expected zero leftover smoke-test workers after disposeSmokeTestWorkerPool(), found: ${leftoverWorkers.join('; ')}`,
        );
      }
    } finally {
      disposeSmokeTestWorkerPool();
    }
  });

  it('configures high-sensitivity auto VAD on gemini-live-1 WebRTC and emits deduped barge-in on post-stop user speech start', async () => {
    const createBodies: Array<Record<string, unknown>> = [];
    const fetchMock: typeof fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      createBodies.push(parsed);
      return new Response(
        JSON.stringify({ id: `int_test_${createBodies.length}`, status: 'idle' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const liveTransport = new GeminiLiveDuplexTransport({
      model: 'gemini-live-1',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeWebRtcKey_01',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
    });
    const events: ManagedDuplexAudioEvent[] = [];
    liveTransport.subscribe((ev) => events.push(ev));

    await liveTransport.prepareWebRtcInteraction(
      { sessionId: 'msess_barge', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_barge', isRunning: false, recentMessages: [] }),
    );
    liveTransport.attachWebRtcDataChannelBridge(() => true);

    const genCfg = createBodies[0]?.generation_config as Record<string, unknown>;
    assert.equal(
      'audio_config' in (genCfg ?? {}),
      false,
      'Must use Google calibrated default VAD (omitting aggressive start_of_speech_sensitivity: high that triggers phantom barge-ins on laptop acoustics)',
    );

    // Normal user follow-up after `output.audio.stop` must NOT emit spurious `audio.barge_in`
    liveTransport.handleExternalUpstreamEvent({ event_type: 'output.audio.start' });
    liveTransport.handleExternalUpstreamEvent({ event_type: 'output.audio.stop' });
    liveTransport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_u1',
      source: 'user',
    });
    assert.equal(events.filter((e) => e.type === 'audio.barge_in').length, 0);

    // Authoritative `output.interrupted` emits exactly one deduped `audio.barge_in`
    liveTransport.handleExternalUpstreamEvent({ event_type: 'output.interrupted' });
    liveTransport.handleExternalUpstreamEvent({ event_type: 'output.interrupted' });

    const bargeIns = events.filter((e) => e.type === 'audio.barge_in');
    assert.equal(bargeIns.length, 1, 'Expected exactly one deduped audio.barge_in event');

    // Verify gemini-live-duplex-1 omits custom VAD audio_config and does NOT force turn-based cut-off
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
    const duplexGenCfg = createBodies[1]?.generation_config as Record<string, unknown>;
    assert.equal('audio_config' in (duplexGenCfg ?? {}), false);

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

  it('holds WebRTC voice-switch announce prompt until interaction.connected and does not prematurely mute old voice during prepareWebRtcInteraction', async () => {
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
      model: 'gemini-live-1',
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
    assert.ok(renegotiates[0]?.announcePrompt);

    // Simulate new DataChannel opening BEFORE `interaction.connected` arrives
    transport.attachWebRtcDataChannelBridge(
      (p) => {
        sentDcPayloads.push(p);
        return true;
      },
      { emitReady: false },
    );
    transport.queueWebRtcAnnouncePrompt(renegotiates[0]!.announcePrompt!);
    assert.equal(
      sentDcPayloads.length,
      0,
      'Announce prompt must wait for interaction.connected so Google does not drop it',
    );

    // The exact moment Google emits `interaction.connected`, announce prompt fires cleanly
    transport.handleExternalUpstreamEvent({ event_type: 'interaction.connected' });
    assert.equal(sentDcPayloads.length, 1);
    assert.equal(sentDcPayloads[0]?.event_type, 'input');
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
      preferredMode: 'interactions_live',
      allowBidiFallback: false,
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
      model: GEMINI_LIVE_MULTILINGUAL_MODEL,
      preferredMode: 'interactions_live',
      allowBidiFallback: false,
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

  it('handles goAway through bounded reconnect with candidate fallback, preserves buffered speech, and emits audio.ready', async () => {
    let firstPeer: MockWsPeer | null = null;
    const bidiAudioChunks: string[] = [];

    const mockServer = await startMockWsServer((peer, hooks) => {
      hooks.onJson((msg) => {
        if (peer.url.includes('/interactions/live')) {
          if (!firstPeer && msg.event_type === 'interaction.create') {
            firstPeer = peer;
            peer.sendJson({ interaction_id: 'v1_goaway_1', event_type: 'interaction.created' });
            return;
          }
          // After goAway, interactions_live endpoint rejects so reconnect falls back to bidi
          peer.sendJson({
            event_type: 'error',
            error: { message: 'Interactions live temporarily unavailable' },
          });
          peer.close(1011, 'Temporarily unavailable');
          return;
        }
        // BidiGenerateContent fallback succeeds
        if ('setup' in msg) {
          peer.sendJson({ setupComplete: {} });
          return;
        }
        const rt = msg.realtimeInput as { mediaChunks?: Array<{ data?: string }> } | undefined;
        for (const chunk of rt?.mediaChunks ?? []) {
          if (typeof chunk.data === 'string') {
            bidiAudioChunks.push(chunk.data);
          }
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      preferredMode: 'auto',
      allowBidiFallback: true,
      fallbackBidiModels: [GEMINI_BIDI_FALLBACK_MODELS[0]],
      maxReconnectAttempts: 2,
      reconnectBaseDelayMs: 20,
      reconnectMaxDelayMs: 50,
      reconnectJitterRatio: 0,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeGoAwayKey',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.attach(
      { sessionId: 'msess_goaway_01' },
      () => ({ sessionId: 'msess_goaway_01', isRunning: false, recentMessages: [] }),
    );
    assert.equal(transport.protocolMode, 'interactions_live');

    // Trigger goAway and wait until transport enters reconnecting, then buffer speech
    firstPeer!.sendJson({ goAway: { timeLeft: '0s' } });
    await waitForCondition(
      () => events.some((e) => e.type === 'audio.reconnecting'),
      1_500,
      'audio.reconnecting emitted on goAway',
    );
    const speechFrame = Buffer.alloc(1_280, 0x55);
    transport.sendAudioFrame({
      pcm16: speechFrame,
      sampleRateHz: 16_000,
      channels: 1,
      timestamp: Date.now(),
    });

    await waitForCondition(
      () => events.filter((e) => e.type === 'audio.ready').length >= 2,
      2_500,
      'audio.ready emitted after goAway candidate fallback',
    );

    assert.equal(transport.connected, true);
    assert.equal(transport.state, 'connected');
    assert.equal(transport.protocolMode, 'bidi');
    assert.ok(events.some((e) => e.type === 'audio.reconnecting'));
    assert.equal(events.filter((e) => e.type === 'audio.closed').length, 0);
    await waitForCondition(
      () => bidiAudioChunks.includes(speechFrame.toString('base64')),
      1_500,
      'buffered speech drained to fallback bidi socket',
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
      preferredMode: 'interactions_live',
      allowBidiFallback: false,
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
      preferredMode: 'interactions_live',
      allowBidiFallback: false,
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
      model: 'gemini-live-1',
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
      preferredMode: 'interactions_live',
      allowBidiFallback: false,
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
      preferredMode: 'interactions_live',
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
      preferredMode: 'interactions_live',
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

  it('staggers Happy Eyeballs fallback probes when primary stalls, cleans up every losing mock socket with close(1000), and emits zero duplicate events', async () => {
    interface TrackedMockSocket {
      url: string;
      readyState: number;
      binaryType?: string;
      activeListeners: Map<string, Set<(ev: unknown) => void>>;
      addedCount: number;
      removedCount: number;
      closeCalls: Array<{ code?: number; reason?: string }>;
      sent: string[];
      addEventListener(type: 'open' | 'message' | 'close' | 'error', fn: (ev: unknown) => void): void;
      removeEventListener(type: 'open' | 'message' | 'close' | 'error', fn: (ev: unknown) => void): void;
      send(data: string | Uint8Array | ArrayBuffer): void;
      close(code?: number, reason?: string): void;
      emitEvent(type: 'open' | 'message' | 'close' | 'error', ev: unknown): void;
    }

    const createdSockets: TrackedMockSocket[] = [];
    const createdAt: number[] = [];

    const transport = new GeminiLiveDuplexTransport({
      handshakeTimeoutMs: 2_000,
      probeStaggerMs: 80,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyStaggerCleanupMock_01',
        baseUrl: 'https://mock.local/v1beta',
      }),
      createWebSocket: (url) => {
        const sock: TrackedMockSocket = {
          url,
          readyState: 0,
          activeListeners: new Map(),
          addedCount: 0,
          removedCount: 0,
          closeCalls: [],
          sent: [],
          addEventListener(type, fn) {
            if (!this.activeListeners.has(type)) {
              this.activeListeners.set(type, new Set());
            }
            this.activeListeners.get(type)!.add(fn);
            this.addedCount += 1;
          },
          removeEventListener(type, fn) {
            if (this.activeListeners.get(type)?.delete(fn)) {
              this.removedCount += 1;
            }
          },
          send(data) {
            this.sent.push(String(data));
            // Candidate 0 (interactions_live) stalls forever; candidate 1 (bidi) replies in 25ms
            if (this.url.includes('BidiGenerateContent')) {
              setTimeout(() => {
                if (this.readyState === 1) {
                  this.emitEvent('message', { data: JSON.stringify({ setupComplete: {} }) });
                }
              }, 25);
            }
          },
          close(code, reason) {
            this.closeCalls.push({ code, reason });
            this.readyState = 3;
          },
          emitEvent(type, ev) {
            for (const fn of [...(this.activeListeners.get(type) ?? [])]) {
              fn(ev);
            }
          },
        };

        createdSockets.push(sock);
        createdAt.push(Date.now());
        setTimeout(() => {
          if (sock.readyState === 0) {
            sock.readyState = 1;
            sock.emitEvent('open', {});
          }
        }, 5);
        return sock;
      },
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    const startedAt = Date.now();
    await transport.attach({ sessionId: 'msess_stagger_mock' }, () => ({
      sessionId: 'msess_stagger_mock',
      isRunning: false,
      recentMessages: [],
    }));
    const elapsedMs = Date.now() - startedAt;

    assert.equal(transport.connected, true);
    assert.equal(transport.protocolMode, 'bidi');
    assert.equal(transport.modelId, GEMINI_BIDI_FALLBACK_MODELS[0]);
    assert.equal(createdSockets.length, 2, 'Candidate 2 must never be launched once Candidate 1 wins');
    assert.ok(
      elapsedMs < 600,
      `Staggered fallback must settle near staggerMs + handshake (~110ms), not timeout (2000ms); got ${elapsedMs}ms`,
    );
    assert.ok(
      createdAt[1]! - createdAt[0]! >= 60,
      `Candidate 1 must launch after stagger delay (~80ms), delta=${createdAt[1]! - createdAt[0]!}ms`,
    );

    // Verify losing Candidate 0 socket had all listeners removed and close(1000) called
    const loser = createdSockets[0]!;
    assert.equal(loser.closeCalls.length, 1);
    assert.equal(loser.closeCalls[0]?.code, 1000);
    assert.equal(loser.addedCount, 4);
    assert.equal(loser.removedCount, 4);
    for (const set of loser.activeListeners.values()) {
      assert.equal(set.size, 0, 'Every listener on losing probe socket must be removed');
    }

    // Even if losing socket tries to emit late close/error events, zero duplicate events occur
    loser.emitEvent('error', { message: 'late error from loser' });
    loser.emitEvent('close', { code: 1006, reason: 'late close from loser' });
    assert.equal(events.filter((e) => e.type === 'audio.ready').length, 1);
    assert.equal(events.filter((e) => e.type === 'audio.closed').length, 0);
    assert.equal(events.filter((e) => e.type === 'audio.error').length, 0);

    await transport.detach();
  });

  it('defaults to gemini-live-1 with 0ms pre-roll burst flush while preserving 16ms paced flushing for explicit gemini-live-duplex-1', async () => {
    const createModels: string[] = [];
    const flushTimestampsByConn: number[][] = [];
    const audioChunksByConn: string[][] = [];

    const mockServer = await startMockWsServer((peer, hooks) => {
      const connIdx = flushTimestampsByConn.length;
      flushTimestampsByConn.push([]);
      audioChunksByConn.push([]);
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          createModels.push(String(msg.model ?? ''));
          peer.sendJson({
            interaction_id: `int_preroll_mode_${connIdx}`,
            event_type: 'interaction.created',
          });
        } else if (msg.event_type === 'input.audio.append' && typeof msg.data === 'string') {
          flushTimestampsByConn[connIdx]!.push(Date.now());
          audioChunksByConn[connIdx]!.push(msg.data);
        }
      });
    });
    cleanups.push(() => mockServer.close());

    // Build 12,800 bytes (400 ms > 6,400 B paced threshold) of pre-roll speech
    const makePreRollFrames = () => {
      const frames: Buffer[] = [];
      for (let i = 0; i < 20; i += 1) {
        frames.push(Buffer.alloc(640, (i % 90) + 5));
      }
      return frames;
    };

    // 1. Default transport (no explicit model) -> selects gemini-live-1 & bursts in 0ms
    const defaultTransport = new GeminiLiveDuplexTransport({
      preferredMode: 'interactions_live',
      resolveCredentials: () => ({
        apiKey: 'AIzaSyDefaultModelBurst_01',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => defaultTransport.detach());

    const defaultFrames = makePreRollFrames();
    for (let i = 0; i < defaultFrames.length; i += 1) {
      defaultTransport.sendAudioFrame({
        pcm16: new Uint8Array(defaultFrames[i]!),
        sampleRateHz: 16_000,
        channels: 1,
        timestamp: Date.now() + i * 20,
      });
    }

    await defaultTransport.attach({ sessionId: 'msess_default_burst' }, () => ({
      sessionId: 'msess_default_burst',
      isRunning: false,
      recentMessages: [],
    }));
    // Live frame right after attach must stay strictly after buffered pre-roll
    const liveFrame = Buffer.alloc(640, 0x7e);
    defaultTransport.sendAudioFrame({
      pcm16: new Uint8Array(liveFrame),
      sampleRateHz: 16_000,
      channels: 1,
      timestamp: Date.now() + 500,
    });

    await waitForCondition(
      () => audioChunksByConn[0]!.length >= 19,
      500,
      '8 VAD prime + 10 burst pre-roll + 1 live frame on default gemini-live-1',
    );
    assert.equal(defaultTransport.modelId, GEMINI_LIVE_MULTILINGUAL_MODEL);
    assert.equal(createModels[0], 'gemini-live-1');
    for (let i = 0; i < 8; i += 1) {
      assert.equal(audioChunksByConn[0]![i], GEMINI_LIVE_VAD_PRIME_40MS_BASE64);
    }
    const defaultSpeechOut = Buffer.concat(
      audioChunksByConn[0]!.slice(8, 19).map((b64) => Buffer.from(b64, 'base64')),
    );
    assert.equal(
      Buffer.compare(defaultSpeechOut, Buffer.concat([...defaultFrames, liveFrame])),
      0,
      'Default gemini-live-1 must flush VAD prime -> pre-roll FIFO -> live frame bit-for-bit',
    );
    const defaultSpanMs = flushTimestampsByConn[0]![17]! - flushTimestampsByConn[0]![8]!;
    assert.ok(
      defaultSpanMs < 100,
      `Default gemini-live-1 pre-roll flush must burst immediately (span=${defaultSpanMs}ms)`,
    );
    await defaultTransport.detach();

    // 2. Explicit gemini-live-duplex-1 transport -> retains 16 ms paced flushing
    const duplexTransport = new GeminiLiveDuplexTransport({
      model: GEMINI_LIVE_DUPLEX_DEFAULT_MODEL,
      preferredMode: 'interactions_live',
      resolveCredentials: () => ({
        apiKey: 'AIzaSyExplicitDuplexPaced_01',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => duplexTransport.detach());

    const duplexFrames = makePreRollFrames();
    for (let i = 0; i < duplexFrames.length; i += 1) {
      duplexTransport.sendAudioFrame({
        pcm16: new Uint8Array(duplexFrames[i]!),
        sampleRateHz: 16_000,
        channels: 1,
        timestamp: Date.now() + i * 20,
      });
    }

    await duplexTransport.attach({ sessionId: 'msess_duplex_paced' }, () => ({
      sessionId: 'msess_duplex_paced',
      isRunning: false,
      recentMessages: [],
    }));
    await waitForCondition(
      () => audioChunksByConn[1]!.length >= 18,
      1_500,
      '8 VAD prime + 10 paced pre-roll frames on explicit gemini-live-duplex-1',
    );
    assert.equal(duplexTransport.modelId, GEMINI_LIVE_DUPLEX_DEFAULT_MODEL);
    assert.equal(createModels[1], 'gemini-live-duplex-1');
    const duplexSpanMs = flushTimestampsByConn[1]![17]! - flushTimestampsByConn[1]![8]!;
    assert.ok(
      duplexSpanMs >= 100,
      `Explicit gemini-live-duplex-1 must retain 16ms paced flushing (span=${duplexSpanMs}ms)`,
    );
    await duplexTransport.detach();
  });

  it('benchmark: confirms staggered cold-start stall reduction and 3-second pre-roll flush speedup', async () => {
    // Part 1: Cold-start stall reduction (primary stalls forever, fallback responds in 40ms)
    // Production defaults: handshakeTimeoutMs = 3,800ms, probeStaggerMs = 900ms
    const stallServer = await startMockWsServer((peer, hooks) => {
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          // Intentionally stall primary candidate (never reply)
          return;
        }
        if ('setup' in msg) {
          setTimeout(() => {
            peer.sendJson({ setupComplete: {} });
          }, 40);
        }
      });
    });
    cleanups.push(() => stallServer.close());

    const staggeredTransport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyBenchStaggerCold_01',
        baseUrl: stallServer.baseUrl,
      }),
    });
    cleanups.push(() => staggeredTransport.detach());

    const coldStartMs = Date.now();
    await staggeredTransport.attach({ sessionId: 'msess_bench_cold' }, () => ({
      sessionId: 'msess_bench_cold',
      isRunning: false,
      recentMessages: [],
    }));
    const staggeredConnectMs = Date.now() - coldStartMs;
    assert.equal(staggeredTransport.protocolMode, 'bidi');
    // Serial probing would wait 3,800ms + 40ms = 3,840ms; staggered finishes around 940ms
    assert.ok(
      staggeredConnectMs < 1_800,
      `Staggered cold start must beat 3,800ms serial timeout window cleanly (took ${staggeredConnectMs}ms)`,
    );
    await staggeredTransport.detach();

    // Part 2: 3-second pre-roll buffer (96,000 bytes @ 16 kHz Int16LE = 75 x 1,280B chunks)
    // Compare default gemini-live-1 (0ms burst) vs legacy gemini-live-duplex-1 (16ms pacing)
    const receivedBytesByConn: number[] = [];
    const prerollServer = await startMockWsServer((peer, hooks) => {
      const idx = receivedBytesByConn.length;
      receivedBytesByConn.push(0);
      let vadPrimeSeen = 0;
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          peer.sendJson({
            interaction_id: `int_bench_preroll_${idx}`,
            event_type: 'interaction.created',
          });
        } else if (msg.event_type === 'input.audio.append' && typeof msg.data === 'string') {
          if (vadPrimeSeen < 8) {
            vadPrimeSeen += 1;
            return;
          }
          receivedBytesByConn[idx] =
            (receivedBytesByConn[idx] ?? 0) + Buffer.from(msg.data, 'base64').byteLength;
        }
      });
    });
    cleanups.push(() => prerollServer.close());

    const threeSecBytes = 3 * 16_000 * 2; // 96,000 bytes (150 x 640B 20ms frames)
    const enqueueThreeSecPreRoll = (t: GeminiLiveDuplexTransport) => {
      for (let i = 0; i < 150; i += 1) {
        t.sendAudioFrame({
          pcm16: new Uint8Array(Buffer.alloc(640, (i % 120) + 1)),
          sampleRateHz: 16_000,
          channels: 1,
          timestamp: Date.now() + i * 20,
        });
      }
    };

    // Before: explicit gemini-live-duplex-1 with 16ms paced flush
    const beforeTransport = new GeminiLiveDuplexTransport({
      model: GEMINI_LIVE_DUPLEX_DEFAULT_MODEL,
      preferredMode: 'interactions_live',
      resolveCredentials: () => ({
        apiKey: 'AIzaSyBenchPreRollBefore_01',
        baseUrl: prerollServer.baseUrl,
      }),
    });
    cleanups.push(() => beforeTransport.detach());
    enqueueThreeSecPreRoll(beforeTransport);
    const beforeStart = Date.now();
    await beforeTransport.attach({ sessionId: 'msess_bench_before' }, () => ({
      sessionId: 'msess_bench_before',
      isRunning: false,
      recentMessages: [],
    }));
    await waitForCondition(
      () => (receivedBytesByConn[0] ?? 0) >= threeSecBytes,
      3_500,
      '3-second pre-roll paced flush on gemini-live-duplex-1',
    );
    const beforeFlushMs = Date.now() - beforeStart;
    await beforeTransport.detach();

    // After: default gemini-live-1 with 0ms burst flush
    const afterTransport = new GeminiLiveDuplexTransport({
      preferredMode: 'interactions_live',
      resolveCredentials: () => ({
        apiKey: 'AIzaSyBenchPreRollAfter_01',
        baseUrl: prerollServer.baseUrl,
      }),
    });
    cleanups.push(() => afterTransport.detach());
    enqueueThreeSecPreRoll(afterTransport);
    const afterStart = Date.now();
    await afterTransport.attach({ sessionId: 'msess_bench_after' }, () => ({
      sessionId: 'msess_bench_after',
      isRunning: false,
      recentMessages: [],
    }));
    await waitForCondition(
      () => (receivedBytesByConn[1] ?? 0) >= threeSecBytes,
      1_000,
      '3-second pre-roll immediate flush on default gemini-live-1',
    );
    const afterFlushMs = Date.now() - afterStart;
    await afterTransport.detach();

    const flushSpeedupMs = beforeFlushMs - afterFlushMs;
    assert.ok(
      afterFlushMs < 200,
      `Default gemini-live-1 must flush 3s pre-roll immediately (took ${afterFlushMs}ms)`,
    );
    assert.ok(
      flushSpeedupMs >= 1_000,
      `Expected >=1,000ms pre-roll flush speedup for 3s buffer (before=${beforeFlushMs}ms, after=${afterFlushMs}ms, speedup=${flushSpeedupMs}ms)`,
    );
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

    await transport.detach();
  });

  it('handles Bidi toolCallCancellation and tool_call_cancellation by suppressing toolResponse for cancelled calls', async () => {
    const upstreamPayloads: Record<string, unknown>[] = [];
    let peerRef: MockWsPeer | null = null;
    let releaseCancelledCall1!: () => void;
    let releaseCancelledCall2!: () => void;
    const gate1 = new Promise<void>((r) => {
      releaseCancelledCall1 = r;
    });
    const gate2 = new Promise<void>((r) => {
      releaseCancelledCall2 = r;
    });

    const server = await startMockWsServer((peer, hooks) => {
      peerRef = peer;
      hooks.onJson((msg) => {
        upstreamPayloads.push(msg);
        if ('setup' in msg) {
          peer.sendJson({ setupComplete: {} });
        }
      });
    });
    cleanups.push(() => server.close());

    const transport = new GeminiLiveDuplexTransport({
      model: 'models/gemini-4-live',
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeBidiCancelKey',
        baseUrl: server.baseUrl,
      }),
      workerBridge: {
        dispatchOrSteer: async ({ instruction }) => {
          if (instruction === 'slow-cancel-1') await gate1;
          if (instruction === 'slow-cancel-2') await gate2;
          return {
            accepted: true,
            sessionId: 'sess_bidi_cancel',
            action: 'dispatched',
            status: 'running',
          };
        },
        stopWorker: async () => ({
          stopped: true,
          sessionId: 'sess_bidi_cancel',
          status: 'cancelled',
        }),
      },
    });

    await transport.attach(
      { sessionId: 'sess_bidi_cancel', inputSampleRateHz: 16000, outputSampleRateHz: 24000 },
      () => ({ sessionId: 'sess_bidi_cancel', isRunning: false, recentMessages: [] }),
    );
    const activePeer = peerRef as MockWsPeer | null;
    assert.ok(activePeer);

    // Send 3 tool calls: call_cancel_camel, call_cancel_snake, and call_keep
    activePeer.sendJson({
      toolCall: {
        functionCalls: [
          { id: 'call_cancel_camel', name: 'dispatch_or_steer_worker', args: { instruction: 'slow-cancel-1' } },
          { id: 'call_cancel_snake', name: 'dispatch_or_steer_worker', args: { instruction: 'slow-cancel-2' } },
          { id: 'call_keep', name: 'dispatch_or_steer_worker', args: { instruction: 'fast-keep' } },
        ],
      },
    });

    // Wait briefly so all 3 calls are registered in-flight
    await new Promise((r) => setTimeout(r, 30));

    // Cancel via camelCase and snake_case cancellation frames
    activePeer.sendJson({ toolCallCancellation: { ids: ['call_cancel_camel'] } });
    activePeer.sendJson({ tool_call_cancellation: { ids: ['call_cancel_snake'] } });
    await new Promise((r) => setTimeout(r, 20));

    // Now let the cancelled tools finish — their toolResponses must be suppressed!
    releaseCancelledCall1();
    releaseCancelledCall2();
    await new Promise((r) => setTimeout(r, 60));

    const toolResponses = upstreamPayloads.filter((m) => 'toolResponse' in m);
    const responseIds = toolResponses.flatMap((m) => {
      const tr = m.toolResponse as { functionResponses?: Array<{ id?: string }> };
      return (tr.functionResponses ?? []).map((fr) => fr.id);
    });
    assert.deepEqual(
      responseIds,
      ['call_keep'],
      'Only the non-cancelled call_keep may emit a toolResponse frame',
    );

    await transport.detach();
  });

  it('reconciles non-prefix Bidi inputTranscription revisions without duplicating words', async () => {
    const events: ManagedDuplexAudioEvent[] = [];
    let peerRef: MockWsPeer | null = null;
    const server = await startMockWsServer((peer, hooks) => {
      peerRef = peer;
      hooks.onJson((msg) => {
        if ('setup' in msg) {
          peer.sendJson({ setupComplete: {} });
        }
      });
    });
    cleanups.push(() => server.close());

    const transport = new GeminiLiveDuplexTransport({
      model: 'models/gemini-4-live',
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeBidiTranscriptKey',
        baseUrl: server.baseUrl,
      }),
    });
    transport.subscribe((ev) => events.push(ev));

    await transport.attach(
      { sessionId: 'sess_bidi_tr', inputSampleRateHz: 16000, outputSampleRateHz: 24000 },
      () => ({ sessionId: 'sess_bidi_tr', isRunning: false, recentMessages: [] }),
    );
    const activePeer = peerRef as MockWsPeer | null;
    assert.ok(activePeer);

    // 1. Non-prefix revision (word corrected mid-utterance) + exact duplicate + final revision
    activePeer.sendJson({
      serverContent: { inputTranscription: { text: 'show me beat coin' } },
    });
    activePeer.sendJson({
      serverContent: { inputTranscription: { text: 'show me beat coin' } },
    });
    activePeer.sendJson({
      serverContent: { inputTranscription: { text: 'show me bitcoin price', finished: true } },
    });

    // 2. Suffix-prefix overlap revision on a new turn
    activePeer.sendJson({
      serverContent: { inputTranscription: { text: 'open the weather' } },
    });
    activePeer.sendJson({
      serverContent: { inputTranscription: { text: 'weather app', finished: true } },
    });

    // 3. Disjoint incremental chunks still concatenate cleanly
    activePeer.sendJson({
      serverContent: { inputTranscription: { text: 'Hello ' } },
    });
    activePeer.sendJson({
      serverContent: { inputTranscription: { text: 'world', finished: true } },
    });

    await new Promise((r) => setTimeout(r, 80));

    const finals = events
      .filter((e): e is Extract<ManagedDuplexAudioEvent, { type: 'audio.transcript.input' }> =>
        e.type === 'audio.transcript.input' && e.final,
      )
      .map((e) => e.text);

    assert.deepEqual(finals, [
      'show me bitcoin price',
      'open the weather app',
      'Hello world',
    ]);

    await transport.detach();
  });

  it('aborts in-flight prepareWebRtcInteraction fetch via options.signal and prevents late responses from overwriting WebSocket fallback state', async () => {
    let fetchSignalAborted = false;
    let resolveLateFetch: ((res: Response) => void) | null = null;

    const mockWs = await startMockWsServer((peer, hooks) => {
      hooks.onJson((msg) => {
        if (msg.setup) {
          peer.sendJson({ setupComplete: {} }, false);
        }
      });
    });
    after(async () => {
      await mockWs.close();
    });

    const transport = new GeminiLiveDuplexTransport({
      model: 'gemini-live-1',
      preferredMode: 'bidi',
      resolveCredentials: () => ({
        apiKey: 'AIzaSyTestAbortGuardKey',
        baseUrl: mockWs.baseUrl,
        model: 'models/gemini-4-live',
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

    // Simulate fallback: abort setup, advance epoch, reset WebRTC bridge, and attach WebSocket (bidi mode)
    activeEpoch = 2;
    abortController.abort(new Error('webrtc_fallback'));
    assert.equal(fetchSignalAborted, true, 'aborting options.signal must abort the in-flight REST fetch');
    transport.resetWebRtcBridgeOnly();
    await transport.attach(
      { sessionId: 'msess_late_guard', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_late_guard', isRunning: false, recentMessages: [] }),
    );
    assert.equal(transport.transportKind, 'websocket');
    assert.equal(transport.protocolMode, 'bidi');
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
    assert.equal(transport.protocolMode, 'bidi');
    assert.equal(transport.modelId, modelBeforeLateResolve);
    assert.equal(transport.currentInteractionId, interactionBeforeLateResolve);
    await transport.detach();
  });

  it('queueWebRtcAnnouncePrompt holds [BOOTSTRAP_WAKE] until interaction.connected and flushes after 2,800ms fallback if interaction.connected never arrives', async (t) => {
    const transport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeBootstrapWebRtcKey',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
    });
    cleanups.push(() => transport.detach());

    // Part 1: queued [BOOTSTRAP_WAKE] waits for interaction.connected and flushes immediately on arrival
    const sentImmediate: Array<Record<string, unknown>> = [];
    transport.attachWebRtcDataChannelBridge(
      (payload) => {
        sentImmediate.push(payload);
        return true;
      },
      { emitReady: false },
    );

    const wakePrompt = '[BOOTSTRAP_WAKE] You have just awakened for the first time.';
    assert.equal(transport.queueWebRtcAnnouncePrompt(wakePrompt), true);
    assert.equal(
      sentImmediate.length,
      0,
      '[BOOTSTRAP_WAKE] must be buffered before interaction.connected arrives',
    );

    transport.handleExternalUpstreamEvent({ event_type: 'interaction.connected' });
    assert.equal(sentImmediate.length, 1);
    assert.equal(sentImmediate[0]?.event_type, 'input');
    const content = sentImmediate[0]?.content as Array<{ type?: string; text?: string }> | undefined;
    assert.equal(content?.[0]?.text, wakePrompt);

    // Part 2: if interaction.connected never arrives, bounded 2,800ms fallback flushes once
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const sentFallback: Array<Record<string, unknown>> = [];
      transport.attachWebRtcDataChannelBridge(
        (payload) => {
          sentFallback.push(payload);
          return true;
        },
        { emitReady: false },
      );

      assert.equal(transport.queueWebRtcAnnouncePrompt(wakePrompt), true);
      t.mock.timers.tick(2_799);
      assert.equal(sentFallback.length, 0, 'Must not flush before 2,800ms fallback elapses');

      t.mock.timers.tick(1);
      assert.equal(sentFallback.length, 1, 'Must flush queued prompt at 2,800ms bounded fallback');
      assert.equal(sentFallback[0]?.event_type, 'input');

      // Late interaction.connected must NOT duplicate the already-flushed prompt
      transport.handleExternalUpstreamEvent({ event_type: 'interaction.connected' });
      assert.equal(sentFallback.length, 1);
    } finally {
      t.mock.timers.reset();
    }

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
      preferredMode: 'interactions_live',
      model: 'gemini-live-1',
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
      preferredMode: 'interactions_live',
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
    assert.ok(renegotiations[2]?.announcePrompt, 'Final voice switch should include announcePrompt');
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
      preferredMode: 'interactions_live',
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
      preferredMode: 'auto',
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
      preferredMode: 'interactions_live',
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

  it('guards synchronous ws.send errors in sendAudioFrame and sendVideoFrame across interactions_live, bidi, and webrtc modes', async () => {
    const tinyJpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    const pcmFrame = {
      pcm16: new Uint8Array(Buffer.alloc(640, 0x1a)),
      sampleRateHz: 16_000,
      channels: 1 as const,
      timestamp: Date.now(),
    };

    const createThrowingSocketFactory = (mode: 'interactions_live' | 'bidi') => {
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
            if (mode === 'interactions_live' && parsed.event_type === 'interaction.create') {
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
            } else if (mode === 'bidi' && 'setup' in parsed) {
              queueMicrotask(() => {
                if (sock.readyState === 1) {
                  emit('message', { data: JSON.stringify({ setupComplete: {} }) });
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
    const ilMock = createThrowingSocketFactory('interactions_live');
    const ilTransport = new GeminiLiveDuplexTransport({
      preferredMode: 'interactions_live',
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
    assert.equal(ilTransport.notifySystemEvent('close race check'), false);
    assert.equal(ilMock.getThrowCount(), 3);
    await ilTransport.detach();

    // 2. bidi mode
    const bidiMock = createThrowingSocketFactory('bidi');
    const bidiTransport = new GeminiLiveDuplexTransport({
      preferredMode: 'bidi',
      resolveCredentials: () => ({
        apiKey: 'AIzaSyCloseRaceTestBidi_01',
        baseUrl: 'https://mock.local/v1beta',
      }),
      createWebSocket: bidiMock.factory,
    });
    cleanups.push(() => bidiTransport.detach());
    await bidiTransport.attach({ sessionId: 'msess_close_race_bidi' }, () => ({
      sessionId: 'msess_close_race_bidi',
      isRunning: false,
      recentMessages: [],
    }));
    bidiMock.enableThrow();
    assert.doesNotThrow(() => bidiTransport.sendAudioFrame(pcmFrame));
    assert.equal(
      bidiTransport.sendVideoFrame({ mimeType: 'image/jpeg', data: tinyJpegB64 }, { force: true }),
      false,
    );
    assert.equal(bidiTransport.notifySystemEvent('close race check'), false);
    assert.equal(bidiMock.getThrowCount(), 3);
    await bidiTransport.detach();

    // 3. webrtc mode externalEventSender throw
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
      preferredMode: 'interactions_live',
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
        preferredMode: 'interactions_live',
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

  it('runBoundedReconnect staggers fallback candidate at probeStaggerMs (900ms) when primary stalls, promotes winner before handshakeTimeoutMs (3,800ms), and updates verifiedCandidateCache', async (t) => {
    const flushMicrotasks = async (turns = 10) => {
      for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
      }
    };

    interface DeterministicMockSocket {
      url: string;
      readyState: number;
      binaryType?: string;
      activeListeners: Map<string, Set<(ev: unknown) => void>>;
      addedCount: number;
      removedCount: number;
      closeCalls: Array<{ code?: number; reason?: string }>;
      createdAt: number;
      addEventListener(type: 'open' | 'message' | 'close' | 'error', fn: (ev: unknown) => void): void;
      removeEventListener(type: 'open' | 'message' | 'close' | 'error', fn: (ev: unknown) => void): void;
      send(data: string | Uint8Array | ArrayBuffer): void;
      close(code?: number, reason?: string): void;
      emitEvent(type: 'open' | 'message' | 'close' | 'error', ev: unknown): void;
    }

    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const sockets: DeterministicMockSocket[] = [];
    const uniqueKey = 'AIzaSyStaggerReconnectWinner_01';
    const baseUrl = 'https://mock-stagger-reconnect.local/v1beta';

    try {
      const transport = new GeminiLiveDuplexTransport({
        preferredMode: 'auto',
        reconnectBaseDelayMs: 100,
        reconnectJitterRatio: 0,
        maxReconnectAttempts: 3,
        resolveCredentials: () => ({ apiKey: uniqueKey, baseUrl }),
        createWebSocket: (url) => {
          const idx = sockets.length;
          const sock: DeterministicMockSocket = {
            url,
            readyState: 0,
            activeListeners: new Map(),
            addedCount: 0,
            removedCount: 0,
            closeCalls: [],
            createdAt: Date.now(),
            addEventListener(type, fn) {
              if (!this.activeListeners.has(type)) {
                this.activeListeners.set(type, new Set());
              }
              this.activeListeners.get(type)!.add(fn);
              this.addedCount += 1;
            },
            removeEventListener(type, fn) {
              if (this.activeListeners.get(type)?.delete(fn)) {
                this.removedCount += 1;
              }
            },
            send(data) {
              const parsed = JSON.parse(String(data)) as Record<string, unknown>;
              // Initial attach (socket 0): primary interactions_live succeeds immediately
              if (idx === 0 && parsed.event_type === 'interaction.create') {
                queueMicrotask(() => {
                  if (sock.readyState === 1) {
                    sock.emitEvent('message', {
                      data: JSON.stringify({
                        event_type: 'interaction.created',
                        interaction_id: 'int_stagger_initial',
                      }),
                    });
                  }
                });
                return;
              }
              // Reconnect probe 0 (socket 1): primary interactions_live stalls forever
              // Reconnect probe 1 (socket 2): fallback bidi succeeds after 10ms
              if (idx === 2 && 'setup' in parsed) {
                setTimeout(() => {
                  if (sock.readyState === 1) {
                    sock.emitEvent('message', {
                      data: JSON.stringify({ setupComplete: {} }),
                    });
                  }
                }, 10);
              }
            },
            close(code, reason) {
              this.closeCalls.push({ code, reason });
              this.readyState = 3;
            },
            emitEvent(type, ev) {
              for (const fn of [...(this.activeListeners.get(type) ?? [])]) {
                fn(ev);
              }
            },
          };
          sockets.push(sock);
          queueMicrotask(() => {
            if (sock.readyState === 0) {
              sock.readyState = 1;
              sock.emitEvent('open', {});
            }
          });
          return sock;
        },
      });
      cleanups.push(() => transport.detach());

      const events: ManagedDuplexAudioEvent[] = [];
      transport.subscribe((ev) => events.push(ev));

      await transport.attach({ sessionId: 'sess_stagger_reconnect' }, () => ({
        sessionId: 'sess_stagger_reconnect',
        isRunning: false,
        recentMessages: [],
      }));
      assert.equal(transport.protocolMode, 'interactions_live');
      assert.equal(sockets.length, 1);

      const dropAt = Date.now();
      sockets[0]!.emitEvent('close', { code: 1011, reason: 'upstream stalled' });
      await flushMicrotasks();

      // Advance past reconnect delay (100ms): primary reconnect probe dials and stalls
      t.mock.timers.tick(100);
      await flushMicrotasks();
      assert.equal(sockets.length, 2, 'Primary reconnect probe must dial after reconnect delay');
      assert.ok(sockets[1]!.url.includes('/interactions/live'));

      // At 899ms into primary stall, fallback must NOT have dialed yet
      t.mock.timers.tick(899);
      await flushMicrotasks();
      assert.equal(sockets.length, 2, 'Fallback probe must not dial before probeStaggerMs (900ms)');

      // At exactly 900ms, fallback candidate dials
      t.mock.timers.tick(1);
      await flushMicrotasks();
      assert.equal(sockets.length, 3, 'Fallback probe must dial at probeStaggerMs (900ms)');
      assert.ok(sockets[2]!.url.includes('BidiGenerateContent'));
      assert.equal(
        sockets[2]!.createdAt - sockets[1]!.createdAt,
        900,
        'Stagger delta between primary and fallback reconnect probes must equal default 900ms',
      );

      // 10ms later, fallback wins well before default handshakeTimeoutMs (3,800ms)
      t.mock.timers.tick(10);
      await flushMicrotasks();

      const totalReconnectMs = Date.now() - dropAt;
      assert.equal(transport.connected, true);
      assert.equal(transport.protocolMode, 'bidi');
      assert.equal(transport.modelId, GEMINI_BIDI_FALLBACK_MODELS[0]);
      assert.ok(
        totalReconnectMs < 3_800,
        `Reconnect must finish well before 3,800ms handshake timeout, took ${totalReconnectMs}ms`,
      );
      assert.equal(events.filter((e) => e.type === 'audio.ready').length, 2);
      assert.equal(events.filter((e) => e.type === 'audio.error').length, 0);
      assert.equal(events.filter((e) => e.type === 'audio.closed').length, 0);

      // Losing primary reconnect probe must be closed with 1000 and have all listeners removed
      const losingProbe = sockets[1]!;
      assert.equal(losingProbe.closeCalls.length, 1);
      assert.equal(losingProbe.closeCalls[0]?.code, 1000);
      assert.equal(losingProbe.addedCount, 4);
      assert.equal(losingProbe.removedCount, 4);
      for (const set of losingProbe.activeListeners.values()) {
        assert.equal(set.size, 0);
      }

      await transport.detach();

      // Verify verifiedCandidateCache was updated with the winning bidi candidate
      const cachedFirstUrls: string[] = [];
      const cachedTransport = new GeminiLiveDuplexTransport({
        preferredMode: 'auto',
        resolveCredentials: () => ({ apiKey: uniqueKey, baseUrl }),
        createWebSocket: (url) => {
          cachedFirstUrls.push(url);
          const listeners = new Map<string, Set<(ev: unknown) => void>>();
          const emit = (type: string, ev: unknown) => {
            for (const fn of [...(listeners.get(type) ?? [])]) fn(ev);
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
            send() {
              queueMicrotask(() => {
                if (sock.readyState === 1) {
                  emit('message', { data: JSON.stringify({ setupComplete: {} }) });
                }
              });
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
      cleanups.push(() => cachedTransport.detach());

      await cachedTransport.attach({ sessionId: 'sess_stagger_cached' }, () => ({
        sessionId: 'sess_stagger_cached',
        isRunning: false,
        recentMessages: [],
      }));
      assert.equal(cachedFirstUrls.length, 1);
      assert.ok(
        cachedFirstUrls[0]!.includes('BidiGenerateContent'),
        'Subsequent attach must promote the cached winning reconnect candidate first',
      );
      await cachedTransport.detach();
    } finally {
      t.mock.timers.reset();
    }
  });

  it('runBoundedReconnect aborts sibling staggered probes and stops retrying immediately on non-retryable 401/403 error', async (t) => {
    const flushMicrotasks = async (turns = 10) => {
      for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
      }
    };

    interface TrackedSocket {
      url: string;
      readyState: number;
      binaryType?: string;
      activeListeners: Map<string, Set<(ev: unknown) => void>>;
      closeCalls: Array<{ code?: number; reason?: string }>;
      addEventListener(type: 'open' | 'message' | 'close' | 'error', fn: (ev: unknown) => void): void;
      removeEventListener(type: 'open' | 'message' | 'close' | 'error', fn: (ev: unknown) => void): void;
      send(data: string | Uint8Array | ArrayBuffer): void;
      close(code?: number, reason?: string): void;
      emitEvent(type: 'open' | 'message' | 'close' | 'error', ev: unknown): void;
    }

    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const sockets: TrackedSocket[] = [];

    try {
      const transport = new GeminiLiveDuplexTransport({
        preferredMode: 'auto',
        reconnectBaseDelayMs: 50,
        reconnectJitterRatio: 0,
        maxReconnectAttempts: 3,
        resolveCredentials: () => ({
          apiKey: 'AIzaSyStaggerNonRetryable_01',
          baseUrl: 'https://mock-non-retryable-stagger.local/v1beta',
        }),
        createWebSocket: (url) => {
          const idx = sockets.length;
          const sock: TrackedSocket = {
            url,
            readyState: 0,
            activeListeners: new Map(),
            closeCalls: [],
            addEventListener(type, fn) {
              if (!this.activeListeners.has(type)) this.activeListeners.set(type, new Set());
              this.activeListeners.get(type)!.add(fn);
            },
            removeEventListener(type, fn) {
              this.activeListeners.get(type)?.delete(fn);
            },
            send(data) {
              const parsed = JSON.parse(String(data)) as Record<string, unknown>;
              if (idx === 0 && parsed.event_type === 'interaction.create') {
                queueMicrotask(() => {
                  if (sock.readyState === 1) {
                    sock.emitEvent('message', {
                      data: JSON.stringify({
                        event_type: 'interaction.created',
                        interaction_id: 'int_non_retryable_init',
                      }),
                    });
                  }
                });
              }
            },
            close(code, reason) {
              this.closeCalls.push({ code, reason });
              this.readyState = 3;
            },
            emitEvent(type, ev) {
              for (const fn of [...(this.activeListeners.get(type) ?? [])]) fn(ev);
            },
          };
          sockets.push(sock);
          queueMicrotask(() => {
            if (sock.readyState === 0) {
              sock.readyState = 1;
              sock.emitEvent('open', {});
            }
          });
          return sock;
        },
      });
      cleanups.push(() => transport.detach());

      const events: ManagedDuplexAudioEvent[] = [];
      transport.subscribe((ev) => events.push(ev));

      await transport.attach({ sessionId: 'sess_non_retryable_stagger' }, () => ({
        sessionId: 'sess_non_retryable_stagger',
        isRunning: false,
        recentMessages: [],
      }));

      // Trigger reconnect and advance so both primary (socket 1) and fallback (socket 2) are active
      sockets[0]!.emitEvent('close', { code: 1011, reason: 'temporary drop' });
      await flushMicrotasks();
      t.mock.timers.tick(50);
      await flushMicrotasks();
      t.mock.timers.tick(900);
      await flushMicrotasks();
      assert.equal(sockets.length, 3, 'Both primary and staggered fallback probes must be active');

      // Primary probe returns non-retryable 403 Forbidden while fallback probe is still in flight
      sockets[1]!.emitEvent('message', {
        data: JSON.stringify({
          event_type: 'error',
          error: { message: 'HTTP 403 Forbidden: permission_denied' },
        }),
      });
      await flushMicrotasks();

      // Sibling fallback probe (socket 2) must be aborted immediately
      assert.equal(sockets[2]!.closeCalls.length, 1);
      assert.equal(sockets[2]!.closeCalls[0]?.code, 1000);
      for (const set of sockets[2]!.activeListeners.values()) {
        assert.equal(set.size, 0);
      }

      // Advance well past any retry backoff to prove no further reconnect attempts occur
      t.mock.timers.tick(5_000);
      await flushMicrotasks();

      assert.equal(
        events.filter((e) => e.type === 'audio.reconnecting').length,
        1,
        'Non-retryable error must stop further reconnect attempts immediately',
      );
      assert.equal(events.filter((e) => e.type === 'audio.error').length, 1);
      assert.equal(events.filter((e) => e.type === 'audio.closed').length, 1);
      assert.equal(sockets.length, 3, 'No additional sockets may be opened after non-retryable error');
      assert.equal(transport.state, 'closed');

      await transport.detach();
    } finally {
      t.mock.timers.reset();
    }
  });

  it('runBoundedReconnect stops cleanly when maxReconnectElapsedMs expires while multiple staggered probes are active', async (t) => {
    const flushMicrotasks = async (turns = 10) => {
      for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
      }
    };

    interface TrackedSocket {
      url: string;
      readyState: number;
      binaryType?: string;
      activeListeners: Map<string, Set<(ev: unknown) => void>>;
      closeCalls: Array<{ code?: number; reason?: string }>;
      addEventListener(type: 'open' | 'message' | 'close' | 'error', fn: (ev: unknown) => void): void;
      removeEventListener(type: 'open' | 'message' | 'close' | 'error', fn: (ev: unknown) => void): void;
      send(data: string | Uint8Array | ArrayBuffer): void;
      close(code?: number, reason?: string): void;
      emitEvent(type: 'open' | 'message' | 'close' | 'error', ev: unknown): void;
    }

    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const sockets: TrackedSocket[] = [];

    try {
      const transport = new GeminiLiveDuplexTransport({
        preferredMode: 'auto',
        handshakeTimeoutMs: 3_800,
        probeStaggerMs: 900,
        maxReconnectElapsedMs: 1_200,
        reconnectBaseDelayMs: 50,
        reconnectJitterRatio: 0,
        maxReconnectAttempts: 3,
        resolveCredentials: () => ({
          apiKey: 'AIzaSyStaggerBudgetExpiry_01',
          baseUrl: 'https://mock-budget-stagger.local/v1beta',
        }),
        createWebSocket: (url) => {
          const idx = sockets.length;
          const sock: TrackedSocket = {
            url,
            readyState: 0,
            activeListeners: new Map(),
            closeCalls: [],
            addEventListener(type, fn) {
              if (!this.activeListeners.has(type)) this.activeListeners.set(type, new Set());
              this.activeListeners.get(type)!.add(fn);
            },
            removeEventListener(type, fn) {
              this.activeListeners.get(type)?.delete(fn);
            },
            send(data) {
              const parsed = JSON.parse(String(data)) as Record<string, unknown>;
              if (idx === 0 && parsed.event_type === 'interaction.create') {
                queueMicrotask(() => {
                  if (sock.readyState === 1) {
                    sock.emitEvent('message', {
                      data: JSON.stringify({
                        event_type: 'interaction.created',
                        interaction_id: 'int_budget_stagger_init',
                      }),
                    });
                  }
                });
              }
              // All reconnect probes hang forever
            },
            close(code, reason) {
              this.closeCalls.push({ code, reason });
              this.readyState = 3;
            },
            emitEvent(type, ev) {
              for (const fn of [...(this.activeListeners.get(type) ?? [])]) fn(ev);
            },
          };
          sockets.push(sock);
          queueMicrotask(() => {
            if (sock.readyState === 0) {
              sock.readyState = 1;
              sock.emitEvent('open', {});
            }
          });
          return sock;
        },
      });
      cleanups.push(() => transport.detach());

      const events: ManagedDuplexAudioEvent[] = [];
      transport.subscribe((ev) => events.push(ev));

      await transport.attach({ sessionId: 'sess_budget_stagger' }, () => ({
        sessionId: 'sess_budget_stagger',
        isRunning: false,
        recentMessages: [],
      }));

      sockets[0]!.emitEvent('close', { code: 1011, reason: 'network blackhole' });
      await flushMicrotasks();

      // 50ms reconnect delay -> probe 0 launches
      t.mock.timers.tick(50);
      await flushMicrotasks();
      assert.equal(sockets.length, 2);

      // +900ms stagger (elapsed = 950ms) -> probe 1 launches while probe 0 is still active
      t.mock.timers.tick(900);
      await flushMicrotasks();
      assert.equal(sockets.length, 3);

      // +249ms (elapsed = 1,199ms) -> budget not yet expired
      t.mock.timers.tick(249);
      await flushMicrotasks();
      assert.equal(transport.state, 'reconnecting');
      assert.equal(sockets[1]!.closeCalls.length, 0);
      assert.equal(sockets[2]!.closeCalls.length, 0);

      // +1ms (elapsed = 1,200ms) -> budget expires, both active staggered probes abort immediately
      t.mock.timers.tick(1);
      await flushMicrotasks();

      assert.equal(sockets[1]!.closeCalls.length, 1);
      assert.equal(sockets[1]!.closeCalls[0]?.code, 1000);
      assert.equal(sockets[2]!.closeCalls.length, 1);
      assert.equal(sockets[2]!.closeCalls[0]?.code, 1000);
      for (const sock of [sockets[1]!, sockets[2]!]) {
        for (const set of sock.activeListeners.values()) {
          assert.equal(set.size, 0);
        }
      }

      // Advance further to verify no additional reconnect attempts are scheduled
      t.mock.timers.tick(5_000);
      await flushMicrotasks();
      assert.equal(sockets.length, 3);
      assert.equal(transport.state, 'closed');
      const errorEvents = events.filter(
        (e): e is Extract<ManagedDuplexAudioEvent, { type: 'audio.error' }> =>
          e.type === 'audio.error',
      );
      assert.equal(errorEvents.length, 1);
      assert.match(errorEvents[0]!.error, /Reconnect time budget exhausted/);
      assert.equal(events.filter((e) => e.type === 'audio.closed').length, 1);

      await transport.detach();
    } finally {
      t.mock.timers.reset();
    }
  });

  it('prepareWebRtcInteraction passes { includeStageFrame: false }, overlaps resolveCredentials with loadConnectMetadata, and applies to WebRTC switchVoice', async (t) => {
    const flushMicrotasks = async (turns = 10) => {
      for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
      }
    };

    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const snapshotCalls: Array<{ includeStageFrame?: boolean } | undefined> = [];
    const fetchPayloads: Array<Record<string, unknown>> = [];
    const fetchTimestamps: number[] = [];
    const renegotiated: Array<{ interactionId: string; voice: string }> = [];

    try {
      const transport = new GeminiLiveDuplexTransport({
        resolveCredentials: async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 120));
          return {
            apiKey: 'AIzaSyWebRtcParallelMeta_01',
            baseUrl: 'https://mock-webrtc-meta.local/v1beta',
          };
        },
        workerBridge: {
          dispatchOrSteer: async ({ sessionId }) => ({
            accepted: true,
            sessionId,
            action: 'dispatched',
            status: 'running',
          }),
          stopWorker: async () => ({
            stopped: false,
            sessionId: 'sess_webrtc_meta',
            status: 'idle',
          }),
          getStageExtras: async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 110));
            return {
              approximateLocation: 'Tokyo, JP',
              openWindows: [{ app: 'Terminal', title: 'bash' }],
              userContextBlock: 'User prefers concise spoken replies.',
            };
          },
        },
        onWebRtcRenegotiate: (info) => {
          renegotiated.push({ interactionId: info.interactionId, voice: info.voice });
        },
        fetchImpl: (async (_url, init) => {
          fetchTimestamps.push(Date.now());
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          fetchPayloads.push(body);
          return new Response(
            JSON.stringify({ id: `int_webrtc_meta_${fetchPayloads.length}` }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch,
      });
      cleanups.push(() => transport.detach());

      const getSnapshot = async (
        opts?: { includeStageFrame?: boolean },
      ): Promise<ManagedLiveExecutionSnapshot> => {
        snapshotCalls.push(opts);
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
        return {
          sessionId: 'sess_webrtc_meta',
          isRunning: true,
          activeTurn: {
            sessionId: 'sess_webrtc_meta',
            turnId: 'turn_webrtc_meta_1',
            messageId: 'msg_webrtc_meta_1',
            promptText: 'check terminal',
            startedAt: Date.now(),
            elapsedMs: 100,
            phase: 'executing_tool',
            accumulatedThought: '',
            accumulatedText: '',
            activeTool: {
              callId: 'call_bash_1',
              toolName: 'bash_exec',
              startedAt: Date.now(),
              elapsedMs: 50,
            },
            completedTools: [],
          },
          recentMessages: [],
        };
      };

      // Part 1: Direct prepareWebRtcInteraction overlaps resolveCredentials (120ms) with metadata (100ms / 110ms)
      const start1 = Date.now();
      const preparePromise = transport.prepareWebRtcInteraction(
        { sessionId: 'sess_webrtc_meta', voiceName: 'Aoede' },
        getSnapshot,
      );
      await flushMicrotasks();

      assert.equal(
        snapshotCalls.length,
        1,
        'getSnapshot must start immediately in parallel with resolveCredentials',
      );
      assert.deepEqual(snapshotCalls[0], { includeStageFrame: false });

      // Total preflight time must equal max(120, 110, 100) = 120ms, not serial 120 + 110 = 230ms
      t.mock.timers.tick(119);
      await flushMicrotasks();
      assert.equal(fetchPayloads.length, 0);

      t.mock.timers.tick(1);
      await flushMicrotasks();
      const prepared = await preparePromise;

      assert.equal(prepared.interactionId, 'int_webrtc_meta_1');
      assert.equal(
        fetchTimestamps[0]! - start1,
        120,
        'POST /v1beta/interactions must fire at 120ms (parallel overlap), not 230ms (serial)',
      );
      assert.equal(fetchPayloads[0]?.store, false);
      const sysInstruction = String(fetchPayloads[0]?.system_instruction ?? '');
      assert.match(sysInstruction, /User prefers concise spoken replies\./);
      assert.match(sysInstruction, /approximate_location: Tokyo, JP/);
      assert.match(sysInstruction, /worker_running: true/);
      assert.match(sysInstruction, /active_tool: bash_exec/);
      assert.match(sysInstruction, /open_windows_count: 1/);

      // Part 2: WebRTC switchVoice calls prepareWebRtcInteraction directly and also enforces { includeStageFrame: false }
      transport.attachWebRtcDataChannelBridge(() => true, { emitReady: false });
      const switchPromise = transport.switchVoice('Puck', { announce: false });
      await flushMicrotasks();
      assert.equal(snapshotCalls.length, 2);
      assert.deepEqual(snapshotCalls[1], { includeStageFrame: false });

      t.mock.timers.tick(120);
      await flushMicrotasks();
      const switched = await switchPromise;
      assert.equal(switched, true);
      assert.equal(renegotiated.length, 1);
      assert.equal(renegotiated[0]?.voice, 'Puck');
      assert.deepEqual(
        (fetchPayloads[1]?.generation_config as Record<string, unknown> | undefined)?.speech_config,
        [{ voice: 'Puck' }],
      );

      await transport.detach();
    } finally {
      t.mock.timers.reset();
    }
  });

  it('prepareWebRtcInteraction bounds hanging getStageExtras and getSnapshot to connectMetadataTimeoutMs and clears timers on abort/detach', async (t) => {
    const flushMicrotasks = async (turns = 10) => {
      for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
      }
    };

    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });

    try {
      // Case A: Hanging getStageExtras resolves to null after default connectMetadataTimeoutMs (700ms)
      const payloadsA: Array<Record<string, unknown>> = [];
      const transportA = new GeminiLiveDuplexTransport({
        resolveCredentials: () => ({
          apiKey: 'AIzaSyWebRtcHangExtras_01',
          baseUrl: 'https://mock-webrtc-hang.local/v1beta',
        }),
        workerBridge: {
          dispatchOrSteer: async ({ sessionId }) => ({
            accepted: true,
            sessionId,
            action: 'dispatched',
            status: 'running',
          }),
          stopWorker: async () => ({
            stopped: false,
            sessionId: 'sess_hang_extras',
            status: 'idle',
          }),
          getStageExtras: () => new Promise(() => {}),
        },
        fetchImpl: (async (_url, init) => {
          payloadsA.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          return new Response(JSON.stringify({ id: 'int_hang_extras' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof fetch,
      });
      cleanups.push(() => transportA.detach());

      const prepA = transportA.prepareWebRtcInteraction(
        { sessionId: 'sess_hang_extras', voiceName: 'Aoede' },
        () => ({
          sessionId: 'sess_hang_extras',
          isRunning: true,
          recentMessages: [],
        }),
      );
      await flushMicrotasks();

      t.mock.timers.tick(699);
      await flushMicrotasks();
      assert.equal(payloadsA.length, 0, 'Must wait up to connectMetadataTimeoutMs (700ms)');

      t.mock.timers.tick(1);
      await flushMicrotasks();
      const resA = await prepA;
      assert.equal(resA.interactionId, 'int_hang_extras');
      assert.equal(payloadsA.length, 1);
      const sysA = String(payloadsA[0]?.system_instruction ?? '');
      assert.match(sysA, /worker_running: true/);
      assert.doesNotMatch(sysA, /approximate_location:/);
      assert.doesNotMatch(sysA, /open_windows_count:/);
      await transportA.detach();

      // Case B: Hanging getSnapshot resolves to null after custom connectMetadataTimeoutMs (250ms)
      const payloadsB: Array<Record<string, unknown>> = [];
      const transportB = new GeminiLiveDuplexTransport({
        connectMetadataTimeoutMs: 250,
        resolveCredentials: () => ({
          apiKey: 'AIzaSyWebRtcHangSnapshot_01',
          baseUrl: 'https://mock-webrtc-hang.local/v1beta',
        }),
        workerBridge: {
          dispatchOrSteer: async ({ sessionId }) => ({
            accepted: true,
            sessionId,
            action: 'dispatched',
            status: 'running',
          }),
          stopWorker: async () => ({
            stopped: false,
            sessionId: 'sess_hang_snapshot',
            status: 'idle',
          }),
          getStageExtras: async () => ({
            approximateLocation: 'San Francisco, US',
          }),
        },
        fetchImpl: (async (_url, init) => {
          payloadsB.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          return new Response(JSON.stringify({ id: 'int_hang_snapshot' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof fetch,
      });
      cleanups.push(() => transportB.detach());

      const prepB = transportB.prepareWebRtcInteraction(
        { sessionId: 'sess_hang_snapshot', voiceName: 'Aoede' },
        () => new Promise(() => {}),
      );
      await flushMicrotasks();

      t.mock.timers.tick(249);
      await flushMicrotasks();
      assert.equal(payloadsB.length, 0);

      t.mock.timers.tick(1);
      await flushMicrotasks();
      const resB = await prepB;
      assert.equal(resB.interactionId, 'int_hang_snapshot');
      assert.equal(payloadsB.length, 1);
      const sysB = String(payloadsB[0]?.system_instruction ?? '');
      assert.match(sysB, /approximate_location: San Francisco, US/);
      assert.doesNotMatch(sysB, /worker_running:/);
      await transportB.detach();

      // Case C: AbortSignal / detach immediately aborts pending metadata wait without waiting for timeout
      let fetchCallsC = 0;
      const transportC = new GeminiLiveDuplexTransport({
        connectMetadataTimeoutMs: 700,
        resolveCredentials: () => ({
          apiKey: 'AIzaSyWebRtcAbortMeta_01',
          baseUrl: 'https://mock-webrtc-hang.local/v1beta',
        }),
        workerBridge: {
          dispatchOrSteer: async ({ sessionId }) => ({
            accepted: true,
            sessionId,
            action: 'dispatched',
            status: 'running',
          }),
          stopWorker: async () => ({
            stopped: false,
            sessionId: 'sess_abort_meta',
            status: 'idle',
          }),
          getStageExtras: () => new Promise(() => {}),
        },
        fetchImpl: (async () => {
          fetchCallsC += 1;
          return new Response(JSON.stringify({ id: 'should_not_run' }), { status: 200 });
        }) as typeof fetch,
      });
      cleanups.push(() => transportC.detach());

      const abortController = new AbortController();
      const prepC = transportC.prepareWebRtcInteraction(
        { sessionId: 'sess_abort_meta', signal: abortController.signal },
        () => new Promise(() => {}),
      );
      await flushMicrotasks();

      t.mock.timers.tick(50);
      abortController.abort();
      await assert.rejects(prepC, /Live WebRTC interaction setup aborted\./);
      assert.equal(fetchCallsC, 0);
      await transportC.detach();
    } finally {
      t.mock.timers.reset();
    }
  });
});

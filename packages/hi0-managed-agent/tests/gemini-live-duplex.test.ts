import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { after, describe, it } from 'node:test';
import type { Duplex } from 'node:stream';
import {
  applySubtitleStylePatch,
  buildDeliverableMarkdownFilename,
  buildGroundedFallbackHi0UiDocument,
  compileStreamingHi0Ui,
  composeIntelligentUiSynthesisInstructions,
  composeInteractiveHtmlAppInstructions,
  DEFAULT_LIVE_SUBTITLE_STYLE,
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
  DEFAULT_HI0_LIVE_VOICE,
  HI0_LIVE_VOICE_CATALOG,
  LIVE_VOICE_SYSTEM_INSTRUCTION,
  type GeminiLiveToolCallTelemetry,
  type Hi0LiveVoiceDescriptor,
  type Hi0SystemControlPatch,
  type LiveSubtitleStylePatch,
  type LiveVisualOutputPayload,
  type LiveWebSocketLike,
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
    assert.equal(transport.modelId, GEMINI_LIVE_DUPLEX_DEFAULT_MODEL);
    assert.equal(transport.currentInteractionId, 'v1_live_test_001');
    assert.equal(events[0]?.type, 'audio.ready');

    // Verify wire URL and `interaction.create` structure + anti-hallucination system_instruction invariants
    const createWire = receivedWireMessages[0]!;
    assert.match(createWire.url, /^\/v1beta\/interactions\/live\?key=/);
    assert.equal(createWire.msg.event_type, 'interaction.create');
    assert.equal(createWire.msg.model, 'gemini-live-duplex-1');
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
    await waitForCondition(() => peers.length >= 2, 1_500, 'seamless reconnection');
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
      hasComputerRuntime: true,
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
        stopWorker: async (sessionId) => ({ stopped: true, sessionId }),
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
        stopWorker: async (sessionId) => ({ stopped: true, sessionId }),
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
        stopWorker: async (sessionId) => ({ stopped: true, sessionId }),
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
    assert.ok(
      systemTool?.parameters?.properties && 'subtitleScale' in systemTool.parameters.properties,
      'configure_system schema must expose relative subtitleScale property',
    );
    assert.ok(toolNames.includes('synthesize_intelligent_ui'));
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
      thinking_level: 'low',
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
      thinking_level: 'low',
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

    const failedCheck = smokeTestInteractiveHtmlApp(brokenHtml);
    assert.equal(failedCheck.ok, false);
    assert.match(failedCheck.error ?? '', /TypeError:.*reading '0'/);
    assert.match(failedCheck.error ?? '', /script line \d+/);

    const passedCheck = smokeTestInteractiveHtmlApp(fixedHtml);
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
        protocol: 'google-interactions',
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
    assert.equal(smokeTestInteractiveHtmlApp(sanitizeInteractiveHtmlApp(synth.rawText, 'dark')).ok, true);

    // P0-1 Security Regression: isolated child-process smoke test must block VM constructor escape
    // and terminate infinite loops in DOMContentLoaded / rAF callbacks without hanging host.
    const escapeHtml =
      '<!DOCTYPE html><html><body><script>const p = document.constructor.constructor("return process")(); p.exit(0);</script></body></html>';
    const escapeCheck = smokeTestInteractiveHtmlApp(escapeHtml);
    assert.equal(escapeCheck.ok, false);

    const infiniteLoopHtml =
      '<!DOCTYPE html><html><body><script>document.addEventListener("DOMContentLoaded", () => { while (true) {} });</script></body></html>';
    const loopCheck = smokeTestInteractiveHtmlApp(infiniteLoopHtml);
    assert.equal(loopCheck.ok, false);

    await sidecar.close();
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

  it('automatically reconnects with exponential backoff on unexpected onClose without emitting audio.closed and resumes audio', async () => {
    let connectCount = 0;
    const connectTimestamps: number[] = [];
    const peers: MockWsPeer[] = [];

    const mockServer = await startMockWsServer((peer, hooks) => {
      connectCount += 1;
      connectTimestamps.push(Date.now());
      const attemptNum = connectCount;
      peers.push(peer);

      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          if (attemptNum === 2) {
            // Fail first reconnect attempt transiently
            peer.close(1011, 'Transient upstream failure');
            return;
          }
          peer.sendJson({
            event_type: 'interaction.created',
            interaction_id: `int_rec_${attemptNum}`,
          });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const events: ManagedDuplexAudioEvent[] = [];
    const transport = new GeminiLiveDuplexTransport({
      preferredMode: 'interactions_live',
      allowBidiFallback: false,
      maxReconnectAttempts: 4,
      reconnectBaseDelayMs: 25,
      reconnectMaxDelayMs: 120,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyReconnectBackoffKey',
        baseUrl: mockServer.baseUrl,
      }),
    });
    transport.subscribe((ev) => events.push(ev));

    await transport.attach(
      { sessionId: 'msess_rec_close' },
      () => ({ sessionId: 'msess_rec_close', isRunning: false, recentMessages: [] }),
    );
    assert.equal(transport.connected, true);
    assert.equal(connectCount, 1);

    // Trigger unexpected close (1006 / 1011) on established connection
    peers[0]!.close(1011, 'Unexpected server drop');

    await waitForCondition(
      () => connectCount === 3 && transport.connected,
      2_000,
      'automatic reconnect after transient failure',
    );

    assert.equal(
      events.filter((e) => e.type === 'audio.closed').length,
      0,
      'audio.closed must be withheld during recoverable reconnect attempts',
    );
    // Verify backoff delay grew between attempt 1 (index 1) and attempt 2 (index 2)
    const gap1 = connectTimestamps[1]! - connectTimestamps[0]!;
    const gap2 = connectTimestamps[2]! - connectTimestamps[1]!;
    assert.ok(gap1 >= 15, `expected first backoff delay >= 15ms, got ${gap1}ms`);
    assert.ok(gap2 >= 35, `expected second backoff delay >= 35ms, got ${gap2}ms`);

    // Verify audio resumes on recovered socket
    peers[2]!.sendJson({
      event_type: 'output.audio.start',
      stream_id: 'out_rec',
      mime_type: 'audio/pcm;rate=24000',
    });
    peers[2]!.sendJson({
      event_type: 'output.audio.append',
      stream_id: 'out_rec',
      data: Buffer.alloc(640).toString('base64'),
    });
    await waitForCondition(
      () => events.some((e) => e.type === 'audio.output'),
      1_000,
      'audio output after reconnect',
    );

    await transport.detach();
    assert.equal(events.filter((e) => e.type === 'audio.closed').length, 1);
  });

  it('retries interaction.requires_reconnection and goAway with bounded backoff and emits audio.closed only when retries are exhausted', async () => {
    let connectCount = 0;
    let shouldFailReconnects = false;
    const peers: MockWsPeer[] = [];

    const mockServer = await startMockWsServer((peer, hooks) => {
      connectCount += 1;
      const attemptNum = connectCount;
      peers.push(peer);

      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          if (shouldFailReconnects) {
            peer.sendJson({
              event_type: 'error',
              error: { message: 'Upstream overloaded AIzaSySecretExhaustedKey' },
            });
            peer.close(1011, 'Overloaded');
            return;
          }
          peer.sendJson({
            event_type: 'interaction.created',
            interaction_id: `int_goaway_${attemptNum}`,
          });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const events: ManagedDuplexAudioEvent[] = [];
    const transport = new GeminiLiveDuplexTransport({
      preferredMode: 'interactions_live',
      allowBidiFallback: false,
      maxReconnectAttempts: 3,
      reconnectBaseDelayMs: 20,
      reconnectMaxDelayMs: 80,
      resolveCredentials: () => ({
        apiKey: 'AIzaSySecretExhaustedKey',
        baseUrl: mockServer.baseUrl,
      }),
    });
    transport.subscribe((ev) => events.push(ev));

    await transport.attach(
      { sessionId: 'msess_goaway' },
      () => ({ sessionId: 'msess_goaway', isRunning: false, recentMessages: [] }),
    );
    assert.equal(connectCount, 1);

    // 1. Recover cleanly from goAway
    peers[0]!.sendJson({ goAway: { timeLeft: '1s' } });
    await waitForCondition(
      () => connectCount === 2 && transport.connected,
      1_500,
      'goAway reconnect',
    );
    assert.equal(events.filter((e) => e.type === 'audio.closed').length, 0);

    // 2. Exhaust retry budget on interaction.requires_reconnection
    shouldFailReconnects = true;
    peers[1]!.sendJson({ event_type: 'interaction.requires_reconnection' });

    await waitForCondition(
      () => events.some((e) => e.type === 'audio.closed'),
      2_000,
      'audio.closed after retry exhaustion',
    );

    // Initial (1) + goAway recovery (1) + 3 failed retry attempts = 5 total connections
    assert.equal(connectCount, 5);
    const closedEvents = events.filter((e) => e.type === 'audio.closed');
    assert.equal(closedEvents.length, 1);
    const errorEvents = events.filter((e) => e.type === 'audio.error');
    assert.ok(errorEvents.length >= 1);
    for (const ev of [...closedEvents, ...errorEvents]) {
      assert.equal(
        JSON.stringify(ev).includes('AIzaSySecretExhaustedKey'),
        false,
        'API key must be scrubbed from reconnect exhaustion events',
      );
    }

    await transport.detach();
  });

  it('emits audio.closed immediately without reconnecting on permanent WebSocket close code (1008)', async () => {
    let connectCount = 0;
    const peers: MockWsPeer[] = [];

    const mockServer = await startMockWsServer((peer, hooks) => {
      connectCount += 1;
      peers.push(peer);
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          peer.sendJson({
            event_type: 'interaction.created',
            interaction_id: `int_perm_${connectCount}`,
          });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const events: ManagedDuplexAudioEvent[] = [];
    const transport = new GeminiLiveDuplexTransport({
      preferredMode: 'interactions_live',
      allowBidiFallback: false,
      maxReconnectAttempts: 3,
      reconnectBaseDelayMs: 20,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyPermanentCloseKey',
        baseUrl: mockServer.baseUrl,
      }),
    });
    transport.subscribe((ev) => events.push(ev));

    await transport.attach(
      { sessionId: 'msess_perm_close' },
      () => ({ sessionId: 'msess_perm_close', isRunning: false, recentMessages: [] }),
    );
    assert.equal(connectCount, 1);

    peers[0]!.close(1008, 'Policy violation');
    await waitForCondition(
      () => events.some((e) => e.type === 'audio.closed'),
      1_000,
      'immediate audio.closed on permanent close code',
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(connectCount, 1, 'Permanent close code 1008 must not trigger reconnect');

    await transport.detach();
  });

  it('unbinds all four Node ws.on listeners on reconnect and detach while guarding post-unbind error events', async () => {
    class MockNodeWs extends EventEmitter implements LiveWebSocketLike {
      readyState = 1;
      binaryType = 'arraybuffer';
      readonly addedListeners: Array<{ type: string; fn: (...args: unknown[]) => void }> = [];
      readonly removedListeners: Array<{ type: string; fn: (...args: unknown[]) => void }> = [];
      closed = false;

      override on(
        type: 'open' | 'message' | 'close' | 'error',
        listener: (...args: unknown[]) => void,
      ): this {
        this.addedListeners.push({ type, fn: listener });
        return super.on(type, listener);
      }

      override off(
        type: 'open' | 'message' | 'close' | 'error',
        listener: (...args: unknown[]) => void,
      ): this {
        this.removedListeners.push({ type, fn: listener });
        return super.off(type, listener);
      }

      send(data: string | Uint8Array | ArrayBuffer): void {
        const text = typeof data === 'string' ? data : Buffer.from(data as Uint8Array).toString('utf8');
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          queueMicrotask(() => {
            this.emit(
              'message',
              JSON.stringify({
                event_type: 'interaction.created',
                interaction_id: 'int_node_ws',
              }),
            );
          });
        }
      }

      close(): void {
        this.closed = true;
        this.readyState = 3;
      }
    }

    const createdSockets: MockNodeWs[] = [];
    const events: ManagedDuplexAudioEvent[] = [];
    const transport = new GeminiLiveDuplexTransport({
      preferredMode: 'interactions_live',
      allowBidiFallback: false,
      maxReconnectAttempts: 2,
      reconnectBaseDelayMs: 10,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyNodeWsCleanupKey',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      createWebSocket: () => {
        const sock = new MockNodeWs();
        createdSockets.push(sock);
        queueMicrotask(() => sock.emit('open'));
        return sock;
      },
    });
    transport.subscribe((ev) => events.push(ev));

    await transport.attach(
      { sessionId: 'msess_node_ws' },
      () => ({ sessionId: 'msess_node_ws', isRunning: false, recentMessages: [] }),
    );
    assert.equal(createdSockets.length, 1);
    const firstSock = createdSockets[0]!;
    assert.equal(firstSock.listenerCount('open'), 1);
    assert.equal(firstSock.listenerCount('message'), 1);
    assert.equal(firstSock.listenerCount('close'), 1);
    assert.equal(firstSock.listenerCount('error'), 1);

    // Trigger reconnect via interaction.requires_reconnection
    firstSock.emit('message', JSON.stringify({ event_type: 'interaction.requires_reconnection' }));
    await waitForCondition(
      () => createdSockets.length === 2 && transport.connected,
      1_500,
      'Node ws reconnect',
    );

    // Verify all 4 original listeners were removed from firstSock
    assert.equal(firstSock.listenerCount('open'), 0);
    assert.equal(firstSock.listenerCount('message'), 0);
    assert.equal(firstSock.listenerCount('close'), 0);
    assert.deepEqual(
      firstSock.removedListeners.map((r) => r.type).sort(),
      ['close', 'error', 'message', 'open'],
    );
    // Post-unbind async error must not throw unhandled EventEmitter exception and must not emit audio.error
    const errorCountBefore = events.filter((e) => e.type === 'audio.error').length;
    assert.doesNotThrow(() => firstSock.emit('error', new Error('late async close error')));
    assert.equal(events.filter((e) => e.type === 'audio.error').length, errorCountBefore);

    // Now detach and verify secondSock listeners are also unbound
    const secondSock = createdSockets[1]!;
    await transport.detach();
    assert.equal(secondSock.listenerCount('open'), 0);
    assert.equal(secondSock.listenerCount('message'), 0);
    assert.equal(secondSock.listenerCount('close'), 0);
    assert.deepEqual(
      secondSock.removedListeners.map((r) => r.type).sort(),
      ['close', 'error', 'message', 'open'],
    );
    assert.doesNotThrow(() => secondSock.emit('error', new Error('post-detach async error')));
  });

  it('clears ws and unbindWs via cleanupSocketOnly on handshake timeout', async () => {
    class HangingMockWs extends EventEmitter implements LiveWebSocketLike {
      readyState = 0;
      binaryType = 'arraybuffer';
      closed = false;
      readonly removedTypes: string[] = [];

      override removeListener(
        type: 'open' | 'message' | 'close' | 'error',
        listener: (...args: unknown[]) => void,
      ): this {
        this.removedTypes.push(type);
        return super.removeListener(type, listener);
      }

      send(): void {
        // Never reply to handshake
      }

      close(): void {
        this.closed = true;
        this.readyState = 3;
      }
    }

    let createdWs: HangingMockWs | null = null;
    const transport = new GeminiLiveDuplexTransport({
      preferredMode: 'interactions_live',
      allowBidiFallback: false,
      handshakeTimeoutMs: 500,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyTimeoutCleanupKey',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      createWebSocket: () => {
        createdWs = new HangingMockWs();
        return createdWs;
      },
    });

    await assert.rejects(
      () =>
        transport.attach(
          { sessionId: 'msess_timeout' },
          () => ({ sessionId: 'msess_timeout', isRunning: false, recentMessages: [] }),
        ),
      /Live handshake timed out/,
    );

    assert.ok(createdWs);
    assert.equal((createdWs as HangingMockWs).closed, true);
    assert.equal((createdWs as HangingMockWs).listenerCount('open'), 0);
    assert.equal((createdWs as HangingMockWs).listenerCount('message'), 0);
    assert.equal((createdWs as HangingMockWs).listenerCount('close'), 0);
    const internals = transport as unknown as { ws: unknown; unbindWs: unknown };
    assert.equal(internals.ws, null, 'this.ws must be cleared on handshake timeout');
    assert.equal(internals.unbindWs, null, 'this.unbindWs must be cleared on handshake timeout');
  });

  it('detach clears pendingAnnounceFallbackTimer and cancels pending reconnect backoff timers without late callbacks', async () => {
    // Part A: detach cancels pending reconnect backoff timer (no zombie reconnect)
    let connectCount = 0;
    const peers: MockWsPeer[] = [];
    const mockServer = await startMockWsServer((peer, hooks) => {
      connectCount += 1;
      peers.push(peer);
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          peer.sendJson({
            event_type: 'interaction.created',
            interaction_id: `int_cancel_${connectCount}`,
          });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      preferredMode: 'interactions_live',
      allowBidiFallback: false,
      maxReconnectAttempts: 5,
      reconnectBaseDelayMs: 80,
      reconnectMaxDelayMs: 200,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyCancelTimerKey',
        baseUrl: mockServer.baseUrl,
      }),
    });

    await transport.attach(
      { sessionId: 'msess_cancel_reconnect' },
      () => ({ sessionId: 'msess_cancel_reconnect', isRunning: false, recentMessages: [] }),
    );
    assert.equal(connectCount, 1);

    // Drop connection to schedule reconnect timer, then detach before timer fires
    peers[0]!.close(1011, 'Drop before detach');
    await waitForCondition(
      () => (transport as unknown as { reconnectTimer: unknown }).reconnectTimer !== null,
      1_000,
      'reconnect timer scheduled',
    );
    await transport.detach();
    assert.equal((transport as unknown as { reconnectTimer: unknown }).reconnectTimer, null);

    // Wait past the backoff window to confirm no zombie reconnect occurs
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(connectCount, 1, 'No zombie reconnect may fire after detach()');

    // Part B: detach clears pendingAnnounceFallbackTimer
    const sentDcPayloads: Array<Record<string, unknown>> = [];
    const webrtcTransport = new GeminiLiveDuplexTransport({
      model: 'gemini-live-1',
      fetchImpl: async () =>
        new Response(JSON.stringify({ id: 'int_webrtc_timer', status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      resolveCredentials: () => ({
        apiKey: 'AIzaSyAnnounceTimerKey',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
    });
    await webrtcTransport.prepareWebRtcInteraction(
      { sessionId: 'msess_announce_timer', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_announce_timer', isRunning: false, recentMessages: [] }),
    );
    webrtcTransport.attachWebRtcDataChannelBridge((p) => {
      sentDcPayloads.push(p);
      return true;
    });

    assert.equal(webrtcTransport.queueWebRtcAnnouncePrompt('Hello from new voice'), true);
    const webrtcInternals = webrtcTransport as unknown as {
      pendingAnnounceFallbackTimer: unknown;
      pendingWebRtcAnnouncePrompt: string | null;
    };
    assert.ok(webrtcInternals.pendingAnnounceFallbackTimer !== null);

    await webrtcTransport.detach();
    assert.equal(
      webrtcInternals.pendingAnnounceFallbackTimer,
      null,
      'detach() must clear pendingAnnounceFallbackTimer',
    );
    assert.equal(
      webrtcInternals.pendingWebRtcAnnouncePrompt,
      null,
      'detach() must clear pendingWebRtcAnnouncePrompt',
    );
    assert.equal(sentDcPayloads.length, 1); // only interaction.complete from detach
    assert.equal(sentDcPayloads[0]?.event_type, 'interaction.complete');
  });

  it('emits a scrubbed audio.error event instead of silently swallowing handleUpstreamEvent exceptions', async () => {
    const peers: MockWsPeer[] = [];
    const mockServer = await startMockWsServer((peer, hooks) => {
      peers.push(peer);
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          peer.sendJson({
            event_type: 'interaction.created',
            interaction_id: 'int_msg_err',
          });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const secretKey = 'AIzaSySecretUpstreamHandlerKey_777';
    const events: ManagedDuplexAudioEvent[] = [];
    const transport = new GeminiLiveDuplexTransport({
      preferredMode: 'interactions_live',
      allowBidiFallback: false,
      resolveCredentials: () => ({
        apiKey: secretKey,
        baseUrl: mockServer.baseUrl,
      }),
    });
    transport.subscribe((ev) => events.push(ev));

    await transport.attach(
      { sessionId: 'msess_msg_err' },
      () => ({ sessionId: 'msess_msg_err', isRunning: false, recentMessages: [] }),
    );

    // Inject an exception inside handleUpstreamEvent containing the raw API key
    const internal = transport as unknown as {
      handleUpstreamEvent: (msg: Record<string, unknown>) => void;
    };
    const origHandle = internal.handleUpstreamEvent.bind(transport);
    internal.handleUpstreamEvent = (msg: Record<string, unknown>) => {
      if (msg.event_type === 'trigger.boom') {
        throw new Error(`Unexpected handler crash with key=${secretKey}`);
      }
      origHandle(msg);
    };

    peers[0]!.sendJson({ event_type: 'trigger.boom' });

    await waitForCondition(
      () => events.some((e) => e.type === 'audio.error'),
      1_000,
      'scrubbed audio.error on handleUpstreamEvent exception',
    );

    const errEv = events.find((e) => e.type === 'audio.error');
    assert.ok(errEv && errEv.type === 'audio.error');
    assert.ok(errEv.error.includes('Unexpected handler crash'));
    assert.equal(
      errEv.error.includes(secretKey),
      false,
      'API key must be scrubbed from audio.error emitted by onMessage catch handler',
    );
    assert.ok(errEv.error.includes('[REDACTED_KEY]'));

    await transport.detach();
  });
});

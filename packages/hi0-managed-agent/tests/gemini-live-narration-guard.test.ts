import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { after, describe, it } from 'node:test';
import type { Duplex } from 'node:stream';
import {
  CONTRADICTORY_ACTION_REFUSAL_RE,
  GEMINI_LIVE_DUPLEX_DEFAULT_MODEL,
  GeminiLiveDuplexTransport,
  isExplicitlyAddressedToZero,
  LIVE_VOICE_SYSTEM_INSTRUCTION,
  matchInstantListeningModeReflex,
  type ManagedDuplexAudioEvent,
} from '../src/index.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

interface MockWsPeer {
  sendJson(payload: Record<string, unknown>): void;
}

interface MockWsServer {
  baseUrl: string;
  close(): Promise<void>;
}

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function parseWsFrames(
  chunk: Buffer,
  state: { buf: Buffer },
  onText: (text: string) => void,
  onClose: () => void,
): void {
  state.buf = Buffer.concat([state.buf, chunk]);
  while (state.buf.length >= 2) {
    const b0 = state.buf[0]!;
    const b1 = state.buf[1]!;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let offset = 2;
    if (payloadLen === 126) {
      if (state.buf.length < 4) return;
      payloadLen = state.buf.readUInt16BE(2);
      offset = 4;
    } else if (payloadLen === 127) {
      if (state.buf.length < 10) return;
      payloadLen = Number(state.buf.readBigUInt64BE(2));
      offset = 10;
    }
    const maskLen = masked ? 4 : 0;
    if (state.buf.length < offset + maskLen + payloadLen) return;
    const mask = masked ? state.buf.subarray(offset, offset + 4) : null;
    const rawPayload = Buffer.from(
      state.buf.subarray(offset + maskLen, offset + maskLen + payloadLen),
    );
    state.buf = state.buf.subarray(offset + maskLen + payloadLen);
    if (mask) {
      for (let i = 0; i < rawPayload.length; i += 1) {
        rawPayload[i] = rawPayload[i]! ^ mask[i % 4]!;
      }
    }
    if (opcode === 0x8) {
      onClose();
      return;
    }
    if (opcode === 0x1) {
      onText(rawPayload.toString('utf8'));
    }
  }
}

async function startMockWsServer(
  onConnect: (
    peer: MockWsPeer,
    onJson: (cb: (msg: Record<string, unknown>) => void) => void,
  ) => void,
): Promise<MockWsServer> {
  const sockets = new Set<Socket>();
  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
    const netSocket = socket as Socket;
    sockets.add(netSocket);
    netSocket.on('close', () => sockets.delete(netSocket));
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string' || !key) {
      netSocket.destroy();
      return;
    }
    const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    netSocket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
    );

    const frameState = { buf: Buffer.alloc(0) };
    let jsonCb: ((msg: Record<string, unknown>) => void) | null = null;
    const peer: MockWsPeer = {
      sendJson(payload: Record<string, unknown>) {
        if (!netSocket.destroyed) {
          netSocket.write(encodeWsTextFrame(JSON.stringify(payload)));
        }
      },
    };
    onConnect(peer, (cb) => {
      jsonCb = cb;
    });
    netSocket.on('data', (chunk: Buffer) => {
      parseWsFrames(
        chunk,
        frameState,
        (text) => {
          try {
            jsonCb?.(JSON.parse(text) as Record<string, unknown>);
          } catch {
            // Ignore
          }
        },
        () => {
          netSocket.end();
        },
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1beta`,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function waitForCondition(
  pred: () => boolean,
  timeoutMs = 1_500,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('Narration Guard, Standby Mode & Contradictory Refusal Guard', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  after(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('defaults to gemini-live-duplex-1 and enforces anti-customer-support tone in system instruction', () => {
    assert.equal(GEMINI_LIVE_DUPLEX_DEFAULT_MODEL, 'gemini-live-duplex-1');
    assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /很高兴为你服务/);
    assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /请问有什么可以帮您/);
    assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /set_voice_listening_mode/);
  });

  it('detects explicit address phrases and exit-guard phrases via isExplicitlyAddressedToZero', () => {
    assert.equal(isExplicitlyAddressedToZero('Zero'), true);
    assert.equal(isExplicitlyAddressedToZero('Hi Zero, check this chart'), true);
    assert.equal(isExplicitlyAddressedToZero('Hey Zero'), true);
    assert.equal(isExplicitlyAddressedToZero('零号，帮我打开浏览器'), true);
    assert.equal(isExplicitlyAddressedToZero('我录完了，恢复正常对话'), true);
    assert.equal(isExplicitlyAddressedToZero('退出旁白'), true);
    assert.equal(isExplicitlyAddressedToZero('停止免打扰'), true);

    assert.equal(isExplicitlyAddressedToZero('大家好，今天我来演示这个产品'), false);
    assert.equal(isExplicitlyAddressedToZero('这里可以看到延迟是 zero-shot 优化过的'), false);
    assert.equal(isExplicitlyAddressedToZero('   <hidden>  '), false);
  });

  it('handles set_voice_listening_mode tool invocation, narration_guard silent retention, interim/final race, and standby transition', async () => {
    const wireResults: Array<Record<string, unknown>> = [];
    let activePeer: MockWsPeer | null = null;
    let createPayload: Record<string, unknown> | null = null;

    const server = await startMockWsServer((peer, onJson) => {
      activePeer = peer;
      onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          createPayload = msg;
          peer.sendJson({
            event_type: 'interaction.created',
            interaction_id: 'int_narration_guard_1',
          });
        } else if (msg.event_type === 'function_result') {
          wireResults.push(msg);
        }
      });
    });
    cleanups.push(() => server.close());

    const transport = new GeminiLiveDuplexTransport({
      preferredMode: 'interactions_live',
      resolveCredentials: () => ({
        apiKey: 'AIzaSyNarrationGuardTest01',
        baseUrl: server.baseUrl,
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.attach({ sessionId: 'msess_guard_1' }, () => ({
      sessionId: 'msess_guard_1',
      isRunning: false,
      recentMessages: [],
    }));

    assert.equal(transport.modelId, GEMINI_LIVE_DUPLEX_DEFAULT_MODEL);
    const tools = (createPayload?.tools ?? []) as Array<{ name?: string }>;
    assert.ok(
      tools.some((t) => t.name === 'set_voice_listening_mode'),
      'LIVE_STAGE_TOOLS must declare set_voice_listening_mode',
    );

    // 1. Model invokes set_voice_listening_mode({ mode: 'narration_guard' }) and speaks confirmation
    activePeer!.sendJson({
      event_type: 'function_call',
      call_id: 'fc_guard_1',
      name: 'set_voice_listening_mode',
      arguments: { mode: 'narration_guard', reason: 'demo_recording' },
    });

    await waitForCondition(() => wireResults.length === 1, 1_500, 'set_voice_listening_mode result');
    const parsedToolRes = JSON.parse(String(wireResults[0]?.result ?? '{}')) as Record<string, unknown>;
    assert.equal(parsedToolRes.ok, true);
    assert.equal(parsedToolRes.mode, 'narration_guard');
    assert.equal(transport.listeningMode, 'narration_guard');

    const modeEvents = events.filter((e) => e.type === 'live.listening_mode');
    assert.equal(modeEvents.length, 1);
    assert.equal(modeEvents[0]?.mode, 'narration_guard');
    assert.equal(modeEvents[0]?.reason, 'demo_recording');

    // Same-turn confirmation is authorized because currentTurnHasToolCall === true
    activePeer!.sendJson({ event_type: 'output.audio.start', mime_type: 'audio/pcm;rate=24000' });
    activePeer!.sendJson({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_confirm',
      source: 'model',
    });
    activePeer!.sendJson({
      event_type: 'output.audio.append',
      data: Buffer.from([1, 2, 3, 4]).toString('base64'),
    });
    activePeer!.sendJson({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_confirm',
      delta: '好的，我先保持安静。',
    });
    activePeer!.sendJson({ event_type: 'output.transcript.stop', transcript_id: 'tr_confirm' });
    activePeer!.sendJson({ event_type: 'output.audio.stop' });

    await waitForCondition(
      () =>
        events.filter((e) => e.type === 'audio.output').length === 1 &&
        events.filter((e) => e.type === 'audio.transcript.output').length === 2,
      1_500,
      'narration_guard confirmation audio & transcript',
    );

    // 2. Unaddressed narration turn -> full audio.transcript.input preserved, model filler silently discarded
    const beforeAudioCount = events.filter((e) => e.type === 'audio.output').length;
    const beforeOutTrCount = events.filter((e) => e.type === 'audio.transcript.output').length;

    activePeer!.sendJson({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_user_narr_1',
      source: 'user',
    });
    activePeer!.sendJson({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_user_narr_1',
      delta: '大家看左边这个面板，这就是实时渲染效果。',
    });
    activePeer!.sendJson({ event_type: 'output.transcript.stop', transcript_id: 'tr_user_narr_1' });

    activePeer!.sendJson({ event_type: 'output.audio.start', mime_type: 'audio/pcm;rate=24000' });
    activePeer!.sendJson({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_filler_1',
      source: 'model',
    });
    activePeer!.sendJson({
      event_type: 'output.audio.append',
      data: Buffer.from([9, 9, 9, 9]).toString('base64'),
    });
    activePeer!.sendJson({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_filler_1',
      delta: '确实很不错呢！',
    });
    activePeer!.sendJson({ event_type: 'output.transcript.stop', transcript_id: 'tr_filler_1' });
    activePeer!.sendJson({ event_type: 'output.audio.stop' });

    await waitForCondition(
      () =>
        events.some(
          (e) =>
            e.type === 'audio.transcript.input' &&
            e.final &&
            e.text.includes('这就是实时渲染效果'),
        ),
      1_500,
      'narrated input transcript persisted',
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      events.filter((e) => e.type === 'audio.output').length,
      beforeAudioCount,
      'Unaddressed filler audio must NOT be emitted during narration_guard',
    );
    assert.equal(
      events.filter((e) => e.type === 'audio.transcript.output').length,
      beforeOutTrCount,
      'Unaddressed filler transcript must NOT be emitted during narration_guard',
    );

    // 3. Interim/Final race: model begins output BEFORE "Hi Zero" / "零号" arrives in interim transcript
    activePeer!.sendJson({ event_type: 'speech_start' });
    activePeer!.sendJson({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_user_race',
      source: 'user',
    });
    activePeer!.sendJson({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_user_race',
      delta: '帮我看一下',
    });

    // Model starts early before "零号" / "Hi Zero" finishes arriving -> held in buffer!
    const earlyFrameB64 = Buffer.from([7, 8, 9, 10]).toString('base64');
    activePeer!.sendJson({ event_type: 'output.audio.start', mime_type: 'audio/pcm;rate=24000' });
    activePeer!.sendJson({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_race_reply',
      source: 'model',
    });
    activePeer!.sendJson({ event_type: 'output.audio.append', data: earlyFrameB64 });
    activePeer!.sendJson({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_race_reply',
      delta: '好的，',
    });

    // Still held while not yet addressed
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(events.filter((e) => e.type === 'audio.output').length, beforeAudioCount);
    assert.equal((events.filter((e) => e.type === 'audio.transcript.output')).length, beforeOutTrCount);

    // Now interim delta contains "零号" -> immediately authorizes and flushes held buffer!
    activePeer!.sendJson({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_user_race',
      delta: ' 零号',
    });

    await waitForCondition(
      () => events.filter((e) => e.type === 'audio.output').length === beforeAudioCount + 1,
      1_500,
      'buffered audio flushed on interim Zero address',
    );
    const flushedDelta = events.find(
      (e) => e.type === 'audio.transcript.output' && e.queryId === 'tr_race_reply',
    );
    assert.ok(flushedDelta && flushedDelta.type === 'audio.transcript.output');
    assert.equal(flushedDelta.delta, '好的，');

    // Subsequent chunks in the same authorized turn stream immediately
    activePeer!.sendJson({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_race_reply',
      delta: '没问题。',
    });
    activePeer!.sendJson({ event_type: 'output.transcript.stop', transcript_id: 'tr_user_race' });
    activePeer!.sendJson({ event_type: 'output.transcript.stop', transcript_id: 'tr_race_reply' });
    activePeer!.sendJson({ event_type: 'output.audio.stop' });

    await waitForCondition(
      () =>
        events.some(
          (e) =>
            e.type === 'audio.transcript.output' &&
            e.queryId === 'tr_race_reply' &&
            e.delta === '没问题。',
        ),
      1_500,
      'subsequent authorized delta delivered',
    );

    // 4. Standby mode transition via set_voice_listening_mode
    activePeer!.sendJson({
      event_type: 'function_call',
      call_id: 'fc_standby_1',
      name: 'set_voice_listening_mode',
      arguments: { mode: 'standby', reason: 'user_said_rest' },
    });

    await waitForCondition(() => wireResults.length === 2, 1_500, 'standby mode tool result');
    assert.equal(transport.listeningMode, 'standby');
    const standbyEv = events.find(
      (e) => e.type === 'live.listening_mode' && e.mode === 'standby',
    );
    assert.ok(standbyEv);
    assert.equal(standbyEv.reason, 'user_said_rest');
  });

  it('interrupts and truncates contradictory action refusals via CONTRADICTORY_ACTION_REFUSAL_RE', async () => {
    assert.match('我无法直接打开浏览器。', CONTRADICTORY_ACTION_REFUSAL_RE);
    assert.match('我看不到你的屏幕内容', CONTRADICTORY_ACTION_REFUSAL_RE);
    assert.match("I can't change your wallpaper directly", CONTRADICTORY_ACTION_REFUSAL_RE);

    const transport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyRefusalGuardTest01',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));
    transport.attachWebRtcDataChannelBridge(() => true, { emitReady: false });

    transport.handleExternalUpstreamEvent({
      event_type: 'output.audio.start',
      mime_type: 'audio/pcm;rate=24000',
    });
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_refusal',
      source: 'model',
    });
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_refusal',
      delta: '抱歉，我无法',
    });
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_refusal',
      delta: '直接打开网页。',
    });

    // Subsequent audio/transcript chunks in the same contradictory refusal turn must be dropped
    const audioBeforeSuppressed = events.filter((e) => e.type === 'audio.output').length;
    transport.handleExternalUpstreamEvent({
      event_type: 'output.audio.append',
      data: Buffer.from([1, 2, 3, 4]).toString('base64'),
    });
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_refusal',
      delta: '请你手动点击吧。',
    });
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.stop',
      transcript_id: 'tr_refusal',
    });
    transport.handleExternalUpstreamEvent({ event_type: 'output.audio.stop' });

    assert.equal(
      events.filter((e) => e.type === 'audio.barge_in').length,
      1,
      'CONTRADICTORY_ACTION_REFUSAL_RE must trigger audio.barge_in to truncate contradictory refusal',
    );
    assert.equal(
      events.filter((e) => e.type === 'audio.output').length,
      audioBeforeSuppressed,
      'Suppressed refusal turn must not emit trailing audio frames',
    );
    assert.equal(
      events.some(
        (e) =>
          e.type === 'audio.transcript.output' &&
          e.delta.includes('请你手动点击吧'),
      ),
      false,
      'Suppressed refusal turn must not emit trailing transcript deltas',
    );

    // Next normal turn works normally after turn completion reset
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_next_ok',
      source: 'model',
    });
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_next_ok',
      delta: '好的，已经打开了。',
    });
    assert.ok(
      events.some(
        (e) =>
          e.type === 'audio.transcript.output' &&
          e.queryId === 'tr_next_ok' &&
          e.delta === '好的，已经打开了。',
      ),
    );
  });

  it('arms narration_guard via matchInstantListeningModeReflex, allows confirmation turn, deduplicates cloud call, and blocks next unaddressed turn', () => {
    // 1. Positive matches (Chinese + English)
    const zhEnter = matchInstantListeningModeReflex(
      '好的 Hi Zero，我正在录制一个演示视频，请不要在我说旁白的时候打断我',
      { currentMode: 'normal', final: false },
    );
    assert.equal(zhEnter?.mode, 'narration_guard');

    const enEnter = matchInstantListeningModeReflex(
      "Hi Zero, I'm recording a demo video, please don't interrupt while I narrate",
      { currentMode: 'normal', final: false },
    );
    assert.equal(enEnter?.mode, 'narration_guard');

    const zhExit = matchInstantListeningModeReflex('我录完了，恢复正常对话吧', {
      currentMode: 'narration_guard',
      final: true,
    });
    assert.equal(zhExit?.mode, 'normal');

    const zhStandby = matchInstantListeningModeReflex('Zero 先藏起来吧', {
      currentMode: 'normal',
      final: true,
    });
    assert.equal(zhStandby?.mode, 'standby');

    // 2. Non-matches: regular audience narration must NOT toggle mode
    assert.equal(
      matchInstantListeningModeReflex('大家好，今天我来演示一下桌面灵球', {
        currentMode: 'narration_guard',
        final: true,
      }),
      null,
    );
    assert.equal(
      matchInstantListeningModeReflex('录完了', {
        currentMode: 'narration_guard',
        final: false,
      }),
      null,
    );

    // 3. Transport idempotency + allowCurrentTurnResponse flow
    const transport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFastReflexGuardTest01',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));
    transport.attachWebRtcDataChannelBridge(() => true, { emitReady: false });

    // Local fast-reflex enters narration_guard while letting Zero's confirmation play
    transport.setVoiceListeningMode('narration_guard', 'local_fast_reflex', {
      allowCurrentTurnResponse: true,
    });
    // Duplicate cloud call with same mode must NOT emit a second live.listening_mode event
    transport.setVoiceListeningMode('narration_guard', 'cloud_late_tool_call');
    assert.equal(events.filter((e) => e.type === 'live.listening_mode').length, 1);

    // Confirmation plays aloud
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_confirm_reflex',
      source: 'model',
    });
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_confirm_reflex',
      delta: '明白，你说旁白时我绝不插嘴。',
    });
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.stop',
      transcript_id: 'tr_confirm_reflex',
    });
    assert.equal(
      events.some(
        (e) =>
          e.type === 'audio.transcript.output' &&
          e.queryId === 'tr_confirm_reflex' &&
          e.delta.includes('绝不插嘴'),
      ),
      true,
    );

    // Next unaddressed narration turn is silently blocked even if model emits audio + transcript
    const outBefore = events.filter((e) => e.type === 'audio.transcript.output').length;
    const pcmBefore = events.filter((e) => e.type === 'audio.output').length;

    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_user_unaddressed',
      source: 'user',
    });
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_user_unaddressed',
      delta: '大家看右下角这颗灵球，完全不申请录屏权限。',
    });
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.stop',
      transcript_id: 'tr_user_unaddressed',
    });
    transport.handleExternalUpstreamEvent({
      event_type: 'output.audio.append',
      data: Buffer.from([12, 34, 56, 78]).toString('base64'),
    });
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_unwanted_reply',
      source: 'model',
    });
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_unwanted_reply',
      delta: '是的，非常安全！',
    });
    transport.handleExternalUpstreamEvent({
      event_type: 'output.transcript.stop',
      transcript_id: 'tr_unwanted_reply',
    });

    assert.equal(events.filter((e) => e.type === 'audio.output').length, pcmBefore);
    assert.equal(events.filter((e) => e.type === 'audio.transcript.output').length, outBefore);
  });
});

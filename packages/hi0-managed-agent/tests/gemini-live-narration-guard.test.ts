import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { after, describe, it } from 'node:test';
import {
  GeminiLiveDuplexTransport,
  isExplicitlyAddressedToZero,
  LIVE_STAGE_TOOLS,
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
            // Ignore malformed frame
          }
        },
        () => netSocket.end(),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1beta`,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('Narration Guard & Voice Listening Mode', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  after(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('declares set_voice_listening_mode in LIVE_STAGE_TOOLS and system instruction within char budget', () => {
    assert.ok(
      LIVE_STAGE_TOOLS.some((t) => t.name === 'set_voice_listening_mode'),
      'LIVE_STAGE_TOOLS must declare set_voice_listening_mode',
    );
    assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /set_voice_listening_mode/);
    assert.ok(LIVE_VOICE_SYSTEM_INSTRUCTION.length < 1_200);
  });

  it('detects explicit address and exit-guard phrases without hyphenated false positives', () => {
    assert.equal(isExplicitlyAddressedToZero('Zero'), true);
    assert.equal(isExplicitlyAddressedToZero('Hi Zero, check this chart'), true);
    assert.equal(isExplicitlyAddressedToZero('零号，帮我打开浏览器'), true);
    assert.equal(isExplicitlyAddressedToZero('我录完了，恢复正常对话'), true);
    assert.equal(isExplicitlyAddressedToZero('退出旁白'), true);
    assert.equal(isExplicitlyAddressedToZero('停止免打扰'), true);

    assert.equal(isExplicitlyAddressedToZero('大家好，今天我来演示这个产品'), false);
    assert.equal(isExplicitlyAddressedToZero('这里可以看到延迟是 zero-shot 优化过的'), false);
    assert.equal(isExplicitlyAddressedToZero('   <hidden>  '), false);
  });

  it('matches deterministic local fast-reflex transitions for narration_guard, normal, and standby', () => {
    const enter = matchInstantListeningModeReflex('我要录演示了，说旁白的时候不要打断我', {
      currentMode: 'normal',
      final: false,
    });
    assert.equal(enter?.mode, 'narration_guard');

    // Exit and standby require finalized transcript
    assert.equal(
      matchInstantListeningModeReflex('录完了', { currentMode: 'narration_guard', final: false }),
      null,
    );
    assert.equal(
      matchInstantListeningModeReflex('录完了', { currentMode: 'narration_guard', final: true })
        ?.mode,
      'normal',
    );
    assert.equal(
      matchInstantListeningModeReflex('先藏起来吧', { currentMode: 'normal', final: true })?.mode,
      'standby',
    );
  });

  it('blocks background read-only tool calls from breaching narration_guard while allowing explicit address and direct text turns', async () => {
    const wireResults: Array<Record<string, unknown>> = [];
    let activePeer: MockWsPeer | null = null;

    const server = await startMockWsServer((peer, onJson) => {
      activePeer = peer;
      onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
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

    // 1. Enter narration_guard via tool call (entry confirmation turn allowed once)
    activePeer!.sendJson({
      event_type: 'function_call',
      call_id: 'fc_guard_enter',
      name: 'set_voice_listening_mode',
      arguments: { mode: 'narration_guard', reason: 'demo_recording' },
    });
    await waitForCondition(() => wireResults.length === 1, 1_500, 'set_voice_listening_mode result');
    assert.equal(transport.listeningMode, 'narration_guard');
    assert.equal(
      events.some((e) => e.type === 'live.listening_mode' && e.mode === 'narration_guard'),
      true,
    );

    activePeer!.sendJson({ event_type: 'output.audio.start', mime_type: 'audio/pcm;rate=24000' });
    activePeer!.sendJson({
      event_type: 'output.audio.append',
      data: Buffer.from([1, 2, 3, 4]).toString('base64'),
    });
    activePeer!.sendJson({ event_type: 'output.audio.stop' });
    activePeer!.sendJson({ event_type: 'turn_complete' });
    await waitForCondition(
      () => events.filter((e) => e.type === 'audio.output').length === 1,
      1_500,
      'entry confirmation audio',
    );

    // 2. CRITICAL REGRESSION CHECK: Unaddressed narration + background read-only tool call
    //    must NOT authorize downstream speech audio or transcripts!
    const audioCountBefore = events.filter((e) => e.type === 'audio.output').length;
    const modelTextCountBefore = events.filter((e) => e.type === 'audio.transcript.output').length;

    activePeer!.sendJson({ event_type: 'speech_start' });
    activePeer!.sendJson({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_u_narr',
      source: 'user',
    });
    activePeer!.sendJson({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_u_narr',
      text: '各位观众可以看到右上角的面板',
    });
    activePeer!.sendJson({ event_type: 'output.transcript.stop', transcript_id: 'tr_u_narr' });

    // Background read-only tool fires during unaddressed narration turn
    activePeer!.sendJson({
      event_type: 'function_call',
      call_id: 'fc_readonly_time',
      name: 'get_current_time',
      arguments: {},
    });
    await waitForCondition(() => wireResults.length === 2, 1_500, 'get_current_time result');
    assert.equal(
      transport.isTurnAuthorizedInNarrationGuard(),
      false,
      'read-only tool call must NEVER breach narration_guard mute gate',
    );

    // Upstream attempts to speak after the read-only tool call -> must stay suppressed & dropped
    activePeer!.sendJson({ event_type: 'output.audio.start', mime_type: 'audio/pcm;rate=24000' });
    activePeer!.sendJson({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_m_suppressed',
      source: 'model',
    });
    activePeer!.sendJson({
      event_type: 'output.audio.append',
      data: Buffer.from([9, 9, 9, 9]).toString('base64'),
    });
    activePeer!.sendJson({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_m_suppressed',
      delta: '现在是晚上十点',
    });
    activePeer!.sendJson({ event_type: 'output.transcript.stop', transcript_id: 'tr_m_suppressed' });
    activePeer!.sendJson({ event_type: 'output.audio.stop' });
    activePeer!.sendJson({ event_type: 'turn_complete' });
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(events.filter((e) => e.type === 'audio.output').length, audioCountBefore);
    assert.equal(
      events.filter((e) => e.type === 'audio.transcript.output').length,
      modelTextCountBefore,
    );

    // 3. Interim/final race: model audio arrives BEFORE user transcript reveals "零号" -> flushes cleanly
    activePeer!.sendJson({ event_type: 'speech_start' });
    activePeer!.sendJson({ event_type: 'output.audio.start', mime_type: 'audio/pcm;rate=24000' });
    activePeer!.sendJson({
      event_type: 'output.audio.append',
      data: Buffer.from([7, 7, 7, 7]).toString('base64'),
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(events.filter((e) => e.type === 'audio.output').length, audioCountBefore);

    activePeer!.sendJson({
      event_type: 'output.transcript.start',
      transcript_id: 'tr_u_addr',
      source: 'user',
    });
    activePeer!.sendJson({
      event_type: 'output.transcript.delta',
      transcript_id: 'tr_u_addr',
      text: '零号，帮我看下状态',
    });
    activePeer!.sendJson({ event_type: 'output.transcript.stop', transcript_id: 'tr_u_addr' });
    await waitForCondition(
      () => events.filter((e) => e.type === 'audio.output').length === audioCountBefore + 1,
      1_500,
      'addressed turn buffered audio flush',
    );
    assert.equal(transport.isTurnAuthorizedInNarrationGuard(), true);
    activePeer!.sendJson({ event_type: 'output.audio.stop' });
    activePeer!.sendJson({ event_type: 'turn_complete' });
    await new Promise((r) => setTimeout(r, 40));

    // 4. Explicit direct text input authorizes response during narration_guard
    assert.equal(transport.isTurnAuthorizedInNarrationGuard(), false);
    assert.equal(transport.sendUserTextTurn('Summarize this screen'), true);
    assert.equal(transport.isTurnAuthorizedInNarrationGuard(), true);
    activePeer!.sendJson({ event_type: 'output.audio.start', mime_type: 'audio/pcm;rate=24000' });
    activePeer!.sendJson({
      event_type: 'output.audio.append',
      data: Buffer.from([5, 5, 5, 5]).toString('base64'),
    });
    await waitForCondition(
      () => events.filter((e) => e.type === 'audio.output').length === audioCountBefore + 2,
      1_500,
      'direct text turn audio output',
    );
    activePeer!.sendJson({ event_type: 'output.audio.stop' });
    activePeer!.sendJson({ event_type: 'turn_complete' });

    // 5. Transition to standby emits live.listening_mode
    transport.setVoiceListeningMode('standby', 'user_said_rest');
    assert.equal(transport.listeningMode, 'standby');
    assert.ok(
      events.some(
        (e) =>
          e.type === 'live.listening_mode' &&
          e.mode === 'standby' &&
          e.reason === 'user_said_rest',
      ),
    );
  });
});

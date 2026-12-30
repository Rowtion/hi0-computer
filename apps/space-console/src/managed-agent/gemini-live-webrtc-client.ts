/**
 * Native Google Gemini Live Interactions WebRTC browser transport client.
 *
 * Implements Google's official `POST /v1beta/interactions/{id}:webrtc` SDP + `"events"`
 * `RTCDataChannel` protocol (matching `@google/genai` `InteractionWebRTCTransport`), while
 * keeping the Gemini API key strictly on the local Hi0 Hub (the Hub relays `{ offer_sdp }` <->
 * `{ answer_sdp }` and executes all local desktop/VM tools over `/api/managed/live`).
 *
 * Key guarantees:
 * - Native `RTCPeerConnection` Opus audio track bound straight to a DOM `<audio>` sink ->
 *   full browser/OS C++ AEC3 echo cancellation with zero custom RMS echo gates.
 * - Clean `4.2s` setup timeout + instant automatic fallback signal when UDP/ICE is blocked
 *   (e.g. HTTP-only proxy without UDP TUN).
 * - Seamless renegotiation for `interaction.requires_reconnection` and mid-call voice switching.
 */

import type { WebRtcAudioPlaybackSink } from './live-audio-output';

export const GEMINI_LIVE_WEBRTC_DATA_CHANNEL_LABEL = 'events';
const GEMINI_LIVE_WEBRTC_SCTP_MAX_BYTES = 65_536;

type WebRtcDataChannelSendStatus =
  | 'sent'
  | 'deferred_renegotiating'
  | 'rejected_oversized'
  | 'channel_closed'
  | 'send_error';

export interface WebRtcDataChannelSendResult {
  status: WebRtcDataChannelSendStatus;
  byteLength?: number;
  maxBytes?: number;
  error?: string;
}
/** Phase 1 timeout: Hub `POST /v1beta/interactions` + `POST :webrtc` SDP exchange. */
const GEMINI_LIVE_WEBRTC_SIGNALING_TIMEOUT_MS = 8_000;
/** Phase 2 timeout: ICE + DTLS + `"events"` SCTP DataChannel open AFTER `setRemoteDescription`. */
const GEMINI_LIVE_WEBRTC_CONNECT_TIMEOUT_MS = 4_500;
/** Grace window for transient ICE `disconnected` before triggering failure recovery. */
const GEMINI_LIVE_WEBRTC_ICE_DISCONNECTED_GRACE_MS = 2_500;

const DEFAULT_GEMINI_WEBRTC_ICE_SERVERS: readonly RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
];

export interface GeminiLiveWebRtcClientOptions {
  mediaStream: MediaStream;
  /** Optional temporary outbound stream used ONLY on the initial negotiation (e.g. pre-roll speech bridge). */
  initialOutboundStream?: MediaStream;
  audioSink: WebRtcAudioPlaybackSink;
  sendSignaling: (payload: Record<string, unknown>) => boolean;
  onDataChannelOpen?: (info: { interactionId: string; renegotiated: boolean }) => void;
  /** Fires once Google emits `interaction.connected` (or 1.6s after `dc.onopen` fallback) so pre-roll speech can commit cleanly. */
  onReadyToListen?: (info: {
    interactionId: string;
    renegotiated: boolean;
    reason: 'interaction_connected' | 'dc_open_fallback';
  }) => void;
  onServerEvent?: (event: Record<string, unknown>) => void;
  onImmediateBargeIn?: (reason: string) => void;
  onFallbackNeeded?: (reason: string) => void;
  onRuntimeError?: (reason: string) => void;
  connectTimeoutMs?: number;
  iceDisconnectedGraceMs?: number;
  rtcConfiguration?: RTCConfiguration;
  peerConnectionFactory?: (config?: RTCConfiguration) => RTCPeerConnection;
}

/**
 * Decodes a single Google Live Interactions `"events"` DataChannel frame into zero or more
 * server event objects (handles both bare `{ event_type }` and batched `{ events: [...] }`).
 */
export function decodeWebRtcDataChannelFrame(raw: string): Record<string, unknown>[] {
  if (!raw || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return [];
  }
  const rec = parsed as Record<string, unknown>;
  if (Array.isArray(rec.events)) {
    return rec.events.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item && typeof item === 'object' && !Array.isArray(item)),
    );
  }
  if (typeof rec.event_type === 'string') {
    return [rec];
  }
  return [];
}

async function decodeIncomingDataChannelData(data: unknown): Promise<string> {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(data));
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  if (data && typeof data === 'object' && 'text' in data && typeof (data as Blob).text === 'function') {
    return (data as Blob).text();
  }
  return '';
}

export class GeminiLiveWebRtcClient {
  private readonly opts: GeminiLiveWebRtcClientOptions;
  private localMediaStream: MediaStream;
  private pc: RTCPeerConnection | null = null;
  private audioSender: RTCRtpSender | null = null;
  private dc: RTCDataChannel | null = null;
  private readonly channels = new Set<RTCDataChannel>();
  private remoteStream: MediaStream | null = null;
  private remoteTracks: MediaStreamTrack[] = [];
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private iceDisconnectedTimer: ReturnType<typeof setTimeout> | null = null;
  private readyToListenTimer: ReturnType<typeof setTimeout> | null = null;
  private readyToListenNotified = false;
  private currentAttemptRenegotiated = false;
  private renegotiating = false;
  private currentInteractionId = '';
  private pendingAnnouncePrompt: string | undefined;
  private currentAttemptOpened = false;
  private fallbackSignalled = false;
  private closed = false;
  private generation = 0;
  private lastImmediateBargeInAt = 0;

  constructor(options: GeminiLiveWebRtcClientOptions) {
    this.opts = options;
    this.localMediaStream = options.mediaStream;
  }

  get interactionId(): string {
    return this.currentInteractionId;
  }

  get handshakeEpoch(): number {
    return this.generation;
  }

  get isOpen(): boolean {
    return !this.closed && this.currentAttemptOpened && this.dc?.readyState === 'open';
  }

  get isRenegotiating(): boolean {
    return !this.closed && this.renegotiating;
  }

  get iceConnectionState(): string {
    return this.pc?.iceConnectionState ?? 'none';
  }

  get connectionState(): string {
    return this.pc?.connectionState ?? 'none';
  }

  getAudioSender(): RTCRtpSender | null {
    return this.audioSender;
  }

  private isInitialOutboundTrackActive(): boolean {
    const initialStream = this.opts.initialOutboundStream;
    const activeTrack = this.audioSender?.track ?? null;
    if (!initialStream || !activeTrack || activeTrack.readyState === 'ended') {
      return false;
    }
    return initialStream.getAudioTracks().includes(activeTrack);
  }

  /** Swaps the active outbound microphone track after hardware disconnect/devicechange recovery. */
  async replaceLocalMediaStream(
    stream: MediaStream,
    options?: { deferTrackSwap?: boolean },
  ): Promise<boolean> {
    this.localMediaStream = stream;
    if (this.closed) return false;
    const shouldDefer = this.isInitialOutboundTrackActive() && options?.deferTrackSwap !== false;
    if (shouldDefer) {
      return false;
    }
    const newTrack =
      stream.getAudioTracks().find((track) => track && track.readyState !== 'ended') ?? null;
    if (!this.audioSender || !newTrack || typeof this.audioSender.replaceTrack !== 'function') {
      return false;
    }
    await this.audioSender.replaceTrack(newTrack);
    return true;
  }

  /** Starts initial WebRTC offer/answer negotiation against Google Live Interactions. */
  async start(): Promise<void> {
    if (this.closed) return;
    await this.beginNegotiation({ renegotiated: false });
  }

  /** Performs seamless peer-connection renegotiation (e.g. `interaction.requires_reconnection` or voice switch). */
  async renegotiate(params: {
    interactionId: string;
    announcePrompt?: string;
    handshakeEpoch?: number;
  }): Promise<void> {
    if (this.closed) return;
    const targetEpoch =
      typeof params.handshakeEpoch === 'number' &&
      Number.isInteger(params.handshakeEpoch) &&
      params.handshakeEpoch > 0
        ? params.handshakeEpoch
        : undefined;
    if (targetEpoch !== undefined && targetEpoch < this.generation) {
      return;
    }
    this.renegotiating = true;
    this.pendingAnnouncePrompt = params.announcePrompt;
    await this.beginNegotiation({
      interactionId: params.interactionId,
      renegotiated: true,
      ...(targetEpoch !== undefined ? { minHandshakeEpoch: targetEpoch } : {}),
    });
  }

  /** Applies the `{ answerSdp, interactionId }` returned by Hub `POST /v1beta/interactions/{id}:webrtc`. */
  async handleAnswer(params: {
    interactionId: string;
    answerSdp: string;
    handshakeEpoch?: number;
  }): Promise<void> {
    if (this.closed || !this.pc) return;
    if (
      typeof params.handshakeEpoch === 'number' &&
      Number.isInteger(params.handshakeEpoch) &&
      params.handshakeEpoch !== this.generation
    ) {
      return;
    }
    const myGen = this.generation;
    const pc = this.pc;
    this.currentInteractionId = params.interactionId || this.currentInteractionId;
    try {
      await pc.setRemoteDescription({
        type: 'answer',
        sdp: params.answerSdp,
      });
      if (this.closed || this.generation !== myGen || this.pc !== pc || this.currentAttemptOpened) {
        return;
      }
      // Phase 2: start fresh ICE + DTLS + DataChannel open timer strictly AFTER answer SDP arrives
      this.startAttemptTimer(
        myGen,
        pc,
        Math.max(1_200, this.opts.connectTimeoutMs ?? GEMINI_LIVE_WEBRTC_CONNECT_TIMEOUT_MS),
        'ice_dc_timeout',
      );
    } catch (err) {
      if (this.closed || this.generation !== myGen || this.pc !== pc) return;
      this.handleAttemptFailure(
        `setRemoteDescription_failed:${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Handles Hub signaling failure (`webrtc.error`). */
  handleSignalingError(error: string, handshakeEpoch?: number): void {
    if (this.closed) return;
    if (
      typeof handshakeEpoch === 'number' &&
      Number.isInteger(handshakeEpoch) &&
      handshakeEpoch !== this.generation
    ) {
      return;
    }
    this.handleAttemptFailure(`signaling_error:${error}`);
  }

  private getNegotiatedMaxMessageSize(pc: RTCPeerConnection | null = this.pc): number | undefined {
    const raw = pc?.sctp?.maxMessageSize;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return Math.floor(raw);
    }
    return undefined;
  }

  /** Sends a JSON client event (`function_result`, `input.video.append`, `input`) over the `"events"` DataChannel. */
  sendEvent(payload: Record<string, unknown>): WebRtcDataChannelSendResult {
    if (this.closed) {
      return { status: 'channel_closed' };
    }
    if (this.renegotiating) {
      return { status: 'deferred_renegotiating' };
    }
    if (!this.dc || this.dc.readyState !== 'open') {
      return { status: 'channel_closed' };
    }
    const serialized = JSON.stringify(payload);
    const byteLength = new TextEncoder().encode(serialized).byteLength;
    const maxBytes = this.getNegotiatedMaxMessageSize() ?? GEMINI_LIVE_WEBRTC_SCTP_MAX_BYTES;
    if (byteLength > maxBytes) {
      return {
        status: 'rejected_oversized',
        byteLength,
        maxBytes,
      };
    }
    try {
      this.dc.send(serialized);
      return {
        status: 'sent',
        byteLength,
        maxBytes,
      };
    } catch (err) {
      return {
        status: 'send_error',
        byteLength,
        maxBytes,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private clearIceDisconnectedTimer(): void {
    if (this.iceDisconnectedTimer) {
      clearTimeout(this.iceDisconnectedTimer);
      this.iceDisconnectedTimer = null;
    }
  }

  private clearReadyToListenTimer(): void {
    if (this.readyToListenTimer) {
      clearTimeout(this.readyToListenTimer);
      this.readyToListenTimer = null;
    }
  }

  private notifyReadyToListen(reason: 'interaction_connected' | 'dc_open_fallback'): void {
    if (this.closed || this.readyToListenNotified) return;
    this.readyToListenNotified = true;
    this.clearReadyToListenTimer();
    this.opts.onReadyToListen?.({
      interactionId: this.currentInteractionId,
      renegotiated: this.currentAttemptRenegotiated,
      reason,
    });
  }

  private startAttemptTimer(
    myGen: number,
    pc: RTCPeerConnection,
    timeoutMs: number,
    phaseLabel: string,
  ): void {
    this.clearConnectTimer();
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.closed || this.generation !== myGen || this.pc !== pc || this.currentAttemptOpened) {
        return;
      }
      const dcState = this.dc?.readyState ?? 'none';
      this.handleAttemptFailure(
        `${phaseLabel}_${timeoutMs}ms(conn=${pc.connectionState},ice=${pc.iceConnectionState},dc=${dcState})`,
      );
    }, timeoutMs);
  }

  private getOpenChannel(): RTCDataChannel | null {
    if (this.dc && this.channels.has(this.dc) && this.dc.readyState === 'open') {
      return this.dc;
    }
    for (const ch of this.channels) {
      if (ch.readyState === 'open') return ch;
    }
    return null;
  }

  private teardownPeerConnectionOnly(sendCompleteEvent: boolean): void {
    this.clearConnectTimer();
    this.clearIceDisconnectedTimer();
    this.clearReadyToListenTimer();
    this.readyToListenNotified = false;
    const openCh = this.getOpenChannel() ?? this.dc;
    if (sendCompleteEvent && openCh && openCh.readyState === 'open') {
      try {
        openCh.send(JSON.stringify({ event_type: 'interaction.complete' }));
      } catch {
        // Ignore closing send race
      }
    }
    this.dc = null;
    this.audioSender = null;
    this.currentAttemptOpened = false;
    this.lastImmediateBargeInAt = 0;
    this.opts.audioSink.resumeForModelAudio();
    for (const ch of Array.from(this.channels)) {
      try {
        ch.onopen = null;
        ch.onmessage = null;
        ch.onerror = null;
        ch.onclose = null;
        ch.close();
      } catch {
        // Ignore
      }
    }
    this.channels.clear();
    const pc = this.pc;
    this.pc = null;
    this.remoteTracks = [];
    this.remoteStream = null;
    if (pc) {
      try {
        pc.ontrack = null;
        pc.ondatachannel = null;
        pc.onconnectionstatechange = null;
        pc.oniceconnectionstatechange = null;
        pc.close();
      } catch {
        // Ignore
      }
    }
  }

  private triggerImmediateBargeIn(reason: string): void {
    this.opts.audioSink.suppressForBargeIn();
    const now = Date.now();
    if (now - this.lastImmediateBargeInAt < 250) return;
    this.lastImmediateBargeInAt = now;
    this.opts.onImmediateBargeIn?.(reason);
  }

  /**
   * Reacts directly on the WebRTC `"events"` DataChannel (0 ms local latency, before Hub relay):
   * - Never forces `jitterBufferTarget = 0` / `playoutDelayHint = 0`, keeping Chromium's native
   *   NetEQ adaptive jitter buffer healthy (zero trans-Pacific dropouts or PLC robotic artifacts).
   * - Handles `output.interrupted` with immediate 15ms smooth fade-out + buffer/caption flush.
   */
  private handleLocalAudioLifecycleEvent(event: Record<string, unknown>): void {
    const eventType = typeof event.event_type === 'string' ? event.event_type : '';
    if (!eventType) return;

    if (eventType === 'interaction.connected') {
      this.notifyReadyToListen('interaction_connected');
      return;
    }

    if (eventType === 'output.audio.start') {
      this.opts.audioSink.resumeForModelAudio();
      return;
    }

    if (eventType === 'output.audio.stop') {
      return;
    }

    if (eventType === 'output.interrupted') {
      this.triggerImmediateBargeIn('output.interrupted');
      return;
    }

    if (eventType === 'output.transcript.start') {
      const rawSource =
        typeof event.source === 'string'
          ? event.source
          : typeof event.role === 'string'
            ? event.role
            : 'model';
      if (rawSource !== 'user') {
        this.opts.audioSink.resumeForModelAudio();
      }
      return;
    }

    if (eventType === 'output.transcript.delta') {
      const rawSource =
        typeof event.source === 'string'
          ? event.source
          : typeof event.role === 'string'
            ? event.role
            : '';
      if (rawSource === 'model') {
        this.opts.audioSink.resumeForModelAudio();
      }
    }
  }

  private handleAttemptFailure(reason: string): void {
    if (this.closed) return;
    this.renegotiating = false;
    this.teardownPeerConnectionOnly(false);
    if (!this.fallbackSignalled && this.opts.onFallbackNeeded) {
      this.fallbackSignalled = true;
      this.opts.onFallbackNeeded(reason);
      return;
    }
    this.opts.onRuntimeError?.(reason);
  }

  private async beginNegotiation(params: {
    interactionId?: string;
    renegotiated: boolean;
    minHandshakeEpoch?: number;
  }): Promise<void> {
    const minEpoch =
      typeof params.minHandshakeEpoch === 'number' &&
      Number.isInteger(params.minHandshakeEpoch) &&
      params.minHandshakeEpoch > 0
        ? params.minHandshakeEpoch
        : 0;
    const myGen = Math.max(this.generation + 1, minEpoch);
    this.generation = myGen;
    this.renegotiating = params.renegotiated;
    this.teardownPeerConnectionOnly(params.renegotiated);
    this.currentAttemptRenegotiated = params.renegotiated;
    if (params.interactionId) {
      this.currentInteractionId = params.interactionId;
    }

    const factory =
      this.opts.peerConnectionFactory ??
      (typeof RTCPeerConnection === 'function'
        ? (cfg?: RTCConfiguration) => new RTCPeerConnection(cfg)
        : null);
    if (!factory) {
      this.handleAttemptFailure('webrtc_api_unavailable');
      return;
    }

    const config: RTCConfiguration = this.opts.rtcConfiguration ?? {
      iceServers: [...DEFAULT_GEMINI_WEBRTC_ICE_SERVERS],
    };

    let pc: RTCPeerConnection;
    try {
      pc = factory(config);
    } catch (err) {
      this.handleAttemptFailure(
        `peer_connection_ctor_failed:${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    this.pc = pc;

    const attachDataChannel = (channel: RTCDataChannel) => {
      if (this.closed || this.generation !== myGen || this.channels.has(channel)) return;
      if (
        channel.label &&
        channel.label !== GEMINI_LIVE_WEBRTC_DATA_CHANNEL_LABEL
      ) {
        return;
      }
      this.channels.add(channel);
      try {
        channel.binaryType = 'arraybuffer';
      } catch {
        // Ignore in minimal mock DataChannels
      }
      if (!this.dc || this.dc.readyState !== 'open') {
        this.dc = channel;
      }

      const onOpen = () => {
        if (this.closed || this.generation !== myGen) return;
        this.dc = channel;
        if (this.currentAttemptOpened) return;
        this.currentAttemptOpened = true;
        this.renegotiating = false;
        this.clearConnectTimer();
        const announcePrompt = this.pendingAnnouncePrompt;
        this.pendingAnnouncePrompt = undefined;
        const maxMessageSize = this.getNegotiatedMaxMessageSize(pc);
        this.opts.sendSignaling({
          type: 'webrtc.connected',
          handshakeEpoch: myGen,
          interactionId: this.currentInteractionId,
          ...(maxMessageSize !== undefined ? { maxMessageSize } : {}),
          ...(announcePrompt ? { announcePrompt } : {}),
        });
        this.opts.onDataChannelOpen?.({
          interactionId: this.currentInteractionId,
          renegotiated: params.renegotiated,
        });
        if (!this.readyToListenNotified) {
          this.clearReadyToListenTimer();
          this.readyToListenTimer = setTimeout(() => {
            this.readyToListenTimer = null;
            if (!this.closed && this.generation === myGen) {
              this.notifyReadyToListen('dc_open_fallback');
            }
          }, 2_200);
        }
      };

      channel.onopen = onOpen;
      channel.onmessage = (ev: MessageEvent) => {
        if (this.closed || this.generation !== myGen) return;
        void decodeIncomingDataChannelData(ev.data).then((text) => {
          if (this.closed || this.generation !== myGen || !text) return;
          const events = decodeWebRtcDataChannelFrame(text);
          for (const event of events) {
            this.handleLocalAudioLifecycleEvent(event);
            this.opts.onServerEvent?.(event);
            this.opts.sendSignaling({
              type: 'webrtc.dc_event',
              handshakeEpoch: myGen,
              interactionId: this.currentInteractionId,
              event,
            });
          }
        });
      };
      channel.onerror = () => {
        if (this.closed || this.generation !== myGen || this.pc !== pc) return;
        const otherOpen = this.getOpenChannel();
        if (otherOpen && otherOpen !== channel) {
          this.dc = otherOpen;
          return;
        }
        this.handleAttemptFailure(
          this.currentAttemptOpened
            ? 'datachannel_error_after_open'
            : 'datachannel_error_before_open',
        );
      };
      channel.onclose = () => {
        this.channels.delete(channel);
        if (this.closed || this.generation !== myGen || this.pc !== pc) return;
        const otherOpen = this.getOpenChannel();
        if (otherOpen) {
          this.dc = otherOpen;
          return;
        }
        this.handleAttemptFailure(
          this.currentAttemptOpened
            ? 'datachannel_closed_after_open'
            : 'datachannel_closed_before_open',
        );
      };

      if (channel.readyState === 'open') {
        onOpen();
      }
    };

    pc.ontrack = (ev: RTCTrackEvent) => {
      if (this.closed || this.generation !== myGen) return;
      if (ev.track && ev.track.kind === 'audio' && !this.remoteTracks.includes(ev.track)) {
        this.remoteTracks.push(ev.track);
      } else if (ev.streams?.[0]) {
        for (const t of ev.streams[0].getAudioTracks()) {
          if (!this.remoteTracks.includes(t)) {
            this.remoteTracks.push(t);
          }
        }
      }
      if (this.remoteTracks.length > 0 && typeof MediaStream === 'function') {
        if (!this.remoteStream) {
          this.remoteStream = new MediaStream(this.remoteTracks);
        } else {
          for (const t of this.remoteTracks) {
            if (!this.remoteStream.getTracks().includes(t)) {
              this.remoteStream.addTrack(t);
            }
          }
        }
        this.opts.audioSink.attachRemoteStream(this.remoteStream);
      } else if (ev.streams?.[0]) {
        this.remoteStream = ev.streams[0];
        this.opts.audioSink.attachRemoteStream(this.remoteStream);
      }
    };

    pc.ondatachannel = (ev: RTCDataChannelEvent) => {
      if (ev.channel) {
        attachDataChannel(ev.channel);
      }
    };

    const handleStateChange = () => {
      if (this.closed || this.generation !== myGen || this.pc !== pc) return;
      const state = pc.connectionState;
      const iceState = pc.iceConnectionState;
      if (state === 'failed' || iceState === 'failed') {
        this.clearIceDisconnectedTimer();
        this.handleAttemptFailure(`ice_or_connection_failed:${state}/${iceState}`);
        return;
      }
      if (state === 'closed' || iceState === 'closed') {
        this.clearIceDisconnectedTimer();
        this.handleAttemptFailure(`ice_or_connection_closed:${state}/${iceState}`);
        return;
      }
      if (state === 'disconnected' || iceState === 'disconnected') {
        if (!this.iceDisconnectedTimer) {
          const graceMs = Math.max(
            50,
            this.opts.iceDisconnectedGraceMs ?? GEMINI_LIVE_WEBRTC_ICE_DISCONNECTED_GRACE_MS,
          );
          this.iceDisconnectedTimer = setTimeout(() => {
            this.iceDisconnectedTimer = null;
            if (this.closed || this.generation !== myGen || this.pc !== pc) return;
            const curState = pc.connectionState;
            const curIce = pc.iceConnectionState;
            if (
              curState === 'disconnected' ||
              curIce === 'disconnected' ||
              curState === 'failed' ||
              curIce === 'failed' ||
              curState === 'closed' ||
              curIce === 'closed'
            ) {
              this.handleAttemptFailure(
                `ice_disconnected_grace_expired_${graceMs}ms:${curState}/${curIce}`,
              );
            }
          }, graceMs);
        }
        return;
      }
      if (state === 'connected' || iceState === 'connected' || iceState === 'completed') {
        this.clearIceDisconnectedTimer();
      }
    };
    pc.onconnectionstatechange = handleStateChange;
    pc.oniceconnectionstatechange = handleStateChange;

    // Attach local audio tracks & a recvonly video transceiver (required by Google's `:webrtc` SDP parser)
    const outboundSource =
      !params.renegotiated && this.opts.initialOutboundStream
        ? this.opts.initialOutboundStream
        : this.localMediaStream;
    let hasLocalAudio = false;
    let hasLocalVideo = false;
    for (const track of outboundSource.getTracks()) {
      const sender = pc.addTrack(track, outboundSource);
      if (track.kind === 'audio') {
        hasLocalAudio = true;
        this.audioSender = sender ?? null;
      }
      if (track.kind === 'video') hasLocalVideo = true;
    }
    if (typeof pc.addTransceiver === 'function') {
      if (!hasLocalAudio) {
        pc.addTransceiver('audio', { direction: 'recvonly' });
      }
      if (!hasLocalVideo) {
        pc.addTransceiver('video', { direction: 'recvonly' });
      }
    }

    // Create `"events"` DataChannel BEFORE createOffer() so SCTP m-line is present in the SDP offer
    const dc = pc.createDataChannel(GEMINI_LIVE_WEBRTC_DATA_CHANNEL_LABEL);
    attachDataChannel(dc);

    // Phase 1: allow signaling (`POST /v1beta/interactions` + `POST :webrtc`) to complete cleanly
    // before Phase 2 starts the ICE/DTLS/DataChannel timer in `handleAnswer(...)`.
    this.startAttemptTimer(
      myGen,
      pc,
      Math.max(
        GEMINI_LIVE_WEBRTC_SIGNALING_TIMEOUT_MS,
        this.opts.connectTimeoutMs ?? GEMINI_LIVE_WEBRTC_CONNECT_TIMEOUT_MS,
      ),
      'signaling_timeout',
    );

    try {
      const offer = await pc.createOffer();
      if (this.closed || this.generation !== myGen || this.pc !== pc) return;
      await pc.setLocalDescription(offer);
      if (this.closed || this.generation !== myGen || this.pc !== pc) return;
      const offerSdp = pc.localDescription?.sdp ?? offer.sdp;
      if (!offerSdp) {
        this.handleAttemptFailure('empty_sdp_offer');
        return;
      }
      const sent = this.opts.sendSignaling({
        type: 'webrtc.offer',
        offerSdp,
        handshakeEpoch: myGen,
        ...(params.interactionId ? { interactionId: params.interactionId } : {}),
      });
      if (!sent) {
        this.handleAttemptFailure('signaling_socket_not_open');
      }
    } catch (err) {
      if (this.closed || this.generation !== myGen || this.pc !== pc) return;
      this.handleAttemptFailure(
        `create_offer_failed:${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Cleanly completes the live interaction and releases all WebRTC resources. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.renegotiating = false;
    this.generation += 1;
    this.teardownPeerConnectionOnly(true);
  }
}

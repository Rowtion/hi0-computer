import { WebSocket, type RawData } from 'ws';

const MAX_CLIENT_BUFFERED_BYTES = 64 * 1024;
const INITIAL_RECONNECT_DELAY_MS = 400;
const MAX_RECONNECT_DELAY_MS = 4000;
const DEFAULT_UPSTREAM_HANDSHAKE_TIMEOUT_MS = 5_000;
const HI0_AUDIO_HEADER_BYTES = 16;
const HI0_AUDIO_MAGIC_0 = 0x48; // 'H'
const HI0_AUDIO_MAGIC_1 = 0x49; // 'I'
const HI0_AUDIO_MAGIC_2 = 0x30; // '0'
const HI0_AUDIO_MAGIC_3 = 0x41; // 'A'
const HI0_AUDIO_VERSION = 1;
const HI0_AUDIO_FLAG_SILENCE = 0x01;

function isSilenceAudioFrame(data: RawData): boolean {
  const buf = Buffer.isBuffer(data)
    ? data
    : Array.isArray(data)
      ? Buffer.concat(data)
      : Buffer.from(data);
  if (buf.byteLength < HI0_AUDIO_HEADER_BYTES) return false;
  if (
    buf[0] !== HI0_AUDIO_MAGIC_0 ||
    buf[1] !== HI0_AUDIO_MAGIC_1 ||
    buf[2] !== HI0_AUDIO_MAGIC_2 ||
    buf[3] !== HI0_AUDIO_MAGIC_3 ||
    buf[4] !== HI0_AUDIO_VERSION
  ) {
    return false;
  }
  return (buf[7]! & HI0_AUDIO_FLAG_SILENCE) !== 0;
}

interface AudioMuxOptions {
  upstreamWsUrl: string;
  handshakeTimeoutMs?: number;
  authHeaders?: Record<string, string>;
  getAuthHeaders?: () => Record<string, string>;
}

/**
 * Lazy-connecting fanout multiplexer for guest desktop Opus audio (`/ws/audio`).
 *
 * Connects to the guest `audio_streamer.py` WebSocket ONLY while at least one
 * browser viewer is connected, and closes the upstream connection immediately
 * when the last viewer disconnects so the guest container stops active Opus
 * encoding when idle.
 */
export class AudioMux {
  private upstreamWsUrl: string;
  private readonly handshakeTimeoutMs: number;
  private readonly authHeaders?: Record<string, string>;
  private readonly getAuthHeaders?: () => Record<string, string>;
  private readonly viewers = new Set<WebSocket>();
  private upstream: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
  private lastConfigText: string | null = null;
  private inSilence = false;
  private closed = false;

  constructor(options: AudioMuxOptions) {
    this.upstreamWsUrl = options.upstreamWsUrl;
    this.handshakeTimeoutMs =
      typeof options.handshakeTimeoutMs === 'number' &&
      Number.isFinite(options.handshakeTimeoutMs) &&
      options.handshakeTimeoutMs > 0
        ? Math.round(options.handshakeTimeoutMs)
        : DEFAULT_UPSTREAM_HANDSHAKE_TIMEOUT_MS;
    this.authHeaders = options.authHeaders;
    this.getAuthHeaders = options.getAuthHeaders;
  }

  get viewerCount(): number {
    return this.viewers.size;
  }

  get hasUpstreamConnection(): boolean {
    return this.upstream !== null && this.upstream.readyState !== WebSocket.CLOSED;
  }

  setUpstreamWsUrl(url: string): void {
    if (!url || url === this.upstreamWsUrl) return;
    this.upstreamWsUrl = url;
    this.refreshUpstream();
  }

  refreshUpstream(): void {
    this.disconnectUpstream();
    if (this.viewers.size > 0 && !this.closed) {
      this.connectUpstream();
    }
  }

  attachViewer(ws: WebSocket): void {
    if (this.closed) {
      ws.close(1001, 'Audio service shutting down');
      return;
    }
    this.viewers.add(ws);
    if (this.lastConfigText && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(this.lastConfigText);
      } catch {
        // Ignore transient send error; close handler will clean up
      }
    }

    const detach = () => {
      this.viewers.delete(ws);
      if (this.viewers.size === 0) {
        this.disconnectUpstream();
      }
    };

    ws.on('close', detach);
    ws.on('error', detach);

    if (!this.upstream && !this.reconnectTimer) {
      this.connectUpstream();
    }
  }

  private resolveAuthHeaders(): Record<string, string> | undefined {
    const merged: Record<string, string> = {};
    if (this.authHeaders) {
      for (const [k, v] of Object.entries(this.authHeaders)) {
        if (k && v) merged[k] = v;
      }
    }
    if (this.getAuthHeaders) {
      for (const [k, v] of Object.entries(this.getAuthHeaders() ?? {})) {
        if (k && v) merged[k] = v;
      }
    }
    return Object.keys(merged).length > 0 ? merged : undefined;
  }

  private connectUpstream(): void {
    if (this.closed || this.viewers.size === 0 || this.upstream) {
      return;
    }
    this.clearReconnectTimer();

    const headers = this.resolveAuthHeaders();
    let upstream: WebSocket;
    try {
      upstream = new WebSocket(this.upstreamWsUrl, {
        handshakeTimeout: this.handshakeTimeoutMs,
        ...(headers ? { headers } : {}),
      });
    } catch {
      this.scheduleReconnect();
      return;
    }

    upstream.binaryType = 'nodebuffer';
    this.upstream = upstream;

    upstream.on('open', () => {
      if (this.upstream !== upstream) return;
      this.reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
      this.inSilence = false;
    });

    upstream.on('message', (data, isBinary) => {
      if (this.upstream !== upstream || this.closed) return;
      if (!isBinary) {
        const text = typeof data === 'string' ? data : data.toString('utf8');
        this.lastConfigText = text;
        for (const viewer of this.viewers) {
          if (viewer.readyState === WebSocket.OPEN) {
            try {
              viewer.send(text);
            } catch {
              // Viewer close/error handler cleans up
            }
          }
        }
        return;
      }

      if (isSilenceAudioFrame(data)) {
        if (this.inSilence) {
          return;
        }
        this.inSilence = true;
      } else {
        this.inSilence = false;
      }

      for (const viewer of this.viewers) {
        if (viewer.readyState !== WebSocket.OPEN) continue;
        // Drop frames for congested clients rather than accumulating latency
        if (viewer.bufferedAmount > MAX_CLIENT_BUFFERED_BYTES) continue;
        try {
          viewer.send(data, { binary: true });
        } catch {
          // Viewer close/error handler cleans up
        }
      }
    });

    const onUpstreamDown = () => {
      if (this.upstream !== upstream) return;
      this.upstream = null;
      this.inSilence = false;
      this.lastConfigText = null;
      if (!this.closed && this.viewers.size > 0) {
        this.scheduleReconnect();
      }
    };

    upstream.on('close', onUpstreamDown);
    upstream.on('error', () => {
      // Followed by close event; ensure socket is torn down cleanly
      if (upstream.readyState === WebSocket.CONNECTING || upstream.readyState === WebSocket.OPEN) {
        try {
          upstream.terminate();
        } catch {
          // Ignore
        }
      }
    });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.viewers.size === 0 || this.reconnectTimer) {
      return;
    }
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(MAX_RECONNECT_DELAY_MS, Math.round(this.reconnectDelayMs * 1.5));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectUpstream();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private disconnectUpstream(): void {
    this.clearReconnectTimer();
    const upstream = this.upstream;
    this.upstream = null;
    this.inSilence = false;
    this.lastConfigText = null;
    this.reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
    if (upstream) {
      try {
        upstream.terminate();
      } catch {
        // Ignore
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.disconnectUpstream();
    for (const viewer of this.viewers) {
      try {
        viewer.close(1001, 'Hub shutting down');
      } catch {
        // Ignore
      }
    }
    this.viewers.clear();
  }
}

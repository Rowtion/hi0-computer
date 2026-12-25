import { WebSocket } from 'ws';

const MAX_CLIENT_BUFFERED_BYTES = 64 * 1024;
const INITIAL_RECONNECT_DELAY_MS = 400;
const MAX_RECONNECT_DELAY_MS = 4000;
const DEFAULT_UPSTREAM_HANDSHAKE_TIMEOUT_MS = 5_000;

interface AudioMuxOptions {
  upstreamWsUrl: string;
  handshakeTimeoutMs?: number;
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
  private readonly viewers = new Set<WebSocket>();
  private upstream: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
  private lastConfigText: string | null = null;
  private closed = false;

  constructor(options: AudioMuxOptions) {
    this.upstreamWsUrl = options.upstreamWsUrl;
    this.handshakeTimeoutMs =
      typeof options.handshakeTimeoutMs === 'number' &&
      Number.isFinite(options.handshakeTimeoutMs) &&
      options.handshakeTimeoutMs > 0
        ? Math.round(options.handshakeTimeoutMs)
        : DEFAULT_UPSTREAM_HANDSHAKE_TIMEOUT_MS;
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

  private connectUpstream(): void {
    if (this.closed || this.viewers.size === 0 || this.upstream) {
      return;
    }
    this.clearReconnectTimer();

    let upstream: WebSocket;
    try {
      upstream = new WebSocket(this.upstreamWsUrl, {
        handshakeTimeout: this.handshakeTimeoutMs,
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

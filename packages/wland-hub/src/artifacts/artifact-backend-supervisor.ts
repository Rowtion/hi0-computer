import * as http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type * as net from 'node:net';
import { consumeTunnelHandoffError } from '../emitter-lifecycle.js';
import type { ArtifactBackendCapabilityConfig } from './artifact-store.js';

interface RunningArtifactBackend {
  artifactId: string;
  version: number;
  port: number;
  pidFile: string;
  idleSleepMs: number;
  lastActivityAt: number;
  startedAt: number;
}

export interface ArtifactBackendSupervisorOptions {
  /** Execute a shell command inside the isolated Linux VM container. */
  execInContainer?: (
    command: string,
    opts?: { timeoutMs?: number },
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  /** Open a raw TCP tunnel to `127.0.0.1:<guestPort>` inside the container (reuses DevPortProxyManager). */
  openGuestTunnel?: (guestPort: number) => Promise<{ socket: net.Socket; initialData: Buffer }>;
  /** Check whether container VM is currently online. */
  isContainerOnline?: () => boolean;
}

const PORT_MIN = 19100;
const PORT_MAX = 19499;
const STARTUP_WAIT_MS = 5_000;
const SWEEP_INTERVAL_MS = 20_000;

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Headless, zero-UI-bloat Scale-to-Zero supervisor for Artifact VM backends (`capabilities.backend`).
 *
 * Launches an artifact's declared Python/Node HTTP script inside the isolated Linux VM in its own
 * POSIX session (`setsid`) with `PORT` & `HI0_ARTIFACT_PORT`, proxies `/_api/backend/*` through
 * `DevPortProxyManager`'s guest tunnel, and reaps the entire process group after idle timeout or
 * artifact deletion / version bump.
 */
export class ArtifactBackendSupervisor {
  private readonly options: ArtifactBackendSupervisorOptions;
  private readonly running = new Map<string, RunningArtifactBackend>();
  private readonly starting = new Map<string, Promise<RunningArtifactBackend>>();
  private readonly allocatedPorts = new Set<number>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ArtifactBackendSupervisorOptions) {
    this.options = options;
    this.sweepTimer = setInterval(() => {
      void this.sweepIdle();
    }, SWEEP_INTERVAL_MS);
    if (typeof this.sweepTimer.unref === 'function') {
      this.sweepTimer.unref();
    }
  }

  private pickPort(): number {
    for (let p = PORT_MIN; p <= PORT_MAX; p += 1) {
      if (!this.allocatedPorts.has(p)) {
        this.allocatedPorts.add(p);
        return p;
      }
    }
    throw new Error('No free container backend ports available.');
  }

  private async killPidFile(pidFile: string): Promise<void> {
    if (!this.options.execInContainer) return;
    const cmd = `if [ -f ${shellQuote(pidFile)} ]; then PID=$(cat ${shellQuote(pidFile)} 2>/dev/null || true); if [ -n "$PID" ]; then kill -TERM -- -"$PID" "$PID" 2>/dev/null || true; sleep 0.15; kill -KILL -- -"$PID" "$PID" 2>/dev/null || true; fi; rm -f ${shellQuote(pidFile)}; fi`;
    await this.options.execInContainer(cmd, { timeoutMs: 4_000 }).catch(() => undefined);
  }

  async stopArtifact(artifactId: string): Promise<void> {
    const existing = this.running.get(artifactId);
    if (!existing) return;
    this.running.delete(artifactId);
    this.allocatedPorts.delete(existing.port);
    await this.killPidFile(existing.pidFile);
  }

  async stopAll(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    const ids = Array.from(this.running.keys());
    await Promise.all(ids.map((id) => this.stopArtifact(id)));
  }

  private async sweepIdle(): Promise<void> {
    const now = Date.now();
    for (const [id, entry] of this.running.entries()) {
      if (now - entry.lastActivityAt > entry.idleSleepMs) {
        await this.stopArtifact(id);
      }
    }
  }

  getStatus(artifactId: string): { running: boolean; port?: number; version?: number; idleSeconds?: number } {
    const entry = this.running.get(artifactId);
    if (!entry) return { running: false };
    return {
      running: true,
      port: entry.port,
      version: entry.version,
      idleSeconds: Math.max(0, Math.round((Date.now() - entry.lastActivityAt) / 1000)),
    };
  }

  private async waitUntilListening(port: number, deadlineMs: number): Promise<void> {
    if (!this.options.openGuestTunnel) {
      throw new Error('Guest TCP tunnel unavailable.');
    }
    let lastErr: Error | null = null;
    while (Date.now() < deadlineMs) {
      try {
        const tunnel = await this.options.openGuestTunnel(port);
        const handoffErr = consumeTunnelHandoffError(tunnel.socket);
        tunnel.socket.destroy();
        if (handoffErr) {
          throw handoffErr;
        }
        return;
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        await new Promise((r) => setTimeout(r, 120));
      }
    }
    throw new Error(
      `Artifact backend on port ${port} did not accept connections in time: ${lastErr?.message ?? 'timeout'}`,
    );
  }

  async ensureStarted(
    artifactId: string,
    version: number,
    config: ArtifactBackendCapabilityConfig,
  ): Promise<RunningArtifactBackend> {
    if (this.options.isContainerOnline && !this.options.isContainerOnline()) {
      throw new Error('backend_unavailable: Hi0 Linux VM runtime is offline.');
    }
    if (!this.options.execInContainer || !this.options.openGuestTunnel) {
      throw new Error('backend_unavailable: Container execution backend is not configured.');
    }

    const existing = this.running.get(artifactId);
    if (existing) {
      if (existing.version === version) {
        existing.lastActivityAt = Date.now();
        return existing;
      }
      await this.stopArtifact(artifactId);
    }

    const inflight = this.starting.get(artifactId);
    if (inflight) return inflight;

    const promise = (async () => {
      const port = this.pickPort();
      const pidFile = `/tmp/hi0-art-backend-${artifactId}.pid`;
      const logFile = `/tmp/hi0-art-backend-${artifactId}.log`;
      const cwd = `/workspace/.hi0/artifacts/${artifactId}/v${version}`;
      const bin = config.runtime === 'node' ? 'node' : 'python3';
      const entry = config.entry;
      const idleSleepMs = Math.max(30_000, Math.min(1_800_000, (config.idleSleepSec ?? 180) * 1000));

      await this.killPidFile(pidFile);

      const launchCmd = [
        `cd ${shellQuote(cwd)}`,
        `PORT=${port} HI0_ARTIFACT_PORT=${port} HI0_ARTIFACT_ID=${shellQuote(artifactId)} HI0_ARTIFACT_VERSION=${version} setsid ${bin} ${shellQuote(entry)} >${shellQuote(logFile)} 2>&1 < /dev/null &`,
        `echo $! > ${shellQuote(pidFile)}`,
      ].join(' && ');

      const launchRes = await this.options.execInContainer!(launchCmd, { timeoutMs: 5_000 });
      if (launchRes.exitCode !== 0) {
        this.allocatedPorts.delete(port);
        throw new Error(
          `Failed to start artifact backend (${bin} ${entry}): ${launchRes.stderr || launchRes.stdout}`.slice(0, 320),
        );
      }

      try {
        await this.waitUntilListening(port, Date.now() + STARTUP_WAIT_MS);
      } catch (err) {
        await this.killPidFile(pidFile);
        this.allocatedPorts.delete(port);
        throw err;
      }

      const record: RunningArtifactBackend = {
        artifactId,
        version,
        port,
        pidFile,
        idleSleepMs,
        lastActivityAt: Date.now(),
        startedAt: Date.now(),
      };
      this.running.set(artifactId, record);
      return record;
    })();

    this.starting.set(artifactId, promise);
    try {
      return await promise;
    } finally {
      if (this.starting.get(artifactId) === promise) {
        this.starting.delete(artifactId);
      }
    }
  }

  async proxyRequest(
    req: IncomingMessage,
    res: ServerResponse,
    artifactId: string,
    version: number,
    config: ArtifactBackendCapabilityConfig,
    backendPathWithQuery: string,
  ): Promise<void> {
    // Pause incoming request stream immediately so POST/PUT bodies are never lost
    // while waiting for cold-start container exec or tunnel establishment.
    const needsBody = req.method !== 'GET' && req.method !== 'HEAD';
    if (needsBody && !req.readableEnded) {
      req.pause();
    }

    let backend: RunningArtifactBackend;
    try {
      backend = await this.ensureStarted(artifactId, version, config);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isOffline = msg.includes('backend_unavailable');
      const payload = JSON.stringify({
        ok: false,
        code: isOffline ? 'backend_unavailable' : 'upstream_error',
        error: msg,
      });
      res.writeHead(isOffline ? 503 : 502, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Content-Length': String(Buffer.byteLength(payload)),
      });
      res.end(payload);
      return;
    }

    backend.lastActivityAt = Date.now();
    let tunnel: { socket: net.Socket; initialData: Buffer };
    try {
      tunnel = await this.options.openGuestTunnel!(backend.port);
      const handoffErr = consumeTunnelHandoffError(tunnel.socket);
      if (handoffErr) {
        if (!tunnel.socket.destroyed) tunnel.socket.destroy();
        throw handoffErr;
      }
    } catch (err) {
      await this.stopArtifact(artifactId);
      const payload = JSON.stringify({
        ok: false,
        code: 'upstream_error',
        error: `Backend tunnel failed: ${(err as Error).message}`,
      });
      res.writeHead(502, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Content-Length': String(Buffer.byteLength(payload)),
      });
      res.end(payload);
      return;
    }

    const upstream = tunnel.socket;
    if (tunnel.initialData.length > 0) {
      upstream.unshift(tunnel.initialData);
    }

    const fwdHeaders: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const low = k.toLowerCase();
      if (
        low === 'host' ||
        low === 'connection' ||
        low === 'cookie' ||
        low === 'authorization' ||
        low === 'x-hi0-page-token'
      ) {
        continue;
      }
      fwdHeaders[k] = v;
    }
    fwdHeaders.host = `127.0.0.1:${backend.port}`;
    fwdHeaders.connection = 'close';

    await new Promise<void>((resolveDone) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolveDone();
      };
      const proxyReq = http.request(
        {
          host: '127.0.0.1',
          port: backend.port,
          method: req.method ?? 'GET',
          path: backendPathWithQuery.startsWith('/') ? backendPathWithQuery : `/${backendPathWithQuery}`,
          headers: fwdHeaders,
          timeout: 60_000,
          createConnection: () => upstream,
        },
        (proxyRes) => {
          const outHeaders: http.OutgoingHttpHeaders = {
            'Access-Control-Allow-Origin': '*',
            'Cross-Origin-Resource-Policy': 'cross-origin',
            'X-Content-Type-Options': 'nosniff',
          };
          for (const [k, v] of Object.entries(proxyRes.headers)) {
            if (v === undefined) continue;
            const low = k.toLowerCase();
            if (low === 'set-cookie' || low === 'connection' || low === 'transfer-encoding') continue;
            outHeaders[k] = v;
          }
          res.writeHead(proxyRes.statusCode ?? 502, outHeaders);
          proxyRes.pipe(res);
          proxyRes.on('end', () => {
            backend.lastActivityAt = Date.now();
            upstream.destroy();
            done();
          });
          proxyRes.on('error', () => {
            if (!res.writableEnded) res.end();
            if (!proxyRes.complete && !res.destroyed) res.destroy();
            upstream.destroy();
            done();
          });
          proxyRes.on('close', () => {
            if (settled) return;
            if (!res.writableEnded) res.end();
            if (!proxyRes.complete && !res.destroyed) res.destroy();
            proxyReq.destroy();
            upstream.destroy();
            done();
          });
        },
      );

      proxyReq.on('error', (err) => {
        if (!res.headersSent) {
          const payload = JSON.stringify({ ok: false, code: 'upstream_error', error: err.message });
          res.writeHead(502, {
            'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'Content-Length': String(Buffer.byteLength(payload)),
          });
          res.end(payload);
        } else if (!res.writableEnded) {
          res.end();
        }
        upstream.destroy();
        done();
      });

      proxyReq.on('timeout', () => {
        proxyReq.destroy(new Error('Artifact backend request timed out after 60s'));
      });

      res.on('close', () => {
        if (!res.writableEnded) {
          proxyReq.destroy();
          upstream.destroy();
        }
        done();
      });

      if (!needsBody || req.readableEnded) {
        proxyReq.end();
      } else {
        req.resume();
        req.pipe(proxyReq);
      }
    });
  }
}

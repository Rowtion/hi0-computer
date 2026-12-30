import type { ServerResponse } from 'node:http';

const PORT_MIN = 19100;
const PORT_MAX = 19499;
const DEFAULT_KILL_TIMEOUT_MS = 4_000;
const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
const PORT_FREE_SENTINEL = 'HI0_PORT_FREE';

export interface ArtifactBackendPortPoolOptions {
  execInContainer?: (
    command: string,
    opts?: { timeoutMs?: number },
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  isContainerOnline?: () => boolean;
  killTimeoutMs?: number;
  probeTimeoutMs?: number;
  portRange?: { min: number; max: number };
}

export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function sendBackendJsonError(
  res: ServerResponse,
  statusCode: number,
  code: string,
  error: string,
): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify({ ok: false, code, error });
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Content-Length': String(Buffer.byteLength(payload)),
  });
  res.end(payload);
}

async function execBounded(
  execInContainer: NonNullable<ArtifactBackendPortPoolOptions['execInContainer']>,
  cmd: string,
  timeoutMs: number,
  timeoutLabel: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const boundedMs = Math.max(1, Math.floor(timeoutMs));
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Timed out ${timeoutLabel} after ${boundedMs}ms`));
      }, boundedMs);
    });
    return await Promise.race([execInContainer(cmd, { timeoutMs: boundedMs }), timeoutPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function buildContainerPortFreeProbeCmd(port: number): string {
  const py = [
    'import socket, sys',
    `p = ${port}`,
    "for addr in ('127.0.0.1', '0.0.0.0'):",
    '  s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)',
    '  try:',
    '    s.bind((addr, p))',
    '  except OSError:',
    '    sys.exit(1)',
    '  finally:',
    '    s.close()',
    'try:',
    '  s6 = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)',
    '  try:',
    '    if hasattr(socket, "IPV6_V6ONLY"):',
    '      s6.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)',
    "    s6.bind(('::1', p))",
    '  except OSError:',
    '    sys.exit(1)',
    '  finally:',
    '    s6.close()',
    'except OSError:',
    '  pass',
    `print(${JSON.stringify(PORT_FREE_SENTINEL)})`,
  ].join('\n');
  return `python3 -c ${shellQuote(py)} ${port}`;
}

/**
 * Tracks active and quarantined container TCP ports for Artifact backends.
 *
 * Ports whose owning backend process exit was NOT confirmed (kill error, timeout,
 * or offline container) are moved into `quarantinedPorts` instead of returning to
 * the reusable pool, preventing traffic from colliding with zombie processes until
 * a container-side bind probe explicitly confirms the port is unoccupied.
 */
export class ArtifactBackendPortPool {
  readonly allocatedPorts = new Set<number>();
  readonly quarantinedPorts = new Set<number>();
  private readonly options: ArtifactBackendPortPoolOptions;
  private readonly portMin: number;
  private readonly portMax: number;
  private readonly killTimeoutMs: number;
  private readonly probeTimeoutMs: number;

  constructor(options: ArtifactBackendPortPoolOptions) {
    this.options = options;
    this.portMin = Math.max(1024, Math.floor(options.portRange?.min ?? PORT_MIN));
    this.portMax = Math.max(this.portMin, Math.floor(options.portRange?.max ?? PORT_MAX));
    this.killTimeoutMs = Math.max(1, Math.floor(options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS));
    this.probeTimeoutMs = Math.max(1, Math.floor(options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS));
  }

  tryPickPort(): number | null {
    for (let p = this.portMin; p <= this.portMax; p += 1) {
      if (!this.allocatedPorts.has(p) && !this.quarantinedPorts.has(p)) {
        this.allocatedPorts.add(p);
        return p;
      }
    }
    return null;
  }

  releaseOrQuarantine(port: number, confirmedExited: boolean): void {
    this.allocatedPorts.delete(port);
    if (!confirmedExited) {
      this.quarantinedPorts.add(port);
      console.warn(
        `[artifact-backend] Quarantined port ${port} because backend process exit was not confirmed`,
      );
    }
  }

  getQuarantinedPorts(): number[] {
    return Array.from(this.quarantinedPorts).sort((a, b) => a - b);
  }

  /**
   * Attempt to reap the backend process group recorded in `pidFile`.
   * Returns `true` ONLY when container exec explicitly confirms the process exited (`exitCode === 0`).
   * Returns `false` when the container is offline or exec is unavailable (caller MUST quarantine port).
   * Throws on command error or supervisor-side timeout (caller MUST quarantine port).
   */
  async killPidFile(pidFile: string): Promise<boolean> {
    if (!this.options.execInContainer) return false;
    if (this.options.isContainerOnline && !this.options.isContainerOnline()) {
      return false;
    }
    const quoted = shellQuote(pidFile);
    const cmd =
      `if [ -f ${quoted} ]; then PID=$(cat ${quoted} 2>/dev/null || true); ` +
      `if [ -n "$PID" ]; then kill -TERM -- -"$PID" "$PID" 2>/dev/null || true; ` +
      `sleep 0.15; kill -KILL -- -"$PID" "$PID" 2>/dev/null || true; ` +
      `if kill -0 -- -"$PID" 2>/dev/null || kill -0 "$PID" 2>/dev/null; then ` +
      `echo "Process $PID still alive after SIGKILL" >&2; exit 1; fi; fi; ` +
      `rm -f ${quoted}; fi`;
    try {
      const res = await execBounded(
        this.options.execInContainer,
        cmd,
        this.killTimeoutMs,
        `killing artifact backend pidFile ${pidFile}`,
      );
      if (res.exitCode !== 0) {
        const detail = (res.stderr || res.stdout || `exit code ${res.exitCode}`).slice(0, 240);
        const err = new Error(`Failed to kill artifact backend pidFile ${pidFile}: ${detail}`);
        console.warn(`[artifact-backend] ${err.message}`);
        throw err;
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes(`Failed to kill artifact backend pidFile ${pidFile}`)) {
        console.warn(`[artifact-backend] Error killing pidFile ${pidFile}: ${msg}`);
      }
      throw err;
    }
  }

  async probePortFree(port: number): Promise<boolean> {
    if (!this.options.execInContainer) return false;
    if (this.options.isContainerOnline && !this.options.isContainerOnline()) {
      return false;
    }
    try {
      const res = await execBounded(
        this.options.execInContainer,
        buildContainerPortFreeProbeCmd(port),
        this.probeTimeoutMs,
        `probing quarantined port ${port}`,
      );
      return res.exitCode === 0 && res.stdout.includes(PORT_FREE_SENTINEL);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[artifact-backend] Failed probing quarantined port ${port}: ${msg}`);
      return false;
    }
  }

  async reclaimQuarantinedPorts(): Promise<number[]> {
    if (this.quarantinedPorts.size === 0) return [];
    if (this.options.isContainerOnline && !this.options.isContainerOnline()) {
      return [];
    }
    const candidates = Array.from(this.quarantinedPorts);
    const reclaimed: number[] = [];
    for (const port of candidates) {
      if (!this.quarantinedPorts.has(port) || this.allocatedPorts.has(port)) continue;
      const isFree = await this.probePortFree(port);
      if (isFree && this.quarantinedPorts.has(port) && !this.allocatedPorts.has(port)) {
        this.quarantinedPorts.delete(port);
        reclaimed.push(port);
      }
    }
    return reclaimed;
  }
}

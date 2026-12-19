import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ,
  GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES,
  GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ,
  GeminiLiveDuplexTransport,
  type GeminiLiveStageExtras,
  type LiveWebSocketLike,
  type ManagedDuplexAudioEvent,
  type ManagedStageFrame,
} from '@hi0/managed-agent';
import type { ManagedSessionEvent, McpToolName } from '@hi0/protocol';
import WebSocket, { WebSocketServer } from 'ws';
import type { WorkspaceOutputItem } from './activity.js';
import type { ManagedAgentHost } from './managed-agent-host.js';
import { redactSecretText } from './redaction.js';
import type { ShadowCompositor } from './shadow-compositor.js';
import type { VmStatus } from './vm-driver.js';

export const MANAGED_LIVE_WS_PATH = '/api/managed/live';
const STAGE_VISION_INTERVAL_MS = 1_000;
const MAX_WS_PAYLOAD_BYTES = 1 * 1024 * 1024;

export type ManagedLiveRequestAuth =
  | { kind: 'session'; canControl: true }
  | { kind: 'viewer'; canControl: boolean }
  | null;

export interface ManagedLiveWebSocketDeps {
  host: ManagedAgentHost;
  getServerPort: () => number;
  extraAllowedOrigins?: readonly string[];
  authenticateRequest: (req: IncomingMessage, url: URL) => ManagedLiveRequestAuth;
  getShadow?: () => ShadowCompositor | undefined;
  arbiter?: { guardMcpTool: (tool: McpToolName) => unknown };
  getVmStatus?: () => Promise<VmStatus | null>;
  listRecentOutputs?: () => readonly WorkspaceOutputItem[];
  stageVisionIntervalMs?: number;
  createUpstreamWebSocket?: (url: string) => LiveWebSocketLike;
}

export interface ManagedLiveWebSocketController {
  readonly path: string;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): boolean;
  close(): Promise<void>;
}

export function isLoopbackRemoteAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  const clean = remoteAddress.trim().toLowerCase();
  return (
    clean === '127.0.0.1' ||
    clean === '::1' ||
    clean === '::ffff:127.0.0.1' ||
    clean === '0:0:0:0:0:0:0:1'
  );
}

/**
 * Strict CSWSH-resistant Origin validation for `/api/managed/live`:
 * - Rejects `'null'` origins and cross-port / external websites (`403 Forbidden`).
 * - Allows native desktop shell custom `app://` origins from loopback.
 * - Allows `http(s)://127.0.0.1:<hubPort>`, `localhost:<hubPort>`, `[::1]:<hubPort>`,
 *   `hi0.localhost:<hubPort>` (or `HI0_CONSOLE_PORT` / `extraAllowedOrigins`).
 * - Allows missing `Origin` header ONLY from authenticated local loopback clients (e.g. CLI QA).
 */
export function isAllowedLiveWebSocketOrigin(
  origin: string | undefined,
  serverPort: number,
  extraAllowedOrigins: readonly string[] = [],
  remoteAddress?: string,
): boolean {
  if (!origin) {
    return isLoopbackRemoteAddress(remoteAddress);
  }
  const trimmed = origin.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol === 'app:') {
    return remoteAddress === undefined || isLoopbackRemoteAddress(remoteAddress);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const lowerHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const effectivePort = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === 'https:'
      ? 443
      : 80;

  const isLocalHost =
    lowerHost === '127.0.0.1' ||
    lowerHost === 'localhost' ||
    lowerHost === '::1' ||
    lowerHost === 'hi0.localhost';

  if (isLocalHost) {
    if (serverPort > 0 && effectivePort === serverPort) {
      return true;
    }
    const devConsolePort = Number(process.env.HI0_CONSOLE_PORT ?? '');
    if (Number.isInteger(devConsolePort) && devConsolePort > 0 && effectivePort === devConsolePort) {
      return true;
    }
    const hostWithPort = `${lowerHost}:${effectivePort}`;
    return extraAllowedOrigins.some((pat) => pat === '*' || pat.toLowerCase() === hostWithPort);
  }

  const hostWithPort = `${lowerHost}:${effectivePort}`;
  for (const rawPat of extraAllowedOrigins) {
    const pat = rawPat.trim().toLowerCase();
    if (!pat) continue;
    if (pat === '*') return true;
    if (pat.includes(':')) {
      if (hostWithPort === pat) return true;
    } else if (pat.startsWith('.')) {
      if (lowerHost === pat.slice(1) || lowerHost.endsWith(pat)) return true;
    } else if (lowerHost === pat) {
      return true;
    }
  }

  return false;
}

function sendSafeJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // Ignore transient send errors on closing sockets
  }
}

export function createManagedLiveWebSocketController(
  deps: ManagedLiveWebSocketDeps,
): ManagedLiveWebSocketController {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });

  const activeClientCleanups = new Set<() => Promise<void>>();
  let closed = false;

  const captureCompactStageJpeg = async (
    sessionId: string,
  ): Promise<ManagedStageFrame | null> => {
    // Privacy Fence (`runtime-v1.md` §1.2 & §2.2 Rule 2): Never capture or stream desktop stage frames
    // to cloud Live models while a human holds active control (`AWAITING_HUMAN`, `PAUSED`, `HUMAN_TAKEOVER`).
    if (deps.arbiter?.guardMcpTool('ui_screenshot')) {
      return null;
    }
    const shadow = deps.getShadow?.();
    if (shadow) {
      const vmStatus = deps.getVmStatus ? await deps.getVmStatus().catch(() => null) : null;
      const canCaptureShadow =
        vmStatus === null || Boolean(vmStatus.vmRunning && vmStatus.waylandReady);
      if (canCaptureShadow) {
        try {
          let shot = await shadow.screenshotEncoded(undefined, {
            format: 'jpeg',
            quality: 58,
            scale: 0.5,
          });
          if (shot.data.length > GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES - 1_024) {
            shot = await shadow.screenshotEncoded(undefined, {
              format: 'jpeg',
              quality: 42,
              scale: 0.36,
            });
          }
          if (shot.data.length > 0 && shot.data.length <= GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES) {
            return {
              mimeType: shot.mimeType,
              data: shot.data.toString('base64'),
            };
          }
        } catch {
          // Fall back to host snapshot stage frame below
        }
      }
    }

    try {
      const snap = await deps.host.getLiveExecutionSnapshot(sessionId, {
        includeStageFrame: true,
      });
      if (
        snap.stageFrame?.data &&
        Buffer.byteLength(snap.stageFrame.data, 'base64') <= GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES
      ) {
        return snap.stageFrame;
      }
    } catch {
      // Ignore fallback capture error
    }
    return null;
  };

  const buildStageExtras = (): GeminiLiveStageExtras => {
    const observeBlocked = Boolean(deps.arbiter?.guardMcpTool('ui_observe'));
    const shadow = observeBlocked ? undefined : deps.getShadow?.();
    const rawWindows = shadow ? shadow.windows() : [];
    const openWindows = rawWindows
      .filter((w) => !w.hidden)
      .slice(0, 12)
      .map((w, idx) => ({
        ...(w.appId ? { appId: w.appId } : {}),
        ...(w.title ? { title: redactSecretText(w.title).slice(0, 140) } : {}),
        active: idx === 0 && !w.minimized,
      }));

    const rawOutputs = deps.listRecentOutputs?.() ?? [];
    const recentOutputs = rawOutputs.slice(0, 8).map((item) => ({
      path: item.path,
      name: item.name,
    }));

    return {
      ...(openWindows.length > 0 ? { openWindows } : {}),
      ...(recentOutputs.length > 0 ? { recentOutputs } : {}),
    };
  };

  const handleClientConnection = async (clientWs: WebSocket, url: URL): Promise<void> => {
    const binaryAudioOut = url.searchParams.get('binary') === '1';
    const voiceName = url.searchParams.get('voice')?.trim() || undefined;
    const requestedModel = url.searchParams.get('model')?.trim() || undefined;
    const preferredModeParam = url.searchParams.get('mode')?.trim();
    const preferredMode =
      preferredModeParam === 'interactions_live' || preferredModeParam === 'bidi'
        ? preferredModeParam
        : 'auto';

    // Resolve or auto-create target Managed Session
    const requestedSessionId = url.searchParams.get('sessionId')?.trim() ?? '';
    let activeSessionId = '';
    if (requestedSessionId && deps.host.getSession(requestedSessionId)) {
      activeSessionId = requestedSessionId;
    } else {
      const listed = deps.host.listSessions(1);
      if (listed.activeSessionId && deps.host.getSession(listed.activeSessionId)) {
        activeSessionId = listed.activeSessionId;
      } else if (listed.sessions[0]?.id) {
        activeSessionId = listed.sessions[0].id;
      } else {
        activeSessionId = deps.host.createSession({ title: 'Live Voice' }).id;
      }
    }

    const creds = deps.host.resolveLiveVoiceCredentials(activeSessionId);
    if (!creds?.apiKey) {
      sendSafeJson(clientWs, {
        type: 'live.error',
        code: 'gemini_api_key_required',
        error:
          'Configure a Google Gemini API key in Models & Providers to enable Live Duplex Voice.',
      });
      try {
        clientWs.close(4400, 'Gemini API key required');
      } catch {
        // Ignore close error
      }
      return;
    }

    let cleanedUp = false;
    let stageVisionTimer: ReturnType<typeof setInterval> | null = null;
    let stageVisionInFlight = false;
    let unsubscribeHostEvents: (() => void) | null = null;
    let unsubscribeTransport: (() => void) | null = null;
    const rollingOutputByQuery = new Map<string, string>();

    const transport = new GeminiLiveDuplexTransport({
      ...(requestedModel ? { model: requestedModel } : {}),
      preferredMode,
      ...(deps.createUpstreamWebSocket
        ? { createWebSocket: deps.createUpstreamWebSocket }
        : {
            createWebSocket: (upstreamUrl) =>
              new WebSocket(upstreamUrl) as unknown as LiveWebSocketLike,
          }),
      resolveCredentials: (sid) => {
        const latest = deps.host.resolveLiveVoiceCredentials(sid) ?? creds;
        return {
          apiKey: latest.apiKey,
          ...(latest.baseUrl ? { baseUrl: latest.baseUrl } : {}),
        };
      },
      onToolCall: (telemetry) => {
        sendSafeJson(clientWs, {
          type: 'tool.call',
          sessionId: telemetry.sessionId,
          callId: telemetry.callId,
          name: telemetry.name,
          status: telemetry.status,
          ...(telemetry.durationMs !== undefined ? { durationMs: telemetry.durationMs } : {}),
          ...(telemetry.resultPreview
            ? { resultPreview: redactSecretText(telemetry.resultPreview) }
            : {}),
        });
      },
      workerBridge: {
        dispatchOrSteer: async ({ instruction, mode }) => {
          const cleanInstruction = instruction.trim();
          const currentSession = deps.host.getSession(activeSessionId);
          const sessionBusy =
            currentSession?.status === 'running' ||
            currentSession?.status === 'waiting_question' ||
            currentSession?.status === 'waiting_human';
          const shouldSteer = mode === 'steer' || (mode !== 'prompt' && sessionBusy);

          // Fire `libfx` Managed Session execution asynchronously without awaiting full turn completion
          // so the voice model receives immediate confirmation (< 50ms) and keeps speaking naturally!
          if (shouldSteer) {
            void deps.host.steerSession(activeSessionId, cleanInstruction).catch((err) => {
              const safeErr = redactSecretText(
                err instanceof Error ? err.message : String(err),
              );
              transport.pushWorkerMilestone({
                kind: 'turn.failed',
                sessionId: activeSessionId,
                summary: safeErr,
                timestamp: Date.now(),
              });
            });
            return {
              accepted: true as const,
              sessionId: activeSessionId,
              action: 'steered' as const,
              status: 'running',
            };
          }

          void deps.host
            .submitInput(activeSessionId, cleanInstruction, { mode: 'prompt' })
            .catch((err) => {
              const safeErr = redactSecretText(
                err instanceof Error ? err.message : String(err),
              );
              transport.pushWorkerMilestone({
                kind: 'turn.failed',
                sessionId: activeSessionId,
                summary: safeErr,
                timestamp: Date.now(),
              });
            });

          return {
            accepted: true as const,
            sessionId: activeSessionId,
            action: 'dispatched' as const,
            status: 'running',
          };
        },
        stopWorker: async () => {
          const cancelled = await deps.host.cancelSession(activeSessionId);
          return {
            stopped: Boolean(cancelled),
            sessionId: activeSessionId,
            status: cancelled?.status ?? 'cancelled',
          };
        },
        getStageExtras: () => buildStageExtras(),
        captureSnapshotWithFrame: async () => {
          const snap = await deps.host.getLiveExecutionSnapshot(activeSessionId, {
            includeStageFrame: false,
          });
          const frame = await captureCompactStageJpeg(activeSessionId);
          return frame ? { ...snap, stageFrame: frame } : snap;
        },
      },
    });

    const teardownClient = async (): Promise<void> => {
      if (cleanedUp) return;
      cleanedUp = true;
      activeClientCleanups.delete(teardownClient);
      if (stageVisionTimer) {
        clearInterval(stageVisionTimer);
        stageVisionTimer = null;
      }
      if (unsubscribeHostEvents) {
        unsubscribeHostEvents();
        unsubscribeHostEvents = null;
      }
      if (unsubscribeTransport) {
        unsubscribeTransport();
        unsubscribeTransport = null;
      }
      rollingOutputByQuery.clear();
      await transport.detach().catch(() => undefined);
      if (
        clientWs.readyState === WebSocket.OPEN ||
        clientWs.readyState === WebSocket.CONNECTING
      ) {
        try {
          clientWs.close(1000, 'Session closed');
        } catch {
          // Ignore close error
        }
      }
    };
    activeClientCleanups.add(teardownClient);

    clientWs.on('close', () => {
      void teardownClient();
    });
    clientWs.on('error', () => {
      void teardownClient();
    });

    unsubscribeTransport = transport.subscribe((ev: ManagedDuplexAudioEvent) => {
      if (cleanedUp || clientWs.readyState !== WebSocket.OPEN) return;

      switch (ev.type) {
        case 'audio.ready': {
          sendSafeJson(clientWs, {
            type: 'live.ready',
            sessionId: activeSessionId,
            transportId: ev.transportId,
            model: transport.modelId,
            mode: transport.protocolMode,
            inputSampleRateHz: GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ,
            outputSampleRateHz: ev.sampleRateHz || GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ,
            timestamp: ev.timestamp,
          });
          return;
        }
        case 'audio.output': {
          if (binaryAudioOut) {
            const bytes =
              typeof ev.frame.pcm16 === 'string'
                ? Buffer.from(ev.frame.pcm16, 'base64')
                : Buffer.from(
                    ev.frame.pcm16.buffer,
                    ev.frame.pcm16.byteOffset,
                    ev.frame.pcm16.byteLength,
                  );
            try {
              clientWs.send(bytes, { binary: true });
            } catch {
              // Ignore close race
            }
          } else {
            const b64 =
              typeof ev.frame.pcm16 === 'string'
                ? ev.frame.pcm16
                : Buffer.from(
                    ev.frame.pcm16.buffer,
                    ev.frame.pcm16.byteOffset,
                    ev.frame.pcm16.byteLength,
                  ).toString('base64');
            sendSafeJson(clientWs, {
              type: 'audio.output',
              sessionId: activeSessionId,
              data: b64,
              sampleRateHz: ev.frame.sampleRateHz,
              timestamp: ev.frame.timestamp,
            });
          }
          return;
        }
        case 'audio.transcript.input': {
          sendSafeJson(clientWs, {
            type: 'transcript.input',
            sessionId: activeSessionId,
            text: redactSecretText(ev.text),
            final: ev.final,
            timestamp: ev.timestamp,
          });
          return;
        }
        case 'audio.transcript.output': {
          const qid = ev.queryId ?? 'default';
          const prev = rollingOutputByQuery.get(qid) ?? '';
          const nextText = prev + ev.delta;
          if (ev.final) {
            rollingOutputByQuery.delete(qid);
          } else {
            rollingOutputByQuery.set(qid, nextText);
          }
          sendSafeJson(clientWs, {
            type: 'transcript.output',
            sessionId: activeSessionId,
            queryId: qid,
            delta: redactSecretText(ev.delta),
            text: redactSecretText(nextText.trim()),
            final: ev.final,
            timestamp: ev.timestamp,
          });
          return;
        }
        case 'audio.barge_in': {
          rollingOutputByQuery.clear();
          sendSafeJson(clientWs, {
            type: 'audio.barge_in',
            sessionId: activeSessionId,
            timestamp: ev.timestamp,
          });
          return;
        }
        case 'audio.error': {
          sendSafeJson(clientWs, {
            type: 'live.error',
            code: 'upstream_error',
            error: redactSecretText(ev.error),
          });
          return;
        }
        case 'audio.closed': {
          if (!cleanedUp) {
            sendSafeJson(clientWs, {
              type: 'live.closed',
              sessionId: activeSessionId,
              reason: redactSecretText(ev.reason ?? 'closed'),
            });
            void teardownClient();
          }
          return;
        }
      }
    });

    unsubscribeHostEvents = deps.host.subscribeEvents((ev: ManagedSessionEvent) => {
      if (cleanedUp || ev.sessionId !== activeSessionId) return;
      if (ev.type === 'turn.completed') {
        const rawText = ev.message?.text?.replace(/\s+/g, ' ').trim() ?? '';
        const summary = redactSecretText(rawText || 'Background task completed.').slice(0, 260);
        transport.pushWorkerMilestone({
          kind: 'turn.completed',
          sessionId: activeSessionId,
          summary,
          timestamp: ev.timestamp,
        });
        sendSafeJson(clientWs, {
          type: 'live.milestone',
          sessionId: activeSessionId,
          kind: 'turn.completed',
          summary,
          timestamp: ev.timestamp,
        });
      } else if (ev.type === 'question.asked') {
        const firstPrompt = ev.question?.questions?.[0]?.question ?? 'Worker needs confirmation.';
        const summary = redactSecretText(firstPrompt).slice(0, 260);
        transport.pushWorkerMilestone({
          kind: 'question.asked',
          sessionId: activeSessionId,
          summary,
          timestamp: ev.timestamp,
        });
        sendSafeJson(clientWs, {
          type: 'live.milestone',
          sessionId: activeSessionId,
          kind: 'question.asked',
          summary,
          timestamp: ev.timestamp,
        });
      } else if (ev.type === 'turn.failed') {
        const summary = redactSecretText(ev.error || 'Background task failed.').slice(0, 260);
        transport.pushWorkerMilestone({
          kind: 'turn.failed',
          sessionId: activeSessionId,
          summary,
          timestamp: ev.timestamp,
        });
        sendSafeJson(clientWs, {
          type: 'live.milestone',
          sessionId: activeSessionId,
          kind: 'turn.failed',
          summary,
          timestamp: ev.timestamp,
        });
      }
    });

    clientWs.on('message', (data, isBinary) => {
      if (cleanedUp) return;

      if (isBinary) {
        const bytes = Buffer.isBuffer(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : Array.isArray(data)
              ? new Uint8Array(Buffer.concat(data))
              : new Uint8Array(0);
        if (bytes.byteLength > 0) {
          transport.sendAudioFrame({
            pcm16: bytes,
            sampleRateHz: GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ,
            channels: 1,
            timestamp: Date.now(),
          });
        }
        return;
      }

      const rawText = Buffer.isBuffer(data)
        ? data.toString('utf8')
        : typeof data === 'string'
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data).toString('utf8')
            : '';
      if (!rawText) return;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        return;
      }

      const msgType = typeof parsed.type === 'string' ? parsed.type : '';
      if (msgType === 'audio.input' && typeof parsed.data === 'string' && parsed.data) {
        const rate =
          typeof parsed.sampleRateHz === 'number' && Number.isFinite(parsed.sampleRateHz)
            ? parsed.sampleRateHz
            : GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ;
        transport.sendAudioFrame({
          pcm16: parsed.data,
          sampleRateHz: rate,
          channels: 1,
          timestamp: Date.now(),
        });
      } else if (msgType === 'audio.interrupt') {
        transport.interruptOutput();
      } else if (msgType === 'session.switch' && typeof parsed.sessionId === 'string') {
        const candidateId = parsed.sessionId.trim();
        if (candidateId && deps.host.getSession(candidateId)) {
          activeSessionId = candidateId;
          sendSafeJson(clientWs, {
            type: 'session.switched',
            sessionId: activeSessionId,
          });
        }
      } else if (msgType === 'ping') {
        sendSafeJson(clientWs, {
          type: 'pong',
          timestamp: Date.now(),
        });
      }
    });

    try {
      await transport.attach(
        {
          sessionId: activeSessionId,
          inputSampleRateHz: GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ,
          outputSampleRateHz: GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ,
          ...(voiceName ? { voiceName } : {}),
        },
        () =>
          deps.host.getLiveExecutionSnapshot(activeSessionId, {
            includeStageFrame: false,
          }),
      );
    } catch (err) {
      if (!cleanedUp) {
        sendSafeJson(clientWs, {
          type: 'live.error',
          code: 'attach_failed',
          error: redactSecretText(err instanceof Error ? err.message : String(err)),
        });
        await teardownClient();
      }
      return;
    }

    if (cleanedUp) {
      await transport.detach().catch(() => undefined);
      return;
    }

    // Stream 1 FPS desktop stage frames directly from host ShadowCompositor (< 44 KiB JPEG)
    const visionIntervalMs = Math.max(
      250,
      deps.stageVisionIntervalMs ?? STAGE_VISION_INTERVAL_MS,
    );
    stageVisionTimer = setInterval(() => {
      if (cleanedUp || stageVisionInFlight || !transport.connected) return;
      stageVisionInFlight = true;
      void captureCompactStageJpeg(activeSessionId)
        .then((frame) => {
          if (frame && !cleanedUp && transport.connected) {
            transport.sendVideoFrame(frame);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          stageVisionInFlight = false;
        });
    }, visionIntervalMs);
    stageVisionTimer.unref?.();
  };

  return {
    path: MANAGED_LIVE_WS_PATH,
    handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): boolean {
      if (url.pathname !== MANAGED_LIVE_WS_PATH) {
        return false;
      }
      if (closed) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
        socket.destroy();
        return true;
      }

      const remoteAddr = req.socket?.remoteAddress;
      if (
        !isAllowedLiveWebSocketOrigin(
          req.headers.origin,
          deps.getServerPort(),
          deps.extraAllowedOrigins ?? [],
          remoteAddr,
        )
      ) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return true;
      }

      const auth = deps.authenticateRequest(req, url);
      if (!auth) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return true;
      }
      if (!auth.canControl) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return true;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        void handleClientConnection(ws, url);
      });
      return true;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      const cleanups = Array.from(activeClientCleanups);
      activeClientCleanups.clear();
      await Promise.allSettled(cleanups.map((fn) => fn()));
      await new Promise<void>((resolveClose) => {
        wss.close(() => resolveClose());
      });
    },
  };
}

/**
 * Convenience standalone upgrade binder when attaching `/api/managed/live` directly to an
 * `http.Server` instance.
 */
export function attachManagedLiveWebSocketUpgrade(
  httpServer: HttpServer,
  deps: ManagedLiveWebSocketDeps,
): ManagedLiveWebSocketController {
  const controller = createManagedLiveWebSocketController(deps);
  httpServer.on('upgrade', (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://127.0.0.1:${deps.getServerPort() || 80}`);
    } catch {
      return;
    }
    controller.handleUpgrade(req, socket, head, url);
  });
  return controller;
}

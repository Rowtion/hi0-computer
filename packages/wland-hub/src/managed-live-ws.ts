import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { attachServerErrorGuard, guardProxySocket } from './emitter-lifecycle.js';
import {
  authorizeLiveUpgradeRequest,
  DEFAULT_LIVE_WS_BACKPRESSURE_HARD_BYTES,
  DEFAULT_LIVE_WS_BACKPRESSURE_SOFT_BYTES,
  DEFAULT_LIVE_WS_HEARTBEAT_INTERVAL_MS,
  DEFAULT_LIVE_WS_HEARTBEAT_MAX_MISSED_PONGS,
  isAllowedLiveWebSocketOrigin,
  isLoopbackRemoteAddress,
  MANAGED_LIVE_WS_PATH,
  MAX_LIVE_WS_PAYLOAD_BYTES,
  startLiveWsHeartbeatTimer,
  type LiveClientBridge,
  type ManagedLiveRequestAuth,
} from './live/live-ws-gateway.js';
import {
  canonicalizeReflexKey,
  isExplicitWindowCloseIntent,
  isExplicitWorkerStopIntent,
  LiveActionArbiter,
  matchInstantCasualPlayReflex,
  matchInstantInteractiveControlReflex,
  parseInstantDirectionalKeys,
  type InstantInteractiveControlMatch,
} from './live/live-action-arbiter.js';
import { LiveBootstrapOrchestrator } from './live/live-bootstrap-orchestrator.js';
import { LiveImBridge } from './live/live-im-bridge.js';
import {
  runLiveClientSession,
  type ManagedLiveWebSocketDeps,
} from './live/live-session-controller.js';
import { LiveUiSynthesisBridge } from './live/live-ui-synthesis-bridge.js';
import {
  downscaleJpegForLiveVision,
  LiveVisionStreamer,
  type LiveVisionState,
} from './live/live-vision-streamer.js';

export {
  MANAGED_LIVE_WS_PATH,
  isLoopbackRemoteAddress,
  isAllowedLiveWebSocketOrigin,
  canonicalizeReflexKey,
  parseInstantDirectionalKeys,
  matchInstantCasualPlayReflex,
  matchInstantInteractiveControlReflex,
  isExplicitWindowCloseIntent,
  isExplicitWorkerStopIntent,
  downscaleJpegForLiveVision,
  LiveActionArbiter,
  LiveImBridge,
  LiveBootstrapOrchestrator,
  LiveUiSynthesisBridge,
  LiveVisionStreamer,
  type ManagedLiveRequestAuth,
  type ManagedLiveWebSocketDeps,
  type InstantInteractiveControlMatch,
  type LiveVisionState,
};

export interface ManagedLiveWebSocketController {
  readonly path: string;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): boolean;
  switchActiveVoice(nextVoice: string, options?: { announce?: boolean }): Promise<number>;
  notifyActiveSessions(text: string): number;
  abortSyntheses(filter?: { outputId?: string; title?: string }): number;
  sendStageControl(
    payload: { action: 'set_volume' | 'end_voice'; volume?: number; muted?: boolean },
    sessionId?: string,
  ): number;
  close(): Promise<void>;
}

/**
 * Thin assembly entry point for `/api/managed/live` WebSocket & WebRTC signaling controller.
 * Delegates all live control-plane logic to focused modules under `./live/*`:
 * - `live-ws-gateway.ts` (Origin/Auth, heartbeat, backpressure, strict JSON decode)
 * - `live-action-arbiter.ts` (Single-authority action arbiter + objective evidence gate)
 * - `live-im-bridge.ts` (Unified `main` timeline + delegated Task Desktop milestones)
 * - `live-bootstrap-orchestrator.ts` (Single-shot 4-Act awakening without watchdog retries)
 * - `live-ui-synthesis-bridge.ts` (Dual-engine HTML/hi0-ui synthesis & Artifact publishing)
 * - `live-vision-streamer.ts` (Event-driven dirty-frame vision gate + 30s Idle Standby)
 */
export function createManagedLiveWebSocketController(
  deps: ManagedLiveWebSocketDeps,
): ManagedLiveWebSocketController {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_LIVE_WS_PAYLOAD_BYTES,
  });
  attachServerErrorGuard(wss, {
    subsystem: 'managed-live-ws',
    operation: 'wss',
  });

  const heartbeatIntervalMs =
    typeof deps.heartbeatIntervalMs === 'number' &&
    Number.isFinite(deps.heartbeatIntervalMs) &&
    deps.heartbeatIntervalMs >= 0
      ? deps.heartbeatIntervalMs
      : DEFAULT_LIVE_WS_HEARTBEAT_INTERVAL_MS;
  const heartbeatMaxMissedPongs =
    typeof deps.heartbeatMaxMissedPongs === 'number' &&
    Number.isFinite(deps.heartbeatMaxMissedPongs) &&
    deps.heartbeatMaxMissedPongs >= 1
      ? Math.floor(deps.heartbeatMaxMissedPongs)
      : DEFAULT_LIVE_WS_HEARTBEAT_MAX_MISSED_PONGS;
  const backpressureSoftBytes =
    typeof deps.wsBackpressureSoftBytes === 'number' &&
    Number.isFinite(deps.wsBackpressureSoftBytes) &&
    deps.wsBackpressureSoftBytes >= 0
      ? deps.wsBackpressureSoftBytes
      : DEFAULT_LIVE_WS_BACKPRESSURE_SOFT_BYTES;
  const rawBackpressureHardBytes =
    typeof deps.wsBackpressureHardBytes === 'number' &&
    Number.isFinite(deps.wsBackpressureHardBytes) &&
    deps.wsBackpressureHardBytes >= 0
      ? deps.wsBackpressureHardBytes
      : DEFAULT_LIVE_WS_BACKPRESSURE_HARD_BYTES;
  const backpressureHardBytes = Math.max(backpressureSoftBytes, rawBackpressureHardBytes);

  const activeBridges = new Set<LiveClientBridge>();
  const activeBridgesBySessionId = new Map<string, LiveClientBridge>();
  const activeClientCleanups = new Set<() => Promise<void>>();
  const activeVoiceSwitchers = new Set<
    (nextVoice: string, options?: { announce?: boolean }) => Promise<boolean>
  >();
  const activeSessionNotifiers = new Set<(text: string) => boolean>();
  const activeSynthesisAborters = new Set<
    (filter?: { outputId?: string; title?: string }) => number
  >();
  const activeStageControllers = new Set<
    (
      payload: { action: 'set_volume' | 'end_voice'; volume?: number; muted?: boolean },
      targetSessionId?: string,
    ) => boolean
  >();
  let closed = false;

  const bindBridgeToSession = async (
    bridge: LiveClientBridge,
    nextSessionId: string,
  ): Promise<void> => {
    const prevSessionId = bridge.sessionId;
    if (prevSessionId && prevSessionId !== nextSessionId) {
      if (activeBridgesBySessionId.get(prevSessionId) === bridge) {
        activeBridgesBySessionId.delete(prevSessionId);
      }
    }
    const existing = activeBridgesBySessionId.get(nextSessionId);
    bridge.sessionId = nextSessionId;
    activeBridgesBySessionId.set(nextSessionId, bridge);
    const toSupersede = new Set<LiveClientBridge>();
    if (existing && existing !== bridge) {
      toSupersede.add(existing);
    }
    if (bridge.autoAssignedLiveSession) {
      for (const other of activeBridges) {
        if (other !== bridge && other.autoAssignedLiveSession) {
          toSupersede.add(other);
        }
      }
    }
    for (const stale of toSupersede) {
      await stale.teardown({
        code: 4409,
        reason: 'Superseded by a newer live voice connection for this session',
      });
    }
  };

  const heartbeatTimer = startLiveWsHeartbeatTimer({
    intervalMs: heartbeatIntervalMs,
    maxMissedPongs: heartbeatMaxMissedPongs,
    isClosed: () => closed,
    getBridges: () => activeBridges,
  });

  const registryHooks = {
    backpressureSoftBytes,
    backpressureHardBytes,
    bindBridgeToSession,
    registerBridge: (bridge: LiveClientBridge) => {
      activeBridges.add(bridge);
    },
    unregisterBridge: (bridge: LiveClientBridge) => {
      activeBridges.delete(bridge);
      if (activeBridgesBySessionId.get(bridge.sessionId) === bridge) {
        activeBridgesBySessionId.delete(bridge.sessionId);
      }
    },
    registerCleanup: (fn: () => Promise<void>) => {
      activeClientCleanups.add(fn);
    },
    unregisterCleanup: (fn: () => Promise<void>) => {
      activeClientCleanups.delete(fn);
    },
    registerVoiceSwitcher: (
      fn: (nextVoice: string, options?: { announce?: boolean }) => Promise<boolean>,
    ) => {
      activeVoiceSwitchers.add(fn);
    },
    unregisterVoiceSwitcher: (
      fn: (nextVoice: string, options?: { announce?: boolean }) => Promise<boolean>,
    ) => {
      activeVoiceSwitchers.delete(fn);
    },
    registerSessionNotifier: (fn: (text: string) => boolean) => {
      activeSessionNotifiers.add(fn);
    },
    unregisterSessionNotifier: (fn: (text: string) => boolean) => {
      activeSessionNotifiers.delete(fn);
    },
    registerSynthesisAborter: (fn: (filter?: { outputId?: string; title?: string }) => number) => {
      activeSynthesisAborters.add(fn);
    },
    unregisterSynthesisAborter: (
      fn: (filter?: { outputId?: string; title?: string }) => number,
    ) => {
      activeSynthesisAborters.delete(fn);
    },
    registerStageController: (
      fn: (
        payload: { action: 'set_volume' | 'end_voice'; volume?: number; muted?: boolean },
        targetSessionId?: string,
      ) => boolean,
    ) => {
      activeStageControllers.add(fn);
    },
    unregisterStageController: (
      fn: (
        payload: { action: 'set_volume' | 'end_voice'; volume?: number; muted?: boolean },
        targetSessionId?: string,
      ) => boolean,
    ) => {
      activeStageControllers.delete(fn);
    },
  };

  return {
    path: MANAGED_LIVE_WS_PATH,
    handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): boolean {
      if (url.pathname !== MANAGED_LIVE_WS_PATH && url.pathname !== '/ws/gemini/live') {
        return false;
      }
      if (closed) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
        socket.destroy();
        return true;
      }

      const authResult = authorizeLiveUpgradeRequest(req, url, deps);
      if (!authResult.ok) {
        const phrase = authResult.status === 401 ? 'Unauthorized' : 'Forbidden';
        console.error(`[hi0-live] WS upgrade rejected ${authResult.message}`);
        socket.write(`HTTP/1.1 ${authResult.status} ${phrase}\r\n\r\n`);
        socket.destroy();
        return true;
      }

      const completeUpgrade = () => {
        if (closed || socket.destroyed || !socket.writable) {
          if (!socket.destroyed) {
            try {
              socket.destroy();
            } catch {
              // Ignore
            }
          }
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          void runLiveClientSession(ws, url, deps, registryHooks);
        });
      };

      if (deps.ensureVaultReady) {
        const onPreUpgradeError = () => {};
        socket.on('error', onPreUpgradeError);
        void deps
          .ensureVaultReady()
          .catch(() => false)
          .finally(() => {
            socket.off('error', onPreUpgradeError);
            completeUpgrade();
          });
      } else {
        completeUpgrade();
      }
      return true;
    },
    async switchActiveVoice(
      nextVoice: string,
      options?: { announce?: boolean },
    ): Promise<number> {
      if (closed || activeVoiceSwitchers.size === 0) return 0;
      const results = await Promise.allSettled(
        Array.from(activeVoiceSwitchers).map((fn) => fn(nextVoice, options)),
      );
      return results.filter((r) => r.status === 'fulfilled' && r.value).length;
    },
    notifyActiveSessions(text: string): number {
      if (closed || activeSessionNotifiers.size === 0) return 0;
      let count = 0;
      for (const fn of Array.from(activeSessionNotifiers)) {
        if (fn(text)) count += 1;
      }
      return count;
    },
    abortSyntheses(filter?: { outputId?: string; title?: string }): number {
      if (closed || activeSynthesisAborters.size === 0) return 0;
      let count = 0;
      for (const fn of Array.from(activeSynthesisAborters)) {
        count += fn(filter);
      }
      return count;
    },
    sendStageControl(
      payload: { action: 'set_volume' | 'end_voice'; volume?: number; muted?: boolean },
      sessionId?: string,
    ): number {
      if (closed || activeStageControllers.size === 0) return 0;
      let count = 0;
      for (const fn of Array.from(activeStageControllers)) {
        if (fn(payload, sessionId)) count += 1;
      }
      if (count === 0 && sessionId) {
        for (const fn of Array.from(activeStageControllers)) {
          if (fn(payload)) count += 1;
        }
      }
      return count;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
      }
      const cleanups = Array.from(activeClientCleanups);
      activeClientCleanups.clear();
      await Promise.allSettled(cleanups.map((fn) => fn()));
      activeBridges.clear();
      activeBridgesBySessionId.clear();
      await new Promise<void>((resolveClose) => {
        wss.close(() => resolveClose());
      });
    },
  };
}

export function attachManagedLiveWebSocketUpgrade(
  httpServer: HttpServer,
  deps: ManagedLiveWebSocketDeps,
): ManagedLiveWebSocketController {
  const controller = createManagedLiveWebSocketController(deps);
  httpServer.on('upgrade', (req, socket, head) => {
    guardProxySocket(socket, {
      subsystem: 'managed-live-ws',
      operation: 'upgrade-socket',
    });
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

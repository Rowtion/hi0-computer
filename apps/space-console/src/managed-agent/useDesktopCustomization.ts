import { useCallback, useEffect, useSyncExternalStore } from 'react';
import {
  DEFAULT_SHELL_STYLE,
  type DesktopWidgetFeedEntry,
  type DesktopWidgetItem as ProtocolDesktopWidgetItem,
  type DesktopWidgetKind,
  type DesktopWidgetSlot,
  type DesktopWidgetTone,
  type Hi0ShellStyleInput,
  type Hi0ShellStyleSpec,
} from '@hi0/protocol';
import {
  appendViewerTokenToUrl,
  hubFetch,
  onMcpViewerTokenChange,
} from '../lib/hub-auth';
import {
  DEFAULT_ORB_STYLE,
  normalizeClientOrbStyle,
  type AgentOrbStyle,
} from './orb-style';
import {
  applyServerScheduledTasksSnapshot,
  refreshActivityScheduledTasks,
} from './activity-sidebar-store';
import type { Hi0UiDocument } from './intelligent-ui-compiler';

export type {
  DesktopWidgetFeedEntry,
  DesktopWidgetKind,
  DesktopWidgetSlot,
  DesktopWidgetTone,
};

export type DesktopWidgetItem = ProtocolDesktopWidgetItem<Hi0UiDocument>;

export interface DesktopCustomizationSnapshot {
  loaded: boolean;
  updatedAt: number;
  orbStyle: AgentOrbStyle;
  shellStyle: Hi0ShellStyleSpec;
  widgets: readonly DesktopWidgetItem[];
}

const INITIAL_DESKTOP_SNAPSHOT: DesktopCustomizationSnapshot = {
  loaded: false,
  updatedAt: 0,
  orbStyle: DEFAULT_ORB_STYLE,
  shellStyle: DEFAULT_SHELL_STYLE,
  widgets: [],
};

let desktopSnap: DesktopCustomizationSnapshot = INITIAL_DESKTOP_SNAPSHOT;
const listeners = new Set<() => void>();
let activeLeases = 0;
let sseAbort: AbortController | null = null;
let reconnectTimer: number | null = null;
let tokenUnsub: (() => void) | null = null;

function setDesktopSnap(next: DesktopCustomizationSnapshot): void {
  desktopSnap = next;
  for (const fn of listeners) fn();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function getSnapshot(): DesktopCustomizationSnapshot {
  return desktopSnap;
}

function applyServerState(raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;
  const obj = raw as {
    updatedAt?: number;
    orbStyle?: Partial<AgentOrbStyle>;
    shellStyle?: Partial<Hi0ShellStyleSpec>;
    widgets?: DesktopWidgetItem[];
  };
  setDesktopSnap({
    loaded: true,
    updatedAt: typeof obj.updatedAt === 'number' ? obj.updatedAt : Date.now(),
    orbStyle: normalizeClientOrbStyle(obj.orbStyle ?? desktopSnap.orbStyle),
    shellStyle: obj.shellStyle
      ? { ...DEFAULT_SHELL_STYLE, ...desktopSnap.shellStyle, ...obj.shellStyle }
      : desktopSnap.shellStyle,
    widgets: Array.isArray(obj.widgets) ? obj.widgets : desktopSnap.widgets,
  });
}

export async function refreshDesktopCustomization(): Promise<void> {
  try {
    const res = await hubFetch('/api/managed/desktop', { cache: 'no-store' });
    if (!res.ok) return;
    const data = (await res.json()) as { ok?: boolean; state?: unknown };
    if (data.ok && data.state) {
      applyServerState(data.state);
    }
  } catch {
    // Hub temporarily unreachable
  }
}

export async function patchDesktopCustomization(patch: {
  orbStyle?: Partial<AgentOrbStyle>;
  shellStyle?: Hi0ShellStyleInput;
  resetShellStyle?: boolean;
  upsertWidget?: Partial<DesktopWidgetItem>;
  removeWidgetId?: string;
  clearWidgets?: boolean;
}): Promise<void> {
  try {
    const res = await hubFetch('/api/managed/desktop', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!res.ok) return;
    const data = (await res.json()) as { ok?: boolean; state?: unknown };
    if (data.ok && data.state) {
      applyServerState(data.state);
    }
  } catch {
    // Ignore transient network errors
  }
}

function stopDesktopSse(): void {
  if (reconnectTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (sseAbort) {
    sseAbort.abort();
    sseAbort = null;
  }
}

function startDesktopSse(): void {
  if (typeof window === 'undefined' || sseAbort || activeLeases <= 0) return;
  const controller = new AbortController();
  sseAbort = controller;

  const run = async () => {
    try {
      const url = appendViewerTokenToUrl('/api/managed/desktop/events');
      const res = await hubFetch(url, {
        headers: { Accept: 'text/event-stream' },
        signal: controller.signal,
        timeoutMs: null,
      });
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!controller.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sepIdx = buffer.indexOf('\n\n');
        while (sepIdx !== -1) {
          const block = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          sepIdx = buffer.indexOf('\n\n');
          for (const line of block.split('\n')) {
            if (line.startsWith('data:')) {
              const jsonText = line.slice(5).trim();
              if (!jsonText) continue;
              try {
                const parsed = JSON.parse(jsonText) as {
                  type?: string;
                  state?: unknown;
                  tasks?: unknown;
                };
                if (parsed.type === 'desktop.updated' && parsed.state) {
                  applyServerState(parsed.state);
                } else if (parsed.type === 'schedules.updated' && Array.isArray(parsed.tasks)) {
                  applyServerScheduledTasksSnapshot(parsed.tasks);
                }
              } catch {
                // Ignore malformed frame
              }
            }
          }
        }
      }
    } catch {
      // Reconnect below
    } finally {
      if (sseAbort === controller) {
        sseAbort = null;
      }
      if (!controller.signal.aborted && activeLeases > 0 && typeof window !== 'undefined') {
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          startDesktopSse();
        }, 2000);
      }
    }
  };

  void run();
}

function acquireDesktopLease(): () => void {
  activeLeases += 1;
  if (activeLeases === 1 && typeof window !== 'undefined') {
    void refreshDesktopCustomization();
    void refreshActivityScheduledTasks();
    startDesktopSse();
    tokenUnsub = onMcpViewerTokenChange(() => {
      stopDesktopSse();
      void refreshDesktopCustomization();
      void refreshActivityScheduledTasks();
      startDesktopSse();
    });
  }
  return () => {
    activeLeases = Math.max(0, activeLeases - 1);
    if (activeLeases === 0) {
      stopDesktopSse();
      tokenUnsub?.();
      tokenUnsub = null;
    }
  };
}

export function useDesktopCustomization(enabled = true) {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (!enabled) return;
    return acquireDesktopLease();
  }, [enabled]);

  const updateOrbStyle = useCallback(
    (patch: Partial<AgentOrbStyle>) => patchDesktopCustomization({ orbStyle: patch }),
    [],
  );

  const updateShellStyle = useCallback(
    (patch: Partial<Hi0ShellStyleSpec>) => patchDesktopCustomization({ shellStyle: patch }),
    [],
  );

  const resetShellStyle = useCallback(
    () => patchDesktopCustomization({ resetShellStyle: true }),
    [],
  );

  const removeWidget = useCallback(
    (id: string) => patchDesktopCustomization({ removeWidgetId: id }),
    [],
  );

  const clearWidgets = useCallback(
    () => patchDesktopCustomization({ clearWidgets: true }),
    [],
  );

  const updateWidget = useCallback(
    (widget: Partial<DesktopWidgetItem> & { id: string }) =>
      patchDesktopCustomization({ upsertWidget: widget }),
    [],
  );

  const moveWidgetSlot = useCallback(
    (id: string, slot: DesktopWidgetSlot) =>
      patchDesktopCustomization({ upsertWidget: { id, slot } }),
    [],
  );

  return {
    ...snap,
    updateOrbStyle,
    updateShellStyle,
    resetShellStyle,
    removeWidget,
    clearWidgets,
    updateWidget,
    moveWidgetSlot,
    refresh: refreshDesktopCustomization,
  };
}

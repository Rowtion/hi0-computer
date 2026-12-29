import { useSyncExternalStore } from 'react';
import type { ChromaticCursorVariant } from '../components/ChromaticRingGlyph';

export type UserAgentCursorStyle = Exclude<ChromaticCursorVariant, 'full-chroma-blunt'>;

export const DEFAULT_AGENT_CURSOR_STYLE: UserAgentCursorStyle = 'saltlake-teal';

export const USER_AGENT_CURSOR_STYLES: readonly UserAgentCursorStyle[] = [
  'saltlake-teal',
  'saltlake-rose',
  'slate-precision',
  'minimal-dot',
  'full-chroma-sharp',
];

const STORAGE_KEY = 'hi0.agentCursorStyle.v1';

const VALID_STYLES = new Set<string>(USER_AGENT_CURSOR_STYLES);

export function normalizeAgentCursorStyle(raw: unknown): UserAgentCursorStyle {
  if (typeof raw === 'string') {
    const clean = raw.trim();
    if (VALID_STYLES.has(clean)) {
      return clean as UserAgentCursorStyle;
    }
  }
  return DEFAULT_AGENT_CURSOR_STYLE;
}

function readStoredStyle(): UserAgentCursorStyle {
  if (typeof window === 'undefined') return DEFAULT_AGENT_CURSOR_STYLE;
  try {
    return normalizeAgentCursorStyle(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return DEFAULT_AGENT_CURSOR_STYLE;
  }
}

let cachedStyle: UserAgentCursorStyle | null = null;
const listeners = new Set<() => void>();
let storageListenerAttached = false;

function getSnapshot(): UserAgentCursorStyle {
  if (cachedStyle === null) {
    cachedStyle = readStoredStyle();
  }
  return cachedStyle;
}

function getServerSnapshot(): UserAgentCursorStyle {
  return getSnapshot();
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function ensureStorageListener(): void {
  if (storageListenerAttached || typeof window === 'undefined') return;
  storageListenerAttached = true;
  window.addEventListener('storage', (ev: StorageEvent) => {
    if (ev.key !== STORAGE_KEY) return;
    const next = normalizeAgentCursorStyle(ev.newValue);
    if (next !== cachedStyle) {
      cachedStyle = next;
      notifyListeners();
    }
  });
}

function subscribe(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setAgentCursorStyle(next: unknown): UserAgentCursorStyle {
  const normalized = normalizeAgentCursorStyle(next);
  cachedStyle = normalized;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, normalized);
    } catch {
      // Ignore storage quota/privacy-mode errors
    }
  }
  notifyListeners();
  return normalized;
}

export function useAgentCursorStyle(): UserAgentCursorStyle {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/**
 * Single-direction cross-layer contracts for Hi0 Native Fusion (macOS / Windows native shells
 * orchestrating real Space Console views: floating corner orb, native artifact/browser/Wayland
 * windows, native Hi0 Home window, and dedicated native Settings window).
 */

export type FusionCorner = 'bottom-right' | 'bottom-left' | 'top-left' | 'top-right';

export type FusionWindowKind =
  | 'artifact'
  | 'browser'
  | 'wayland'
  | 'computer'
  | 'panel'
  | 'settings'
  | 'classic';

export type FusionPanelTab = 'works' | 'chat';

export type FusionRoute =
  | { mode: 'orb'; corner: FusionCorner }
  | { mode: 'browser' }
  | { mode: 'wayland'; surfaceKey: string }
  | { mode: 'computer' }
  | { mode: 'panel'; tab: FusionPanelTab }
  | { mode: 'settings' };

export interface FusionOrbBoundsPayload {
  width: number;
  height: number;
  corner?: FusionCorner;
  immediate?: boolean;
}

export interface FusionNativeDropFile {
  path: string;
  name: string;
  size?: number;
  mimeType?: string;
  base64?: string;
}

export interface FusionNativeDropPayload {
  files: FusionNativeDropFile[];
  urls: string[];
  text?: string;
}

export interface FusionNativeDragPayload {
  active: boolean;
}

export interface FusionOpenWindowPayload {
  kind: FusionWindowKind;
  windowId: string;
  title: string;
  urlPath: string;
  width?: number;
  height?: number;
  activeAiControl?: boolean;
}

export interface FusionWindowStatePayload {
  windowId: string;
  title?: string;
  activeAiControl?: boolean;
}

export interface FusionOrbContextMenuPayload {
  voiceActive: boolean;
  liveViewportOpen: boolean;
  corner: FusionCorner;
  activeTaskCount: number;
}

export interface FusionNativeBridge {
  readonly enabled: boolean;
  readonly corner: FusionCorner;
  setOrbBounds: (payload: FusionOrbBoundsPayload) => void;
  setCorner: (corner: FusionCorner) => void;
  openWindow: (payload: FusionOpenWindowPayload) => void;
  updateWindowState: (payload: FusionWindowStatePayload) => void;
  closeOrHideWindow: (windowId: string) => void;
  togglePanel: (tab?: FusionPanelTab) => void;
  hidePanel: () => void;
  openSettingsWindow: () => void;
  hideOrbToStandby: () => void;
  showOrbContextMenu: (payload: FusionOrbContextMenuPayload) => void;
  openClassicDesktop: () => void;
  focusOrbComposer: () => void;
  blurOrbComposer: () => void;
  setWakeWordEnabled?: (enabled: boolean) => void;
  setVoiceActive?: (active: boolean) => void;
  startOrbCornerDrag?: () => void;
}

const VALID_CORNERS = new Set<FusionCorner>([
  'bottom-right',
  'bottom-left',
  'top-left',
  'top-right',
]);

export function normalizeFusionCorner(raw: string | null | undefined): FusionCorner {
  const cleaned = (raw ?? '').trim().toLowerCase() as FusionCorner;
  return VALID_CORNERS.has(cleaned) ? cleaned : 'bottom-right';
}

export function normalizeFusionPanelTab(raw: string | null | undefined): FusionPanelTab {
  const cleaned = (raw ?? '').trim().toLowerCase();
  if (cleaned === 'chat') return 'chat';
  return 'works';
}

/**
 * Parse `?fusion=<orb|browser|wayland|computer|panel|settings>` query params into a discriminated union route.
 * Returns `null` when classic full Space Console should mount.
 */
export function resolveFusionRoute(search: string): FusionRoute | null {
  if (!search) return null;
  try {
    const params = new URLSearchParams(search);
    const mode = (params.get('fusion') ?? '').trim().toLowerCase();
    if (mode === 'orb') {
      return { mode: 'orb', corner: normalizeFusionCorner(params.get('corner')) };
    }
    if (mode === 'browser') {
      return { mode: 'browser' };
    }
    if (mode === 'wayland') {
      const surfaceKey = (params.get('surface') ?? '').trim();
      return { mode: 'wayland', surfaceKey };
    }
    if (mode === 'computer') {
      return { mode: 'computer' };
    }
    if (mode === 'panel') {
      return { mode: 'panel', tab: normalizeFusionPanelTab(params.get('tab')) };
    }
    if (mode === 'settings') {
      return { mode: 'settings' };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Validates and normalizes a `hi0-fusion-native-drop` payload dispatched from the native shell
 * to the corner orb WebView. Returns `null` when no valid files, URLs, or text are present.
 */
export function normalizeFusionNativeDropPayload(raw: unknown): FusionNativeDropPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const files: FusionNativeDropFile[] = [];
  if (Array.isArray(obj.files)) {
    for (const item of obj.files) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      const path = typeof entry.path === 'string' ? entry.path.trim() : '';
      const name = typeof entry.name === 'string' ? entry.name.trim() : '';
      if (!path || !name) continue;
      const normalizedFile: FusionNativeDropFile = { path, name };
      if (typeof entry.size === 'number' && Number.isFinite(entry.size) && entry.size >= 0) {
        normalizedFile.size = Math.trunc(entry.size);
      }
      if (typeof entry.mimeType === 'string' && entry.mimeType.trim()) {
        normalizedFile.mimeType = entry.mimeType.trim();
      }
      if (typeof entry.base64 === 'string' && entry.base64.length > 0) {
        normalizedFile.base64 = entry.base64;
      }
      files.push(normalizedFile);
    }
  }

  const urls: string[] = [];
  if (Array.isArray(obj.urls)) {
    for (const rawUrl of obj.urls) {
      if (typeof rawUrl !== 'string') continue;
      const cleaned = rawUrl.trim();
      if (!cleaned) continue;
      if (/^(?:javascript|vbscript):/i.test(cleaned)) continue;
      urls.push(cleaned);
    }
  }

  const text =
    typeof obj.text === 'string' && obj.text.trim().length > 0 ? obj.text.trim() : undefined;

  if (files.length === 0 && urls.length === 0 && text === undefined) {
    return null;
  }

  return text !== undefined ? { files, urls, text } : { files, urls };
}

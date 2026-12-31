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
  | 'panel'
  | 'settings'
  | 'classic';

export type FusionPanelTab = 'works' | 'chat';

export type FusionRoute =
  | { mode: 'orb'; corner: FusionCorner }
  | { mode: 'browser' }
  | { mode: 'wayland'; surfaceKey: string }
  | { mode: 'panel'; tab: FusionPanelTab }
  | { mode: 'settings' };

export interface FusionOrbBoundsPayload {
  width: number;
  height: number;
  corner?: FusionCorner;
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
 * Parse `?fusion=<orb|browser|wayland|panel|settings>` query params into a discriminated union route.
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

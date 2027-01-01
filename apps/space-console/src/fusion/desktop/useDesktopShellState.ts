import type { DesktopShellStateDto } from '@hi0/protocol';
import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import { hubFetch } from '../../lib/hub-auth';
import { hubMutate } from '../../lib/hub-mutation';

const USER_STYLE_EL_ID = 'hi0-desktop-user-style';

export interface DesktopShellHookResult {
  state: DesktopShellStateDto | null;
  colorScheme: 'dark' | 'light';
  rootTokenStyle: CSSProperties;
  reloadDesktop: () => Promise<void>;
}

/**
 * Fetches `/api/desktop/state`, listens for `/ws/control` hot-reload ticks (`desktopRevision`),
 * projects active theme `--hi0-desk-*` CSS custom properties onto the desktop root, and injects
 * user-authored `/workspace/.desktop/style.css` overrides cleanly.
 */
export function useDesktopShellState(desktopRevision: number): DesktopShellHookResult {
  const [state, setState] = useState<DesktopShellStateDto | null>(null);

  const fetchState = useCallback(async () => {
    try {
      const res = await hubFetch('/api/desktop/state');
      if (!res.ok) return;
      const data = (await res.json()) as DesktopShellStateDto;
      if (data && data.theme && data.layout) {
        setState(data);
      }
    } catch {
      // Keep previous desktop state on transient network glitch
    }
  }, []);

  useEffect(() => {
    void fetchState();
  }, [fetchState, desktopRevision]);

  const reloadDesktop = useCallback(async () => {
    try {
      const res = await hubMutate('/api/desktop/reload', { method: 'POST', json: {} });
      if (res.ok) {
        const payload = res.data as { state?: DesktopShellStateDto };
        if (payload?.state) {
          setState(payload.state);
          return;
        }
      }
    } catch {
      // Fall back to direct state fetch
    }
    await fetchState();
  }, [fetchState]);

  const colorScheme: 'dark' | 'light' =
    state?.theme.colorScheme === 'light' ? 'light' : 'dark';

  // Enforce the desktop theme color scheme on the document root so host macOS light mode
  // never bleeds white titlebars or light-theme surfaces into Zero's Computer.
  useEffect(() => {
    document.documentElement.dataset.theme = colorScheme;
    document.documentElement.dataset.hi0Theme = colorScheme;
    document.documentElement.style.colorScheme = colorScheme;
  }, [colorScheme]);

  // Mount user-editable `/workspace/.desktop/style.css`
  useEffect(() => {
    const cssText = state?.styleCss ?? '';
    let styleEl = document.getElementById(USER_STYLE_EL_ID) as HTMLStyleElement | null;
    if (!cssText.trim()) {
      styleEl?.remove();
      return;
    }
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = USER_STYLE_EL_ID;
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = cssText;
    return () => {
      document.getElementById(USER_STYLE_EL_ID)?.remove();
    };
  }, [state?.styleCss]);

  const rootTokenStyle = useMemo<CSSProperties>(() => {
    const tokens = state?.theme.tokens;
    if (!tokens) return {};
    const styleObj: Record<string, string> = {};
    for (const [k, v] of Object.entries(tokens)) {
      if (k.startsWith('--hi0-desk-') && typeof v === 'string') {
        styleObj[k] = v;
      }
    }
    return styleObj as CSSProperties;
  }, [state?.theme.tokens]);

  return { state, colorScheme, rootTokenStyle, reloadDesktop };
}

import type { CompiledDesktopWidget, ControlState } from '@hi0/protocol';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { appendViewerTokenToUrl } from '../../lib/hub-auth';

export interface DesktopWidgetSdk {
  readonly locale: string;
  readonly themeId: string;
  readonly colorScheme: 'dark' | 'light';
  readonly controlState: ControlState;
  readonly agentActivity: string | null;
  readonly windowCount: number;
}

export type DesktopWidgetAction =
  | { action: 'launchApp'; appId: string }
  | { action: 'openUrl'; url: string }
  | { action: 'reloadDesktop' };

interface WidgetInteractiveRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

function parseInteractiveRect(raw: unknown): WidgetInteractiveRect | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const left = typeof r.left === 'number' && Number.isFinite(r.left) ? Math.max(0, r.left) : null;
  const top = typeof r.top === 'number' && Number.isFinite(r.top) ? Math.max(0, r.top) : null;
  const width =
    typeof r.width === 'number' && Number.isFinite(r.width) && r.width > 0
      ? Math.min(2400, r.width)
      : null;
  const height =
    typeof r.height === 'number' && Number.isFinite(r.height) && r.height > 0
      ? Math.min(1600, r.height)
      : null;
  if (left === null || top === null || width === null || height === null) return null;
  return { left, top, width, height };
}

function SandboxedWidgetFrame({
  widget,
  revision,
  sdk,
  tokens,
  onWidgetAction,
}: {
  widget: CompiledDesktopWidget;
  revision: number;
  sdk: DesktopWidgetSdk;
  tokens: Record<string, string>;
  onWidgetAction?: (action: DesktopWidgetAction) => void;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const onActionRef = useRef(onWidgetAction);
  onActionRef.current = onWidgetAction;
  const [interactiveRect, setInteractiveRect] = useState<WidgetInteractiveRect | null>(null);

  const src = useMemo(
    () =>
      appendViewerTokenToUrl(
        `/api/desktop/widget/${encodeURIComponent(widget.id)}.html?v=${revision}`,
      ),
    [widget.id, revision],
  );

  const pushState = useCallback(() => {
    try {
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'hi0-desktop-sdk', sdk, tokens },
        '*',
      );
    } catch {
      // Ignore postMessage before frame ready
    }
  }, [sdk, tokens]);

  useEffect(() => {
    pushState();
    const onMessage = (ev: MessageEvent) => {
      if (ev.source !== iframeRef.current?.contentWindow) return;
      const data = ev.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object') return;

      if (data.type === 'hi0-desktop-widget-ready') {
        pushState();
        return;
      }

      if (data.type === 'hi0-desktop-widget-bounds') {
        setInteractiveRect(data.interactive === true ? parseInteractiveRect(data.rect) : null);
        return;
      }

      if (data.type === 'hi0-desktop-widget-action') {
        const act = data.action;
        if (act === 'launchApp' && typeof data.appId === 'string' && data.appId.trim()) {
          onActionRef.current?.({ action: 'launchApp', appId: data.appId.trim().slice(0, 128) });
        } else if (
          act === 'openUrl' &&
          typeof data.url === 'string' &&
          /^https?:\/\//i.test(data.url.trim())
        ) {
          onActionRef.current?.({ action: 'openUrl', url: data.url.trim().slice(0, 2048) });
        } else if (act === 'reloadDesktop') {
          onActionRef.current?.({ action: 'reloadDesktop' });
        }
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [pushState]);

  const clipStyle: CSSProperties | undefined = interactiveRect
    ? {
        clipPath: `inset(${interactiveRect.top}px calc(100% - ${interactiveRect.left + interactiveRect.width}px) calc(100% - ${interactiveRect.top + interactiveRect.height}px) ${interactiveRect.left}px)`,
      }
    : undefined;

  return (
    <iframe
      ref={iframeRef}
      className="hi0-desk-widget-frame"
      data-interactive={interactiveRect ? 'true' : 'false'}
      style={clipStyle}
      title={widget.id}
      src={src}
      sandbox="allow-scripts"
      onLoad={pushState}
    />
  );
}

export interface DesktopWidgetSandboxProps {
  widgets: readonly CompiledDesktopWidget[];
  revision: number;
  tokens: Record<string, string>;
  layer: 'bottom' | 'overlay';
  sdk: DesktopWidgetSdk;
  onWidgetAction?: (action: DesktopWidgetAction) => void;
}

/**
 * Layer 1 (Bottom) / Layer 4 (Overlay) sandboxed widget host for `/workspace/.desktop/widgets/*.tsx`.
 * Each widget runs inside an opaque-origin `<iframe sandbox="allow-scripts">` (zero
 * `allow-same-origin`, zero `'unsafe-eval'`, strictly unable to access `window.hi0Native`), receiving
 * `useDesktopSdk()` state and dispatching only allowlisted `postMessage` actions.
 */
export function DesktopWidgetSandbox({
  widgets,
  revision,
  tokens,
  layer,
  sdk,
  onWidgetAction,
}: DesktopWidgetSandboxProps) {
  const layerWidgets = useMemo(
    () => widgets.filter((w) => w.layer === layer && Boolean(w.compiledCode)),
    [widgets, layer],
  );

  if (layerWidgets.length === 0) return null;

  return (
    <div
      className="hi0-desk-widget-layer"
      data-layer={layer}
      data-testid={`desktop-widget-layer-${layer}`}
    >
      {layerWidgets.map((widget) => (
        <SandboxedWidgetFrame
          key={`${widget.id}:${revision}`}
          widget={widget}
          revision={revision}
          sdk={sdk}
          tokens={tokens}
          onWidgetAction={onWidgetAction}
        />
      ))}
    </div>
  );
}

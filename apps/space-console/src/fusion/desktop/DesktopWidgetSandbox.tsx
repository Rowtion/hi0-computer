import type { CompiledDesktopWidget, ControlState } from '@hi0/protocol';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { appendViewerTokenToUrl } from '../../lib/hub-auth';

export interface DesktopWidgetSdk {
  readonly locale: string;
  readonly themeId: string;
  readonly colorScheme: 'dark' | 'light';
  readonly controlState: ControlState;
  readonly agentActivity: string | null;
  readonly windowCount: number;
  readonly ambient: {
    readonly temperatureLabel: string;
    readonly humidityLabel: string;
  };
}

function SandboxedWidgetFrame({
  widget,
  revision,
  sdk,
  tokens,
}: {
  widget: CompiledDesktopWidget;
  revision: number;
  sdk: DesktopWidgetSdk;
  tokens: Record<string, string>;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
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
      if (
        ev.source === iframeRef.current?.contentWindow &&
        ev.data?.type === 'hi0-desktop-widget-ready'
      ) {
        pushState();
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [pushState]);

  return (
    <iframe
      ref={iframeRef}
      className="hi0-desk-widget-frame"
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
}

/**
 * Layer 1 (Bottom) / Layer 4 (Overlay) sandboxed widget host for `/workspace/.desktop/widgets/*.tsx`.
 * Each widget runs inside an opaque-origin `<iframe sandbox="allow-scripts">` (zero
 * `allow-same-origin`, zero `'unsafe-eval'`, strictly unable to access `window.hi0Native`), receiving
 * only read-only `useDesktopSdk()` state via `postMessage`.
 */
export function DesktopWidgetSandbox({
  widgets,
  revision,
  tokens,
  layer,
  sdk,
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
        />
      ))}
    </div>
  );
}

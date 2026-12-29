import {
  AppWindow,
  Clock,
  Cpu,
  ExternalLink,
  FolderOutput,
  Globe,
  Image as ImageIcon,
  LayoutGrid,
  Maximize2,
  RotateCcw,
  Settings,
  Terminal,
  X,
} from 'lucide-react';
import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { sanitizeCustomWidgetHtml } from '@hi0/protocol';
import {
  ARTIFACT_IFRAME_ALLOW,
  getArtifactIframeSandbox,
  isDedicatedArtifactSubdomainUrl,
} from '../artifacts/artifact-url-helpers';
import { useArtifactsList } from '../artifacts/artifacts-list-store';
import { SurfaceErrorBoundary } from '../components/SurfaceErrorBoundary';
import { useI18n, type MessageKey } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { lazyWithReload } from '../lib/lazy-with-reload';
import { ChromeButton, DropdownMenu, InertLayer } from '../ui';
import { getRegisteredHi0UiRenderers } from './hi0-ui-compiler-registry';
import type { Hi0UiHostActionHandlers } from './intelligent-ui-actions';
import {
  patchDesktopCustomization,
  type DesktopWidgetItem,
  type DesktopWidgetSlot,
} from './useDesktopCustomization';

const LazyIntelligentUiDesktopWidget = lazyWithReload(() =>
  import('./IntelligentUiRenderer').then((m) => ({ default: m.IntelligentUiDesktopWidget })),
);

export interface DesktopWidgetLayerProps {
  widgets: readonly DesktopWidgetItem[];
  /** Softly recedes persistent ambient cards whenever foreground canvas, dashboard, or maximized windows take stage. */
  receded?: boolean;
  waylandReady: boolean;
  openWindowCount: number;
  outputsCount: number;
  onRemoveWidget: (id: string) => void;
  onMoveWidgetSlot?: (id: string, slot: DesktopWidgetSlot) => void;
  onClearWidgets?: () => void;
  onSendPrompt?: (prompt: string) => void;
  onLaunchBrowser: () => void;
  onLaunchTerminal: () => void;
  onOpenOutputs: () => void;
  onOpenWallpapers: () => void;
  onOpenSettings: () => void;
  onOpenAllApps: () => void;
  onLaunchAppById: (appId: string) => void;
  onOpenUrl: (url: string) => void;
  onOpenArtifact?: (artifactId: string, title?: string, previewUrl?: string | null) => void;
}

const SLOTS: readonly DesktopWidgetSlot[] = [
  'top-left',
  'middle-left',
  'bottom-left',
  'top-right',
  'middle-right',
  'bottom-right',
];

const SLOT_MATRIX_ORDER: readonly DesktopWidgetSlot[] = [
  'top-left',
  'top-right',
  'middle-left',
  'middle-right',
  'bottom-left',
  'bottom-right',
];

const SLOT_LABEL_KEY: Record<DesktopWidgetSlot, MessageKey> = {
  'top-left': 'managed.widgets.slot.topLeft',
  'middle-left': 'managed.widgets.slot.middleLeft',
  'bottom-left': 'managed.widgets.slot.bottomLeft',
  'top-right': 'managed.widgets.slot.topRight',
  'middle-right': 'managed.widgets.slot.middleRight',
  'bottom-right': 'managed.widgets.slot.bottomRight',
};

export const CUSTOM_WIDGET_IFRAME_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; media-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none';";

export const sanitizeCustomWidgetHtmlClient = sanitizeCustomWidgetHtml;

export function buildSandboxedHtmlDoc(rawHtml: string, isDarkTone: boolean): string {
  const fg = isDarkTone ? '#eaf0f7' : '#111318';
  const muted = isDarkTone ? '#92a2b4' : '#525866';
  const safeBody = sanitizeCustomWidgetHtmlClient(rawHtml);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/><meta http-equiv="Content-Security-Policy" content="${CUSTOM_WIDGET_IFRAME_CSP}"/><style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: transparent;
      color: ${fg};
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", sans-serif;
      font-size: 12.5px;
      line-height: 1.5;
      overflow: hidden;
    }
    .muted { color: ${muted}; }
  </style></head><body>${safeBody}</body></html>`;
}

function readDocumentTheme(): 'light' | 'dark' {
  return typeof document !== 'undefined' &&
    document.documentElement.getAttribute('data-theme') === 'dark'
    ? 'dark'
    : 'light';
}

export function DesktopWidgetLayer({
  widgets,
  receded = false,
  waylandReady,
  openWindowCount,
  outputsCount,
  onRemoveWidget,
  onMoveWidgetSlot,
  onClearWidgets,
  onSendPrompt,
  onLaunchBrowser,
  onLaunchTerminal,
  onOpenOutputs,
  onOpenWallpapers,
  onOpenSettings,
  onOpenAllApps,
  onLaunchAppById,
  onOpenUrl,
  onOpenArtifact,
}: DesktopWidgetLayerProps) {
  const { t, locale } = useI18n();
  const [now, setNow] = useState(() => new Date());
  const [slotPickerWidgetId, setSlotPickerWidgetId] = useState<string | null>(null);
  const [docTheme, setDocTheme] = useState<'light' | 'dark'>(() => readDocumentTheme());
  const artifactsList = useArtifactsList();
  const [artifactPreviewById, setArtifactPreviewById] = useState<Record<string, string>>({});

  useEffect(() => {
    const missingIds = widgets
      .filter((w) => w.kind === 'artifact-card' && w.artifactId)
      .map((w) => w.artifactId!)
      .filter(
        (id) =>
          !artifactPreviewById[id] &&
          !artifactsList.some((a) => a.id === id && Boolean(a.previewUrl)),
      );
    if (missingIds.length === 0) return;
    let cancelled = false;
    void import('../artifacts/artifact-api').then(({ getArtifactDetail }) => {
      if (cancelled) return;
      for (const id of missingIds) {
        void getArtifactDetail(id).then((res) => {
          if (!cancelled && res.ok && res.data.previewUrl) {
            const previewUrl = res.data.previewUrl;
            setArtifactPreviewById((prev) =>
              prev[id] === previewUrl ? prev : { ...prev, [id]: previewUrl },
            );
          }
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [artifactPreviewById, artifactsList, widgets]);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const sync = () => setDocTheme(readDocumentTheme());
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => obs.disconnect();
  }, []);

  const hasClock = useMemo(() => widgets.some((w) => w.kind === 'clock-card'), [widgets]);

  useEffect(() => {
    if (!hasClock) return;
    const timer = window.setInterval(() => setNow(new Date()), 15_000);
    return () => window.clearInterval(timer);
  }, [hasClock]);

  useEscapeLayer(Boolean(slotPickerWidgetId), ESCAPE_LAYER_PRIORITY.WIDGET_SLOT_PICKER, () => {
    setSlotPickerWidgetId(null);
  });

  const triggerQuickAction = useCallback(
    (rawId: string) => {
      const key = rawId.trim().toLowerCase();
      if (key === 'chromium' || key === 'browser' || key === 'web') {
        onLaunchBrowser();
      } else if (key === 'foot' || key === 'terminal' || key === 'term' || key === 'shell') {
        onLaunchTerminal();
      } else if (key === 'outputs' || key === 'files' || key === 'out') {
        onOpenOutputs();
      } else if (key === 'wallpapers' || key === 'walls' || key === 'wallpaper') {
        onOpenWallpapers();
      } else if (key === 'settings' || key === 'preferences') {
        onOpenSettings();
      } else if (key === 'apps' || key === 'launchpad') {
        onOpenAllApps();
      } else {
        onLaunchAppById(rawId);
      }
    },
    [
      onLaunchAppById,
      onLaunchBrowser,
      onLaunchTerminal,
      onOpenAllApps,
      onOpenOutputs,
      onOpenSettings,
      onOpenWallpapers,
    ],
  );

  const uiHostActions: Hi0UiHostActionHandlers = useMemo(
    () => ({
      onSendPrompt,
      onLaunchApp: (appId) => triggerQuickAction(appId),
      onOpenOutputs,
      onOpenWallpapers,
      onOpenSettings,
      onOpenUrl,
    }),
    [
      onOpenOutputs,
      onOpenSettings,
      onOpenUrl,
      onOpenWallpapers,
      onSendPrompt,
      triggerQuickAction,
    ],
  );

  const handleSelectSlot = useCallback(
    (widgetId: string, targetSlot: DesktopWidgetSlot) => {
      setSlotPickerWidgetId(null);
      if (onMoveWidgetSlot) {
        onMoveWidgetSlot(widgetId, targetSlot);
      } else {
        void patchDesktopCustomization({
          upsertWidget: { id: widgetId, slot: targetSlot },
        });
      }
    },
    [onMoveWidgetSlot],
  );

  // Day 0: Pure clean desktop — zero DOM nodes when no widgets exist!
  if (widgets.length === 0) {
    return null;
  }

  const bySlot = new Map<DesktopWidgetSlot, DesktopWidgetItem[]>();
  for (const slot of SLOTS) {
    bySlot.set(slot, []);
  }
  for (const w of widgets) {
    const slot = SLOTS.includes(w.slot) ? w.slot : 'top-left';
    bySlot.get(slot)!.push(w);
  }

  const quickActionMeta = (rawId: string) => {
    const key = rawId.trim().toLowerCase();
    if (key === 'chromium' || key === 'browser' || key === 'web') {
      return { icon: <Globe size={14} aria-hidden="true" />, label: t('managed.widgets.browser') };
    }
    if (key === 'foot' || key === 'terminal' || key === 'term' || key === 'shell') {
      return { icon: <Terminal size={14} aria-hidden="true" />, label: t('managed.widgets.terminal') };
    }
    if (key === 'outputs' || key === 'files' || key === 'out') {
      return {
        icon: <FolderOutput size={14} aria-hidden="true" />,
        label: t('managed.sidebar.tabOutputs'),
      };
    }
    if (key === 'wallpapers' || key === 'walls' || key === 'wallpaper') {
      return {
        icon: <ImageIcon size={14} aria-hidden="true" />,
        label: t('managed.widgets.wallpapers'),
      };
    }
    if (key === 'settings' || key === 'preferences') {
      return { icon: <Settings size={14} aria-hidden="true" />, label: t('catalog.app.settings') };
    }
    return { icon: <AppWindow size={14} aria-hidden="true" />, label: rawId };
  };

  const renderWidgetBody = (w: DesktopWidgetItem) => {
    const systemDark = docTheme === 'dark';
    const isDarkTone = w.tone === 'dark' || (w.tone === 'auto' && systemDark);

    switch (w.kind) {
      case 'intelligent-ui': {
        if (!w.ui) return null;
        const registered = getRegisteredHi0UiRenderers();
        if (registered) {
          const SyncWidget = registered.IntelligentUiDesktopWidget;
          return (
            <SyncWidget
              rawUi={w.ui}
              widgetId={w.id}
              titleOverride={w.title}
              subtitleOverride={w.subtitle}
              badgeOverride={w.badge}
              onAction={uiHostActions}
            />
          );
        }
        return (
          <Suspense fallback={null}>
            <LazyIntelligentUiDesktopWidget
              rawUi={w.ui}
              widgetId={w.id}
              titleOverride={w.title}
              subtitleOverride={w.subtitle}
              badgeOverride={w.badge}
              onAction={uiHostActions}
            />
          </Suspense>
        );
      }

      case 'system-stats': {
        const winPct = Math.min(100, Math.max(12, openWindowCount * 22 + (waylandReady ? 18 : 6)));
        const outPct = Math.min(100, Math.max(8, outputsCount * 14));
        return (
          <div className="hi0-dwidget__stats">
            <div className="hi0-dwidget__stat-head">
              <Cpu size={14} aria-hidden="true" />
              <span className="hi0-dwidget__stat-os">
                {w.title || 'Hi0 Linux · Wayland'}
              </span>
              <span
                className="hi0-dwidget__stat-pill"
                data-online={waylandReady}
              >
                {waylandReady ? '120 FPS' : 'Standby'}
              </span>
            </div>
            {w.subtitle ? <p className="hi0-dwidget__subtitle">{w.subtitle}</p> : null}
            <div className="hi0-dwidget__bars">
              <div className="hi0-dwidget__bar-row">
                <span>{t('managed.widgets.windows')}</span>
                <span className="tabular-nums">{openWindowCount}</span>
              </div>
              <div className="hi0-dwidget__bar-track">
                <div className="hi0-dwidget__bar-fill" style={{ width: `${winPct}%` }} />
              </div>
              <div className="hi0-dwidget__bar-row">
                <span>{t('managed.sidebar.tabOutputs')}</span>
                <span className="tabular-nums">{outputsCount}</span>
              </div>
              <div className="hi0-dwidget__bar-track">
                <div className="hi0-dwidget__bar-fill" style={{ width: `${outPct}%` }} />
              </div>
            </div>
          </div>
        );
      }

      case 'quick-apps': {
        const appIds =
          w.apps && w.apps.length > 0
            ? w.apps
            : ['chromium', 'foot', 'outputs', 'wallpapers', 'settings'];
        return (
          <div className="hi0-dwidget__apps">
            {w.title ? <div className="hi0-dwidget__title">{w.title}</div> : null}
            <div className="hi0-dwidget__app-list">
              {appIds.map((appId) => {
                const meta = quickActionMeta(appId);
                return (
                  <button
                    key={appId}
                    type="button"
                    className="hi0-dwidget__app-btn"
                    onClick={() => triggerQuickAction(appId)}
                  >
                    <span className="hi0-dwidget__app-icon">{meta.icon}</span>
                    <span className="hi0-dwidget__app-label">{meta.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        );
      }

      case 'feed-card': {
        const list = w.items ?? [];
        return (
          <div className="hi0-dwidget__feed">
            <div className="hi0-dwidget__head-row">
              <strong className="hi0-dwidget__title">{w.title || 'Live Feed'}</strong>
              {w.badge ? <span className="hi0-dwidget__badge">{w.badge}</span> : null}
            </div>
            {w.subtitle ? <p className="hi0-dwidget__subtitle">{w.subtitle}</p> : null}
            {list.length > 0 ? (
              <ul className="hi0-dwidget__feed-list">
                {list.map((item, idx) => (
                  <li key={`${idx}-${item.label}`} className="hi0-dwidget__feed-item">
                    {item.url ? (
                      <button
                        type="button"
                        className="hi0-dwidget__feed-link"
                        data-highlight={item.highlight || undefined}
                        onClick={() => onOpenUrl(item.url!)}
                      >
                        <span className="hi0-dwidget__feed-label">{item.label}</span>
                        <span className="hi0-dwidget__feed-meta">
                          {item.meta ? <span className="tabular-nums">{item.meta}</span> : null}
                          <ExternalLink size={11} aria-hidden="true" />
                        </span>
                      </button>
                    ) : (
                      <div
                        className="hi0-dwidget__feed-static"
                        data-highlight={item.highlight || undefined}
                      >
                        <span className="hi0-dwidget__feed-label">{item.label}</span>
                        {item.meta ? (
                          <span className="hi0-dwidget__feed-meta tabular-nums">{item.meta}</span>
                        ) : null}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        );
      }

      case 'clock-card': {
        const timeStr = now.toLocaleTimeString(locale === 'zh-Hans' ? 'zh-CN' : 'en-US', {
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        });
        const dateStr = now.toLocaleDateString(locale === 'zh-Hans' ? 'zh-CN' : 'en-US', {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
        });
        return (
          <div className="hi0-dwidget__clock">
            <div className="hi0-dwidget__clock-time tabular-nums">{timeStr}</div>
            <div className="hi0-dwidget__clock-date">
              <Clock size={12} aria-hidden="true" />
              <span>{w.title || dateStr}</span>
            </div>
            {w.subtitle ? <p className="hi0-dwidget__subtitle">{w.subtitle}</p> : null}
          </div>
        );
      }

      case 'custom-html': {
        return (
          <div className="hi0-dwidget__custom">
            {w.title ? <div className="hi0-dwidget__title">{w.title}</div> : null}
            <iframe
              title={w.title || w.id}
              sandbox=""
              referrerPolicy="no-referrer"
              className="hi0-dwidget__iframe"
              style={{ height: w.height ?? 140 }}
              srcDoc={buildSandboxedHtmlDoc(w.html || '', isDarkTone)}
            />
          </div>
        );
      }

      case 'artifact-card': {
        const artId = w.artifactId;
        const listed = artId ? artifactsList.find((a) => a.id === artId) : null;
        const previewUrl = (artId ? artifactPreviewById[artId] : null) ?? listed?.previewUrl ?? null;
        if (!artId || !previewUrl) {
          return (
            <div className="hi0-dwidget__artifact-empty">
              <span>{w.title || artId || 'Artifact'}</span>
            </div>
          );
        }
        return (
          <iframe
            title={w.title || listed?.title || artId}
            src={previewUrl}
            sandbox={getArtifactIframeSandbox(previewUrl)}
            allow={
              isDedicatedArtifactSubdomainUrl(previewUrl)
                ? ARTIFACT_IFRAME_ALLOW
                : undefined
            }
            className="hi0-dwidget__artifact-iframe"
            style={{ height: w.height ?? 480 }}
          />
        );
      }
    }
  };

  return (
    <InertLayer
      active={Boolean(receded)}
      className="hi0-dwidget-layer"
      data-receded={receded ? 'true' : undefined}
      role="region"
      aria-label={t('managed.widgets.layerAria')}
    >
      {SLOTS.map((slot) => {
        const list = bySlot.get(slot) ?? [];
        if (list.length === 0) return null;
        return (
          <div key={slot} className={`hi0-dwidget-slot hi0-dwidget-slot--${slot}`}>
            {list.map((w) => {
              const slotPickerOpen = slotPickerWidgetId === w.id;
              return (
                <section
                  key={w.id}
                  className="hi0-dwidget"
                  data-widget-id={w.id}
                  data-kind={w.kind}
                  data-tone={w.tone}
                  data-hi0-theme={
                    w.tone === 'dark' ? 'dark' : w.tone === 'light' ? 'light' : undefined
                  }
                  style={{
                    width: w.width ? `${w.width}px` : undefined,
                    transform:
                      w.offsetX || w.offsetY
                        ? `translate3d(${w.offsetX ?? 0}px, ${w.offsetY ?? 0}px, 0)`
                        : undefined,
                  }}
                >
                  <div className="hi0-dwidget__actions">
                    {w.kind === 'artifact-card' && w.artifactId && onOpenArtifact ? (
                      <ChromeButton
                        type="button"
                        className="hi0-dwidget__slot-btn hi0-icon-hit-24"
                        data-action="open-artifact-workbench"
                        aria-label={w.title || w.artifactId}
                        title={w.title || w.artifactId}
                        onClick={() => {
                          const listed = artifactsList.find((a) => a.id === w.artifactId);
                          const url =
                            artifactPreviewById[w.artifactId!] ?? listed?.previewUrl ?? null;
                          onOpenArtifact(w.artifactId!, w.title || listed?.title, url);
                        }}
                      >
                        <Maximize2 size={11.5} aria-hidden="true" />
                      </ChromeButton>
                    ) : null}
                    <DropdownMenu.Root
                      open={slotPickerOpen}
                      onOpenChange={(nextOpen) => setSlotPickerWidgetId(nextOpen ? w.id : null)}
                      modal={false}
                    >
                      <DropdownMenu.Trigger asChild>
                        <button
                          type="button"
                          className="hi0-dwidget__slot-btn hi0-icon-hit-24"
                          data-action="move-widget-slot"
                          data-open={slotPickerOpen || undefined}
                          aria-label={t('managed.widgets.moveSlotAria')}
                          title={t('managed.widgets.moveSlotAria')}
                        >
                          <LayoutGrid size={11.5} aria-hidden="true" />
                        </button>
                      </DropdownMenu.Trigger>
                      {(() => {
                        const slotMenuContent = (
                          <DropdownMenu.Content
                            className="hi0-dwidget__slot-picker arc-ui"
                            aria-label={t('managed.widgets.moveSlotAria')}
                            side="bottom"
                            align="end"
                            sideOffset={6}
                            collisionPadding={10}
                          >
                            <DropdownMenu.RadioGroup
                              className="hi0-dwidget__slot-picker-grid"
                              value={w.slot}
                              onValueChange={(nextSlot) =>
                                handleSelectSlot(w.id, nextSlot as DesktopWidgetSlot)
                              }
                            >
                              {SLOT_MATRIX_ORDER.map((candidateSlot) => (
                                <DropdownMenu.RadioItem
                                  key={candidateSlot}
                                  value={candidateSlot}
                                  className="hi0-dwidget__slot-cell"
                                  data-slot={candidateSlot}
                                  data-active={w.slot === candidateSlot || undefined}
                                >
                                  {t(SLOT_LABEL_KEY[candidateSlot])}
                                </DropdownMenu.RadioItem>
                              ))}
                            </DropdownMenu.RadioGroup>
                          </DropdownMenu.Content>
                        );
                        return typeof document === 'undefined' ? (
                          slotMenuContent
                        ) : (
                          <DropdownMenu.Portal>{slotMenuContent}</DropdownMenu.Portal>
                        );
                      })()}
                    </DropdownMenu.Root>
                    <button
                      type="button"
                      className="hi0-dwidget__remove hi0-icon-hit-24"
                      onClick={() => onRemoveWidget(w.id)}
                      aria-label={t('managed.widgets.removeAria')}
                      title={t('managed.widgets.removeAria')}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  </div>

                  <SurfaceErrorBoundary
                    surfaceName={w.title || w.kind}
                    resetKey={w.updatedAt}
                  >
                    {renderWidgetBody(w)}
                  </SurfaceErrorBoundary>
                </section>
              );
            })}
          </div>
        );
      })}

      {onClearWidgets ? (
        <button
          type="button"
          className="hi0-dwidget-reset-pill"
          data-action="reset-pure-desktop"
          onClick={onClearWidgets}
        >
          <RotateCcw size={11.5} aria-hidden="true" />
          <span>{t('managed.widgets.resetPureDesktop')}</span>
        </button>
      ) : null}
    </InertLayer>
  );
}

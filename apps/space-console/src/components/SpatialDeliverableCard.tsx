import {
  ArrowUpRight,
  Check,
  FolderDown,
  Globe,
  Layers,
  LayoutGrid,
  Maximize2,
  Pin,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import {
  collectDefaultHi0UiState,
  getHi0UiScopeState,
  setHi0UiScopeValue,
  snapshotHi0UiDocumentWithState,
  type Hi0UiDocument,
} from '../managed-agent/intelligent-ui-compiler';
import {
  IntelligentUiRenderer,
  useIntelligentUiActions,
} from '../managed-agent/IntelligentUiRenderer';
import {
  markSpatialDeliverableSaved,
  type SpatialDeliverableItem,
} from '../managed-agent/spatial-deliverable-store';
import {
  patchDesktopCustomization,
  type DesktopWidgetSlot,
} from '../managed-agent/useDesktopCustomization';
import {
  SPATIAL_WINDOW_BASE_HEADER_HEIGHT,
  type SpatialWindowPlacement,
} from './spatial-browser-canvas';

export interface SpatialDeliverableCardProps {
  deliverable: SpatialDeliverableItem;
  mode: 'tile' | 'focused';
  placement?: SpatialWindowPlacement | null;
  headerCounterScale?: number;
  onToggleFocus: () => void;
  onDismiss: () => void;
  onHoverSourceUrl?: (url: string | null) => void;
  onOpenSourceUrl?: (url: string) => void;
}

function slugifyDeliverableWidgetId(raw: string | undefined): string {
  const base = (raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 44);
  if (base && /^[a-z0-9]/.test(base)) {
    return base;
  }
  return `iui-${Date.now().toString(36).slice(-5)}`;
}

function serializeHi0UiDocumentAsMarkdown(doc: Hi0UiDocument, title?: string): string {
  const heading = (title || doc.title || '').trim();
  const fence = `\`\`\`hi0-ui\n${JSON.stringify(doc, null, 2)}\n\`\`\``;
  return heading ? `# ${heading}\n\n${fence}\n` : `${fence}\n`;
}

export function SpatialDeliverableCard({
  deliverable,
  mode,
  placement = null,
  headerCounterScale = 1,
  onToggleFocus,
  onDismiss,
  onHoverSourceUrl,
  onOpenSourceUrl,
}: SpatialDeliverableCardProps) {
  const { t } = useI18n();
  const actions = useIntelligentUiActions();
  const [saving, setSaving] = useState(false);
  const [pinnedFeedback, setPinnedFeedback] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const pinTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (pinTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(pinTimerRef.current);
        pinTimerRef.current = null;
      }
    };
  }, []);

  const resolvedTitle =
    deliverable.document?.title ||
    deliverable.title ||
    t('managed.deliverable.cardBadge');

  const handleHoverUrl = useCallback(
    (url: string | null) => {
      if (onHoverSourceUrl) {
        onHoverSourceUrl(url);
      }
      actions?.onHoverUrl?.(url);
    },
    [actions, onHoverSourceUrl],
  );

  const handleOpenUrl = useCallback(
    (url: string) => {
      handleHoverUrl(null);
      if (onOpenSourceUrl) {
        onOpenSourceUrl(url);
        return;
      }
      if (actions?.onOpenUrl) {
        actions.onOpenUrl(url);
        return;
      }
      if (typeof window !== 'undefined') {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    },
    [actions, handleHoverUrl, onOpenSourceUrl],
  );

  const handleSaveToOutputs = useCallback(
    async (ev: React.MouseEvent) => {
      ev.stopPropagation();
      if (saving) return;
      if (deliverable.savedOutputPath) {
        actions?.onOpenOutputs?.();
        return;
      }
      const doc = deliverable.document;
      if (!doc && !deliverable.rawText.trim()) return;

      setSaving(true);
      setSaveError(null);
      try {
        const content = doc
          ? serializeHi0UiDocumentAsMarkdown(
              snapshotHi0UiDocumentWithState(doc, deliverable.scopeKey),
              resolvedTitle,
            )
          : deliverable.rawText;
        const res = await hubFetch('/api/outputs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: resolvedTitle,
            content,
            ...(deliverable.sessionId ? { sessionId: deliverable.sessionId } : {}),
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          output?: { path?: string };
        };
        if (!res.ok || data.ok === false) {
          setSaveError(data.error || t('managed.status.error'));
          return;
        }
        const savedPath = data.output?.path || '/workspace/out';
        markSpatialDeliverableSaved(deliverable.outputId, savedPath);
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : t('managed.status.error'));
      } finally {
        setSaving(false);
      }
    },
    [actions, deliverable, resolvedTitle, saving, t],
  );

  const handlePinToDesktop = useCallback(
    (ev: React.MouseEvent) => {
      ev.stopPropagation();
      const doc = deliverable.document;
      if (!doc) return;
      const snapDoc = snapshotHi0UiDocumentWithState(doc, deliverable.scopeKey);
      const widgetId = slugifyDeliverableWidgetId(snapDoc.id ?? snapDoc.title ?? resolvedTitle);
      const targetSlot: DesktopWidgetSlot = snapDoc.slot ?? 'top-right';
      const desktopScope = `desktop:${widgetId}`;
      const currentValues = {
        ...collectDefaultHi0UiState(snapDoc),
        ...getHi0UiScopeState(deliverable.scopeKey),
      };
      for (const [k, v] of Object.entries(currentValues)) {
        if (!k.startsWith('__')) {
          setHi0UiScopeValue(desktopScope, k, v);
        }
      }

      if (actions?.onPinToDesktop) {
        void actions.onPinToDesktop(snapDoc, widgetId, targetSlot);
      } else {
        void patchDesktopCustomization({
          upsertWidget: {
            id: widgetId,
            kind: 'intelligent-ui',
            slot: targetSlot,
            tone: snapDoc.tone ?? 'auto',
            ...(snapDoc.title ? { title: snapDoc.title } : { title: resolvedTitle }),
            ...(snapDoc.subtitle ? { subtitle: snapDoc.subtitle } : {}),
            ...(snapDoc.badge ? { badge: snapDoc.badge } : {}),
            ui: snapDoc,
          },
        });
      }

      setPinnedFeedback(true);
      if (typeof window !== 'undefined') {
        if (pinTimerRef.current !== null) {
          window.clearTimeout(pinTimerRef.current);
        }
        pinTimerRef.current = window.setTimeout(() => {
          pinTimerRef.current = null;
          setPinnedFeedback(false);
        }, 1800);
      }
    },
    [actions, deliverable.document, deliverable.scopeKey, resolvedTitle],
  );

  const isTile = mode === 'tile';
  const counterScale = isTile ? headerCounterScale : 1;
  const cardWidth = isTile && placement ? placement.width : undefined;

  const headerContent = (
    <>
      {isTile && placement ? (
        <span className="hi0-browser-niri-col__index" aria-hidden="true">
          {placement.index + 1}
        </span>
      ) : null}
      <span className="hi0-spatial-deliverable__icon" aria-hidden="true">
        <Layers size={13.5} strokeWidth={2} />
      </span>
      <span className="hi0-browser-niri-col__host">{resolvedTitle}</span>
      {deliverable.document?.subtitle ? (
        <span className="hi0-browser-niri-col__title">{deliverable.document.subtitle}</span>
      ) : null}
      <span className="hi0-browser-niri-col__spacer" />

      {deliverable.synthesizing || deliverable.streaming ? (
        <span className="hi0-spatial-deliverable__live-pill" data-streaming="true">
          <span className="hi0-spatial-deliverable__live-dot" aria-hidden="true" />
          <span>
            {deliverable.synthesizing && !deliverable.document
              ? t('managed.deliverable.synthesizing')
              : t('managed.iui.streaming')}
          </span>
        </span>
      ) : (
        <span className="hi0-spatial-deliverable__live-pill">
          {deliverable.document?.badge || t('managed.deliverable.cardBadge')}
        </span>
      )}

      {deliverable.document ? (
        <>
          <button
            type="button"
            className="hi0-spatial-deliverable__head-btn"
            data-saved={deliverable.savedOutputPath ? 'true' : undefined}
            disabled={saving}
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={(ev) => void handleSaveToOutputs(ev)}
            title={
              deliverable.savedOutputPath
                ? t('managed.openOutputs')
                : t('managed.voice.saveToOutputsHint')
            }
            aria-label={
              deliverable.savedOutputPath
                ? t('managed.voice.savedToOutputs')
                : t('managed.voice.saveToOutputs')
            }
          >
            {deliverable.savedOutputPath ? (
              <>
                <Check size={12} strokeWidth={2.2} aria-hidden="true" />
                <span>{t('managed.voice.savedToOutputs')}</span>
              </>
            ) : (
              <>
                <FolderDown size={12} strokeWidth={1.9} aria-hidden="true" />
                <span>{t('managed.voice.saveToOutputs')}</span>
              </>
            )}
          </button>

          <button
            type="button"
            className="hi0-spatial-deliverable__head-btn"
            data-pinned={pinnedFeedback ? 'true' : undefined}
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={handlePinToDesktop}
            title={pinnedFeedback ? t('managed.iui.pinned') : t('managed.iui.pinToDesktop')}
            aria-label={pinnedFeedback ? t('managed.iui.pinned') : t('managed.iui.pinToDesktop')}
          >
            {pinnedFeedback ? (
              <Check size={12} strokeWidth={2.2} aria-hidden="true" />
            ) : (
              <Pin size={12} strokeWidth={1.9} aria-hidden="true" />
            )}
            <span>{pinnedFeedback ? t('managed.iui.pinned') : t('managed.iui.pinToDesktop')}</span>
          </button>
        </>
      ) : null}

      <button
        type="button"
        className="hi0-spatial-deliverable__head-btn hi0-spatial-deliverable__head-btn--focus"
        onPointerDown={(ev) => ev.stopPropagation()}
        onClick={(ev) => {
          ev.stopPropagation();
          onToggleFocus();
        }}
        title={
          isTile
            ? t('managed.deliverable.focusCard')
            : t('managed.deliverable.backToCanvas')
        }
        aria-label={
          isTile
            ? t('managed.deliverable.focusCard')
            : t('managed.deliverable.backToCanvas')
        }
      >
        {isTile ? (
          <Maximize2 size={12} strokeWidth={1.95} aria-hidden="true" />
        ) : (
          <>
            <LayoutGrid size={12.5} strokeWidth={1.95} aria-hidden="true" />
            <span>{t('managed.deliverable.backToCanvas')}</span>
          </>
        )}
      </button>

      <button
        type="button"
        className="hi0-browser-niri-col__close"
        aria-label={t('common.close')}
        title={t('common.close')}
        onPointerDown={(ev) => ev.stopPropagation()}
        onClick={(ev) => {
          ev.stopPropagation();
          onDismiss();
        }}
      >
        <X size={12} strokeWidth={2} />
      </button>
    </>
  );

  return (
    <article
      className={`hi0-browser-spatial-card hi0-spatial-deliverable hi0-spatial-deliverable--${mode}`}
      data-deliverable-card="true"
      data-output-id={deliverable.outputId}
      data-streaming={String(deliverable.streaming || deliverable.synthesizing)}
      style={
        isTile && placement
          ? {
              left: `${placement.x}px`,
              top: `${placement.y}px`,
              width: `${placement.width}px`,
              height: `${placement.height}px`,
            }
          : undefined
      }
      onPointerDown={(ev) => {
        if (ev.button === 0) {
          ev.stopPropagation();
        }
      }}
    >
      {isTile && placement ? (
        <div
          className="hi0-browser-spatial-card__head-slot hi0-spatial-deliverable__head-slot"
          style={{ height: `${placement.headerHeight}px` }}
        >
          <header
            className="hi0-browser-spatial-card__head hi0-spatial-deliverable__head"
            style={{
              width: `${Math.round((cardWidth ?? 1280) * counterScale)}px`,
              height: `${SPATIAL_WINDOW_BASE_HEADER_HEIGHT}px`,
              transform: `scale(${(1 / counterScale).toFixed(4)})`,
            }}
            onClick={(ev) => {
              ev.stopPropagation();
              onToggleFocus();
            }}
          >
            {headerContent}
          </header>
        </div>
      ) : (
        <header className="hi0-spatial-deliverable__focused-bar">{headerContent}</header>
      )}

      <div
        className="hi0-spatial-deliverable__body"
        style={
          isTile && placement
            ? {
                width: `${placement.bodyWidth}px`,
                height: `${placement.bodyHeight}px`,
              }
            : undefined
        }
      >
        {saveError ? (
          <div className="hi0-spatial-deliverable__error" role="alert">
            {saveError}
          </div>
        ) : null}

        <div className="hi0-spatial-deliverable__scroll">
          {deliverable.document ? (
            <IntelligentUiRenderer
              document={deliverable.document}
              scopeKey={deliverable.scopeKey}
              surface="canvas"
              streaming={deliverable.streaming}
              hidePinAction
              hideDocumentHeader
              onAction={{
                onHoverUrl: handleHoverUrl,
                onOpenUrl: handleOpenUrl,
              }}
            />
          ) : (
            <div className="hi0-spatial-deliverable__skeleton" aria-busy="true">
              <div className="hi0-spatial-deliverable__skeleton-grid">
                <div className="hi0-spatial-deliverable__skeleton-card" />
                <div className="hi0-spatial-deliverable__skeleton-card" />
                <div className="hi0-spatial-deliverable__skeleton-card" />
              </div>
              <div className="hi0-spatial-deliverable__skeleton-panel" />
              <div className="hi0-spatial-deliverable__skeleton-rows">
                <span className="hi0-spatial-deliverable__skeleton-line hi0-spatial-deliverable__skeleton-line--wide" />
                <span className="hi0-spatial-deliverable__skeleton-line" />
                <span className="hi0-spatial-deliverable__skeleton-line hi0-spatial-deliverable__skeleton-line--mid" />
              </div>
            </div>
          )}
        </div>

        {deliverable.sources.length > 0 ? (
          <footer
            className="hi0-spatial-deliverable__sources"
            role="group"
            aria-label={t('managed.voice.stagePagesAria')}
          >
            {deliverable.sources.map((src, idx) => (
              <button
                key={src.url}
                type="button"
                className="hi0-spatial-deliverable__source-pill"
                title={src.label !== src.domain ? `${src.label} (${src.domain})` : src.url}
                onPointerEnter={() => handleHoverUrl(src.url)}
                onPointerLeave={() => handleHoverUrl(null)}
                onFocus={() => handleHoverUrl(src.url)}
                onBlur={() => handleHoverUrl(null)}
                onClick={() => handleOpenUrl(src.url)}
              >
                <span className="hi0-spatial-deliverable__source-idx tabular-nums" aria-hidden="true">
                  {idx + 1}
                </span>
                <Globe size={12} strokeWidth={1.85} aria-hidden="true" />
                <span className="hi0-spatial-deliverable__source-host">{src.domain}</span>
                <ArrowUpRight size={11.5} strokeWidth={1.9} aria-hidden="true" />
              </button>
            ))}
          </footer>
        ) : null}
      </div>
    </article>
  );
}

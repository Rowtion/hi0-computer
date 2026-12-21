import {
  ArrowUpRight,
  Check,
  Copy,
  FolderDown,
  FolderOpen,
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
import { normalizeWorkspaceRel } from '../lib/outputs-model';
import { openInFinder } from '../settings/space-types';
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
  abortUnfinishedSpatialDeliverable,
  markSpatialDeliverableSaved,
  publishSpatialAppEvent,
  requestCancelSpatialDeliverable,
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
import { isIsolatedPreviewOriginUrl } from './SpaceQuickLookOverlay';

export interface SpatialDeliverableCardProps {
  deliverable: SpatialDeliverableItem;
  mode: 'tile' | 'focused';
  placement?: SpatialWindowPlacement | null;
  headerCounterScale?: number;
  /** Optional list of currently open browser tab URLs to keep source citations strictly synced with alive pages. */
  liveTabUrls?: readonly string[];
  onToggleFocus: () => void;
  onDismiss: () => void;
  onHoverSourceUrl?: (url: string | null) => void;
  onOpenSourceUrl?: (url: string) => void;
}

const SEARCH_ENGINE_HOST_RE =
  /(?:^|\.)(?:duckduckgo\.com|google\.[a-z.]+|bing\.com|yahoo\.com|yandex\.[a-z.]+|baidu\.com)$/i;

function normalizeSourceKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.hash = '';
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const cleanPath = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${host}${cleanPath}${parsed.search}`.toLowerCase();
  } catch {
    return rawUrl.trim().toLowerCase();
  }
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
  liveTabUrls,
  onToggleFocus,
  onDismiss,
  onHoverSourceUrl,
  onOpenSourceUrl,
}: SpatialDeliverableCardProps) {
  const { t } = useI18n();
  const actions = useIntelligentUiActions();
  const [saving, setSaving] = useState(false);
  const [pinnedFeedback, setPinnedFeedback] = useState(false);
  const [copiedFeedback, setCopiedFeedback] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [fetchedPreviewUrl, setFetchedPreviewUrl] = useState<string | null>(null);
  const appFrameRef = useRef<HTMLIFrameElement | null>(null);
  const pinTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (pinTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(pinTimerRef.current);
        pinTimerRef.current = null;
      }
      if (copyTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const isHtmlApp = deliverable.kind === 'html';
  const directIsolatedPreviewUrl =
    isHtmlApp && deliverable.previewUrl && isIsolatedPreviewOriginUrl(deliverable.previewUrl)
      ? deliverable.previewUrl
      : null;
  const resolvedIsolatedPreviewUrl = directIsolatedPreviewUrl ?? fetchedPreviewUrl;
  const hasReadyContent = isHtmlApp
    ? Boolean(resolvedIsolatedPreviewUrl || deliverable.html)
    : Boolean(deliverable.document);
  const hasExportableContent = hasReadyContent || Boolean(deliverable.rawText.trim());

  // Always load interactive HTML apps from Hub's dedicated isolated preview origin (`http://127.0.0.1:<previewPort>`)
  // instead of `about:srcdoc`, because `srcDoc` inherits the console's strict `script-src 'self'` CSP and blocks inline `<script>`.
  useEffect(() => {
    setFetchedPreviewUrl(null);
    if (!isHtmlApp || directIsolatedPreviewUrl || !deliverable.savedOutputPath) {
      return;
    }
    let cancelled = false;
    const rel = normalizeWorkspaceRel(deliverable.savedOutputPath);
    if (!rel) return;
    void (async () => {
      try {
        const res = await hubFetch('/api/space/preview-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: rel }),
        });
        const body = (await res.json().catch(() => null)) as { ok?: boolean; url?: string } | null;
        if (
          !cancelled &&
          res.ok &&
          body?.ok &&
          typeof body.url === 'string' &&
          isIsolatedPreviewOriginUrl(body.url)
        ) {
          setFetchedPreviewUrl(body.url);
        }
      } catch {
        // Keep graceful fallback
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [deliverable.outputId, deliverable.savedOutputPath, directIsolatedPreviewUrl, isHtmlApp]);

  const resolvedTitle =
    deliverable.document?.title ||
    deliverable.title ||
    t('managed.deliverable.cardBadge');

  // Bridge concise state events posted by sandboxed interactive HTML apps (`hi0-app-event`)
  // back to the active Live Voice session so Hi0 stays aware of moves/state on screen.
  useEffect(() => {
    if (!isHtmlApp || typeof window === 'undefined') return;
    const onMessage = (ev: MessageEvent) => {
      const frameWin = appFrameRef.current?.contentWindow;
      if (!frameWin || ev.source !== frameWin) return;
      const data = ev.data;
      if (!data || typeof data !== 'object' || (data as Record<string, unknown>).type !== 'hi0-app-event') {
        return;
      }
      const rec = data as Record<string, unknown>;
      const summary =
        typeof rec.summary === 'string'
          ? rec.summary
          : typeof rec.event === 'string'
            ? rec.event
            : '';
      if (!summary.trim()) return;
      const appTitle =
        typeof rec.app === 'string' && rec.app.trim() ? rec.app.trim() : resolvedTitle;
      publishSpatialAppEvent({
        outputId: deliverable.outputId,
        title: appTitle,
        summary,
        important: Boolean(rec.important),
      });
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
    };
  }, [deliverable.outputId, isHtmlApp, resolvedTitle]);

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

  const persistDeliverableToOutputs = useCallback(async (): Promise<string | null> => {
    if (deliverable.savedOutputPath) {
      return deliverable.savedOutputPath;
    }
    const isHtml = deliverable.kind === 'html' && Boolean(deliverable.html);
    const doc = deliverable.document;
    if (!isHtml && !doc && !deliverable.rawText.trim()) return null;
    const content = isHtml
      ? deliverable.html!
      : doc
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
        ...(isHtml ? { filename: `${slugifyDeliverableWidgetId(resolvedTitle)}.html` } : {}),
        ...(deliverable.sessionId ? { sessionId: deliverable.sessionId } : {}),
      }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      output?: { path?: string };
    };
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || t('managed.status.error'));
    }
    const savedPath = data.output?.path || '/workspace/out';
    markSpatialDeliverableSaved(deliverable.outputId, savedPath);
    return savedPath;
  }, [deliverable, resolvedTitle, t]);

  const handleSaveToOutputs = useCallback(
    async (ev: React.MouseEvent) => {
      ev.stopPropagation();
      if (saving) return;
      if (deliverable.savedOutputPath) {
        actions?.onOpenOutputs?.();
        return;
      }
      setSaving(true);
      setSaveError(null);
      try {
        await persistDeliverableToOutputs();
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : t('managed.status.error'));
      } finally {
        setSaving(false);
      }
    },
    [actions, deliverable.savedOutputPath, persistDeliverableToOutputs, saving, t],
  );

  const handleCopyToMacClipboard = useCallback(
    async (ev: React.MouseEvent) => {
      ev.stopPropagation();
      const doc = deliverable.document;
      const text =
        deliverable.kind === 'html' && deliverable.html
          ? deliverable.html
          : doc
            ? serializeHi0UiDocumentAsMarkdown(
                snapshotHi0UiDocumentWithState(doc, deliverable.scopeKey),
                resolvedTitle,
              )
            : deliverable.rawText.trim();
      if (!text || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
      try {
        await navigator.clipboard.writeText(text);
        setCopiedFeedback(true);
        if (copyTimerRef.current !== null && typeof window !== 'undefined') {
          window.clearTimeout(copyTimerRef.current);
        }
        if (typeof window !== 'undefined') {
          copyTimerRef.current = window.setTimeout(() => {
            setCopiedFeedback(false);
            copyTimerRef.current = null;
          }, 1600);
        }
      } catch {
        // Clipboard permission unavailable
      }
    },
    [deliverable.document, deliverable.html, deliverable.kind, deliverable.rawText, deliverable.scopeKey, resolvedTitle],
  );

  const handleRevealInFinder = useCallback(
    async (ev: React.MouseEvent) => {
      ev.stopPropagation();
      if (saving) return;
      try {
        let targetPath = deliverable.savedOutputPath ?? null;
        if (!targetPath) {
          setSaving(true);
          targetPath = await persistDeliverableToOutputs();
        }
        if (targetPath) {
          await openInFinder(normalizeWorkspaceRel(targetPath), 'reveal');
        }
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : t('managed.status.error'));
      } finally {
        setSaving(false);
      }
    },
    [deliverable.savedOutputPath, persistDeliverableToOutputs, saving, t],
  );

  const isSynthesizingUnfinished = Boolean(deliverable.synthesizing && !hasReadyContent);
  const [synthElapsedSec, setSynthElapsedSec] = useState<number>(0);

  useEffect(() => {
    if (!isSynthesizingUnfinished) {
      setSynthElapsedSec(0);
      return;
    }
    const startedAt = deliverable.updatedAt || Date.now();
    const updateElapsed = () => {
      setSynthElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    };
    updateElapsed();
    const timer = window.setInterval(updateElapsed, 1000);
    return () => window.clearInterval(timer);
  }, [deliverable.outputId, deliverable.updatedAt, isSynthesizingUnfinished]);

  const handleStashToOutputs = useCallback(
    (ev: React.MouseEvent) => {
      ev.stopPropagation();
      if (isSynthesizingUnfinished) {
        requestCancelSpatialDeliverable(deliverable.outputId);
        abortUnfinishedSpatialDeliverable(deliverable.outputId);
        return;
      }
      // Zero-loss safeguard: if user stashes before auto-save completed, persist cleanly in background
      if (!deliverable.savedOutputPath && hasExportableContent) {
        void persistDeliverableToOutputs().catch(() => undefined);
      }
      onDismiss();
    },
    [
      deliverable.outputId,
      deliverable.savedOutputPath,
      hasExportableContent,
      isSynthesizingUnfinished,
      onDismiss,
      persistDeliverableToOutputs,
    ],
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
  const isSpotlightHero = isTile && placement?.spotlightRole === 'hero';
  const counterScale = isTile ? headerCounterScale : 1;
  const cardWidth = isTile && placement ? placement.width : undefined;

  const visibleSources = (() => {
    if (isHtmlApp) return [];
    const raw = deliverable.sources ?? [];
    if (raw.length === 0) return [];
    const liveKeySet =
      liveTabUrls && liveTabUrls.length > 0
        ? new Set(liveTabUrls.map((u) => normalizeSourceKey(u)).filter(Boolean))
        : null;
    const deduped: typeof raw[number][] = [];
    const seenKeys = new Set<string>();
    for (const src of raw) {
      const key = normalizeSourceKey(src.url);
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      deduped.push(src);
    }
    const nonSearch = deduped.filter((s) => !SEARCH_ENGINE_HOST_RE.test(s.domain));
    const filtered = nonSearch.length > 0 ? nonSearch : deduped;
    if (liveKeySet && liveKeySet.size > 0) {
      const aliveOnly = filtered.filter((s) => liveKeySet.has(normalizeSourceKey(s.url)));
      if (aliveOnly.length > 0) return aliveOnly;
    }
    return filtered;
  })();

  const headerContent = (
    <>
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
          <span className="tabular-nums">
            {isSynthesizingUnfinished
              ? `${t('managed.deliverable.synthesizing')}${synthElapsedSec > 0 ? ` ${synthElapsedSec}s` : ''}`
              : t('managed.iui.streaming')}
          </span>
        </span>
      ) : null}

      {!isTile && hasExportableContent ? (
        <>
          <button
            type="button"
            className="hi0-spatial-deliverable__head-btn hi0-spatial-deliverable__head-btn--icon"
            data-saved={copiedFeedback ? 'true' : undefined}
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={(ev) => void handleCopyToMacClipboard(ev)}
            title={
              copiedFeedback
                ? t('managed.deliverable.copied')
                : t('managed.deliverable.copyContent')
            }
            aria-label={
              copiedFeedback
                ? t('managed.deliverable.copied')
                : t('managed.deliverable.copyContent')
            }
          >
            {copiedFeedback ? (
              <Check size={12.5} strokeWidth={2.2} aria-hidden="true" />
            ) : (
              <Copy size={12.5} strokeWidth={1.9} aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            className="hi0-spatial-deliverable__head-btn hi0-spatial-deliverable__head-btn--icon"
            disabled={saving}
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={(ev) => void handleRevealInFinder(ev)}
            title={t('managed.deliverable.revealInFinder')}
            aria-label={t('managed.deliverable.revealInFinder')}
          >
            <FolderOpen size={12.5} strokeWidth={1.9} aria-hidden="true" />
          </button>
        </>
      ) : null}

      {hasReadyContent && !deliverable.savedOutputPath ? (
        <button
          type="button"
          className="hi0-spatial-deliverable__head-btn hi0-spatial-deliverable__head-btn--icon"
          disabled={saving}
          onPointerDown={(ev) => ev.stopPropagation()}
          onClick={(ev) => void handleSaveToOutputs(ev)}
          title={t('managed.voice.saveToOutputsHint')}
          aria-label={t('managed.voice.saveToOutputs')}
        >
          <FolderDown size={12.5} strokeWidth={1.9} aria-hidden="true" />
        </button>
      ) : null}

      {deliverable.document ? (
        <button
          type="button"
          className="hi0-spatial-deliverable__head-btn hi0-spatial-deliverable__head-btn--icon"
          data-pinned={pinnedFeedback ? 'true' : undefined}
          onPointerDown={(ev) => ev.stopPropagation()}
          onClick={handlePinToDesktop}
          title={pinnedFeedback ? t('managed.iui.pinned') : t('managed.iui.pinToDesktop')}
          aria-label={pinnedFeedback ? t('managed.iui.pinned') : t('managed.iui.pinToDesktop')}
        >
          {pinnedFeedback ? (
            <Check size={12.5} strokeWidth={2.2} aria-hidden="true" />
          ) : (
            <Pin size={12.5} strokeWidth={1.9} aria-hidden="true" />
          )}
        </button>
      ) : null}

      <button
        type="button"
        className={`hi0-spatial-deliverable__head-btn hi0-spatial-deliverable__head-btn--focus${isTile ? ' hi0-spatial-deliverable__head-btn--icon' : ''}`}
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
        aria-label={
          isSynthesizingUnfinished
            ? t('managed.deliverable.cancelSynthesis')
            : t('managed.deliverable.stashToOutputs')
        }
        title={
          isSynthesizingUnfinished
            ? t('managed.deliverable.cancelSynthesis')
            : t('managed.deliverable.stashToOutputs')
        }
        onPointerDown={(ev) => ev.stopPropagation()}
        onClick={handleStashToOutputs}
      >
        <X size={12} strokeWidth={2} />
      </button>
    </>
  );

  return (
    <article
      className={`hi0-browser-spatial-card hi0-spatial-deliverable hi0-spatial-deliverable--${mode}`}
      data-deliverable-card="true"
      data-spotlight-hero={isSpotlightHero ? 'true' : undefined}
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

        {isHtmlApp && (resolvedIsolatedPreviewUrl || (deliverable.html && !deliverable.savedOutputPath)) ? (
          <div className="hi0-spatial-deliverable__app-stage">
            <iframe
              ref={appFrameRef}
              className={`hi0-spatial-deliverable__app-frame${isTile ? ' hi0-spatial-deliverable__app-frame--tile' : ''}`}
              title={resolvedTitle}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              {...(resolvedIsolatedPreviewUrl
                ? { src: resolvedIsolatedPreviewUrl }
                : { srcDoc: deliverable.html })}
            />
            {isTile ? (
              <button
                type="button"
                className="hi0-spatial-deliverable__tile-focus-cover"
                aria-label={t('managed.deliverable.focusCard')}
                title={t('managed.deliverable.focusCard')}
                onPointerDown={(ev) => ev.stopPropagation()}
                onClick={(ev) => {
                  ev.stopPropagation();
                  onToggleFocus();
                }}
              />
            ) : null}
          </div>
        ) : (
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
                <div className="hi0-spatial-deliverable__skeleton-status">
                  <span className="hi0-spatial-deliverable__live-dot" aria-hidden="true" />
                  <span className="tabular-nums">
                    {t('managed.deliverable.synthesizingHint', {
                      seconds: synthElapsedSec,
                    })}
                  </span>
                </div>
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
        )}

        {visibleSources.length > 0 ? (
          <footer
            className="hi0-spatial-deliverable__sources"
            role="group"
            aria-label={t('managed.voice.stagePagesAria')}
          >
            {visibleSources.map((src, idx) => (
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

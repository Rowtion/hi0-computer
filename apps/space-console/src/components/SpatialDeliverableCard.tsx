import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  Copy,
  FolderDown,
  FolderOpen,
  Globe,
  Maximize2,
  MoreHorizontal,
  Pin,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { useActionFeedback } from '../lib/action-feedback';
import { useCopyFeedback } from '../lib/clipboard';
import { appendViewerTokenToUrl, hubFetch } from '../lib/hub-auth';
import { normalizeWorkspaceRel } from '../lib/outputs-model';
import { openInFinder } from '../settings/space-types';
import {
  classifyHi0UiDocumentSize,
  collectDefaultHi0UiState,
  getHi0UiScopeState,
  setHi0UiScopeValue,
  snapshotHi0UiDocumentWithState,
  type Hi0UiCardSize,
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
  updateSpatialDeliverableIntrinsicSize,
  type SpatialDeliverableItem,
} from '../managed-agent/spatial-deliverable-store';
import {
  patchDesktopCustomization,
  type DesktopWidgetSlot,
} from '../managed-agent/useDesktopCustomization';
import { type SpatialWindowPlacement } from './spatial-browser-canvas';
import { isIsolatedPreviewOriginUrl } from './SpaceQuickLookOverlay';
import {
  ARTIFACT_IFRAME_ALLOW,
  extractArtifactIdFromPreviewUrl,
  getArtifactIframeSandbox,
  isDedicatedArtifactSubdomainUrl,
} from '../artifacts/artifact-api';
import { ArtifactInspectorDrawer } from '../artifacts/ArtifactInspectorDrawer';
import { ArtifactLanShareDialog } from '../artifacts/ArtifactLanShareDialog';
import { ArtifactToolbarExtras } from '../artifacts/ArtifactToolbarExtras';
import { useArtifactHostSession } from '../artifacts/useArtifactHostSession';

export type DeliverableCardSize = Hi0UiCardSize;

export interface DeliverableCardDimensions {
  size: DeliverableCardSize;
  width: number;
  height: number;
}

export function classifyDeliverableCardSize(
  deliverable: Pick<SpatialDeliverableItem, 'kind' | 'document'>,
): DeliverableCardSize {
  if (deliverable.kind === 'html' || deliverable.kind === 'image') return 'wide';
  if (!deliverable.document) return 'editorial';
  return classifyHi0UiDocumentSize(deliverable.document);
}

export function resolveDeliverableCardDimensions(
  deliverable: Pick<SpatialDeliverableItem, 'kind' | 'document' | 'naturalWidth' | 'naturalHeight'>,
): DeliverableCardDimensions {
  if (
    deliverable.kind === 'image' &&
    deliverable.naturalWidth &&
    deliverable.naturalHeight
  ) {
    return {
      size: 'wide',
      width: deliverable.naturalWidth,
      height: deliverable.naturalHeight,
    };
  }
  const size = classifyDeliverableCardSize(deliverable);
  if (size === 'compact') {
    return { size, width: 480, height: 600 };
  }
  if (size === 'editorial') {
    return { size, width: 760, height: 740 };
  }
  return { size, width: 1200, height: 780 };
}

export interface SpatialDeliverableCardProps {
  deliverable: SpatialDeliverableItem;
  mode: 'tile' | 'focused';
  /** True on the Unified Niri Spatial Stage: uses the exact same 44px window header & unified window geometry as Chromium/Wayland windows. */
  stripWindowed?: boolean;
  /** True when this card is the active focused card in the Niri Strip (allows direct in-place scrolling & interaction without an expand cover). */
  stripFocused?: boolean;
  /** True when the Niri Strip is currently expanded wide. */
  stripExpandedWide?: boolean;
  /** Called when clicking the wide/expand button on a strip-windowed card. */
  onToggleWide?: () => void;
  placement?: SpatialWindowPlacement | null;
  /** Optional single-layer screen-space GPU transform (`translate3d(...) scale(...)`) on Unified Spatial Stage. */
  screenTransform?: string | null;
  headerCounterScale?: number;
  /** Optional list of currently open browser tab URLs (used to mark sources already open on stage). */
  liveTabUrls?: readonly string[];
  onToggleFocus: () => void;
  onDismiss: () => void;
  onHoverSourceUrl?: (url: string | null) => void;
  onOpenSourceUrl?: (url: string) => void;
}

const SEARCH_ENGINE_HOST_RE =
  /(?:^|\.)(?:duckduckgo\.com|google\.[a-z.]+|bing\.com|yahoo\.com|yandex\.[a-z.]+|baidu\.com)$/i;

const GROUNDING_REDIRECT_HOST_RE =
  /(?:^|\.)(?:vertexaisearch\.cloud\.google\.com|grounding\.googleapis\.com)$/i;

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

function isGroundingRedirectUrl(rawUrl: string): boolean {
  try {
    return GROUNDING_REDIRECT_HOST_RE.test(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

function formatSourceDisplayName(src: { domain: string; label: string; url: string }): string {
  const cleanDomain = src.domain.trim();
  const cleanLabel = src.label.trim();
  if (cleanDomain && !GROUNDING_REDIRECT_HOST_RE.test(cleanDomain)) {
    return cleanDomain;
  }
  if (cleanLabel && !GROUNDING_REDIRECT_HOST_RE.test(cleanLabel)) {
    return cleanLabel.replace(/^https?:\/\//i, '').replace(/^www\./i, '').slice(0, 42);
  }
  try {
    return new URL(src.url).hostname.replace(/^www\./, '');
  } catch {
    return cleanLabel || cleanDomain || 'Source';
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

function formatElapsedClock(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = String(safe % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

function mapDocBadgeTone(
  tone?: string,
): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (tone === 'info' || tone === 'success' || tone === 'warning' || tone === 'danger') {
    return tone;
  }
  return 'neutral';
}

export function SpatialDeliverableCard({
  deliverable,
  mode,
  stripWindowed = false,
  stripFocused = false,
  stripExpandedWide = false,
  onToggleWide,
  placement = null,
  screenTransform = null,
  headerCounterScale = 1,
  liveTabUrls,
  onToggleFocus,
  onDismiss,
  onHoverSourceUrl,
  onOpenSourceUrl,
}: SpatialDeliverableCardProps) {
  const { t } = useI18n();
  const actions = useIntelligentUiActions();
  const menuId = useId();
  const menuTriggerId = `${menuId}-trigger`;
  const { notifyWarning } = useActionFeedback();
  const [saving, setSaving] = useState(false);
  const [pinnedFeedback, setPinnedFeedback] = useState(false);
  const { copied: copiedFeedback, copy: copyDeliverableContent } = useCopyFeedback(1600);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [fetchedPreviewUrl, setFetchedPreviewUrl] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const appFrameRef = useRef<HTMLIFrameElement | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuPanelRef = useRef<HTMLDivElement | null>(null);
  const pinTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (pinTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(pinTimerRef.current);
        pinTimerRef.current = null;
      }
    };
  }, []);

  const isHtmlApp = deliverable.kind === 'html';
  const isImageCard = deliverable.kind === 'image';
  const directIsolatedPreviewUrl =
    isHtmlApp &&
    deliverable.previewUrl &&
    isIsolatedPreviewOriginUrl(deliverable.previewUrl)
      ? deliverable.previewUrl
      : null;
  const resolvedImageSrc = useMemo(() => {
    if (!isImageCard) return null;
    if (deliverable.savedOutputPath) {
      const rel = normalizeWorkspaceRel(deliverable.savedOutputPath);
      if (rel) {
        return appendViewerTokenToUrl(`/api/space/file?path=${encodeURIComponent(rel)}`);
      }
    }
    return deliverable.previewUrl || null;
  }, [deliverable.previewUrl, deliverable.savedOutputPath, isImageCard]);
  const resolvedIsolatedPreviewUrl = directIsolatedPreviewUrl ?? fetchedPreviewUrl;
  const resolvedArtifactId = useMemo(() => {
    if (!isHtmlApp) return null;
    if (deliverable.artifactId?.trim()) return deliverable.artifactId.trim();
    return extractArtifactIdFromPreviewUrl(resolvedIsolatedPreviewUrl)?.artifactId ?? null;
  }, [deliverable.artifactId, isHtmlApp, resolvedIsolatedPreviewUrl]);
  const artifactSession = useArtifactHostSession({
    artifactId: resolvedArtifactId,
    basePreviewUrl: resolvedIsolatedPreviewUrl,
    iframeRef: appFrameRef,
    onAnchorPicked: (anchor) => {
      publishSpatialAppEvent({
        outputId: deliverable.outputId,
        title: deliverable.title || 'Interactive Artifact',
        summary: `User pinned element ${anchor.selector || anchor.label || 'region'}${anchor.quote ? ` ("${anchor.quote.slice(0, 60)}")` : ''}`,
        important: true,
      });
    },
  });
  const effectiveHtmlIframeUrl =
    artifactSession.effectivePreviewUrl ?? resolvedIsolatedPreviewUrl;
  const hasReadyContent = isImageCard
    ? Boolean(resolvedImageSrc)
    : isHtmlApp
      ? Boolean(effectiveHtmlIframeUrl || deliverable.html)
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
  }, [deliverable.outputId, deliverable.savedOutputPath, directIsolatedPreviewUrl, isHtmlApp, isImageCard]);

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
      if (
        !data ||
        typeof data !== 'object' ||
        (data as Record<string, unknown>).type !== 'hi0-app-event'
      ) {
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

  const isTile = mode === 'tile';
  const isStripWindowedTile = isTile && stripWindowed;
  const isDirectInteractiveInStrip = isStripWindowedTile && stripFocused;
  const isSpotlightHero = isTile && !stripWindowed && placement?.spotlightRole === 'hero';
  const cardSize = useMemo(() => classifyDeliverableCardSize(deliverable), [deliverable]);
  const counterScale = isTile ? Math.max(0.32, headerCounterScale) : 1;

  const closeOverflowMenu = useCallback((restoreFocus = false) => {
    setMenuOpen(false);
    if (restoreFocus) {
      menuTriggerRef.current?.focus();
    }
  }, []);

  // Dismiss overflow menu on outside click / focus loss / Escape; Escape when menu is closed exits focused view
  useEffect(() => {
    if (isTile || typeof window === 'undefined') return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      if (menuOpen) {
        ev.preventDefault();
        ev.stopPropagation();
        closeOverflowMenu(true);
        return;
      }
      // Avoid hijacking Escape if user is typing in a table filter input
      const activeTag = (document.activeElement?.tagName ?? '').toLowerCase();
      if (activeTag === 'input' || activeTag === 'textarea' || activeTag === 'select') return;
      ev.preventDefault();
      onToggleFocus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeOverflowMenu, isTile, menuOpen, onToggleFocus]);

  useEffect(() => {
    if (!menuOpen || typeof document === 'undefined') return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (menuPanelRef.current?.contains(target) || menuTriggerRef.current?.contains(target)) {
        return;
      }
      setMenuOpen(false);
    };
    const onFocusIn = (ev: FocusEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (menuPanelRef.current?.contains(target) || menuTriggerRef.current?.contains(target)) {
        return;
      }
      setMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
    };
  }, [menuOpen]);

  const handleMenuKeyDown = useCallback(
    (ev: React.KeyboardEvent<HTMLDivElement>) => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Tab'].includes(ev.key)) return;
      if (ev.key === 'Tab') {
        setMenuOpen(false);
        return;
      }
      const panel = menuPanelRef.current;
      if (!panel) return;
      const items = Array.from(
        panel.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'),
      );
      if (items.length === 0) return;
      const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);
      let nextIdx = 0;
      if (ev.key === 'Home') nextIdx = 0;
      else if (ev.key === 'End') nextIdx = items.length - 1;
      else if (ev.key === 'ArrowDown') nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length;
      else if (ev.key === 'ArrowUp')
        nextIdx = currentIdx < 0 ? items.length - 1 : (currentIdx - 1 + items.length) % items.length;
      ev.preventDefault();
      items[nextIdx]?.focus({ preventScroll: true });
    },
    [],
  );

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
      closeOverflowMenu();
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
    [actions, closeOverflowMenu, deliverable.savedOutputPath, persistDeliverableToOutputs, saving, t],
  );

  const handleCopyToMacClipboard = useCallback(
    async (ev: React.MouseEvent) => {
      ev.stopPropagation();
      closeOverflowMenu();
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
      if (!text) return;
      await copyDeliverableContent(text);
    },
    [
      closeOverflowMenu,
      copyDeliverableContent,
      deliverable.document,
      deliverable.html,
      deliverable.kind,
      deliverable.rawText,
      deliverable.scopeKey,
      resolvedTitle,
    ],
  );

  const handleRevealInFinder = useCallback(
    async (ev: React.MouseEvent) => {
      ev.stopPropagation();
      closeOverflowMenu();
      if (saving) return;
      try {
        let targetPath = deliverable.savedOutputPath ?? null;
        if (!targetPath) {
          setSaving(true);
          targetPath = await persistDeliverableToOutputs();
        }
        if (targetPath) {
          const ok = await openInFinder(normalizeWorkspaceRel(targetPath), 'reveal');
          if (!ok) {
            notifyWarning(t('feedback.finderOpenFailed'), targetPath);
          }
        }
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : t('managed.status.error'));
      } finally {
        setSaving(false);
      }
    },
    [closeOverflowMenu, deliverable.savedOutputPath, notifyWarning, persistDeliverableToOutputs, saving, t],
  );

  const isSynthesizingUnfinished = Boolean(deliverable.synthesizing && !hasReadyContent);
  const [synthElapsedSec, setSynthElapsedSec] = useState<number>(0);

  useEffect(() => {
    if (!isSynthesizingUnfinished) {
      setSynthElapsedSec(0);
      return;
    }
    const startedAt = deliverable.startedAt || deliverable.updatedAt || Date.now();
    const updateElapsed = () => {
      setSynthElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    };
    updateElapsed();
    const timer = window.setInterval(updateElapsed, 1000);
    return () => window.clearInterval(timer);
  }, [deliverable.outputId, deliverable.startedAt, deliverable.updatedAt, isSynthesizingUnfinished]);

  const handleStashToOutputs = useCallback(
    (ev: React.MouseEvent) => {
      ev.stopPropagation();
      closeOverflowMenu();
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
      closeOverflowMenu,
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
      closeOverflowMenu();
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
    [actions, closeOverflowMenu, deliverable.document, deliverable.scopeKey, resolvedTitle],
  );

  const liveKeySet = useMemo(() => {
    if (!liveTabUrls || liveTabUrls.length === 0) return null;
    return new Set(liveTabUrls.map((u) => normalizeSourceKey(u)).filter(Boolean));
  }, [liveTabUrls]);

  const visibleSources = useMemo(() => {
    if (isHtmlApp) return [];
    const raw = deliverable.sources ?? [];
    if (raw.length === 0) return [];
    const deduped: Array<typeof raw[number] & { displayHost: string; isOpenTab: boolean }> = [];
    const seenKeys = new Set<string>();
    for (const src of raw) {
      const key = normalizeSourceKey(src.url);
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      const displayHost = formatSourceDisplayName(src);
      deduped.push({
        ...src,
        displayHost,
        isOpenTab: Boolean(liveKeySet?.has(key)),
      });
    }
    const nonSearch = deduped.filter((s) => !SEARCH_ENGINE_HOST_RE.test(s.displayHost));
    return (nonSearch.length > 0 ? nonSearch : deduped).slice(0, 6);
  }, [deliverable.sources, isHtmlApp, liveKeySet]);

  const elapsedLabel = formatElapsedClock(synthElapsedSec);

  const focusedHeaderContent = (
    <>
      <button
        type="button"
        className="hi0-spatial-deliverable__back-btn"
        onPointerDown={(ev) => ev.stopPropagation()}
        onClick={(ev) => {
          ev.stopPropagation();
          onToggleFocus();
        }}
        title={t('managed.deliverable.backToCanvas')}
        aria-label={t('managed.deliverable.backToCanvas')}
      >
        <ArrowLeft size={13.5} strokeWidth={2} aria-hidden="true" />
        <span>{t('managed.deliverable.backShort')}</span>
      </button>

      <span className="hi0-spatial-deliverable__bar-sep" aria-hidden="true" />

      <span className="hi0-spatial-deliverable__bar-title">{resolvedTitle}</span>

      <span className="hi0-browser-niri-col__spacer" />

      {resolvedArtifactId ? (
        <ArtifactToolbarExtras
          artifactId={resolvedArtifactId}
          versions={artifactSession.versions}
          selectedVersion={artifactSession.selectedVersion}
          onSelectVersion={artifactSession.setSelectedVersion}
          viewport={artifactSession.viewport}
          onSelectViewport={artifactSession.setViewport}
          inspectorOpen={artifactSession.inspectorOpen}
          onToggleInspector={() => artifactSession.setInspectorOpen((v) => !v)}
          onOpenInspectorTab={(tab) => {
            artifactSession.setInspectorTab(tab);
            artifactSession.setInspectorOpen(true);
          }}
          annotateMode={artifactSession.annotateMode}
          onToggleAnnotate={() => artifactSession.setAnnotateMode((v) => !v)}
          lanShared={Boolean(artifactSession.lanState?.shared)}
          onOpenLanShare={() => artifactSession.setLanDialogOpen(true)}
          previewUrl={effectiveHtmlIframeUrl}
        />
      ) : null}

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

      {copiedFeedback || pinnedFeedback ? (
        <span className="hi0-spatial-deliverable__status-toast" role="status" aria-live="polite">
          <Check size={12} strokeWidth={2.2} aria-hidden="true" />
          <span>
            {copiedFeedback ? t('managed.deliverable.copied') : t('managed.iui.pinned')}
          </span>
        </span>
      ) : null}

      {hasExportableContent ? (
        <div className="hi0-spatial-deliverable__menu-wrap">
          <button
            ref={menuTriggerRef}
            id={menuTriggerId}
            type="button"
            className="hi0-spatial-deliverable__head-btn hi0-spatial-deliverable__head-btn--icon"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? menuId : undefined}
            aria-label={t('managed.deliverable.moreActions')}
            title={t('managed.deliverable.moreActions')}
            onPointerDown={(ev) => ev.stopPropagation()}
            onKeyDown={(ev) => {
              if (ev.key === 'ArrowDown') {
                ev.preventDefault();
                setMenuOpen(true);
                window.requestAnimationFrame(() => {
                  menuPanelRef.current
                    ?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')
                    ?.focus({ preventScroll: true });
                });
              }
            }}
            onClick={(ev) => {
              ev.stopPropagation();
              setMenuOpen((prev) => !prev);
            }}
          >
            <MoreHorizontal size={14} strokeWidth={2} aria-hidden="true" />
          </button>

          {menuOpen ? (
            <div
              ref={menuPanelRef}
              id={menuId}
              role="menu"
              aria-labelledby={menuTriggerId}
              className="hi0-spatial-deliverable__menu"
              onKeyDown={handleMenuKeyDown}
              onPointerDown={(ev) => ev.stopPropagation()}
            >
              <button
                type="button"
                role="menuitem"
                className="hi0-spatial-deliverable__menu-item"
                onClick={(ev) => void handleCopyToMacClipboard(ev)}
              >
                <span className="hi0-spatial-deliverable__menu-icon" aria-hidden="true">
                  {copiedFeedback ? (
                    <Check size={13} strokeWidth={2.1} />
                  ) : (
                    <Copy size={13} strokeWidth={1.9} />
                  )}
                </span>
                <span>
                  {copiedFeedback
                    ? t('managed.deliverable.copied')
                    : t('managed.deliverable.copyContent')}
                </span>
              </button>

              {deliverable.document ? (
                <button
                  type="button"
                  role="menuitem"
                  className="hi0-spatial-deliverable__menu-item"
                  onClick={handlePinToDesktop}
                >
                  <span className="hi0-spatial-deliverable__menu-icon" aria-hidden="true">
                    {pinnedFeedback ? (
                      <Check size={13} strokeWidth={2.1} />
                    ) : (
                      <Pin size={13} strokeWidth={1.9} />
                    )}
                  </span>
                  <span>
                    {pinnedFeedback ? t('managed.iui.pinned') : t('managed.iui.pinToDesktop')}
                  </span>
                </button>
              ) : null}

              {hasReadyContent && !deliverable.savedOutputPath ? (
                <button
                  type="button"
                  role="menuitem"
                  className="hi0-spatial-deliverable__menu-item"
                  disabled={saving}
                  onClick={(ev) => void handleSaveToOutputs(ev)}
                >
                  <span className="hi0-spatial-deliverable__menu-icon" aria-hidden="true">
                    <FolderDown size={13} strokeWidth={1.9} />
                  </span>
                  <span>{t('managed.voice.saveToOutputs')}</span>
                </button>
              ) : null}

              <hr className="hi0-spatial-deliverable__menu-sep" aria-hidden="true" />

              <button
                type="button"
                role="menuitem"
                className="hi0-spatial-deliverable__menu-item"
                disabled={saving}
                onClick={(ev) => void handleRevealInFinder(ev)}
              >
                <span className="hi0-spatial-deliverable__menu-icon" aria-hidden="true">
                  <FolderOpen size={13} strokeWidth={1.9} />
                </span>
                <span>{t('managed.deliverable.revealInFinder')}</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      <button
        type="button"
        className="hi0-browser-niri-col__close"
        aria-label={
          isSynthesizingUnfinished
            ? t('managed.deliverable.cancelSynthesis')
            : t('managed.deliverable.closeCard')
        }
        title={
          isSynthesizingUnfinished
            ? t('managed.deliverable.cancelSynthesis')
            : t('managed.deliverable.stashToOutputs')
        }
        onPointerDown={(ev) => ev.stopPropagation()}
        onClick={handleStashToOutputs}
      >
        <X size={13} strokeWidth={2} />
      </button>
    </>
  );

  const sourceProvenanceStrip =
    visibleSources.length > 0 ? (
      <div
        className="hi0-spatial-deliverable__sources"
        role="group"
        aria-label={t('managed.deliverable.sourcesLabel')}
      >
        <span className="hi0-spatial-deliverable__sources-label">
          {t('managed.deliverable.sourcesLabel')}
        </span>
        <div className="hi0-spatial-deliverable__source-list">
          {visibleSources.map((src, idx) => (
            <button
              key={src.url}
              type="button"
              className="hi0-spatial-deliverable__source-pill"
              data-open-tab={src.isOpenTab ? 'true' : undefined}
              title={
                src.label !== src.displayHost
                  ? `${src.label} — ${src.displayHost}`
                  : isGroundingRedirectUrl(src.url)
                    ? src.displayHost
                    : src.url
              }
              onPointerEnter={() => handleHoverUrl(src.url)}
              onPointerLeave={() => handleHoverUrl(null)}
              onFocus={() => handleHoverUrl(src.url)}
              onBlur={() => handleHoverUrl(null)}
              onClick={() => handleOpenUrl(src.url)}
            >
              <span
                className="hi0-spatial-deliverable__source-idx tabular-nums"
                aria-hidden="true"
              >
                {idx + 1}
              </span>
              <span className="hi0-spatial-deliverable__source-host">{src.displayHost}</span>
              <ArrowUpRight size={11.5} strokeWidth={2} aria-hidden="true" />
            </button>
          ))}
        </div>
      </div>
    ) : null;

  return (
    <article
      className={`hi0-browser-spatial-card hi0-spatial-deliverable hi0-spatial-deliverable--${mode}${isTile && !isStripWindowedTile ? ' hi0-spatial-deliverable--windowless' : ''}${isStripWindowedTile ? ' hi0-spatial-deliverable--strip-window' : ''}`}
      data-deliverable-card="true"
      data-spatial-card-id={`__hi0_deliverable__:${deliverable.outputId}`}
      data-card-size={cardSize}
      data-strip-focused={isDirectInteractiveInStrip ? 'true' : undefined}
      data-spotlight-hero={isSpotlightHero ? 'true' : undefined}
      data-output-id={deliverable.outputId}
      data-streaming={String(deliverable.streaming || deliverable.synthesizing)}
      style={
        isTile && placement
          ? screenTransform
            ? {
                left: '0px',
                top: '0px',
                width: `${placement.width}px`,
                height: `${placement.height}px`,
                transformOrigin: '0 0',
                transform: screenTransform,
              }
            : {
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
      {!isTile ? (
        <header className="hi0-spatial-deliverable__focused-bar">{focusedHeaderContent}</header>
      ) : isStripWindowedTile ? (
        <header className="hi0-spatial-deliverable__focused-bar hi0-spatial-deliverable__strip-bar">
          <span className="hi0-spatial-deliverable__bar-title">{resolvedTitle}</span>
          <span className="hi0-browser-niri-col__spacer" />
          {resolvedArtifactId ? (
            <ArtifactToolbarExtras
              artifactId={resolvedArtifactId}
              versions={artifactSession.versions}
              selectedVersion={artifactSession.selectedVersion}
              onSelectVersion={artifactSession.setSelectedVersion}
              viewport={artifactSession.viewport}
              onSelectViewport={artifactSession.setViewport}
              inspectorOpen={artifactSession.inspectorOpen}
              onToggleInspector={() => artifactSession.setInspectorOpen((v) => !v)}
              onOpenInspectorTab={(tab) => {
                artifactSession.setInspectorTab(tab);
                artifactSession.setInspectorOpen(true);
              }}
              annotateMode={artifactSession.annotateMode}
              onToggleAnnotate={() => artifactSession.setAnnotateMode((v) => !v)}
              lanShared={Boolean(artifactSession.lanState?.shared)}
              onOpenLanShare={() => artifactSession.setLanDialogOpen(true)}
              previewUrl={effectiveHtmlIframeUrl}
              compact
            />
          ) : null}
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
          {copiedFeedback || pinnedFeedback ? (
            <span className="hi0-spatial-deliverable__status-toast" role="status" aria-live="polite">
              <Check size={12} strokeWidth={2.2} aria-hidden="true" />
              <span>
                {copiedFeedback ? t('managed.deliverable.copied') : t('managed.iui.pinned')}
              </span>
            </span>
          ) : null}
          {hasExportableContent ? (
            <div className="hi0-spatial-deliverable__menu-wrap">
              <button
                ref={menuTriggerRef}
                id={menuTriggerId}
                type="button"
                className="hi0-spatial-deliverable__head-btn hi0-spatial-deliverable__head-btn--icon"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                aria-controls={menuOpen ? menuId : undefined}
                aria-label={t('managed.deliverable.moreActions')}
                title={t('managed.deliverable.moreActions')}
                onPointerDown={(ev) => ev.stopPropagation()}
                onClick={(ev) => {
                  ev.stopPropagation();
                  setMenuOpen((prev) => !prev);
                }}
              >
                <MoreHorizontal size={14} strokeWidth={2} aria-hidden="true" />
              </button>
              {menuOpen ? (
                <div
                  ref={menuPanelRef}
                  id={menuId}
                  role="menu"
                  aria-labelledby={menuTriggerId}
                  className="hi0-spatial-deliverable__menu"
                  onKeyDown={handleMenuKeyDown}
                  onPointerDown={(ev) => ev.stopPropagation()}
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="hi0-spatial-deliverable__menu-item"
                    onClick={(ev) => void handleCopyToMacClipboard(ev)}
                  >
                    <span className="hi0-spatial-deliverable__menu-icon" aria-hidden="true">
                      {copiedFeedback ? <Check size={13} strokeWidth={2.1} /> : <Copy size={13} strokeWidth={1.9} />}
                    </span>
                    <span>
                      {copiedFeedback
                        ? t('managed.deliverable.copied')
                        : t('managed.deliverable.copyContent')}
                    </span>
                  </button>
                  {deliverable.document ? (
                    <button
                      type="button"
                      role="menuitem"
                      className="hi0-spatial-deliverable__menu-item"
                      onClick={handlePinToDesktop}
                    >
                      <span className="hi0-spatial-deliverable__menu-icon" aria-hidden="true">
                        {pinnedFeedback ? <Check size={13} strokeWidth={2.1} /> : <Pin size={13} strokeWidth={1.9} />}
                      </span>
                      <span>
                        {pinnedFeedback ? t('managed.iui.pinned') : t('managed.iui.pinToDesktop')}
                      </span>
                    </button>
                  ) : null}
                  {hasReadyContent && !deliverable.savedOutputPath ? (
                    <button
                      type="button"
                      role="menuitem"
                      className="hi0-spatial-deliverable__menu-item"
                      disabled={saving}
                      onClick={(ev) => void handleSaveToOutputs(ev)}
                    >
                      <span className="hi0-spatial-deliverable__menu-icon" aria-hidden="true">
                        <FolderDown size={13} strokeWidth={1.9} />
                      </span>
                      <span>{t('managed.voice.saveToOutputs')}</span>
                    </button>
                  ) : null}
                  <hr className="hi0-spatial-deliverable__menu-sep" aria-hidden="true" />
                  <button
                    type="button"
                    role="menuitem"
                    className="hi0-spatial-deliverable__menu-item"
                    disabled={saving}
                    onClick={(ev) => void handleRevealInFinder(ev)}
                  >
                    <span className="hi0-spatial-deliverable__menu-icon" aria-hidden="true">
                      <FolderOpen size={13} strokeWidth={1.9} />
                    </span>
                    <span>{t('managed.deliverable.revealInFinder')}</span>
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
          {onToggleWide ? (
            <button
              type="button"
              className="hi0-spatial-deliverable__head-btn hi0-spatial-deliverable__head-btn--icon"
              aria-label={t('managed.deliverable.focusCard')}
              title={t('managed.deliverable.focusCard')}
              aria-pressed={stripExpandedWide}
              onPointerDown={(ev) => ev.stopPropagation()}
              onClick={(ev) => {
                ev.stopPropagation();
                onToggleWide();
              }}
            >
              <Maximize2 size={13} strokeWidth={2} aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            className="hi0-browser-niri-col__close"
            aria-label={
              isSynthesizingUnfinished
                ? t('managed.deliverable.cancelSynthesis')
                : t('managed.deliverable.closeCard')
            }
            title={
              isSynthesizingUnfinished
                ? t('managed.deliverable.cancelSynthesis')
                : t('managed.deliverable.stashToOutputs')
            }
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={handleStashToOutputs}
          >
            <X size={13} strokeWidth={2} />
          </button>
        </header>
      ) : (
        /* Windowless editorial tile: whisper-quiet floating top-right expand & close actions (Thinking Machines style) */
        <div
          className="hi0-spatial-deliverable__tile-corner"
          style={{
            transform: `scale(${(1 / counterScale).toFixed(4)})`,
          }}
        >
          {deliverable.streaming && !isSynthesizingUnfinished ? (
            <span className="hi0-spatial-deliverable__tile-live-tag tabular-nums">
              <span className="hi0-spatial-deliverable__live-dot" aria-hidden="true" />
              <span>{t('managed.iui.streaming')}</span>
            </span>
          ) : null}
          {!isSynthesizingUnfinished ? (
            <button
              type="button"
              className="hi0-spatial-deliverable__corner-btn"
              aria-label={t('managed.deliverable.focusCard')}
              title={t('managed.deliverable.focusCard')}
              onPointerDown={(ev) => ev.stopPropagation()}
              onClick={(ev) => {
                ev.stopPropagation();
                onToggleFocus();
              }}
            >
              <Maximize2 size={13} strokeWidth={2} aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            className="hi0-spatial-deliverable__corner-btn"
            aria-label={
              isSynthesizingUnfinished
                ? t('managed.deliverable.cancelSynthesis')
                : t('managed.deliverable.closeCard')
            }
            title={
              isSynthesizingUnfinished
                ? t('managed.deliverable.cancelSynthesis')
                : t('managed.deliverable.stashToOutputs')
            }
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={handleStashToOutputs}
          >
            <X size={13.5} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="hi0-spatial-deliverable__body">
        {saveError ? (
          <div className="hi0-spatial-deliverable__error" role="alert">
            {saveError}
          </div>
        ) : null}

        {isImageCard && resolvedImageSrc ? (
          <div className="hi0-spatial-deliverable__image-stage">
            <img
              className="hi0-spatial-deliverable__image"
              src={resolvedImageSrc}
              alt={resolvedTitle}
              onLoad={(ev) => {
                const img = ev.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  updateSpatialDeliverableIntrinsicSize(
                    deliverable.outputId,
                    img.naturalWidth,
                    img.naturalHeight,
                  );
                }
              }}
            />
            {isTile && !isDirectInteractiveInStrip ? (
              <button
                type="button"
                className="hi0-wayland-spatial-card__activate"
                aria-label={t('managed.deliverable.focusCard')}
                onPointerDown={(ev) => ev.stopPropagation()}
                onClick={(ev) => {
                  ev.stopPropagation();
                  onToggleFocus();
                }}
              />
            ) : null}
          </div>
        ) : isHtmlApp && (effectiveHtmlIframeUrl || (deliverable.html && !deliverable.savedOutputPath)) ? (
          <div className="hi0-spatial-deliverable__app-stage">
            <div className="hi0-art-stage-split">
              <div className="hi0-art-viewport-canvas">
                <div
                  className="hi0-art-viewport-frame-wrap"
                  data-constrained={artifactSession.viewport !== 'full' ? 'true' : 'false'}
                  style={
                    artifactSession.viewport !== 'full'
                      ? { width: `${artifactSession.viewport}px` }
                      : undefined
                  }
                >
                  <iframe
                    ref={appFrameRef}
                    className={`hi0-spatial-deliverable__app-frame${isTile && !isDirectInteractiveInStrip ? ' hi0-spatial-deliverable__app-frame--tile' : ''}`}
                    title={resolvedTitle}
                    sandbox={getArtifactIframeSandbox(effectiveHtmlIframeUrl)}
                    allow={
                      isDedicatedArtifactSubdomainUrl(effectiveHtmlIframeUrl)
                        ? ARTIFACT_IFRAME_ALLOW
                        : undefined
                    }
                    referrerPolicy="no-referrer"
                    {...(effectiveHtmlIframeUrl
                      ? { src: effectiveHtmlIframeUrl }
                      : { srcDoc: deliverable.html })}
                  />
                </div>
              </div>
              {resolvedArtifactId && artifactSession.inspectorOpen ? (
                <ArtifactInspectorDrawer
                  artifactId={resolvedArtifactId}
                  activeVersion={artifactSession.activeVersion}
                  versions={artifactSession.versions}
                  initialTab={artifactSession.inspectorTab}
                  pendingAnchor={artifactSession.pendingAnchor}
                  onClearPendingAnchor={() => artifactSession.setPendingAnchor(null)}
                  onClose={() => artifactSession.setInspectorOpen(false)}
                />
              ) : null}
            </div>
            {resolvedArtifactId ? (
              <ArtifactLanShareDialog
                artifactId={resolvedArtifactId}
                open={artifactSession.lanDialogOpen}
                initialState={artifactSession.lanState}
                onOpenChange={artifactSession.setLanDialogOpen}
                onStateChange={artifactSession.setLanState}
              />
            ) : null}
            {isTile && !isDirectInteractiveInStrip ? (
              isStripWindowedTile ? (
                <button
                  type="button"
                  className="hi0-wayland-spatial-card__activate"
                  aria-label={t('managed.deliverable.focusCard')}
                  onPointerDown={(ev) => ev.stopPropagation()}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    onToggleFocus();
                  }}
                />
              ) : (
                <>
                  <span
                    className="hi0-spatial-deliverable__tile-app-pill"
                    style={{ transform: `scale(${(1 / counterScale).toFixed(4)})` }}
                    aria-hidden="true"
                  >
                    {resolvedTitle}
                  </span>
                  <button
                    type="button"
                    className="hi0-spatial-deliverable__tile-focus-cover"
                    aria-label={t('managed.deliverable.focusCard')}
                    onPointerDown={(ev) => ev.stopPropagation()}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      onToggleFocus();
                    }}
                  >
                    <span
                      className="hi0-spatial-deliverable__tile-cta"
                      style={{ transform: `scale(${(1 / counterScale).toFixed(4)})` }}
                      aria-hidden="true"
                    >
                      <Maximize2 size={13} strokeWidth={2} />
                      <span>{t('managed.deliverable.openToRead')}</span>
                    </span>
                  </button>
                </>
              )
            ) : null}
          </div>
        ) : (
          <div
            className={`hi0-spatial-deliverable__doc-stage${isTile && !isDirectInteractiveInStrip ? ' hi0-spatial-deliverable__doc-stage--tile' : ''}`}
          >
            <div className="hi0-spatial-deliverable__scroll">
              <div className="hi0-spatial-deliverable__sheet">
                {deliverable.document ? (
                  <>
                    <div className="hi0-spatial-deliverable__doc-head">
                      {deliverable.document.badge ? (
                        <div
                          className="hi0-spatial-deliverable__doc-kicker"
                          data-tone={mapDocBadgeTone(deliverable.document.badgeTone)}
                        >
                          {deliverable.document.badge}
                        </div>
                      ) : null}
                      <div className="hi0-spatial-deliverable__doc-title-row">
                        <h2 className="hi0-spatial-deliverable__doc-title">{resolvedTitle}</h2>
                        {isTile && visibleSources.length > 0 ? (
                          <span className="hi0-spatial-deliverable__source-count tabular-nums">
                            <Globe size={11} strokeWidth={1.9} aria-hidden="true" />
                            <span>
                              {t('managed.deliverable.sourcesCount', {
                                count: visibleSources.length,
                              })}
                            </span>
                          </span>
                        ) : null}
                      </div>
                      {deliverable.document.subtitle ? (
                        <p className="hi0-spatial-deliverable__doc-subtitle">
                          {deliverable.document.subtitle}
                        </p>
                      ) : null}
                      {!isTile || isDirectInteractiveInStrip ? sourceProvenanceStrip : null}
                    </div>

                    <IntelligentUiRenderer
                      document={deliverable.document}
                      scopeKey={deliverable.scopeKey}
                      surface="canvas"
                      streaming={deliverable.streaming}
                      hidePinAction
                      hideDocumentHeader
                      hideVoicePromptButtons
                      onAction={{
                        onHoverUrl: handleHoverUrl,
                        onOpenUrl: handleOpenUrl,
                      }}
                    />
                  </>
                ) : (
                  <div className="hi0-spatial-deliverable__building" aria-busy="true">
                    <div className="hi0-spatial-deliverable__building-title">{resolvedTitle}</div>
                    <div className="hi0-spatial-deliverable__building-center">
                      <div className="hi0-spatial-deliverable__building-status tabular-nums">
                        {t('managed.deliverable.startingTimer', { time: elapsedLabel })}
                      </div>
                      <div className="hi0-spatial-deliverable__building-track" aria-hidden="true">
                        <span className="hi0-spatial-deliverable__building-bar" />
                      </div>
                      <p className="hi0-spatial-deliverable__building-hint">
                        {t('managed.deliverable.keepTalkingHint')}
                      </p>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {isTile && !isDirectInteractiveInStrip ? (
              isStripWindowedTile ? (
                <button
                  type="button"
                  className="hi0-wayland-spatial-card__activate"
                  aria-label={t('managed.deliverable.focusCard')}
                  onPointerDown={(ev) => ev.stopPropagation()}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    onToggleFocus();
                  }}
                />
              ) : (
                <button
                  type="button"
                  className="hi0-spatial-deliverable__tile-focus-cover"
                  aria-label={t('managed.deliverable.focusCard')}
                  onPointerDown={(ev) => ev.stopPropagation()}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    onToggleFocus();
                  }}
                >
                  {!isSynthesizingUnfinished ? (
                    <span
                      className="hi0-spatial-deliverable__tile-cta"
                      style={{ transform: `scale(${(1 / counterScale).toFixed(4)})` }}
                      aria-hidden="true"
                    >
                      <Maximize2 size={13} strokeWidth={2} />
                      <span>{t('managed.deliverable.openToRead')}</span>
                    </span>
                  ) : null}
                </button>
              )
            ) : null}
          </div>
        )}
      </div>
    </article>
  );
}

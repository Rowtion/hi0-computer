import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Redo2,
  RotateCw,
  Undo2,
  X,
} from 'lucide-react';
import type { LiveWorkspaceOutput } from '../types/activity';
import { openInFinder } from '../chat/space-types';
import { useI18n } from '../i18n';
import { detectClientHostOs } from '../lib/host-platform';
import { appendViewerTokenToUrl } from '../lib/hub-auth';
import {
  ACTIVITY_IMAGE_EXTS,
  extOfName,
  formatByteSize,
  formatFullTimestamp,
  normalizeWorkspaceRel,
  parseDelimitedRows,
} from '../native-apps/activity-helpers';
import { renderHighlightedCode, renderMarkdownDocument } from '../native-apps/editor-render';
import { classifyWorkspaceFile } from '../native-apps/file-types';
import { Button, Tooltip } from '../ui';
import './space-quick-look.css';

export interface SpaceQuickLookOverlayProps {
  /** Workspace-relative path (e.g. `out/chart.png` or `__studio__/st_...`), or null when closed */
  filePath: string | null;
  /** Optional sibling list for left/right arrow browsing */
  recentOutputs?: readonly LiveWorkspaceOutput[];
  /** Cloud / online demo mode: show Download + Open tab instead of host Finder / Copy path */
  demoMode?: boolean;
  onClose: () => void;
  onSelectPath?: (relPath: string) => void;
}

const QL_SPRING = { type: 'spring' as const, stiffness: 420, damping: 32, mass: 0.78 };

type QuickLookKind = 'studio' | 'image' | 'pdf' | 'html' | 'markdown' | 'data' | 'code' | 'doc';

function resolveQuickLookKind(
  name: string,
  relPath: string,
  matched?: LiveWorkspaceOutput | null,
): QuickLookKind {
  if (
    matched?.kind === 'studio' ||
    relPath.startsWith('__studio__/') ||
    name.endsWith('.studio')
  ) {
    return 'studio';
  }
  const ext = extOfName(name);
  if (ACTIVITY_IMAGE_EXTS.has(ext)) return 'image';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.md' || ext === '.markdown' || ext === '.txt') return 'markdown';
  if (ext === '.csv' || ext === '.tsv') return 'data';
  if (classifyWorkspaceFile(name).isCode) return 'code';
  return 'doc';
}

function buildQuickLookFileUrl(relPath: string, mtimeMs?: number, download = false): string {
  const qs = mtimeMs ? `&t=${Math.round(mtimeMs)}` : '';
  const dl = download ? '&download=1' : '';
  return appendViewerTokenToUrl(`/api/space/file?path=${encodeURIComponent(relPath)}${qs}${dl}`);
}

function readActiveDocumentTheme(): 'light' | 'dark' {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.dataset.theme;
    if (attr === 'light' || attr === 'dark') return attr;
  }
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches) {
    return 'light';
  }
  return 'dark';
}

function withStudioThemeParam(rawUrl: string, theme: 'light' | 'dark'): string {
  const sep = rawUrl.includes('?') ? '&' : '?';
  return `${rawUrl}${sep}__hi0_theme=${theme}`;
}

export function isMcpEmbedWindow(search?: string): boolean {
  try {
    const raw =
      typeof search === 'string'
        ? search
        : typeof window !== 'undefined'
          ? window.location.search
          : '';
    return new URLSearchParams(raw).get('mcp') === '1';
  } catch {
    return false;
  }
}

export function openQuickLookExternalUrl(
  rawUrl: string,
  opts?: {
    win?: {
      location?: { search?: string; href?: string };
      parent?: { postMessage?: (message: unknown, targetOrigin: string) => void } | null;
      open?: (url: string, target?: string, features?: string) => unknown;
    };
  },
): void {
  const win = opts?.win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win) return;
  let resolvedUrl = rawUrl.trim();
  if (!/^https?:\/\//i.test(resolvedUrl) && win.location?.href) {
    try {
      resolvedUrl = new URL(resolvedUrl, win.location.href).href;
    } catch {
      // Keep rawUrl if URL resolution fails
    }
  }
  if (!/^https?:\/\//i.test(resolvedUrl)) {
    return;
  }
  if (isMcpEmbedWindow(win.location?.search ?? '') && win.parent && win.parent !== win) {
    try {
      win.parent.postMessage?.({ type: 'hi0-mcp-open-url', url: resolvedUrl }, '*');
      return;
    } catch {
      // Fall through to window.open
    }
  }
  win.open?.(resolvedUrl, '_blank', 'noopener,noreferrer');
}

interface StudioOpenState {
  rel: string;
  loading: boolean;
  frameUrl: string | null;
  revealPath: string | null;
  error: string | null;
}

export function SpaceQuickLookOverlay({
  filePath,
  recentOutputs = [],
  demoMode = false,
  onClose,
  onSelectPath,
}: SpaceQuickLookOverlayProps) {
  const { t } = useI18n();
  const hostOs = detectClientHostOs();
  const revealLabel =
    hostOs === 'windows'
      ? t('outputs.host.revealExplorer')
      : hostOs === 'linux'
        ? t('outputs.host.revealFolder')
        : t('outputs.host.revealFinder');
  const reducedMotion = useReducedMotion() ?? false;

  const [copiedPath, setCopiedPath] = useState(false);
  const [docTheme, setDocTheme] = useState<'light' | 'dark'>(() => readActiveDocumentTheme());
  const [docState, setDocState] = useState<{
    path: string;
    loading: boolean;
    text: string | null;
    error: string | null;
  }>({
    path: '',
    loading: false,
    text: null,
    error: null,
  });
  const [docRetrySeq, setDocRetrySeq] = useState(0);
  const [studioState, setStudioState] = useState<StudioOpenState>({
    rel: '',
    loading: false,
    frameUrl: null,
    revealPath: null,
    error: null,
  });
  const [studioRetrySeq, setStudioRetrySeq] = useState(0);
  const [studioHistory, setStudioHistory] = useState<{
    supported: boolean;
    canUndo: boolean;
    canRedo: boolean;
  }>({ supported: false, canUndo: false, canRedo: false });
  const studioFrameRef = useRef<HTMLIFrameElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const normRel = filePath ? normalizeWorkspaceRel(filePath) : null;

  const browsableList = useMemo(
    () =>
      recentOutputs
        .filter((o) => !o.isDirectory)
        .map((o) => ({ item: o, rel: normalizeWorkspaceRel(o.path) })),
    [recentOutputs],
  );

  const currentIdx = useMemo(() => {
    if (!normRel) return -1;
    return browsableList.findIndex((x) => x.rel === normRel);
  }, [browsableList, normRel]);

  const activeMeta = useMemo(() => {
    if (!normRel) return null;
    const matched = currentIdx >= 0 ? browsableList[currentIdx].item : null;
    const name = matched?.name || normRel.split('/').pop() || normRel;
    const title = matched?.title?.trim() || name;
    const kind = resolveQuickLookKind(name, normRel, matched);
    const revealRel =
      kind === 'studio'
        ? matched?.revealPath
          ? normalizeWorkspaceRel(matched.revealPath)
          : null
        : normRel;
    const displayPath = revealRel
      ? revealRel.startsWith('projects/') || revealRel.startsWith('host/')
        ? `/${revealRel}`
        : `/workspace/${revealRel}`
      : '';
    return {
      rel: normRel,
      name,
      title,
      kind,
      revealRel,
      previewRel: matched?.previewPath ? normalizeWorkspaceRel(matched.previewPath) : null,
      displayPath,
      size: matched?.size ?? 0,
      mtimeMs: matched?.mtimeMs ?? 0,
      ownerDisplayName: matched?.ownerDisplayName,
      ownerColor: matched?.ownerColor,
    };
  }, [normRel, browsableList, currentIdx]);

  // Keep studio iframe theme synchronized with host document theme
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const syncTheme = () => {
      const next = readActiveDocumentTheme();
      setDocTheme(next);
      try {
        studioFrameRef.current?.contentWindow?.postMessage(
          { type: 'hi0:bridge:init', theme: next },
          '*',
        );
      } catch {
        // Ignore cross-frame post error
      }
    };
    syncTheme();
    const obs = new MutationObserver(syncTheme);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);

  // Load text content for text/markdown/csv/code files
  useEffect(() => {
    if (!activeMeta) return;
    if (
      activeMeta.kind === 'studio' ||
      activeMeta.kind === 'image' ||
      activeMeta.kind === 'pdf' ||
      activeMeta.kind === 'html'
    ) {
      return;
    }
    let cancelled = false;
    setDocState({ path: activeMeta.rel, loading: true, text: null, error: null });
    void fetch(`/api/space/text?path=${encodeURIComponent(activeMeta.rel)}`)
      .then(async (r) => {
        const body = (await r.json().catch(() => null)) as {
          ok?: boolean;
          content?: string;
          error?: string;
        } | null;
        if (cancelled) return;
        if (r.ok && body?.ok && typeof body.content === 'string') {
          setDocState({
            path: activeMeta.rel,
            loading: false,
            text: body.content,
            error: null,
          });
        } else {
          setDocState({
            path: activeMeta.rel,
            loading: false,
            text: null,
            error: body?.error || t('quickLook.loadFailed'),
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDocState({
            path: activeMeta.rel,
            loading: false,
            text: null,
            error: t('quickLook.loadFailed'),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeMeta, docRetrySeq, t]);

  // Open & auto-wake Studio App sessions when selected in Quick Look
  useEffect(() => {
    if (!activeMeta || activeMeta.kind !== 'studio') return;
    let cancelled = false;
    setStudioHistory({ supported: false, canUndo: false, canRedo: false });
    setStudioState({
      rel: activeMeta.rel,
      loading: true,
      frameUrl: null,
      revealPath: activeMeta.revealRel,
      error: null,
    });
    void fetch('/api/space/studios/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: activeMeta.rel }),
    })
      .then(async (r) => {
        const body = (await r.json().catch(() => null)) as {
          ok?: boolean;
          frameUrl?: string;
          revealPath?: string;
          error?: string;
        } | null;
        if (cancelled) return;
        if (body?.ok && typeof body.frameUrl === 'string' && body.frameUrl) {
          setStudioState({
            rel: activeMeta.rel,
            loading: false,
            frameUrl: body.frameUrl,
            revealPath: body.revealPath ? normalizeWorkspaceRel(body.revealPath) : activeMeta.revealRel,
            error: null,
          });
        } else {
          setStudioState({
            rel: activeMeta.rel,
            loading: false,
            frameUrl: null,
            revealPath: activeMeta.revealRel,
            error: body?.error || t('quickLook.studioOffline'),
          });
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setStudioState({
          rel: activeMeta.rel,
          loading: false,
          frameUrl: null,
          revealPath: activeMeta.revealRel,
          error: err instanceof Error ? err.message : t('quickLook.studioOffline'),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [activeMeta?.rel, activeMeta?.kind, activeMeta?.revealRel, studioRetrySeq, t]);

  const sendStudioCommand = useCallback((command: 'undo' | 'redo') => {
    try {
      studioFrameRef.current?.contentWindow?.postMessage(
        { type: 'hi0:bridge:cmd', command },
        '*',
      );
    } catch {
      // Ignore postMessage failure
    }
  }, []);

  // Wire sandboxed Studio iframe postMessage bridge (`revealFile`, `openLink`, `setHistoryState`, theme init)
  useEffect(() => {
    if (!activeMeta || activeMeta.kind !== 'studio') return;
    const onMessage = (ev: MessageEvent) => {
      const iframe = studioFrameRef.current;
      if (!iframe || ev.source !== iframe.contentWindow || ev.origin !== 'null') return;
      const d = ev.data as Record<string, unknown> | null;
      if (!d || typeof d !== 'object') return;
      if (d.type === 'hi0:bridge:ready') {
        try {
          iframe.contentWindow?.postMessage(
            { type: 'hi0:bridge:init', theme: readActiveDocumentTheme() },
            '*',
          );
        } catch {
          // Ignore
        }
        return;
      }
      if (d.type === 'hi0:bridge:history') {
        setStudioHistory({
          supported: Boolean(d.supported),
          canUndo: Boolean(d.canUndo),
          canRedo: Boolean(d.canRedo),
        });
        return;
      }
      if (d.type === 'hi0:bridge:req' && typeof d.id === 'string') {
        const reqId = d.id;
        const action = typeof d.action === 'string' ? d.action : '';
        const payload =
          d.payload && typeof d.payload === 'object' ? (d.payload as Record<string, unknown>) : {};
        const reply = (result: Record<string, unknown>) => {
          try {
            iframe.contentWindow?.postMessage({ type: 'hi0:bridge:res', id: reqId, result }, '*');
          } catch {
            // Ignore
          }
        };
        if (action === 'reveal' && !demoMode) {
          const rawPath = typeof payload.path === 'string' ? payload.path.trim() : '';
          if (!rawPath) {
            reply({ ok: false, error: 'Missing path' });
            return;
          }
          const rel = normalizeWorkspaceRel(rawPath);
          setStudioState((prev) => ({ ...prev, revealPath: rel }));
          void openInFinder(rel)
            .then(() => reply({ ok: true }))
            .catch((err: unknown) =>
              reply({ ok: false, error: err instanceof Error ? err.message : String(err) }),
            );
          return;
        }
        if (action === 'open_link' && typeof payload.url === 'string' && /^https?:\/\//i.test(payload.url)) {
          openQuickLookExternalUrl(payload.url);
          reply({ ok: true });
          return;
        }
        reply({ ok: false, error: `Unsupported action in Quick Look: ${action}` });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [activeMeta, demoMode]);

  const canStepPrev = currentIdx > 0 && Boolean(onSelectPath);
  const canStepNext =
    currentIdx >= 0 && currentIdx < browsableList.length - 1 && Boolean(onSelectPath);

  const isOpen = Boolean(activeMeta);

  // Focus management: focus dialog on open and restore previous focus on close
  useEffect(() => {
    if (!isOpen) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const rafId = window.requestAnimationFrame(() => {
      const container = dialogRef.current;
      if (container && !container.contains(document.activeElement)) {
        container.focus({ preventScroll: true });
      }
    });
    return () => {
      window.cancelAnimationFrame(rafId);
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus({ preventScroll: true });
      }
    };
  }, [isOpen]);

  // Keyboard shortcuts: Esc to dismiss, Tab focus containment, Cmd/Ctrl+Z for Studio Undo/Redo, Left/Right arrows to flip through deliverables
  useEffect(() => {
    if (!activeMeta) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        onClose();
        return;
      }
      if (ev.key === 'Tab') {
        const container = dialogRef.current;
        if (container) {
          const focusables = Array.from(
            container.querySelectorAll<HTMLElement>(
              'button:not(:disabled), a[href], input:not(:disabled), [tabindex]:not([tabindex="-1"])',
            ),
          ).filter((el) => el.offsetParent !== null);
          if (focusables.length > 0) {
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const current = document.activeElement as HTMLElement | null;
            if (ev.shiftKey) {
              if (!current || current === first || !container.contains(current)) {
                ev.preventDefault();
                last.focus();
              }
            } else if (!current || current === last || !container.contains(current)) {
              ev.preventDefault();
              first.focus();
            }
          }
        }
        return;
      }
      if (activeMeta.kind === 'studio' && studioHistory.supported && (ev.metaKey || ev.ctrlKey) && !ev.altKey) {
        const k = ev.key.toLowerCase();
        if (k === 'z' && !ev.shiftKey && studioHistory.canUndo) {
          ev.preventDefault();
          sendStudioCommand('undo');
          return;
        }
        if (((k === 'z' && ev.shiftKey) || (k === 'y' && ev.ctrlKey)) && studioHistory.canRedo) {
          ev.preventDefault();
          sendStudioCommand('redo');
          return;
        }
      }
      if (ev.key === 'ArrowLeft' && canStepPrev && onSelectPath) {
        ev.preventDefault();
        onSelectPath(browsableList[currentIdx - 1].rel);
      } else if (ev.key === 'ArrowRight' && canStepNext && onSelectPath) {
        ev.preventDefault();
        onSelectPath(browsableList[currentIdx + 1].rel);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    activeMeta,
    canStepPrev,
    canStepNext,
    currentIdx,
    browsableList,
    onClose,
    onSelectPath,
    studioHistory,
    sendStudioCommand,
  ]);

  const fileUrl = activeMeta ? buildQuickLookFileUrl(activeMeta.rel, activeMeta.mtimeMs) : '';
  const previewUrl = activeMeta
    ? (() => {
        const encodedPath = activeMeta.rel
          .replace(/^\/+/, '')
          .split('/')
          .filter((seg) => seg.length > 0)
          .map((seg) => encodeURIComponent(seg))
          .join('/');
        const qs = activeMeta.mtimeMs ? `?t=${activeMeta.mtimeMs}` : '';
        return appendViewerTokenToUrl(`/api/space/preview/${encodedPath}${qs}`);
      })()
    : '';
  const downloadUrl = activeMeta
    ? buildQuickLookFileUrl(activeMeta.rel, activeMeta.mtimeMs, true)
    : '';
  const studioFrameUrl =
    activeMeta?.kind === 'studio' &&
    studioState.rel === activeMeta.rel &&
    studioState.frameUrl
      ? withStudioThemeParam(studioState.frameUrl, docTheme)
      : null;
  const effectiveRevealRel =
    activeMeta?.kind === 'studio'
      ? (studioState.rel === activeMeta.rel ? studioState.revealPath : null) ?? activeMeta.revealRel
      : activeMeta?.rel ?? null;
  const effectiveDisplayPath = effectiveRevealRel
    ? effectiveRevealRel.startsWith('projects/') || effectiveRevealRel.startsWith('host/')
      ? `/${effectiveRevealRel}`
      : `/workspace/${effectiveRevealRel}`
    : '';

  return (
    <AnimatePresence>
      {activeMeta ? (
        <motion.div
          ref={dialogRef}
          key="hi0-quick-look"
          className="hi0-ql-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={activeMeta.title}
          tabIndex={-1}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reducedMotion ? 0.1 : 0.18 }}
          onClick={(ev) => {
            if (ev.target === ev.currentTarget) onClose();
          }}
        >
          {/* Close button */}
          <button
            type="button"
            className="hi0-ql-close"
            aria-label={t('quickLook.closeAria')}
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>

          {/* Optional Prev / Next navigation arrows */}
          {canStepPrev && onSelectPath ? (
            <button
              type="button"
              className="hi0-ql-nav hi0-ql-nav--prev"
              aria-label={t('quickLook.prevAria')}
              onClick={(ev) => {
                ev.stopPropagation();
                onSelectPath(browsableList[currentIdx - 1].rel);
              }}
            >
              <ChevronLeft size={18} aria-hidden="true" />
            </button>
          ) : null}

          {canStepNext && onSelectPath ? (
            <button
              type="button"
              className="hi0-ql-nav hi0-ql-nav--next"
              aria-label={t('quickLook.nextAria')}
              onClick={(ev) => {
                ev.stopPropagation();
                onSelectPath(browsableList[currentIdx + 1].rel);
              }}
            >
              <ChevronRight size={18} aria-hidden="true" />
            </button>
          ) : null}

          {/* Centered Quick Look Content */}
          <div
            className={`hi0-ql-center ${activeMeta.kind === 'studio' ? 'hi0-ql-center--studio' : ''}`}
            onClick={(ev) => ev.stopPropagation()}
          >
            {activeMeta.kind === 'studio' ? (
              <motion.div
                key={activeMeta.rel}
                className="hi0-ql-card hi0-ql-card--studio"
                initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.95 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
                transition={QL_SPRING}
              >
                <header className="hi0-ql-card__hdr hi0-ql-card__hdr--studio">
                  <div className="hi0-ql-studio-head-left">
                    <span
                      className="hi0-ql-studio-dot"
                      data-live={Boolean(studioFrameUrl)}
                      aria-hidden="true"
                    />
                    <h2 className="hi0-ql-card__title" title={activeMeta.title}>
                      {activeMeta.title}
                    </h2>
                  </div>
                  <div className="hi0-ql-studio-actions">
                    {studioFrameUrl && studioHistory.supported ? (
                      <>
                        <Tooltip content={t('quickLook.undoAria')}>
                          <button
                            type="button"
                            className="hi0-ql-studio-icon-btn"
                            disabled={!studioHistory.canUndo}
                            aria-label={t('quickLook.undoAria')}
                            onClick={() => sendStudioCommand('undo')}
                          >
                            <Undo2 size={13.5} aria-hidden="true" />
                          </button>
                        </Tooltip>
                        <Tooltip content={t('quickLook.redoAria')}>
                          <button
                            type="button"
                            className="hi0-ql-studio-icon-btn"
                            disabled={!studioHistory.canRedo}
                            aria-label={t('quickLook.redoAria')}
                            onClick={() => sendStudioCommand('redo')}
                          >
                            <Redo2 size={13.5} aria-hidden="true" />
                          </button>
                        </Tooltip>
                      </>
                    ) : null}
                    <span className="hi0-ql-card__badge">{t('outputs.kind.studioShort')}</span>
                  </div>
                </header>
                <div className="hi0-ql-studio-stage">
                  {studioState.loading || studioState.rel !== activeMeta.rel ? (
                    <div className="hi0-ql-studio-state">
                      <span>{t('quickLook.startingStudio')}</span>
                    </div>
                  ) : studioFrameUrl ? (
                    <iframe
                      ref={studioFrameRef}
                      src={studioFrameUrl}
                      title={activeMeta.title}
                      sandbox="allow-scripts allow-forms allow-downloads"
                      className="hi0-ql-iframe hi0-ql-iframe--studio"
                    />
                  ) : (
                    <div className="hi0-ql-studio-state">
                      <span>{studioState.error || t('quickLook.studioOffline')}</span>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => setStudioRetrySeq((s) => s + 1)}
                      >
                        <RotateCw size={13} aria-hidden="true" />
                        <span>{t('quickLook.wakeRetry')}</span>
                      </Button>
                    </div>
                  )}
                </div>
              </motion.div>
            ) : activeMeta.kind === 'image' ? (
              <div className="hi0-ql-media-wrap">
                <motion.img
                  key={activeMeta.rel}
                  src={fileUrl}
                  alt={activeMeta.name}
                  className="hi0-ql-photo"
                  initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.94 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.95 }}
                  transition={QL_SPRING}
                />
                <div className="hi0-ql-caption">
                  <span className="hi0-ql-caption__name" title={activeMeta.name}>
                    {activeMeta.title}
                  </span>
                  <div className="hi0-ql-caption__meta">
                    {activeMeta.ownerDisplayName ? (
                      <span className="hi0-ql-owner">
                        <span
                          className="hi0-ql-owner__dot"
                          style={{ backgroundColor: activeMeta.ownerColor || '#1868c4' }}
                          aria-hidden="true"
                        />
                        <span>{activeMeta.ownerDisplayName}</span>
                      </span>
                    ) : null}
                    {activeMeta.size > 0 ? <span>{formatByteSize(activeMeta.size)}</span> : null}
                    {activeMeta.mtimeMs > 0 ? (
                      <span>{formatFullTimestamp(activeMeta.mtimeMs)}</span>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : activeMeta.kind === 'pdf' || activeMeta.kind === 'html' ? (
              <motion.div
                key={activeMeta.rel}
                className="hi0-ql-card hi0-ql-card--frame"
                initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.95 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
                transition={QL_SPRING}
              >
                <header className="hi0-ql-card__hdr">
                  <h2 className="hi0-ql-card__title" title={activeMeta.name}>
                    {activeMeta.title}
                  </h2>
                  <span className="hi0-ql-card__badge">
                    {activeMeta.kind === 'pdf' ? 'PDF' : 'HTML'}
                  </span>
                </header>
                <iframe
                  src={activeMeta.kind === 'html' ? previewUrl : fileUrl}
                  title={activeMeta.name}
                  sandbox={
                    activeMeta.kind === 'html'
                      ? 'allow-scripts allow-popups allow-popups-to-escape-sandbox'
                      : undefined
                  }
                  className="hi0-ql-iframe"
                />
              </motion.div>
            ) : (
              <motion.article
                key={activeMeta.rel}
                className="hi0-ql-card"
                initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.95 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
                transition={QL_SPRING}
              >
                <header className="hi0-ql-card__hdr">
                  <h2 className="hi0-ql-card__title" title={activeMeta.name}>
                    {activeMeta.title}
                  </h2>
                  <span className="hi0-ql-card__badge">
                    {activeMeta.size > 0
                      ? formatByteSize(activeMeta.size)
                      : extOfName(activeMeta.name).replace(/^\./, '').toUpperCase() || 'FILE'}
                  </span>
                </header>
                <div className="hi0-ql-card__body">
                  {docState.loading && docState.path === activeMeta.rel ? (
                    <div className="hi0-ql-muted">{t('quickLook.loading')}</div>
                  ) : docState.error && docState.path === activeMeta.rel ? (
                    <div className="hi0-ql-studio-state">
                      <span>{docState.error}</span>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => setDocRetrySeq((s) => s + 1)}
                      >
                        <RotateCw size={13} aria-hidden="true" />
                        <span>{t('quickLook.retry')}</span>
                      </Button>
                    </div>
                  ) : docState.text === '' && docState.path === activeMeta.rel ? (
                    <div className="hi0-ql-muted">{t('quickLook.emptyFile')}</div>
                  ) : activeMeta.kind === 'markdown' && docState.text ? (
                    <div className="hi0-md-view">{renderMarkdownDocument(docState.text)}</div>
                  ) : activeMeta.kind === 'data' && docState.text ? (
                    (() => {
                      const rows = parseDelimitedRows(
                        docState.text,
                        extOfName(activeMeta.name) === '.tsv' ? '\t' : ',',
                      );
                      const head = rows[0] ?? [];
                      const body = rows.slice(1, 60);
                      return (
                        <table className="hi0-ql-table">
                          <thead>
                            <tr>
                              {head.map((c, idx) => (
                                <th key={idx}>{c}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {body.map((r, ri) => (
                              <tr key={ri}>
                                {r.map((c, ci) => (
                                  <td key={ci}>{c}</td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      );
                    })()
                  ) : activeMeta.kind === 'code' && docState.text ? (
                    <pre className="hi0-ql-code">
                      {renderHighlightedCode(
                        docState.text,
                        classifyWorkspaceFile(activeMeta.name).language,
                      )}
                    </pre>
                  ) : docState.text ? (
                    <pre className="hi0-ql-code">{docState.text}</pre>
                  ) : (
                    <div className="hi0-ql-muted">{t('quickLook.unsupported')}</div>
                  )}
                </div>
              </motion.article>
            )}
          </div>

          {/* Floating Bottom Action Pill: essential actions only */}
          {activeMeta.kind === 'studio' && !effectiveRevealRel && !studioFrameUrl ? null : (
            <motion.div
              className="hi0-ql-toolbar"
              initial={reducedMotion ? { opacity: 0, x: '-50%' } : { opacity: 0, y: 14, x: '-50%' }}
              animate={{ opacity: 1, y: 0, x: '-50%' }}
              exit={reducedMotion ? { opacity: 0, x: '-50%' } : { opacity: 0, y: 10, x: '-50%' }}
              transition={QL_SPRING}
              onClick={(ev) => ev.stopPropagation()}
            >
              {activeMeta.kind === 'studio' ? (
                <>
                  {!demoMode && effectiveRevealRel ? (
                    <>
                      <button
                        type="button"
                        className="hi0-ql-tool-btn"
                        onClick={() => void openInFinder(effectiveRevealRel)}
                      >
                        <FolderOpen size={13} aria-hidden="true" />
                        <span>{revealLabel}</span>
                      </button>
                      {effectiveDisplayPath ? (
                        <button
                          type="button"
                          className="hi0-ql-tool-btn"
                          onClick={() => {
                            void navigator.clipboard?.writeText(effectiveDisplayPath).then(() => {
                              setCopiedPath(true);
                              window.setTimeout(() => setCopiedPath(false), 1200);
                            });
                          }}
                        >
                          {copiedPath ? (
                            <Check size={13} aria-hidden="true" />
                          ) : (
                            <Copy size={13} aria-hidden="true" />
                          )}
                          <span>{copiedPath ? t('common.copied') : t('outputs.copyPath')}</span>
                        </button>
                      ) : null}
                    </>
                  ) : null}
                  {studioFrameUrl ? (
                    <button
                      type="button"
                      className="hi0-ql-tool-btn"
                      data-tone="primary"
                      onClick={() => openQuickLookExternalUrl(studioFrameUrl)}
                    >
                      <ExternalLink size={13} aria-hidden="true" />
                      <span>{t('quickLook.openBrowser')}</span>
                    </button>
                  ) : null}
                </>
              ) : demoMode ? (
                <>
                  <a
                    href={downloadUrl}
                    download={activeMeta.name}
                    className="hi0-ql-tool-btn"
                    style={{ textDecoration: 'none' }}
                  >
                    <Download size={13} aria-hidden="true" />
                    <span>{t('quickLook.download')}</span>
                  </a>
                  {activeMeta.kind !== 'doc' ? (
                    <a
                      href={activeMeta.kind === 'html' ? previewUrl : fileUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="hi0-ql-tool-btn"
                      style={{ textDecoration: 'none' }}
                    >
                      <ExternalLink size={13} aria-hidden="true" />
                      <span>{t('quickLook.openTab')}</span>
                    </a>
                  ) : null}
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="hi0-ql-tool-btn"
                    onClick={() => void openInFinder(activeMeta.rel)}
                  >
                    <FolderOpen size={13} aria-hidden="true" />
                    <span>{revealLabel}</span>
                  </button>
                  <button
                    type="button"
                    className="hi0-ql-tool-btn"
                    onClick={() => {
                      void navigator.clipboard?.writeText(activeMeta.displayPath).then(() => {
                        setCopiedPath(true);
                        window.setTimeout(() => setCopiedPath(false), 1200);
                      });
                    }}
                  >
                    {copiedPath ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                    <span>{copiedPath ? t('common.copied') : t('outputs.copyPath')}</span>
                  </button>
                  {activeMeta.kind === 'html' ? (
                    <button
                      type="button"
                      className="hi0-ql-tool-btn"
                      data-tone="primary"
                      onClick={() => void openInFinder(activeMeta.rel, 'open')}
                    >
                      <ExternalLink size={13} aria-hidden="true" />
                      <span>{t('quickLook.openBrowser')}</span>
                    </button>
                  ) : null}
                </>
              )}
            </motion.div>
          )}
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

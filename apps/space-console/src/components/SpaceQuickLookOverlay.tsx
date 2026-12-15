import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  RotateCw,
  X,
} from 'lucide-react';
import type { LiveWorkspaceOutput } from '../types/activity';
import { openInFinder } from '../settings/space-types';
import { useI18n } from '../i18n';
import { classifyWorkspaceFile, extractFileExtension, IMAGE_EXTS } from '../lib/file-types';
import { detectClientHostOs } from '../lib/host-platform';
import { appendViewerTokenToUrl, hubFetch } from '../lib/hub-auth';
import { normalizeWorkspaceRel, toWorkspaceDisplayPath } from '../lib/outputs-model';
import {
  formatByteSize,
  formatFullTimestamp,
  parseDelimitedRows,
} from '../native-apps/activity-helpers';
import { renderHighlightedCode, renderMarkdownDocument } from '../native-apps/editor-render';
import { Button } from '../ui';
import './space-quick-look.css';

export interface SpaceQuickLookOverlayProps {
  /** Workspace-relative path (e.g. `out/chart.png`), or null when closed */
  filePath: string | null;
  /** Optional sibling list for left/right arrow browsing */
  recentOutputs?: readonly LiveWorkspaceOutput[];
  onClose: () => void;
  onSelectPath?: (relPath: string) => void;
}

const QL_SPRING = { type: 'spring' as const, stiffness: 420, damping: 32, mass: 0.78 };

type QuickLookKind = 'image' | 'pdf' | 'html' | 'markdown' | 'data' | 'code' | 'doc';

function resolveQuickLookKind(name: string): QuickLookKind {
  const ext = extractFileExtension(name);
  if (IMAGE_EXTS.has(ext)) return 'image';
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

/**
 * Validates that an HTML preview URL returned by Hub's `POST /api/space/preview-url`
 * is strictly an isolated separate-origin http(s) URL (NEVER same-origin).
 */
export function isIsolatedPreviewOriginUrl(rawUrl: string, currentOrigin?: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const origin =
      currentOrigin ??
      (typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '');
    if (origin && parsed.origin === origin) return false;
    return true;
  } catch {
    return false;
  }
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

interface HtmlPreviewState {
  path: string;
  loading: boolean;
  url: string | null;
  fallbackText: string | null;
  error: string | null;
}

export function SpaceQuickLookOverlay({
  filePath,
  recentOutputs = [],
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
  const [htmlPreview, setHtmlPreview] = useState<HtmlPreviewState>({
    path: '',
    loading: false,
    url: null,
    fallbackText: null,
    error: null,
  });
  const [docRetrySeq, setDocRetrySeq] = useState(0);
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
    const kind = resolveQuickLookKind(name);
    const displayPath = toWorkspaceDisplayPath(normRel);
    return {
      rel: normRel,
      name,
      title,
      kind,
      displayPath,
      size: matched?.size ?? 0,
      mtimeMs: matched?.mtimeMs ?? 0,
      ownerDisplayName: matched?.ownerDisplayName,
      ownerColor: matched?.ownerColor,
    };
  }, [normRel, browsableList, currentIdx]);

  // Request an isolated separate-origin URL from Hub's workspace-preview server for HTML files.
  // Never renders untrusted HTML on Hub's console origin; falls back cleanly to plain source/download.
  useEffect(() => {
    if (!activeMeta || activeMeta.kind !== 'html') return;
    let cancelled = false;
    setHtmlPreview({
      path: activeMeta.rel,
      loading: true,
      url: null,
      fallbackText: null,
      error: null,
    });

    const loadPreviewUrl = async () => {
      try {
        const res = await hubFetch('/api/space/preview-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: activeMeta.rel }),
        });
        const body = (await res.json().catch(() => null)) as {
          ok?: boolean;
          url?: string;
          error?: string;
        } | null;
        if (cancelled) return;
        if (res.ok && body?.ok && typeof body.url === 'string' && isIsolatedPreviewOriginUrl(body.url)) {
          setHtmlPreview({
            path: activeMeta.rel,
            loading: false,
            url: body.url,
            fallbackText: null,
            error: null,
          });
          return;
        }
      } catch {
        // Fall through to safe plain-text fallback
      }

      // Safe fallback: fetch HTML source as plain text (never render on Hub same-origin)
      try {
        const txtRes = await hubFetch(`/api/space/text?path=${encodeURIComponent(activeMeta.rel)}`);
        const txtBody = (await txtRes.json().catch(() => null)) as {
          ok?: boolean;
          content?: string;
          error?: string;
        } | null;
        if (cancelled) return;
        if (txtRes.ok && txtBody?.ok && typeof txtBody.content === 'string') {
          setHtmlPreview({
            path: activeMeta.rel,
            loading: false,
            url: null,
            fallbackText: txtBody.content,
            error: null,
          });
          return;
        }
      } catch {
        // Ignore
      }
      if (!cancelled) {
        setHtmlPreview({
          path: activeMeta.rel,
          loading: false,
          url: null,
          fallbackText: null,
          error: t('quickLook.loadFailed'),
        });
      }
    };

    void loadPreviewUrl();
    return () => {
      cancelled = true;
    };
  }, [activeMeta, docRetrySeq, t]);

  // Load text content for text/markdown/csv/code files
  useEffect(() => {
    if (!activeMeta) return;
    if (activeMeta.kind === 'image' || activeMeta.kind === 'pdf' || activeMeta.kind === 'html') {
      return;
    }
    let cancelled = false;
    setDocState({ path: activeMeta.rel, loading: true, text: null, error: null });
    void hubFetch(`/api/space/text?path=${encodeURIComponent(activeMeta.rel)}`)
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

  // Keyboard shortcuts: Esc to dismiss, Tab focus containment, Left/Right arrows to flip through deliverables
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
  }, [activeMeta, canStepPrev, canStepNext, currentIdx, browsableList, onClose, onSelectPath]);

  const fileUrl = activeMeta ? buildQuickLookFileUrl(activeMeta.rel, activeMeta.mtimeMs) : '';
  const downloadUrl = activeMeta
    ? buildQuickLookFileUrl(activeMeta.rel, activeMeta.mtimeMs, true)
    : '';
  const isolatedHtmlUrl =
    activeMeta?.kind === 'html' && htmlPreview.path === activeMeta.rel ? htmlPreview.url : null;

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
          <div className="hi0-ql-center" onClick={(ev) => ev.stopPropagation()}>
            {activeMeta.kind === 'image' ? (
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
            ) : activeMeta.kind === 'pdf' ? (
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
                  <span className="hi0-ql-card__badge">PDF</span>
                </header>
                <iframe src={fileUrl} title={activeMeta.name} className="hi0-ql-iframe" />
              </motion.div>
            ) : activeMeta.kind === 'html' ? (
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
                  <span className="hi0-ql-card__badge">HTML</span>
                </header>
                {htmlPreview.loading && htmlPreview.path === activeMeta.rel ? (
                  <div className="hi0-ql-empty-state">{t('quickLook.loading')}</div>
                ) : isolatedHtmlUrl ? (
                  <iframe
                    src={isolatedHtmlUrl}
                    title={activeMeta.name}
                    sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox"
                    className="hi0-ql-iframe"
                  />
                ) : htmlPreview.fallbackText !== null && htmlPreview.path === activeMeta.rel ? (
                  <div className="hi0-ql-card__body">
                    <pre className="hi0-ql-code">
                      {renderHighlightedCode(htmlPreview.fallbackText, 'html')}
                    </pre>
                  </div>
                ) : (
                  <div className="hi0-ql-empty-state">
                    <span>{htmlPreview.error || t('quickLook.loadFailed')}</span>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => setDocRetrySeq((s) => s + 1)}
                      >
                        <RotateCw size={13} aria-hidden="true" />
                        <span>{t('quickLook.retry')}</span>
                      </Button>
                      <a
                        href={downloadUrl}
                        download={activeMeta.name}
                        className="hi0-ql-tool-btn"
                        style={{ textDecoration: 'none' }}
                      >
                        <Download size={13} aria-hidden="true" />
                        <span>{t('quickLook.download')}</span>
                      </a>
                    </div>
                  </div>
                )}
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
                      : extractFileExtension(activeMeta.name).replace(/^\./, '').toUpperCase() ||
                        'FILE'}
                  </span>
                </header>
                <div className="hi0-ql-card__body">
                  {docState.loading && docState.path === activeMeta.rel ? (
                    <div className="hi0-ql-muted">{t('quickLook.loading')}</div>
                  ) : docState.error && docState.path === activeMeta.rel ? (
                    <div className="hi0-ql-empty-state">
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
                        extractFileExtension(activeMeta.name) === '.tsv' ? '\t' : ',',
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

          {/* Floating Bottom Action Pill */}
          <motion.div
            className="hi0-ql-toolbar"
            initial={reducedMotion ? { opacity: 0, x: '-50%' } : { opacity: 0, y: 14, x: '-50%' }}
            animate={{ opacity: 1, y: 0, x: '-50%' }}
            exit={reducedMotion ? { opacity: 0, x: '-50%' } : { opacity: 0, y: 10, x: '-50%' }}
            transition={QL_SPRING}
            onClick={(ev) => ev.stopPropagation()}
          >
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
              {copiedPath ? (
                <Check size={13} aria-hidden="true" />
              ) : (
                <Copy size={13} aria-hidden="true" />
              )}
              <span>{copiedPath ? t('common.copied') : t('outputs.copyPath')}</span>
            </button>
            {activeMeta.kind === 'html' ? (
              <button
                type="button"
                className="hi0-ql-tool-btn"
                data-tone="primary"
                onClick={() =>
                  isolatedHtmlUrl
                    ? openQuickLookExternalUrl(isolatedHtmlUrl)
                    : void openInFinder(activeMeta.rel, 'open')
                }
              >
                <ExternalLink size={13} aria-hidden="true" />
                <span>{t('quickLook.openBrowser')}</span>
              </button>
            ) : null}
          </motion.div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

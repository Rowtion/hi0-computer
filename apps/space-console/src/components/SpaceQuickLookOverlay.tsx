import { memo, useEffect, useMemo, useRef, useState, type Ref } from 'react';
import { m, useReducedMotion, type HTMLMotionProps } from 'motion/react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  ClipboardCopy,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Layers,
  Music,
  RotateCw,
  Trash2,
  X,
} from 'lucide-react';
import type { LiveWorkspaceOutput } from '../types/activity';
import { openInFinder } from '../settings/space-types';
import { useI18n } from '../i18n';
import { useActionFeedback } from '../lib/action-feedback';
import { useCopyFeedback } from '../lib/clipboard';
import { ESCAPE_LAYER_PRIORITY, hasHigherEscapeLayer, useEscapeLayer } from '../lib/escape-stack';
import {
  AUDIO_EXTS,
  BINARY_OFFICE_EXTS,
  classifyWorkspaceFile,
  extractFileExtension,
  IMAGE_EXTS,
  VIDEO_EXTS,
} from '../lib/file-types';
import { detectClientHostOs } from '../lib/host-platform';
import { appendViewerTokenToUrl, hubFetch } from '../lib/hub-auth';
import { normalizeWorkspaceRel, toWorkspaceDisplayPath } from '../lib/outputs-model';
import {
  formatByteSize,
  formatFullTimestamp,
  parseDelimitedRowsBounded,
} from '../native-apps/activity-helpers';
import { ManagedMarkdown } from '../managed-agent/ManagedMarkdown';
import {
  classifyHi0UiDocumentSize,
  compileStreamingHi0Ui,
} from '../managed-agent/intelligent-ui-compiler';
import { extractHi0UiCodeFromDeliverableText } from '../managed-agent/spatial-deliverable-store';
import { renderHighlightedCode, renderMarkdownDocument } from '../native-apps/editor-render';
import { Button, ChromeButton, Dialog, DialogContent, OverlayDialog, Tabs, useLiveAnnouncer } from '../ui';
import { OverlayDragStrip } from './OverlayDragStrip';
import {
  copyQuickLookTextContent,
  isIsolatedPreviewOriginUrl,
  openQuickLookExternalUrl,
  shouldIgnoreQuickLookArrowKey,
  type QuickLookOriginRect,
} from './quick-look-helpers';
import './space-quick-look.css';

export { type QuickLookOriginRect };

export interface SpaceQuickLookOverlayProps {
  /** Workspace-relative path (e.g. `out/chart.png`), or null when closed */
  filePath: string | null;
  /** Optional sibling list for left/right arrow browsing */
  recentOutputs?: readonly LiveWorkspaceOutput[];
  /** Optional screen rect of the source card for smooth zoom-in / fly-back morph */
  originRect?: QuickLookOriginRect | null;
  /** When true, sits seamlessly atop the full-screen Moodboard canvas with lighter dimming */
  canvasBackdrop?: boolean;
  onClose: () => void;
  onSelectPath?: (relPath: string) => void;
  onOutputDeleted?: (relPath: string, mode: 'gallery' | 'disk') => void;
  /** Optional one-click bridge to turn a static data/doc file into an interactive Artifact window. */
  onUpgradeToArtifact?: (relPath: string, title: string) => void;
}

// Fast critically damped spring matching Kites Motion moodboard spec (response ~0.35s, zero overshoot)
const QL_ZOOM_SPRING = { type: 'spring' as const, visualDuration: 0.35, bounce: 0 };
const QL_CHROME_SPRING = { type: 'spring' as const, visualDuration: 0.28, bounce: 0 };

export type QuickLookKind =
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'html'
  | 'spreadsheet'
  | 'markdown'
  | 'data'
  | 'code'
  | 'doc';

interface SpreadsheetSheetData {
  name: string;
  rows: string[][];
  totalRows: number;
  totalCols: number;
  truncatedRows: boolean;
  truncatedCols: boolean;
}

export function resolveQuickLookKind(name: string): QuickLookKind {
  const ext = extractFileExtension(name);
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.xlsx' || ext === '.xlsm') return 'spreadsheet';
  if (ext === '.md' || ext === '.markdown' || ext === '.txt') return 'markdown';
  if (ext === '.csv' || ext === '.tsv') return 'data';
  if (classifyWorkspaceFile(name).isCode) return 'code';
  return 'doc';
}

/**
 * Returns true when a file supports raw text content copying in Quick Look.
 * Binary files (images, video, audio, PDFs, OOXML spreadsheets, archives, etc.) return false.
 */
export function isTextReadableQuickLookFile(name: string, kind?: QuickLookKind): boolean {
  const resolvedKind = kind ?? resolveQuickLookKind(name);
  if (
    resolvedKind === 'image' ||
    resolvedKind === 'video' ||
    resolvedKind === 'audio' ||
    resolvedKind === 'pdf' ||
    resolvedKind === 'spreadsheet'
  ) {
    return false;
  }
  if (
    resolvedKind === 'markdown' ||
    resolvedKind === 'code' ||
    resolvedKind === 'data' ||
    resolvedKind === 'html'
  ) {
    return true;
  }
  const cls = classifyWorkspaceFile(name);
  return cls.kind === 'editor' && !BINARY_OFFICE_EXTS.has(cls.ext);
}

function buildQuickLookFileUrl(relPath: string, mtimeMs?: number, download = false): string {
  const qs = mtimeMs ? `&t=${Math.round(mtimeMs)}` : '';
  const dl = download ? '&download=1' : '';
  return appendViewerTokenToUrl(`/api/space/file?path=${encodeURIComponent(relPath)}${qs}${dl}`);
}

function isNumericCell(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return /^[+-]?[$¥€£]?\s?\d[\d,]*(?:\.\d+)?%?$/.test(trimmed);
}

interface HtmlPreviewState {
  path: string;
  loading: boolean;
  url: string | null;
  fallbackText: string | null;
  error: string | null;
}

interface SpreadsheetState {
  path: string;
  loading: boolean;
  sheets: SpreadsheetSheetData[] | null;
  size?: number;
  mtimeMs?: number;
  error: string | null;
}

function SpreadsheetTableView({
  sheet,
  truncatedLabel,
}: {
  sheet: SpreadsheetSheetData;
  truncatedLabel?: string;
}) {
  const head = sheet.rows[0] ?? [];
  const body = sheet.rows.slice(1);
  const colCount = Math.max(
    head.length,
    body.reduce((max, r) => Math.max(max, r.length), 0),
  );

  if (colCount === 0) {
    return <div className="hi0-ql-empty-state">{sheet.name}</div>;
  }

  return (
    <div className="hi0-ql-sheet-body">
      <div
        className="hi0-ql-table-wrap"
        tabIndex={0}
        role="region"
        aria-label={sheet.name}
      >
        <table className="hi0-ql-table">
          <thead>
            <tr>
              <th scope="col" className="hi0-ql-table__rowhead" aria-label="#" />
              {Array.from({ length: colCount }, (_, ci) => (
                <th key={ci} scope="col">
                  {head[ci] ?? ''}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {body.map((row, ri) => (
              <tr key={ri}>
                <th scope="row" className="hi0-ql-table__rowhead">
                  {ri + 2}
                </th>
                {Array.from({ length: colCount }, (_, ci) => {
                  const val = row[ci] ?? '';
                  return (
                    <td
                      key={ci}
                      data-num={isNumericCell(val) || undefined}
                      title={val.length > 36 ? val : undefined}
                    >
                      {val}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {truncatedLabel ? (
        <div className="hi0-ql-sheet-foot">{truncatedLabel}</div>
      ) : null}
    </div>
  );
}

function hasInlineHi0UiDeliverableFence(source: string): boolean {
  return /```(?:hi0-ui|hi0_ui|hi0ui)[ \t]*\r?\n/i.test(source);
}

function stripDuplicateDeliverableTitleHeading(source: string, metaTitle: string): string {
  const cleanTitle = metaTitle.trim();
  if (!cleanTitle) return source;
  const match = /^\s*#\s+([^\r\n]+)\r?\n+([\s\S]*)$/.exec(source);
  if (!match) return source;
  if ((match[1] ?? '').trim() === cleanTitle && /^\s*```(?:hi0-ui|hi0_ui|hi0ui)\b/i.test(match[2] ?? '')) {
    return match[2] ?? source;
  }
  return source;
}

export const SpaceQuickLookOverlay = memo(function SpaceQuickLookOverlay(
  props: SpaceQuickLookOverlayProps,
) {
  const { t } = useI18n();
  const normRel = props.filePath ? normalizeWorkspaceRel(props.filePath) : null;
  const dialogLabel = useMemo(() => {
    if (!normRel) return t('quickLook.closeAria');
    const matched = props.recentOutputs?.find((o) => normalizeWorkspaceRel(o.path) === normRel);
    return matched?.title || normRel.split('/').pop() || normRel;
  }, [normRel, props.recentOutputs, t]);

  return (
    <OverlayDialog
      open={Boolean(normRel)}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) props.onClose();
      }}
      aria-label={dialogLabel}
      onEscapeKeyDown={(ev) => {
        if (
          hasHigherEscapeLayer(ESCAPE_LAYER_PRIORITY.QUICK_LOOK) ||
          (typeof document !== 'undefined' && Boolean(document.fullscreenElement))
        ) {
          ev.preventDefault();
        }
      }}
      asChild
    >
      {normRel ? (
        <SpaceQuickLookOverlayBody key="hi0-quick-look" {...props} normRel={normRel} />
      ) : null}
    </OverlayDialog>
  );
});

type SpaceQuickLookOverlayBodyProps = SpaceQuickLookOverlayProps & {
  normRel: string;
  ref?: Ref<HTMLDivElement>;
} & Omit<HTMLMotionProps<'div'>, keyof SpaceQuickLookOverlayProps | 'normRel' | 'children' | 'ref'>;

function SpaceQuickLookOverlayBody({
  normRel,
  recentOutputs = [],
  originRect = null,
  canvasBackdrop = false,
  onClose,
  onSelectPath,
  onOutputDeleted,
  onUpgradeToArtifact,
  filePath: _filePath,
  ref,
  ...dialogProps
}: SpaceQuickLookOverlayBodyProps) {
  const { t } = useI18n();
  const { notifyWarning } = useActionFeedback();
  const hostOs = detectClientHostOs();
  const revealLabel =
    hostOs === 'windows'
      ? t('outputs.host.revealExplorer')
      : hostOs === 'linux'
        ? t('outputs.host.revealFolder')
        : t('outputs.host.revealFinder');
  const reducedMotion = useReducedMotion() ?? false;

  const {
    copied: copiedPath,
    copy: copyPath,
    reset: resetCopiedPath,
  } = useCopyFeedback(1200);
  const {
    copied: copiedContent,
    copy: copyContent,
    reset: resetCopiedContent,
  } = useCopyFeedback(1400);
  const [copyingContent, setCopyingContent] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deletingMode, setDeletingMode] = useState<'gallery' | 'disk' | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [docState, setDocState] = useState<{
    path: string;
    loading: boolean;
    text: string | null;
    size?: number;
    mtimeMs?: number;
    error: string | null;
  }>({
    path: '',
    loading: false,
    text: null,
    error: null,
  });
  const [sheetState, setSheetState] = useState<SpreadsheetState>({
    path: '',
    loading: false,
    sheets: null,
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
  const [mediaPreview, setMediaPreview] = useState<{
    path: string;
    retrySeq: number;
    status: 'loading' | 'loaded' | 'error';
  }>({
    path: '',
    retrySeq: 0,
    status: 'loading',
  });
  const mediaImgRef = useRef<HTMLImageElement | null>(null);
  const mediaElementRef = useRef<HTMLMediaElement | null>(null);
  const htmlIframeRef = useRef<HTMLIFrameElement | null>(null);

  const browsableList = useMemo(
    () =>
      recentOutputs
        .filter((o) => !o.isDirectory && !normalizeWorkspaceRel(o.path).startsWith('artifact:'))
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
    const extBadge = extractFileExtension(name).replace(/^\./, '').toUpperCase() || 'FILE';
    const displayPath = toWorkspaceDisplayPath(normRel);
    return {
      rel: normRel,
      name,
      title,
      extBadge,
      kind,
      displayPath,
      size: matched?.size ?? 0,
      mtimeMs: matched?.mtimeMs ?? 0,
      ownerDisplayName: matched?.ownerDisplayName,
      ownerColor: matched?.ownerColor,
    };
  }, [normRel, browsableList, currentIdx]);

  const activeRel = activeMeta?.rel ?? null;
  const activeKind = activeMeta?.kind ?? null;
  const activeMtimeMs = activeMeta?.mtimeMs ?? 0;

  // Reset ephemeral toolbar/dialog states whenever target file changes
  useEffect(() => {
    setActiveSheetIdx(0);
    resetCopiedPath();
    resetCopiedContent();
    setCopyingContent(false);
    setDeleteConfirmOpen(false);
    setDeletingMode(null);
    setDeleteError(null);
  }, [normRel, resetCopiedContent, resetCopiedPath]);

  // Request an isolated separate-origin URL from Hub's workspace-preview server for HTML files.
  // Never renders untrusted HTML on Hub's console origin; falls back cleanly to plain source/download.
  useEffect(() => {
    if (!activeRel || activeKind !== 'html') return;
    let cancelled = false;
    setHtmlPreview({
      path: activeRel,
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
          body: JSON.stringify({ path: activeRel }),
        });
        const body = (await res.json().catch(() => null)) as {
          ok?: boolean;
          url?: string;
          error?: string;
        } | null;
        if (cancelled) return;
        if (res.ok && body?.ok && typeof body.url === 'string' && isIsolatedPreviewOriginUrl(body.url)) {
          setHtmlPreview({
            path: activeRel,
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
        const txtRes = await hubFetch(`/api/space/text?path=${encodeURIComponent(activeRel)}`);
        const txtBody = (await txtRes.json().catch(() => null)) as {
          ok?: boolean;
          content?: string;
          error?: string;
        } | null;
        if (cancelled) return;
        if (txtRes.ok && txtBody?.ok && typeof txtBody.content === 'string') {
          setHtmlPreview({
            path: activeRel,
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
          path: activeRel,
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
  }, [activeRel, activeKind, activeMtimeMs, docRetrySeq]);

  // Load OOXML spreadsheet sheets (.xlsx / .xlsm) via Hub's bounded parser endpoint
  useEffect(() => {
    if (!activeRel || activeKind !== 'spreadsheet') return;
    let cancelled = false;
    setSheetState({ path: activeRel, loading: true, sheets: null, error: null });
    void hubFetch(`/api/space/spreadsheet?path=${encodeURIComponent(activeRel)}`)
      .then(async (r) => {
        const body = (await r.json().catch(() => null)) as {
          ok?: boolean;
          sheets?: SpreadsheetSheetData[];
          size?: number;
          mtimeMs?: number;
          error?: string;
        } | null;
        if (cancelled) return;
        if (r.ok && body?.ok && Array.isArray(body.sheets)) {
          setSheetState({
            path: activeRel,
            loading: false,
            sheets: body.sheets,
            size: body.size,
            mtimeMs: body.mtimeMs,
            error: null,
          });
        } else {
          setSheetState({
            path: activeRel,
            loading: false,
            sheets: null,
            error: body?.error || t('quickLook.loadFailed'),
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSheetState({
            path: activeRel,
            loading: false,
            sheets: null,
            error: t('quickLook.loadFailed'),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeRel, activeKind, activeMtimeMs, docRetrySeq]);

  // Load text content for text/markdown/csv/code files
  useEffect(() => {
    if (!activeRel || !activeKind) return;
    if (
      activeKind === 'image' ||
      activeKind === 'video' ||
      activeKind === 'audio' ||
      activeKind === 'pdf' ||
      activeKind === 'html' ||
      activeKind === 'spreadsheet'
    ) {
      return;
    }
    let cancelled = false;
    setDocState({ path: activeRel, loading: true, text: null, error: null });
    void hubFetch(`/api/space/text?path=${encodeURIComponent(activeRel)}`)
      .then(async (r) => {
        const body = (await r.json().catch(() => null)) as {
          ok?: boolean;
          content?: string;
          size?: number;
          mtimeMs?: number;
          error?: string;
        } | null;
        if (cancelled) return;
        if (r.ok && body?.ok && typeof body.content === 'string') {
          setDocState({
            path: activeRel,
            loading: false,
            text: body.content,
            size: body.size,
            mtimeMs: body.mtimeMs,
            error: null,
          });
        } else {
          setDocState({
            path: activeRel,
            loading: false,
            text: null,
            error: body?.error || t('quickLook.loadFailed'),
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDocState({
            path: activeRel,
            loading: false,
            text: null,
            error: t('quickLook.loadFailed'),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeRel, activeKind, activeMtimeMs, docRetrySeq]);

  const canStepPrev = currentIdx > 0 && Boolean(onSelectPath);
  const canStepNext =
    currentIdx >= 0 && currentIdx < browsableList.length - 1 && Boolean(onSelectPath);

  useEscapeLayer(Boolean(activeMeta) && !deleteConfirmOpen, ESCAPE_LAYER_PRIORITY.QUICK_LOOK, () => {
    if (typeof document !== 'undefined' && document.fullscreenElement) {
      return false;
    }
    onClose();
  });

  // Keyboard shortcuts: Left/Right arrows flip through deliverables (Esc & Tab containment handled by OverlayDialog)
  useEffect(() => {
    if (!activeMeta) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (deleteConfirmOpen) return;
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      if (shouldIgnoreQuickLookArrowKey(ev, document.activeElement)) return;
      if (ev.key === 'ArrowLeft' && canStepPrev && onSelectPath) {
        ev.preventDefault();
        onSelectPath(browsableList[currentIdx - 1].rel);
      } else if (ev.key === 'ArrowRight' && canStepNext && onSelectPath) {
        ev.preventDefault();
        onSelectPath(browsableList[currentIdx + 1].rel);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    const onMessage = (ev: MessageEvent) => {
      if (
        htmlIframeRef.current?.contentWindow &&
        ev.source !== htmlIframeRef.current.contentWindow
      ) {
        return;
      }
      if (
        ev.data &&
        typeof ev.data === 'object' &&
        (ev.data as { type?: unknown }).type === 'hi0-quicklook-escape'
      ) {
        onClose();
      }
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('message', onMessage);
    };
  }, [
    activeMeta,
    canStepPrev,
    canStepNext,
    currentIdx,
    browsableList,
    deleteConfirmOpen,
    onClose,
    onSelectPath,
  ]);

  const fileUrl = activeMeta ? buildQuickLookFileUrl(activeMeta.rel, activeMeta.mtimeMs) : '';
  const mediaFileUrl = useMemo(() => {
    if (!fileUrl || docRetrySeq === 0) return fileUrl;
    const sep = fileUrl.includes('?') ? '&' : '?';
    return `${fileUrl}${sep}retry=${docRetrySeq}`;
  }, [fileUrl, docRetrySeq]);
  const downloadUrl = activeMeta
    ? buildQuickLookFileUrl(activeMeta.rel, activeMeta.mtimeMs, true)
    : '';
  const mediaStatus: 'loading' | 'loaded' | 'error' =
    activeMeta &&
    (activeMeta.kind === 'image' ||
      activeMeta.kind === 'video' ||
      activeMeta.kind === 'audio' ||
      activeMeta.kind === 'pdf') &&
    mediaPreview.path === activeMeta.rel &&
    mediaPreview.retrySeq === docRetrySeq
      ? mediaPreview.status
      : 'loading';

  useEffect(() => {
    if (!activeRel) return;
    if (activeKind === 'image') {
      const img = mediaImgRef.current;
      if (img && img.complete) {
        setMediaPreview({
          path: activeRel,
          retrySeq: docRetrySeq,
          status: img.naturalWidth > 0 ? 'loaded' : 'error',
        });
      }
      return;
    }
    if (activeKind === 'video' || activeKind === 'audio') {
      const media = mediaElementRef.current;
      if (media && media.readyState >= 1) {
        setMediaPreview({
          path: activeRel,
          retrySeq: docRetrySeq,
          status: 'loaded',
        });
      }
      return;
    }
    if (activeKind !== 'pdf' || !mediaFileUrl) return;
    let cancelled = false;
    void hubFetch(mediaFileUrl, { method: 'HEAD' })
      .then((res) => {
        if (cancelled) return;
        if (!res.ok && res.status !== 405 && res.status !== 501) {
          setMediaPreview({ path: activeRel, retrySeq: docRetrySeq, status: 'error' });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setMediaPreview({ path: activeRel, retrySeq: docRetrySeq, status: 'error' });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeRel, activeKind, docRetrySeq, mediaFileUrl]);
  const isolatedHtmlUrl = useMemo(() => {
    if (activeMeta?.kind !== 'html' || htmlPreview.path !== activeMeta.rel || !htmlPreview.url) {
      return null;
    }
    try {
      const u = new URL(htmlPreview.url);
      u.searchParams.set('hi0_ql', '1');
      return u.toString();
    } catch {
      return htmlPreview.url;
    }
  }, [activeMeta, htmlPreview.path, htmlPreview.url]);

  const inlineHi0UiCardSize = useMemo(() => {
    if (activeMeta?.kind !== 'markdown' || docState.path !== activeMeta.rel || !docState.text) {
      return undefined;
    }
    if (!hasInlineHi0UiDeliverableFence(docState.text)) return undefined;
    const extracted = extractHi0UiCodeFromDeliverableText(docState.text);
    if (!extracted.foundFence || !extracted.rawCode) return undefined;
    const compiled = compileStreamingHi0Ui(extracted.rawCode, {
      fenceClosed: extracted.fenceClosed,
    });
    return compiled.document ? classifyHi0UiDocumentSize(compiled.document) : undefined;
  }, [activeMeta, docState.path, docState.text]);

  const resolvedSize =
    activeMeta?.size ||
    (sheetState.path === activeMeta?.rel ? sheetState.size ?? 0 : 0) ||
    (docState.path === activeMeta?.rel ? docState.size ?? 0 : 0);
  const resolvedMtimeMs =
    activeMeta?.mtimeMs ||
    (sheetState.path === activeMeta?.rel ? sheetState.mtimeMs ?? 0 : 0) ||
    (docState.path === activeMeta?.rel ? docState.mtimeMs ?? 0 : 0);

  // Compute zoom-origin offset when invoked from a Moodboard canvas card
  const stageInitial = useMemo(() => {
    if (reducedMotion) return { opacity: 0 };
    if (!originRect || typeof window === 'undefined') {
      return { opacity: 0, scale: 0.94, y: 8 };
    }
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const cardCx = originRect.left + originRect.width / 2;
    const cardCy = originRect.top + originRect.height / 2;
    const dx = Math.max(-vw * 0.45, Math.min(vw * 0.45, cardCx - vw / 2));
    const dy = Math.max(-vh * 0.45, Math.min(vh * 0.45, cardCy - vh / 2));
    const startScale = Math.max(0.32, Math.min(0.86, originRect.width / Math.min(760, vw * 0.72)));
    return { opacity: 0, x: dx, y: dy, scale: startScale };
  }, [originRect, reducedMotion]);

  const csvSheet = useMemo<SpreadsheetSheetData | null>(() => {
    if (!activeMeta || activeMeta.kind !== 'data') return null;
    if (docState.path !== activeMeta.rel || !docState.text) return null;
    const { rows, totalRows, truncatedRows } = parseDelimitedRowsBounded(
      docState.text,
      extractFileExtension(activeMeta.name) === '.tsv' ? '\t' : ',',
      200,
    );
    const totalCols = rows.reduce((max, r) => Math.max(max, r.length), 0);
    return {
      name: activeMeta.name,
      rows,
      totalRows,
      totalCols,
      truncatedRows,
      truncatedCols: false,
    };
  }, [activeMeta, docState.path, docState.text]);

  const activeXlsxSheets =
    activeMeta?.kind === 'spreadsheet' && sheetState.path === activeMeta.rel
      ? sheetState.sheets
      : null;
  const activeSheet =
    activeXlsxSheets && activeXlsxSheets.length > 0
      ? activeXlsxSheets[Math.min(activeSheetIdx, activeXlsxSheets.length - 1)]
      : null;

  const { announce } = useLiveAnnouncer();
  const isDocKind = Boolean(
    activeMeta &&
      activeMeta.kind !== 'image' &&
      activeMeta.kind !== 'video' &&
      activeMeta.kind !== 'audio' &&
      activeMeta.kind !== 'pdf' &&
      activeMeta.kind !== 'html' &&
      activeMeta.kind !== 'spreadsheet',
  );
  const isPreviewLoading = Boolean(
    activeMeta &&
      ((activeMeta.kind === 'html' && htmlPreview.loading && htmlPreview.path === activeMeta.rel) ||
        (activeMeta.kind === 'spreadsheet' && sheetState.loading && sheetState.path === activeMeta.rel) ||
        (isDocKind && docState.loading && docState.path === activeMeta.rel)),
  );
  const previewErrorMessage = !activeMeta
    ? null
    : activeMeta.kind === 'html' &&
        htmlPreview.path === activeMeta.rel &&
        !htmlPreview.loading &&
        !isolatedHtmlUrl &&
        htmlPreview.fallbackText === null
      ? htmlPreview.error || t('quickLook.loadFailed')
      : activeMeta.kind === 'spreadsheet' &&
          sheetState.path === activeMeta.rel &&
          !sheetState.loading &&
          sheetState.error
        ? sheetState.error
        : isDocKind && docState.path === activeMeta.rel && !docState.loading && docState.error
          ? docState.error
          : null;
  const isPreviewEmpty = Boolean(
    activeMeta &&
      !isPreviewLoading &&
      !previewErrorMessage &&
      ((activeMeta.kind === 'spreadsheet' &&
        sheetState.path === activeMeta.rel &&
        (!activeSheet || activeSheet.rows.length === 0)) ||
        (isDocKind && docState.path === activeMeta.rel && docState.text === '')),
  );

  const lastQuickLookAnnouncementRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeMeta) {
      lastQuickLookAnnouncementRef.current = null;
      return;
    }
    if (previewErrorMessage) {
      const key = `error:${activeMeta.rel}:${previewErrorMessage}`;
      if (lastQuickLookAnnouncementRef.current !== key) {
        lastQuickLookAnnouncementRef.current = key;
        announce(previewErrorMessage, { politeness: 'assertive', dedupeKey: key });
      }
      return;
    }
    if (isPreviewLoading) {
      const key = `loading:${activeMeta.rel}`;
      if (lastQuickLookAnnouncementRef.current !== key) {
        lastQuickLookAnnouncementRef.current = key;
        announce(t('quickLook.loading'), { politeness: 'polite', dedupeKey: key });
      }
      return;
    }
    if (isPreviewEmpty) {
      const key = `empty:${activeMeta.rel}`;
      if (lastQuickLookAnnouncementRef.current !== key) {
        lastQuickLookAnnouncementRef.current = key;
        announce(t('quickLook.emptyFile'), { politeness: 'polite', dedupeKey: key });
      }
      return;
    }
    lastQuickLookAnnouncementRef.current = null;
  }, [activeMeta, announce, isPreviewEmpty, isPreviewLoading, previewErrorMessage, t]);

  if (!activeMeta) return null;

  return (
    <m.div
      ref={ref}
      {...dialogProps}
      key="hi0-quick-look"
      className="hi0-ql-backdrop"
      data-canvas-backdrop={canvasBackdrop || undefined}
      tabIndex={-1}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: reducedMotion ? 0.12 : 0.2 }}
      onClick={(ev) => {
        dialogProps.onClick?.(ev);
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <OverlayDragStrip zIndex={4321} />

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

          {/* Unified Preview Layout: Centered Floating File Info Card ABOVE Standalone Content */}
          <div
            className="hi0-ql-center"
            onClick={(ev) => {
              if (ev.target === ev.currentTarget) onClose();
            }}
          >
            {/* Unified Top Floating File Info Card */}
            <m.div
              key={`meta-${activeMeta.rel}`}
              className="hi0-ql-meta-card"
              initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -6 }}
              transition={reducedMotion ? { duration: 0.12 } : QL_CHROME_SPRING}
              onClick={(ev) => ev.stopPropagation()}
            >
              <div className="hi0-ql-meta-card__name" title={activeMeta.name}>
                {activeMeta.title}
              </div>
              <div className="hi0-ql-meta-card__row">
                <span className="hi0-ql-meta-ext">{activeMeta.extBadge}</span>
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
                {resolvedSize > 0 ? <span>{formatByteSize(resolvedSize)}</span> : null}
                {resolvedMtimeMs > 0 ? <span>{formatFullTimestamp(resolvedMtimeMs)}</span> : null}
              </div>
            </m.div>

            {/* Standalone Content Stage (zero embedded file header bar) */}
            <div
              className="hi0-ql-stage"
              onClick={(ev) => {
                if (ev.target === ev.currentTarget) onClose();
              }}
            >
              {activeMeta.kind === 'image' ? (
                mediaStatus === 'error' ? (
                  <m.div
                    key={`img-err-${activeMeta.rel}`}
                    className="hi0-ql-card hi0-ql-card--media"
                    initial={stageInitial}
                    animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
                    exit={stageInitial}
                    transition={reducedMotion ? { duration: 0.12 } : QL_ZOOM_SPRING}
                    onClick={(ev) => ev.stopPropagation()}
                  >
                    <div className="hi0-ql-empty-state">
                      <span>{t('quickLook.loadFailed')}</span>
                      <div className="hi0-ql-empty-actions">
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
                  </m.div>
                ) : (
                  <>
                    {mediaStatus === 'loading' ? (
                      <div
                        className="hi0-ql-card hi0-ql-card--media"
                        role="status"
                        aria-live="polite"
                        onClick={(ev) => ev.stopPropagation()}
                      >
                        <div className="hi0-ql-empty-state">{t('quickLook.loading')}</div>
                      </div>
                    ) : null}
                    <m.img
                      ref={mediaImgRef}
                      key={`${activeMeta.rel}-${docRetrySeq}`}
                      src={mediaFileUrl}
                      alt={activeMeta.name}
                      className="hi0-ql-photo"
                      data-loading={mediaStatus === 'loading' ? 'true' : undefined}
                      initial={stageInitial}
                      animate={{ opacity: mediaStatus === 'loaded' ? 1 : 0, x: 0, y: 0, scale: 1 }}
                      exit={stageInitial}
                      transition={reducedMotion ? { duration: 0.12 } : QL_ZOOM_SPRING}
                      onLoad={() =>
                        setMediaPreview({
                          path: activeMeta.rel,
                          retrySeq: docRetrySeq,
                          status: 'loaded',
                        })
                      }
                      onError={() =>
                        setMediaPreview({
                          path: activeMeta.rel,
                          retrySeq: docRetrySeq,
                          status: 'error',
                        })
                      }
                      onClick={(ev) => ev.stopPropagation()}
                    />
                  </>
                )
              ) : activeMeta.kind === 'video' ? (
                <m.div
                  key={`video-${activeMeta.rel}`}
                  className={
                    mediaStatus === 'error'
                      ? 'hi0-ql-card hi0-ql-card--media'
                      : 'hi0-ql-card hi0-ql-card--video'
                  }
                  initial={stageInitial}
                  animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
                  exit={stageInitial}
                  transition={reducedMotion ? { duration: 0.12 } : QL_ZOOM_SPRING}
                  onClick={(ev) => ev.stopPropagation()}
                >
                  {mediaStatus === 'error' ? (
                    <div className="hi0-ql-empty-state">
                      <span>{t('quickLook.loadFailed')}</span>
                      <div className="hi0-ql-empty-actions">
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
                  ) : (
                    <>
                      {mediaStatus === 'loading' ? (
                        <div
                          className="hi0-ql-empty-state hi0-ql-frame-loading"
                          role="status"
                          aria-live="polite"
                        >
                          {t('quickLook.loading')}
                        </div>
                      ) : null}
                      <video
                        ref={(el) => {
                          mediaElementRef.current = el;
                        }}
                        key={`${activeMeta.rel}-${docRetrySeq}`}
                        src={mediaFileUrl}
                        controls
                        playsInline
                        preload="metadata"
                        aria-label={activeMeta.title}
                        className="hi0-ql-video"
                        data-loading={mediaStatus === 'loading' ? 'true' : undefined}
                        onLoadedMetadata={() =>
                          setMediaPreview({
                            path: activeMeta.rel,
                            retrySeq: docRetrySeq,
                            status: 'loaded',
                          })
                        }
                        onCanPlay={() =>
                          setMediaPreview({
                            path: activeMeta.rel,
                            retrySeq: docRetrySeq,
                            status: 'loaded',
                          })
                        }
                        onError={() =>
                          setMediaPreview({
                            path: activeMeta.rel,
                            retrySeq: docRetrySeq,
                            status: 'error',
                          })
                        }
                      />
                    </>
                  )}
                </m.div>
              ) : activeMeta.kind === 'audio' ? (
                <m.div
                  key={`audio-${activeMeta.rel}`}
                  className="hi0-ql-card hi0-ql-card--audio"
                  initial={stageInitial}
                  animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
                  exit={stageInitial}
                  transition={reducedMotion ? { duration: 0.12 } : QL_ZOOM_SPRING}
                  onClick={(ev) => ev.stopPropagation()}
                >
                  {mediaStatus === 'error' ? (
                    <div className="hi0-ql-empty-state">
                      <span>{t('quickLook.loadFailed')}</span>
                      <div className="hi0-ql-empty-actions">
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
                  ) : (
                    <div className="hi0-ql-audio-card">
                      <div className="hi0-ql-audio-icon" aria-hidden="true">
                        <Music size={28} />
                      </div>
                      <div className="hi0-ql-audio-meta">
                        <div className="hi0-ql-audio-title" title={activeMeta.name}>
                          {activeMeta.title}
                        </div>
                        {mediaStatus === 'loading' ? (
                          <div className="hi0-ql-audio-loading" role="status" aria-live="polite">
                            {t('quickLook.loading')}
                          </div>
                        ) : null}
                      </div>
                      <audio
                        ref={(el) => {
                          mediaElementRef.current = el;
                        }}
                        key={`${activeMeta.rel}-${docRetrySeq}`}
                        src={mediaFileUrl}
                        controls
                        preload="metadata"
                        aria-label={activeMeta.title}
                        className="hi0-ql-audio"
                        data-loading={mediaStatus === 'loading' ? 'true' : undefined}
                        onLoadedMetadata={() =>
                          setMediaPreview({
                            path: activeMeta.rel,
                            retrySeq: docRetrySeq,
                            status: 'loaded',
                          })
                        }
                        onCanPlay={() =>
                          setMediaPreview({
                            path: activeMeta.rel,
                            retrySeq: docRetrySeq,
                            status: 'loaded',
                          })
                        }
                        onError={() =>
                          setMediaPreview({
                            path: activeMeta.rel,
                            retrySeq: docRetrySeq,
                            status: 'error',
                          })
                        }
                      />
                    </div>
                  )}
                </m.div>
              ) : activeMeta.kind === 'pdf' ? (
                <m.div
                  key={activeMeta.rel}
                  className="hi0-ql-card hi0-ql-card--frame"
                  initial={stageInitial}
                  animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
                  exit={stageInitial}
                  transition={reducedMotion ? { duration: 0.12 } : QL_ZOOM_SPRING}
                  onClick={(ev) => ev.stopPropagation()}
                >
                  {mediaStatus === 'error' ? (
                    <div className="hi0-ql-empty-state">
                      <span>{t('quickLook.loadFailed')}</span>
                      <div className="hi0-ql-empty-actions">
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
                  ) : (
                    <>
                      {mediaStatus === 'loading' ? (
                        <div
                          className="hi0-ql-empty-state hi0-ql-frame-loading"
                          role="status"
                          aria-live="polite"
                        >
                          {t('quickLook.loading')}
                        </div>
                      ) : null}
                      <iframe
                        key={`${activeMeta.rel}-${docRetrySeq}`}
                        src={mediaFileUrl}
                        title={activeMeta.name}
                        className="hi0-ql-iframe"
                        data-loading={mediaStatus === 'loading' ? 'true' : undefined}
                        onLoad={() =>
                          setMediaPreview({
                            path: activeMeta.rel,
                            retrySeq: docRetrySeq,
                            status: 'loaded',
                          })
                        }
                        onError={() =>
                          setMediaPreview({
                            path: activeMeta.rel,
                            retrySeq: docRetrySeq,
                            status: 'error',
                          })
                        }
                      />
                    </>
                  )}
                </m.div>
              ) : activeMeta.kind === 'html' ? (
                <m.div
                  key={activeMeta.rel}
                  className="hi0-ql-card hi0-ql-card--frame"
                  initial={stageInitial}
                  animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
                  exit={stageInitial}
                  transition={reducedMotion ? { duration: 0.12 } : QL_ZOOM_SPRING}
                  onClick={(ev) => ev.stopPropagation()}
                >
                  {htmlPreview.loading && htmlPreview.path === activeMeta.rel ? (
                    <div className="hi0-ql-empty-state">{t('quickLook.loading')}</div>
                  ) : isolatedHtmlUrl ? (
                    <iframe
                      ref={htmlIframeRef}
                      src={isolatedHtmlUrl}
                      title={activeMeta.name}
                      sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads"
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
                      <div className="hi0-ql-empty-actions">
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
                </m.div>
              ) : activeMeta.kind === 'spreadsheet' ? (
                <m.div
                  key={activeMeta.rel}
                  className="hi0-ql-card hi0-ql-card--sheet"
                  initial={stageInitial}
                  animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
                  exit={stageInitial}
                  transition={reducedMotion ? { duration: 0.12 } : QL_ZOOM_SPRING}
                  onClick={(ev) => ev.stopPropagation()}
                >
                  {sheetState.loading && sheetState.path === activeMeta.rel ? (
                    <div className="hi0-ql-empty-state">{t('quickLook.loading')}</div>
                  ) : sheetState.error && sheetState.path === activeMeta.rel ? (
                    <div className="hi0-ql-empty-state">
                      <span>{sheetState.error}</span>
                      <div className="hi0-ql-empty-actions">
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
                  ) : activeSheet ? (
                    activeXlsxSheets && activeXlsxSheets.length > 1 ? (
                      <Tabs.Root
                        className="hi0-ql-sheet-root"
                        value={String(Math.min(activeSheetIdx, activeXlsxSheets.length - 1))}
                        onValueChange={(next) => setActiveSheetIdx(Number(next))}
                      >
                        <Tabs.List
                          className="hi0-ql-sheet-tabs"
                          aria-label={t('quickLook.sheetsAria')}
                        >
                          {activeXlsxSheets.map((sh, idx) => {
                            const selected = idx === Math.min(activeSheetIdx, activeXlsxSheets.length - 1);
                            return (
                              <Tabs.Trigger
                                key={`${sh.name}-${idx}`}
                                value={String(idx)}
                                className="hi0-ql-sheet-tab"
                                data-active={selected || undefined}
                              >
                                {sh.name}
                              </Tabs.Trigger>
                            );
                          })}
                        </Tabs.List>
                        <Tabs.Content
                          value={String(Math.min(activeSheetIdx, activeXlsxSheets.length - 1))}
                          className="hi0-ql-sheet-panel"
                        >
                          {activeSheet.rows.length > 0 ? (
                            <SpreadsheetTableView
                              sheet={activeSheet}
                              truncatedLabel={
                                activeSheet.truncatedRows || activeSheet.truncatedCols
                                  ? t('quickLook.sheetTruncated', {
                                      rows: activeSheet.rows.length,
                                      totalRows: activeSheet.totalRows,
                                    })
                                  : undefined
                              }
                            />
                          ) : (
                            <div className="hi0-ql-empty-state">{t('quickLook.emptyFile')}</div>
                          )}
                        </Tabs.Content>
                      </Tabs.Root>
                    ) : activeSheet.rows.length > 0 ? (
                      <SpreadsheetTableView
                        sheet={activeSheet}
                        truncatedLabel={
                          activeSheet.truncatedRows || activeSheet.truncatedCols
                            ? t('quickLook.sheetTruncated', {
                                rows: activeSheet.rows.length,
                                totalRows: activeSheet.totalRows,
                              })
                            : undefined
                        }
                      />
                    ) : (
                      <div className="hi0-ql-empty-state">{t('quickLook.emptyFile')}</div>
                    )
                  ) : (
                    <div className="hi0-ql-empty-state">{t('quickLook.emptyFile')}</div>
                  )}
                </m.div>
              ) : (
                <m.article
                  key={activeMeta.rel}
                  className={
                    activeMeta.kind === 'data'
                      ? 'hi0-ql-card hi0-ql-card--sheet'
                      : 'hi0-ql-card'
                  }
                  data-iui-size={inlineHi0UiCardSize}
                  initial={stageInitial}
                  animate={{ opacity: 1, x: 0, y: 0, scale: 1 }}
                  exit={stageInitial}
                  transition={reducedMotion ? { duration: 0.12 } : QL_ZOOM_SPRING}
                  onClick={(ev) => ev.stopPropagation()}
                >
                  {docState.loading && docState.path === activeMeta.rel ? (
                    <div className="hi0-ql-empty-state">{t('quickLook.loading')}</div>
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
                    <div className="hi0-ql-empty-state">{t('quickLook.emptyFile')}</div>
                  ) : activeMeta.kind === 'data' && csvSheet ? (
                    <SpreadsheetTableView
                      sheet={csvSheet}
                      truncatedLabel={
                        csvSheet.truncatedRows || csvSheet.truncatedCols
                          ? t('quickLook.sheetTruncated', {
                              rows: csvSheet.rows.length,
                              totalRows: csvSheet.totalRows,
                            })
                          : undefined
                      }
                    />
                  ) : (
                    <div className="hi0-ql-card__body">
                      {activeMeta.kind === 'markdown' && docState.text ? (
                        hasInlineHi0UiDeliverableFence(docState.text) ? (
                          <ManagedMarkdown
                            text={stripDuplicateDeliverableTitleHeading(
                              docState.text,
                              activeMeta.title,
                            )}
                          />
                        ) : (
                          <div className="hi0-md-view">{renderMarkdownDocument(docState.text)}</div>
                        )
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
                  )}
                </m.article>
              )}
            </div>
          </div>

          {/* Floating Bottom Action Pill */}
          <m.div
            className="hi0-ql-toolbar"
            initial={reducedMotion ? { opacity: 0, x: '-50%' } : { opacity: 0, y: 14, x: '-50%' }}
            animate={{ opacity: 1, y: 0, x: '-50%' }}
            exit={reducedMotion ? { opacity: 0, x: '-50%' } : { opacity: 0, y: 10, x: '-50%' }}
            transition={reducedMotion ? { duration: 0.12 } : QL_CHROME_SPRING}
            onClick={(ev) => ev.stopPropagation()}
          >
            {onUpgradeToArtifact &&
            (activeMeta.kind === 'data' ||
              activeMeta.kind === 'spreadsheet' ||
              activeMeta.kind === 'markdown') ? (
              <ChromeButton
                type="button"
                className="hi0-ql-tool-btn"
                data-tone="primary"
                data-action="ql-upgrade-artifact"
                onClick={() => onUpgradeToArtifact(activeMeta.rel, activeMeta.title)}
              >
                <Layers size={13} aria-hidden="true" />
                <span>{t('quickLook.upgradeToArtifact')}</span>
              </ChromeButton>
            ) : null}
            <a
              href={downloadUrl}
              download={activeMeta.name}
              className="hi0-ql-tool-btn"
              data-tone={
                onUpgradeToArtifact &&
                (activeMeta.kind === 'data' ||
                  activeMeta.kind === 'spreadsheet' ||
                  activeMeta.kind === 'markdown')
                  ? undefined
                  : 'primary'
              }
              data-action="ql-download"
              style={{ textDecoration: 'none' }}
            >
              <Download size={13} aria-hidden="true" />
              <span>{t('quickLook.download')}</span>
            </a>
            {isTextReadableQuickLookFile(activeMeta.name, activeMeta.kind) ? (
              <button
                type="button"
                className="hi0-ql-tool-btn"
                data-action="ql-copy-content"
                disabled={copyingContent}
                onClick={() => {
                  void (async () => {
                    if (!activeMeta) return;
                    setCopyingContent(true);
                    try {
                      const cachedText: string | null =
                        docState.path === activeMeta.rel && docState.text !== null
                          ? docState.text
                          : activeMeta.kind === 'html' &&
                              htmlPreview.path === activeMeta.rel &&
                              htmlPreview.fallbackText !== null
                            ? htmlPreview.fallbackText
                            : null;
                      await copyQuickLookTextContent({
                        relPath: activeMeta.rel,
                        cachedText,
                        fetchText: (url) => hubFetch(url),
                        copyText: (text) => copyContent(text),
                        onFetchFailed: (detail) => {
                          notifyWarning(
                            t('quickLook.copyFailed'),
                            detail ?? activeMeta.displayPath,
                          );
                        },
                      });
                    } finally {
                      setCopyingContent(false);
                    }
                  })();
                }}
              >
                {copiedContent ? (
                  <Check size={13} aria-hidden="true" />
                ) : (
                  <ClipboardCopy size={13} aria-hidden="true" />
                )}
                <span>{copiedContent ? t('common.copied') : t('quickLook.copyContent')}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="hi0-ql-tool-btn"
              onClick={() => {
                void openInFinder(activeMeta.rel).then((ok) => {
                  if (!ok) {
                    notifyWarning(t('feedback.finderOpenFailed'), activeMeta.displayPath);
                  }
                });
              }}
            >
              <FolderOpen size={13} aria-hidden="true" />
              <span>{revealLabel}</span>
            </button>
            <button
              type="button"
              className="hi0-ql-tool-btn"
              onClick={() => {
                void copyPath(activeMeta.displayPath).then((ok) => {
                  if (ok) {
                    announce(t('common.copied'), { politeness: 'polite' });
                  }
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
                onClick={() => {
                  if (isolatedHtmlUrl) {
                    openQuickLookExternalUrl(isolatedHtmlUrl);
                  } else {
                    void openInFinder(activeMeta.rel, 'open').then((ok) => {
                      if (!ok) {
                        notifyWarning(t('feedback.finderOpenFailed'), activeMeta.displayPath);
                      }
                    });
                  }
                }}
              >
                <ExternalLink size={13} aria-hidden="true" />
                <span>{t('quickLook.openBrowser')}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="hi0-ql-tool-btn"
              data-tone="danger"
              data-action="ql-delete"
              onClick={() => {
                setDeleteError(null);
                setDeleteConfirmOpen(true);
              }}
            >
              <Trash2 size={13} aria-hidden="true" />
              <span>{t('quickLook.delete')}</span>
            </button>
          </m.div>
          <Dialog
            open={deleteConfirmOpen}
            onOpenChange={(nextOpen) => {
              if (!deletingMode) {
                setDeleteConfirmOpen(nextOpen);
                if (!nextOpen) setDeleteError(null);
              }
            }}
          >
            <DialogContent
              title={t('quickLook.deleteDialogTitle')}
              description={t('quickLook.deleteDialogDescription', { name: activeMeta.title })}
              closeLabel={t('common.cancel')}
            >
              {deleteError ? (
                <p className="hi0-ql-delete-error" role="alert">
                  {deleteError}
                </p>
              ) : null}
              <div className="hi0-ql-delete-actions">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={Boolean(deletingMode)}
                  onClick={() => {
                    setDeleteConfirmOpen(false);
                    setDeleteError(null);
                  }}
                >
                  {t('common.cancel')}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  data-action="ql-confirm-remove-gallery"
                  disabled={Boolean(deletingMode)}
                  onClick={() => {
                    void (async () => {
                      setDeletingMode('gallery');
                      setDeleteError(null);
                      try {
                        const res = await hubFetch(
                          `/api/outputs?path=${encodeURIComponent(activeMeta.rel)}`,
                          { method: 'DELETE' },
                        );
                        const body = (await res.json().catch(() => null)) as {
                          ok?: boolean;
                          error?: string;
                        } | null;
                        if (!res.ok || !body?.ok) {
                          setDeleteError(body?.error || t('quickLook.deleteFailed'));
                          return;
                        }
                        setDeleteConfirmOpen(false);
                        onOutputDeleted?.(activeMeta.rel, 'gallery');
                        onClose();
                      } catch {
                        setDeleteError(t('quickLook.deleteFailed'));
                      } finally {
                        setDeletingMode(null);
                      }
                    })();
                  }}
                >
                  {t('quickLook.removeFromGallery')}
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  data-action="ql-confirm-delete-disk"
                  disabled={Boolean(deletingMode)}
                  onClick={() => {
                    void (async () => {
                      setDeletingMode('disk');
                      setDeleteError(null);
                      try {
                        const res = await hubFetch(
                          `/api/space/file?path=${encodeURIComponent(activeMeta.rel)}`,
                          { method: 'DELETE' },
                        );
                        const body = (await res.json().catch(() => null)) as {
                          ok?: boolean;
                          error?: string;
                        } | null;
                        if (!res.ok || !body?.ok) {
                          setDeleteError(body?.error || t('quickLook.deleteFailed'));
                          return;
                        }
                        setDeleteConfirmOpen(false);
                        onOutputDeleted?.(activeMeta.rel, 'disk');
                        onClose();
                      } catch {
                        setDeleteError(t('quickLook.deleteFailed'));
                      } finally {
                        setDeletingMode(null);
                      }
                    })();
                  }}
                >
                  {t('quickLook.deleteFromDisk')}
                </Button>
              </div>
            </DialogContent>
          </Dialog>
    </m.div>
  );
}

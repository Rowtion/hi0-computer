import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AnimatePresence,
  animate,
  motion,
  useMotionValue,
  useReducedMotion,
  type AnimationPlaybackControls,
} from 'motion/react';
import {
  ArrowLeft,
  Check,
  Copy,
  File,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  Layers,
  LocateFixed,
  X,
} from 'lucide-react';
import type { LiveWorkspaceOutput } from '../types/activity';
import { openInFinder } from '../settings/space-types';
import { useI18n, type MessageKey } from '../i18n';
import { extractFileExtension } from '../lib/file-types';
import { detectClientHostOs } from '../lib/host-platform';
import { hubFetch } from '../lib/hub-auth';
import {
  computeMoodboardFolderLayout,
  computeMoodboardOverviewLayout,
  type MoodboardCategoryId,
  type MoodboardFolderCard,
  type MoodboardPlacedCard,
} from '../lib/outputs-moodboard-layout';
import {
  buildOutputThumbUrl,
  buildSnippetCacheKey,
  canFetchTextSnippet,
  deliverableBoardKind,
  deliverableKindMeta,
  fetchOutputSnippetsConcurrently,
  getCachedSnippet,
  isImageOutputItem,
  normalizeWorkspaceRel,
  toWorkspaceDisplayPath,
} from '../lib/outputs-model';
import { formatByteSize, parseDelimitedRows } from '../native-apps/activity-helpers';
import { Button, ExpandingSearch, Tooltip, type ExpandingSearchItem } from '../ui';
import { OutputFileIcon } from './OutputFileIcon';
import type { QuickLookOriginRect } from './SpaceQuickLookOverlay';
import './space-outputs-board.css';

export interface SpaceOutputsBoardProps {
  open: boolean;
  outputs: readonly LiveWorkspaceOutput[];
  /** True while an output is zoomed open in Quick Look on top of this canvas */
  zoomedActive?: boolean;
  onClose: () => void;
  onOpenOutput: (
    item: LiveWorkspaceOutput,
    orderedSiblings: LiveWorkspaceOutput[],
    originRect: QuickLookOriginRect | null,
  ) => void;
  onRemoveOutput?: (item: LiveWorkspaceOutput) => void;
  onOpenHostFileManager?: () => void;
}

const CAMERA_SPRING = { type: 'spring' as const, visualDuration: 0.35, bounce: 0 };
const CARD_HOVER_SPRING = { type: 'spring' as const, visualDuration: 0.22, bounce: 0 };
const MAX_SHEET_PREVIEW_CACHE = 32;
const SHEET_PREVIEW_CACHE = new Map<string, string[][]>();

function cacheMiniSheet(key: string, rows: string[][]): void {
  if (SHEET_PREVIEW_CACHE.has(key)) {
    SHEET_PREVIEW_CACHE.delete(key);
  } else if (SHEET_PREVIEW_CACHE.size >= MAX_SHEET_PREVIEW_CACHE) {
    const oldest = SHEET_PREVIEW_CACHE.keys().next().value;
    if (oldest !== undefined) SHEET_PREVIEW_CACHE.delete(oldest);
  }
  SHEET_PREVIEW_CACHE.set(key, rows);
}

function formatCompactDate(ms: number, locale: string): string {
  if (!ms || !Number.isFinite(ms)) return '';
  try {
    const now = new Date();
    const d = new Date(ms);
    const sameDay =
      now.getFullYear() === d.getFullYear() &&
      now.getMonth() === d.getMonth() &&
      now.getDate() === d.getDate();
    if (sameDay) {
      return new Intl.DateTimeFormat(locale, {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(d);
    }
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
    }).format(d);
  } catch {
    return '';
  }
}

function hostFileManagerLabel(t: (key: MessageKey) => string): { open: string; reveal: string } {
  const os = detectClientHostOs();
  if (os === 'windows') {
    return { open: t('outputs.host.openExplorer'), reveal: t('outputs.host.revealExplorer') };
  }
  if (os === 'linux') {
    return { open: t('outputs.host.openFolder'), reveal: t('outputs.host.revealFolder') };
  }
  return { open: t('outputs.host.openFinder'), reveal: t('outputs.host.revealFinder') };
}

function categoryIcon(kind: MoodboardCategoryId, size = 14) {
  switch (kind) {
    case 'image':
      return <ImageIcon size={size} strokeWidth={1.8} aria-hidden="true" />;
    case 'web':
      return <Globe size={size} strokeWidth={1.8} aria-hidden="true" />;
    case 'data':
      return <FileSpreadsheet size={size} strokeWidth={1.8} aria-hidden="true" />;
    case 'doc':
      return <FileText size={size} strokeWidth={1.8} aria-hidden="true" />;
    default:
      return <File size={size} strokeWidth={1.8} aria-hidden="true" />;
  }
}

function categoryCodeLabel(kind: MoodboardCategoryId): string {
  switch (kind) {
    case 'image':
      return 'IMAGES';
    case 'web':
      return 'WEB';
    case 'data':
      return 'DATA';
    case 'doc':
      return 'DOCS';
    default:
      return 'FILES';
  }
}

function MoodboardFolder({
  folder,
  locale,
  countText,
  reducedMotion,
  wasDraggingRef,
  onOpenFolder,
}: {
  folder: MoodboardFolderCard;
  locale: string;
  countText: string;
  reducedMotion: boolean;
  wasDraggingRef: React.RefObject<boolean>;
  onOpenFolder: (categoryId: MoodboardCategoryId) => void;
}) {
  const peeks = folder.items.slice(0, 2);

  return (
    <motion.button
      type="button"
      className="hi0-mb-folder"
      style={{
        left: folder.x,
        top: folder.y,
        width: folder.width,
        height: folder.height,
      }}
      whileHover={reducedMotion ? undefined : { scale: 1.03 }}
      whileTap={reducedMotion ? undefined : { scale: 0.99 }}
      transition={CARD_HOVER_SPRING}
      aria-label={`${folder.label} (${countText})`}
      onClick={() => {
        if (wasDraggingRef.current) return;
        onOpenFolder(folder.id);
      }}
    >
      {/* Peeking file cards tucked behind the right-edge curved notch */}
      <div className="hi0-mb-folder__peeks" aria-hidden="true">
        {peeks.map((item, idx) => {
          const isImg = isImageOutputItem(item);
          return (
            <span
              key={item.path}
              className={`hi0-mb-folder__peek hi0-mb-folder__peek--${idx}`}
              data-image={isImg || undefined}
            >
              {isImg ? (
                <img
                  src={buildOutputThumbUrl(item.previewPath || item.path, item.mtimeMs, 260)}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  draggable={false}
                />
              ) : (
                <span className="hi0-mb-folder__peek-doc">
                  <span className="hi0-mb-folder__peek-line hi0-mb-folder__peek-line--short" />
                  <span className="hi0-mb-folder__peek-line" />
                  <span className="hi0-mb-folder__peek-line" />
                  <span className="hi0-mb-folder__peek-line hi0-mb-folder__peek-line--mid" />
                </span>
              )}
            </span>
          );
        })}
      </div>

      {/* Sculpted Front Flap with curved right-edge finger cutout matching reference */}
      <svg
        className="hi0-mb-folder__flap"
        viewBox="0 0 212 216"
        fill="none"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        <path
          className="hi0-mb-folder__flap-shape"
          d="M 22 0.75 H 182 Q 202.25 0.75 202.25 21 V 50 C 202.25 60 187.5 66 187.5 79 V 137 C 187.5 150 202.25 156 202.25 166 V 195 Q 202.25 215.25 182 215.25 H 22 Q 0.75 215.25 0.75 194 V 22 Q 0.75 0.75 22 0.75 Z"
        />
      </svg>

      {/* Folder Content Overlay */}
      <div className="hi0-mb-folder__content">
        <span className="hi0-mb-folder__chip">
          <span
            className="hi0-mb-folder__dot"
            style={{ backgroundColor: folder.color }}
            aria-hidden="true"
          />
          {categoryIcon(folder.id, 12.5)}
          <span>{countText}</span>
        </span>

        <div className="hi0-mb-folder__meta">
          <span className="hi0-mb-folder__code">{categoryCodeLabel(folder.id)}</span>
          <span className="hi0-mb-folder__title">{folder.label}</span>
          {folder.latestMtimeMs > 0 ? (
            <span className="hi0-mb-folder__date">
              {formatCompactDate(folder.latestMtimeMs, locale)}
            </span>
          ) : null}
        </div>
      </div>
    </motion.button>
  );
}

export function SpaceOutputsBoard({
  open,
  outputs,
  zoomedActive = false,
  onClose,
  onOpenOutput,
  onRemoveOutput,
  onOpenHostFileManager,
}: SpaceOutputsBoardProps) {
  const { locale, t, tp } = useI18n();
  const reducedMotion = useReducedMotion() ?? false;
  const hostOsLabels = useMemo(() => hostFileManagerLabel(t), [t, locale]);

  const [activeCategory, setActiveCategory] = useState<MoodboardCategoryId | null>(null);
  const [copiedRel, setCopiedRel] = useState<string | null>(null);
  const [snippets, setSnippets] = useState<Record<string, string>>({});
  const [sheetPreviews, setSheetPreviews] = useState<Record<string, string[][]>>({});
  const [optimisticRemoved, setOptimisticRemoved] = useState<Set<string>>(() => new Set());
  const [searchExpandSignal, setSearchExpandSignal] = useState(0);
  const [isPanning, setIsPanning] = useState(false);
  const [isCameraMoved, setIsCameraMoved] = useState(false);
  const [viewport, setViewport] = useState<{ w: number; h: number }>(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth : 1280,
    h: typeof window !== 'undefined' ? window.innerHeight : 800,
  }));

  // 60fps compositor-only camera MotionValues
  const panX = useMotionValue(0);
  const panY = useMotionValue(0);
  const zoom = useMotionValue(1);
  const activeAnimsRef = useRef<AnimationPlaybackControls[]>([]);
  const dragRef = useRef<{
    active: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    originPanX: number;
    originPanY: number;
    lastX: number;
    lastY: number;
    lastTime: number;
    vx: number;
    vy: number;
    moved: boolean;
  } | null>(null);
  const wasDraggingRef = useRef(false);
  const canvasRef = useRef<HTMLDivElement | null>(null);

  const stopCameraAnims = useCallback(() => {
    for (const ctrl of activeAnimsRef.current) {
      ctrl.stop();
    }
    activeAnimsRef.current = [];
  }, []);

  // Reconcile optimistic removals against live outputs
  useEffect(() => {
    setOptimisticRemoved((prev) => {
      if (prev.size === 0) return prev;
      const present = new Set(outputs.map((o) => normalizeWorkspaceRel(o.path)));
      const next = new Set<string>();
      for (const p of prev) {
        if (present.has(p)) next.add(p);
      }
      return next.size === prev.size ? prev : next;
    });
  }, [outputs]);

  // Reset folder selection & camera when opening fresh
  useEffect(() => {
    if (!open) return;
    setActiveCategory(null);
    stopCameraAnims();
    panX.jump(0);
    panY.jump(0);
    setIsCameraMoved(false);
  }, [open, panX, panY, stopCameraAnims]);

  // Track viewport size for initial fit scale
  useEffect(() => {
    if (!open) return;
    const onResize = () => {
      setViewport({ w: window.innerWidth, h: window.innerHeight });
    };
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [open]);

  const visibleOutputs = useMemo(
    () =>
      outputs
        .filter((o) => !o.isDirectory && !optimisticRemoved.has(normalizeWorkspaceRel(o.path)))
        .slice()
        .sort((a, b) => (b.mtimeMs || b.createdAtMs || 0) - (a.mtimeMs || a.createdAtMs || 0)),
    [outputs, optimisticRemoved],
  );

  const overviewLayout = useMemo(
    () => computeMoodboardOverviewLayout(visibleOutputs, t),
    [visibleOutputs, t, locale],
  );

  const activeFolderObj = useMemo(
    () => (activeCategory ? overviewLayout.folders.find((f) => f.id === activeCategory) ?? null : null),
    [activeCategory, overviewLayout.folders],
  );

  // If the currently viewed category becomes empty after removing an item, step back to overview
  useEffect(() => {
    if (activeCategory && !activeFolderObj) {
      setActiveCategory(null);
    }
  }, [activeCategory, activeFolderObj]);

  const folderLayout = useMemo(
    () => (activeFolderObj ? computeMoodboardFolderLayout(activeFolderObj.items) : null),
    [activeFolderObj],
  );

  const currentBounds = activeFolderObj && folderLayout
    ? { width: folderLayout.boundsWidth, height: folderLayout.boundsHeight }
    : { width: overviewLayout.boundsWidth, height: overviewLayout.boundsHeight };

  const defaultFitScale = useMemo(() => {
    if (currentBounds.width <= 0 || currentBounds.height <= 0) return 1;
    const availW = Math.max(360, viewport.w - 96);
    const availH = Math.max(320, viewport.h - 140);
    const fit = Math.min(1, availW / currentBounds.width, availH / currentBounds.height);
    return Math.max(0.62, Math.round(fit * 100) / 100);
  }, [currentBounds.width, currentBounds.height, viewport.w, viewport.h]);

  const resetCameraToFit = useCallback(
    (instant = false) => {
      stopCameraAnims();
      setIsCameraMoved(false);
      if (instant || reducedMotion) {
        panX.jump(0);
        panY.jump(0);
        zoom.jump(defaultFitScale);
        return;
      }
      activeAnimsRef.current = [
        animate(panX, 0, CAMERA_SPRING),
        animate(panY, 0, CAMERA_SPRING),
        animate(zoom, defaultFitScale, CAMERA_SPRING),
      ];
    },
    [defaultFitScale, panX, panY, reducedMotion, stopCameraAnims, zoom],
  );

  // Apply fit scale cleanly on open or folder switch
  useEffect(() => {
    if (!open) return;
    resetCameraToFit(true);
  }, [open, activeCategory, defaultFitScale, resetCameraToFit]);

  const activeCards = useMemo<MoodboardPlacedCard[]>(
    () => (activeFolderObj && folderLayout ? folderLayout.cards : overviewLayout.recentCards),
    [activeFolderObj, folderLayout, overviewLayout.recentCards],
  );

  const activeSiblings = useMemo(
    () => (activeFolderObj ? activeFolderObj.items : visibleOutputs),
    [activeFolderObj, visibleOutputs],
  );

  // Lazily load concise text snippets for visible doc/csv cards
  useEffect(() => {
    if (!open) return;
    const signal = { cancelled: false };
    const targets = activeCards
      .map((c) => c.item)
      .filter((item) => canFetchTextSnippet(item.name))
      .slice(0, 24);

    const immediate: Record<string, string> = {};
    const toFetch: LiveWorkspaceOutput[] = [];
    for (const item of targets) {
      const rel = normalizeWorkspaceRel(item.path);
      const cacheKey = buildSnippetCacheKey(rel, item.mtimeMs);
      const cached = getCachedSnippet(rel, item.mtimeMs);
      if (cached !== undefined) {
        immediate[cacheKey] = cached;
      } else {
        toFetch.push(item);
      }
    }
    if (Object.keys(immediate).length > 0) {
      setSnippets((prev) => ({ ...prev, ...immediate }));
    }
    if (toFetch.length === 0) return;

    void fetchOutputSnippetsConcurrently(
      toFetch,
      (cacheKey, _rel, text) => {
        setSnippets((prev) => ({ ...prev, [cacheKey]: text }));
      },
      signal,
      4,
    );
    return () => {
      signal.cancelled = true;
    };
  }, [open, activeCards]);

  // Lazily load mini spreadsheet rows for visible .xlsx/.xlsm cards on the Moodboard
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const xlsxTargets = activeCards
      .map((c) => c.item)
      .filter((item) => {
        const ext = extractFileExtension(item.name);
        return ext === '.xlsx' || ext === '.xlsm';
      })
      .slice(0, 8);

    const immediate: Record<string, string[][]> = {};
    const toFetch: LiveWorkspaceOutput[] = [];
    for (const item of xlsxTargets) {
      const rel = normalizeWorkspaceRel(item.path);
      const key = buildSnippetCacheKey(rel, item.mtimeMs);
      const cached = SHEET_PREVIEW_CACHE.get(key);
      if (cached) {
        immediate[key] = cached;
      } else {
        toFetch.push(item);
      }
    }
    if (Object.keys(immediate).length > 0) {
      setSheetPreviews((prev) => ({ ...prev, ...immediate }));
    }
    if (toFetch.length === 0) return;

    void Promise.all(
      toFetch.map(async (item) => {
        const rel = normalizeWorkspaceRel(item.path);
        const key = buildSnippetCacheKey(rel, item.mtimeMs);
        try {
          const res = await hubFetch(`/api/space/spreadsheet?path=${encodeURIComponent(rel)}`);
          if (!res.ok || cancelled) return;
          const body = (await res.json().catch(() => null)) as {
            ok?: boolean;
            sheets?: Array<{ rows?: string[][] }>;
          } | null;
          const rows = body?.ok && Array.isArray(body.sheets?.[0]?.rows)
            ? body.sheets[0].rows.slice(0, 5).map((r) => r.slice(0, 3))
            : [];
          if (!cancelled && rows.length > 0) {
            cacheMiniSheet(key, rows);
            setSheetPreviews((prev) => ({ ...prev, [key]: rows }));
          }
        } catch {
          // Non-fatal
        }
      }),
    );

    return () => {
      cancelled = true;
    };
  }, [open, activeCards]);

  // Keyboard shortcuts: Cmd/Ctrl+F opens ExpandingSearch; Escape navigates out (Folder -> Overview -> Close)
  useEffect(() => {
    if (!open || zoomedActive) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'f') {
        ev.preventDefault();
        setSearchExpandSignal((s) => s + 1);
        return;
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        if (activeCategory) {
          setActiveCategory(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, zoomedActive, activeCategory, onClose]);

  const handleCopyPath = useCallback((rel: string) => {
    void navigator.clipboard?.writeText(toWorkspaceDisplayPath(rel)).then(() => {
      setCopiedRel(rel);
      window.setTimeout(() => {
        setCopiedRel((cur) => (cur === rel ? null : cur));
      }, 1200);
    });
  }, []);

  const handleRemove = useCallback(
    async (item: LiveWorkspaceOutput) => {
      const rel = normalizeWorkspaceRel(item.path);
      if (onRemoveOutput) {
        onRemoveOutput(item);
        return;
      }
      setOptimisticRemoved((prev) => new Set(prev).add(rel));
      try {
        await hubFetch(`/api/outputs?path=${encodeURIComponent(item.path)}`, {
          method: 'DELETE',
        });
      } catch {
        setOptimisticRemoved((prev) => {
          const next = new Set(prev);
          next.delete(rel);
          return next;
        });
      }
    },
    [onRemoveOutput],
  );

  // Build grouped UIArc ExpandingSearch items + recent suggestions
  const searchItems = useMemo<ExpandingSearchItem[]>(() => {
    return visibleOutputs.map((item) => {
      const rel = normalizeWorkspaceRel(item.path);
      const kind = deliverableBoardKind(item.name);
      const metaKind = deliverableKindMeta(kind, t);
      const ext = extractFileExtension(item.name).replace(/^\./, '').toUpperCase();
      const displayTitle = item.title?.trim() || item.name;
      const parts = [
        ext || undefined,
        item.ownerDisplayName || undefined,
        item.size > 0 ? formatByteSize(item.size) : undefined,
        formatCompactDate(item.mtimeMs || item.createdAtMs || 0, locale) || undefined,
      ].filter(Boolean);
      const isImg = isImageOutputItem(item);
      return {
        id: rel,
        title: displayTitle,
        meta: parts.join(' · '),
        group: metaKind.label,
        keywords: [
          item.name,
          rel,
          ext,
          item.ownerDisplayName ?? '',
          metaKind.label,
        ].filter(Boolean),
        icon: isImg ? (
          <img
            src={buildOutputThumbUrl(item.previewPath || item.path, item.mtimeMs, 120)}
            alt=""
            style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
          />
        ) : (
          <OutputFileIcon name={item.name} isDirectory={false} size={14} />
        ),
      };
    });
  }, [visibleOutputs, t, locale]);

  const searchSuggestions = useMemo(() => searchItems.slice(0, 4), [searchItems]);

  const outputByRel = useMemo(() => {
    const map = new Map<string, LiveWorkspaceOutput>();
    for (const item of visibleOutputs) {
      map.set(normalizeWorkspaceRel(item.path), item);
    }
    return map;
  }, [visibleOutputs]);

  // Infinite Canvas Pointer Pan + Inertia
  const handlePointerDown = useCallback(
    (ev: React.PointerEvent<HTMLDivElement>) => {
      if (ev.button !== 0) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest('.hi0-mb-topbar, .hi0-mb-card__actions, input, a')) {
        return;
      }
      stopCameraAnims();
      wasDraggingRef.current = false;
      dragRef.current = {
        active: true,
        pointerId: ev.pointerId,
        startX: ev.clientX,
        startY: ev.clientY,
        originPanX: panX.get(),
        originPanY: panY.get(),
        lastX: ev.clientX,
        lastY: ev.clientY,
        lastTime: performance.now(),
        vx: 0,
        vy: 0,
        moved: false,
      };
    },
    [panX, panY, stopCameraAnims],
  );

  const handlePointerMove = useCallback(
    (ev: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || !drag.active || drag.pointerId !== ev.pointerId) return;
      const totalDx = ev.clientX - drag.startX;
      const totalDy = ev.clientY - drag.startY;
      if (!drag.moved && Math.hypot(totalDx, totalDy) < 5) {
        return;
      }
      if (!drag.moved) {
        drag.moved = true;
        wasDraggingRef.current = true;
        setIsPanning(true);
        try {
          ev.currentTarget.setPointerCapture(ev.pointerId);
        } catch {
          // Ignore capture errors
        }
      }
      const now = performance.now();
      const dt = Math.max(4, now - drag.lastTime);
      const instVx = ((ev.clientX - drag.lastX) / dt) * 1000;
      const instVy = ((ev.clientY - drag.lastY) / dt) * 1000;
      drag.vx = drag.vx * 0.65 + instVx * 0.35;
      drag.vy = drag.vy * 0.65 + instVy * 0.35;
      drag.lastX = ev.clientX;
      drag.lastY = ev.clientY;
      drag.lastTime = now;

      const nextX = drag.originPanX + totalDx;
      const nextY = drag.originPanY + totalDy;
      panX.set(nextX);
      panY.set(nextY);
      if (Math.hypot(nextX, nextY) > 48) {
        setIsCameraMoved(true);
      }
    },
    [panX, panY],
  );

  const finishDrag = useCallback(
    (ev: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || !drag.active || drag.pointerId !== ev.pointerId) return;
      dragRef.current = null;
      setIsPanning(false);
      if (drag.moved) {
        try {
          ev.currentTarget.releasePointerCapture(ev.pointerId);
        } catch {
          // Ignore
        }
        if (!reducedMotion) {
          const clampedVx = Math.max(-2200, Math.min(2200, drag.vx));
          const clampedVy = Math.max(-2200, Math.min(2200, drag.vy));
          if (Math.hypot(clampedVx, clampedVy) > 90) {
            const targetX = panX.get() + clampedVx * 0.16;
            const targetY = panY.get() + clampedVy * 0.16;
            activeAnimsRef.current = [
              animate(panX, targetX, {
                type: 'spring',
                stiffness: 110,
                damping: 26,
                velocity: clampedVx,
              }),
              animate(panY, targetY, {
                type: 'spring',
                stiffness: 110,
                damping: 26,
                velocity: clampedVy,
              }),
            ];
          }
        }
        // Reset drag flag after click phase so card clicks don't fire on drag end
        window.setTimeout(() => {
          wasDraggingRef.current = false;
        }, 0);
      }
    },
    [panX, panY, reducedMotion],
  );

  const handleWheel = useCallback(
    (ev: React.WheelEvent<HTMLDivElement>) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest('.hi0-mb-topbar')) return;
      stopCameraAnims();
      if (ev.ctrlKey || ev.metaKey) {
        ev.preventDefault();
        const curZoom = zoom.get();
        const factor = Math.exp(-ev.deltaY * 0.005);
        const nextZoom = Math.max(0.55, Math.min(1.85, curZoom * factor));
        zoom.set(nextZoom);
        setIsCameraMoved(Math.abs(nextZoom - defaultFitScale) > 0.05 || Math.hypot(panX.get(), panY.get()) > 48);
        return;
      }
      const nextX = panX.get() - ev.deltaX;
      const nextY = panY.get() - ev.deltaY;
      panX.set(nextX);
      panY.set(nextY);
      if (Math.hypot(nextX, nextY) > 48) {
        setIsCameraMoved(true);
      }
    },
    [defaultFitScale, panX, panY, stopCameraAnims, zoom],
  );

  return (
    <AnimatePresence>
      {open ? (
        <motion.div
          key="hi0-outputs-moodboard"
          ref={canvasRef}
          className="hi0-mb-fullscreen"
          role="dialog"
          aria-modal="true"
          aria-label={t('apps.files')}
          data-panning={isPanning || undefined}
          data-zoomed={zoomedActive || undefined}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reducedMotion ? 0.12 : 0.22 }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
          onWheel={handleWheel}
          onDoubleClick={(ev) => {
            if (ev.target === ev.currentTarget || (ev.target as HTMLElement)?.classList.contains('hi0-mb-stage')) {
              resetCameraToFit(false);
            }
          }}
        >
          {/* Floating Minimal Top Bar */}
          <header className="hi0-mb-topbar">
            <div className="hi0-mb-topbar__left">
              {activeFolderObj ? (
                <button
                  type="button"
                  className="hi0-mb-pill-btn"
                  onClick={() => setActiveCategory(null)}
                >
                  <ArrowLeft size={14} aria-hidden="true" />
                  <span>{t('outputs.moodboard.allOutputs')}</span>
                  <span className="hi0-mb-pill-sep" aria-hidden="true">/</span>
                  <span
                    className="hi0-mb-pill-dot"
                    style={{ backgroundColor: activeFolderObj.color }}
                    aria-hidden="true"
                  />
                  <span className="hi0-mb-pill-strong">{activeFolderObj.label}</span>
                  <span className="hi0-mb-pill-count">{activeFolderObj.items.length}</span>
                </button>
              ) : (
                <div className="hi0-mb-title-pill">
                  <span className="hi0-mb-pill-strong">{t('apps.files')}</span>
                  {visibleOutputs.length > 0 ? (
                    <span className="hi0-mb-pill-count">{visibleOutputs.length}</span>
                  ) : null}
                </div>
              )}

              <AnimatePresence>
                {isCameraMoved ? (
                  <motion.button
                    key="reset-view"
                    type="button"
                    className="hi0-mb-pill-btn"
                    initial={{ opacity: 0, scale: 0.92 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.92 }}
                    transition={{ duration: 0.14 }}
                    onClick={() => resetCameraToFit(false)}
                  >
                    <LocateFixed size={13.5} aria-hidden="true" />
                    <span>{t('outputs.moodboard.resetView')}</span>
                  </motion.button>
                ) : null}
              </AnimatePresence>
            </div>

            <div className="hi0-mb-topbar__right">
              <div className="hi0-mb-search-slot">
                <ExpandingSearch
                  label={t('outputs.search.label')}
                  placeholder={t('outputs.search.placeholder')}
                  items={searchItems}
                  suggestions={searchSuggestions}
                  suggestionsLabel={t('outputs.search.recent')}
                  emptyTitle={(q) => t('outputs.search.noResults', { query: q })}
                  emptyHint={t('outputs.search.emptyHint')}
                  clearLabel={t('desktop.launcher.clearSearchAria')}
                  expandedWidth={340}
                  maxResults={8}
                  anchor="end"
                  expandSignal={searchExpandSignal}
                  onSelect={(selected) => {
                    const hit = outputByRel.get(selected.id);
                    if (hit) {
                      onOpenOutput(hit, visibleOutputs, null);
                    }
                  }}
                />
              </div>

              {onOpenHostFileManager ? (
                <button
                  type="button"
                  className="hi0-mb-pill-btn"
                  title={hostOsLabels.open}
                  onClick={onOpenHostFileManager}
                >
                  <FolderOpen size={14} aria-hidden="true" />
                  <span>{hostOsLabels.open}</span>
                </button>
              ) : null}

              <button
                type="button"
                className="hi0-mb-close-btn"
                aria-label={t('outputs.moodboard.closeAria')}
                onClick={onClose}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
          </header>

          {/* Infinite Moodboard Stage */}
          {visibleOutputs.length === 0 ? (
            <div className="hi0-mb-empty">
              <div className="hi0-mb-empty__icon" aria-hidden="true">
                <Layers size={22} strokeWidth={1.6} />
              </div>
              <div className="hi0-mb-empty__title">{t('outputs.empty.declared')}</div>
              {onOpenHostFileManager ? (
                <Button size="sm" variant="secondary" onClick={onOpenHostFileManager}>
                  <FolderOpen size={13} aria-hidden="true" />
                  <span>{hostOsLabels.open}</span>
                </Button>
              ) : null}
            </div>
          ) : (
            <div className="hi0-mb-stage">
              <motion.div
                className="hi0-mb-camera-dim"
                animate={
                  zoomedActive
                    ? reducedMotion
                      ? { opacity: 0.35 }
                      : { opacity: 0.38, scale: 0.96 }
                    : { opacity: 1, scale: 1 }
                }
                transition={reducedMotion ? { duration: 0.12 } : CAMERA_SPRING}
              >
                <motion.div
                  className="hi0-mb-world"
                  style={{ x: panX, y: panY, scale: zoom }}
                >
                  <AnimatePresence mode="wait">
                    <motion.div
                      key={activeCategory ?? '__overview__'}
                      className="hi0-mb-world-layer"
                      initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.97 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.97 }}
                      transition={reducedMotion ? { duration: 0.12 } : { duration: 0.2 }}
                    >
                      {/* Output Artifact Cards */}
                      {activeCards.map((placed) => {
                        const { item, rel, kind } = placed;
                        const ext = extractFileExtension(item.name).replace(/^\./, '').toUpperCase();
                        const displayTitle = item.title?.trim() || item.name;
                        const cacheKey = buildSnippetCacheKey(rel, item.mtimeMs);
                        const snippet = snippets[cacheKey];
                        const miniSheet =
                          sheetPreviews[cacheKey] ??
                          (kind === 'data' && snippet
                            ? parseDelimitedRows(
                                snippet,
                                extractFileExtension(item.name) === '.tsv' ? '\t' : ',',
                                5,
                              ).map((r) => r.slice(0, 3))
                            : undefined);
                        const isCopied = copiedRel === rel;
                        const ts = item.mtimeMs || item.createdAtMs || 0;

                        return (
                          <motion.div
                            key={rel}
                            role="button"
                            tabIndex={0}
                            className={`hi0-mb-card hi0-mb-card--${kind}`}
                            style={{
                              left: placed.x,
                              top: placed.y,
                              width: placed.width,
                              height: placed.height,
                            }}
                            whileHover={reducedMotion ? undefined : { scale: 1.03 }}
                            whileTap={reducedMotion ? undefined : { scale: 0.99 }}
                            transition={CARD_HOVER_SPRING}
                            title={`${displayTitle} (${item.name})`}
                            onClick={(ev) => {
                              if (wasDraggingRef.current) return;
                              const rect = ev.currentTarget.getBoundingClientRect();
                              onOpenOutput(item, activeSiblings, {
                                left: rect.left,
                                top: rect.top,
                                width: rect.width,
                                height: rect.height,
                              });
                            }}
                            onKeyDown={(ev) => {
                              if (ev.target !== ev.currentTarget) return;
                              if (ev.key === 'Enter' || ev.key === ' ') {
                                ev.preventDefault();
                                const rect = ev.currentTarget.getBoundingClientRect();
                                onOpenOutput(item, activeSiblings, {
                                  left: rect.left,
                                  top: rect.top,
                                  width: rect.width,
                                  height: rect.height,
                                });
                              }
                            }}
                          >
                            {/* Subtle Hover Micro-Actions */}
                            <div
                              className="hi0-mb-card__actions"
                              data-copied={isCopied || undefined}
                              onClick={(ev) => ev.stopPropagation()}
                              onPointerDown={(ev) => ev.stopPropagation()}
                            >
                              <Tooltip content={isCopied ? t('outputs.copiedPath') : t('outputs.copyPath')}>
                                <button
                                  type="button"
                                  className="hi0-mb-act-btn"
                                  data-copied={isCopied || undefined}
                                  aria-label={t('outputs.copyPath')}
                                  onClick={() => handleCopyPath(rel)}
                                >
                                  {isCopied ? (
                                    <Check size={12.5} aria-hidden="true" />
                                  ) : (
                                    <Copy size={12.5} aria-hidden="true" />
                                  )}
                                </button>
                              </Tooltip>
                              {onOpenHostFileManager ? (
                                <Tooltip content={hostOsLabels.reveal}>
                                  <button
                                    type="button"
                                    className="hi0-mb-act-btn"
                                    aria-label={hostOsLabels.reveal}
                                    onClick={() => void openInFinder(rel)}
                                  >
                                    <FolderOpen size={12.5} aria-hidden="true" />
                                  </button>
                                </Tooltip>
                              ) : null}
                              <Tooltip content={t('outputs.remove')}>
                                <button
                                  type="button"
                                  className="hi0-mb-act-btn"
                                  aria-label={t('outputs.remove')}
                                  onClick={() => void handleRemove(item)}
                                >
                                  <X size={12.5} aria-hidden="true" />
                                </button>
                              </Tooltip>
                            </div>

                            {/* Card Visual Surface */}
                            {kind === 'image' ? (
                              <div className="hi0-mb-card__photo-wrap">
                                <img
                                  src={buildOutputThumbUrl(item.previewPath || item.path, item.mtimeMs, 640)}
                                  alt={displayTitle}
                                  className="hi0-mb-card__photo"
                                  loading="lazy"
                                  decoding="async"
                                  draggable={false}
                                />
                                <div className="hi0-mb-card__photo-caption">
                                  <span className="hi0-mb-card__photo-title">{displayTitle}</span>
                                </div>
                              </div>
                            ) : kind === 'web' ? (
                              <div className="hi0-mb-card__web">
                                <div className="hi0-mb-card__web-bar" aria-hidden="true">
                                  <span />
                                  <span />
                                  <span />
                                </div>
                                <div className="hi0-mb-card__web-body">
                                  <div className="hi0-mb-card__web-icon" aria-hidden="true">
                                    <Globe size={20} strokeWidth={1.6} />
                                  </div>
                                  <div className="hi0-mb-card__sheet-title">{displayTitle}</div>
                                  <div className="hi0-mb-card__web-file">{item.name}</div>
                                </div>
                                <div className="hi0-mb-card__foot">
                                  <span className="hi0-mb-card__owner">
                                    {item.ownerColor ? (
                                      <span
                                        className="hi0-mb-card__dot"
                                        style={{ backgroundColor: item.ownerColor }}
                                        aria-hidden="true"
                                      />
                                    ) : null}
                                    <span>{item.ownerDisplayName || 'HTML'}</span>
                                  </span>
                                  <span className="hi0-mb-card__time">
                                    {formatCompactDate(ts, locale)}
                                  </span>
                                </div>
                              </div>
                            ) : kind === 'data' ? (
                              <div className="hi0-mb-card__paper">
                                <div className="hi0-mb-card__paper-kicker">
                                  <span>{ext || 'DATA'}</span>
                                  {ts > 0 ? <span>{formatCompactDate(ts, locale)}</span> : null}
                                </div>
                                <div className="hi0-mb-card__sheet-title">{displayTitle}</div>
                                {miniSheet && miniSheet.length > 0 ? (
                                  <div className="hi0-mb-mini-grid" aria-hidden="true">
                                    {miniSheet.slice(0, 4).map((row, ri) => (
                                      <div
                                        key={ri}
                                        className={`hi0-mb-mini-grid__row ${
                                          ri === 0 ? 'hi0-mb-mini-grid__row--head' : ''
                                        }`}
                                      >
                                        {row.slice(0, 3).map((cell, ci) => (
                                          <span key={ci} className="hi0-mb-mini-grid__cell">
                                            {cell || '—'}
                                          </span>
                                        ))}
                                      </div>
                                    ))}
                                  </div>
                                ) : (
                                  <div className="hi0-mb-card__placeholder" aria-hidden="true">
                                    <FileSpreadsheet size={24} strokeWidth={1.5} />
                                  </div>
                                )}
                                <div className="hi0-mb-card__foot">
                                  <span className="hi0-mb-card__owner">
                                    {item.ownerColor ? (
                                      <span
                                        className="hi0-mb-card__dot"
                                        style={{ backgroundColor: item.ownerColor }}
                                        aria-hidden="true"
                                      />
                                    ) : null}
                                    <span>{item.ownerDisplayName || item.name}</span>
                                  </span>
                                  {item.size > 0 ? (
                                    <span className="hi0-mb-card__time">
                                      {formatByteSize(item.size)}
                                    </span>
                                  ) : null}
                                </div>
                              </div>
                            ) : (
                              <div className="hi0-mb-card__paper">
                                <div className="hi0-mb-card__paper-kicker">
                                  <span>{ext || 'DOC'}</span>
                                  {ts > 0 ? <span>{formatCompactDate(ts, locale)}</span> : null}
                                </div>
                                <div className="hi0-mb-card__sheet-title">{displayTitle}</div>
                                {snippet ? (
                                  <div className="hi0-mb-card__lines" aria-hidden="true">
                                    {snippet
                                      .split(/\r?\n/)
                                      .map((l) => l.replace(/^#+\s*/, '').trim())
                                      .filter(Boolean)
                                      .slice(0, 7)
                                      .map((line, idx) => (
                                        <span key={idx} className="hi0-mb-card__line">
                                          {line}
                                        </span>
                                      ))}
                                  </div>
                                ) : (
                                  <div className="hi0-mb-card__placeholder" aria-hidden="true">
                                    <FileText size={24} strokeWidth={1.5} />
                                  </div>
                                )}
                                <div className="hi0-mb-card__foot">
                                  <span className="hi0-mb-card__owner">
                                    {item.ownerColor ? (
                                      <span
                                        className="hi0-mb-card__dot"
                                        style={{ backgroundColor: item.ownerColor }}
                                        aria-hidden="true"
                                      />
                                    ) : null}
                                    <span>{item.ownerDisplayName || item.name}</span>
                                  </span>
                                  {item.size > 0 ? (
                                    <span className="hi0-mb-card__time">
                                      {formatByteSize(item.size)}
                                    </span>
                                  ) : null}
                                </div>
                              </div>
                            )}
                          </motion.div>
                        );
                      })}

                      {/* Right-Side Category Folder Stack (Overview mode only) */}
                      {!activeCategory
                        ? overviewLayout.folders.map((folder) => (
                            <MoodboardFolder
                              key={folder.id}
                              folder={folder}
                              locale={locale}
                              countText={tp('outputs.moodboard.folderCount', folder.items.length)}
                              reducedMotion={reducedMotion}
                              wasDraggingRef={wasDraggingRef}
                              onOpenFolder={setActiveCategory}
                            />
                          ))
                        : null}
                    </motion.div>
                  </AnimatePresence>
                </motion.div>
              </motion.div>
            </div>
          )}
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

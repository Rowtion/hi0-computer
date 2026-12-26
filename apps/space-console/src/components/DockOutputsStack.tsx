import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, m, useReducedMotion } from 'motion/react';
import { Layers } from 'lucide-react';
import type { LiveWorkspaceOutput } from '../types/activity';
import {
  buildAuthenticatedArtifactThumbUrl,
  useArtifactsList,
} from '../artifacts/artifacts-list-store';
import { useI18n } from '../i18n';
import { buildOutputThumbUrl, isImageOutputItem } from '../lib/outputs-model';
import { OutputFileIcon } from './OutputFileIcon';
import { OutputThumbnail } from './OutputThumbnail';
import { RollingNumber } from '../agent-island/MotionPrimitives';
import { StatusBadge } from '../ui';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export interface DockOutputsStackProps {
  windowOpen?: boolean;
  dockHidden?: boolean;
  outputs: readonly LiveWorkspaceOutput[];
  unseenCount?: number;
  onToggleOutputs: () => void;
}

/**
 * Hi0 HIG v2.0 — Borderless Sculpted Stacked-Sheets Dock Icon (64×64 viewBox).
 * Rich Cloud/Sky layered cards matching Files & Notes tactile craft in both Light Cloud and Dark Abyss.
 */
function DockOutputsSculptedIcon({
  size = 26,
  thumbUrl,
}: {
  size?: number;
  thumbUrl?: string | null;
}) {
  const uid = useId();
  const backGrad = `${uid}-back`;
  const midGrad = `${uid}-mid`;
  const frontGrad = `${uid}-front`;
  const accentGrad = `${uid}-accent`;
  const thumbClip = `${uid}-thumb-clip`;

  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={backGrad} x1="14" y1="7" x2="50" y2="42" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#5BB0FF" />
          <stop offset="100%" stopColor="#1D6EE8" />
        </linearGradient>
        <linearGradient id={midGrad} x1="10" y1="13" x2="54" y2="49" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#CFE4FC" />
          <stop offset="100%" stopColor="#9EC3F2" />
        </linearGradient>
        <linearGradient id={frontGrad} x1="6" y1="20" x2="58" y2="57" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FCFDFE" />
          <stop offset="100%" stopColor="#E3ECF7" />
        </linearGradient>
        <linearGradient id={accentGrad} x1="14" y1="28" x2="48" y2="48" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#3B8BF6" />
          <stop offset="100%" stopColor="#14B8A6" />
        </linearGradient>
        <clipPath id={thumbClip}>
          <rect x="8.5" y="22.5" width="47" height="31" rx="7" />
        </clipPath>
      </defs>

      <rect x="14" y="7.5" width="36" height="32" rx="7.5" fill={`url(#${backGrad})`} />
      <path d="M 20,9.5 H 44" stroke="#FFFFFF" strokeOpacity="0.34" strokeWidth="1.5" strokeLinecap="round" />

      <rect x="10" y="13.5" width="44" height="34" rx="8.5" fill={`url(#${midGrad})`} />
      <rect x="10.75" y="14.25" width="42.5" height="32.5" rx="7.75" stroke="#FFFFFF" strokeOpacity="0.48" strokeWidth="1.2" />

      <rect x="6" y="20" width="52" height="36" rx="9.5" fill={`url(#${frontGrad})`} />
      <rect x="6.75" y="20.75" width="50.5" height="34.5" rx="8.75" stroke="#1A3045" strokeOpacity="0.13" strokeWidth="1.4" />
      <path d="M 15,21.8 H 49" stroke="#FFFFFF" strokeOpacity="0.85" strokeWidth="1.4" strokeLinecap="round" />

      {thumbUrl ? (
        <g clipPath={`url(#${thumbClip})`}>
          <image
            href={thumbUrl}
            x="8.5"
            y="22.5"
            width="47"
            height="31"
            preserveAspectRatio="xMidYMid slice"
          />
        </g>
      ) : (
        <>
          <rect x="13.5" y="28" width="17" height="19.5" rx="4.2" fill={`url(#${accentGrad})`} />
          <circle cx="19" cy="34" r="2.3" fill="#FEF08A" />
          <path d="M 14.5,46 L 20.5,38.5 L 24.5,42.5 L 27.5,39.5 L 30.5,46 Z" fill="#FFFFFF" fillOpacity="0.92" />

          <path d="M 36,31.5 H 50" stroke="#1868C4" strokeWidth="3.6" strokeLinecap="round" />
          <path d="M 36,38.5 H 48.5" stroke="#64748B" strokeOpacity="0.65" strokeWidth="2.8" strokeLinecap="round" />
          <path d="M 36,44.5 H 44.5" stroke="#64748B" strokeOpacity="0.45" strokeWidth="2.8" strokeLinecap="round" />
        </>
      )}
    </svg>
  );
}

export function DockOutputsStack({
  windowOpen = false,
  dockHidden = false,
  outputs,
  unseenCount = 0,
  onToggleOutputs,
}: DockOutputsStackProps) {
  const { t } = useI18n();
  const reducedMotion = useReducedMotion() ?? false;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [hovered, setHovered] = useState(false);
  const [dockDomHidden, setDockDomHidden] = useState(false);
  const [suppressExit, setSuppressExit] = useState(false);
  const [peekAnchor, setPeekAnchor] = useState<{ left: number; top: number } | null>(null);

  const artifacts = useArtifactsList();

  const mergedPeekItems = useMemo(() => {
    type DockPeekItem = {
      key: string;
      name: string;
      mtimeMs: number;
      isDirectory: boolean;
      thumbSrc: string | null;
      isArtifact: boolean;
    };
    const combined: DockPeekItem[] = [];
    for (const art of artifacts) {
      if (art.archived) continue;
      combined.push({
        key: `artifact:${art.id}`,
        name: `${art.title || art.id}.html`,
        mtimeMs: art.updatedAt || art.createdAt,
        isDirectory: false,
        thumbSrc: buildAuthenticatedArtifactThumbUrl(art),
        isArtifact: true,
      });
    }
    for (const item of outputs) {
      if (item.isDirectory) continue;
      const isImg = isImageOutputItem(item);
      combined.push({
        key: item.path,
        name: item.name,
        mtimeMs: item.mtimeMs || item.createdAtMs || 0,
        isDirectory: false,
        thumbSrc: isImg
          ? buildOutputThumbUrl(item.previewPath || item.path, item.mtimeMs, 160)
          : null,
        isArtifact: false,
      });
    }
    combined.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return combined;
  }, [artifacts, outputs]);

  const topThumbUrl = useMemo(
    () => mergedPeekItems.find((item) => Boolean(item.thumbSrc))?.thumbSrc ?? null,
    [mergedPeekItems],
  );
  const peekItems = useMemo(() => mergedPeekItems.slice(0, 3), [mergedPeekItems]);
  const isDockHidden = dockHidden || dockDomHidden;
  const peekEnabled = !isDockHidden && !windowOpen && peekItems.length > 0 && !reducedMotion;

  const measureAnchor = useCallback(() => {
    if (isDockHidden || typeof window === 'undefined') return null;
    const triggerEl = triggerRef.current;
    if (!triggerEl) return null;
    const dockEl = triggerEl.closest('.hi0-dock');
    if (dockEl?.getAttribute('data-hidden') === 'true') return null;
    const rect = triggerEl.getBoundingClientRect();
    if (
      rect.width <= 0 ||
      rect.height <= 0 ||
      rect.bottom < 0 ||
      rect.top > window.innerHeight ||
      rect.right < 0 ||
      rect.left > window.innerWidth
    ) {
      return null;
    }
    return {
      left: Math.round(rect.left + rect.width / 2),
      top: Math.round(rect.top + 4),
    };
  }, [isDockHidden]);

  const closeImmediately = useCallback(() => {
    setSuppressExit(true);
    setHovered(false);
    setPeekAnchor(null);
  }, []);

  const syncAnchor = useCallback(() => {
    const next = measureAnchor();
    if (!next) {
      closeImmediately();
      return;
    }
    setPeekAnchor((prev) =>
      prev && prev.left === next.left && prev.top === next.top ? prev : next,
    );
  }, [closeImmediately, measureAnchor]);

  useEffect(() => {
    if (!peekEnabled) {
      closeImmediately();
    }
  }, [closeImmediately, peekEnabled]);

  useIsomorphicLayoutEffect(() => {
    const dockEl = triggerRef.current?.closest('.hi0-dock') ?? null;
    if (!dockEl) return;

    const syncDockVisibility = () => {
      const hidden = dockEl.getAttribute('data-hidden') === 'true';
      setDockDomHidden(hidden);
      if (hidden) {
        closeImmediately();
      }
    };
    syncDockVisibility();

    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(syncDockVisibility);
      observer.observe(dockEl, { attributes: true, attributeFilter: ['data-hidden'] });
    }
    dockEl.addEventListener('transitionrun', syncDockVisibility);

    return () => {
      observer?.disconnect();
      dockEl.removeEventListener('transitionrun', syncDockVisibility);
    };
  }, [closeImmediately]);

  useIsomorphicLayoutEffect(() => {
    if (!hovered || !peekEnabled) return;
    syncAnchor();

    const handleViewportChange = () => {
      closeImmediately();
    };
    window.addEventListener('resize', handleViewportChange, { passive: true });
    window.addEventListener('scroll', handleViewportChange, { capture: true, passive: true });

    return () => {
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('scroll', handleViewportChange, true);
    };
  }, [closeImmediately, hovered, peekEnabled, syncAnchor]);

  const showPeek = hovered && peekEnabled && peekAnchor !== null;
  const portalTarget = typeof document !== 'undefined' ? document.body : null;
  const peekPortal = portalTarget
    ? createPortal(
        isDockHidden || suppressExit ? null : (
          <AnimatePresence>
            {showPeek ? (
              <div
                className="hi0-dock-stack-peek"
                aria-hidden="true"
                style={{ left: peekAnchor.left, top: peekAnchor.top }}
              >
                {peekItems.map((item, idx) => {
                  const count = peekItems.length;
                  const offset = count === 1 ? 0 : idx - (count - 1) / 2;
                  const targetX = offset * 15;
                  const targetY = -18 - (1 - Math.abs(offset)) * 6;
                  const targetRot = offset * 10;
                  return (
                    <m.span
                      key={item.key}
                      className="hi0-dock-stack-peek__card"
                      initial={{ opacity: 0, x: 0, y: 6, scale: 0.72, rotate: 0 }}
                      animate={{ opacity: 1, x: targetX, y: targetY, scale: 1, rotate: targetRot }}
                      exit={{ opacity: 0, x: 0, y: 6, scale: 0.72, rotate: 0 }}
                      transition={{
                        type: 'spring',
                        stiffness: 300,
                        damping: 22,
                        delay: idx * 0.025,
                      }}
                    >
                      {item.thumbSrc ? (
                        <OutputThumbnail
                          src={item.thumbSrc}
                          name={item.name}
                          isDirectory={item.isDirectory}
                          fallbackIcon={
                            item.isArtifact ? (
                              <Layers size={18} strokeWidth={1.7} aria-hidden="true" />
                            ) : undefined
                          }
                          iconSize={18}
                        />
                      ) : item.isArtifact ? (
                        <Layers size={18} strokeWidth={1.7} aria-hidden="true" />
                      ) : (
                        <OutputFileIcon name={item.name} isDirectory={item.isDirectory} size={18} />
                      )}
                    </m.span>
                  );
                })}
              </div>
            ) : null}
          </AnimatePresence>
        ),
        portalTarget,
      )
    : null;

  return (
    <div
      className="hi0-dock-stack-wrap"
      onMouseEnter={() => {
        if (!peekEnabled) return;
        setSuppressExit(false);
        setHovered(true);
        syncAnchor();
      }}
      onMouseLeave={() => setHovered(false)}
    >
      {/* Hover Peek Mini-Fan portaled to document.body to escape .hi0-dock stacking context */}
      {peekPortal}

      <button
        ref={triggerRef}
        type="button"
        className="hi0-dock__item hi0-dock__item--stack"
        data-open={windowOpen}
        data-active={windowOpen}
        aria-label={
          unseenCount > 0
            ? t('dock.outputs.unseenAria', {
                title: t('dock.outputs.title'),
                count: unseenCount,
              })
            : t('dock.outputs.title')
        }
        aria-expanded={windowOpen}
        onClick={onToggleOutputs}
      >
        <DockOutputsSculptedIcon size={26} thumbUrl={topThumbUrl} />
        <span className="hi0-dock__dot" data-open={windowOpen} aria-hidden="true" />
        {unseenCount > 0 ? (
          <StatusBadge
            className="hi0-dock-stack-badge"
            label={t('dock.outputs.unseenCount', { count: unseenCount })}
          >
            <RollingNumber value={unseenCount > 99 ? '99+' : unseenCount} />
          </StatusBadge>
        ) : null}
      </button>
    </div>
  );
}

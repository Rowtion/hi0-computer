import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  ArrowUpRight,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Layers,
  SlidersHorizontal,
} from 'lucide-react';
import type { LiveWorkspaceOutput } from '../types/activity';
import { useI18n } from '../i18n';
import { appendViewerTokenToUrl } from '../lib/hub-auth';
import { Tooltip } from '../ui';
import { MacScrollArea } from './MacScrollArea';
import { RollingNumber } from '../agent-island';

export interface DockOutputsStackProps {
  open: boolean;
  windowOpen?: boolean;
  onOpenChange: (open: boolean) => void;
  outputs: readonly LiveWorkspaceOutput[];
  unseenCount?: number;
  onOpenOutput: (path: string) => void;
  onOpenFinder?: () => void;
  onViewAllOutputs: () => void;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|svg|avif|bmp)$/i;
const CODE_EXT_RE = /\.(ts|tsx|js|jsx|py|rs|go|sh|json|yaml|yml|css|html|sql)$/i;
const DATA_EXT_RE = /\.(csv|tsv|xlsx|parquet|jsonl)$/i;

function resolveThumbTargetPath(item: LiveWorkspaceOutput): string | null {
  if (item.kind === 'studio' || item.path.includes('__studio__/')) {
    return item.previewPath && IMAGE_EXT_RE.test(item.previewPath) ? item.previewPath : null;
  }
  return !item.isDirectory && IMAGE_EXT_RE.test(item.name) ? item.path : null;
}

function isImageOutput(item: LiveWorkspaceOutput): boolean {
  return resolveThumbTargetPath(item) !== null;
}

function buildThumbUrl(item: LiveWorkspaceOutput): string {
  const target = resolveThumbTargetPath(item) ?? item.path;
  const isSvg = /\.svg$/i.test(target);
  const endpoint = isSvg ? '/api/space/file' : '/api/space/thumb';
  return appendViewerTokenToUrl(`${endpoint}?path=${encodeURIComponent(target)}&t=${Math.round(item.mtimeMs)}`);
}

function OutputTypeIcon({ item }: { item: LiveWorkspaceOutput }) {
  if (item.kind === 'studio' || item.path.includes('__studio__/')) {
    return <SlidersHorizontal size={18} aria-hidden="true" />;
  }
  if (item.isDirectory) return <FolderOpen size={18} aria-hidden="true" />;
  if (IMAGE_EXT_RE.test(item.name)) return <FileImage size={18} aria-hidden="true" />;
  if (DATA_EXT_RE.test(item.name)) return <FileSpreadsheet size={18} aria-hidden="true" />;
  if (CODE_EXT_RE.test(item.name)) return <FileCode2 size={18} aria-hidden="true" />;
  return <FileText size={18} aria-hidden="true" />;
}

/**
 * Hi0 HIG v2.0 — Borderless Sculpted Stacked-Sheets Dock Icon (64×64 viewBox).
 * Rich Cloud/Sky layered cards matching Files & Notes tactile craft in both Light Cloud and Dark Abyss.
 */
function DockOutputsSculptedIcon({
  size = 34,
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

      {/* Back sky-blue sculpted sheet */}
      <rect x="14" y="7.5" width="36" height="32" rx="7.5" fill={`url(#${backGrad})`} />
      <path d="M 20,9.5 H 44" stroke="#FFFFFF" strokeOpacity="0.34" strokeWidth="1.5" strokeLinecap="round" />

      {/* Middle cloud-mist sheet */}
      <rect x="10" y="13.5" width="44" height="34" rx="8.5" fill={`url(#${midGrad})`} />
      <rect x="10.75" y="14.25" width="42.5" height="32.5" rx="7.75" stroke="#FFFFFF" strokeOpacity="0.48" strokeWidth="1.2" />

      {/* Front primary sculpted Cloud sheet */}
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
          {/* Sculpted miniature output artifact composition */}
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
  open,
  windowOpen = false,
  onOpenChange,
  outputs,
  unseenCount = 0,
  onOpenOutput,
  onOpenFinder,
  onViewAllOutputs,
}: DockOutputsStackProps) {
  const { t, tp } = useI18n();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const reducedMotion = useReducedMotion() ?? false;
  const [hovered, setHovered] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(ev.target as Node)) {
        onOpenChange(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onOpenChange(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onOpenChange]);

  const topImage = useMemo(() => outputs.find((item) => isImageOutput(item)) ?? null, [outputs]);
  const visibleItems = useMemo(() => outputs.slice(0, 8), [outputs]);
  const peekItems = useMemo(() => outputs.slice(0, 3), [outputs]);

  return (
    <div
      ref={wrapRef}
      className="hi0-dock-stack-wrap"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {/* Hover Peek Mini-Fan: latest 2-3 deliverables gently peek above the sculpted stack */}
      <AnimatePresence>
        {!open && hovered && peekItems.length > 0 && !reducedMotion ? (
          <div className="hi0-dock-stack-peek" aria-hidden="true">
            {peekItems.map((item, idx) => {
              const isImg = isImageOutput(item);
              const count = peekItems.length;
              const offset = count === 1 ? 0 : idx - (count - 1) / 2;
              const targetX = offset * 15;
              const targetY = -18 - (1 - Math.abs(offset)) * 6;
              const targetRot = offset * 10;
              return (
                <motion.span
                  key={item.path}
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
                  {isImg ? (
                    <img src={buildThumbUrl(item)} alt="" loading="lazy" decoding="async" />
                  ) : (
                    <OutputTypeIcon item={item} />
                  )}
                </motion.span>
              );
            })}
          </div>
        ) : null}
      </AnimatePresence>

      <AnimatePresence>
        {open ? (
          <motion.div
            key="dock-stack-popover"
            className="hi0-dock-stack-popover"
            role="dialog"
            aria-label={t('dock.outputs.title')}
            style={{ transformOrigin: 'bottom right' }}
            initial={
              reducedMotion
                ? { opacity: 0 }
                : { opacity: 0, scale: 0.9, y: 12 }
            }
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={
              reducedMotion
                ? { opacity: 0 }
                : { opacity: 0, scale: 0.92, y: 8 }
            }
            transition={
              reducedMotion
                ? { duration: 0.1 }
                : { type: 'spring', stiffness: 380, damping: 32, mass: 0.78 }
            }
          >
            <div className="hi0-dock-stack-popover__head">
              <span className="hi0-dock-stack-popover__title">{t('dock.outputs.title')}</span>
              <span className="hi0-dock-stack-popover__meta">
                {outputs.length > 0 ? tp('dock.outputs.count', outputs.length) : t('dock.outputs.emptyShort')}
              </span>
            </div>

            {visibleItems.length > 0 ? (
              <MacScrollArea className="hi0-dock-stack-popover__scroll">
                <div className="hi0-dock-stack-popover__grid">
                  {visibleItems.map((item, idx) => {
                    const isImg = isImageOutput(item);
                    return (
                      <motion.button
                        key={item.path}
                        type="button"
                        className="hi0-dock-stack-card"
                        title={
                          item.kind === 'studio' || item.path.includes('__studio__/')
                            ? item.title || item.name
                            : item.path
                        }
                        initial={
                          reducedMotion
                            ? false
                            : { opacity: 0, y: 10, scale: 0.92, rotate: idx % 2 === 0 ? -2.5 : 2.5 }
                        }
                        animate={{ opacity: 1, y: 0, scale: 1, rotate: 0 }}
                        transition={
                          reducedMotion
                            ? { duration: 0.08 }
                            : {
                                type: 'spring',
                                stiffness: 300,
                                damping: 26,
                                delay: Math.min(idx, 7) * 0.028,
                              }
                        }
                        onClick={() => {
                          onOpenChange(false);
                          onOpenOutput(item.path);
                        }}
                      >
                        <span className="hi0-dock-stack-card__thumb" data-image={isImg}>
                          {isImg ? (
                            <img
                              src={buildThumbUrl(item)}
                              alt={item.title || item.name}
                              loading="lazy"
                              decoding="async"
                            />
                          ) : (
                            <OutputTypeIcon item={item} />
                          )}
                        </span>
                        <span className="hi0-dock-stack-card__name">
                          {item.title || item.name}
                        </span>
                      </motion.button>
                    );
                  })}
                </div>
              </MacScrollArea>
            ) : (
              <div className="hi0-dock-stack-popover__empty">
                <Layers size={18} aria-hidden="true" />
                <span>{t('dock.outputs.empty')}</span>
              </div>
            )}

            <div className="hi0-dock-stack-popover__foot">
              {onOpenFinder ? (
                <button
                  type="button"
                  className="hi0-dock-stack-popover__action"
                  onClick={() => {
                    onOpenChange(false);
                    onOpenFinder();
                  }}
                >
                  <FolderOpen size={12.5} aria-hidden="true" />
                  <span>{t('dock.outputs.openFolder')}</span>
                </button>
              ) : null}
              <button
                type="button"
                className="hi0-dock-stack-popover__action hi0-dock-stack-popover__action--primary"
                onClick={() => {
                  onOpenChange(false);
                  onViewAllOutputs();
                }}
              >
                <span>{t('dock.outputs.viewAll')}</span>
                <ArrowUpRight size={12.5} aria-hidden="true" />
              </button>
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>

      <Tooltip content={t('dock.outputs.title')}>
        <button
          type="button"
          className="hi0-dock__item hi0-dock__item--stack"
          data-open={windowOpen}
          data-active={open}
          aria-label={t('dock.outputs.title')}
          aria-expanded={open}
          onClick={() => onOpenChange(!open)}
        >
          <DockOutputsSculptedIcon
            size={34}
            thumbUrl={topImage ? buildThumbUrl(topImage) : null}
          />
          <span className="hi0-dock__dot" data-open={windowOpen} aria-hidden="true" />
          {unseenCount > 0 ? (
            <span className="hi0-dock-stack-badge" aria-hidden="true">
              <RollingNumber value={unseenCount > 99 ? '99+' : unseenCount} />
            </span>
          ) : null}
        </button>
      </Tooltip>
    </div>
  );
}

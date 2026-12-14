import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { PanelLeft, PanelRight, Pin } from 'lucide-react';
import { useI18n } from '../i18n';
import './native-apps.css';

export interface Hi0NativeWindowProps {
  title: string;
  icon: ReactNode;
  iconBg?: string;
  focused: boolean;
  zIndex: number;
  initialRect: { x: number; y: number; width: number; height: number };
  onFocus: () => void;
  onMinimize: () => void;
  onClose: () => void;
  children: ReactNode;
}

export function Hi0NativeWindow({
  title,
  icon,
  iconBg,
  focused,
  zIndex,
  initialRect,
  onFocus,
  onMinimize,
  onClose,
  children,
}: Hi0NativeWindowProps) {
  const { t } = useI18n();
  const reducedMotion = useReducedMotion() ?? false;
  const [rect, setRect] = useState(initialRect);
  const [maximized, setMaximized] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [snapping, setSnapping] = useState(false);
  const [capsuleAnchor, setCapsuleAnchor] = useState<{ x: number; y: number } | null>(null);
  const prevRectRef = useRef(initialRect);
  const snapTimerRef = useRef<number | null>(null);
  const capsuleRef = useRef<HTMLDivElement>(null);

  const triggerSnapEase = () => {
    if (reducedMotion) return;
    setSnapping(true);
    if (snapTimerRef.current !== null) window.clearTimeout(snapTimerRef.current);
    snapTimerRef.current = window.setTimeout(() => {
      snapTimerRef.current = null;
      setSnapping(false);
    }, 300);
  };

  useEffect(() => {
    if (!capsuleAnchor) return;
    const onDown = (ev: PointerEvent) => {
      const target = ev.target instanceof HTMLElement ? ev.target : null;
      if (capsuleRef.current && target && capsuleRef.current.contains(target)) return;
      if (target?.closest('.hi0-win-pill')) return;
      setCapsuleAnchor(null);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setCapsuleAnchor(null);
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [capsuleAnchor]);

  const activePointerCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      activePointerCleanupRef.current?.();
      activePointerCleanupRef.current = null;
      if (snapTimerRef.current !== null) window.clearTimeout(snapTimerRef.current);
    };
  }, []);

  const startDrag = (ev: React.PointerEvent) => {
    if ((ev.target as HTMLElement).closest('button')) return;
    ev.preventDefault();
    onFocus();
    setCapsuleAnchor(null);
    if (maximized) return;
    activePointerCleanupRef.current?.();
    const startX = ev.clientX;
    const startY = ev.clientY;
    const origX = rect.x;
    const origY = rect.y;

    const onMove = (moveEv: PointerEvent) => {
      const dx = moveEv.clientX - startX;
      const dy = moveEv.clientY - startY;
      setRect((r) => ({
        ...r,
        x: Math.max(0, Math.min(window.innerWidth - 180, origX + dx)),
        y: Math.max(60, Math.min(window.innerHeight - 120, origY + dy)),
      }));
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      if (activePointerCleanupRef.current === cleanup) {
        activePointerCleanupRef.current = null;
      }
    };
    activePointerCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  };

  const startResize = (ev: React.PointerEvent) => {
    ev.preventDefault();
    ev.stopPropagation();
    onFocus();
    if (maximized) setMaximized(false);
    activePointerCleanupRef.current?.();
    const startX = ev.clientX;
    const startY = ev.clientY;
    const origW = rect.width;
    const origH = rect.height;

    const onMove = (moveEv: PointerEvent) => {
      setRect((r) => ({
        ...r,
        width: Math.max(360, Math.min(window.innerWidth - r.x - 8, origW + (moveEv.clientX - startX))),
        height: Math.max(320, Math.min(window.innerHeight - r.y - 76, origH + (moveEv.clientY - startY))),
      }));
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      if (activePointerCleanupRef.current === cleanup) {
        activePointerCleanupRef.current = null;
      }
    };
    activePointerCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  };

  const snapSide = (side: 'left' | 'right') => {
    triggerSnapEase();
    setMaximized(false);
    setCapsuleAnchor(null);
    const pad = 12;
    const top = 60;
    const bottom = 96;
    const halfW = Math.floor((window.innerWidth - pad * 3) / 2);
    const h = Math.max(360, window.innerHeight - top - bottom);
    setRect({
      x: side === 'left' ? pad : pad * 2 + halfW,
      y: top,
      width: halfW,
      height: h,
    });
  };

  const toggleMaximize = () => {
    triggerSnapEase();
    setCapsuleAnchor(null);
    if (maximized) {
      setMaximized(false);
      setRect(prevRectRef.current);
    } else {
      prevRectRef.current = rect;
      setMaximized(true);
    }
  };

  useEffect(() => {
    const onResize = () => {
      setRect((r) => {
        const maxW = Math.max(320, window.innerWidth - 16);
        const maxH = Math.max(300, window.innerHeight - 156);
        const width = Math.min(r.width, maxW);
        const height = Math.min(r.height, maxH);
        const x = Math.max(8, Math.min(r.x, window.innerWidth - width - 8));
        const y = Math.max(60, Math.min(r.y, window.innerHeight - height - 96));
        return { x, y, width, height };
      });
    };
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const effectiveZIndex = pinned ? Math.max(zIndex, 3200 + (zIndex % 600)) : zIndex;
  const style: React.CSSProperties = maximized
    ? {
        left: 12,
        top: 60,
        width: 'calc(100vw - 24px)',
        height: 'calc(100vh - 156px)',
        zIndex: effectiveZIndex,
      }
    : {
        left: rect.x,
        top: rect.y,
        width: rect.width,
        height: rect.height,
        zIndex: effectiveZIndex,
      };

  return (
    <motion.section
      className={snapping ? 'hi0-window hi0-window--native hi0-window--snapping' : 'hi0-window hi0-window--native'}
      data-decorated="true"
      data-focused={focused}
      data-maximized={maximized}
      data-pinned={pinned}
      style={style}
      initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.965, y: 10 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      transition={
        reducedMotion
          ? { duration: 0.1 }
          : { type: 'spring', stiffness: 380, damping: 34, mass: 0.78 }
      }
      aria-label={title}
      onPointerDownCapture={(ev) => {
        if ((ev.target as HTMLElement | null)?.closest('.hi0-win-ghost--minimize, .hi0-win-ghost--close')) {
          return;
        }
        onFocus();
      }}
    >
      {/* Reuses the EXACT system-level .hi0-win-bar, .hi0-win-brand, .hi0-win-pill, and .hi0-win-controls */}
      <div className="hi0-win-bar" onPointerDown={startDrag} onDoubleClick={toggleMaximize}>
        <span className="hi0-win-brand">
          <span
            className="hi0-win-native-glyph"
            style={iconBg ? { background: iconBg } : undefined}
            aria-hidden="true"
          >
            {icon}
          </span>
          <span className="hi0-win-title">{title}</span>
        </span>

        <button
          type="button"
          className="hi0-win-pill"
          aria-label={t('window.capsuleAria')}
          onPointerDown={(ev) => ev.stopPropagation()}
          onClick={(ev) => {
            ev.stopPropagation();
            onFocus();
            const r = ev.currentTarget.getBoundingClientRect();
            setCapsuleAnchor((prev) =>
              prev ? null : { x: r.left + r.width / 2, y: r.bottom + 6 },
            );
          }}
        />

        <div className="hi0-win-controls">
          <button
            type="button"
            className="hi0-win-ghost hi0-win-ghost--minimize"
            aria-label={t('window.minimize')}
            title={t('window.minimize')}
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={(ev) => {
              ev.stopPropagation();
              onMinimize();
            }}
          >
            <svg viewBox="0 0 14 14" width="12" height="12" fill="none" aria-hidden="true">
              <path d="M2.25 7h9.5" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
            </svg>
          </button>
          <button
            type="button"
            className="hi0-win-ghost hi0-win-ghost--maximize"
            aria-label={maximized ? t('window.restore') : t('window.maximize')}
            title={maximized ? t('window.restore') : t('window.maximize')}
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={(ev) => {
              ev.stopPropagation();
              toggleMaximize();
            }}
          >
            {maximized ? (
              <svg viewBox="0 0 14 14" width="12" height="12" fill="none" aria-hidden="true">
                <path
                  d="M4.6 4.25V3.1c0-.72.58-1.3 1.3-1.3h4.55c.72 0 1.3.58 1.3 1.3v4.55c0 .72-.58 1.3-1.3 1.3H9.25"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <rect x="2" y="4.25" width="7.25" height="7.25" rx="1.45" stroke="currentColor" strokeWidth="1.3" />
              </svg>
            ) : (
              <svg viewBox="0 0 14 14" width="12" height="12" fill="none" aria-hidden="true">
                <rect x="2.5" y="2.5" width="9" height="9" rx="1.6" stroke="currentColor" strokeWidth="1.35" />
              </svg>
            )}
          </button>
          <button
            type="button"
            className="hi0-win-ghost hi0-win-ghost--close"
            aria-label={t('window.closeAria')}
            title={t('window.close')}
            onPointerDown={(ev) => ev.stopPropagation()}
            onClick={(ev) => {
              ev.stopPropagation();
              onClose();
            }}
          >
            <svg viewBox="0 0 14 14" width="12" height="12" fill="none" aria-hidden="true">
              <path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      </div>

      <div className="hi0-win-native-body">{children}</div>
      {!maximized ? <div className="hi0-win-native-resize" onPointerDown={startResize} /> : null}

      {/* Reuses the EXACT system-level .hi0-capsule-island glass layout menu */}
      {createPortal(
        <AnimatePresence>
          {capsuleAnchor ? (
            <motion.div
              key="native-capsule-menu"
              ref={capsuleRef}
              className="hi0-capsule-island arc-ui"
              role="dialog"
              aria-label={t('window.capsuleAria')}
              initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.9, y: -4 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.92, y: -3 }}
              transition={
                reducedMotion
                  ? { duration: 0.08 }
                  : { type: 'spring', stiffness: 480, damping: 32, mass: 0.7 }
              }
              style={{
                left: `${Math.max(58, Math.min(capsuleAnchor.x, window.innerWidth - 58))}px`,
                top: `${Math.max(36, Math.min(capsuleAnchor.y, window.innerHeight - 64))}px`,
              }}
            >
              <div className="hi0-capsule-island__row">
                <button
                  type="button"
                  className="hi0-capsule-btn"
                  aria-label={t('window.snapLeft')}
                  title={t('window.snapLeft')}
                  onClick={() => snapSide('left')}
                >
                  <PanelLeft size={12.5} strokeWidth={1.6} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="hi0-capsule-btn"
                  aria-label={t('window.snapRight')}
                  title={t('window.snapRight')}
                  onClick={() => snapSide('right')}
                >
                  <PanelRight size={12.5} strokeWidth={1.6} aria-hidden="true" />
                </button>
                <span className="hi0-capsule-sep" aria-hidden="true" />
                <button
                  type="button"
                  className="hi0-capsule-btn"
                  data-active={pinned}
                  aria-label={pinned ? t('window.unpin') : t('window.pin')}
                  title={pinned ? t('window.unpin') : t('window.pin')}
                  onClick={() => {
                    setPinned((p) => !p);
                    setCapsuleAnchor(null);
                  }}
                >
                  <Pin size={12} strokeWidth={1.6} aria-hidden="true" />
                </button>
              </div>
            </motion.div>
          ) : null}
        </AnimatePresence>,
        document.body,
      )}
    </motion.section>
  );
}

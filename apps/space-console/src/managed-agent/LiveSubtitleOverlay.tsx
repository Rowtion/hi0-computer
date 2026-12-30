import './live-voice-overlays.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n';
import { useLiveAnnouncer } from '../ui';
import {
  computeStreamingRevealDelayMs,
  countCommonPrefixTokens,
  resolveVisibleDualTrackCaptions,
  tokenizeStreamingSubtitle,
} from './live-duplex-timeline';
import {
  resolveSubtitleDisplayPalette,
  type LiveSubtitleStyle,
} from './live-subtitle-style';
import type { LiveVoiceCaption } from './live-voice-preferences';

export interface LiveSubtitleOverlayProps {
  active: boolean;
  style: LiveSubtitleStyle;
  docTheme: 'light' | 'dark';
  wallpaperTone?: 'light' | 'dark';
  backdropOccluded?: boolean;
  userCaption: LiveVoiceCaption | null;
  assistantCaption: LiveVoiceCaption | null;
  fallbackCaption?: LiveVoiceCaption | null;
  topBannerVisible?: boolean;
  hiddenByTopPopover?: boolean;
  orbAnchor?:
    | 'top-left'
    | 'top-center'
    | 'top-right'
    | 'bottom-left'
    | 'bottom-center'
    | 'bottom-right';
  extraBottomOffsetPx?: number;
  companionOpen?: boolean;
  companionSide?: 'left' | 'right';
  usePortal?: boolean;
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return true;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

const SUBTITLE_SENTENCE_BOUNDARY_RE = /[.!?。！？…]["'”’)\]]*$/;
const SUBTITLE_SENTENCE_DEBOUNCE_MS = 350;
const SUBTITLE_SENTENCE_THROTTLE_MS = 800;
const SUBTITLE_FINAL_THROTTLE_MS = 250;

function extractUnannouncedSubtitleDelta(previousText: string, nextText: string): string {
  const prev = previousText.trim();
  const next = nextText.trim();
  if (!next || prev === next) return '';
  if (prev && next.startsWith(prev)) {
    return next.slice(prev.length).trim();
  }
  return next;
}

function sanitizeSpokenSubtitleText(raw: string): string {
  return raw
    .replace(/`([^`]+)`/g, '$1')
    .replace(/`/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface SubtitleScrollViewport {
  readonly scrollHeight: number;
  readonly clientHeight: number;
  scrollTop: number;
  scrollTo?: (options: ScrollToOptions) => void;
}

export function resolveSubtitleLineHeightPx(
  lineEl: HTMLElement | null,
  fontSizePx: number,
  getComputedStyleFn?: (el: Element) => { lineHeight: string },
): number {
  const fallback = fontSizePx * 1.42;
  const computeStyle =
    getComputedStyleFn ??
    (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle
      : undefined);
  if (!lineEl || !computeStyle) {
    return fallback;
  }
  const rawLineH = Number.parseFloat(computeStyle(lineEl).lineHeight);
  return Number.isFinite(rawLineH) && rawLineH > 0 ? rawLineH : fallback;
}

export function syncSubtitleViewportScroll(
  vp: SubtitleScrollViewport,
  options: {
    windowBelow: boolean;
    isBrowserMotion: boolean;
    lineHeightPx: number;
    fontSizePx: number;
    lastScrollTarget: number;
    setScrolledTopMask: (scrolled: boolean) => void;
  },
): number {
  const maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
  if (maxScroll <= 2) {
    if (vp.scrollTop !== 0) vp.scrollTop = 0;
    options.setScrolledTopMask(false);
    return 0;
  }
  options.setScrolledTopMask(true);
  let targetTop = maxScroll;
  if (options.windowBelow) {
    const lineH =
      Number.isFinite(options.lineHeightPx) && options.lineHeightPx > 0
        ? options.lineHeightPx
        : options.fontSizePx * 1.42;
    const snapped = Math.round(maxScroll / lineH) * lineH;
    if (snapped > 0) {
      targetTop = Math.min(maxScroll, snapped);
    }
    if (Math.abs(vp.scrollTop - targetTop) > 0.5) {
      vp.scrollTop = targetTop;
    }
    return targetTop;
  }
  if (Math.abs(options.lastScrollTarget - targetTop) <= 1) {
    return options.lastScrollTarget;
  }
  if (typeof vp.scrollTo === 'function' && options.isBrowserMotion) {
    vp.scrollTo({ top: targetTop, behavior: 'smooth' });
  } else {
    vp.scrollTop = targetTop;
  }
  return targetTop;
}

export function LiveSubtitleOverlay({
  active,
  style,
  docTheme,
  wallpaperTone,
  backdropOccluded = false,
  userCaption,
  assistantCaption,
  fallbackCaption = null,
  topBannerVisible = false,
  hiddenByTopPopover = false,
  orbAnchor = 'bottom-center',
  extraBottomOffsetPx = 0,
  companionOpen = false,
  companionSide = 'right',
  usePortal = true,
}: LiveSubtitleOverlayProps) {
  const { t } = useI18n();
  const { announce } = useLiveAnnouncer();

  const tracks = resolveVisibleDualTrackCaptions({
    userCaption,
    assistantCaption,
    fallbackCaption,
  });

  // Pure Skydive AI-only screen subtitles: never echo the user's own spoken ASR text on screen
  // (vocal waveform on the Spirit Orb handles user mic feedback; `transcript.input` stays internal for barge-in & archiving).
  const aiTrack = active && style.visible ? tracks.assistantTrack : null;
  const displayText = aiTrack?.text?.trim() ? sanitizeSpokenSubtitleText(aiTrack.text) : '';
  const isFinal = Boolean(aiTrack?.final);

  const tokens = useMemo(() => tokenizeStreamingSubtitle(displayText), [displayText]);
  const isBrowserMotion = typeof window !== 'undefined' && !prefersReducedMotion();

  const prevTokensRef = useRef<string[]>([]);
  const targetTokensRef = useRef<string[]>([]);
  const isFinalRef = useRef(false);
  const epochRef = useRef(0);
  const revealedRef = useRef(0);
  const lastStepAtRef = useRef(0);
  const rafIdRef = useRef(0);
  const lastAnnouncedSubtitleRef = useRef('');
  const subtitleDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const lineRef = useRef<HTMLParagraphElement | null>(null);
  const [scrolledTopMask, setScrolledTopMask] = useState(false);
  const [revealState, setRevealState] = useState<{
    epoch: number;
    count: number;
    tokens: readonly string[];
  }>({
    epoch: 0,
    count: 0,
    tokens: [],
  });

  useEffect(() => {
    return () => {
      if (rafIdRef.current) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = 0;
      }
      if (subtitleDebounceRef.current !== null) {
        clearTimeout(subtitleDebounceRef.current);
        subtitleDebounceRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (subtitleDebounceRef.current !== null) {
      clearTimeout(subtitleDebounceRef.current);
      subtitleDebounceRef.current = null;
    }

    const normalized = displayText.trim();
    if (!normalized) {
      lastAnnouncedSubtitleRef.current = '';
      return;
    }

    if (isFinal) {
      const flushFinal = () => {
        const delta = extractUnannouncedSubtitleDelta(lastAnnouncedSubtitleRef.current, normalized);
        if (!delta) return;
        const accepted = announce(delta, {
          politeness: 'polite',
          dedupeKey: 'live-subtitle:final',
          throttleMs: SUBTITLE_FINAL_THROTTLE_MS,
        });
        if (accepted !== false) {
          lastAnnouncedSubtitleRef.current = normalized;
        } else {
          subtitleDebounceRef.current = setTimeout(() => {
            subtitleDebounceRef.current = null;
            flushFinal();
          }, SUBTITLE_FINAL_THROTTLE_MS + 10);
        }
      };
      flushFinal();
      return;
    }

    if (!SUBTITLE_SENTENCE_BOUNDARY_RE.test(normalized)) {
      return;
    }

    const delta = extractUnannouncedSubtitleDelta(lastAnnouncedSubtitleRef.current, normalized);
    if (!delta) {
      return;
    }

    const scheduleSentenceFlush = (delayMs: number) => {
      subtitleDebounceRef.current = setTimeout(() => {
        subtitleDebounceRef.current = null;
        const pendingDelta = extractUnannouncedSubtitleDelta(
          lastAnnouncedSubtitleRef.current,
          normalized,
        );
        if (!pendingDelta) return;
        const accepted = announce(pendingDelta, {
          politeness: 'polite',
          dedupeKey: 'live-subtitle:sentence',
          throttleMs: SUBTITLE_SENTENCE_THROTTLE_MS,
        });
        if (accepted !== false) {
          lastAnnouncedSubtitleRef.current = normalized;
        } else {
          scheduleSentenceFlush(SUBTITLE_SENTENCE_THROTTLE_MS);
        }
      }, delayMs);
    };
    scheduleSentenceFlush(SUBTITLE_SENTENCE_DEBOUNCE_MS);
  }, [announce, displayText, isFinal]);

  useEffect(() => {
    targetTokensRef.current = tokens;
    isFinalRef.current = isFinal;

    if (!displayText || !isBrowserMotion) {
      if (rafIdRef.current) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = 0;
      }
      prevTokensRef.current = tokens;
      revealedRef.current = tokens.length;
      lastStepAtRef.current = 0;
      if (!displayText) {
        epochRef.current += 1;
        setRevealState({ epoch: epochRef.current, count: 0, tokens: [] });
      } else {
        setRevealState({ epoch: epochRef.current, count: tokens.length, tokens });
      }
      return;
    }

    const prevTokens = prevTokensRef.current;
    const commonPrefix = countCommonPrefixTokens(prevTokens, tokens);
    const isContinuation =
      prevTokens.length > 0 &&
      (commonPrefix === prevTokens.length ||
        (commonPrefix >= 2 && commonPrefix >= Math.floor(prevTokens.length * 0.45)));

    // Defensive full-duplex guard: if a finalized transcript arrives whose tokens are already a
    // suffix/subset of the currently displayed utterance (e.g. minor punctuation/prefix trim),
    // show it settled immediately instead of replaying the entire typewriter reveal a second time.
    const isFinalRedundantReplay =
      !isContinuation &&
      isFinal &&
      prevTokens.length > 0 &&
      tokens.length > 0 &&
      prevTokens.join('').includes(tokens.join(''));

    let startCount: number;
    if (isContinuation) {
      startCount = Math.min(revealedRef.current, commonPrefix);
    } else if (isFinalRedundantReplay) {
      startCount = tokens.length;
    } else {
      epochRef.current += 1;
      startCount = 0;
      // Reset phase clock ONLY on a brand-new sentence so chunk appends never stutter!
      lastStepAtRef.current = 0;
    }

    prevTokensRef.current = tokens;
    revealedRef.current = startCount;
    const currentEpoch = epochRef.current;
    setRevealState({ epoch: currentEpoch, count: startCount, tokens });

    if (startCount >= tokens.length) {
      return;
    }

    // Keep ONE continuous phase-locked rAF loop running across streaming chunks instead of
    // cancelling and restarting on every WebSocket delta.
    if (rafIdRef.current) {
      return;
    }

    const tick = (now: number) => {
      rafIdRef.current = 0;
      const liveTokens = targetTokensRef.current;
      const liveEpoch = epochRef.current;
      const backlog = liveTokens.length - revealedRef.current;
      if (backlog <= 0) {
        return;
      }

      const nextToken = liveTokens[revealedRef.current];
      const intervalMs = computeStreamingRevealDelayMs(backlog, isFinalRef.current, nextToken);
      const lastAt = lastStepAtRef.current;
      const shouldStep = lastAt === 0 || now - lastAt >= intervalMs;

      if (shouldStep) {
        // Strictly 1 token per beat so characters never jump in pairs after an upstream chunk pause
        lastStepAtRef.current =
          lastAt === 0 || now - lastAt > intervalMs * 1.8 ? now : lastAt + intervalMs;
        const nextCount = Math.min(liveTokens.length, revealedRef.current + 1);
        revealedRef.current = nextCount;
        setRevealState({ epoch: liveEpoch, count: nextCount, tokens: liveTokens });
        if (nextCount >= liveTokens.length) {
          return;
        }
      }

      rafIdRef.current = window.requestAnimationFrame(tick);
    };

    rafIdRef.current = window.requestAnimationFrame(tick);
  }, [displayText, isFinal, isBrowserMotion, tokens]);

  const prefixMatch = countCommonPrefixTokens(revealState.tokens, tokens);
  const isSameSentence =
    revealState.tokens.length > 0 &&
    (prefixMatch === revealState.tokens.length ||
      (prefixMatch >= 2 && prefixMatch >= Math.floor(revealState.tokens.length * 0.45)));
  const renderVisibleCount = isSameSentence ? Math.min(revealState.count, prefixMatch) : 0;
  const renderEpoch = isSameSentence ? revealState.epoch : revealState.epoch + 1;

  const windowBelow = Boolean(backdropOccluded);
  const hasSubtitleDom = Boolean(aiTrack && displayText);
  const isSubtitleEmpty = !displayText || (isBrowserMotion && renderVisibleCount === 0);
  const lastScrollTargetRef = useRef<number>(0);
  const cachedLineHeightRef = useRef<number>(style.fontSizePx * 1.42);
  const prevRenderEpochRef = useRef<number>(renderEpoch);
  const scrollSyncStateRef = useRef({
    windowBelow,
    isBrowserMotion,
    fontSizePx: style.fontSizePx,
    isSubtitleEmpty,
    scrolledTopMask,
  });
  scrollSyncStateRef.current = {
    windowBelow,
    isBrowserMotion,
    fontSizePx: style.fontSizePx,
    isSubtitleEmpty,
    scrolledTopMask,
  };

  const syncScrollFromDom = useCallback(() => {
    const vp = viewportRef.current;
    const state = scrollSyncStateRef.current;
    if (!vp || state.isSubtitleEmpty) return;
    if (!state.windowBelow && !state.scrolledTopMask) {
      const maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
      if (maxScroll <= 2) {
        if (vp.scrollTop !== 0) vp.scrollTop = 0;
        lastScrollTargetRef.current = 0;
        return;
      }
      // On empty desktop, the viewport starts as `overflow: visible` until `data-scrolled="true"`
      // commits. Flip the mask first so the follow-up effect scrolls a real scroll container.
      setScrolledTopMask(true);
      return;
    }
    lastScrollTargetRef.current = syncSubtitleViewportScroll(vp, {
      windowBelow: state.windowBelow,
      isBrowserMotion: state.isBrowserMotion,
      lineHeightPx: cachedLineHeightRef.current,
      fontSizePx: state.fontSizePx,
      lastScrollTarget: lastScrollTargetRef.current,
      setScrolledTopMask,
    });
  }, []);

  // Once `data-scrolled="true"` commits (switching empty-desktop viewport from `overflow: visible`
  // to `overflow: hidden`), perform the initial scroll sync on the now-scrollable container.
  useEffect(() => {
    if (!scrolledTopMask || !hasSubtitleDom) return;
    syncScrollFromDom();
  }, [scrolledTopMask, hasSubtitleDom, syncScrollFromDom]);

  // Reset scroll state when the subtitle clears, resets to 0 visible tokens, or starts a new turn.
  useEffect(() => {
    const epochAdvanced = renderEpoch > prevRenderEpochRef.current;
    prevRenderEpochRef.current = renderEpoch;
    if (!isSubtitleEmpty && !epochAdvanced) {
      return;
    }
    const vp = viewportRef.current;
    if (vp) {
      vp.scrollTop = 0;
    }
    lastScrollTargetRef.current = 0;
    if (epochAdvanced && !isSubtitleEmpty && !isBrowserMotion) {
      syncScrollFromDom();
      return;
    }
    setScrolledTopMask(false);
  }, [isSubtitleEmpty, isBrowserMotion, renderEpoch, syncScrollFromDom]);

  // Cache resolved pixel line-height and re-sync scroll only when the subtitle DOM mounts or
  // layout/typography mode changes (never per streaming token).
  useEffect(() => {
    if (!hasSubtitleDom) {
      cachedLineHeightRef.current = style.fontSizePx * 1.42;
      return;
    }
    cachedLineHeightRef.current = resolveSubtitleLineHeightPx(
      lineRef.current,
      style.fontSizePx,
    );
    syncScrollFromDom();
  }, [
    hasSubtitleDom,
    style.fontSizePx,
    windowBelow,
    companionOpen,
    isBrowserMotion,
    syncScrollFromDom,
  ]);

  // Roll the subtitle viewport upward line-by-line (3 lines on empty desktop, strictly capped to
  // 2 exact whole lines when a window sits below) using ResizeObserver so scroll synchronization
  // runs after browser layout only when line wrapping or viewport dimensions change.
  useEffect(() => {
    if (!hasSubtitleDom || typeof ResizeObserver !== 'function') {
      return;
    }
    const vp = viewportRef.current;
    const lineEl = lineRef.current;
    if (!vp && !lineEl) {
      return;
    }
    const observer = new ResizeObserver(() => {
      syncScrollFromDom();
    });
    if (lineEl) {
      observer.observe(lineEl);
    }
    if (vp) {
      observer.observe(vp);
    }
    return () => {
      observer.disconnect();
    };
  }, [hasSubtitleDom, syncScrollFromDom]);

  if (!aiTrack || !displayText) {
    return null;
  }

  // One unified borderless floating cinema subtitle style everywhere: never morph into a dark
  // box, shrink font size, or jump placement when a browser or desktop window opens/closes,
  // while still matching ink polarity to `docTheme` whenever a window/modal sits behind the strip
  // (preventing black-on-dark ink when a dark window opens over a bright-sky wallpaper).
  const effectiveSurfaceTone: 'light' | 'dark' = windowBelow
    ? docTheme
    : (wallpaperTone ?? docTheme);
  const palette = resolveSubtitleDisplayPalette(style, docTheme, {
    wallpaperTone: effectiveSurfaceTone,
    backdropOccluded: false,
  });

  const effectivePlacement: 'top' | 'bottom' = style.placement;
  const effectiveFontSizePx = style.fontSizePx;

  const topOffsetPx =
    effectivePlacement === 'top'
      ? orbAnchor === 'top-center'
        ? 132
        : topBannerVisible
          ? 56
          : windowBelow
            ? 10
            : 18
      : undefined;

  const bottomOffsetPx =
    effectivePlacement === 'bottom'
      ? (orbAnchor === 'bottom-center' ? 116 : 34) + Math.max(0, extraBottomOffsetPx)
      : undefined;

  const visibleTokens = isBrowserMotion ? tokens.slice(0, renderVisibleCount) : tokens;

  const overlayNode = (
    <div
      className="hi0-live-subtitles"
      data-placement={effectivePlacement}
      data-window-below={windowBelow ? 'true' : undefined}
      data-top-banner={topBannerVisible ? 'true' : undefined}
      data-hidden-by-popover={hiddenByTopPopover ? 'true' : undefined}
      data-companion-open={companionOpen ? 'true' : undefined}
      data-companion-side={companionSide}
      data-tone={palette.scrimTone !== 'none' ? palette.scrimTone : effectiveSurfaceTone}
      data-scrim={palette.scrimTone}
      data-custom-color={style.color !== 'auto' ? 'true' : undefined}
      role="region"
      aria-label={t('managed.subtitles.regionAria')}
      aria-hidden={hiddenByTopPopover ? true : undefined}
      style={{
        ...(topOffsetPx !== undefined ? { top: `${topOffsetPx}px` } : {}),
        ...(bottomOffsetPx !== undefined ? { bottom: `${bottomOffsetPx}px` } : {}),
      }}
    >
      <div
        ref={viewportRef}
        className="hi0-live-subtitles__viewport"
        data-scrolled={scrolledTopMask ? 'true' : undefined}
        style={{ fontSize: `${effectiveFontSizePx}px` }}
      >
        <p
          ref={lineRef}
          className="hi0-live-subtitles__line hi0-live-subtitles__line--primary"
          data-speaker={aiTrack.speaker}
          data-final={aiTrack.final ? 'true' : undefined}
          style={{
            fontSize: `${effectiveFontSizePx}px`,
            color: palette.primaryColor,
            textShadow: palette.textShadow,
          }}
        >
          {isBrowserMotion
            ? visibleTokens.map((tok, idx) => (
                <span
                  key={`${renderEpoch}:${idx}`}
                  className="hi0-live-subtitles__token hi0-live-subtitles__token--enter"
                >
                  {tok}
                </span>
              ))
            : displayText}
        </p>
      </div>
    </div>
  );

  if (usePortal && typeof document !== 'undefined' && document.body) {
    return createPortal(overlayNode, document.body);
  }
  return overlayNode;
}

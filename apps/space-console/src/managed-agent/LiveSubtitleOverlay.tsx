import './live-voice-overlays.css';
import { useEffect, useMemo, useRef, useState } from 'react';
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
  orbAnchor?:
    | 'top-left'
    | 'top-center'
    | 'top-right'
    | 'bottom-left'
    | 'bottom-center'
    | 'bottom-right';
  extraBottomOffsetPx?: number;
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
  orbAnchor = 'bottom-center',
  extraBottomOffsetPx = 0,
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
  const displayText = aiTrack?.text?.trim() ? aiTrack.text : '';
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
  const scrollRafIdRef = useRef(0);
  const lastScrollMaxRef = useRef(0);
  const lastAnnouncedSubtitleRef = useRef('');
  const subtitleDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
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
      if (scrollRafIdRef.current) {
        window.cancelAnimationFrame(scrollRafIdRef.current);
        scrollRafIdRef.current = 0;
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

    let startCount: number;
    if (isContinuation) {
      startCount = Math.min(revealedRef.current, commonPrefix);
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

  // Roll the 3-line subtitle viewport upward line-by-line as long utterances wrap,
  // coalesced into a single animation-frame pass to avoid per-token layout thrashing.
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    if (!displayText || renderVisibleCount === 0) {
      if (scrollRafIdRef.current) {
        window.cancelAnimationFrame(scrollRafIdRef.current);
        scrollRafIdRef.current = 0;
      }
      vp.scrollTop = 0;
      lastScrollMaxRef.current = 0;
      setScrolledTopMask(false);
      return;
    }
    if (
      scrollRafIdRef.current !== 0 ||
      typeof window === 'undefined' ||
      typeof window.requestAnimationFrame !== 'function'
    ) {
      return;
    }
    scrollRafIdRef.current = window.requestAnimationFrame(() => {
      scrollRafIdRef.current = 0;
      const currentVp = viewportRef.current;
      if (!currentVp) return;
      const maxScroll = Math.max(0, currentVp.scrollHeight - currentVp.clientHeight);
      if (maxScroll <= 2) {
        if (currentVp.scrollTop !== 0) currentVp.scrollTop = 0;
        lastScrollMaxRef.current = 0;
        setScrolledTopMask(false);
        return;
      }
      setScrolledTopMask(true);
      if (
        Math.abs(currentVp.scrollTop - maxScroll) <= 1 &&
        lastScrollMaxRef.current === maxScroll
      ) {
        return;
      }
      lastScrollMaxRef.current = maxScroll;
      currentVp.scrollTop = maxScroll;
    });
  }, [displayText, renderVisibleCount, renderEpoch]);

  if (!aiTrack || !displayText) {
    return null;
  }

  const palette = resolveSubtitleDisplayPalette(style, docTheme, {
    wallpaperTone,
    backdropOccluded,
  });

  const topOccludedCompact =
    backdropOccluded &&
    style.placement === 'top' &&
    !topBannerVisible &&
    orbAnchor !== 'top-center';

  const effectiveFontSizePx = topOccludedCompact
    ? Math.min(style.fontSizePx, 20)
    : style.fontSizePx;

  const topOffsetPx =
    style.placement === 'top'
      ? orbAnchor === 'top-center'
        ? 132
        : topBannerVisible
          ? 70
          : topOccludedCompact
            ? 16
            : 54
      : undefined;

  const bottomOffsetPx =
    style.placement === 'bottom'
      ? (orbAnchor === 'bottom-center' ? 98 : 34) + Math.max(0, extraBottomOffsetPx)
      : undefined;

  const visibleTokens = isBrowserMotion ? tokens.slice(0, renderVisibleCount) : tokens;

  const overlayNode = (
    <>
      {palette.scrimTone !== 'none' ? (
        <div
          className="hi0-live-subtitles__scrim"
          data-placement={style.placement}
          data-tone={palette.scrimTone}
          aria-hidden="true"
        />
      ) : null}
      <div
        className="hi0-live-subtitles"
        data-placement={style.placement}
        data-occluded={topOccludedCompact ? 'true' : undefined}
        data-scrim={palette.scrimTone}
        data-custom-color={style.color !== 'auto' ? 'true' : undefined}
        role="region"
        aria-label={t('managed.subtitles.regionAria')}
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
    </>
  );

  if (usePortal && typeof document !== 'undefined' && document.body) {
    return createPortal(overlayNode, document.body);
  }
  return overlayNode;
}

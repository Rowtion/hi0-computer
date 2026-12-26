import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Pause, Play, X } from 'lucide-react';
import { Badge, ChromeButton, Dialog, DialogContent, IconButton, useRovingList } from '../ui';
import { useI18n } from '../i18n';
import { formatClockTime } from '../native-apps/activity-helpers';
import type { SessionReplayFrame } from './session-export';

interface StepReplayModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionTitle: string;
  frames: readonly SessionReplayFrame[];
  initialIndex?: number;
}

export function StepReplayModal({
  open,
  onOpenChange,
  sessionTitle,
  frames,
  initialIndex = 0,
}: StepReplayModalProps) {
  const { t } = useI18n();
  const [playing, setPlaying] = useState(false);
  const filmstripRef = useRef<HTMLDivElement | null>(null);
  const clampedInitial = Math.max(0, Math.min(initialIndex, Math.max(0, frames.length - 1)));

  const focusThumb = useCallback((index: number) => {
    const thumb = filmstripRef.current?.querySelector<HTMLButtonElement>(
      `[data-frame-index="${index}"]`,
    );
    thumb?.focus({ preventScroll: true });
  }, []);

  const {
    activeIndex: safeIndex,
    setActiveIndex,
    getOptionId,
    getTabIndex,
    handleKeyDown: handleFilmstripKeyDown,
  } = useRovingList({
    count: frames.length,
    open,
    initialIndex: clampedInitial,
    loop: false,
    orientation: 'horizontal',
    onActiveIndexChange: (nextIndex) => {
      setPlaying(false);
      focusThumb(nextIndex);
    },
  });

  useEffect(() => {
    setPlaying(false);
  }, [open, initialIndex, frames.length]);

  const current = frames[safeIndex] ?? null;

  const stepPrev = useCallback(() => {
    setPlaying(false);
    setActiveIndex((prev) => Math.max(0, prev - 1));
  }, []);

  const stepNext = useCallback(() => {
    setPlaying(false);
    setActiveIndex((prev) => Math.min(Math.max(0, frames.length - 1), prev + 1));
  }, [frames.length]);

  const togglePlay = useCallback(() => {
    if (frames.length <= 1) return;
    setPlaying((prev) => {
      if (!prev && safeIndex >= frames.length - 1) {
        setActiveIndex(0);
      }
      return !prev;
    });
  }, [frames.length, safeIndex]);

  useEffect(() => {
    if (!open || !playing || frames.length <= 1) return;
    const timer = window.setInterval(() => {
      setActiveIndex((prev) => {
        if (prev >= frames.length - 1) {
          setPlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, 1200);
    return () => window.clearInterval(timer);
  }, [open, playing, frames.length]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || ev.metaKey || ev.ctrlKey || ev.altKey) return;
      if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        stepPrev();
      } else if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        stepNext();
      } else if (ev.key === ' ') {
        const tag = (ev.target as HTMLElement | null)?.tagName;
        if (tag === 'BUTTON' || tag === 'INPUT') return;
        ev.preventDefault();
        togglePlay();
      } else if (ev.key === 'Home') {
        ev.preventDefault();
        setPlaying(false);
        setActiveIndex(0);
      } else if (ev.key === 'End') {
        ev.preventDefault();
        setPlaying(false);
        setActiveIndex(Math.max(0, frames.length - 1));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, frames.length, stepPrev, stepNext, togglePlay]);

  useEffect(() => {
    if (!open || !filmstripRef.current) return;
    const activeThumb = filmstripRef.current.querySelector<HTMLButtonElement>(
      `[data-frame-index="${safeIndex}"]`,
    );
    activeThumb?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
  }, [open, safeIndex]);

  const statusTone = useMemo(() => {
    if (!current) return 'neutral' as const;
    if (current.trace.status === 'running') return 'info' as const;
    if (current.trace.status === 'failed' || current.trace.isError) return 'danger' as const;
    return 'success' as const;
  }, [current]);

  if (!current) return null;

  const capturedClock = formatClockTime(current.screenshot.capturedAt, true);
  const durationMs =
    current.trace.endedAt && current.trace.endedAt >= current.trace.startedAt
      ? Math.round(current.trace.endedAt - current.trace.startedAt)
      : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={`${t('activity.managed.replayTitle')} — ${sessionTitle}`}
        hideHeader
        className="hi0-msess-replay__dialog"
        overlayClassName="hi0-msess-replay__overlay"
      >
        <div className="hi0-msess-replay">
        <header className="hi0-msess-replay__header">
          <div className="hi0-msess-replay__heading">
            <span className="hi0-msess-replay__title">{t('activity.managed.replayTitle')}</span>
            <span className="hi0-msess-replay__subtitle">{sessionTitle}</span>
          </div>
          <div className="hi0-msess-replay__head-right">
            <span className="hi0-msess-replay__counter tabular-nums">
              {t('activity.managed.replayFrameCounter', {
                current: safeIndex + 1,
                total: frames.length,
              })}
            </span>
            <IconButton
              size="sm"
              variant="ghost"
              aria-label={t('activity.managed.replayCloseAria')}
              onClick={() => onOpenChange(false)}
            >
              <X size={15} aria-hidden="true" />
            </IconButton>
          </div>
        </header>

        <div className="hi0-msess-replay__stage">
          <img
            src={current.imageUrl}
            alt={`${current.parsed.actionLabel} (${safeIndex + 1}/${frames.length})`}
            className="hi0-msess-replay__img"
          />
        </div>

        <div className="hi0-msess-replay__meta-bar">
          <Badge size="sm" tone={statusTone}>
            {current.trace.status === 'failed' || current.trace.isError
              ? t('managed.status.error')
              : current.trace.status === 'running'
                ? t('managed.status.running')
                : t('managed.status.completed')}
          </Badge>
          <span className="hi0-msess-replay__action">{current.parsed.actionLabel}</span>
          {current.parsed.summary ? (
            <span className="hi0-msess-replay__summary">{current.parsed.summary}</span>
          ) : null}
          <span className="hi0-msess-replay__timing tabular-nums">
            {durationMs !== null
              ? durationMs < 1000
                ? `${durationMs} ms`
                : `${(durationMs / 1000).toFixed(1)} s`
              : null}
            {capturedClock ? ` · ${capturedClock}` : ''}
          </span>
        </div>

        <div className="hi0-msess-replay__controls">
          <div className="hi0-msess-replay__buttons">
            <IconButton
              size="sm"
              variant="secondary"
              disabled={safeIndex <= 0}
              aria-label={t('activity.managed.replayPrevAria')}
              onClick={stepPrev}
            >
              <ChevronLeft size={14} aria-hidden="true" />
            </IconButton>
            <IconButton
              size="sm"
              variant="primary"
              disabled={frames.length <= 1}
              aria-label={
                playing
                  ? t('activity.managed.replayPauseAria')
                  : t('activity.managed.replayPlayAria')
              }
              onClick={togglePlay}
            >
              {playing ? (
                <Pause size={13} aria-hidden="true" />
              ) : (
                <Play size={13} aria-hidden="true" />
              )}
            </IconButton>
            <IconButton
              size="sm"
              variant="secondary"
              disabled={safeIndex >= frames.length - 1}
              aria-label={t('activity.managed.replayNextAria')}
              onClick={stepNext}
            >
              <ChevronRight size={14} aria-hidden="true" />
            </IconButton>
          </div>

          <div
            role="slider"
            tabIndex={frames.length > 1 ? 0 : -1}
            aria-label={t('activity.managed.replayScrubberAria')}
            aria-valuemin={1}
            aria-valuemax={Math.max(1, frames.length)}
            aria-valuenow={safeIndex + 1}
            aria-disabled={frames.length <= 1 ? 'true' : undefined}
            className="hi0-msess-replay__scrubber-track"
            onClick={(ev) => {
              if (frames.length <= 1) return;
              const rect = ev.currentTarget.getBoundingClientRect();
              if (rect.width <= 0) return;
              const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
              setPlaying(false);
              setActiveIndex(Math.round(ratio * (frames.length - 1)));
            }}
          >
            <div
              className="hi0-msess-replay__scrubber-fill"
              style={{
                width:
                  frames.length > 1
                    ? `${(safeIndex / (frames.length - 1)) * 100}%`
                    : '100%',
              }}
            />
            <span
              className="hi0-msess-replay__scrubber-knob"
              style={{
                left:
                  frames.length > 1
                    ? `${(safeIndex / (frames.length - 1)) * 100}%`
                    : '100%',
              }}
            />
          </div>
        </div>

        <div
          ref={filmstripRef}
          className="hi0-msess-replay__filmstrip"
          role="listbox"
          aria-orientation="horizontal"
          aria-label={t('activity.managed.replayFilmstripAria')}
          onKeyDown={(ev) => {
            if (handleFilmstripKeyDown(ev)) {
              ev.stopPropagation();
            }
          }}
        >
          {frames.map((frame, idx) => {
            const selected = idx === safeIndex;
            const stepLabel = t('activity.managed.replayThumbAria', {
              step: frame.frameIndex + 1,
              action: frame.parsed.actionLabel,
            });
            return (
              <ChromeButton
                key={frame.key}
                id={getOptionId(idx)}
                role="option"
                tabIndex={getTabIndex(idx)}
                aria-selected={selected}
                aria-label={stepLabel}
                data-frame-index={idx}
                data-active={selected ? 'true' : 'false'}
                className="hi0-msess-replay__thumb"
                title={stepLabel}
                onClick={() => {
                  setPlaying(false);
                  setActiveIndex(idx);
                }}
              >
                <img src={frame.imageUrl} alt="" loading="lazy" />
                <span className="hi0-msess-replay__thumb-idx tabular-nums" aria-hidden="true">
                  {frame.frameIndex + 1}
                </span>
              </ChromeButton>
            );
          })}
        </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

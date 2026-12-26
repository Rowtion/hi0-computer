import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Pause, Play, X } from 'lucide-react';
import {
  Badge,
  ChromeButton,
  Dialog,
  DialogContent,
  IconButton,
  useLiveAnnouncer,
  useMilestoneAnnouncer,
} from '../ui';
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
  const { announce } = useLiveAnnouncer();
  const milestones = useMilestoneAnnouncer();
  const [activeIndex, setActiveIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const filmstripRef = useRef<HTMLDivElement | null>(null);
  const activeIndexRef = useRef(0);

  useEffect(() => {
    if (open) {
      const clamped = Math.max(0, Math.min(initialIndex, Math.max(0, frames.length - 1)));
      setActiveIndex(clamped);
      activeIndexRef.current = clamped;
      setPlaying(false);
      milestones.reset();
    } else {
      setPlaying(false);
      milestones.reset();
    }
  }, [open, initialIndex, frames.length, milestones]);

  const safeIndex = Math.max(0, Math.min(activeIndex, Math.max(0, frames.length - 1)));
  activeIndexRef.current = safeIndex;
  const current = frames[safeIndex] ?? null;

  const announceManualFrame = useCallback(
    (nextIndex: number) => {
      const frame = frames[nextIndex];
      if (!frame) return;
      const statusLabel =
        frame.trace.status === 'failed' || frame.trace.isError
          ? t('managed.status.error')
          : frame.trace.status === 'running'
            ? t('managed.status.running')
            : t('managed.status.completed');
      milestones.announceTransition(
        `frame:${nextIndex}`,
        t('activity.managed.replayFrameAnnouncement', {
          current: nextIndex + 1,
          total: frames.length,
          status: statusLabel,
          action: frame.parsed.actionLabel,
        }),
        {
          group: 'replay-frame',
          politeness: 'polite',
          dedupeKey: 'replay:frame',
          debounceMs: 180,
        },
      );
    },
    [frames, milestones, t],
  );

  const stepToFrame = useCallback(
    (targetIndex: number) => {
      if (frames.length === 0) return;
      const clamped = Math.max(0, Math.min(frames.length - 1, targetIndex));
      setPlaying(false);
      setActiveIndex(clamped);
      activeIndexRef.current = clamped;
      announceManualFrame(clamped);
    },
    [announceManualFrame, frames.length],
  );

  const stepPrev = useCallback(() => {
    stepToFrame(activeIndexRef.current - 1);
  }, [stepToFrame]);

  const stepNext = useCallback(() => {
    stepToFrame(activeIndexRef.current + 1);
  }, [stepToFrame]);

  const togglePlay = useCallback(() => {
    if (frames.length <= 1) return;
    const nextPlaying = !playing;
    if (nextPlaying && safeIndex >= frames.length - 1) {
      setActiveIndex(0);
      activeIndexRef.current = 0;
    }
    setPlaying(nextPlaying);
    milestones.reset('replay-frame');
    announce(
      nextPlaying ? t('activity.managed.replayStarted') : t('activity.managed.replayPaused'),
      { politeness: 'polite', dedupeKey: 'replay:playback' },
    );
  }, [announce, frames.length, milestones, playing, safeIndex, t]);

  useEffect(() => {
    if (!open || !playing || frames.length <= 1) return;
    const timer = window.setInterval(() => {
      if (activeIndexRef.current >= frames.length - 1) {
        setPlaying(false);
        announce(t('activity.managed.replayEnded'), {
          politeness: 'polite',
          dedupeKey: 'replay:playback',
        });
        return;
      }
      const next = activeIndexRef.current + 1;
      activeIndexRef.current = next;
      setActiveIndex(next);
    }, 1200);
    return () => window.clearInterval(timer);
  }, [announce, open, playing, frames.length, t]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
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
        stepToFrame(0);
      } else if (ev.key === 'End') {
        ev.preventDefault();
        stepToFrame(Math.max(0, frames.length - 1));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, frames.length, stepPrev, stepNext, stepToFrame, togglePlay]);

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
              stepToFrame(Math.round(ratio * (frames.length - 1)));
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
          aria-label={t('activity.managed.replayScrubberAria')}
        >
          {frames.map((frame) => {
            const selected = frame.frameIndex === safeIndex;
            return (
              <ChromeButton
                key={frame.key}
                role="option"
                aria-selected={selected}
                data-frame-index={frame.frameIndex}
                data-active={selected ? 'true' : 'false'}
                className="hi0-msess-replay__thumb"
                title={`${frame.frameIndex + 1}. ${frame.parsed.actionLabel}`}
                onClick={() => {
                  stepToFrame(frame.frameIndex);
                }}
              >
                <img src={frame.imageUrl} alt="" loading="lazy" />
                <span className="hi0-msess-replay__thumb-idx tabular-nums">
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

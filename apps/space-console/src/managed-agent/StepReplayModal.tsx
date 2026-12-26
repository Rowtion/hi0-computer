import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { ChevronLeft, ChevronRight, ImageOff, Pause, Play, RotateCw, X } from 'lucide-react';
import { Badge, Button, ChromeButton, Dialog, DialogContent, IconButton } from '../ui';
import { OutputThumbnail } from '../components/OutputThumbnail';
import { useI18n } from '../i18n';
import { formatClockTime } from '../native-apps/activity-helpers';
import type { SessionReplayFrame } from './session-export';

type StageImageStatus = 'loading' | 'loaded' | 'error';

export function computeScrubberFrameIndex(
  clientX: number,
  trackLeft: number,
  trackWidth: number,
  frameCount: number,
): number | null {
  if (frameCount <= 1 || trackWidth <= 0) return null;
  const ratio = Math.max(0, Math.min(1, (clientX - trackLeft) / trackWidth));
  return Math.round(ratio * (frameCount - 1));
}

export function buildStageImageUrl(baseUrl: string, retryNonce: number): string {
  if (!baseUrl) return '';
  if (retryNonce <= 0) return baseUrl;
  const separator = baseUrl.includes('?') ? '&' : '?';
  return `${baseUrl}${separator}retry=${retryNonce}`;
}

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
  const [activeIndex, setActiveIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [stageLoad, setStageLoad] = useState<{ key: string; status: StageImageStatus }>({
    key: '',
    status: 'loading',
  });
  const filmstripRef = useRef<HTMLDivElement | null>(null);
  const stageImgRef = useRef<HTMLImageElement | null>(null);
  const dragPointerIdRef = useRef<number | null>(null);

  useEffect(() => {
    if (open) {
      const clamped = Math.max(0, Math.min(initialIndex, Math.max(0, frames.length - 1)));
      setActiveIndex(clamped);
      setPlaying(false);
      setRetryNonce(0);
    } else {
      setPlaying(false);
      setDragging(false);
      dragPointerIdRef.current = null;
    }
  }, [open, initialIndex, frames.length]);

  const safeIndex = Math.max(0, Math.min(activeIndex, Math.max(0, frames.length - 1)));
  const current = frames[safeIndex] ?? null;
  const currentImageUrl = current?.imageUrl ?? '';

  useEffect(() => {
    setRetryNonce(0);
  }, [currentImageUrl]);

  const stageSrc = useMemo(
    () => buildStageImageUrl(currentImageUrl, retryNonce),
    [currentImageUrl, retryNonce],
  );
  const stageKey = `${stageSrc}::${retryNonce}`;
  const stageStatus: StageImageStatus = !stageSrc
    ? 'error'
    : stageLoad.key === stageKey
      ? stageLoad.status
      : 'loading';

  useEffect(() => {
    if (!open || !stageSrc) return;
    const img = stageImgRef.current;
    if (!img || !img.complete) return;
    if (img.naturalWidth > 0) {
      setStageLoad({ key: stageKey, status: 'loaded' });
    } else {
      setStageLoad({ key: stageKey, status: 'error' });
    }
  }, [open, stageKey, stageSrc]);

  const handleRetryStageImage = useCallback(() => {
    setRetryNonce((prev) => prev + 1);
  }, []);

  const seekFromClientX = useCallback(
    (clientX: number, trackEl: HTMLDivElement) => {
      const rect = trackEl.getBoundingClientRect();
      const nextIndex = computeScrubberFrameIndex(clientX, rect.left, rect.width, frames.length);
      if (nextIndex === null) return;
      setPlaying(false);
      setActiveIndex(nextIndex);
    },
    [frames.length],
  );

  const handleScrubberPointerDown = useCallback(
    (ev: ReactPointerEvent<HTMLDivElement>) => {
      if (frames.length <= 1) return;
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      ev.preventDefault();
      dragPointerIdRef.current = ev.pointerId;
      setDragging(true);
      try {
        ev.currentTarget.setPointerCapture?.(ev.pointerId);
      } catch {
        // Ignore synthetic events where pointer capture is unavailable.
      }
      seekFromClientX(ev.clientX, ev.currentTarget);
    },
    [frames.length, seekFromClientX],
  );

  const handleScrubberPointerMove = useCallback(
    (ev: ReactPointerEvent<HTMLDivElement>) => {
      if (dragPointerIdRef.current !== ev.pointerId) return;
      seekFromClientX(ev.clientX, ev.currentTarget);
    },
    [seekFromClientX],
  );

  const handleScrubberPointerEnd = useCallback((ev: ReactPointerEvent<HTMLDivElement>) => {
    if (dragPointerIdRef.current !== ev.pointerId) return;
    dragPointerIdRef.current = null;
    setDragging(false);
    try {
      if (ev.currentTarget.hasPointerCapture?.(ev.pointerId)) {
        ev.currentTarget.releasePointerCapture(ev.pointerId);
      }
    } catch {
      // Ignore synthetic events where pointer capture is unavailable.
    }
  }, []);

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

        <div className="hi0-msess-replay__stage" data-state={stageStatus}>
          {stageStatus === 'error' ? (
            <div className="hi0-msess-replay__stage-error" role="alert">
              <ImageOff size={24} className="hi0-msess-replay__stage-error-icon" aria-hidden="true" />
              <span className="hi0-msess-replay__stage-error-text">
                {t('activity.managed.replayImageLoadFailed')}
              </span>
              <Button size="sm" variant="secondary" onClick={handleRetryStageImage}>
                <RotateCw size={13} aria-hidden="true" />
                <span>{t('activity.managed.replayImageRetry')}</span>
              </Button>
            </div>
          ) : (
            <>
              {stageStatus === 'loading' ? (
                <div
                  className="hi0-msess-replay__stage-placeholder"
                  role="status"
                  aria-live="polite"
                  aria-label={t('activity.managed.replayImageLoading')}
                />
              ) : null}
              <img
                ref={stageImgRef}
                key={stageKey}
                src={stageSrc}
                alt={`${current.parsed.actionLabel} (${safeIndex + 1}/${frames.length})`}
                className="hi0-msess-replay__img"
                data-loaded={stageStatus === 'loaded' ? 'true' : 'false'}
                draggable={false}
                onLoad={() => setStageLoad({ key: stageKey, status: 'loaded' })}
                onError={() => setStageLoad({ key: stageKey, status: 'error' })}
              />
            </>
          )}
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
            data-dragging={dragging ? 'true' : undefined}
            className="hi0-msess-replay__scrubber-track"
            onPointerDown={handleScrubberPointerDown}
            onPointerMove={handleScrubberPointerMove}
            onPointerUp={handleScrubberPointerEnd}
            onPointerCancel={handleScrubberPointerEnd}
            onClick={(ev) => {
              seekFromClientX(ev.clientX, ev.currentTarget);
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
                  setPlaying(false);
                  setActiveIndex(frame.frameIndex);
                }}
              >
                <OutputThumbnail
                  src={frame.imageUrl}
                  name={frame.screenshot.filename}
                  alt=""
                  iconSize={16}
                  loading="lazy"
                />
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

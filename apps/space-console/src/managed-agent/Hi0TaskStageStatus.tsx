import { memo, useEffect, useState } from 'react';
import { Square } from 'lucide-react';
import { useI18n } from '../i18n';
import { Button } from '../ui';
import { resolveLiveTaskPhaseLabel } from './task-stage-phase';
import type {
  ManagedSessionDetail,
  ManagedSessionSummary,
  ManagedStreamingTurnState,
  ManagedTurnHeartbeat,
} from './types';
import './hi0-task-stage-status.css';

export interface Hi0TaskStageStatusProps {
  visible: boolean;
  companionOpen?: boolean;
  companionSide?: 'left' | 'right';
  session: ManagedSessionDetail | ManagedSessionSummary | null;
  streaming: ManagedStreamingTurnState | null;
  heartbeat: ManagedTurnHeartbeat | null;
  onCancel: (sessionId: string) => void;
}

function formatElapsedClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function extractConciseThoughtTail(raw: string): string {
  const cleaned = raw
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= 130) return cleaned;
  return `…${cleaned.slice(-126).trim()}`;
}

/**
 * Calm Material Design 3 Task Execution Card displayed on an active Virtual Task Desktop
 * ONLY while the task is actively running and has not yet opened a visible browser/window/Artifact.
 * Eliminates multi-minute silent dead-wallpaper waits without cluttering finished desktops.
 */
export const Hi0TaskStageStatus = memo(function Hi0TaskStageStatus({
  visible,
  companionOpen = false,
  companionSide = 'right',
  session,
  streaming,
  heartbeat,
  onCancel,
}: Hi0TaskStageStatusProps) {
  const { t } = useI18n();
  const [nowMs, setNowMs] = useState(() => Date.now());

  const isRunning =
    visible &&
    Boolean(session) &&
    (session?.status === 'running' ||
      session?.status === 'waiting_question' ||
      session?.status === 'waiting_human');

  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isRunning]);

  if (!isRunning || !session) return null;

  const startedAt = streaming?.startedAt || session.updatedAt || nowMs;
  const elapsedMs = Math.max(heartbeat?.elapsedMs ?? 0, nowMs - startedAt);
  const phaseLabel = resolveLiveTaskPhaseLabel(
    streaming,
    heartbeat,
    t as unknown as (key: string, params?: Record<string, string | number>) => string,
  );
  const thoughtSnippet = streaming?.thought ? extractConciseThoughtTail(streaming.thought) : '';
  const completedStepsCount = streaming?.tools
    ? streaming.tools.filter((tr) => tr.status === 'completed').length
    : 0;
  const title = session.title?.trim() || t('managed.reopenSessionFallback');

  return (
    <div
      className="hi0-task-stage-host"
      data-task-stage-status="true"
      data-companion-open={companionOpen ? 'true' : undefined}
      data-companion-side={companionSide}
    >
      <section className="hi0-task-stage-card" role="status" aria-live="polite">
        <div className="hi0-task-stage-card__bar" aria-hidden="true">
          <span className="hi0-task-stage-card__bar-fill" />
        </div>

        <div className="hi0-task-stage-card__head">
          <div className="hi0-task-stage-card__title-wrap">
            <span className="hi0-task-stage-card__pulse-dot" aria-hidden="true" />
            <h2 className="hi0-task-stage-card__title">{title}</h2>
          </div>
          <span className="hi0-task-stage-card__clock tabular-nums">
            {formatElapsedClock(elapsedMs)}
          </span>
        </div>

        <p className="hi0-task-stage-card__phase">{phaseLabel}</p>

        {thoughtSnippet ? (
          <p className="hi0-task-stage-card__snippet">{thoughtSnippet}</p>
        ) : null}

        <div className="hi0-task-stage-card__footer">
          <span className="hi0-task-stage-card__meta">
            {completedStepsCount > 0
              ? t('taskStage.stepsCompleted' as never, { count: completedStepsCount })
              : t('taskStage.deliverableAutoOpenHint' as never)}
          </span>
          <Button
            size="sm"
            variant="danger"
            onClick={() => onCancel(session.id)}
          >
            <Square size={11} aria-hidden="true" />
            <span>{t('managed.stopAction')}</span>
          </Button>
        </div>
      </section>
    </div>
  );
});

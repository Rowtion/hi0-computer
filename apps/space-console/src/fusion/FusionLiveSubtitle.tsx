import { Volume2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { Button } from '../ui';

const SUBTITLE_HOLD_MS = 2_000;
const SUBTITLE_FADE_MS = 240;

interface CaptionEntry {
  text: string;
  role: 'assistant' | 'user';
}

interface FusionLiveSubtitleProps {
  assistantText: string | null;
  userText: string | null;
  playbackBlocked: boolean;
  onResumeAudio: () => void;
}

/**
 * Floating streaming voice subtitle pill above/below the corner Spirit Orb.
 * Holds the most recent spoken caption for 2.0s after speech finishes, then fades out smoothly
 * instead of snapping away abruptly, and surfaces a one-click Resume Audio chip when playback
 * is suspended by browser autoplay policy.
 */
export function FusionLiveSubtitle({
  assistantText,
  userText,
  playbackBlocked,
  onResumeAudio,
}: FusionLiveSubtitleProps) {
  const { t } = useI18n();
  const normalizedAssistant = assistantText?.trim() || null;
  const normalizedUser = userText?.trim() || null;

  const incoming: CaptionEntry | null = normalizedAssistant
    ? { text: normalizedAssistant, role: 'assistant' }
    : normalizedUser
      ? { text: normalizedUser, role: 'user' }
      : null;

  const [displayed, setDisplayed] = useState<CaptionEntry | null>(incoming);
  const [phase, setPhase] = useState<'visible' | 'fading'>('visible');
  const displayedRef = useRef<boolean>(Boolean(incoming));
  const holdTimerRef = useRef<number | null>(null);
  const clearTimerRef = useRef<number | null>(null);

  const incomingText = incoming?.text ?? null;
  const incomingRole = incoming?.role ?? null;

  useEffect(() => {
    const clearTimers = () => {
      if (holdTimerRef.current !== null) {
        window.clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
      if (clearTimerRef.current !== null) {
        window.clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
    };

    if (incomingText && incomingRole) {
      clearTimers();
      displayedRef.current = true;
      setDisplayed((prev) =>
        prev && prev.text === incomingText && prev.role === incomingRole
          ? prev
          : { text: incomingText, role: incomingRole },
      );
      setPhase('visible');
      return clearTimers;
    }

    if (!displayedRef.current) {
      return clearTimers;
    }

    clearTimers();
    holdTimerRef.current = window.setTimeout(() => {
      holdTimerRef.current = null;
      setPhase('fading');
      clearTimerRef.current = window.setTimeout(() => {
        clearTimerRef.current = null;
        displayedRef.current = false;
        setDisplayed(null);
        setPhase('visible');
      }, SUBTITLE_FADE_MS);
    }, SUBTITLE_HOLD_MS);

    return clearTimers;
  }, [incomingRole, incomingText]);

  if (!displayed && !playbackBlocked) {
    return null;
  }

  return (
    <div
      className="hi0-fusion-subtitle-wrap"
      data-phase={displayed ? phase : 'visible'}
      data-testid="fusion-live-subtitle-wrap"
    >
      {displayed ? (
        <div
          className="hi0-fusion-subtitle"
          role="status"
          aria-live="polite"
          data-role={displayed.role}
          data-phase={phase}
          data-testid="fusion-live-subtitle"
        >
          {displayed.text}
        </div>
      ) : null}

      {playbackBlocked ? (
        <div className="hi0-fusion-resume-audio">
          <Button
            size="sm"
            variant="primary"
            className="hi0-fusion-resume-audio__btn"
            data-testid="fusion-resume-audio-btn"
            onClick={onResumeAudio}
          >
            <Volume2 size={12} aria-hidden="true" />
            <span>{t('fusion.orb.resumeAudio')}</span>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

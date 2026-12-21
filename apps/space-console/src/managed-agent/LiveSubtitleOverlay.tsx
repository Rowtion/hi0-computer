import React from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n';
import {
  resolveSubtitleDisplayPalette,
  type LiveSubtitleStyle,
} from './live-subtitle-style';
import {
  resolveVisibleDualTrackCaptions,
  type LiveVoiceCaption,
} from './useLiveDuplexVoice';

export interface LiveSubtitleOverlayProps {
  active: boolean;
  style: LiveSubtitleStyle;
  docTheme: 'light' | 'dark';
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
  usePortal?: boolean;
}

export function LiveSubtitleOverlay({
  active,
  style,
  docTheme,
  userCaption,
  assistantCaption,
  fallbackCaption = null,
  topBannerVisible = false,
  orbAnchor = 'bottom-center',
  usePortal = true,
}: LiveSubtitleOverlayProps) {
  const { t } = useI18n();

  if (!active || !style.visible) {
    return null;
  }

  const tracks = resolveVisibleDualTrackCaptions({
    userCaption,
    assistantCaption,
    fallbackCaption,
  });

  // Pure Skydive AI-only screen subtitles: never echo the user's own spoken ASR text on screen
  // (vocal waveform on the Spirit Orb handles user mic feedback; `transcript.input` stays internal for barge-in & archiving).
  const aiTrack = tracks.assistantTrack;
  if (!aiTrack || !aiTrack.text.trim()) {
    return null;
  }

  const palette = resolveSubtitleDisplayPalette(style, docTheme);

  const topOffsetPx =
    style.placement === 'top'
      ? orbAnchor === 'top-center'
        ? 132
        : topBannerVisible
          ? 70
          : 34
      : undefined;

  const bottomOffsetPx =
    style.placement === 'bottom'
      ? orbAnchor === 'bottom-center'
        ? 98
        : 34
      : undefined;

  const overlayNode = (
    <div
      className="hi0-live-subtitles"
      data-placement={style.placement}
      data-custom-color={style.color !== 'auto' ? 'true' : undefined}
      role="region"
      aria-label={t('managed.subtitles.regionAria')}
      aria-live="polite"
      style={{
        ...(topOffsetPx !== undefined ? { top: `${topOffsetPx}px` } : {}),
        ...(bottomOffsetPx !== undefined ? { bottom: `${bottomOffsetPx}px` } : {}),
      }}
    >
      <p
        className="hi0-live-subtitles__line hi0-live-subtitles__line--primary"
        data-speaker={aiTrack.speaker}
        data-final={aiTrack.final ? 'true' : undefined}
        style={{
          fontSize: `${style.fontSizePx}px`,
          color: palette.primaryColor,
          textShadow: palette.textShadow,
          WebkitTextStroke: palette.textStroke,
        }}
      >
        {aiTrack.text}
      </p>
    </div>
  );

  if (usePortal && typeof document !== 'undefined' && document.body) {
    return createPortal(overlayNode, document.body);
  }
  return overlayNode;
}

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

  if (!tracks.primaryTrack || !tracks.primaryTrack.text.trim()) {
    return null;
  }

  const palette = resolveSubtitleDisplayPalette(style, docTheme);
  const showDual =
    tracks.isDualTrack &&
    Boolean(tracks.assistantTrack?.text.trim() && tracks.userTrack?.text.trim());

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

  const secondaryFontSizePx = Math.max(15, Math.round(style.fontSizePx * 0.68));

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
      {showDual && tracks.userTrack && tracks.assistantTrack ? (
        <div className="hi0-live-subtitles__stack">
          <p
            className="hi0-live-subtitles__line hi0-live-subtitles__line--secondary"
            data-speaker="user"
            style={{
              fontSize: `${secondaryFontSizePx}px`,
              color: style.color !== 'auto' ? palette.primaryColor : palette.secondaryColor,
              textShadow: palette.textShadow,
              WebkitTextStroke: palette.textStroke,
            }}
          >
            {tracks.userTrack.text}
          </p>
          <p
            className="hi0-live-subtitles__line hi0-live-subtitles__line--primary"
            data-speaker={tracks.assistantTrack.speaker}
            style={{
              fontSize: `${style.fontSizePx}px`,
              color: palette.primaryColor,
              textShadow: palette.textShadow,
              WebkitTextStroke: palette.textStroke,
            }}
          >
            {tracks.assistantTrack.text}
          </p>
        </div>
      ) : (
        <p
          className="hi0-live-subtitles__line hi0-live-subtitles__line--primary"
          data-speaker={tracks.primaryTrack.speaker}
          data-final={tracks.primaryTrack.final ? 'true' : undefined}
          style={{
            fontSize: `${style.fontSizePx}px`,
            color: palette.primaryColor,
            textShadow: palette.textShadow,
            WebkitTextStroke: palette.textStroke,
            opacity:
              tracks.primaryTrack.speaker === 'user' && style.color === 'auto' ? 0.88 : 1,
          }}
        >
          {tracks.primaryTrack.text}
        </p>
      )}
    </div>
  );

  if (usePortal && typeof document !== 'undefined' && document.body) {
    return createPortal(overlayNode, document.body);
  }
  return overlayNode;
}

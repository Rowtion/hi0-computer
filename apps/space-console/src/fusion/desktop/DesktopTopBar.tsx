import { Power, Volume2, VolumeX } from 'lucide-react';
import { useWindowDrag } from '../../components/OverlayDragStrip';
import { useI18n } from '../../i18n';
import { ChromeButton } from '../../ui';

export type DesktopControlMode = 'idle' | 'agent' | 'human';

export interface DesktopTopBarProps {
  launcherOpen: boolean;
  onToggleLauncher: () => void;
  controlMode: DesktopControlMode;
  agentActivity: string | null;
  focusedWindowTitle: string | null;
  onTakeover: () => void;
  onHandback: () => void;
  audioMuted: boolean;
  onToggleAudioMute: () => void;
  onCollapseWindow: () => void;
  clockText: string;
  isMacNativeWindow: boolean;
}

/**
 * Layer 3 Top: 28px floating slim status bar.
 * Blank center region bridges directly to macOS/Windows native window drag & double-click zoom.
 * Every control is 100% backed by real runtime state (zero dead stickers or non-interactive badges).
 */
export function DesktopTopBar({
  launcherOpen,
  onToggleLauncher,
  controlMode,
  agentActivity,
  focusedWindowTitle,
  onTakeover,
  onHandback,
  audioMuted,
  onToggleAudioMute,
  onCollapseWindow,
  clockText,
  isMacNativeWindow,
}: DesktopTopBarProps) {
  const { t } = useI18n();
  const dragHandlers = useWindowDrag({
    excludeSelector: 'button, [role="button"], input, a',
  });
  const isHumanControl = controlMode === 'human';
  const audioLabel = audioMuted
    ? t('fusion.computer.unmuteAudio')
    : t('fusion.computer.muteAudio');

  return (
    <header
      className="hi0-desk-topbar"
      data-testid="fusion-computer-topbar"
      onMouseDown={dragHandlers.onMouseDown}
      onDoubleClick={dragHandlers.onDoubleClick}
    >
      <div className="hi0-desk-topbar__left">
        <ChromeButton
          className="hi0-desk-topbar__launcher-btn"
          data-open={launcherOpen ? 'true' : 'false'}
          data-testid="desktop-launcher-toggle"
          aria-label={t('fusion.computer.launcherAria')}
          aria-expanded={launcherOpen}
          title={t('fusion.computer.launcherAria')}
          onClick={onToggleLauncher}
        >
          <span className="hi0-desk-topbar__emblem" aria-hidden="true" />
        </ChromeButton>

        {controlMode !== 'idle' ? (
          <>
            <ChromeButton
              className="hi0-desk-topbar__control-pill"
              data-human={isHumanControl ? 'true' : 'false'}
              data-testid={
                isHumanControl ? 'fusion-computer-handback-btn' : 'fusion-computer-takeover-btn'
              }
              title={
                isHumanControl ? t('fusion.computer.handback') : t('fusion.computer.takeOver')
              }
              onClick={isHumanControl ? onHandback : onTakeover}
            >
              <span
                className="hi0-desk-topbar__control-dot"
                data-human={isHumanControl ? 'true' : 'false'}
                aria-hidden="true"
              />
              <span
                className="hi0-desk-topbar__control-text"
                data-testid="fusion-computer-control-pill"
              >
                {isHumanControl
                  ? t('fusion.computer.humanControl')
                  : t('fusion.computer.aiControl')}
              </span>
              <span className="hi0-desk-topbar__control-action">
                {isHumanControl ? t('fusion.computer.handback') : t('fusion.computer.takeOver')}
              </span>
            </ChromeButton>

            {controlMode === 'agent' && agentActivity ? (
              <span className="hi0-desk-topbar__activity">{agentActivity}</span>
            ) : null}
          </>
        ) : focusedWindowTitle ? (
          <span
            className="hi0-desk-topbar__window-title"
            data-testid="desktop-focused-window-title"
          >
            {focusedWindowTitle}
          </span>
        ) : null}
      </div>

      <div className="hi0-desk-topbar__drag-spacer" aria-hidden="true" />

      <div className="hi0-desk-topbar__right">
        <ChromeButton
          className="hi0-desk-topbar__tray-btn"
          data-muted={audioMuted ? 'true' : 'false'}
          data-testid="desktop-audio-mute-btn"
          aria-label={audioLabel}
          aria-pressed={audioMuted}
          title={audioLabel}
          onClick={onToggleAudioMute}
        >
          {audioMuted ? (
            <VolumeX size={13} aria-hidden="true" />
          ) : (
            <Volume2 size={13} aria-hidden="true" />
          )}
        </ChromeButton>

        <time
          className="hi0-desk-topbar__clock"
          aria-label={t('fusion.computer.clockAria')}
          data-testid="fusion-computer-clock"
        >
          {clockText}
        </time>

        {!isMacNativeWindow ? (
          <ChromeButton
            className="hi0-desk-topbar__collapse-btn"
            aria-label={t('fusion.computer.collapseWindow')}
            title={t('fusion.computer.collapseWindow')}
            data-testid="desktop-collapse-btn"
            onClick={onCollapseWindow}
          >
            <Power size={13} aria-hidden="true" />
          </ChromeButton>
        ) : null}
      </div>
    </header>
  );
}

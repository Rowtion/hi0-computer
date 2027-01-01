import { Cpu, FolderOpen, Power, Volume2, Wifi } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useWindowDrag } from '../../components/OverlayDragStrip';
import { ChromeButton } from '../../ui';

export interface DesktopTopBarProps {
  launcherOpen: boolean;
  onToggleLauncher: () => void;
  isHumanControl: boolean;
  agentActivity: string | null;
  onTakeover: () => void;
  onHandback: () => void;
  onToggleFiles: () => void;
  onCollapseWindow: () => void;
  clockText: string;
  windowCount: number;
  waylandReady: boolean;
}

/**
 * Layer 3 Top: 28px floating slim status bar modeled after Gruvbox Forest reference.
 * Blank center region bridges directly to macOS/Windows native window drag & double-click zoom.
 */
export function DesktopTopBar({
  launcherOpen,
  onToggleLauncher,
  isHumanControl,
  agentActivity,
  onTakeover,
  onHandback,
  onToggleFiles,
  onCollapseWindow,
  clockText,
  windowCount,
  waylandReady,
}: DesktopTopBarProps) {
  const { t } = useI18n();
  const dragHandlers = useWindowDrag({
    excludeSelector: 'button, [role="button"], input, a',
  });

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
            {isHumanControl ? t('fusion.computer.humanControl') : t('fusion.computer.aiControl')}
          </span>
          <span className="hi0-desk-topbar__control-action">
            {isHumanControl ? t('fusion.computer.handback') : t('fusion.computer.takeOver')}
          </span>
        </ChromeButton>

        {!isHumanControl && agentActivity ? (
          <span className="hi0-desk-topbar__activity">{agentActivity}</span>
        ) : null}
      </div>

      <div className="hi0-desk-topbar__drag-spacer" aria-hidden="true" />

      <div className="hi0-desk-topbar__right">
        <div
          className="hi0-desk-topbar__telemetry"
          aria-label={t('fusion.computer.statusSummaryAria')}
        >
          <span className="hi0-desk-topbar__telemetry-row">
            <Cpu size={10} aria-hidden="true" />
            <span>{waylandReady ? 'ON' : '--'}</span>
          </span>
          <span className="hi0-desk-topbar__telemetry-row">
            <span>{windowCount}W</span>
          </span>
        </div>

        <div className="hi0-desk-topbar__tray" aria-hidden="true">
          <ChromeButton
            className="hi0-desk-topbar__tray-btn"
            aria-label={t('fusion.computer.appFiles')}
            title={t('fusion.computer.appFiles')}
            onClick={onToggleFiles}
          >
            <FolderOpen size={13} aria-hidden="true" />
          </ChromeButton>
          <span className="hi0-desk-topbar__tray-glyph">
            <Volume2 size={13} />
          </span>
          <span className="hi0-desk-topbar__tray-glyph">
            <Wifi size={13} />
          </span>
        </div>

        <time
          className="hi0-desk-topbar__clock"
          aria-label={t('fusion.computer.clockAria')}
          data-testid="fusion-computer-clock"
        >
          {clockText}
        </time>

        <ChromeButton
          className="hi0-desk-topbar__collapse-btn"
          aria-label={t('fusion.computer.collapseWindow')}
          title={t('fusion.computer.collapseWindow')}
          data-testid="desktop-collapse-btn"
          onClick={onCollapseWindow}
        >
          <Power size={13} aria-hidden="true" />
        </ChromeButton>
      </div>
    </header>
  );
}

import { isWindowsDesktopShell } from '../lib/host-platform';
import { useNativeTitlebarExclusions } from '../lib/titlebar-exclusions';
import { t } from '../i18n';
import { ChromeButton } from '../ui/a11y-primitives';

export interface ShellWindowChromeProps {
  showDragStrip?: boolean;
  windowsShell?: boolean;
}

/**
 * Always-mounted desktop shell window chrome (frameless top drag strip + Windows
 * minimize/maximize/close controls). Rendered OUTSIDE `hubOffline` and inside
 * `AppErrorBoundary` so Windows users can never be stranded on an unmovable/unclosable screen.
 */
export function ShellWindowChrome({
  showDragStrip = true,
  windowsShell = isWindowsDesktopShell(),
}: ShellWindowChromeProps) {
  useNativeTitlebarExclusions();
  const captionControls = [
    {
      id: 'minimize',
      className: 'hi0-shell-win-controls__btn',
      ariaLabel: t('stage.window.minimize'),
      onClick: () => window.hi0Native?.minimizeWindow?.(),
      icon: (
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M1 5h8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      ),
    },
    {
      id: 'maximize',
      className: 'hi0-shell-win-controls__btn',
      ariaLabel: t('stage.window.maximize'),
      onClick: () => window.hi0Native?.toggleWindowZoom?.(),
      icon: (
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <rect
            x="1.5"
            y="1.5"
            width="7"
            height="7"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.1"
            rx="0.8"
          />
        </svg>
      ),
    },
    {
      id: 'close',
      className: 'hi0-shell-win-controls__btn hi0-shell-win-controls__btn--close',
      ariaLabel: t('common.close'),
      onClick: () => window.hi0Native?.closeWindow?.(),
      icon: (
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path
            d="M1.8 1.8l6.4 6.4M8.2 1.8L1.8 8.2"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinecap="round"
          />
        </svg>
      ),
    },
  ];

  return (
    <>
      {showDragStrip ? (
        <>
          <div
            className="hi0-shell-drag-strip"
            aria-hidden="true"
            onMouseDown={(ev) => {
              if (ev.button !== 0 || window.hi0Native?.nativeTitlebarDrag) return;
              window.hi0Native?.startWindowDrag?.();
            }}
            onDoubleClick={() => {
              if (window.hi0Native?.nativeTitlebarDrag) return;
              window.hi0Native?.toggleWindowZoom?.();
            }}
          />
          {!windowsShell ? (
            <ChromeButton
              className="hi0-shell-zoom-btn"
              aria-label={t('stage.window.maximizeToggle')}
              onClick={() => {
                window.hi0Native?.toggleWindowZoom?.();
              }}
            >
              {t('stage.window.maximizeToggle')}
            </ChromeButton>
          ) : null}
        </>
      ) : null}

      {windowsShell ? (
        <div
          className="hi0-shell-win-controls"
          role="group"
          aria-label={t('desktop.window.controlsAria')}
        >
          {captionControls.map((ctrl) => (
            <button
              key={ctrl.id}
              type="button"
              className={ctrl.className}
              aria-label={ctrl.ariaLabel}
              onClick={ctrl.onClick}
            >
              {ctrl.icon}
            </button>
          ))}
        </div>
      ) : null}
    </>
  );
}

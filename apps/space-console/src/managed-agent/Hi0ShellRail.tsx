import { memo, useMemo, type CSSProperties } from 'react';
import {
  FolderOpen,
  Layers,
  LayoutGrid,
  Settings,
} from 'lucide-react';
import {
  DEFAULT_SHELL_STYLE,
  sanitizeShellScopedCss,
  type Hi0ShellStyleSpec,
} from '@hi0/protocol';
import { useI18n } from '../i18n';
import { ChromeButton } from '../ui';
import './hi0-shell-rail.css';

export interface Hi0ShellRailProps {
  visible: boolean;
  receded?: boolean;
  shellStyle?: Hi0ShellStyleSpec;
  artifactsLibraryOpen: boolean;
  filesOpen?: boolean;
  launchpadOpen?: boolean;
  settingsOpen?: boolean;
  onToggleArtifactsLibrary: () => void;
  onOpenFiles?: () => void;
  onToggleLaunchpad?: () => void;
  onOpenControlCenter: () => void;
}

/**
 * Pure Fixed System Navigation Rail (Material Design 3 Expressive).
 * Holds only the 4 permanent OS destinations (Artifacts Library, Files, Apps Launchpad, Settings),
 * while dynamic Virtual Task Desktops live cleanly in the Top Floating Workspace Strip (`Hi0WorkspaceStrip`).
 */
export const Hi0ShellRail = memo(function Hi0ShellRail({
  visible,
  receded = false,
  shellStyle = DEFAULT_SHELL_STYLE,
  artifactsLibraryOpen,
  filesOpen = false,
  launchpadOpen = false,
  settingsOpen = false,
  onToggleArtifactsLibrary,
  onOpenFiles,
  onToggleLaunchpad,
  onOpenControlCenter,
}: Hi0ShellRailProps) {
  const { t } = useI18n();

  const customTokenVars = useMemo<CSSProperties>(() => {
    const vars: Record<string, string> = {};
    if (
      typeof shellStyle.railWidthPx === 'number' &&
      Number.isFinite(shellStyle.railWidthPx) &&
      shellStyle.railWidthPx !== DEFAULT_SHELL_STYLE.railWidthPx
    ) {
      vars['--hi0-shell-rail-width'] = `${Math.round(Math.max(48, Math.min(72, shellStyle.railWidthPx)))}px`;
    }
    const tk = shellStyle.tokens;
    if (tk) {
      if (tk.plate) vars['--hi0-shell-rail-bg'] = tk.plate;
      if (tk.border) vars['--hi0-shell-rail-border'] = tk.border;
      if (tk.accent) vars['--hi0-shell-rail-accent'] = tk.accent;
      if (tk.ink) vars['--hi0-shell-rail-ink'] = tk.ink;
      if (tk.muted) vars['--hi0-shell-rail-ink-muted'] = tk.muted;
    }
    return vars as CSSProperties;
  }, [shellStyle.railWidthPx, shellStyle.tokens]);

  const safeScopedCss = useMemo(
    () => (shellStyle.scopedCss ? sanitizeShellScopedCss(shellStyle.scopedCss) : ''),
    [shellStyle.scopedCss],
  );

  if (!visible) return null;

  const isSplit = shellStyle.layout === 'split';

  const renderSpaceGroup = () => (
    <div className="hi0-m3-rail__group" data-rail-section="space">
      <ChromeButton
        className="hi0-m3-rail__dest"
        data-rail-action="artifacts-library"
        data-active={artifactsLibraryOpen ? 'true' : undefined}
        aria-label={t('shellRail.artifactsAria' as never)}
        aria-pressed={artifactsLibraryOpen}
        title={t('shellRail.artifactsAria' as never)}
        onClick={onToggleArtifactsLibrary}
      >
        <Layers size={18} strokeWidth={artifactsLibraryOpen ? 2.1 : 1.75} aria-hidden="true" />
      </ChromeButton>

      <ChromeButton
        className="hi0-m3-rail__dest"
        data-rail-action="files"
        data-active={filesOpen ? 'true' : undefined}
        aria-label={t('shellRail.filesAria' as never)}
        aria-pressed={filesOpen}
        title={t('shellRail.filesAria' as never)}
        onClick={() => (onOpenFiles ? onOpenFiles() : onToggleArtifactsLibrary())}
      >
        <FolderOpen size={18} strokeWidth={filesOpen ? 2.1 : 1.75} aria-hidden="true" />
      </ChromeButton>

      <ChromeButton
        className="hi0-m3-rail__dest"
        data-rail-action="launchpad"
        data-active={launchpadOpen ? 'true' : undefined}
        aria-label={t('shellRail.appsAria' as never)}
        aria-pressed={launchpadOpen}
        title={t('shellRail.appsAria' as never)}
        onClick={() => (onToggleLaunchpad ? onToggleLaunchpad() : onOpenControlCenter())}
      >
        <LayoutGrid size={18} strokeWidth={launchpadOpen ? 2.1 : 1.75} aria-hidden="true" />
      </ChromeButton>
    </div>
  );

  const renderSettingsGroup = () => (
    <div className="hi0-m3-rail__group hi0-m3-rail__group--footer" data-rail-section="settings">
      <ChromeButton
        className="hi0-m3-rail__dest"
        data-rail-action="control-center"
        data-active={settingsOpen ? 'true' : undefined}
        aria-label={t('shellRail.settingsAria' as never)}
        aria-pressed={settingsOpen}
        title={t('shellRail.settingsAria' as never)}
        onClick={onOpenControlCenter}
      >
        <Settings size={18} strokeWidth={settingsOpen ? 2.1 : 1.75} aria-hidden="true" />
      </ChromeButton>
    </div>
  );

  return (
    <>
      {safeScopedCss ? (
        <style data-hi0-shell-scoped="true">{safeScopedCss}</style>
      ) : null}
      <nav
        className="hi0-m3-rail"
        data-hi0-shell="true"
        aria-label={t('shellRail.aria' as never)}
        data-shell-form={shellStyle.form}
        data-shell-edge={shellStyle.edge}
        data-shell-layout={shellStyle.layout}
        data-receded={receded ? 'true' : undefined}
        style={customTokenVars}
      >
        {isSplit ? (
          <>
            <div className="hi0-m3-rail__surface">{renderSpaceGroup()}</div>
            <div className="hi0-m3-rail__surface">{renderSettingsGroup()}</div>
          </>
        ) : (
          <div className="hi0-m3-rail__surface">
            <div className="hi0-m3-rail__upper">{renderSpaceGroup()}</div>
            <div className="hi0-m3-rail__lower">
              <span className="hi0-m3-rail__divider" aria-hidden="true" />
              {renderSettingsGroup()}
            </div>
          </div>
        )}
      </nav>
    </>
  );
});

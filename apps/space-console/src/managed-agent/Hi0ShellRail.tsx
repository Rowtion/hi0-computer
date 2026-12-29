import { memo, useMemo, type CSSProperties } from 'react';
import { Layers, LayoutGrid, Settings } from 'lucide-react';
import {
  DEFAULT_SHELL_STYLE,
  sanitizeShellScopedCss,
  type Hi0ShellStyleSpec,
} from '@hi0/protocol';
import { useI18n } from '../i18n';
import { ChromeButton, InertLayer, Tooltip } from '../ui';
import './hi0-shell-rail.css';

export interface Hi0ShellRailProps {
  visible: boolean;
  receded?: boolean;
  shellStyle?: Hi0ShellStyleSpec;
  artifactsLibraryOpen: boolean;
  launchpadOpen?: boolean;
  settingsOpen?: boolean;
  onToggleArtifactsLibrary: () => void;
  onToggleLaunchpad?: () => void;
  onOpenControlCenter: () => void;
}

/**
 * Pure Fixed System Navigation Rail (Cloud × Abyss + Material Design 3 Gemini Matte Surface).
 * Holds strictly the 3 permanent OS destinations (Artifacts Library, Apps Launchpad | Settings),
 * while dynamic Agent Task Spaces live cleanly in the Top Floating Agent-Spaces Bar.
 */
export const Hi0ShellRail = memo(function Hi0ShellRail({
  visible,
  receded = false,
  shellStyle = DEFAULT_SHELL_STYLE,
  artifactsLibraryOpen,
  launchpadOpen = false,
  settingsOpen = false,
  onToggleArtifactsLibrary,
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
  const tooltipSide = shellStyle.edge === 'right' ? 'left' : 'right';
  const artifactsLabel = t('shellRail.artifactsAria' as never);
  const appsLabel = t('shellRail.appsAria' as never);
  const settingsLabel = t('shellRail.settingsAria' as never);

  const renderSpaceGroup = () => (
    <div className="hi0-m3-rail__group" data-rail-section="space">
      <Tooltip content={artifactsLabel} side={tooltipSide}>
        <ChromeButton
          className="hi0-m3-rail__dest"
          data-rail-action="artifacts-library"
          data-active={artifactsLibraryOpen ? 'true' : undefined}
          aria-label={artifactsLabel}
          aria-pressed={artifactsLibraryOpen}
          onClick={onToggleArtifactsLibrary}
        >
          <Layers size={18} strokeWidth={artifactsLibraryOpen ? 2.1 : 1.75} aria-hidden="true" />
        </ChromeButton>
      </Tooltip>

      <Tooltip content={appsLabel} side={tooltipSide}>
        <ChromeButton
          className="hi0-m3-rail__dest"
          data-rail-action="launchpad"
          data-active={launchpadOpen ? 'true' : undefined}
          aria-label={appsLabel}
          aria-pressed={launchpadOpen}
          onClick={() => (onToggleLaunchpad ? onToggleLaunchpad() : onOpenControlCenter())}
        >
          <LayoutGrid size={18} strokeWidth={launchpadOpen ? 2.1 : 1.75} aria-hidden="true" />
        </ChromeButton>
      </Tooltip>
    </div>
  );

  const renderSettingsGroup = () => (
    <div className="hi0-m3-rail__group hi0-m3-rail__group--footer" data-rail-section="settings">
      <Tooltip content={settingsLabel} side={tooltipSide}>
        <ChromeButton
          className="hi0-m3-rail__dest"
          data-rail-action="control-center"
          data-active={settingsOpen ? 'true' : undefined}
          aria-label={settingsLabel}
          aria-pressed={settingsOpen}
          onClick={onOpenControlCenter}
        >
          <Settings size={18} strokeWidth={settingsOpen ? 2.1 : 1.75} aria-hidden="true" />
        </ChromeButton>
      </Tooltip>
    </div>
  );

  return (
    <>
      {safeScopedCss ? (
        <style data-hi0-shell-scoped="true">{safeScopedCss}</style>
      ) : null}
      <InertLayer
        as="nav"
        active={receded}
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
      </InertLayer>
    </>
  );
});

import {
  AppWindow,
  Contrast,
  Info,
  Keyboard,
  LayoutGrid,
  Mic,
  Network,
  PanelLeft,
  PanelRight,
  Pause,
  Play,
  Plug,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Sliders,
  Sparkle,
  Square,
  Stethoscope,
  Wrench,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import type { SettingsRouteId } from '@hi0/protocol';
import { formatAppTitle, isDesktopGuiApp, type GuestAppInfo } from '../app-catalog';
import { useI18n } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, hasHigherEscapeLayer, useEscapeLayer } from '../lib/escape-stack';
import { detectClientHostOs, type ClientHostOs } from '../lib/host-platform';
import {
  formatKeyCombo,
  formatKeyComboTokens,
  formatKeybindingTokens,
  matchesKeybinding,
  SPACE_KEYBINDINGS,
  type KeybindingId,
} from '../lib/keybindings';
import type { VmLifecycleState } from '../stores/hub-status-store';
import { ChromeButton, Input, OverlayDialog } from '../ui';
import './command-palette.css';

export type CommandPaletteSectionId = 'actions' | 'apps' | 'vm' | 'settings' | 'shortcuts';

export interface CommandPaletteItem {
  id: string;
  section: CommandPaletteSectionId;
  title: string;
  description?: string;
  breadcrumb?: string;
  keywords?: readonly string[];
  shortcutTokens?: readonly string[];
  icon?: ReactNode;
  onSelect: () => void;
}

/**
 * Computes a fuzzy match score for `query` against `candidate`.
 * Returns `-1` when `query` does not match, or a positive score where higher is better:
 * exact match > prefix match > word-boundary substring > substring > ordered subsequence.
 */
export function fuzzyScoreText(query: string, candidate: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const text = candidate.toLowerCase();
  if (!text) return -1;

  if (text === q) return 1000;
  if (text.startsWith(q)) return 800 - Math.min(text.length - q.length, 100);

  const subIdx = text.indexOf(q);
  if (subIdx >= 0) {
    const boundary = subIdx === 0 || /[\s/_›-]/.test(text[subIdx - 1]);
    return (boundary ? 650 : 500) - Math.min(subIdx, 100);
  }

  // Ordered subsequence match with consecutive-character bonus
  let qi = 0;
  let score = 0;
  let streak = 0;
  let firstMatchIdx = -1;
  for (let ti = 0; ti < text.length && qi < q.length; ti += 1) {
    if (text[ti] === q[qi]) {
      if (firstMatchIdx < 0) firstMatchIdx = ti;
      streak += 1;
      const boundary = ti === 0 || /[\s/_›-]/.test(text[ti - 1]);
      score += 10 + streak * 4 + (boundary ? 12 : 0);
      qi += 1;
    } else {
      streak = 0;
    }
  }

  if (qi < q.length) return -1;
  return Math.max(1, 200 + score - Math.min(firstMatchIdx, 80));
}

export function filterCommandItems<
  T extends Pick<CommandPaletteItem, 'title' | 'description' | 'breadcrumb' | 'keywords'>,
>(items: readonly T[], query: string): T[] {
  const trimmed = query.trim();
  if (!trimmed) return [...items];

  const scored: Array<{ item: T; score: number; index: number }> = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    let best = fuzzyScoreText(trimmed, item.title);
    if (item.description) {
      const descScore = fuzzyScoreText(trimmed, item.description);
      if (descScore > 0) best = Math.max(best, Math.round(descScore * 0.8));
    }
    if (item.breadcrumb) {
      const crumbScore = fuzzyScoreText(trimmed, item.breadcrumb);
      if (crumbScore > 0) best = Math.max(best, Math.round(crumbScore * 0.7));
    }
    if (item.keywords) {
      for (const kw of item.keywords) {
        const kwScore = fuzzyScoreText(trimmed, kw);
        if (kwScore > 0) best = Math.max(best, Math.round(kwScore * 0.9));
      }
    }
    if (best > 0) {
      scored.push({ item, score: best, index: i });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((entry) => entry.item);
}

const SECTION_ORDER: readonly CommandPaletteSectionId[] = [
  'actions',
  'vm',
  'settings',
  'apps',
  'shortcuts',
] as const;

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  apps: readonly GuestAppInfo[];
  vmLifecycleState: VmLifecycleState;
  pausing?: boolean;
  resuming?: boolean;
  restarting?: boolean;
  hostOs?: ClientHostOs;
  onLaunchApp: (app: GuestAppInfo) => void;
  onOpenSettings: (route: SettingsRouteId) => void;
  onOpenShortcutGuide: () => void;
  onOpenSpiritOrb: () => void;
  onPauseVm: () => void;
  onResumeVm: () => void;
  onRestartVm: () => void;
  onResetVm: () => void;
  onDispatchKeybinding?: (id: KeybindingId) => void;
}

export function CommandPalette({
  open,
  onClose,
  apps,
  vmLifecycleState,
  pausing = false,
  resuming = false,
  restarting = false,
  hostOs,
  onLaunchApp,
  onOpenSettings,
  onOpenShortcutGuide,
  onOpenSpiritOrb,
  onPauseVm,
  onResumeVm,
  onRestartVm,
  onResetVm,
  onDispatchKeybinding,
}: CommandPaletteProps) {
  const { t } = useI18n();
  const os = hostOs ?? detectClientHostOs();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const listboxId = useId();
  const optionPrefix = useId();

  useEscapeLayer(open, ESCAPE_LAYER_PRIORITY.COMMAND_PALETTE, onClose);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const runAndClose = useCallback(
    (action: () => void) => {
      onClose();
      action();
    },
    [onClose],
  );

  const allItems = useMemo<CommandPaletteItem[]>(() => {
    const items: CommandPaletteItem[] = [];

    // 1. Actions
    items.push(
      {
        id: 'action:shortcuts',
        section: 'actions',
        title: t('commandPalette.action.showShortcuts'),
        keywords: ['shortcuts', 'keybindings', 'hotkeys', 'help', 'cheatsheet'],
        shortcutTokens: formatKeybindingTokens('shortcut-guide', os),
        icon: <Keyboard size={16} aria-hidden="true" />,
        onSelect: () => runAndClose(onOpenShortcutGuide),
      },
      {
        id: 'action:spirit-orb',
        section: 'actions',
        title: t('commandPalette.action.openSpiritOrb'),
        keywords: ['spirit', 'orb', 'agent', 'assistant', 'chat', 'composer'],
        shortcutTokens: formatKeybindingTokens('spirit-orb-capsule', os),
        icon: <Sparkle size={16} aria-hidden="true" />,
        onSelect: () => runAndClose(onOpenSpiritOrb),
      },
      {
        id: 'action:spatial-overview',
        section: 'actions',
        title: t('commandPalette.action.toggleOverview'),
        keywords: ['spatial', 'overview', 'strip', 'canvas', 'windows'],
        shortcutTokens: formatKeybindingTokens('spatial-overview-open', os),
        icon: <LayoutGrid size={16} aria-hidden="true" />,
        onSelect: () => runAndClose(() => onDispatchKeybinding?.('spatial-overview-open')),
      },
      {
        id: 'action:snap-left',
        section: 'actions',
        title: t('commandPalette.action.snapLeft'),
        keywords: ['snap', 'window', 'left', 'tile'],
        shortcutTokens: formatKeybindingTokens('snap-window-left', os),
        icon: <PanelLeft size={16} aria-hidden="true" />,
        onSelect: () => runAndClose(() => onDispatchKeybinding?.('snap-window-left')),
      },
      {
        id: 'action:snap-right',
        section: 'actions',
        title: t('commandPalette.action.snapRight'),
        keywords: ['snap', 'window', 'right', 'tile'],
        shortcutTokens: formatKeybindingTokens('snap-window-right', os),
        icon: <PanelRight size={16} aria-hidden="true" />,
        onSelect: () => runAndClose(() => onDispatchKeybinding?.('snap-window-right')),
      },
      {
        id: 'action:snap-center',
        section: 'actions',
        title: t('commandPalette.action.snapCenter'),
        keywords: ['snap', 'window', 'center'],
        shortcutTokens: formatKeybindingTokens('snap-window-center', os),
        icon: <Square size={16} aria-hidden="true" />,
        onSelect: () => runAndClose(() => onDispatchKeybinding?.('snap-window-center')),
      },
    );

    // 2. VM Actions (Pause, Resume, Restart, Reset)
    if (vmLifecycleState === 'paused') {
      items.push({
        id: 'vm:resume',
        section: 'vm',
        title: t('commandPalette.vm.resume'),
        description: t('commandPalette.vm.resumeDesc'),
        keywords: ['vm', 'resume', 'unpause', 'wake', 'sandbox'],
        icon: <Play size={16} aria-hidden="true" />,
        onSelect: () => {
          if (!resuming) runAndClose(onResumeVm);
        },
      });
    } else {
      items.push({
        id: 'vm:pause',
        section: 'vm',
        title: t('commandPalette.vm.pause'),
        description: t('commandPalette.vm.pauseDesc'),
        keywords: ['vm', 'pause', 'suspend', 'sleep', 'sandbox'],
        icon: <Pause size={16} aria-hidden="true" />,
        onSelect: () => {
          if (!pausing) runAndClose(onPauseVm);
        },
      });
    }

    items.push(
      {
        id: 'vm:restart',
        section: 'vm',
        title: t('commandPalette.vm.restart'),
        description: t('commandPalette.vm.restartDesc'),
        keywords: ['vm', 'restart', 'reboot', 'runtime', 'desktop'],
        icon: <RefreshCw size={16} aria-hidden="true" />,
        onSelect: () => {
          if (!restarting) runAndClose(onRestartVm);
        },
      },
      {
        id: 'vm:reset',
        section: 'vm',
        title: t('commandPalette.vm.reset'),
        description: t('commandPalette.vm.resetDesc'),
        keywords: ['vm', 'reset', 'factory', 'wipe', 'clean'],
        icon: <RotateCcw size={16} aria-hidden="true" />,
        onSelect: () => runAndClose(onResetVm),
      },
    );

    // 3. Settings routes
    const rootCrumb = t('commandPalette.settings.breadcrumbRoot');
    const generalCrumb = t('commandPalette.settings.breadcrumbGeneral');
    const settingsEntries: Array<{
      route: SettingsRouteId;
      title: string;
      breadcrumb: string;
      keywords: string[];
      icon: ReactNode;
    }> = [
      {
        route: 'general/shortcuts',
        title: t('commandPalette.settings.shortcuts'),
        breadcrumb: generalCrumb,
        keywords: ['settings', 'keyboard', 'shortcuts', 'hotkeys', 'keybindings'],
        icon: <Keyboard size={16} aria-hidden="true" />,
      },
      {
        route: 'appearance',
        title: t('commandPalette.settings.appearance'),
        breadcrumb: rootCrumb,
        keywords: ['settings', 'appearance', 'theme', 'dark', 'light', 'wallpaper'],
        icon: <Contrast size={16} aria-hidden="true" />,
      },
      {
        route: 'agent',
        title: t('commandPalette.settings.agent'),
        breadcrumb: rootCrumb,
        keywords: ['settings', 'agent', 'models', 'llm', 'api', 'key'],
        icon: <Sliders size={16} aria-hidden="true" />,
      },
      {
        route: 'voice',
        title: t('commandPalette.settings.voice'),
        breadcrumb: rootCrumb,
        keywords: ['settings', 'voice', 'orb', 'audio', 'speech'],
        icon: <Mic size={16} aria-hidden="true" />,
      },
      {
        route: 'connectors',
        title: t('commandPalette.settings.connectors'),
        breadcrumb: rootCrumb,
        keywords: ['settings', 'connectors', 'github', 'slack', 'telegram'],
        icon: <Plug size={16} aria-hidden="true" />,
      },
      {
        route: 'mcp',
        title: t('commandPalette.settings.mcp'),
        breadcrumb: rootCrumb,
        keywords: ['settings', 'mcp', 'ai', 'apps', 'connections'],
        icon: <Plug size={16} aria-hidden="true" />,
      },
      {
        route: 'network',
        title: t('commandPalette.settings.network'),
        breadcrumb: rootCrumb,
        keywords: ['settings', 'network', 'firewall', 'egress', 'resources'],
        icon: <Network size={16} aria-hidden="true" />,
      },
      {
        route: 'general',
        title: t('commandPalette.settings.general'),
        breadcrumb: rootCrumb,
        keywords: ['settings', 'general', 'system', 'language'],
        icon: <Settings size={16} aria-hidden="true" />,
      },
      {
        route: 'general/diagnostics',
        title: t('commandPalette.settings.diagnostics'),
        breadcrumb: generalCrumb,
        keywords: ['settings', 'diagnostics', 'health', 'logs'],
        icon: <Stethoscope size={16} aria-hidden="true" />,
      },
      {
        route: 'general/maintenance',
        title: t('commandPalette.settings.maintenance'),
        breadcrumb: generalCrumb,
        keywords: ['settings', 'maintenance', 'reset', 'snapshots', 'uninstall'],
        icon: <Wrench size={16} aria-hidden="true" />,
      },
      {
        route: 'general/about',
        title: t('commandPalette.settings.about'),
        breadcrumb: generalCrumb,
        keywords: ['settings', 'about', 'version', 'licenses'],
        icon: <Info size={16} aria-hidden="true" />,
      },
    ];

    for (const entry of settingsEntries) {
      items.push({
        id: `settings:${entry.route}`,
        section: 'settings',
        title: entry.title,
        breadcrumb: entry.breadcrumb,
        keywords: entry.keywords,
        icon: entry.icon,
        onSelect: () => runAndClose(() => onOpenSettings(entry.route)),
      });
    }

    // 4. Apps
    const desktopApps = apps.filter((app) => app.installed && isDesktopGuiApp(app));
    for (const app of desktopApps) {
      const appTitle = formatAppTitle(app);
      items.push({
        id: `app:${app.id}`,
        section: 'apps',
        title: appTitle,
        description: app.description,
        keywords: ['app', 'launch', 'open', app.id, app.category ?? ''].filter(Boolean),
        icon: <AppWindow size={16} aria-hidden="true" />,
        onSelect: () => runAndClose(() => onLaunchApp(app)),
      });
    }

    // 5. Keyboard Shortcuts catalog entries
    for (const binding of SPACE_KEYBINDINGS) {
      const label = t(binding.labelKey);
      const comboText = formatKeyCombo(binding.combo, os);
      items.push({
        id: `shortcut:${binding.id}`,
        section: 'shortcuts',
        title: label,
        keywords: ['shortcut', 'keybinding', 'hotkey', binding.category, comboText],
        shortcutTokens: formatKeyComboTokens(binding.combo, os),
        icon: <Keyboard size={16} aria-hidden="true" />,
        onSelect: () => runAndClose(onOpenShortcutGuide),
      });
    }

    return items;
  }, [
    apps,
    onDispatchKeybinding,
    onLaunchApp,
    onOpenSettings,
    onOpenShortcutGuide,
    onOpenSpiritOrb,
    onPauseVm,
    onResetVm,
    onRestartVm,
    onResumeVm,
    os,
    pausing,
    restarting,
    resuming,
    runAndClose,
    t,
    vmLifecycleState,
  ]);

  const filteredItems = useMemo(() => filterCommandItems(allItems, query), [allItems, query]);

  const groupedSections = useMemo(() => {
    const bySection = new Map<CommandPaletteSectionId, CommandPaletteItem[]>();
    for (const item of filteredItems) {
      let list = bySection.get(item.section);
      if (!list) {
        list = [];
        bySection.set(item.section, list);
      }
      list.push(item);
    }

    const sectionTitles: Record<CommandPaletteSectionId, string> = {
      actions: t('commandPalette.section.actions'),
      apps: t('commandPalette.section.apps'),
      vm: t('commandPalette.section.vmActions'),
      settings: t('commandPalette.section.settings'),
      shortcuts: t('commandPalette.section.shortcuts'),
    };

    const result: Array<{
      id: CommandPaletteSectionId;
      title: string;
      items: Array<{ item: CommandPaletteItem; flatIndex: number }>;
    }> = [];
    let flatIndex = 0;
    for (const sectionId of SECTION_ORDER) {
      const list = bySection.get(sectionId);
      if (!list || list.length === 0) continue;
      result.push({
        id: sectionId,
        title: sectionTitles[sectionId],
        items: list.map((item) => ({ item, flatIndex: flatIndex++ })),
      });
    }
    return { sections: result, flatItems: result.flatMap((s) => s.items.map((e) => e.item)) };
  }, [filteredItems, t]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open || groupedSections.flatItems.length === 0) return;
    const clamped = Math.min(activeIndex, groupedSections.flatItems.length - 1);
    const activeEl = listRef.current?.querySelector<HTMLElement>(
      `#${CSS.escape(`${optionPrefix}-${clamped}`)}`,
    );
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, groupedSections.flatItems.length, open, optionPrefix]);

  const safeActiveIndex =
    groupedSections.flatItems.length > 0
      ? Math.min(activeIndex, groupedSections.flatItems.length - 1)
      : -1;

  const handleKeyDown = (ev: ReactKeyboardEvent) => {
    if (ev.nativeEvent.isComposing) return;

    // Prevent browser print dialog and toggle palette cleanly when pressed inside search input
    if (matchesKeybinding(ev.nativeEvent, 'command-palette')) {
      ev.preventDefault();
      onClose();
      return;
    }

    if (matchesKeybinding(ev.nativeEvent, 'shortcut-guide') && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      runAndClose(onOpenShortcutGuide);
      return;
    }

    const count = groupedSections.flatItems.length;
    if (count === 0) return;

    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      setActiveIndex((prev) => (prev + 1) % count);
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      setActiveIndex((prev) => (prev - 1 + count) % count);
    } else if (ev.key === 'Home') {
      ev.preventDefault();
      setActiveIndex(0);
    } else if (ev.key === 'End') {
      ev.preventDefault();
      setActiveIndex(count - 1);
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      const selected = groupedSections.flatItems[safeActiveIndex];
      selected?.onSelect();
    }
  };

  const shortcutGuideCompact = formatKeyCombo(
    { mod: true, key: '/', code: 'Slash' },
    os,
  );

  return (
    <OverlayDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      aria-label={t('commandPalette.dialogAria')}
      className="hi0-cmd-palette-backdrop"
      onPointerDown={(ev) => {
        if (ev.target === ev.currentTarget) {
          onClose();
        }
      }}
      onEscapeKeyDown={(ev) => {
        if (hasHigherEscapeLayer(ESCAPE_LAYER_PRIORITY.COMMAND_PALETTE)) {
          ev.preventDefault();
        }
      }}
    >
      <div
        className="hi0-cmd-palette"
        data-testid="command-palette"
        onKeyDown={handleKeyDown}
      >
        <div className="hi0-cmd-palette__search">
          <Search size={18} className="hi0-cmd-palette__search-icon" aria-hidden="true" />
          <div className="hi0-cmd-palette__search-field">
            <Input
              ref={inputRef}
              label={t('commandPalette.searchAria')}
              hideLabel
              value={query}
              onChange={(ev) => setQuery(ev.target.value)}
              placeholder={t('commandPalette.searchPlaceholder')}
              role="combobox"
              aria-expanded={open}
              aria-controls={listboxId}
              aria-activedescendant={
                safeActiveIndex >= 0 ? `${optionPrefix}-${safeActiveIndex}` : undefined
              }
              autoComplete="off"
              spellCheck={false}
              className="hi0-cmd-palette__search-input"
            />
          </div>
          <kbd className="hi0-cmd-palette__kbd">Esc</kbd>
        </div>

        <div
          ref={listRef}
          id={listboxId}
          role="listbox"
          aria-label={t('commandPalette.dialogAria')}
          className="hi0-cmd-palette__list"
        >
          {groupedSections.sections.length === 0 ? (
            <div className="hi0-cmd-palette__empty">{t('commandPalette.empty')}</div>
          ) : (
            groupedSections.sections.map((section) => (
              <div
                key={section.id}
                className="hi0-cmd-palette__section"
                data-section={section.id}
              >
                <div className="hi0-cmd-palette__section-label">{section.title}</div>
                {section.items.map(({ item, flatIndex }) => {
                  const isActive = flatIndex === safeActiveIndex;
                  return (
                    <ChromeButton
                      key={item.id}
                      id={`${optionPrefix}-${flatIndex}`}
                      role="option"
                      aria-selected={isActive}
                      data-active={isActive ? 'true' : 'false'}
                      data-command-id={item.id}
                      className="hi0-cmd-palette__row"
                      onMouseEnter={() => setActiveIndex(flatIndex)}
                      onClick={item.onSelect}
                    >
                      <span className="hi0-cmd-palette__row-main">
                        {item.icon ? (
                          <span className="hi0-cmd-palette__row-icon">{item.icon}</span>
                        ) : null}
                        <span className="hi0-cmd-palette__row-text">
                          <span className="hi0-cmd-palette__row-title">{item.title}</span>
                          {item.description ? (
                            <span className="hi0-cmd-palette__row-desc">{item.description}</span>
                          ) : null}
                        </span>
                      </span>
                      <span className="hi0-cmd-palette__row-meta">
                        {item.breadcrumb ? (
                          <span className="hi0-cmd-palette__breadcrumb">{item.breadcrumb}</span>
                        ) : null}
                        {item.shortcutTokens && item.shortcutTokens.length > 0 ? (
                          <span className="hi0-cmd-palette__kbd-group" aria-hidden="true">
                            {item.shortcutTokens.map((token, idx) => (
                              <kbd key={`${item.id}-kbd-${idx}`} className="hi0-cmd-palette__kbd">
                                {token}
                              </kbd>
                            ))}
                          </span>
                        ) : null}
                      </span>
                    </ChromeButton>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="hi0-cmd-palette__footer">
          <div className="hi0-cmd-palette__footer-group">
            <span className="hi0-cmd-palette__footer-hint">
              <kbd className="hi0-cmd-palette__kbd">↑↓</kbd>
              <span>{t('commandPalette.footer.navigate')}</span>
            </span>
            <span className="hi0-cmd-palette__footer-hint">
              <kbd className="hi0-cmd-palette__kbd">↵</kbd>
              <span>{t('commandPalette.footer.run')}</span>
            </span>
            <ChromeButton
              className="hi0-cmd-palette__footer-btn"
              onClick={() => runAndClose(onOpenShortcutGuide)}
            >
              <kbd className="hi0-cmd-palette__kbd">{shortcutGuideCompact}</kbd>
              <span>{t('commandPalette.footer.allShortcuts')}</span>
            </ChromeButton>
          </div>
          <span className="hi0-cmd-palette__footer-hint">
            <kbd className="hi0-cmd-palette__kbd">Esc</kbd>
            <span>{t('commandPalette.footer.close')}</span>
          </span>
        </div>
      </div>
    </OverlayDialog>
  );
}

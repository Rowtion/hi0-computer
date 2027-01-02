import '../settings/settings-macos.css';
import './fusion-shell.css';
import {
  BellOff,
  Brain,
  ChevronRight,
  Cpu,
  FolderOpen,
  KeyRound,
  Mic,
  Plug,
  SlidersHorizontal,
  Wallet,
  Wrench,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { loadI18nNamespace, useI18n, useI18nNamespace, type LocaleId, type MessageKey } from '../i18n';
import { hubMutate } from '../lib/hub-mutation';
import { useDocumentTheme } from '../lib/use-document-theme';
import { openInFinder } from '../settings/space-types';
import { useHubStatusAppSlice, useHubStatusPollingLifecycle } from '../stores/hub-status-store';
import { Button, ChromeButton, SegmentedControl, Switch } from '../ui';
import { FusionPersonalSettingsPanel } from './FusionPersonalSettingsPanel';

const LazyVoiceAndOrbSettingsSection = lazy(() =>
  import('../settings/VoiceAndOrbSettingsSection').then((m) => ({ default: m.VoiceAndOrbSettingsSection })),
);
const LazyAgentModelsSettingsSection = lazy(() =>
  import('../settings/AgentModelsSettingsSection').then((m) => ({ default: m.AgentModelsSettingsSection })),
);
const LazyConnectorsSettingsSection = lazy(() =>
  import('../settings/ConnectorsSettingsSection').then((m) => ({ default: m.ConnectorsSettingsSection })),
);
const LazyExternalMcpSettingsSection = lazy(() =>
  import('../settings/ExternalMcpSettingsSection').then((m) => ({ default: m.ExternalMcpSettingsSection })),
);
const LazyNetworkSettingsSection = lazy(() =>
  import('../settings/NetworkSettingsSection').then((m) => ({ default: m.NetworkSettingsSection })),
);
const LazyDataBackupSettingsSection = lazy(() =>
  import('../settings/DataBackupSettingsSection').then((m) => ({ default: m.DataBackupSettingsSection })),
);
const LazyDiagnosticsSettingsSection = lazy(() =>
  import('../settings/DiagnosticsSettingsSection').then((m) => ({ default: m.DiagnosticsSettingsSection })),
);

type FusionSettingsSectionId =
  | 'general'
  | 'voice'
  | 'models'
  | 'memory'
  | 'vault'
  | 'budget'
  | 'notifications'
  | 'connections'
  | 'advanced';

interface SettingsNavItem {
  id: FusionSettingsSectionId;
  labelKey: MessageKey;
  Icon: ComponentType<{ size?: number; strokeWidth?: number; 'aria-hidden'?: boolean }>;
}

const NAV_GROUPS: readonly { labelKey: MessageKey; items: readonly SettingsNavItem[] }[] = [
  {
    labelKey: 'fusion.settings.groupPreferences',
    items: [
      { id: 'general', labelKey: 'fusion.settings.navGeneral', Icon: SlidersHorizontal },
      { id: 'voice', labelKey: 'fusion.settings.navVoice', Icon: Mic },
      { id: 'models', labelKey: 'fusion.settings.navModels', Icon: Cpu },
    ],
  },
  {
    labelKey: 'fusion.settings.groupAssistant',
    items: [
      { id: 'memory', labelKey: 'fusion.settings.navMemory', Icon: Brain },
      { id: 'vault', labelKey: 'fusion.settings.navVault', Icon: KeyRound },
      { id: 'budget', labelKey: 'fusion.settings.navBudget', Icon: Wallet },
      { id: 'notifications', labelKey: 'fusion.settings.navNotifications', Icon: BellOff },
    ],
  },
  {
    labelKey: 'fusion.settings.groupSystem',
    items: [
      { id: 'connections', labelKey: 'fusion.settings.navConnections', Icon: Plug },
      { id: 'advanced', labelKey: 'fusion.settings.navAdvanced', Icon: Wrench },
    ],
  },
];

const VALID_SECTIONS = new Set<FusionSettingsSectionId>([
  'general', 'voice', 'models', 'memory', 'vault', 'budget', 'notifications', 'connections', 'advanced',
]);
const WAKE_WORD_STORAGE_KEY = 'hi0.fusion.wakeWordEnabled';

function parseSectionParam(): FusionSettingsSectionId | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = new URLSearchParams(window.location.search).get('section')?.trim().toLowerCase();
    if (raw === 'personal') return 'memory';
    if (raw && VALID_SECTIONS.has(raw as FusionSettingsSectionId)) return raw as FusionSettingsSectionId;
  } catch { /* ignore */ }
  return null;
}

const hasExplicitSectionParam = (): boolean => parseSectionParam() !== null;
const resolveInitialSection = (): FusionSettingsSectionId => parseSectionParam() ?? 'general';

function readInitialWakeWordEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  const bridge = window.hi0Native?.fusion as { wakeWordEnabled?: boolean } | undefined;
  if (typeof bridge?.wakeWordEnabled === 'boolean') return bridge.wakeWordEnabled;
  try {
    return window.localStorage.getItem(WAKE_WORD_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function SettingsDisclosure({ title, onToggle, children }: { title: string; onToggle: (open: boolean) => void; children: ReactNode }) {
  return (
    <details className="hi0-fusion-disclosure" onToggle={(ev) => onToggle(ev.currentTarget.open)}>
      <summary className="hi0-fusion-disclosure__summary">
        <ChevronRight size={14} className="hi0-fusion-disclosure__chevron" aria-hidden="true" />
        <span>{title}</span>
      </summary>
      <div className="hi0-fusion-disclosure__body">{children}</div>
    </details>
  );
}

/**
 * Dedicated Native macOS/Windows Settings Window (`/?fusion=settings`).
 * Unified two-column macOS Settings shell (204px frosted sidebar + 640px calm content pane).
 */
export function FusionSettingsApp() {
  const { t, locale, setLocale } = useI18n();
  useI18nNamespace('settings');
  const docTheme = useDocumentTheme();
  useHubStatusPollingLifecycle(true);
  const hubStatus = useHubStatusAppSlice();

  const [section, setSection] = useState<FusionSettingsSectionId>(resolveInitialSection);
  const didAutoFocusModelsRef = useRef(false);
  const [themePref, setThemePref] = useState<'light' | 'dark' | 'system'>(() => {
    try {
      const saved = window.localStorage.getItem('hi0.theme');
      if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
    } catch { /* ignore */ }
    return 'system';
  });
  const [wakeWordEnabled, setWakeWordEnabled] = useState<boolean>(readInitialWakeWordEnabled);
  const [openDisclosures, setOpenDisclosures] = useState({ mcp: false, network: false, backup: false, diagnostics: false });
  const [resetConfirming, setResetConfirming] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetNotice, setResetNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  useEffect(() => {
    void loadI18nNamespace('settings');
  }, []);

  useEffect(() => {
    if (didAutoFocusModelsRef.current || !hubStatus.loaded) return;
    didAutoFocusModelsRef.current = true;
    if (hubStatus.needsOnboardingReset && !hasExplicitSectionParam()) {
      setSection('models');
    }
  }, [hubStatus.loaded, hubStatus.needsOnboardingReset]);

  useEffect(() => {
    document.title = `Hi0 ${t('fusion.settings.title')}`;
  }, [t]);

  useEffect(() => {
    const onNativeCommand = (ev: Event) => {
      const detail = (ev as CustomEvent<{ command?: string; enabled?: boolean }>).detail;
      if (detail?.command === 'set-wake-word' && typeof detail.enabled === 'boolean') {
        setWakeWordEnabled(detail.enabled);
        try { window.localStorage.setItem(WAKE_WORD_STORAGE_KEY, detail.enabled ? 'true' : 'false'); } catch { /* ignore */ }
      }
    };
    window.addEventListener('hi0-fusion-command', onNativeCommand);
    return () => window.removeEventListener('hi0-fusion-command', onNativeCommand);
  }, []);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'w') {
        ev.preventDefault();
        window.hi0Native?.fusion?.closeOrHideWindow('settings');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleThemePrefChange = useCallback((next: string) => {
    const pref = next === 'light' || next === 'dark' ? next : 'system';
    setThemePref(pref);
    try { window.localStorage.setItem('hi0.theme', pref); } catch { /* ignore */ }
    const resolved = pref === 'system' ? (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : pref;
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.hi0Theme = resolved;
    document.documentElement.style.colorScheme = resolved;
    window.hi0Native?.setTheme?.(pref);
  }, []);

  const handleLanguageChange = useCallback(
    (next: string) => void setLocale((next === 'en' ? 'en' : 'zh-Hans') as LocaleId, { persist: true }),
    [setLocale],
  );

  const handleWakeWordChange = useCallback((checked: boolean) => {
    setWakeWordEnabled(checked);
    try { window.localStorage.setItem(WAKE_WORD_STORAGE_KEY, checked ? 'true' : 'false'); } catch { /* ignore */ }
    window.hi0Native?.fusion?.setWakeWordEnabled?.(checked);
  }, []);

  const handleOpenSpaceFinder = useCallback(async () => {
    if (!(await openInFinder())) window.hi0Native?.openLogsFolder?.();
  }, []);

  const handleResetEnvironment = useCallback(async () => {
    setResetting(true);
    const res = await hubMutate('/api/vm/reset', { method: 'POST', json: {} });
    setResetting(false);
    setResetConfirming(false);
    setResetNotice(
      res.ok
        ? { tone: 'ok', text: t('fusion.settings.advanced.resetDone') }
        : { tone: 'error', text: res.error || t('fusion.settings.advanced.resetFailed') },
    );
  }, [t]);

  const themeOptions = useMemo(
    () => [
      { value: 'light', label: t('fusion.settings.general.themeLight') },
      { value: 'dark', label: t('fusion.settings.general.themeDark') },
      { value: 'system', label: t('fusion.settings.general.themeSystem') },
    ],
    [t],
  );
  const languageOptions = useMemo(() => [{ value: 'zh-Hans', label: '简体中文' }, { value: 'en', label: 'English' }], []);
  const isPersonalSection = section === 'memory' || section === 'vault' || section === 'budget' || section === 'notifications';
  const startDrag = (ev: { button: number }) => { if (ev.button === 0) window.hi0Native?.startWindowDrag?.(); };

  return (
    <div className="hi0-fusion-settings" data-testid="fusion-settings-window">
      <aside className="hi0-fusion-settings__sidebar" aria-label={t('fusion.settings.title')}>
        <div className="hi0-fusion-settings__drag-top" onMouseDown={startDrag} />
        <nav className="hi0-fusion-settings__nav" role="tablist" aria-orientation="vertical">
          {NAV_GROUPS.map((group) => (
            <div key={group.labelKey} className="hi0-fusion-settings__group">
              <div className="hi0-fusion-settings__group-label">{t(group.labelKey)}</div>
              {group.items.map(({ id, labelKey, Icon }) => (
                <ChromeButton
                  key={id}
                  role="tab"
                  aria-selected={section === id}
                  className="hi0-fusion-settings__nav-item"
                  data-active={section === id ? 'true' : 'false'}
                  data-testid={`fusion-settings-nav-${id}`}
                  onClick={() => setSection(id)}
                >
                  <Icon size={15} strokeWidth={1.85} aria-hidden />
                  <span className="hi0-fusion-settings__nav-label">{t(labelKey)}</span>
                </ChromeButton>
              ))}
            </div>
          ))}
        </nav>
      </aside>

      <main className="hi0-fusion-settings__main">
        <div className="hi0-fusion-settings__main-drag" onMouseDown={startDrag} />
        <div className="hi0-fusion-settings__pane" data-section={section}>
          {section === 'general' ? (
            <section className="hi0-fusion-personal-section" data-testid="fusion-settings-general">
              <div className="hi0-fusion-pane-head"><h1 className="hi0-fusion-pane-title">{t('fusion.settings.navGeneral')}</h1></div>
              <div className="hi0-fusion-settings-card">
                <h2 className="hi0-fusion-settings-card__label">{t('fusion.settings.general.appearanceTitle')}</h2>
                <div className="hi0-fusion-settings-row">
                  <span className="hi0-fusion-settings-row__title">{t('fusion.settings.general.themeLabel')}</span>
                  <SegmentedControl label={t('fusion.settings.general.themeLabel')} options={themeOptions} value={themePref} onValueChange={handleThemePrefChange} />
                </div>
                <div className="hi0-fusion-settings-row">
                  <span className="hi0-fusion-settings-row__title">{t('fusion.settings.general.languageLabel')}</span>
                  <SegmentedControl label={t('fusion.settings.general.languageLabel')} options={languageOptions} value={locale} onValueChange={handleLanguageChange} />
                </div>
              </div>
              <div className="hi0-fusion-settings-card">
                <h2 className="hi0-fusion-settings-card__label">{t('fusion.settings.general.shortcutsTitle')}</h2>
                <div className="hi0-fusion-settings-row"><span className="hi0-fusion-settings-row__title">{t('fusion.settings.general.shortcutVoice')}</span><kbd className="hi0-fusion-kbd">⌃⌥Space</kbd></div>
                <div className="hi0-fusion-settings-row"><span className="hi0-fusion-settings-row__title">{t('fusion.settings.general.shortcutPanel')}</span><kbd className="hi0-fusion-kbd">⌃⌥K</kbd></div>
                <div className="hi0-fusion-settings-row"><span className="hi0-fusion-settings-row__title">{t('fusion.settings.general.shortcutTypeDesc')}</span><kbd className="hi0-fusion-kbd">{t('fusion.settings.general.shortcutType')}</kbd></div>
                <div className="hi0-fusion-settings-row"><span className="hi0-fusion-settings-row__title">{t('fusion.settings.general.shortcutSettings')}</span><kbd className="hi0-fusion-kbd">⌘,</kbd></div>
              </div>
            </section>
          ) : section === 'voice' ? (
            <section className="hi0-fusion-personal-section" data-testid="fusion-settings-voice">
              <div className="hi0-fusion-pane-head"><h1 className="hi0-fusion-pane-title">{t('fusion.settings.navVoice')}</h1></div>
              <div className="hi0-fusion-settings-card">
                <div className="hi0-fusion-settings-row">
                  <div className="hi0-fusion-settings-row__text">
                    <span className="hi0-fusion-settings-row__title">{t('fusion.settings.voice.wakeWordTitle')}</span>
                    <span className="hi0-fusion-settings-row__sub">{t('fusion.settings.voice.wakeWordDesc')}</span>
                  </div>
                  <Switch aria-label={t('fusion.settings.voice.wakeWordTitle')} checked={wakeWordEnabled} onCheckedChange={handleWakeWordChange} />
                </div>
              </div>
              <Suspense fallback={null}><LazyVoiceAndOrbSettingsSection theme={docTheme} /></Suspense>
            </section>
          ) : section === 'models' ? (
            <section className="hi0-fusion-personal-section" data-testid="fusion-settings-models">
              <div className="hi0-fusion-pane-head"><h1 className="hi0-fusion-pane-title">{t('fusion.settings.navModels')}</h1></div>
              <Suspense fallback={null}><LazyAgentModelsSettingsSection active /></Suspense>
            </section>
          ) : isPersonalSection ? (
            <FusionPersonalSettingsPanel section={section} />
          ) : section === 'connections' ? (
            <section className="hi0-fusion-personal-section" data-testid="fusion-settings-connections">
              <div className="hi0-fusion-pane-head"><h1 className="hi0-fusion-pane-title">{t('fusion.settings.navConnections')}</h1></div>
              <Suspense fallback={null}><LazyConnectorsSettingsSection active /></Suspense>
              <SettingsDisclosure title={t('fusion.settings.connections.mcpSummary')} onToggle={(open) => setOpenDisclosures((p) => ({ ...p, mcp: open }))}>
                <p className="hi0-fusion-pane-sub">{t('fusion.settings.connections.mcpDesc')}</p>
                <Suspense fallback={null}><LazyExternalMcpSettingsSection active={openDisclosures.mcp} /></Suspense>
              </SettingsDisclosure>
            </section>
          ) : (
            <section className="hi0-fusion-personal-section" data-testid="fusion-settings-advanced">
              <div className="hi0-fusion-pane-head"><h1 className="hi0-fusion-pane-title">{t('fusion.settings.navAdvanced')}</h1></div>
              <div className="hi0-fusion-settings-card">
                <div className="hi0-fusion-settings-row">
                  <div className="hi0-fusion-settings-row__text">
                    <span className="hi0-fusion-settings-row__title">{t('fusion.settings.advanced.workspaceTitle')}</span>
                    <span className="hi0-fusion-settings-row__sub">{hubStatus.workspaceDir || t('fusion.settings.advanced.workspaceDesc')}</span>
                  </div>
                  <Button size="sm" variant="secondary" onClick={() => void handleOpenSpaceFinder()}>
                    <FolderOpen size={13} aria-hidden="true" /><span>{t('fusion.settings.advanced.openFolder')}</span>
                  </Button>
                </div>
              </div>
              <SettingsDisclosure title={t('fusion.settings.advanced.networkSummary')} onToggle={(open) => setOpenDisclosures((p) => ({ ...p, network: open }))}>
                <Suspense fallback={null}><LazyNetworkSettingsSection active={openDisclosures.network} /></Suspense>
              </SettingsDisclosure>
              <SettingsDisclosure title={t('fusion.settings.advanced.backupSummary')} onToggle={(open) => setOpenDisclosures((p) => ({ ...p, backup: open }))}>
                <Suspense fallback={null}>
                  <LazyDataBackupSettingsSection active={openDisclosures.backup} onOpenProviderSettings={() => setSection('models')} onOpenConnectorSettings={() => setSection('connections')} />
                </Suspense>
              </SettingsDisclosure>
              <SettingsDisclosure title={t('fusion.settings.advanced.diagnosticsSummary')} onToggle={(open) => setOpenDisclosures((p) => ({ ...p, diagnostics: open }))}>
                <Suspense fallback={null}><LazyDiagnosticsSettingsSection active={openDisclosures.diagnostics} onOpenMcpSettings={() => setSection('connections')} /></Suspense>
              </SettingsDisclosure>
              <div className="hi0-fusion-settings-card">
                <div className="hi0-fusion-settings-row">
                  <div className="hi0-fusion-settings-row__text">
                    <span className="hi0-fusion-settings-row__title">{t('fusion.settings.advanced.resetTitle')}</span>
                    <span className="hi0-fusion-settings-row__sub">{t('fusion.settings.advanced.resetDesc')}</span>
                  </div>
                  {resetConfirming ? (
                    <div className="hi0-fusion-personal-item__actions">
                      <Button size="sm" variant="danger" disabled={resetting} onClick={() => void handleResetEnvironment()}>{t('fusion.settings.advanced.resetConfirm')}</Button>
                      <Button size="sm" variant="ghost" disabled={resetting} onClick={() => setResetConfirming(false)}>{t('fusion.settings.advanced.resetCancel')}</Button>
                    </div>
                  ) : (
                    <Button size="sm" variant="secondary" disabled={resetting} onClick={() => setResetConfirming(true)}>{t('fusion.settings.advanced.resetAction')}</Button>
                  )}
                </div>
                {resetNotice ? <div className="hi0-fusion-personal-banner" data-tone={resetNotice.tone} role="status">{resetNotice.text}</div> : null}
              </div>
            </section>
          )}
        </div>
      </main>
    </div>
  );
}

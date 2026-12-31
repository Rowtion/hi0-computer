import './fusion-shell.css';
import { ArrowLeft, ArrowRight, Plus, RotateCw, X } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useState, type FormEvent } from 'react';
import { useI18n } from '../i18n';
import { hubMutate } from '../lib/hub-mutation';
import { Button, ChromeButton, IconButton, Input } from '../ui';
import type { BrowserTabItem } from '../components/hi0-browser-helpers';
import { useFusionControlEvents } from './useFusionControlEvents';

const LazyHostBrowserViewport = lazy(() =>
  import('../components/HostBrowserViewport').then((m) => ({ default: m.HostBrowserViewport })),
);

/**
 * Layer 2A of Hi0 Native Fusion (`/?fusion=browser`).
 * Pure native macOS/Windows window hosting the real full-bleed Host GPU Browser
 * (Quality 95, `passivePreview=false`) with `✦` identity badge, AI active salt-lake
 * cyan breathing rim, and millisecond human takeover via InputArbiter.
 */
export function FusionBrowserApp() {
  const { t } = useI18n();
  const control = useFusionControlEvents({ clientId: 'fusion-browser-window' });
  const [tabs, setTabs] = useState<readonly BrowserTabItem[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState('');
  const [urlEditing, setUrlEditing] = useState(false);

  const activeTab = tabs.find((tb) => tb.id === activeTabId) ?? tabs[0] ?? null;
  const aiActive = control.controlState === 'AGENT_CONTROL' && Boolean(control.agentActivity);
  const isHumanControl = control.controlState !== 'AGENT_CONTROL';

  useEffect(() => {
    if (!urlEditing && activeTab?.url) {
      setUrlInput(activeTab.url);
    }
  }, [activeTab?.url, urlEditing]);

  useEffect(() => {
    const tabTitle = activeTab?.title?.trim() || '';
    const roleTitle = t('fusion.browser.title');
    document.title = tabTitle ? `✦ ${tabTitle} · ${roleTitle}` : `✦ ${roleTitle}`;
    window.hi0Native?.fusion?.updateWindowState({
      windowId: 'browser',
      title: tabTitle,
      activeAiControl: aiActive,
    });
  }, [activeTab?.title, aiActive, t]);

  const handleNavigate = useCallback(
    async (ev: FormEvent) => {
      ev.preventDefault();
      const raw = urlInput.trim();
      if (!raw) return;
      setUrlEditing(false);
      await hubMutate('/api/browser/navigate', {
        method: 'POST',
        json: { url: raw, ...(activeTab?.id ? { targetId: activeTab.id } : {}) },
      });
    },
    [activeTab?.id, urlInput],
  );

  const handleHistory = useCallback(
    async (action: 'back' | 'forward' | 'reload') => {
      await hubMutate('/api/browser/history', {
        method: 'POST',
        json: { action, ...(activeTab?.id ? { targetId: activeTab.id } : {}) },
      });
    },
    [activeTab?.id],
  );

  const handleNewTab = useCallback(async () => {
    await hubMutate('/api/browser/tabs/new', { method: 'POST', json: {} });
  }, []);

  const handleActivateTab = useCallback(async (tabId: string) => {
    await hubMutate('/api/browser/tabs/activate', { method: 'POST', json: { targetId: tabId } });
  }, []);

  const handleCloseTab = useCallback(async (tabId: string) => {
    await hubMutate('/api/browser/tabs/close', { method: 'POST', json: { targetId: tabId } });
  }, []);

  const handleHumanTakeover = useCallback(async () => {
    if (control.controlState === 'AGENT_CONTROL') {
      await hubMutate('/api/control/takeover', {
        method: 'POST',
        json: { clientId: 'fusion-browser-window', locked: true },
      });
    }
  }, [control.controlState]);

  const handleHandback = useCallback(async () => {
    await hubMutate('/api/control/handback', {
      method: 'POST',
      json: { clientId: 'fusion-browser-window' },
    });
  }, []);

  return (
    <div
      className="hi0-fusion-native-win"
      data-ai-active={aiActive ? 'true' : 'false'}
      data-testid="fusion-browser-window"
    >
      {tabs.length > 0 ? (
        <div className="hi0-fusion-browser-tabs" role="tablist">
          {tabs.map((tab) => (
            <ChromeButton
              key={tab.id}
              role="tab"
              aria-selected={tab.id === activeTab?.id}
              data-active={tab.id === activeTab?.id ? 'true' : 'false'}
              className="hi0-fusion-browser-tab"
              onClick={() => void handleActivateTab(tab.id)}
            >
              <span className="hi0-fusion-browser-tab__title">{tab.title || tab.url}</span>
              <span
                role="button"
                tabIndex={-1}
                aria-label={t('common.close')}
                onClick={(ev) => {
                  ev.stopPropagation();
                  void handleCloseTab(tab.id);
                }}
              >
                <X size={11} aria-hidden="true" />
              </span>
            </ChromeButton>
          ))}
          <IconButton size="sm" variant="ghost" aria-label={t('fusion.browser.newTab')} title={t('fusion.browser.newTab')} onClick={() => void handleNewTab()}>
            <Plus size={13} aria-hidden="true" />
          </IconButton>
        </div>
      ) : null}

      <form className="hi0-fusion-browser-bar" onSubmit={(ev) => void handleNavigate(ev)}>
        <IconButton size="sm" variant="ghost" aria-label={t('fusion.browser.back')} title={t('fusion.browser.back')} onClick={() => void handleHistory('back')}>
          <ArrowLeft size={14} aria-hidden="true" />
        </IconButton>
        <IconButton size="sm" variant="ghost" aria-label={t('fusion.browser.forward')} title={t('fusion.browser.forward')} onClick={() => void handleHistory('forward')}>
          <ArrowRight size={14} aria-hidden="true" />
        </IconButton>
        <IconButton size="sm" variant="ghost" aria-label={t('fusion.browser.reload')} title={t('fusion.browser.reload')} onClick={() => void handleHistory('reload')}>
          <RotateCw size={13} aria-hidden="true" />
        </IconButton>

        <div className="hi0-fusion-browser-omnibar-wrap">
          <Input
            label={t('fusion.browser.urlPlaceholder')}
            hideLabel
            className="hi0-fusion-browser-omnibar"
            value={urlInput}
            onFocus={() => setUrlEditing(true)}
            onBlur={() => setUrlEditing(false)}
            onChange={(ev) => setUrlInput(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter' && (ev.nativeEvent.isComposing || ev.keyCode === 229)) {
                ev.preventDefault();
              }
            }}
            placeholder={t('fusion.browser.urlPlaceholder')}
          />
        </div>

        <span className="hi0-fusion-control-pill" data-human={isHumanControl ? 'true' : 'false'}>
          {isHumanControl ? t('fusion.browser.humanControl') : t('fusion.browser.aiActive')}
        </span>

        {isHumanControl ? (
          <Button size="sm" variant="primary" onClick={() => void handleHandback()}>
            {t('fusion.browser.handback')}
          </Button>
        ) : null}
      </form>

      <div
        className="hi0-fusion-native-stage"
        onPointerDown={() => {
          if (control.controlState === 'AGENT_CONTROL') {
            void handleHumanTakeover();
          }
        }}
      >
        <Suspense fallback={null}>
          <LazyHostBrowserViewport
            interactive={isHumanControl}
            passivePreview={false}
            clientId="fusion-browser-window"
            reconnectWakeKey={control.controlState}
            onStateChange={(st) => {
              if (Array.isArray(st.tabs)) {
                setTabs(st.tabs);
              }
              if (st.activeTabId) {
                setActiveTabId(st.activeTabId);
              }
            }}
            onInteract={() => void handleHumanTakeover()}
          />
        </Suspense>
      </div>
    </div>
  );
}

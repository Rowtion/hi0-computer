import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  RefreshCw,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { Badge, Button, ChromeButton, DisclosureButton, OverlayDialog, SegmentedControl } from '../ui';
import { useI18n, type MessageKey } from '../i18n';
import { ProviderBrandIcon } from './ProviderBrandIcon';
import {
  classifyLatencyTone,
  DEFAULT_MANAGED_PROVIDER_PRESETS,
  formatContextWindowTag,
  isCustomRelayProviderId,
  mergeProviderPresets,
  type ManagedBuiltinProviderId,
  type ManagedProviderId,
  type ManagedProviderPreset,
  type ManagedProviderPublicConfig,
} from './types';
import {
  fetchManagedProviderModels,
  listConnectedManagedProviders,
  quickSwitchManagedModel,
  useManagedAgent,
  type ConnectedManagedProviderCard,
} from './useManagedAgent';

const STAGE_PROVIDER_KEYS: Partial<Record<ManagedBuiltinProviderId, MessageKey>> = {
  anthropic: 'settings.agent.provider.anthropic',
  openai: 'settings.agent.provider.openai',
  gemini: 'settings.agent.provider.gemini',
  gateway: 'settings.agent.provider.gateway',
  openrouter: 'settings.agent.provider.openrouter',
  deepseek: 'settings.agent.provider.deepseek',
  zai: 'settings.agent.provider.zai',
  moonshot: 'settings.agent.provider.moonshot',
  qwen: 'settings.agent.provider.qwen',
  ollama: 'settings.agent.provider.ollama',
  lmstudio: 'settings.agent.provider.lmstudio',
  custom: 'settings.agent.provider.custom',
  codex: 'settings.agent.provider.codex',
  grok: 'settings.agent.provider.grok',
};

export interface StageModelPopoverProps {
  modelLabel?: string;
  placement?: 'bottom' | 'top';
  compact?: boolean;
  defaultOpen?: boolean;
  configOverride?: ManagedProviderPublicConfig;
  presetsOverride?: readonly ManagedProviderPreset[];
  onManageProviders?: () => void;
}

export function StageModelPopover({
  modelLabel,
  placement = 'bottom',
  compact = false,
  defaultOpen = false,
  configOverride,
  presetsOverride,
  onManageProviders,
}: StageModelPopoverProps) {
  const { t } = useI18n();
  const managed = useManagedAgent(false);

  const config = configOverride ?? managed.config;
  const presets = useMemo(
    () => mergeProviderPresets(DEFAULT_MANAGED_PROVIDER_PRESETS, presetsOverride ?? managed.presets),
    [presetsOverride, managed.presets],
  );

  const connectedCards = useMemo(
    () =>
      listConnectedManagedProviders(
        config,
        presets,
        managed.discoveredModelsByProvider,
        managed.latencyByProvider,
      ),
    [config, presets, managed.discoveredModelsByProvider, managed.latencyByProvider],
  );

  const rootRef = useRef<HTMLDivElement | null>(null);
  const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const groupsRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(defaultOpen);
  const [query, setQuery] = useState('');
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [resolvedPlacement, setResolvedPlacement] = useState<'bottom' | 'top'>(placement);
  const [hAlign, setHAlign] = useState<'left' | 'right'>('left');
  const [refreshingProviderId, setRefreshingProviderId] = useState<string | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

  const effortValue: 'auto_fast' | 'medium' | 'high' =
    config.effortMode === 'medium' || config.effortMode === 'high'
      ? config.effortMode
      : 'auto_fast';

  const effortOptions = useMemo(
    () => [
      { value: 'auto_fast', label: t('settings.agent.effort.auto_fast') },
      { value: 'medium', label: t('settings.agent.effort.medium') },
      { value: 'high', label: t('settings.agent.effort.high') },
    ],
    [t],
  );

  useLayoutEffect(() => {
    if (!open || typeof window === 'undefined' || !rootRef.current) {
      setResolvedPlacement(placement);
      setHAlign('left');
      return;
    }
    const rect = rootRef.current.getBoundingClientRect();
    const estHeight = 360;
    const estWidth = Math.min(364, window.innerWidth - 36);
    const spaceBelow = window.innerHeight - rect.bottom - 16;
    const spaceAbove = rect.top - 16;

    if (placement === 'bottom' && spaceBelow < estHeight && spaceAbove > spaceBelow) {
      setResolvedPlacement('top');
    } else if (placement === 'top' && spaceAbove < estHeight && spaceBelow > spaceAbove) {
      setResolvedPlacement('bottom');
    } else {
      setResolvedPlacement(placement);
    }

    setHAlign(rect.left + estWidth > window.innerWidth - 16 ? 'right' : 'left');
  }, [open, placement]);

  useEffect(() => {
    if (!open) return;
    const raf =
      typeof window !== 'undefined'
        ? window.requestAnimationFrame(() => {
            searchRef.current?.focus({ preventScroll: true });
          })
        : 0;
    const onPointerDown = (ev: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(ev.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('mousedown', onPointerDown);
      document.addEventListener('keydown', onKeyDown);
    }
    return () => {
      if (typeof window !== 'undefined' && raf) {
        window.cancelAnimationFrame(raf);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('mousedown', onPointerDown);
        document.removeEventListener('keydown', onKeyDown);
      }
    };
  }, [open]);

  const resolveCardTitle = (card: ConnectedManagedProviderCard): string => {
    if (card.isCustomRelay && card.label.trim()) return card.label.trim();
    const key = STAGE_PROVIDER_KEYS[card.id as ManagedBuiltinProviderId];
    return key ? t(key) : card.label;
  };

  const filteredGroups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return connectedCards
      .map((card) => {
        const providerTitle = resolveCardTitle(card);
        const providerMatches =
          !needle ||
          providerTitle.toLowerCase().includes(needle) ||
          card.id.toLowerCase().includes(needle);
        const models = providerMatches
          ? card.models
          : card.models.filter(
              (m) =>
                m.id.toLowerCase().includes(needle) ||
                (m.name && m.name.toLowerCase().includes(needle)),
            );
        return { card, providerTitle, models };
      })
      .filter((g) => g.models.length > 0);
  }, [connectedCards, query, t]);

  const flatVisibleItems = useMemo(() => {
    const items: Array<{ card: ConnectedManagedProviderCard; modelId: string }> = [];
    for (const { card, models } of filteredGroups) {
      const shouldCompactGroup =
        connectedCards.length > 1 &&
        !query.trim() &&
        !expandedGroups[card.id] &&
        models.length > 3;
      const visibleModels = shouldCompactGroup ? models.slice(0, 3) : models;
      for (const m of visibleModels) {
        items.push({ card, modelId: m.id });
      }
    }
    return items;
  }, [filteredGroups, connectedCards.length, query, expandedGroups]);

  useEffect(() => {
    setHighlightIdx(0);
  }, [query, open]);

  useEffect(() => {
    if (!open || !groupsRef.current) return;
    const el = groupsRef.current.querySelector<HTMLElement>('[data-highlighted="true"]');
    el?.scrollIntoView({ block: 'nearest' });
  }, [highlightIdx, open]);

  const activeCard = useMemo(
    () => connectedCards.find((c) => c.isActive) ?? connectedCards[0],
    [connectedCards],
  );
  const activeProviderId = activeCard?.id ?? config.activeProvider ?? 'anthropic';
  const activeDisplayModel =
    modelLabel?.trim() ||
    config.model?.trim() ||
    activeCard?.model ||
    'claude-sonnet-5-5';

  const handleSelectModel = (card: ConnectedManagedProviderCard, nextModel: string) => {
    setOpen(false);
    setQuery('');
    triggerRef.current?.focus({ preventScroll: true });
    void quickSwitchManagedModel({
      providerId: card.id,
      model: nextModel,
      baseUrl: card.baseUrl,
      ...(isCustomRelayProviderId(card.id) ? { protocol: card.protocol } : {}),
    });
  };

  const handleRefreshGroupModels = async (card: ConnectedManagedProviderCard) => {
    if (refreshingProviderId || card.authKind === 'oauth') return;
    setRefreshingProviderId(card.id);
    try {
      await fetchManagedProviderModels({
        providerId: card.id,
        baseUrl: card.baseUrl,
        ...(card.isCustomRelay ? { protocol: card.protocol } : {}),
      });
    } finally {
      setRefreshingProviderId(null);
    }
  };

  let runningItemIndex = 0;

  return (
    <div
      className={compact ? 'hi0-stmp hi0-stmp--compact' : 'hi0-stmp'}
      ref={(node) => {
        rootRef.current = node;
        setPortalContainer((prev) => (prev === node ? prev : node));
      }}
    >
      <ChromeButton
        ref={triggerRef}
        type="button"
        className="hi0-stmp__pill"
        data-action="stage-model-trigger"
        data-open={open ? 'true' : 'false'}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('managed.switcher.triggerAria', { model: activeDisplayModel })}
        onClick={() => setOpen((prev) => !prev)}
      >
        <ProviderBrandIcon
          providerId={activeProviderId}
          protocol={activeCard?.protocol}
          size={13}
          className="hi0-stmp__pill-ico"
        />
        <span className="hi0-stmp__pill-label">{activeDisplayModel}</span>
        <ChevronDown size={12} strokeWidth={2} aria-hidden="true" className="hi0-stmp__pill-chev" />
      </ChromeButton>

      <OverlayDialog
        open={open}
        onOpenChange={setOpen}
        modal={false}
        container={portalContainer}
        returnFocusRef={triggerRef}
        asChild
        aria-label={t('managed.switcher.dialogAria')}
        onOpenAutoFocus={(ev) => {
          ev.preventDefault();
          searchRef.current?.focus({ preventScroll: true });
        }}
        onPointerDownOutside={(ev) => {
          if (triggerRef.current?.contains(ev.target as Node)) {
            ev.preventDefault();
          }
        }}
      >
        <div
          className="hi0-stmp__popover"
          data-placement={resolvedPlacement}
          data-halign={hAlign}
        >
          <div className="hi0-stmp__search">
            <Search size={13.5} className="hi0-stmp__search-ico" aria-hidden="true" />
            <input
              ref={searchRef}
              type="text"
              className="hi0-stmp__search-input"
              value={query}
              placeholder={t('managed.switcher.searchPlaceholder')}
              aria-label={t('managed.switcher.searchPlaceholder')}
              spellCheck={false}
              autoComplete="off"
              onChange={(ev) => setQuery(ev.target.value)}
              onKeyDown={(ev) => {
                if (ev.key === 'Escape') {
                  ev.preventDefault();
                  ev.stopPropagation();
                  setOpen(false);
                  triggerRef.current?.focus({ preventScroll: true });
                  return;
                }
                if (ev.key === 'ArrowDown') {
                  ev.preventDefault();
                  if (flatVisibleItems.length > 0) {
                    setHighlightIdx((idx) => (idx + 1) % flatVisibleItems.length);
                  }
                  return;
                }
                if (ev.key === 'ArrowUp') {
                  ev.preventDefault();
                  if (flatVisibleItems.length > 0) {
                    setHighlightIdx(
                      (idx) => (idx - 1 + flatVisibleItems.length) % flatVisibleItems.length,
                    );
                  }
                  return;
                }
                if (ev.key === 'Home') {
                  ev.preventDefault();
                  setHighlightIdx(0);
                  return;
                }
                if (ev.key === 'End') {
                  ev.preventDefault();
                  if (flatVisibleItems.length > 0) {
                    setHighlightIdx(flatVisibleItems.length - 1);
                  }
                  return;
                }
                if (ev.key === 'Enter' && !ev.nativeEvent.isComposing) {
                  const picked = flatVisibleItems[highlightIdx] ?? flatVisibleItems[0];
                  if (picked) {
                    ev.preventDefault();
                    handleSelectModel(picked.card, picked.modelId);
                  }
                }
              }}
            />
            {query ? (
              <ChromeButton
                type="button"
                className="hi0-stmp__clear"
                aria-label={t('desktop.launcher.clearSearchAria')}
                onClick={() => {
                  setQuery('');
                  searchRef.current?.focus({ preventScroll: true });
                }}
              >
                <X size={12} aria-hidden="true" />
              </ChromeButton>
            ) : null}
          </div>

          <div className="hi0-stmp__groups" ref={groupsRef}>
            {filteredGroups.length === 0 ? (
              <div className="hi0-stmp__empty">{t('managed.switcher.noMatch')}</div>
            ) : (
              filteredGroups.map(({ card, providerTitle, models }) => {
                const shouldCompactGroup =
                  connectedCards.length > 1 &&
                  !query.trim() &&
                  !expandedGroups[card.id] &&
                  models.length > 3;
                const visibleModels = shouldCompactGroup ? models.slice(0, 3) : models;
                const hiddenCount = models.length - visibleModels.length;

                return (
                  <div
                    key={card.id}
                    className="hi0-stmp__group"
                    data-provider-group={card.id as ManagedProviderId}
                  >
                    <div className="hi0-stmp__group-head">
                      <span className="hi0-stmp__group-title">
                        <span className="hi0-stmp__mono" aria-hidden="true">
                          <ProviderBrandIcon
                            providerId={card.id}
                            protocol={card.protocol}
                            size={12.5}
                          />
                        </span>
                        <span>{providerTitle}</span>
                        {typeof card.lastLatencyMs === 'number' ? (
                          <Badge
                            size="sm"
                            tone={classifyLatencyTone(card.lastLatencyMs)}
                            className="hi0-stmp__tabular"
                          >
                            {t('settings.agent.latencyPill', { ms: card.lastLatencyMs })}
                          </Badge>
                        ) : null}
                      </span>

                      <span className="hi0-stmp__group-actions">
                        {hiddenCount > 0 ? (
                          <DisclosureButton
                            expanded={false}
                            className="hi0-stmp__more hi0-stmp__tabular"
                            aria-label={t('managed.modelPopover.showMoreModelsAria', {
                              count: hiddenCount,
                              provider: providerTitle,
                            })}
                            onClick={() =>
                              setExpandedGroups((prev) => ({ ...prev, [card.id]: true }))
                            }
                          >
                            +{hiddenCount}
                          </DisclosureButton>
                        ) : null}

                        {card.authKind !== 'oauth' ? (
                          <ChromeButton
                            type="button"
                            className="hi0-stmp__refresh"
                            data-action="refresh-provider-models"
                            disabled={refreshingProviderId === card.id}
                            aria-label={t('settings.agent.fetchModels')}
                            title={t('settings.agent.fetchModels')}
                            onClick={() => void handleRefreshGroupModels(card)}
                          >
                            <RefreshCw
                              size={11.5}
                              className={
                                refreshingProviderId === card.id ? 'hi0-stmp__spin' : undefined
                              }
                              aria-hidden="true"
                            />
                          </ChromeButton>
                        ) : null}
                      </span>
                    </div>

                    <div className="hi0-stmp__items">
                      {visibleModels.map((m) => {
                        const itemIdx = runningItemIndex++;
                        const isSelected = card.isActive && m.id === config.model;
                        const isHighlighted = itemIdx === highlightIdx;
                        const ctxTag = formatContextWindowTag(m.contextWindow);

                        return (
                          <ChromeButton
                            key={`${card.id}:${m.id}`}
                            type="button"
                            className="hi0-stmp__item"
                            data-selected={isSelected ? 'true' : 'false'}
                            data-highlighted={isHighlighted ? 'true' : 'false'}
                            data-model-id={m.id}
                            onMouseEnter={() => setHighlightIdx(itemIdx)}
                            onClick={() => handleSelectModel(card, m.id)}
                          >
                            <span className="hi0-stmp__item-left">
                              <span className="hi0-stmp__check" aria-hidden="true">
                                {isSelected ? <Check size={12.5} strokeWidth={2.4} /> : null}
                              </span>
                              <span className="hi0-stmp__model-id">{m.id}</span>
                            </span>

                            <span className="hi0-stmp__item-caps">
                              {ctxTag ? (
                                <span className="hi0-stmp__cap hi0-stmp__tabular">{ctxTag}</span>
                              ) : null}
                              {m.reasoning ? (
                                <span className="hi0-stmp__cap">
                                  {t('settings.agent.capThinking')}
                                </span>
                              ) : null}
                              {m.vision ? (
                                <span className="hi0-stmp__cap">
                                  {t('settings.agent.capVision')}
                                </span>
                              ) : null}
                            </span>
                          </ChromeButton>
                        );
                      })}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          <div className="hi0-stmp__footer">
            <div className="hi0-stmp__effort-row">
              <span className="hi0-stmp__effort-label">{t('settings.agent.effortLabel')}</span>
              <SegmentedControl
                label={t('settings.agent.effortLabel')}
                options={effortOptions}
                value={effortValue}
                onValueChange={(val) =>
                  void quickSwitchManagedModel({
                    effortMode: val as 'auto_fast' | 'medium' | 'high',
                  })
                }
              />
            </div>

            {onManageProviders ? (
              <Button
                size="sm"
                variant="ghost"
                className="hi0-stmp__manage-btn"
                data-action="manage-providers"
                onClick={() => {
                  setOpen(false);
                  onManageProviders();
                }}
              >
                <SlidersHorizontal size={12.5} aria-hidden="true" />
                <span>{t('managed.switcher.manageProviders')}</span>
              </Button>
            ) : null}
          </div>
        </div>
      </OverlayDialog>
    </div>
  );
}

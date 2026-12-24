import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Brain, Check, ChevronDown, Eye, RefreshCw, Search, X } from 'lucide-react';
import { Badge, Button } from '../ui';
import { useI18n } from '../i18n';
import {
  formatContextWindowTag,
  inferModelCapabilities,
  type ManagedModelInfo,
} from '../managed-agent/types';

export interface ModelPickerComboboxProps {
  label: string;
  value: string;
  onChange: (modelId: string) => void;
  models: readonly ManagedModelInfo[];
  placeholder?: string;
  fetching?: boolean;
  fetchError?: string | null;
  onFetchModels?: () => void | Promise<unknown>;
  defaultOpen?: boolean;
  compactTrigger?: boolean;
}

interface PortalPosition {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  placement: 'bottom' | 'top';
  listMaxHeight: number;
}

export function ModelCapabilityBadges({ info }: { info: ManagedModelInfo }) {
  const { t } = useI18n();
  const ctxTag = formatContextWindowTag(info.contextWindow);

  if (!ctxTag && !info.reasoning && !info.vision) return null;

  return (
    <span className="hi0-mpick__caps">
      {ctxTag ? (
        <Badge size="sm" tone="neutral" className="hi0-agset__tabular">
          {ctxTag}
        </Badge>
      ) : null}
      {info.reasoning ? (
        <Badge size="sm" tone="info" icon={<Brain size={10.5} />}>
          {t('settings.agent.capThinking')}
        </Badge>
      ) : null}
      {info.vision ? (
        <Badge size="sm" tone="neutral" icon={<Eye size={10.5} />}>
          {t('settings.agent.capVision')}
        </Badge>
      ) : null}
    </span>
  );
}

export function ModelPickerCombobox({
  label,
  value,
  onChange,
  models,
  placeholder = 'claude-sonnet-5-5',
  fetching = false,
  fetchError = null,
  onFetchModels,
  defaultOpen = false,
  compactTrigger = false,
}: ModelPickerComboboxProps) {
  const { t } = useI18n();
  const triggerId = useId();
  const listboxId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [open, setOpen] = useState(defaultOpen);
  const [query, setQuery] = useState('');
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [portalPos, setPortalPos] = useState<PortalPosition | null>(null);

  const activeInfo = useMemo(() => {
    const clean = value.trim();
    if (!clean) return null;
    const found = models.find((m) => m.id === clean);
    return found ?? inferModelCapabilities(clean);
  }, [models, value]);

  const trimmedQuery = query.trim();

  const filteredModels = useMemo(() => {
    if (!trimmedQuery) return models;
    const needle = trimmedQuery.toLowerCase();
    return models.filter(
      (m) =>
        m.id.toLowerCase().includes(needle) || (m.name && m.name.toLowerCase().includes(needle)),
    );
  }, [models, trimmedQuery]);

  const hasExactMatch = useMemo(() => {
    if (!trimmedQuery) return true;
    const needle = trimmedQuery.toLowerCase();
    return models.some((m) => m.id.toLowerCase() === needle);
  }, [models, trimmedQuery]);

  const customCandidate = !hasExactMatch && trimmedQuery ? trimmedQuery : null;

  const optionItems = useMemo(() => {
    const items: Array<
      | { kind: 'custom'; id: string; info: ManagedModelInfo }
      | { kind: 'model'; id: string; info: ManagedModelInfo }
    > = [];
    if (customCandidate) {
      items.push({
        kind: 'custom',
        id: customCandidate,
        info: inferModelCapabilities(customCandidate),
      });
    }
    for (const m of filteredModels) {
      items.push({ kind: 'model', id: m.id, info: m });
    }
    return items;
  }, [customCandidate, filteredModels]);

  const updatePortalPosition = useCallback(() => {
    if (typeof window === 'undefined' || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const pad = 12;
    const gap = 6;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(Math.max(rect.width, 320), vw - pad * 2);
    const left = Math.max(pad, Math.min(rect.left, vw - width - pad));
    const spaceBelow = vh - rect.bottom - pad - gap;
    const spaceAbove = rect.top - pad - gap;
    const flipTop = spaceBelow < 248 && spaceAbove > spaceBelow;
    const available = Math.max(170, flipTop ? spaceAbove : spaceBelow);
    const listMaxHeight = Math.max(120, Math.min(256, available - 68));

    setPortalPos(
      flipTop
        ? {
            left,
            width,
            bottom: Math.max(pad, vh - rect.top + gap),
            placement: 'top',
            listMaxHeight,
          }
        : {
            left,
            width,
            top: Math.max(pad, rect.bottom + gap),
            placement: 'bottom',
            listMaxHeight,
          },
    );
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional trigger dependencies to re-run hook when these values change
  useEffect(() => {
    setHighlightIdx(0);
  }, [trimmedQuery, open]);

  useLayoutEffect(() => {
    if (!open || typeof window === 'undefined') {
      setPortalPos(null);
      return;
    }
    updatePortalPosition();
  }, [open, updatePortalPosition]);

  useEffect(() => {
    if (!open) return;
    const raf =
      typeof window !== 'undefined'
        ? window.requestAnimationFrame(() => {
            updatePortalPosition();
            searchInputRef.current?.focus({ preventScroll: true });
          })
        : 0;
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node;
      if (rootRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const onScrollOrResize = (ev: Event) => {
      if (
        popoverRef.current &&
        ev.target instanceof Node &&
        popoverRef.current.contains(ev.target)
      ) {
        return;
      }
      updatePortalPosition();
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('mousedown', onPointerDown);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('scroll', onScrollOrResize, true);
      window.addEventListener('resize', onScrollOrResize);
    }
    return () => {
      if (typeof window !== 'undefined' && raf) {
        window.cancelAnimationFrame(raf);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('mousedown', onPointerDown);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('scroll', onScrollOrResize, true);
        window.removeEventListener('resize', onScrollOrResize);
      }
    };
  }, [open, updatePortalPosition]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional trigger dependencies to re-run hook when these values change
  useEffect(() => {
    if (!open || !listRef.current) return;
    const highlighted = listRef.current.querySelector<HTMLElement>('[data-highlighted="true"]');
    highlighted?.scrollIntoView({ block: 'nearest' });
  }, [highlightIdx, open]);

  const handleSelectModel = (nextModelId: string) => {
    const clean = nextModelId.trim();
    if (!clean) return;
    onChange(clean);
    setQuery('');
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };

  const liveCount = useMemo(() => models.filter((m) => m.source === 'live').length, [models]);

  const canPortal = typeof document !== 'undefined';

  const popoverNode = open ? (
    <div
      ref={popoverRef}
      className={
        canPortal ? 'hi0-mpick__popover hi0-mpick__popover--portal arc-ui' : 'hi0-mpick__popover'
      }
      data-placement={portalPos?.placement ?? 'bottom'}
      style={
        canPortal && portalPos
          ? {
              left: `${portalPos.left}px`,
              width: `${portalPos.width}px`,
              ...(portalPos.top !== undefined ? { top: `${portalPos.top}px` } : {}),
              ...(portalPos.bottom !== undefined ? { bottom: `${portalPos.bottom}px` } : {}),
            }
          : canPortal
            ? { visibility: 'hidden' }
            : undefined
      }
    >
      <div className="hi0-mpick__head">
        <div className="hi0-mpick__search-wrap">
          <Search size={13.5} className="hi0-mpick__search-ico" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="text"
            className="hi0-mpick__search-input"
            value={query}
            placeholder={t('settings.agent.modelSearchPlaceholder')}
            aria-label={t('settings.agent.modelSearchPlaceholder')}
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
                if (optionItems.length > 0) {
                  setHighlightIdx((idx) => (idx + 1) % optionItems.length);
                }
                return;
              }
              if (ev.key === 'ArrowUp') {
                ev.preventDefault();
                if (optionItems.length > 0) {
                  setHighlightIdx((idx) => (idx - 1 + optionItems.length) % optionItems.length);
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
                if (optionItems.length > 0) {
                  setHighlightIdx(optionItems.length - 1);
                }
                return;
              }
              if (ev.key === 'Enter' && !ev.nativeEvent.isComposing) {
                ev.preventDefault();
                const picked = optionItems[highlightIdx];
                if (picked) {
                  handleSelectModel(picked.id);
                } else if (trimmedQuery) {
                  handleSelectModel(trimmedQuery);
                }
              }
            }}
          />
          {query ? (
            <button
              type="button"
              className="hi0-mpick__clear"
              aria-label={t('desktop.launcher.clearSearchAria')}
              onClick={() => {
                setQuery('');
                searchInputRef.current?.focus({ preventScroll: true });
              }}
            >
              <X size={12.5} aria-hidden="true" />
            </button>
          ) : null}
        </div>

        {onFetchModels ? (
          <Button
            size="sm"
            variant="secondary"
            loading={fetching}
            data-action="fetch-models"
            onClick={() => void onFetchModels()}
          >
            <RefreshCw size={12} aria-hidden="true" />
            <span>
              {fetching ? t('settings.agent.fetchingModels') : t('settings.agent.fetchModels')}
            </span>
            {liveCount > 0 && !fetching ? (
              <span className="hi0-mpick__live-count hi0-agset__tabular">{liveCount}</span>
            ) : null}
          </Button>
        ) : null}
      </div>

      {fetchError ? (
        <div className="hi0-mpick__error" role="alert">
          {fetchError}
        </div>
      ) : null}

      <div
        ref={listRef}
        id={listboxId}
        role="listbox"
        aria-label={label}
        className="hi0-mpick__list"
        style={portalPos ? { maxHeight: `${portalPos.listMaxHeight}px` } : undefined}
      >
        {optionItems.length === 0 ? (
          <div className="hi0-mpick__empty">{t('settings.agent.modelEmptyHint')}</div>
        ) : (
          optionItems.map((item, idx) => {
            const selected = item.id === value.trim();
            const highlighted = idx === highlightIdx;

            return (
              <button
                key={`${item.kind}:${item.id}`}
                type="button"
                role="option"
                aria-selected={selected}
                data-highlighted={highlighted ? 'true' : 'false'}
                data-custom-option={item.kind === 'custom' ? 'true' : undefined}
                className="hi0-mpick__option"
                onMouseEnter={() => setHighlightIdx(idx)}
                onClick={() => handleSelectModel(item.id)}
              >
                <span className="hi0-mpick__opt-left">
                  <span className="hi0-mpick__check" aria-hidden="true">
                    {selected ? <Check size={13} strokeWidth={2.3} /> : null}
                  </span>
                  <span className="hi0-mpick__opt-id">
                    {item.kind === 'custom'
                      ? t('settings.agent.useCustomModel', { model: item.id })
                      : item.id}
                  </span>
                  {item.kind === 'model' && item.info.source === 'live' ? (
                    <span className="hi0-mpick__live-dot" title="Live" aria-hidden="true" />
                  ) : null}
                </span>

                <ModelCapabilityBadges info={item.info} />
              </button>
            );
          })
        )}
      </div>
    </div>
  ) : null;

  return (
    <div className="hi0-mpick" ref={rootRef}>
      <label className="hi0-mpick__label" htmlFor={triggerId}>
        {label}
      </label>

      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={listboxId}
        className="hi0-mpick__trigger"
        data-open={open ? 'true' : 'false'}
        onClick={() => setOpen((prev) => !prev)}
        onKeyDown={(ev) => {
          if (ev.key === 'ArrowDown' && !open) {
            ev.preventDefault();
            setOpen(true);
          } else if (ev.key === 'Escape' && open) {
            ev.preventDefault();
            ev.stopPropagation();
            setOpen(false);
          }
        }}
      >
        <span
          className={
            value.trim() ? 'hi0-mpick__value' : 'hi0-mpick__value hi0-mpick__value--placeholder'
          }
        >
          {value.trim() || placeholder}
        </span>

        <span className="hi0-mpick__trigger-right">
          {!compactTrigger && activeInfo ? <ModelCapabilityBadges info={activeInfo} /> : null}
          <ChevronDown
            size={14}
            strokeWidth={1.9}
            className="hi0-mpick__chevron"
            aria-hidden="true"
          />
        </span>
      </button>

      {popoverNode ? (canPortal ? createPortal(popoverNode, document.body) : popoverNode) : null}
    </div>
  );
}

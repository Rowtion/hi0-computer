import { useEffect, useId, useMemo, useRef, useState } from 'react';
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
}: ModelPickerComboboxProps) {
  const { t } = useI18n();
  const triggerId = useId();
  const listboxId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [open, setOpen] = useState(defaultOpen);
  const [query, setQuery] = useState('');
  const [highlightIdx, setHighlightIdx] = useState(0);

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
        m.id.toLowerCase().includes(needle) ||
        (m.name && m.name.toLowerCase().includes(needle)),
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

  useEffect(() => {
    setHighlightIdx(0);
  }, [trimmedQuery, open]);

  useEffect(() => {
    if (!open) return;
    const raf =
      typeof window !== 'undefined'
        ? window.requestAnimationFrame(() => {
            searchInputRef.current?.focus({ preventScroll: true });
          })
        : 0;
    const onPointerDown = (ev: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(ev.target as Node)) {
        setOpen(false);
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('mousedown', onPointerDown);
    }
    return () => {
      if (typeof window !== 'undefined' && raf) {
        window.cancelAnimationFrame(raf);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('mousedown', onPointerDown);
      }
    };
  }, [open]);

  const handleSelectModel = (nextModelId: string) => {
    const clean = nextModelId.trim();
    if (!clean) return;
    onChange(clean);
    setQuery('');
    setOpen(false);
  };

  const liveCount = useMemo(
    () => models.filter((m) => m.source === 'live').length,
    [models],
  );

  return (
    <div className="hi0-mpick" ref={rootRef}>
      <label className="hi0-mpick__label" htmlFor={triggerId}>
        {label}
      </label>

      <button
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
          {activeInfo ? <ModelCapabilityBadges info={activeInfo} /> : null}
          <ChevronDown size={14} strokeWidth={1.9} className="hi0-mpick__chevron" aria-hidden="true" />
        </span>
      </button>

      {open ? (
        <div className="hi0-mpick__popover">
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
                      setHighlightIdx(
                        (idx) => (idx - 1 + optionItems.length) % optionItems.length,
                      );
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

          <div id={listboxId} role="listbox" aria-label={label} className="hi0-mpick__list">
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
      ) : null}
    </div>
  );
}

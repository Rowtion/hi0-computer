import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Search } from 'lucide-react';
import { Combobox } from '../ui';
import { useI18n } from '../i18n';
import {
  formatTimezoneDisplayLabel,
  getSupportedTimezoneOptions,
  isValidTimezone,
  type TimezoneOption,
} from './schedule-recurrence';

interface TimezoneComboboxProps {
  value: string;
  onChange: (nextTimezone: string) => void;
  label: string;
  error?: string | null;
  disabled?: boolean;
}

const MAX_VISIBLE_OPTIONS = 60;

export function TimezoneCombobox({
  value,
  onChange,
  label,
  error,
  disabled = false,
}: TimezoneComboboxProps) {
  const { t } = useI18n();
  const inputId = useId();
  const errorId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState(() => formatTimezoneDisplayLabel(value));
  const [editing, setEditing] = useState(false);

  const allOptions = useMemo(() => getSupportedTimezoneOptions(), []);

  useEffect(() => {
    if (!editing) {
      setQuery(formatTimezoneDisplayLabel(value));
    }
  }, [value, editing]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (ev: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(ev.target as Node)) {
        setOpen(false);
        setEditing(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [open]);

  const trimmedQuery = query.trim();

  const filteredOptions = useMemo<readonly TimezoneOption[]>(() => {
    if (!editing || !trimmedQuery) {
      return allOptions.slice(0, MAX_VISIBLE_OPTIONS);
    }
    const q = trimmedQuery.toLowerCase();
    const matches: TimezoneOption[] = [];
    for (const opt of allOptions) {
      if (opt.searchText.includes(q)) {
        matches.push(opt);
        if (matches.length >= MAX_VISIBLE_OPTIONS) break;
      }
    }
    return matches;
  }, [allOptions, editing, trimmedQuery]);

  const handleSelectOption = (opt: TimezoneOption) => {
    onChange(opt.id);
    setQuery(opt.displayLabel);
    setEditing(false);
    setOpen(false);
  };

  const commitTypedValue = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      onChange('');
      return;
    }
    const exactMatch = allOptions.find(
      (opt) =>
        opt.id.toLowerCase() === trimmed.toLowerCase() ||
        opt.displayLabel.toLowerCase() === trimmed.toLowerCase(),
    );
    if (exactMatch) {
      onChange(exactMatch.id);
      setQuery(exactMatch.displayLabel);
      return;
    }
    // Strip trailing " (UTC...)" if user edited a display label
    const stripped = trimmed.replace(/\s*\(UTC[^)]*\)\s*$/i, '').trim();
    if (isValidTimezone(stripped)) {
      onChange(stripped);
      setQuery(formatTimezoneDisplayLabel(stripped));
      return;
    }
    // Propagate invalid value so inline validation rejects it instead of silently falling back
    onChange(trimmed);
  };

  const hasError = Boolean(error);

  return (
    <Combobox.Root
      open={open}
      itemCount={filteredOptions.length}
      resetKey={trimmedQuery}
      onSelectIndex={(idx) => {
        const picked = filteredOptions[idx];
        if (picked) {
          handleSelectOption(picked);
        } else {
          commitTypedValue(query);
          setEditing(false);
          setOpen(false);
        }
      }}
      onDismiss={() => {
        setOpen(false);
        setEditing(false);
        setQuery(formatTimezoneDisplayLabel(value));
      }}
    >
      <div className="hi0-qs-tz" ref={rootRef}>
        <label className="hi0-qs-field__label" htmlFor={inputId}>
          {label}
        </label>
        <div
          className="hi0-qs-tz__control"
          data-open={open ? 'true' : 'false'}
          data-invalid={hasError ? 'true' : 'false'}
        >
          <Search size={14} className="hi0-qs-tz__icon" aria-hidden="true" />
          <Combobox.Input
            ref={inputRef}
            id={inputId}
            className="hi0-qs-tz__input"
            value={query}
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
            placeholder={t('activity.queue.scheduleForm.timezonePlaceholder')}
            aria-invalid={hasError ? true : undefined}
            aria-describedby={hasError ? errorId : undefined}
            onFocus={() => {
              if (disabled) return;
              setOpen(true);
              setEditing(true);
              inputRef.current?.select();
            }}
            onChange={(ev) => {
              const nextText = ev.target.value;
              setQuery(nextText);
              setEditing(true);
              setOpen(true);
              const trimmed = nextText.trim();
              const exact = allOptions.find(
                (opt) =>
                  opt.id.toLowerCase() === trimmed.toLowerCase() ||
                  opt.displayLabel.toLowerCase() === trimmed.toLowerCase(),
              );
              if (exact) {
                onChange(exact.id);
              } else {
                onChange(trimmed);
              }
            }}
            onBlur={() => {
              // Defer slightly so clicking a listbox option fires before blur commits
              window.setTimeout(() => {
                if (rootRef.current?.contains(document.activeElement)) return;
                commitTypedValue(inputRef.current?.value ?? query);
                setEditing(false);
                setOpen(false);
              }, 120);
            }}
          />
          <ChevronDown size={14} className="hi0-qs-tz__chevron" aria-hidden="true" />
        </div>

        {open ? (
          <Combobox.List
            label={label}
            className="hi0-qs-tz__list"
            onMouseDown={(ev) => {
              // Prevent input blur before option click
              ev.preventDefault();
            }}
          >
            {filteredOptions.length === 0 ? (
              <div className="hi0-qs-tz__empty">
                {t('activity.queue.scheduleForm.timezoneNoResults')}
              </div>
            ) : (
              filteredOptions.map((opt, idx) => {
                const selected = opt.id.toLowerCase() === value.trim().toLowerCase();
                return (
                  <Combobox.Option
                    key={opt.id}
                    index={idx}
                    selected={selected}
                    className="hi0-qs-tz__option"
                    onClick={() => handleSelectOption(opt)}
                  >
                    <span className="hi0-qs-tz__option-check" aria-hidden="true">
                      {selected ? <Check size={13} strokeWidth={2.2} /> : null}
                    </span>
                    <span className="hi0-qs-tz__option-name">{opt.id}</span>
                    <span className="hi0-qs-tz__option-offset tabular-nums">
                      {opt.offsetLabel}
                    </span>
                  </Combobox.Option>
                );
              })
            )}
          </Combobox.List>
        ) : null}

        {hasError ? (
          <p id={errorId} className="hi0-qs-field__error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </Combobox.Root>
  );
}

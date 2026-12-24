import { Check, ChevronRight, Copy } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useI18n } from '../i18n';
import { Button } from '../ui';
import './technical-details.css';

export interface TechnicalDetailEntry {
  label?: string;
  value: string;
}

export interface TechnicalDetailsDisclosureProps {
  /** Raw diagnostic string or structured entries shown only when expanded */
  details: string | readonly TechnicalDetailEntry[] | null | undefined;
  /** Compact spacing for inline rows and alert banners */
  compact?: boolean;
  /** Optional additional class name */
  className?: string;
  /** Initial expanded state (defaults to false so details stay collapsed) */
  defaultOpen?: boolean;
}

function normalizeEntries(
  details: string | readonly TechnicalDetailEntry[] | null | undefined,
): TechnicalDetailEntry[] {
  if (!details) return [];
  if (typeof details === 'string') {
    const trimmed = details.trim();
    return trimmed ? [{ value: trimmed }] : [];
  }
  return details
    .map((entry) => ({
      label: entry.label?.trim() || undefined,
      value: entry.value.trim(),
    }))
    .filter((entry) => entry.value.length > 0);
}

export function TechnicalDetailsDisclosure({
  details,
  compact = false,
  className,
  defaultOpen = false,
}: TechnicalDetailsDisclosureProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  const [copied, setCopied] = useState(false);

  const entries = useMemo(() => normalizeEntries(details), [details]);
  const copyText = useMemo(
    () =>
      entries
        .map((entry) => (entry.label ? `${entry.label}: ${entry.value}` : entry.value))
        .join('\n'),
    [entries],
  );

  if (entries.length === 0) return null;

  const handleCopy = () => {
    void navigator.clipboard?.writeText(copyText).catch(() => null);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div
      className={[
        'hi0-tech-details',
        compact ? 'hi0-tech-details--compact' : '',
        className ?? '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-open={open ? 'true' : 'false'}
    >
      <button
        type="button"
        className="hi0-tech-details__toggle"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <ChevronRight
          size={13}
          className="hi0-tech-details__chevron"
          aria-hidden="true"
        />
        <span>{t('common.technicalDetails')}</span>
      </button>

      {open ? (
        <div className="hi0-tech-details__panel">
          <div className="hi0-tech-details__body">
            {entries.map((entry, idx) => (
              <div key={`${entry.label ?? 'detail'}-${idx}`} className="hi0-tech-details__line">
                {entry.label ? (
                  <span className="hi0-tech-details__label">{entry.label}</span>
                ) : null}
                <code className="hi0-tech-details__value">{entry.value}</code>
              </div>
            ))}
          </div>
          <div className="hi0-tech-details__actions">
            <Button
              size="sm"
              variant="secondary"
              aria-label={copied ? t('common.copied') : t('common.copyDetails')}
              onClick={handleCopy}
            >
              {copied ? (
                <Check size={12} aria-hidden="true" />
              ) : (
                <Copy size={12} aria-hidden="true" />
              )}
              <span>{copied ? t('common.copied') : t('common.copy')}</span>
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

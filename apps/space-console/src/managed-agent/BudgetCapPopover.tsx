import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { Button, Input, OverlayDialog } from '../ui';
import { useI18n } from '../i18n';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '../lib/escape-stack';
import { formatEstimatedUsd, type ManagedSessionBudget } from './types';
import './budget-cap-popover.css';

interface BudgetPreset {
  id: string;
  maxSteps: number | null;
  maxSpendUsd: number | null;
}

const BUDGET_PRESETS: readonly BudgetPreset[] = [
  { id: '25-1.00', maxSteps: 25, maxSpendUsd: 1 },
  { id: '50-5.00', maxSteps: 50, maxSpendUsd: 5 },
  { id: 'none', maxSteps: null, maxSpendUsd: null },
];

export type BudgetValidationResult =
  | { ok: true; budget: ManagedSessionBudget | null }
  | { ok: false; errorKey: 'managed.budget.validationMaxSteps' | 'managed.budget.validationMaxSpend' };

/**
 * Validates user-entered Max steps (positive integer) and Max est. spend (positive number)
 * using the same rules enforced by the hub API (`POST/PATCH /api/managed/*`).
 */
export function validateBudgetDraft(
  maxStepsRaw: string,
  maxSpendRaw: string,
): BudgetValidationResult {
  const stepsTrimmed = maxStepsRaw.trim();
  const spendTrimmed = maxSpendRaw.trim();

  let maxSteps: number | null = null;
  if (stepsTrimmed !== '') {
    const parsedSteps = Number(stepsTrimmed);
    if (!Number.isFinite(parsedSteps) || !Number.isInteger(parsedSteps) || parsedSteps <= 0) {
      return { ok: false, errorKey: 'managed.budget.validationMaxSteps' };
    }
    maxSteps = parsedSteps;
  }

  let maxSpendUsd: number | null = null;
  if (spendTrimmed !== '') {
    const parsedSpend = Number(spendTrimmed);
    if (!Number.isFinite(parsedSpend) || parsedSpend <= 0) {
      return { ok: false, errorKey: 'managed.budget.validationMaxSpend' };
    }
    maxSpendUsd = parsedSpend;
  }

  if (maxSteps === null && maxSpendUsd === null) {
    return { ok: true, budget: null };
  }

  return {
    ok: true,
    budget: {
      ...(maxSteps !== null ? { maxSteps } : { maxSteps: null }),
      ...(maxSpendUsd !== null ? { maxSpendUsd } : { maxSpendUsd: null }),
    },
  };
}

export function hasActiveBudgetCap(budget: ManagedSessionBudget | null | undefined): boolean {
  return Boolean(
    budget &&
      ((typeof budget.maxSteps === 'number' && budget.maxSteps > 0) ||
        (typeof budget.maxSpendUsd === 'number' && budget.maxSpendUsd > 0)),
  );
}

interface PopoverCoords {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  placement: 'bottom' | 'top';
}

function computeBudgetPopoverCoords(
  triggerRect: DOMRect,
  viewportWidth: number,
  viewportHeight: number,
  preferredPlacement: 'bottom' | 'top',
): PopoverCoords {
  const pad = 12;
  const gap = 8;
  const vw = Math.max(240, viewportWidth);
  const vh = Math.max(240, viewportHeight);
  const width = Math.min(368, Math.max(260, vw - pad * 2));

  const alignRight = triggerRect.left + width > vw - pad;
  const rawLeft = alignRight ? triggerRect.right - width : triggerRect.left;
  const left = Math.max(pad, Math.min(rawLeft, vw - width - pad));

  const spaceBelow = vh - triggerRect.bottom - pad - gap;
  const spaceAbove = triggerRect.top - pad - gap;
  const minComfortHeight = 290;

  let placement: 'bottom' | 'top' = preferredPlacement;
  if (preferredPlacement === 'bottom' && spaceBelow < minComfortHeight && spaceAbove > spaceBelow) {
    placement = 'top';
  } else if (
    preferredPlacement === 'top' &&
    spaceAbove < minComfortHeight &&
    spaceBelow > spaceAbove
  ) {
    placement = 'bottom';
  }

  if (placement === 'top') {
    const rawBottom = vh - triggerRect.top + gap;
    const maxBottom = Math.max(pad, vh - pad - 180);
    return {
      left,
      width,
      bottom: Math.max(pad, Math.min(rawBottom, maxBottom)),
      placement: 'top',
    };
  }

  const rawTop = triggerRect.bottom + gap;
  const maxTop = Math.max(pad, vh - pad - 180);
  return {
    left,
    width,
    top: Math.max(pad, Math.min(rawTop, maxTop)),
    placement: 'bottom',
  };
}

export interface BudgetCapPopoverProps {
  budget: ManagedSessionBudget | null | undefined;
  onSave: (budget: ManagedSessionBudget | null) => void | Promise<unknown>;
  placement?: 'bottom' | 'top';
  compact?: boolean;
  disabled?: boolean;
  triggerVariant?: 'button' | 'edit-cap';
  defaultOpen?: boolean;
}

export function BudgetCapPopover({
  budget,
  onSave,
  placement = 'bottom',
  compact = false,
  disabled = false,
  triggerVariant = 'button',
  defaultOpen = false,
}: BudgetCapPopoverProps) {
  const { t } = useI18n();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const stepsInputRef = useRef<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(defaultOpen);
  const [saving, setSaving] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);

  const [maxStepsDraft, setMaxStepsDraft] = useState(
    budget?.maxSteps ? String(budget.maxSteps) : '',
  );
  const [maxSpendDraft, setMaxSpendDraft] = useState(
    budget?.maxSpendUsd ? String(budget.maxSpendUsd) : '',
  );
  const [validationError, setValidationError] = useState<string | null>(null);

  const activeCap = hasActiveBudgetCap(budget);

  const syncDraftFromProps = useCallback(() => {
    setMaxStepsDraft(budget?.maxSteps ? String(budget.maxSteps) : '');
    setMaxSpendDraft(budget?.maxSpendUsd ? String(budget.maxSpendUsd) : '');
    setValidationError(null);
  }, [budget?.maxSteps, budget?.maxSpendUsd]);

  const updateCoords = useCallback(() => {
    if (typeof window === 'undefined' || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    setCoords(
      computeBudgetPopoverCoords(rect, window.innerWidth, window.innerHeight, placement),
    );
  }, [placement]);

  useLayoutEffect(() => {
    if (!open || typeof window === 'undefined') {
      setCoords(null);
      return;
    }
    updateCoords();
  }, [open, updateCoords]);

  useEscapeLayer(open, ESCAPE_LAYER_PRIORITY.LAUNCHER + 20, () => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  });

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onResizeOrScroll = () => updateCoords();
    window.addEventListener('resize', onResizeOrScroll);
    window.addEventListener('scroll', onResizeOrScroll, true);
    return () => {
      window.removeEventListener('resize', onResizeOrScroll);
      window.removeEventListener('scroll', onResizeOrScroll, true);
    };
  }, [open, updateCoords]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      syncDraftFromProps();
    }
    setOpen(nextOpen);
  };

  const handleToggle = () => {
    if (disabled) return;
    handleOpenChange(!open);
  };

  const isPresetActive = (preset: BudgetPreset): boolean => {
    const stepsTrimmed = maxStepsDraft.trim();
    const spendTrimmed = maxSpendDraft.trim();
    if (preset.maxSteps === null && preset.maxSpendUsd === null) {
      return stepsTrimmed === '' && spendTrimmed === '';
    }
    return (
      Number(stepsTrimmed) === preset.maxSteps &&
      stepsTrimmed !== '' &&
      Number(spendTrimmed) === preset.maxSpendUsd &&
      spendTrimmed !== ''
    );
  };

  const handleApplyPreset = (preset: BudgetPreset) => {
    setMaxStepsDraft(preset.maxSteps !== null ? String(preset.maxSteps) : '');
    setMaxSpendDraft(preset.maxSpendUsd !== null ? preset.maxSpendUsd.toFixed(2) : '');
    setValidationError(null);
  };

  const handleClear = async () => {
    setMaxStepsDraft('');
    setMaxSpendDraft('');
    setValidationError(null);
    setSaving(true);
    try {
      await onSave(null);
      setOpen(false);
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async () => {
    const result = validateBudgetDraft(maxStepsDraft, maxSpendDraft);
    if (!result.ok) {
      setValidationError(t(result.errorKey));
      return;
    }
    setValidationError(null);
    setSaving(true);
    try {
      await onSave(result.budget);
      setOpen(false);
    } finally {
      setSaving(false);
    }
  };

  const triggerCapLabel = (() => {
    if (!activeCap) return t('managed.budget.button');
    const parts: string[] = [];
    if (budget?.maxSteps) {
      parts.push(String(budget.maxSteps));
    }
    if (budget?.maxSpendUsd) {
      parts.push(formatEstimatedUsd(budget.maxSpendUsd));
    }
    return compact ? parts.join(' · ') : `${t('managed.budget.button')} · ${parts.join(' · ')}`;
  })();

  const canPortal = typeof document !== 'undefined';

  return (
    <div className="hi0-budget-pop" data-open={open ? 'true' : 'false'}>
      {triggerVariant === 'edit-cap' ? (
        <Button
          ref={triggerRef}
          type="button"
          size="sm"
          variant="ghost"
          className="hi0-budget-pop__edit-trigger"
          data-action="budget-cap-trigger"
          data-active={activeCap || open ? 'true' : 'false'}
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={disabled}
          onPointerDown={(ev) => ev.stopPropagation()}
          onClick={(ev) => {
            ev.stopPropagation();
            handleToggle();
          }}
        >
          {t('managed.budget.editCap')}
        </Button>
      ) : (
        <Button
          ref={triggerRef}
          type="button"
          size="sm"
          variant={activeCap || open ? 'secondary' : 'ghost'}
          className={
            compact
              ? 'hi0-budget-pop__trigger hi0-budget-pop__trigger--compact'
              : 'hi0-budget-pop__trigger'
          }
          data-action="budget-cap-trigger"
          data-active={activeCap || open ? 'true' : 'false'}
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={disabled}
          onClick={handleToggle}
        >
          <SlidersHorizontal size={12.5} aria-hidden="true" />
          <span className="hi0-budget-pop__trigger-label">{triggerCapLabel}</span>
        </Button>
      )}

      <OverlayDialog
        open={open}
        onOpenChange={handleOpenChange}
        modal={false}
        returnFocusRef={triggerRef}
        asChild
        aria-label={t('managed.budget.title')}
        onOpenAutoFocus={(ev) => {
          ev.preventDefault();
          stepsInputRef.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(ev) => {
          ev.preventDefault();
          triggerRef.current?.focus({ preventScroll: true });
        }}
        onPointerDownOutside={(ev) => {
          if (triggerRef.current?.contains(ev.target as Node)) {
            ev.preventDefault();
          }
        }}
      >
        <div
          className={
            canPortal
              ? 'hi0-budget-pop__dialog hi0-budget-pop__dialog--portal arc-ui'
              : 'hi0-budget-pop__dialog'
          }
          data-placement={coords?.placement ?? placement}
          onPointerDown={(ev) => ev.stopPropagation()}
          style={
            canPortal && coords
              ? {
                  left: `${coords.left}px`,
                  width: `${coords.width}px`,
                  ...(coords.top !== undefined ? { top: `${coords.top}px` } : {}),
                  ...(coords.bottom !== undefined ? { bottom: `${coords.bottom}px` } : {}),
                }
              : canPortal
                ? { visibility: 'hidden' }
                : undefined
          }
        >
          <div className="hi0-budget-pop__header">
            <h2 className="hi0-budget-pop__title">{t('managed.budget.title')}</h2>
          </div>

          <div
            className="hi0-budget-pop__presets"
            role="group"
            aria-label={t('managed.budget.presetsAria')}
          >
            {BUDGET_PRESETS.map((preset) => {
              const selected = isPresetActive(preset);
              const label =
                preset.maxSteps !== null && preset.maxSpendUsd !== null
                  ? t('managed.budget.presetCompact', {
                      steps: preset.maxSteps,
                      spend: formatEstimatedUsd(preset.maxSpendUsd),
                    })
                  : t('managed.budget.presetNoLimit');
              return (
                <Button
                  key={preset.id}
                  type="button"
                  size="sm"
                  variant={selected ? 'secondary' : 'ghost'}
                  className="hi0-budget-pop__preset"
                  data-preset={preset.id}
                  data-selected={selected ? 'true' : 'false'}
                  onClick={() => handleApplyPreset(preset)}
                >
                  {label}
                </Button>
              );
            })}
          </div>

          <div className="hi0-budget-pop__inputs">
            <div className="hi0-budget-pop__field">
              <Input
                ref={stepsInputRef}
                label={t('managed.budget.maxStepsLabel')}
                type="number"
                min={1}
                step={1}
                value={maxStepsDraft}
                placeholder={t('managed.budget.maxStepsPlaceholder')}
                onChange={(ev) => {
                  setMaxStepsDraft(ev.target.value);
                  if (validationError) setValidationError(null);
                }}
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter') {
                    ev.preventDefault();
                    void handleSave();
                  }
                }}
              />
            </div>
            <div className="hi0-budget-pop__field">
              <Input
                label={t('managed.budget.maxSpendLabel')}
                type="number"
                min={0.01}
                step={0.01}
                value={maxSpendDraft}
                placeholder={t('managed.budget.maxSpendPlaceholder')}
                onChange={(ev) => {
                  setMaxSpendDraft(ev.target.value);
                  if (validationError) setValidationError(null);
                }}
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter') {
                    ev.preventDefault();
                    void handleSave();
                  }
                }}
              />
            </div>
          </div>

          {validationError ? (
            <p className="hi0-budget-pop__error" role="alert">
              {validationError}
            </p>
          ) : null}

          <p className="hi0-budget-pop__hint">{t('managed.budget.estimateHint')}</p>

          <div className="hi0-budget-pop__footer">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={() => void handleClear()}
            >
              {t('managed.budget.clear')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="primary"
              loading={saving}
              onClick={() => void handleSave()}
            >
              {t('managed.budget.save')}
            </Button>
          </div>
        </div>
      </OverlayDialog>
    </div>
  );
}

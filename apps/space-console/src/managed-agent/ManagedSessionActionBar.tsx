import { useEffect, useState, type ReactNode } from 'react';
import {
  ChevronDown,
  Download,
  FileCode2,
  FileText,
  Play,
  RotateCcw,
  SlidersHorizontal,
} from 'lucide-react';
import { Badge, Button, DropdownMenu, Input } from '../ui';
import { useI18n } from '../i18n';
import type { LiveWorkspaceOutput } from '../types/activity';
import { downloadSessionExport } from './session-export';
import {
  formatEstimatedUsd,
  type ManagedSessionBudget,
  type ManagedSessionDetail,
  type ManagedSessionSummary,
} from './types';

export function extractFirstUserPrompt(
  session: ManagedSessionDetail | ManagedSessionSummary | null,
): string {
  if (!session || !('messages' in session) || !Array.isArray(session.messages)) {
    return '';
  }
  const firstUser = session.messages.find((m) => m.role === 'user' && m.text.trim().length > 0);
  return firstUser?.text.trim() ?? '';
}

export function parseSessionBudgetDraft(
  maxStepsDraft: string,
  maxSpendDraft: string,
): ManagedSessionBudget {
  const parsedSteps = maxStepsDraft.trim() ? Number.parseInt(maxStepsDraft.trim(), 10) : null;
  const parsedSpend = maxSpendDraft.trim() ? Number.parseFloat(maxSpendDraft.trim()) : null;
  return {
    maxSteps: parsedSteps && Number.isFinite(parsedSteps) && parsedSteps > 0 ? parsedSteps : null,
    maxSpendUsd:
      parsedSpend && Number.isFinite(parsedSpend) && parsedSpend > 0 ? parsedSpend : null,
  };
}

export interface SessionBudgetEditorState {
  budgetOpen: boolean;
  maxStepsDraft: string;
  maxSpendDraft: string;
  savingBudget: boolean;
  hasBudgetCap: boolean;
  setMaxStepsDraft: (value: string) => void;
  setMaxSpendDraft: (value: string) => void;
  handleToggleBudget: () => void;
  handleSaveBudget: () => Promise<void>;
  handleClearBudget: () => Promise<void>;
}

export function useSessionBudgetEditor({
  session,
  onUpdateBudget,
}: {
  session: ManagedSessionDetail | ManagedSessionSummary | null;
  onUpdateBudget?: (sessionId: string, budget: ManagedSessionBudget | null) => Promise<unknown> | void;
}): SessionBudgetEditorState {
  const [budgetOpen, setBudgetOpen] = useState(false);
  const [maxStepsDraft, setMaxStepsDraft] = useState('');
  const [maxSpendDraft, setMaxSpendDraft] = useState('');
  const [savingBudget, setSavingBudget] = useState(false);

  const sessionId = session?.id ?? null;
  useEffect(() => {
    setBudgetOpen(false);
    setMaxStepsDraft('');
    setMaxSpendDraft('');
  }, [sessionId]);

  const hasBudgetCap = Boolean(session?.budget?.maxSteps || session?.budget?.maxSpendUsd);

  const handleToggleBudget = () => {
    if (!budgetOpen) {
      setMaxStepsDraft(session?.budget?.maxSteps ? String(session.budget.maxSteps) : '');
      setMaxSpendDraft(session?.budget?.maxSpendUsd ? String(session.budget.maxSpendUsd) : '');
    }
    setBudgetOpen((prev) => !prev);
  };

  const handleSaveBudget = async () => {
    if (!session || !onUpdateBudget) return;
    const nextBudget = parseSessionBudgetDraft(maxStepsDraft, maxSpendDraft);
    setSavingBudget(true);
    try {
      await onUpdateBudget(session.id, nextBudget);
      setBudgetOpen(false);
    } finally {
      setSavingBudget(false);
    }
  };

  const handleClearBudget = async () => {
    if (!session || !onUpdateBudget) return;
    if (!hasBudgetCap) {
      setMaxStepsDraft('');
      setMaxSpendDraft('');
      return;
    }
    setSavingBudget(true);
    try {
      await onUpdateBudget(session.id, null);
      setMaxStepsDraft('');
      setMaxSpendDraft('');
      setBudgetOpen(false);
    } finally {
      setSavingBudget(false);
    }
  };

  return {
    budgetOpen,
    maxStepsDraft,
    maxSpendDraft,
    savingBudget,
    hasBudgetCap,
    setMaxStepsDraft,
    setMaxSpendDraft,
    handleToggleBudget,
    handleSaveBudget,
    handleClearBudget,
  };
}

export function ManagedSessionBudgetBadges({
  session,
}: {
  session: ManagedSessionDetail | ManagedSessionSummary;
}) {
  const { t } = useI18n();
  if (!session.budget?.maxSteps && !session.budget?.maxSpendUsd) {
    return null;
  }

  return (
    <>
      {session.budget?.maxSteps ? (
        <Badge size="sm" tone="neutral">
          {t('managed.budget.stepsProgress', {
            used: session.stepCount ?? 0,
            cap: session.budget.maxSteps,
          })}
        </Badge>
      ) : null}
      {session.budget?.maxSpendUsd ? (
        <Badge size="sm" tone="neutral">
          {t('managed.budget.spendProgress', {
            spent: formatEstimatedUsd(session.estimatedCostUsd ?? 0),
            cap: formatEstimatedUsd(session.budget.maxSpendUsd),
          })}
        </Badge>
      ) : null}
    </>
  );
}

export interface ManagedSessionActionButtonsProps {
  session: ManagedSessionDetail | ManagedSessionSummary;
  taskOutputs: readonly LiveWorkspaceOutput[];
  replayFrameCount: number;
  onOpenReplay: () => void;
  firstUserPrompt: string;
  sending?: boolean;
  onRerun?: () => void;
  budgetEditor?: SessionBudgetEditorState;
  canUpdateBudget?: boolean;
  exportMenuAlign?: 'start' | 'end';
  className?: string;
  trailingActions?: ReactNode;
}

export function ManagedSessionActionButtons({
  session,
  taskOutputs,
  replayFrameCount,
  onOpenReplay,
  firstUserPrompt,
  sending = false,
  onRerun,
  budgetEditor,
  canUpdateBudget = false,
  exportMenuAlign = 'end',
  className,
  trailingActions,
}: ManagedSessionActionButtonsProps) {
  const { t } = useI18n();

  return (
    <div
      className={['hi0-msess__actions', className].filter(Boolean).join(' ')}
      role="group"
      aria-label={t('activity.managed.postRunActionsAria')}
    >
      {replayFrameCount > 0 ? (
        <Button size="sm" variant="secondary" onClick={onOpenReplay}>
          <Play size={12.5} aria-hidden="true" />
          <span>{t('activity.managed.replayAction')}</span>
          <span className="hi0-msess__action-count tabular-nums">{replayFrameCount}</span>
        </Button>
      ) : null}

      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <Button size="sm" variant="secondary">
            <Download size={12.5} aria-hidden="true" />
            <span>{t('activity.managed.exportAction')}</span>
            <ChevronDown size={12} aria-hidden="true" className="hi0-msess__action-chevron" />
          </Button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            className="hi0-msess__export-menu"
            sideOffset={6}
            align={exportMenuAlign}
          >
            <DropdownMenu.Item
              className="hi0-msess__export-item"
              onSelect={() => downloadSessionExport(session, taskOutputs, 'markdown')}
            >
              <FileText size={13} aria-hidden="true" />
              <span>{t('activity.managed.exportMarkdown')}</span>
            </DropdownMenu.Item>
            <DropdownMenu.Item
              className="hi0-msess__export-item"
              onSelect={() => downloadSessionExport(session, taskOutputs, 'json')}
            >
              <FileCode2 size={13} aria-hidden="true" />
              <span>{t('activity.managed.exportJson')}</span>
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>

      {onRerun && firstUserPrompt ? (
        <Button size="sm" variant="secondary" disabled={sending} onClick={onRerun}>
          <RotateCcw size={12.5} aria-hidden="true" />
          <span>{t('activity.managed.rerunAction')}</span>
        </Button>
      ) : null}

      {canUpdateBudget && budgetEditor ? (
        <Button
          size="sm"
          variant={budgetEditor.hasBudgetCap || budgetEditor.budgetOpen ? 'primary' : 'secondary'}
          aria-expanded={budgetEditor.budgetOpen}
          onClick={budgetEditor.handleToggleBudget}
        >
          <SlidersHorizontal size={12.5} aria-hidden="true" />
          <span>{t('managed.budget.button')}</span>
        </Button>
      ) : null}

      {trailingActions}
    </div>
  );
}

export function ManagedSessionBudgetPanel({
  budgetEditor,
  showTitle = false,
}: {
  budgetEditor: SessionBudgetEditorState;
  showTitle?: boolean;
}) {
  const { t } = useI18n();
  const showClear =
    budgetEditor.hasBudgetCap ||
    Boolean(budgetEditor.maxStepsDraft.trim()) ||
    Boolean(budgetEditor.maxSpendDraft.trim());

  return (
    <section className="hi0-msess__budget-panel" aria-label={t('managed.budget.title')}>
      {showTitle ? <h2 className="hi0-msess__budget-title">{t('managed.budget.title')}</h2> : null}
      <div className="hi0-msess__budget-fields">
        <div className="hi0-msess__budget-field">
          <Input
            label={t('managed.budget.maxStepsLabel')}
            type="number"
            min={1}
            step={1}
            value={budgetEditor.maxStepsDraft}
            placeholder={t('managed.budget.maxStepsPlaceholder')}
            onChange={(ev) => budgetEditor.setMaxStepsDraft(ev.target.value)}
          />
        </div>
        <div className="hi0-msess__budget-field">
          <Input
            label={t('managed.budget.maxSpendLabel')}
            type="number"
            min={0.01}
            step={0.1}
            value={budgetEditor.maxSpendDraft}
            placeholder={t('managed.budget.maxSpendPlaceholder')}
            onChange={(ev) => budgetEditor.setMaxSpendDraft(ev.target.value)}
          />
        </div>
        <div className="hi0-msess__budget-btns">
          <Button
            size="sm"
            variant="primary"
            disabled={budgetEditor.savingBudget}
            onClick={() => void budgetEditor.handleSaveBudget()}
          >
            {t('managed.budget.save')}
          </Button>
          {showClear ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={budgetEditor.savingBudget}
              onClick={() => void budgetEditor.handleClearBudget()}
            >
              {t('managed.budget.clear')}
            </Button>
          ) : null}
        </div>
      </div>
      <p className="hi0-msess__budget-hint">{t('managed.budget.estimateHint')}</p>
    </section>
  );
}

import { useEffect, useMemo, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { Check } from 'lucide-react';
import { useI18n } from '../i18n';
import { normalizeMutationOutcome } from '../lib/hub-mutation';
import { isTrustedPhysicalEvent } from '../lib/trusted-event';
import type { ManagedQuestionItem, ManagedQuestionRequest } from '../managed-agent/types';
import { Alert, Badge, Button, Input } from '../ui';

type ClarifyingQuestionVariant = 'card' | 'inline' | 'tray';
type ClarifyingQuestionBadgeTone = 'info' | 'warning';

interface ClarifyingQuestionFormProps {
  request: ManagedQuestionRequest;
  variant?: ClarifyingQuestionVariant;
  badgeTone?: ClarifyingQuestionBadgeTone;
  submitting?: boolean;
  decisionKind?: string;
  declineAction?: string;
  submitAction?: string;
  onAnswer?: (
    requestId: string,
    answers: Record<string, string | string[]>,
  ) => void | Promise<unknown>;
  onDecline?: (requestId: string) => void | Promise<unknown>;
}

function questionNeedsFreeform(item: ManagedQuestionItem): boolean {
  return Boolean(item.allowFreeForm) || !item.options || item.options.length === 0;
}

export function ClarifyingQuestionForm({
  request,
  variant = 'card',
  badgeTone = 'info',
  submitting = false,
  decisionKind,
  declineAction,
  submitAction,
  onAnswer,
  onDecline,
}: ClarifyingQuestionFormProps) {
  const { t } = useI18n();

  const [selectedByQ, setSelectedByQ] = useState<Record<string, string[]>>({});
  const [freeformByQ, setFreeformByQ] = useState<Record<string, string>>({});
  const [localSubmitting, setLocalSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    setErrorMessage(null);
  }, [request.requestId]);

  const isSubmitting = submitting || localSubmitting;
  const isTray = variant === 'tray';

  const toggleOption = (q: ManagedQuestionItem, optionValue: string) => {
    setSelectedByQ((prev) => {
      const cur = prev[q.id] ?? [];
      if (q.allowMultiple) {
        const next = cur.includes(optionValue)
          ? cur.filter((v) => v !== optionValue)
          : [...cur, optionValue];
        return { ...prev, [q.id]: next };
      }
      return {
        ...prev,
        [q.id]: cur[0] === optionValue ? [] : [optionValue],
      };
    });
  };

  const resolvedAnswers = useMemo(() => {
    const out: Record<string, string | string[]> = {};
    for (const q of request.questions) {
      const chosen = selectedByQ[q.id] ?? [];
      const free = (freeformByQ[q.id] ?? '').trim();
      if (q.allowMultiple) {
        const merged = free ? [...chosen, free] : chosen;
        if (merged.length > 0) {
          out[q.id] = merged;
        }
      } else {
        const single = free || chosen[0] || '';
        if (single) {
          out[q.id] = single;
        }
      }
    }
    return out;
  }, [request.questions, selectedByQ, freeformByQ]);

  const answeredCount = Object.keys(resolvedAnswers).length;
  const canSubmit = request.allowPartialAnswers
    ? answeredCount > 0
    : answeredCount >= request.questions.length && request.questions.length > 0;

  const submitTrusted = async (
    ev: MouseEvent | KeyboardEvent,
    action: 'answered' | 'declined',
  ) => {
    if (!isTrustedPhysicalEvent(ev) || isSubmitting) return;
    if (action === 'answered' && (!canSubmit || !onAnswer)) return;
    if (action === 'declined' && !onDecline) return;

    setLocalSubmitting(true);
    setErrorMessage(null);
    const fallbackError = t('managed.question.submitError');
    try {
      const result = await Promise.resolve(
        action === 'answered'
          ? onAnswer!(request.requestId, resolvedAnswers)
          : onDecline!(request.requestId),
      );
      const outcome = normalizeMutationOutcome(result, fallbackError);
      if (!outcome.ok) {
        setErrorMessage(outcome.error);
        return;
      }
      setSelectedByQ({});
      setFreeformByQ({});
    } catch (err) {
      const msg = err instanceof Error && err.message.trim().length > 0 ? err.message.trim() : '';
      setErrorMessage(msg || fallbackError);
    } finally {
      setLocalSubmitting(false);
    }
  };

  const sectionClassName = isTray
    ? 'hi0-di-decision-card'
    : variant === 'inline'
      ? 'hi0-mqcard hi0-mqcard--inline'
      : 'hi0-mqcard';
  const listClassName = isTray ? 'hi0-di-decision-card__questions' : 'hi0-mqcard__list';
  const itemClassName = isTray ? 'hi0-di-decision-card__qitem' : 'hi0-mqcard__item';
  const qheadClassName = isTray ? 'hi0-di-decision-card__qhead' : 'hi0-mqcard__qhead';
  const optionsClassName = isTray ? 'hi0-di-decision-card__opts' : 'hi0-mqcard__options';
  const footerClassName = isTray ? 'hi0-di-decision-card__actions' : 'hi0-mqcard__footer';

  return (
    <section
      className={sectionClassName}
      data-decision-kind={decisionKind}
      aria-label={t('managed.question.cardAria')}
    >
      <div className={listClassName}>
        {request.questions.map((q) => {
          const chosen = selectedByQ[q.id] ?? [];
          const showFree = questionNeedsFreeform(q);
          return (
            <div key={q.id} className={itemClassName}>
              <div className={qheadClassName}>
                {q.header ? (
                  <Badge size="sm" tone={badgeTone}>
                    {q.header}
                  </Badge>
                ) : null}
                {isTray ? (
                  <span className="hi0-di-decision-card__qtext">{q.question}</span>
                ) : (
                  <p className="hi0-mqcard__question">{q.question}</p>
                )}
              </div>

              {q.options && q.options.length > 0 ? (
                <div className={optionsClassName} role="group" aria-label={q.question}>
                  {q.options.map((opt) => {
                    const value = opt.label || opt.id;
                    const active = chosen.includes(value);
                    return (
                      <Button
                        key={opt.id}
                        size="sm"
                        variant={active ? 'primary' : 'secondary'}
                        aria-pressed={active}
                        disabled={isSubmitting}
                        onClick={(ev) => {
                          if (!isTrustedPhysicalEvent(ev)) return;
                          toggleOption(q, value);
                        }}
                      >
                        {active ? <Check size={12} aria-hidden="true" /> : null}
                        <span>{opt.label}</span>
                      </Button>
                    );
                  })}
                </div>
              ) : null}

              {showFree ? (
                <Input
                  label={t('managed.question.freeformLabel')}
                  hideLabel={Boolean(q.options && q.options.length > 0)}
                  placeholder={t('managed.question.freeformPlaceholder')}
                  value={freeformByQ[q.id] ?? ''}
                  disabled={isSubmitting}
                  onChange={(ev) =>
                    setFreeformByQ((prev) => ({ ...prev, [q.id]: ev.target.value }))
                  }
                  onKeyDown={(ev) => {
                    if (ev.key === 'Enter' && !ev.nativeEvent.isComposing && canSubmit) {
                      if (!isTrustedPhysicalEvent(ev)) return;
                      ev.preventDefault();
                      void submitTrusted(ev, 'answered');
                    }
                  }}
                />
              ) : null}
            </div>
          );
        })}
      </div>

      {errorMessage ? (
        <Alert
          tone="danger"
          title={errorMessage}
          onDismiss={() => setErrorMessage(null)}
        />
      ) : null}

      <div className={footerClassName}>
        <Button
          size="sm"
          variant="ghost"
          disabled={isSubmitting}
          data-action={declineAction}
          onClick={(ev) => {
            if (!isTrustedPhysicalEvent(ev)) return;
            void submitTrusted(ev, 'declined');
          }}
        >
          <span>{t('managed.question.decline')}</span>
        </Button>
        <Button
          size="sm"
          variant="primary"
          loading={isSubmitting}
          disabled={!canSubmit}
          data-action={submitAction}
          onClick={(ev) => {
            if (!isTrustedPhysicalEvent(ev)) return;
            void submitTrusted(ev, 'answered');
          }}
        >
          <Check size={isTray ? 12 : 13} aria-hidden="true" />
          <span>{t('managed.question.submit')}</span>
        </Button>
      </div>
    </section>
  );
}

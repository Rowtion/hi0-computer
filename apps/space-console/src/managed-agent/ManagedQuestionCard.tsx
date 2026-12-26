import { useEffect, useMemo, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { Check } from 'lucide-react';
import { isTrustedPhysicalEvent } from '../lib/trusted-event';
import { normalizeMutationOutcome } from '../lib/hub-mutation';
import { Alert, Badge, Button, Input } from '../ui';
import { useI18n } from '../i18n';
import type { ManagedQuestionItem, ManagedQuestionRequest } from './types';

export interface ManagedQuestionCardProps {
  request: ManagedQuestionRequest;
  submitting?: boolean;
  inline?: boolean;
  variant?: 'floating' | 'inline' | 'tray';
  onAnswer?: (
    requestId: string,
    answers: Record<string, string | string[]>,
  ) => void | Promise<unknown>;
  onDecline?: (requestId: string) => void | Promise<unknown>;
}

function questionNeedsFreeform(item: ManagedQuestionItem): boolean {
  return Boolean(item.allowFreeForm) || !item.options || item.options.length === 0;
}

export function ManagedQuestionCard({
  request,
  submitting = false,
  inline = false,
  variant,
  onAnswer,
  onDecline,
}: ManagedQuestionCardProps) {
  const { t } = useI18n();
  const resolvedVariant = variant ?? (inline ? 'inline' : 'floating');
  const isTray = resolvedVariant === 'tray';

  const [selectedByQ, setSelectedByQ] = useState<Record<string, string[]>>({});
  const [freeformByQ, setFreeformByQ] = useState<Record<string, string>>({});
  const [localSubmitting, setLocalSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    setSelectedByQ({});
    setFreeformByQ({});
    setErrorMessage(null);
  }, [request.requestId]);

  const isSubmitting = submitting || localSubmitting;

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

  const handleSubmit = async (ev: MouseEvent | KeyboardEvent) => {
    if (!isTrustedPhysicalEvent(ev) || !onAnswer || !canSubmit || isSubmitting) return;
    setLocalSubmitting(true);
    setErrorMessage(null);
    const fallbackError = t('managed.question.submitError');
    try {
      const result = await Promise.resolve(onAnswer(request.requestId, resolvedAnswers));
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

  const handleDecline = async (ev: MouseEvent) => {
    if (!isTrustedPhysicalEvent(ev) || !onDecline || isSubmitting) return;
    setLocalSubmitting(true);
    setErrorMessage(null);
    const fallbackError = t('managed.question.submitError');
    try {
      const result = await Promise.resolve(onDecline(request.requestId));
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

  const cardClassName = isTray
    ? 'hi0-di-decision-card'
    : resolvedVariant === 'inline'
      ? 'hi0-mqcard hi0-mqcard--inline'
      : 'hi0-mqcard';

  return (
    <section
      className={cardClassName}
      data-decision-kind={isTray ? 'question' : undefined}
      aria-label={t('managed.question.cardAria')}
    >
      <div className={isTray ? 'hi0-di-decision-card__questions' : 'hi0-mqcard__list'}>
        {request.questions.map((q) => {
          const chosen = selectedByQ[q.id] ?? [];
          const showFree = questionNeedsFreeform(q);
          return (
            <div key={q.id} className={isTray ? 'hi0-di-decision-card__qitem' : 'hi0-mqcard__item'}>
              <div className={isTray ? 'hi0-di-decision-card__qhead' : 'hi0-mqcard__qhead'}>
                {q.header ? (
                  <Badge size="sm" tone={isTray ? 'warning' : 'info'}>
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
                <div
                  className={isTray ? 'hi0-di-decision-card__opts' : 'hi0-mqcard__options'}
                  role="group"
                  aria-label={q.question}
                >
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
                      void handleSubmit(ev);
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

      <div className={isTray ? 'hi0-di-decision-card__actions' : 'hi0-mqcard__footer'}>
        <Button
          size="sm"
          variant="ghost"
          disabled={isSubmitting}
          data-action={isTray ? 'decline-question' : undefined}
          onClick={(ev) => {
            if (!isTrustedPhysicalEvent(ev)) return;
            void handleDecline(ev);
          }}
        >
          <span>{t('managed.question.decline')}</span>
        </Button>
        <Button
          size="sm"
          variant="primary"
          loading={isSubmitting}
          disabled={!canSubmit}
          data-action={isTray ? 'answer-question' : undefined}
          onClick={(ev) => void handleSubmit(ev)}
        >
          <Check size={isTray ? 12 : 13} aria-hidden="true" />
          <span>{t('managed.question.submit')}</span>
        </Button>
      </div>
    </section>
  );
}

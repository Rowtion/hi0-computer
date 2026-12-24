import { useMemo, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { Check } from 'lucide-react';
import { isTrustedPhysicalEvent } from '../agent-island/NeedsYouTray';
import { Badge, Button, Input } from '../ui';
import { useI18n } from '../i18n';
import type { ManagedQuestionItem, ManagedQuestionRequest } from './types';

export interface ManagedQuestionCardProps {
  request: ManagedQuestionRequest;
  submitting?: boolean;
  inline?: boolean;
  onAnswer: (
    requestId: string,
    answers: Record<string, string | string[]>,
  ) => void | Promise<unknown>;
  onDecline: (requestId: string) => void | Promise<unknown>;
}

function questionNeedsFreeform(item: ManagedQuestionItem): boolean {
  return Boolean(item.allowFreeForm) || !item.options || item.options.length === 0;
}

export function ManagedQuestionCard({
  request,
  submitting = false,
  inline = false,
  onAnswer,
  onDecline,
}: ManagedQuestionCardProps) {
  const { t } = useI18n();

  const [selectedByQ, setSelectedByQ] = useState<Record<string, string[]>>({});
  const [freeformByQ, setFreeformByQ] = useState<Record<string, string>>({});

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

  const handleSubmit = (ev: MouseEvent | KeyboardEvent) => {
    if (!isTrustedPhysicalEvent(ev) || !canSubmit || submitting) return;
    void onAnswer(request.requestId, resolvedAnswers);
  };

  return (
    <section
      className={inline ? 'hi0-mqcard hi0-mqcard--inline' : 'hi0-mqcard'}
      aria-label={t('managed.question.cardAria')}
    >
      <div className="hi0-mqcard__list">
        {request.questions.map((q) => {
          const chosen = selectedByQ[q.id] ?? [];
          const showFree = questionNeedsFreeform(q);
          return (
            <div key={q.id} className="hi0-mqcard__item">
              <div className="hi0-mqcard__qhead">
                {q.header ? (
                  <Badge size="sm" tone="info">
                    {q.header}
                  </Badge>
                ) : null}
                <p className="hi0-mqcard__question">{q.question}</p>
              </div>

              {q.options && q.options.length > 0 ? (
                <div className="hi0-mqcard__options" role="group" aria-label={q.question}>
                  {q.options.map((opt) => {
                    const value = opt.label || opt.id;
                    const active = chosen.includes(value);
                    return (
                      <Button
                        key={opt.id}
                        size="sm"
                        variant={active ? 'primary' : 'secondary'}
                        aria-pressed={active}
                        disabled={submitting}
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
                  disabled={submitting}
                  onChange={(ev) =>
                    setFreeformByQ((prev) => ({ ...prev, [q.id]: ev.target.value }))
                  }
                  onKeyDown={(ev) => {
                    if (ev.key === 'Enter' && !ev.nativeEvent.isComposing && canSubmit) {
                      if (!isTrustedPhysicalEvent(ev)) return;
                      ev.preventDefault();
                      handleSubmit(ev);
                    }
                  }}
                />
              ) : null}
            </div>
          );
        })}
      </div>

      <div className="hi0-mqcard__footer">
        <Button
          size="sm"
          variant="ghost"
          disabled={submitting}
          onClick={(ev) => {
            if (!isTrustedPhysicalEvent(ev)) return;
            void onDecline(request.requestId);
          }}
        >
          <span>{t('managed.question.decline')}</span>
        </Button>
        <Button
          size="sm"
          variant="primary"
          loading={submitting}
          disabled={!canSubmit}
          onClick={(ev) => handleSubmit(ev)}
        >
          <Check size={13} aria-hidden="true" />
          <span>{t('managed.question.submit')}</span>
        </Button>
      </div>
    </section>
  );
}

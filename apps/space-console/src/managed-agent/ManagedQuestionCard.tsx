import { ClarifyingQuestionForm } from '../components/ClarifyingQuestionForm';
import type { ManagedQuestionRequest } from './types';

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

export function ManagedQuestionCard({
  request,
  submitting = false,
  inline = false,
  onAnswer,
  onDecline,
}: ManagedQuestionCardProps) {
  return (
    <ClarifyingQuestionForm
      request={request}
      variant={inline ? 'inline' : 'card'}
      badgeTone="info"
      submitting={submitting}
      onAnswer={onAnswer}
      onDecline={onDecline}
    />
  );
}

import type { ManagedQuestionRequest } from '../managed-agent/types';
import type { BlockedAgentNotice } from '../types/activity';

export interface NeedsYouApprovalItem {
  id: string;
  connector?: string;
  tool?: string;
  toolName?: string;
  summary?: string;
  description?: string;
  argsPreview?: string;
  args?: Record<string, unknown>;
  argHash?: string;
  argumentHash?: string;
  createdAt?: number;
}

export interface NeedsYouCountInput {
  pendingQuestion?: ManagedQuestionRequest | null;
  awaitingHuman?: boolean;
  paused?: boolean;
  blockedNotice?: BlockedAgentNotice | null;
  blockedEgressDomain?: string | null;
  pendingApprovals?: readonly NeedsYouApprovalItem[] | null;
}

export function countNeedsYouDecisions(input: NeedsYouCountInput): number {
  let count = 0;
  if (input.pendingQuestion) count += 1;
  if (input.awaitingHuman) count += 1;
  if (input.paused) count += 1;
  if (input.blockedNotice) count += 1;
  if (input.blockedEgressDomain) count += 1;
  if (input.pendingApprovals && input.pendingApprovals.length > 0) {
    count += input.pendingApprovals.length;
  }
  return count;
}

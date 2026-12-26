import { memo, useMemo } from 'react';
import { useManagedSessionThought } from './useManagedAgent';

function formatCleanThoughtSnippet(raw: string | null | undefined, maxChars = 220): string | null {
  if (!raw) return null;
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  if (clean.length <= maxChars) return clean;
  // Take the newest complete sentence(s) without chopping mid-word!
  const sentences = clean.split(/(?<=[。！？.!?])\s*/).filter(Boolean);
  let tail = '';
  for (let i = sentences.length - 1; i >= 0; i -= 1) {
    const candidate = tail ? `${sentences[i]} ${tail}` : sentences[i]!;
    if (candidate.length > maxChars && tail) break;
    tail = candidate;
  }
  if (tail.length <= maxChars) return tail;
  const slice = tail.slice(0, maxChars);
  const lastSpace = slice.lastIndexOf(' ');
  return `${(lastSpace > maxChars * 0.6 ? slice.slice(0, lastSpace) : slice).trim()}…`;
}

interface ManagedLiveThoughtProps {
  sessionId?: string | null;
  /** Optional explicit override for tests or static previews; when omitted, subscribes directly to the streaming thought slice. */
  thought?: string | null;
  running: boolean;
  maxChars?: number;
  variant: 'banner' | 'inline';
  fallback?: string;
}

/**
 * Dedicated leaf component for live streaming thought display.
 * Subscribes only to `streamingBySession[sessionId]?.thought` so `thought.delta`
 * bursts reconcile only this leaf instead of `App`, `WlandStage`, or `SpatialTaskWindowCard`.
 */
export const ManagedLiveThought = memo(function ManagedLiveThought({
  sessionId = null,
  thought: thoughtProp,
  running,
  maxChars = 240,
  variant,
  fallback = '',
}: ManagedLiveThoughtProps) {
  const storeThought = useManagedSessionThought(
    thoughtProp === undefined && running ? sessionId : null,
  );
  const rawThought = thoughtProp !== undefined ? thoughtProp : storeThought;

  const cleanThought = useMemo(
    () => (running ? formatCleanThoughtSnippet(rawThought, maxChars) : null),
    [maxChars, rawThought, running],
  );

  if (variant === 'banner') {
    if (!cleanThought) return null;
    return (
      <div className="hi0-spatial-task-window__thought">
        <span className="hi0-spatial-task-window__thought-dot" aria-hidden="true" />
        <span>{cleanThought}</span>
      </div>
    );
  }

  return <>{cleanThought ?? fallback}</>;
});

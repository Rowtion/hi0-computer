import type { ManagedStreamingTurnState } from './types';

export interface ExtractedHi0UiCode {
  foundFence: boolean;
  rawCode: string;
  fenceClosed: boolean;
}

export interface ManagedStreamingHi0UiFenceState {
  foundFence: boolean;
  fenceClosed: boolean;
  mode: 'none' | 'fence' | 'json';
  openIdx: number;
  codeStart: number;
  codeEnd: number;
  hasNonWhitespaceInFence: boolean;
  pendingOpenStart: number;
  sawFirstNonWs: boolean;
  startsWithBrace: boolean;
  firstNonWsIdx: number;
  lastNonWsChar: string;
  lastNonWsIdx: number;
}

interface ManagedAgentDeliverableSnapshot {
  bySession: Readonly<Record<string, ManagedStreamingTurnState>>;
}

const EMPTY_DELIVERABLE_SNAPSHOT: ManagedAgentDeliverableSnapshot = Object.freeze({
  bySession: Object.freeze({}),
});

const EMPTY_EXTRACTED: ExtractedHi0UiCode = Object.freeze({
  foundFence: false,
  rawCode: '',
  fenceClosed: false,
});

const INITIAL_FENCE_STATE: ManagedStreamingHi0UiFenceState = Object.freeze({
  foundFence: false,
  fenceClosed: false,
  mode: 'none',
  openIdx: -1,
  codeStart: -1,
  codeEnd: -1,
  hasNonWhitespaceInFence: false,
  pendingOpenStart: -1,
  sawFirstNonWs: false,
  startsWithBrace: false,
  firstNonWsIdx: -1,
  lastNonWsChar: '',
  lastNonWsIdx: -1,
});

const OPEN_FENCE_OVERLAP = 16;
const OPEN_FENCE_RE = /```(?:hi0-ui|hi0ui)[ \t]*\r?\n/i;
const ANCHORED_OPEN_FENCE_RE = /^```(?:hi0-ui|hi0ui)[ \t]*\r?\n/i;
const PARTIAL_OPEN_FENCE_RE = /```(?:hi0-ui|hi0ui)[ \t]*\r?$/i;
const ANCHORED_PARTIAL_OPEN_FENCE_RE = /^```(?:hi0-ui|hi0ui)[ \t]*\r?$/i;

function isWhitespaceCode(code: number): boolean {
  return (
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 13 ||
    code === 11 ||
    code === 12 ||
    code === 0xfeff ||
    code === 0x00a0 ||
    code >= 0x2000 && (code <= 0x200a || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000)
  );
}

function findFirstNonWhitespaceIdx(str: string, start = 0): number {
  for (let i = start; i < str.length; i += 1) {
    if (!isWhitespaceCode(str.charCodeAt(i))) {
      return i;
    }
  }
  return -1;
}

function findLastNonWhitespaceIdx(str: string): number {
  for (let i = str.length - 1; i >= 0; i -= 1) {
    if (!isWhitespaceCode(str.charCodeAt(i))) {
      return i;
    }
  }
  return -1;
}

/**
 * Incrementally advances `hi0-ui` fence detection state for `nextText = prevText + delta`.
 * Scans only newly appended text plus a short boundary overlap so split markers still match
 * while plain-text turns avoid O(N^2) full-buffer regex scans.
 */
export function advanceHi0UiFenceState(
  prev: ManagedStreamingHi0UiFenceState | undefined,
  prevText: string,
  delta: string,
  nextText: string,
): ManagedStreamingHi0UiFenceState {
  const base = prev ?? INITIAL_FENCE_STATE;
  if (!delta) return base;

  // Once a backtick fence has both opened and closed, trailing text cannot alter extracted code.
  if (base.mode === 'fence' && base.codeEnd >= 0) {
    return base;
  }

  const prevLen = prevText.length;

  let sawFirstNonWs = base.sawFirstNonWs;
  let startsWithBrace = base.startsWithBrace;
  let firstNonWsIdx = base.firstNonWsIdx;
  if (!sawFirstNonWs) {
    const localFirst = findFirstNonWhitespaceIdx(delta);
    if (localFirst >= 0) {
      sawFirstNonWs = true;
      firstNonWsIdx = prevLen + localFirst;
      startsWithBrace = delta.charCodeAt(localFirst) === 123; // '{'
    }
  }

  let lastNonWsChar = base.lastNonWsChar;
  let lastNonWsIdx = base.lastNonWsIdx;
  if (startsWithBrace && base.openIdx === -1) {
    const localLast = findLastNonWhitespaceIdx(delta);
    if (localLast >= 0) {
      lastNonWsIdx = prevLen + localLast;
      lastNonWsChar = delta[localLast]!;
    }
  }

  let openIdx = base.openIdx;
  let codeStart = base.codeStart;
  let codeEnd = base.codeEnd;
  let hasNonWhitespaceInFence = base.hasNonWhitespaceInFence;
  let pendingOpenStart = base.pendingOpenStart;

  // 1. Detect opening ```hi0-ui / ```hi0ui fence across chunk boundaries
  if (openIdx === -1) {
    if (pendingOpenStart >= 0) {
      const candidate = nextText.slice(pendingOpenStart);
      const anchored = ANCHORED_OPEN_FENCE_RE.exec(candidate);
      if (anchored) {
        openIdx = pendingOpenStart;
        codeStart = openIdx + anchored[0].length;
        pendingOpenStart = -1;
      } else if (!ANCHORED_PARTIAL_OPEN_FENCE_RE.test(candidate)) {
        pendingOpenStart = -1;
      }
    }

    if (openIdx === -1 && pendingOpenStart === -1) {
      const windowStart = Math.max(0, prevLen - OPEN_FENCE_OVERLAP);
      const windowText = nextText.slice(windowStart);
      const btIdx = windowText.indexOf('```');
      if (btIdx >= 0) {
        const sub = windowText.slice(btIdx);
        const match = OPEN_FENCE_RE.exec(sub);
        if (match) {
          openIdx = windowStart + btIdx + match.index;
          codeStart = openIdx + match[0].length;
        } else {
          const partial = PARTIAL_OPEN_FENCE_RE.exec(sub);
          if (partial) {
            pendingOpenStart = windowStart + btIdx + partial.index;
          }
        }
      }
    }
  }

  // 2. Detect closing ``` or non-whitespace body inside an open fence
  if (openIdx >= 0 && codeEnd === -1) {
    const closeSearchFrom = Math.max(codeStart, prevLen - 2);
    const foundClose = nextText.indexOf('```', closeSearchFrom);
    if (foundClose >= 0) {
      codeEnd = foundClose;
      hasNonWhitespaceInFence = true;
    } else if (!hasNonWhitespaceInFence) {
      const contentCheckFrom = Math.max(codeStart, prevLen);
      if (findFirstNonWhitespaceIdx(nextText, contentCheckFrom) >= 0) {
        hasNonWhitespaceInFence = true;
      }
    }
  }

  const fenceActive = openIdx >= 0 && (codeEnd >= 0 || hasNonWhitespaceInFence);
  const mode: 'none' | 'fence' | 'json' = fenceActive
    ? 'fence'
    : startsWithBrace
      ? 'json'
      : 'none';
  const foundFence = mode !== 'none';
  const fenceClosed =
    mode === 'fence'
      ? codeEnd >= 0 && codeEnd + 3 - openIdx > 12
      : mode === 'json'
        ? lastNonWsChar === '}'
        : false;

  // Fast path: preserve reference identity when nothing changed (e.g. plain-text streaming chunks)
  if (
    prev &&
    prev.foundFence === foundFence &&
    prev.fenceClosed === fenceClosed &&
    prev.mode === mode &&
    prev.openIdx === openIdx &&
    prev.codeStart === codeStart &&
    prev.codeEnd === codeEnd &&
    prev.hasNonWhitespaceInFence === hasNonWhitespaceInFence &&
    prev.pendingOpenStart === pendingOpenStart &&
    prev.sawFirstNonWs === sawFirstNonWs &&
    prev.startsWithBrace === startsWithBrace &&
    prev.firstNonWsIdx === firstNonWsIdx &&
    prev.lastNonWsChar === lastNonWsChar &&
    prev.lastNonWsIdx === lastNonWsIdx
  ) {
    return prev;
  }

  return {
    foundFence,
    fenceClosed,
    mode,
    openIdx,
    codeStart,
    codeEnd,
    hasNonWhitespaceInFence,
    pendingOpenStart,
    sawFirstNonWs,
    startsWithBrace,
    firstNonWsIdx,
    lastNonWsChar,
    lastNonWsIdx,
  };
}

/**
 * Slices extracted `hi0-ui` code directly from incrementally tracked offsets with zero regex work.
 */
export function extractHi0UiFromTrackedFence(
  text: string,
  fence: ManagedStreamingHi0UiFenceState | undefined,
): ExtractedHi0UiCode {
  if (!fence || !fence.foundFence) {
    return EMPTY_EXTRACTED;
  }
  if (fence.mode === 'fence') {
    const rawCode =
      fence.codeEnd >= 0
        ? text.slice(fence.codeStart, fence.codeEnd).trim()
        : text.slice(fence.codeStart).trim();
    return {
      foundFence: true,
      rawCode,
      fenceClosed: fence.fenceClosed,
    };
  }
  if (fence.mode === 'json' && fence.firstNonWsIdx >= 0 && fence.lastNonWsIdx >= fence.firstNonWsIdx) {
    return {
      foundFence: true,
      rawCode: text.slice(fence.firstNonWsIdx, fence.lastNonWsIdx + 1),
      fenceClosed: fence.fenceClosed,
    };
  }
  return EMPTY_EXTRACTED;
}

/**
 * Reconciles the low-churn deliverable streaming snapshot for `SpiritOrbDeliverableForwarder`.
 * Skips notifications on plain-text chunks when no `hi0-ui` fence is present and on trailing
 * prose chunks after a fenced `hi0-ui` block has already closed.
 */
function reconcileDeliverableSnapshot(
  prevStreamingBySession: Readonly<Record<string, ManagedStreamingTurnState>>,
  nextStreamingBySession: Readonly<Record<string, ManagedStreamingTurnState>>,
  prevDeliverable: ManagedAgentDeliverableSnapshot,
): { next: ManagedAgentDeliverableSnapshot; changed: boolean } {
  const prevIds = Object.keys(prevDeliverable.bySession);
  const nextIds = Object.keys(nextStreamingBySession);

  let changed = false;
  let nextBySession: Record<string, ManagedStreamingTurnState> | null = null;

  const ensureCloned = () => {
    if (!nextBySession) {
      nextBySession = { ...prevDeliverable.bySession };
    }
  };

  for (const sid of prevIds) {
    const nextRaw = nextStreamingBySession[sid];
    if (!nextRaw || !nextRaw.hi0UiFence?.foundFence) {
      ensureCloned();
      delete nextBySession![sid];
      changed = true;
    }
  }

  for (const sid of nextIds) {
    const nextRaw = nextStreamingBySession[sid]!;
    const fence = nextRaw.hi0UiFence;
    if (!fence?.foundFence) {
      continue;
    }
    const prevRaw = prevStreamingBySession[sid];
    const prevEntry = prevDeliverable.bySession[sid];
    if (prevRaw === nextRaw && prevEntry === nextRaw) {
      continue;
    }
    // Skip trailing prose chunks after a backtick fence has already closed
    if (
      prevEntry &&
      prevEntry.hi0UiFence &&
      prevEntry.hi0UiFence.mode === 'fence' &&
      prevEntry.hi0UiFence.codeEnd >= 0 &&
      prevEntry.hi0UiFence === fence
    ) {
      continue;
    }
    ensureCloned();
    nextBySession![sid] = nextRaw;
    changed = true;
  }

  if (!changed || !nextBySession) {
    return { next: prevDeliverable, changed: false };
  }
  if (Object.keys(nextBySession).length === 0) {
    return { next: EMPTY_DELIVERABLE_SNAPSHOT, changed: true };
  }
  return {
    next: { bySession: nextBySession },
    changed: true,
  };
}

export function createDeliverableStreamChannel() {
  let snap: ManagedAgentDeliverableSnapshot = EMPTY_DELIVERABLE_SNAPSHOT;
  const subs = new Set<() => void>();
  return {
    getForSession(sessionId: string | null): ManagedStreamingTurnState | null {
      return sessionId ? snap.bySession[sessionId] ?? null : null;
    },
    subscribe(listener: () => void): () => void {
      subs.add(listener);
      return () => {
        subs.delete(listener);
      };
    },
    reconcile(
      prev: Readonly<Record<string, ManagedStreamingTurnState>>,
      next: Readonly<Record<string, ManagedStreamingTurnState>>,
    ): boolean {
      const res = reconcileDeliverableSnapshot(prev, next, snap);
      if (!res.changed) return false;
      snap = res.next;
      return true;
    },
    emit(): void {
      for (const listener of subs) {
        listener();
      }
    },
    reset(): void {
      snap = EMPTY_DELIVERABLE_SNAPSHOT;
      for (const listener of subs) {
        listener();
      }
    },
  };
}

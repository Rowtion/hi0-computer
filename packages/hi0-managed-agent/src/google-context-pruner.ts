/**
 * Non-destructive wire-level context pruner for Google Gemini `/v1beta/interactions` requests.
 *
 * Modeled on OpenClaw's `contextPruning` (`keepLastAssistants`, `softTrim`, `hardClear`, and
 * legacy replay-view image cleanup) and Hermes Agent's `context_compressor_prune.py`, while
 * explicitly closing OpenClaw's tool-result image escape gap (#41789 / #39573):
 *
 * - Never mutates persisted SQLite transcripts or `fx_world_events`; only projects the outgoing
 *   HTTP request payload.
 * - Protects the newest `keepRecentTurns` turns byte-for-byte so Gemini implicit prefix caching
 *   stays warm during active multi-step work.
 * - Preserves `thought` signatures and `function_call` / `function_result` `call_id` pairing
 *   strictly intact so the wire schema never breaks.
 */

import {
  createGoogleContextPruningState,
  fingerprintPruningItem,
  MAX_INCREMENTAL_ITEMS,
  resetGoogleContextPruningState,
  resolveGoogleContextPruningPolicy,
  savePrunedPrefixSnapshot,
  validateIncrementalPruningState,
  type GoogleContextPruningIncrementalState,
} from './google-context-pruner-state.js';

export { createGoogleContextPruningState, type GoogleContextPruningIncrementalState };

export const HISTORICAL_IMAGE_OMITTED_PLACEHOLDER =
  '[Historical image omitted — already processed in an earlier turn]';

const FOLDED_RECENT_SCREENSHOT_PLACEHOLDER =
  '[Earlier visual screenshot folded to preserve token budget — latest desktop state remains visible]';

export const HARD_CLEARED_TOOL_RESULT_PLACEHOLDER =
  '[Earlier tool result cleared — full history remains searchable via recall_history]';

const DEFAULT_SOFT_TRIM_TOOL_RESULT_HEAD_CHARS = 1_200;
const DEFAULT_SOFT_TRIM_TOOL_RESULT_TAIL_CHARS = 800;
const DEFAULT_SOFT_TRIM_CALL_ARG_HEAD_CHARS = 1_000;
const DEFAULT_SOFT_TRIM_CALL_ARG_TAIL_CHARS = 400;

export type GoogleContextPruningMode = 'epoch' | 'sliding';

export interface GoogleContextPruningPolicy {
  /** Disable wire-level pruning explicitly (default `true`). */
  enabled?: boolean;
  /**
   * Pruning boundary strategy (default `'epoch'`).
   * - `'epoch'`: quantizes `protectedStartIndex` into fixed turn epochs, packs Pass 1b
   *   screenshots into forward causal epochs, and clears all eligible older `function_result`
   *   payloads in `0..protectedStartIndex-1` as one batch above `hardClearThresholdChars` so
   *   Gemini implicit prompt-prefix caching stays warm across turns and steps.
   * - `'sliding'`: legacy per-turn sliding boundary and incremental Pass 3 clearing.
   */
  pruningMode?: GoogleContextPruningMode;
  /** Number of newest user turns preserved verbatim for prompt-cache stability (default `3`). */
  keepRecentTurns?: number;
  /**
   * Number of turns per causal pruning epoch in `'epoch'` mode (default `keepRecentTurns`,
   * minimum `1`). `protectedStartIndex` stays fixed for `turnEpochSize` consecutive turns.
   */
  turnEpochSize?: number;
  /** Total estimated payload chars before older tool results/args are soft-trimmed (default `24_000`). */
  softTrimThresholdChars?: number;
  /** Total estimated payload chars before oldest tool results are hard-cleared (default `80_000`). */
  hardClearThresholdChars?: number;
  /** Max chars for an older `function_result` string before soft-trimming (default `4_000`). */
  softTrimToolResultMaxChars?: number;
  /** Max chars for a single string arg in an older `function_call` before soft-trimming (default `6_000`). */
  softTrimCallArgMaxChars?: number;
  /** Progressive screenshot folding cap: keep at most this many newest full-resolution images (default `2`, `0` disables). */
  maxRetainedScreenshots?: number;
}

export interface GoogleContextPruningResult {
  items: unknown[];
  modified: boolean;
  totalTurns: number;
  protectedTurnCount: number;
  strippedImages: number;
  foldedScreenshots: number;
  softTrimmedToolResults: number;
  softTrimmedCallArgs: number;
  hardClearedToolResults: number;
  estimatedCharsBefore: number;
  estimatedCharsAfter: number;
}

function isSyntheticToolImageWrapper(item: unknown, prevItem: unknown): boolean {
  if (!item || typeof item !== 'object') return false;
  const rec = item as Record<string, unknown>;
  if (rec.type !== 'user_input' || !Array.isArray(rec.content)) return false;

  const parts = rec.content as Array<Record<string, unknown>>;
  const firstText = parts.find(
    (p) => p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string',
  );
  if (
    firstText &&
    typeof firstText.text === 'string' &&
    firstText.text.startsWith('[Attached image(s) from ')
  ) {
    return true;
  }

  // Also treat image-only user_input directly following a function_result as a tool-image wrapper.
  if (
    prevItem &&
    typeof prevItem === 'object' &&
    (prevItem as { type?: unknown }).type === 'function_result' &&
    parts.length > 0 &&
    parts.every((p) => p && typeof p === 'object' && p.type === 'image')
  ) {
    return true;
  }

  return false;
}

const hasOwn = Object.prototype.hasOwnProperty;

function estimateValueChars(value: unknown, depth = 0): number {
  if (depth > 8 || value === null || value === undefined) return 4;
  if (typeof value === 'string') return value.length;
  if (typeof value === 'number' || typeof value === 'boolean') return 8;
  if (Array.isArray(value)) {
    let sum = 2;
    for (let i = 0; i < value.length; i += 1) {
      sum += estimateValueChars(value[i], depth + 1) + 1;
    }
    return sum;
  }
  if (typeof value === 'object') {
    let sum = 2;
    const rec = value as Record<string, unknown>;
    for (const k in rec) {
      if (!hasOwn.call(rec, k)) continue;
      sum += k.length + 3 + estimateValueChars(rec[k], depth + 1);
    }
    return sum;
  }
  return 8;
}

function softTrimString(
  raw: string,
  headChars: number,
  tailChars: number,
  label: string,
): string {
  const safeHead = Math.max(64, headChars);
  const safeTail = Math.max(64, tailChars);
  if (raw.length <= safeHead + safeTail + 64) {
    return raw;
  }
  const omitted = raw.length - safeHead - safeTail;
  return `${raw.slice(0, safeHead)}\n... [trimmed ${omitted} chars from earlier ${label}] ...\n${raw.slice(-safeTail)}`;
}

function contentArrayHasImage(parts: readonly unknown[]): boolean {
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'image') {
      return true;
    }
  }
  return false;
}

function itemHasImage(item: unknown): boolean {
  if (!item || typeof item !== 'object') return false;
  const rec = item as Record<string, unknown>;

  if (rec.type === 'image') {
    return true;
  }

  if (Array.isArray(rec.content) && contentArrayHasImage(rec.content)) {
    return true;
  }

  if (rec.type === 'function_result' && rec.result && typeof rec.result === 'object') {
    const resRec = rec.result as Record<string, unknown>;
    if (Array.isArray(resRec.images) && resRec.images.length > 0) {
      return true;
    }
    if (Array.isArray(resRec.content) && contentArrayHasImage(resRec.content)) {
      return true;
    }
  }

  return false;
}

function stripImagesFromContentArray(
  parts: readonly unknown[],
  placeholder = HISTORICAL_IMAGE_OMITTED_PLACEHOLDER,
): { parts: unknown[]; stripped: number } {
  if (!contentArrayHasImage(parts)) {
    return { parts: parts as unknown[], stripped: 0 };
  }

  let stripped = 0;
  const out: unknown[] = new Array(parts.length);

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'image') {
      stripped += 1;
      out[i] = {
        type: 'text',
        text: placeholder,
      };
    } else {
      out[i] = part;
    }
  }

  return { parts: out, stripped };
}

function stripImagesFromOlderItem(
  item: unknown,
  placeholder = HISTORICAL_IMAGE_OMITTED_PLACEHOLDER,
): { item: unknown; stripped: number } {
  if (!item || typeof item !== 'object') return { item, stripped: 0 };
  const rec = item as Record<string, unknown>;

  if (rec.type === 'image') {
    return {
      item: { type: 'text', text: placeholder },
      stripped: 1,
    };
  }

  if (Array.isArray(rec.content)) {
    const res = stripImagesFromContentArray(rec.content, placeholder);
    if (res.stripped > 0) {
      return {
        item: { ...rec, content: res.parts },
        stripped: res.stripped,
      };
    }
  }

  if (rec.type === 'function_result' && rec.result && typeof rec.result === 'object') {
    const resRec = rec.result as Record<string, unknown>;
    let stripped = 0;
    let nextRes: Record<string, unknown> | null = null;

    if (Array.isArray(resRec.images) && resRec.images.length > 0) {
      stripped += resRec.images.length;
      const existingText = typeof resRec.content === 'string' ? resRec.content : '';
      const prefix = `${placeholder}\n`;
      nextRes = {
        ...resRec,
        images: [],
        content: existingText.includes(HISTORICAL_IMAGE_OMITTED_PLACEHOLDER)
          ? existingText
          : `${prefix}${existingText}`.trim(),
      };
    }

    if (Array.isArray(resRec.content)) {
      const cleaned = stripImagesFromContentArray(resRec.content);
      if (cleaned.stripped > 0) {
        stripped += cleaned.stripped;
        nextRes = { ...(nextRes ?? resRec), content: cleaned.parts };
      }
    }

    if (stripped > 0 && nextRes) {
      return {
        item: { ...rec, result: nextRes },
        stripped,
      };
    }
  }

  return { item, stripped: 0 };
}

function softTrimOlderFunctionResult(
  item: unknown,
  maxChars: number,
  headChars: number,
  tailChars: number,
): { item: unknown; trimmed: boolean; savedChars: number } {
  if (!item || typeof item !== 'object') return { item, trimmed: false, savedChars: 0 };
  const rec = item as Record<string, unknown>;
  if (rec.type !== 'function_result' || !rec.result || typeof rec.result !== 'object') {
    return { item, trimmed: false, savedChars: 0 };
  }

  const resRec = rec.result as Record<string, unknown>;
  const toolName = typeof rec.name === 'string' && rec.name ? rec.name : 'tool';

  if (typeof resRec.content === 'string' && resRec.content.length > maxChars) {
    const trimmedContent = softTrimString(
      resRec.content,
      headChars,
      tailChars,
      `${toolName} result`,
    );
    if (trimmedContent.length < resRec.content.length) {
      return {
        item: {
          ...rec,
          result: { ...resRec, content: trimmedContent },
        },
        trimmed: true,
        savedChars: resRec.content.length - trimmedContent.length,
      };
    }
  }

  return { item, trimmed: false, savedChars: 0 };
}

function softTrimOlderFunctionCallArgs(
  item: unknown,
  maxChars: number,
  headChars: number,
  tailChars: number,
): { item: unknown; trimmedCount: number; savedChars: number } {
  if (!item || typeof item !== 'object') return { item, trimmedCount: 0, savedChars: 0 };
  const rec = item as Record<string, unknown>;
  if (rec.type !== 'function_call' || !rec.arguments || typeof rec.arguments !== 'object') {
    return { item, trimmedCount: 0, savedChars: 0 };
  }
  if (Array.isArray(rec.arguments)) {
    return { item, trimmedCount: 0, savedChars: 0 };
  }

  const argsRec = rec.arguments as Record<string, unknown>;
  const toolName = typeof rec.name === 'string' && rec.name ? rec.name : 'tool';
  let trimmedCount = 0;
  let savedChars = 0;
  let nextArgs: Record<string, unknown> | null = null;

  for (const k in argsRec) {
    if (!hasOwn.call(argsRec, k)) continue;
    const v = argsRec[k];
    if (typeof v === 'string' && v.length > maxChars) {
      const trimmedVal = softTrimString(v, headChars, tailChars, `${toolName}.${k}`);
      if (trimmedVal.length < v.length) {
        if (!nextArgs) nextArgs = { ...argsRec };
        nextArgs[k] = trimmedVal;
        trimmedCount += 1;
        savedChars += v.length - trimmedVal.length;
      }
    }
  }

  if (trimmedCount > 0 && nextArgs) {
    return {
      item: { ...rec, arguments: nextArgs },
      trimmedCount,
      savedChars,
    };
  }

  return { item, trimmedCount: 0, savedChars: 0 };
}

function hardClearOlderFunctionResult(
  item: unknown,
): { item: unknown; cleared: boolean; savedChars: number } {
  if (!item || typeof item !== 'object') return { item, cleared: false, savedChars: 0 };
  const rec = item as Record<string, unknown>;
  if (rec.type !== 'function_result' || !rec.result || typeof rec.result !== 'object') {
    return { item, cleared: false, savedChars: 0 };
  }
  const resRec = rec.result as Record<string, unknown>;
  if (
    typeof resRec.content === 'string' &&
    resRec.content.length > HARD_CLEARED_TOOL_RESULT_PLACEHOLDER.length + 32 &&
    resRec.content !== HARD_CLEARED_TOOL_RESULT_PLACEHOLDER
  ) {
    return {
      item: {
        ...rec,
        result: { ...resRec, content: HARD_CLEARED_TOOL_RESULT_PLACEHOLDER },
      },
      cleared: true,
      savedChars: resRec.content.length - HARD_CLEARED_TOOL_RESULT_PLACEHOLDER.length,
    };
  }
  return { item, cleared: false, savedChars: 0 };
}

export function pruneGoogleInteractionsInput(
  rawItems: readonly unknown[],
  policy?: GoogleContextPruningPolicy,
  incrementalState?: GoogleContextPruningIncrementalState,
): GoogleContextPruningResult {
  if (policy?.enabled === false || rawItems.length === 0) {
    if (incrementalState && rawItems.length === 0) {
      resetGoogleContextPruningState(incrementalState, '');
    }
    return {
      items: rawItems as unknown[],
      modified: false,
      totalTurns: 0,
      protectedTurnCount: 0,
      strippedImages: 0,
      foldedScreenshots: 0,
      softTrimmedToolResults: 0,
      softTrimmedCallArgs: 0,
      hardClearedToolResults: 0,
      estimatedCharsBefore: 0,
      estimatedCharsAfter: 0,
    };
  }

  const {
    pruningMode,
    keepRecentTurns,
    turnEpochSize,
    softTrimThresholdChars,
    hardClearThresholdChars,
    softTrimToolResultMaxChars,
    softTrimCallArgMaxChars,
    maxRetainedScreenshots,
    policyKey,
  } = resolveGoogleContextPruningPolicy(policy);

  const useState = Boolean(incrementalState && rawItems.length <= MAX_INCREMENTAL_ITEMS);
  let matchedCount = 0;
  let turnStartIndices: number[];
  let toolScreenshotIndices: number[];

  if (useState && incrementalState) {
    matchedCount = validateIncrementalPruningState(incrementalState, rawItems, policyKey);
    turnStartIndices = incrementalState.turnStartIndices;
    toolScreenshotIndices = incrementalState.toolScreenshotIndices;
  } else {
    if (incrementalState) {
      resetGoogleContextPruningState(incrementalState, '');
      incrementalState.cacheMisses += 1;
    }
    turnStartIndices = [];
    toolScreenshotIndices = [];
  }

  // Single read-only scan over unscanned tail items: locate real user turn boundaries
  // (excluding synthetic tool-image user_input wrappers) and candidate tool screenshots.
  for (let i = matchedCount; i < rawItems.length; i += 1) {
    const item = rawItems[i];
    if (useState && incrementalState) {
      incrementalState.itemFingerprints.push(fingerprintPruningItem(item));
    }
    if (!item || typeof item !== 'object') continue;
    const itemType = (item as { type?: unknown }).type;
    if (itemType === 'user_input') {
      if (isSyntheticToolImageWrapper(item, i > 0 ? rawItems[i - 1] : undefined)) {
        if (maxRetainedScreenshots > 0 && itemHasImage(item)) {
          toolScreenshotIndices.push(i);
        }
      } else {
        turnStartIndices.push(i);
      }
    } else if (itemType === 'function_result') {
      if (maxRetainedScreenshots > 0 && itemHasImage(item)) {
        toolScreenshotIndices.push(i);
      }
    }
  }
  if (useState && incrementalState) {
    incrementalState.itemCount = rawItems.length;
  }

  const totalTurns = turnStartIndices.length;
  const excessTurns = Math.max(0, totalTurns - keepRecentTurns);
  const prunedTurnCount =
    pruningMode === 'epoch'
      ? Math.floor(excessTurns / turnEpochSize) * turnEpochSize
      : excessTurns;
  const protectedStartIndex =
    prunedTurnCount > 0 ? turnStartIndices[prunedTurnCount]! : 0;
  const protectedTurnCount = totalTurns - prunedTurnCount;

  let working: unknown[] | null = null;
  const getWorking = (): unknown[] => {
    if (!working) {
      working = rawItems.slice();
    }
    return working;
  };

  let estimatedCharsBefore: number | null = null;
  let currentEstimatedChars = 0;
  const ensureEstimatedCharsBefore = (): number => {
    if (estimatedCharsBefore === null) {
      if (useState && incrementalState) {
        for (let i = incrementalState.cachedItemCharsCount; i < rawItems.length; i += 1) {
          const itemLen = estimateValueChars(rawItems[i], 1);
          incrementalState.itemChars.push(itemLen);
          incrementalState.cachedItemCharsSum += itemLen + 1;
        }
        incrementalState.cachedItemCharsCount = rawItems.length;
        estimatedCharsBefore = 2 + incrementalState.cachedItemCharsSum;
      } else {
        estimatedCharsBefore = estimateValueChars(rawItems);
      }
      currentEstimatedChars = estimatedCharsBefore;
    }
    return estimatedCharsBefore;
  };
  const getItemChars = (idx: number, item: unknown): number => {
    if (useState && incrementalState && idx < incrementalState.cachedItemCharsCount) {
      return incrementalState.itemChars[idx]!;
    }
    return estimateValueChars(item, 1);
  };

  let modified = false;
  let strippedImages = 0;
  let foldedScreenshots = 0;
  let softTrimmedToolResults = 0;
  let softTrimmedCallArgs = 0;
  let hardClearedToolResults = 0;
  let pass1CharsDelta = 0;
  let pass1bCharsDelta = 0;

  const canReusePrefix = Boolean(
    useState &&
      incrementalState &&
      matchedCount >= protectedStartIndex &&
      protectedStartIndex > 0 &&
      incrementalState.prefixEndIndex === protectedStartIndex &&
      incrementalState.prefixItems !== null,
  );

  const runPass1 = (resetChars: boolean) => {
    if (resetChars) {
      strippedImages = 0;
      pass1CharsDelta = 0;
      currentEstimatedChars = Math.max(0, (estimatedCharsBefore ?? 0) + pass1bCharsDelta);
    }
    for (let i = 0; i < protectedStartIndex; i += 1) {
      const item = rawItems[i];
      if (!itemHasImage(item)) continue;
      const res = stripImagesFromOlderItem(item);
      if (res.stripped > 0) {
        ensureEstimatedCharsBefore();
        const delta = estimateValueChars(res.item, 1) - getItemChars(i, item);
        getWorking()[i] = res.item;
        strippedImages += res.stripped;
        pass1CharsDelta += delta;
        modified = true;
        currentEstimatedChars = Math.max(0, currentEstimatedChars + delta);
      }
    }
  };

  // Pass 1: Always strip raw historical images from turns outside the protected tail.
  if (canReusePrefix && incrementalState) {
    pass1CharsDelta = incrementalState.prefixPass1CharsDelta;
    if (incrementalState.prefixStrippedImages > 0) {
      ensureEstimatedCharsBefore();
      strippedImages = incrementalState.prefixStrippedImages;
      modified = true;
      currentEstimatedChars = Math.max(0, currentEstimatedChars + pass1CharsDelta);
    }
  } else {
    runPass1(false);
  }

  // Pass 1b (Tier 3 Progressive Screenshot Folding): fold older tool-result screenshots
  // beyond `maxRetainedScreenshots` while preserving direct user-uploaded images.
  if (maxRetainedScreenshots > 0 && toolScreenshotIndices.length > maxRetainedScreenshots) {
    let firstProtectedShot = 0;
    if (protectedStartIndex > 0) {
      while (
        firstProtectedShot < toolScreenshotIndices.length &&
        toolScreenshotIndices[firstProtectedShot]! < protectedStartIndex
      ) {
        firstProtectedShot += 1;
      }
    }
    const protectedShotCount = toolScreenshotIndices.length - firstProtectedShot;
    if (protectedShotCount > maxRetainedScreenshots) {
      const foldedCount =
        pruningMode === 'epoch'
          ? Math.floor((protectedShotCount - 1) / maxRetainedScreenshots) * maxRetainedScreenshots
          : protectedShotCount - maxRetainedScreenshots;
      const foldEnd = firstProtectedShot + foldedCount;
      for (let k = firstProtectedShot; k < foldEnd; k += 1) {
        const idx = toolScreenshotIndices[k]!;
        const cachedFolded =
          useState && incrementalState && idx < matchedCount
            ? incrementalState.foldedByIndex.get(idx)
            : undefined;
        if (cachedFolded) {
          ensureEstimatedCharsBefore();
          getWorking()[idx] = cachedFolded.item;
          foldedScreenshots += cachedFolded.stripped;
          pass1bCharsDelta += cachedFolded.charsDelta;
          modified = true;
          currentEstimatedChars = Math.max(0, currentEstimatedChars + cachedFolded.charsDelta);
          continue;
        }
        const beforeItem = rawItems[idx];
        const res = stripImagesFromOlderItem(beforeItem, FOLDED_RECENT_SCREENSHOT_PLACEHOLDER);
        if (res.stripped > 0) {
          ensureEstimatedCharsBefore();
          const delta = estimateValueChars(res.item, 1) - getItemChars(idx, beforeItem);
          getWorking()[idx] = res.item;
          foldedScreenshots += res.stripped;
          pass1bCharsDelta += delta;
          modified = true;
          currentEstimatedChars = Math.max(0, currentEstimatedChars + delta);
          if (useState && incrementalState) {
            incrementalState.foldedByIndex.set(idx, {
              item: res.item,
              stripped: res.stripped,
              charsDelta: delta,
            });
          }
        }
      }
    }
  }

  if (prunedTurnCount === 0) {
    const beforeChars = estimatedCharsBefore ?? 0;
    return {
      items: working ?? (rawItems as unknown[]),
      modified,
      totalTurns,
      protectedTurnCount,
      strippedImages,
      foldedScreenshots,
      softTrimmedToolResults: 0,
      softTrimmedCallArgs: 0,
      hardClearedToolResults: 0,
      estimatedCharsBefore: beforeChars,
      estimatedCharsAfter: modified ? currentEstimatedChars : beforeChars,
    };
  }

  // Pass 2 & Pass 3 can run now; ensure we have the baseline char estimate once.
  const beforeChars = ensureEstimatedCharsBefore();
  const willRunPass2 = currentEstimatedChars > softTrimThresholdChars;
  const estAfterCachedPass2 =
    canReusePrefix && incrementalState && willRunPass2
      ? Math.max(0, currentEstimatedChars - incrementalState.prefixPass2SavedChars)
      : currentEstimatedChars;
  const willRunPass3IfReused = estAfterCachedPass2 > hardClearThresholdChars;

  if (
    canReusePrefix &&
    incrementalState &&
    incrementalState.prefixItems &&
    willRunPass2 === incrementalState.prefixPass2Ran &&
    willRunPass3IfReused === incrementalState.prefixPass3Ran &&
    (pruningMode === 'epoch' || !willRunPass3IfReused)
  ) {
    softTrimmedToolResults = incrementalState.prefixSoftTrimmedToolResults;
    softTrimmedCallArgs = incrementalState.prefixSoftTrimmedCallArgs;
    hardClearedToolResults = incrementalState.prefixHardClearedToolResults;
    if (
      strippedImages > 0 ||
      softTrimmedToolResults > 0 ||
      softTrimmedCallArgs > 0 ||
      hardClearedToolResults > 0
    ) {
      const out = getWorking();
      for (let i = 0; i < protectedStartIndex; i += 1) {
        out[i] = incrementalState.prefixItems[i];
      }
      modified = true;
    }
    currentEstimatedChars = Math.max(
      0,
      estAfterCachedPass2 - (willRunPass3IfReused ? incrementalState.prefixPass3SavedChars : 0),
    );
    return {
      items: working ?? (rawItems as unknown[]),
      modified,
      totalTurns,
      protectedTurnCount,
      strippedImages,
      foldedScreenshots,
      softTrimmedToolResults,
      softTrimmedCallArgs,
      hardClearedToolResults,
      estimatedCharsBefore: beforeChars,
      estimatedCharsAfter: modified ? currentEstimatedChars : beforeChars,
    };
  }

  if (canReusePrefix) {
    runPass1(true);
  }

  // Pass 2: Soft-trim oversized tool outputs and giant inline function_call payloads
  // (e.g. multi-KB HTML writes or browser DOM dumps) in older turns.
  const pass2Ran = currentEstimatedChars > softTrimThresholdChars;
  let pass2SavedChars = 0;
  if (pass2Ran) {
    for (let i = 0; i < protectedStartIndex; i += 1) {
      const item = (working ?? rawItems)[i];
      const toolRes = softTrimOlderFunctionResult(
        item,
        softTrimToolResultMaxChars,
        DEFAULT_SOFT_TRIM_TOOL_RESULT_HEAD_CHARS,
        DEFAULT_SOFT_TRIM_TOOL_RESULT_TAIL_CHARS,
      );
      if (toolRes.trimmed) {
        getWorking()[i] = toolRes.item;
        softTrimmedToolResults += 1;
        pass2SavedChars += toolRes.savedChars;
        modified = true;
        currentEstimatedChars = Math.max(0, currentEstimatedChars - toolRes.savedChars);
        continue;
      }

      const callRes = softTrimOlderFunctionCallArgs(
        item,
        softTrimCallArgMaxChars,
        DEFAULT_SOFT_TRIM_CALL_ARG_HEAD_CHARS,
        DEFAULT_SOFT_TRIM_CALL_ARG_TAIL_CHARS,
      );
      if (callRes.trimmedCount > 0) {
        getWorking()[i] = callRes.item;
        softTrimmedCallArgs += callRes.trimmedCount;
        pass2SavedChars += callRes.savedChars;
        modified = true;
        currentEstimatedChars = Math.max(0, currentEstimatedChars - callRes.savedChars);
      }
    }
  }

  // Pass 3: Hard-clear oldest non-protected tool results if payload still exceeds hard threshold.
  // In `'epoch'` mode, clear all eligible `function_result` items in `0..protectedStartIndex-1`
  // in a single batch so subsequent tool steps in the active epoch do not mutate the prefix.
  const pass3Ran = currentEstimatedChars > hardClearThresholdChars;
  let pass3SavedChars = 0;
  if (pass3Ran) {
    for (let i = 0; i < protectedStartIndex; i += 1) {
      if (pruningMode === 'sliding' && currentEstimatedChars <= hardClearThresholdChars) break;
      const item = (working ?? rawItems)[i];
      const cleared = hardClearOlderFunctionResult(item);
      if (cleared.cleared) {
        getWorking()[i] = cleared.item;
        hardClearedToolResults += 1;
        pass3SavedChars += cleared.savedChars;
        modified = true;
        currentEstimatedChars = Math.max(0, currentEstimatedChars - cleared.savedChars);
      }
    }
  }

  if (useState && incrementalState && protectedStartIndex > 0) {
    savePrunedPrefixSnapshot(incrementalState, protectedStartIndex, working ?? rawItems, {
      pass2Ran,
      pass3Ran,
      strippedImages,
      pass1CharsDelta,
      softTrimmedToolResults,
      softTrimmedCallArgs,
      pass2SavedChars,
      hardClearedToolResults,
      pass3SavedChars,
    });
  }

  const estimatedCharsAfter = modified ? currentEstimatedChars : beforeChars;
  return {
    items: working ?? (rawItems as unknown[]),
    modified,
    totalTurns,
    protectedTurnCount,
    strippedImages,
    foldedScreenshots,
    softTrimmedToolResults,
    softTrimmedCallArgs,
    hardClearedToolResults,
    estimatedCharsBefore: beforeChars,
    estimatedCharsAfter,
  };
}

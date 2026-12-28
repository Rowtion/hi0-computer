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

export const HISTORICAL_IMAGE_OMITTED_PLACEHOLDER =
  '[Historical image omitted — already processed in an earlier turn]';

const FOLDED_RECENT_SCREENSHOT_PLACEHOLDER =
  '[Earlier visual screenshot folded to preserve token budget — latest desktop state remains visible]';

export const HARD_CLEARED_TOOL_RESULT_PLACEHOLDER =
  '[Earlier tool result cleared — full history remains searchable via recall_history]';

const DEFAULT_KEEP_RECENT_TURNS = 3;
const DEFAULT_MAX_RETAINED_SCREENSHOTS = 3;
const DEFAULT_SOFT_TRIM_THRESHOLD_CHARS = 24_000;
const DEFAULT_HARD_CLEAR_THRESHOLD_CHARS = 80_000;
const DEFAULT_SOFT_TRIM_TOOL_RESULT_MAX_CHARS = 4_000;
const DEFAULT_SOFT_TRIM_TOOL_RESULT_HEAD_CHARS = 1_200;
const DEFAULT_SOFT_TRIM_TOOL_RESULT_TAIL_CHARS = 800;
const DEFAULT_SOFT_TRIM_CALL_ARG_MAX_CHARS = 6_000;
const DEFAULT_SOFT_TRIM_CALL_ARG_HEAD_CHARS = 1_000;
const DEFAULT_SOFT_TRIM_CALL_ARG_TAIL_CHARS = 400;

export interface GoogleContextPruningPolicy {
  /** Disable wire-level pruning explicitly (default `true`). */
  enabled?: boolean;
  /** Number of newest user turns preserved verbatim for prompt-cache stability (default `3`). */
  keepRecentTurns?: number;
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
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      sum += k.length + 3 + estimateValueChars(v, depth + 1);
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

function stripImagesFromContentArray(
  parts: readonly unknown[],
  placeholder = HISTORICAL_IMAGE_OMITTED_PLACEHOLDER,
): { parts: unknown[]; stripped: number } {
  let stripped = 0;
  let changed = false;
  const out: unknown[] = [];

  for (const part of parts) {
    if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'image') {
      stripped += 1;
      changed = true;
      out.push({
        type: 'text',
        text: placeholder,
      });
    } else {
      out.push(part);
    }
  }

  return { parts: changed ? out : (parts as unknown[]), stripped };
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

  for (const [k, v] of Object.entries(argsRec)) {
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
): GoogleContextPruningResult {
  const estimatedCharsBefore = estimateValueChars(rawItems);
  if (policy?.enabled === false || rawItems.length === 0) {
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
      estimatedCharsBefore,
      estimatedCharsAfter: estimatedCharsBefore,
    };
  }

  const keepRecentTurns = Math.max(
    1,
    Math.floor(policy?.keepRecentTurns ?? DEFAULT_KEEP_RECENT_TURNS),
  );
  const softTrimThresholdChars = Math.max(
    1_000,
    Math.floor(policy?.softTrimThresholdChars ?? DEFAULT_SOFT_TRIM_THRESHOLD_CHARS),
  );
  const hardClearThresholdChars = Math.max(
    softTrimThresholdChars,
    Math.floor(policy?.hardClearThresholdChars ?? DEFAULT_HARD_CLEAR_THRESHOLD_CHARS),
  );
  const softTrimToolResultMaxChars = Math.max(
    256,
    Math.floor(policy?.softTrimToolResultMaxChars ?? DEFAULT_SOFT_TRIM_TOOL_RESULT_MAX_CHARS),
  );
  const softTrimCallArgMaxChars = Math.max(
    256,
    Math.floor(policy?.softTrimCallArgMaxChars ?? DEFAULT_SOFT_TRIM_CALL_ARG_MAX_CHARS),
  );

  // Locate real user turn boundaries (excluding synthetic tool-image user_input wrappers).
  const turnStartIndices: number[] = [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const item = rawItems[i];
    if (
      item &&
      typeof item === 'object' &&
      (item as { type?: unknown }).type === 'user_input' &&
      !isSyntheticToolImageWrapper(item, i > 0 ? rawItems[i - 1] : undefined)
    ) {
      turnStartIndices.push(i);
    }
  }

  const maxRetainedScreenshots =
    policy?.maxRetainedScreenshots !== undefined
      ? Math.max(0, Math.floor(policy.maxRetainedScreenshots))
      : DEFAULT_MAX_RETAINED_SCREENSHOTS;

  const totalTurns = turnStartIndices.length;
  const protectedStartIndex =
    totalTurns > keepRecentTurns ? turnStartIndices[totalTurns - keepRecentTurns]! : 0;
  const working = rawItems.slice();
  let modified = false;
  let strippedImages = 0;
  let foldedScreenshots = 0;
  let softTrimmedToolResults = 0;
  let softTrimmedCallArgs = 0;
  let hardClearedToolResults = 0;
  let currentEstimatedChars = estimatedCharsBefore;

  // Pass 1: Always strip raw historical images from turns outside the protected tail
  // so old screenshots/uploads never accumulate indefinitely or inflate token cost.
  for (let i = 0; i < protectedStartIndex; i += 1) {
    const beforeLen = estimateValueChars(working[i]);
    const res = stripImagesFromOlderItem(working[i]);
    if (res.stripped > 0) {
      working[i] = res.item;
      strippedImages += res.stripped;
      modified = true;
      currentEstimatedChars -= Math.max(0, beforeLen - estimateValueChars(res.item));
    }
  }

  // Pass 1b (Tier 3 Progressive Screenshot Folding): even inside recent turns, fold older
  // tool-result screenshots beyond `maxRetainedScreenshots` (default 3) while NEVER touching
  // direct user-uploaded images so Gemini prompt caching & user attachments stay intact.
  if (maxRetainedScreenshots > 0) {
    const toolScreenshotIndices: number[] = [];
    for (let i = protectedStartIndex; i < working.length; i += 1) {
      const item = working[i];
      const isToolResultOrWrapper =
        (item && typeof item === 'object' && (item as { type?: unknown }).type === 'function_result') ||
        isSyntheticToolImageWrapper(item, i > 0 ? working[i - 1] : undefined);
      if (!isToolResultOrWrapper) continue;
      const probe = stripImagesFromOlderItem(item);
      if (probe.stripped > 0) {
        toolScreenshotIndices.push(i);
      }
    }
    if (toolScreenshotIndices.length > maxRetainedScreenshots) {
      const foldCutoff = toolScreenshotIndices.length - maxRetainedScreenshots;
      for (let k = 0; k < foldCutoff; k += 1) {
        const idx = toolScreenshotIndices[k]!;
        const beforeLen = estimateValueChars(working[idx]);
        const res = stripImagesFromOlderItem(working[idx], FOLDED_RECENT_SCREENSHOT_PLACEHOLDER);
        if (res.stripped > 0) {
          working[idx] = res.item;
          foldedScreenshots += res.stripped;
          modified = true;
          currentEstimatedChars -= Math.max(0, beforeLen - estimateValueChars(res.item));
        }
      }
    }
  }

  if (totalTurns <= keepRecentTurns) {
    const estimatedCharsAfter = modified ? estimateValueChars(working) : estimatedCharsBefore;
    return {
      items: modified ? working : (rawItems as unknown[]),
      modified,
      totalTurns,
      protectedTurnCount: totalTurns,
      strippedImages,
      foldedScreenshots,
      softTrimmedToolResults: 0,
      softTrimmedCallArgs: 0,
      hardClearedToolResults: 0,
      estimatedCharsBefore,
      estimatedCharsAfter,
    };
  }

  // Pass 2: Soft-trim oversized tool outputs and giant inline function_call payloads
  // (e.g. multi-KB HTML writes or browser DOM dumps) in older turns.
  if (currentEstimatedChars > softTrimThresholdChars) {
    for (let i = 0; i < protectedStartIndex; i += 1) {
      const toolRes = softTrimOlderFunctionResult(
        working[i],
        softTrimToolResultMaxChars,
        DEFAULT_SOFT_TRIM_TOOL_RESULT_HEAD_CHARS,
        DEFAULT_SOFT_TRIM_TOOL_RESULT_TAIL_CHARS,
      );
      if (toolRes.trimmed) {
        working[i] = toolRes.item;
        softTrimmedToolResults += 1;
        modified = true;
        currentEstimatedChars = Math.max(0, currentEstimatedChars - toolRes.savedChars);
        continue;
      }

      const callRes = softTrimOlderFunctionCallArgs(
        working[i],
        softTrimCallArgMaxChars,
        DEFAULT_SOFT_TRIM_CALL_ARG_HEAD_CHARS,
        DEFAULT_SOFT_TRIM_CALL_ARG_TAIL_CHARS,
      );
      if (callRes.trimmedCount > 0) {
        working[i] = callRes.item;
        softTrimmedCallArgs += callRes.trimmedCount;
        modified = true;
        currentEstimatedChars = Math.max(0, currentEstimatedChars - callRes.savedChars);
      }
    }
  }

  // Pass 3: Hard-clear oldest non-protected tool results if payload still exceeds hard threshold.
  if (currentEstimatedChars > hardClearThresholdChars) {
    for (let i = 0; i < protectedStartIndex; i += 1) {
      if (currentEstimatedChars <= hardClearThresholdChars) break;
      const cleared = hardClearOlderFunctionResult(working[i]);
      if (cleared.cleared) {
        working[i] = cleared.item;
        hardClearedToolResults += 1;
        modified = true;
        currentEstimatedChars = Math.max(0, currentEstimatedChars - cleared.savedChars);
      }
    }
  }

  const estimatedCharsAfter = modified ? estimateValueChars(working) : estimatedCharsBefore;
  return {
    items: modified ? working : (rawItems as unknown[]),
    modified,
    totalTurns,
    protectedTurnCount: keepRecentTurns,
    strippedImages,
    foldedScreenshots,
    softTrimmedToolResults,
    softTrimmedCallArgs,
    hardClearedToolResults,
    estimatedCharsBefore,
    estimatedCharsAfter,
  };
}

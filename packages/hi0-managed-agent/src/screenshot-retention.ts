const DEFAULT_MAX_INLINE_TOOL_SCREENSHOTS = 5;
const DEFAULT_MAX_INLINE_TOOL_SCREENSHOT_BASE64_BYTES = 6 * 1024 * 1024; // 6 MiB base64 (~4.5 MiB raw)
const DEFAULT_RETENTION_MODE = 'epoch' as const;

export type ScreenshotRetentionMode = 'epoch' | 'sliding';

export interface ScreenshotRetentionPolicy {
  /** Maximum tool-result image groups to retain inline per epoch or window (default 5, minimum 1). */
  maxInlineToolScreenshots?: number;
  /**
   * Maximum total base64 bytes across retained inline tool-result image groups (default 6 MiB).
   * The newest tool-result image group is always retained even if it alone exceeds this budget.
   */
  maxInlineToolScreenshotBase64Bytes?: number;
  /**
   * Retention strategy (default `'epoch'`).
   * - `'epoch'`: forward greedy epoch packing for prompt-prefix cache stability; compacts all
   *   prior epochs at once when the next screenshot exceeds the count or byte ceiling.
   * - `'sliding'`: legacy backward sliding window keeping the newest suffix within limits.
   */
  retentionMode?: ScreenshotRetentionMode;
}

interface ResolvedScreenshotRetentionPolicy {
  maxInlineToolScreenshots: number;
  maxInlineToolScreenshotBase64Bytes: number;
  retentionMode: ScreenshotRetentionMode;
}

export interface ToolScreenshotGroup {
  id: number;
  base64Bytes: number;
}

export function resolveScreenshotRetentionPolicy(
  policy?: ScreenshotRetentionPolicy,
): ResolvedScreenshotRetentionPolicy {
  const rawMaxCount = policy?.maxInlineToolScreenshots;
  const maxInlineToolScreenshots =
    typeof rawMaxCount === 'number' && Number.isFinite(rawMaxCount)
      ? Math.max(1, Math.floor(rawMaxCount))
      : DEFAULT_MAX_INLINE_TOOL_SCREENSHOTS;

  const rawMaxBytes = policy?.maxInlineToolScreenshotBase64Bytes;
  const maxInlineToolScreenshotBase64Bytes =
    typeof rawMaxBytes === 'number' && Number.isFinite(rawMaxBytes) && rawMaxBytes > 0
      ? Math.max(1, Math.floor(rawMaxBytes))
      : DEFAULT_MAX_INLINE_TOOL_SCREENSHOT_BASE64_BYTES;

  const retentionMode: ScreenshotRetentionMode =
    policy?.retentionMode === 'sliding' ? 'sliding' : DEFAULT_RETENTION_MODE;

  return {
    maxInlineToolScreenshots,
    maxInlineToolScreenshotBase64Bytes,
    retentionMode,
  };
}

function selectRetainedSlidingGroups(
  groups: readonly ToolScreenshotGroup[],
  resolved: ResolvedScreenshotRetentionPolicy,
): Set<number> {
  const retained = new Set<number>();
  let retainedCount = 0;
  let usedBytes = 0;

  for (let i = groups.length - 1; i >= 0; i -= 1) {
    const group = groups[i];
    const groupBytes = Math.max(0, group.base64Bytes);

    if (retainedCount === 0) {
      retained.add(group.id);
      retainedCount = 1;
      usedBytes = groupBytes;
      continue;
    }

    if (retainedCount >= resolved.maxInlineToolScreenshots) {
      break;
    }

    if (usedBytes + groupBytes > resolved.maxInlineToolScreenshotBase64Bytes) {
      break;
    }

    retained.add(group.id);
    retainedCount += 1;
    usedBytes += groupBytes;
  }

  return retained;
}

/**
 * Selects which tool-result screenshot groups to retain inline.
 *
 * In the default `'epoch'` mode, groups are packed forward greedily from index `0` to
 * `groups.length - 1` into strictly causal epochs bounded by `maxInlineToolScreenshots` and
 * `maxInlineToolScreenshotBase64Bytes`, and only the active final epoch is retained. This keeps
 * the prompt prefix byte-identical across steps within an epoch so provider prompt caches hit.
 *
 * The newest group (`groups[groups.length - 1]`) is always retained regardless of its size so
 * current-step coordinate targeting and visual reasoning are never degraded.
 */
export function selectRetainedToolScreenshotGroups(
  groups: readonly ToolScreenshotGroup[],
  policy?: ScreenshotRetentionPolicy,
): Set<number> {
  if (groups.length === 0) return new Set<number>();

  const resolved = resolveScreenshotRetentionPolicy(policy);
  if (resolved.retentionMode === 'sliding') {
    return selectRetainedSlidingGroups(groups, resolved);
  }

  let epochIds: number[] = [];
  let epochBytes = 0;

  for (let i = 0; i < groups.length; i += 1) {
    const group = groups[i];
    const groupBytes = Math.max(0, group.base64Bytes);

    if (
      epochIds.length === 0 ||
      epochIds.length >= resolved.maxInlineToolScreenshots ||
      epochBytes + groupBytes > resolved.maxInlineToolScreenshotBase64Bytes
    ) {
      epochIds = [group.id];
      epochBytes = groupBytes;
      continue;
    }

    epochIds.push(group.id);
    epochBytes += groupBytes;
  }

  return new Set(epochIds);
}

export function formatOmittedToolScreenshotsPlaceholder(omittedCount: number): string {
  const count = Math.max(1, Math.floor(omittedCount));
  return count === 1
    ? '[Historical tool screenshot omitted to stay within retention budget]'
    : `[${count} historical tool screenshots omitted to stay within retention budget]`;
}

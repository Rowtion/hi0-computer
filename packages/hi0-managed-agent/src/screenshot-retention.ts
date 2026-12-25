const DEFAULT_MAX_INLINE_TOOL_SCREENSHOTS = 2;
const DEFAULT_MAX_INLINE_TOOL_SCREENSHOT_BASE64_BYTES = 4 * 1024 * 1024; // 4 MiB base64 (~3 MiB raw)

export interface ScreenshotRetentionPolicy {
  /** Maximum newest tool-result image groups to retain inline per request (default 2, minimum 1). */
  maxInlineToolScreenshots?: number;
  /**
   * Maximum total base64 bytes across retained inline tool-result image groups (default 4 MiB).
   * The newest tool-result image group is always retained even if it alone exceeds this budget.
   */
  maxInlineToolScreenshotBase64Bytes?: number;
}

export interface ResolvedScreenshotRetentionPolicy {
  maxInlineToolScreenshots: number;
  maxInlineToolScreenshotBase64Bytes: number;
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

  return {
    maxInlineToolScreenshots,
    maxInlineToolScreenshotBase64Bytes,
  };
}

/**
 * Selects the newest contiguous suffix of tool-result screenshot groups that fit within the
 * configured count and total inline base64 byte budget.
 *
 * The newest group (`groups[groups.length - 1]`) is always retained regardless of its size so
 * current-step coordinate targeting and visual reasoning are never degraded.
 */
export function selectRetainedToolScreenshotGroups(
  groups: readonly ToolScreenshotGroup[],
  policy?: ScreenshotRetentionPolicy,
): Set<number> {
  const retained = new Set<number>();
  if (groups.length === 0) return retained;

  const resolved = resolveScreenshotRetentionPolicy(policy);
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

export function formatOmittedToolScreenshotsPlaceholder(omittedCount: number): string {
  const count = Math.max(1, Math.floor(omittedCount));
  return count === 1
    ? '[Historical tool screenshot omitted to stay within retention budget]'
    : `[${count} historical tool screenshots omitted to stay within retention budget]`;
}

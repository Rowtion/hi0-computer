export interface FileEditOperation {
  oldText: string;
  newText: string;
  replaceAll?: boolean;
}

export interface ApplyFileEditsResult {
  ok: boolean;
  content?: string;
  appliedCount: number;
  fuzzyMatches: number;
  error?: string;
  failedIndex?: number;
}

/**
 * Normalize line endings to LF and strip trailing horizontal whitespace per line
 * for fallback matching when an external LLM slightly alters trailing spaces.
 */
function normalizeLinesForFuzzyMatch(text: string): {
  lines: string[];
  normalized: string[];
  lineStarts: number[];
} {
  const lines: string[] = [];
  const normalized: string[] = [];
  const lineStarts: number[] = [];
  let pos = 0;
  const len = text.length;
  while (pos <= len) {
    lineStarts.push(pos);
    const nl = text.indexOf('\n', pos);
    if (nl === -1) {
      const raw = text.slice(pos);
      lines.push(raw);
      normalized.push(raw.replace(/[ \t\r]+$/, ''));
      break;
    }
    const raw = text.slice(pos, nl + 1);
    lines.push(raw);
    normalized.push(raw.replace(/[ \t\r]+\n$/, '\n').replace(/\r\n$/, '\n'));
    pos = nl + 1;
    if (pos === len) break;
  }
  return { lines, normalized, lineStarts };
}

function findFuzzyLineRange(
  haystack: string,
  needle: string,
): { start: number; end: number } | null {
  const needleNormalizedLines = needle
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/, ''));
  if (needleNormalizedLines.length === 0) return null;

  const { lines, normalized, lineStarts } = normalizeLinesForFuzzyMatch(haystack);
  const strippedHaystack = normalized.map((l) => l.replace(/\n$/, ''));
  const m = needleNormalizedLines.length;
  if (m > strippedHaystack.length) return null;

  const matches: Array<{ start: number; end: number }> = [];
  for (let i = 0; i <= strippedHaystack.length - m; i += 1) {
    let matched = true;
    for (let j = 0; j < m; j += 1) {
      if (strippedHaystack[i + j] !== needleNormalizedLines[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      const start = lineStarts[i];
      const lastIdx = i + m - 1;
      const lastLine = lines[lastIdx];
      const hasTrailingNewlineInNeedle = needle.endsWith('\n');
      const endOffset =
        !hasTrailingNewlineInNeedle && lastLine.endsWith('\n')
          ? lastLine.endsWith('\r\n')
            ? lastLine.length - 2
            : lastLine.length - 1
          : lastLine.length;
      const end = lineStarts[lastIdx] + endOffset;
      matches.push({ start, end });
      if (matches.length > 1) {
        return null; // Ambiguous fuzzy match
      }
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Atomically apply one or more targeted search/replace edits to text content.
 * Prefers exact string matching; falls back to unambiguous trailing-whitespace-normalized
 * line matching when exact match fails.
 */
export function applyTargetedFileEdits(
  original: string,
  edits: readonly FileEditOperation[],
): ApplyFileEditsResult {
  if (!Array.isArray(edits) || edits.length === 0) {
    return {
      ok: false,
      appliedCount: 0,
      fuzzyMatches: 0,
      error: 'At least one edit ({ oldText, newText }) is required.',
    };
  }

  let current = original;
  let appliedCount = 0;
  let fuzzyMatches = 0;

  for (let i = 0; i < edits.length; i += 1) {
    const edit = edits[i];
    if (typeof edit?.oldText !== 'string' || edit.oldText.length === 0) {
      return {
        ok: false,
        appliedCount,
        fuzzyMatches,
        failedIndex: i,
        error: `Edit #${i + 1}: oldText must be a non-empty string.`,
      };
    }
    if (typeof edit.newText !== 'string') {
      return {
        ok: false,
        appliedCount,
        fuzzyMatches,
        failedIndex: i,
        error: `Edit #${i + 1}: newText must be a string.`,
      };
    }

    const firstIdx = current.indexOf(edit.oldText);
    if (firstIdx !== -1) {
      if (edit.replaceAll) {
        const parts = current.split(edit.oldText);
        const occurrences = parts.length - 1;
        const projectedLen =
          current.length + occurrences * (edit.newText.length - edit.oldText.length);
        if (projectedLen > 8 * 1024 * 1024) {
          return {
            ok: false,
            appliedCount,
            fuzzyMatches,
            failedIndex: i,
            error: `Edit #${i + 1}: replacement would exceed maximum safe file size (8 MB).`,
          };
        }
        appliedCount += occurrences;
        current = parts.join(edit.newText);
      } else {
        const secondIdx = current.indexOf(edit.oldText, firstIdx + edit.oldText.length);
        if (secondIdx !== -1) {
          return {
            ok: false,
            appliedCount,
            fuzzyMatches,
            failedIndex: i,
            error: `Edit #${i + 1}: oldText matched multiple locations; include more surrounding context or pass replaceAll=true.`,
          };
        }
        const projectedLen = current.length - edit.oldText.length + edit.newText.length;
        if (projectedLen > 8 * 1024 * 1024) {
          return {
            ok: false,
            appliedCount,
            fuzzyMatches,
            failedIndex: i,
            error: `Edit #${i + 1}: replacement would exceed maximum safe file size (8 MB).`,
          };
        }
        current =
          current.slice(0, firstIdx) + edit.newText + current.slice(firstIdx + edit.oldText.length);
        appliedCount += 1;
      }
      continue;
    }

    // Fallback: unambiguous trailing-whitespace / CRLF normalized line match
    if (!edit.replaceAll) {
      const fuzzy = findFuzzyLineRange(current, edit.oldText);
      if (fuzzy) {
        current = current.slice(0, fuzzy.start) + edit.newText + current.slice(fuzzy.end);
        appliedCount += 1;
        fuzzyMatches += 1;
        continue;
      }
    }

    return {
      ok: false,
      appliedCount,
      fuzzyMatches,
      failedIndex: i,
      error: `Edit #${i + 1}: oldText was not found in file. Read the target lines first and retry with exact context.`,
    };
  }

  return {
    ok: true,
    content: current,
    appliedCount,
    fuzzyMatches,
  };
}

/**
 * Lightweight zero-dependency syntax guard for edited files (currently JSON).
 * Returns an error message when syntax is broken so invalid edits are rejected immediately.
 */
export function validateEditedFileSyntax(filePath: string, content: string): string | null {
  const lower = filePath.trim().toLowerCase();
  if (lower.endsWith('.json')) {
    try {
      JSON.parse(content);
    } catch (err) {
      return `Invalid JSON after edit: ${(err as Error).message}`;
    }
  }
  return null;
}

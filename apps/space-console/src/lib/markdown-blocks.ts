import type { EditorLanguage } from './file-types';

interface MarkdownListItem {
  rawText: string;
  children: MarkdownListGroup | null;
}

export interface MarkdownListGroup {
  ordered: boolean;
  start: number;
  items: MarkdownListItem[];
}

export type MarkdownBlockToken =
  | { type: 'code'; langTag: string; code: string; fenceClosed: boolean }
  | { type: 'hr' }
  | { type: 'heading'; level: number; text: string }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'list'; group: MarkdownListGroup }
  | { type: 'paragraph'; lines: string[] };

export interface MarkdownBlockSegment {
  token: MarkdownBlockToken;
  startLine: number;
  endLine: number;
  startOffset: number;
  endOffset: number;
  rawText: string;
  hi0UiIndex: number | null;
}

export interface IncrementalMarkdownBlockCache {
  prevSource: string;
  finalizedSegments: MarkdownBlockSegment[];
  activeSegments: MarkdownBlockSegment[];
  reparseOffset: number;
  reparseLineBase: number;
  finalizedHi0UiCount: number;
}

export interface IncrementalMarkdownParseResult {
  reset: boolean;
  finalizedSegments: readonly MarkdownBlockSegment[];
  newlyFinalizedStart: number;
  activeSegments: readonly MarkdownBlockSegment[];
}

function isHi0UiLangTag(langTag: string): boolean {
  const normalized = langTag.toLowerCase();
  return normalized === 'hi0-ui' || normalized === 'hi0_ui' || normalized === 'hi0ui';
}

export function parseCodeLang(raw: string): EditorLanguage {
  const clean = raw.trim().toLowerCase();
  if (clean === 'ts' || clean === 'tsx' || clean === 'typescript') return 'typescript';
  if (clean === 'js' || clean === 'jsx' || clean === 'javascript') return 'javascript';
  if (clean === 'py' || clean === 'python') return 'python';
  if (clean === 'json' || clean === 'jsonc') return 'json';
  if (clean === 'yml' || clean === 'yaml' || clean === 'toml') return 'yaml';
  if (clean === 'sh' || clean === 'bash' || clean === 'zsh' || clean === 'shell') return 'shell';
  if (clean === 'css' || clean === 'scss') return 'css';
  if (clean === 'html' || clean === 'xml' || clean === 'svg') return 'html';
  if (clean === 'rs' || clean === 'rust') return 'rust';
  if (clean === 'go' || clean === 'golang') return 'go';
  if (clean === 'c' || clean === 'cpp' || clean === 'c++' || clean === 'java' || clean === 'swift') {
    return 'c';
  }
  if (clean === 'sql') return 'sql';
  return 'text';
}

export function isSafeHref(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase();
  return (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('mailto:') ||
    trimmed.startsWith('#')
  );
}

export function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

interface ParsedListLine {
  indent: number;
  ordered: boolean;
  orderStart: number;
  rawText: string;
}

function parseListLine(line: string): ParsedListLine | null {
  const expanded = line.replace(/\t/g, '  ');
  const ulMatch = /^( *)([-*+])\s+(.*)$/.exec(expanded);
  if (ulMatch) {
    return {
      indent: ulMatch[1].length,
      ordered: false,
      orderStart: 1,
      rawText: ulMatch[3],
    };
  }
  const olMatch = /^( *)(\d+)\.\s+(.*)$/.exec(expanded);
  if (olMatch) {
    return {
      indent: olMatch[1].length,
      ordered: true,
      orderStart: Number(olMatch[2]) || 1,
      rawText: olMatch[3],
    };
  }
  return null;
}

function consumeNestedList(
  lines: readonly string[],
  startIdx: number,
  minIndent: number,
): { group: MarkdownListGroup; nextIdx: number } {
  const first = parseListLine(lines[startIdx])!;
  const baseIndent = first.indent;
  const group: MarkdownListGroup = {
    ordered: first.ordered,
    start: first.orderStart,
    items: [],
  };

  let i = startIdx;
  while (i < lines.length) {
    if (!lines[i].trim()) {
      // Peek past a single blank line if the list continues at >= baseIndent
      if (i + 1 < lines.length) {
        const nextParsed = parseListLine(lines[i + 1]);
        if (nextParsed && nextParsed.indent >= baseIndent) {
          i += 1;
          continue;
        }
      }
      break;
    }

    const parsed = parseListLine(lines[i]);
    if (!parsed) break;
    if (parsed.indent < minIndent || parsed.indent < baseIndent) break;

    if (parsed.indent > baseIndent && group.items.length > 0) {
      const childRes = consumeNestedList(lines, i, baseIndent + 1);
      group.items[group.items.length - 1].children = childRes.group;
      i = childRes.nextIdx;
      continue;
    }

    if (parsed.ordered !== group.ordered && parsed.indent === baseIndent) {
      break;
    }

    group.items.push({
      rawText: parsed.rawText,
      children: null,
    });
    i += 1;
  }

  return { group, nextIdx: i };
}

function scanLinesWithOffsets(
  source: string,
  baseOffset: number,
): { lines: string[]; offsets: number[] } {
  const lines: string[] = [];
  const offsets: number[] = [];
  let pos = baseOffset;
  const len = source.length;

  while (pos <= len) {
    const nlIdx = source.indexOf('\n', pos);
    offsets.push(pos);
    if (nlIdx === -1) {
      lines.push(source.slice(pos));
      break;
    }
    const lineEnd = nlIdx > pos && source.charCodeAt(nlIdx - 1) === 13 ? nlIdx - 1 : nlIdx;
    lines.push(source.slice(pos, lineEnd));
    pos = nlIdx + 1;
  }

  offsets.push(len);
  return { lines, offsets };
}

function parseLinesToSegments(
  lines: readonly string[],
  offsets: readonly number[],
  source: string,
  baseLine: number,
  baseHi0UiIndex: number,
): MarkdownBlockSegment[] {
  const segments: MarkdownBlockSegment[] = [];
  let i = 0;
  let hi0UiIndex = baseHi0UiIndex;

  const pushSegment = (startIdx: number, endIdx: number, token: MarkdownBlockToken) => {
    const startOffset = offsets[startIdx];
    const endOffset = offsets[endIdx];
    const uiIdx = token.type === 'code' && isHi0UiLangTag(token.langTag) ? hi0UiIndex++ : null;
    segments.push({
      token,
      startLine: baseLine + startIdx,
      endLine: baseLine + endIdx,
      startOffset,
      endOffset,
      rawText: source.slice(startOffset, endOffset),
      hi0UiIndex: uiIdx,
    });
  };

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const startIdx = i;

    // Fenced code block
    const fenceMatch = /^```(.*)$/.exec(line.trim());
    if (fenceMatch) {
      const langTag = (fenceMatch[1] || '').trim().split(/\s+/)[0] || '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      const fenceClosed = i < lines.length;
      if (fenceClosed) i += 1;
      pushSegment(startIdx, i, {
        type: 'code',
        langTag,
        code: codeLines.join('\n'),
        fenceClosed,
      });
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      i += 1;
      pushSegment(startIdx, i, { type: 'hr' });
      continue;
    }

    // Headings (allow empty heading text like "# " from a fresh template without stalling)
    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(line);
    if (headingMatch) {
      i += 1;
      pushSegment(startIdx, i, {
        type: 'heading',
        level: headingMatch[1].length,
        text: headingMatch[2].trim(),
      });
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      pushSegment(startIdx, i, { type: 'blockquote', lines: quoteLines });
      continue;
    }

    // GFM Table
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])
    ) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      pushSegment(startIdx, i, { type: 'table', headers, rows });
      continue;
    }

    // Nested Ordered / Unordered / Task lists
    const listCheck = parseListLine(line);
    if (listCheck) {
      const { group, nextIdx } = consumeNestedList(lines, i, listCheck.indent);
      i = nextIdx > i ? nextIdx : i + 1;
      pushSegment(startIdx, i, { type: 'list', group });
      continue;
    }

    // Paragraph (collect consecutive plain lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i].trim()) &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !parseListLine(lines[i]) &&
      !/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    // Hard loop-progress guard: never stall if a line was skipped by both block rules and paragraph filter.
    if (paraLines.length === 0) {
      paraLines.push(lines[i]);
      i += 1;
    }
    pushSegment(startIdx, i, { type: 'paragraph', lines: paraLines });
  }

  return segments;
}

function isSegmentFinalized(
  seg: MarkdownBlockSegment,
  lines: readonly string[],
  localEndLine: number,
): boolean {
  switch (seg.token.type) {
    case 'code':
      return seg.token.fenceClosed && localEndLine < lines.length;
    case 'hr':
    case 'heading':
      return localEndLine < lines.length;
    case 'blockquote':
    case 'table':
    case 'paragraph':
      // The line immediately following the block must also be terminated by '\n'
      // so future appends cannot extend the block or turn a paragraph into a GFM table.
      return localEndLine + 1 < lines.length;
    case 'list':
      // consumeNestedList peeks past a single blank line; if the boundary line is blank,
      // the line after that blank line must also be terminated by '\n'.
      if (localEndLine + 1 >= lines.length) return false;
      if (lines[localEndLine].trim() !== '') return true;
      return localEndLine + 2 < lines.length;
  }
}

export function createIncrementalMarkdownBlockCache(): IncrementalMarkdownBlockCache {
  return {
    prevSource: '',
    finalizedSegments: [],
    activeSegments: [],
    reparseOffset: 0,
    reparseLineBase: 0,
    finalizedHi0UiCount: 0,
  };
}

export function parseMarkdownBlocksIncremental(
  cache: IncrementalMarkdownBlockCache,
  source: string,
): IncrementalMarkdownParseResult {
  if (source === cache.prevSource) {
    return {
      reset: false,
      finalizedSegments: cache.finalizedSegments,
      newlyFinalizedStart: cache.finalizedSegments.length,
      activeSegments: cache.activeSegments,
    };
  }

  const isAppend =
    cache.prevSource.length > 0 &&
    source.length >= cache.prevSource.length &&
    source.startsWith(cache.prevSource);

  if (!isAppend) {
    cache.finalizedSegments = [];
    cache.activeSegments = [];
    cache.reparseOffset = 0;
    cache.reparseLineBase = 0;
    cache.finalizedHi0UiCount = 0;
  }

  const { lines, offsets } = scanLinesWithOffsets(source, cache.reparseOffset);
  const tailSegments = parseLinesToSegments(
    lines,
    offsets,
    source,
    cache.reparseLineBase,
    cache.finalizedHi0UiCount,
  );

  let newlyFinalized = 0;
  while (newlyFinalized < tailSegments.length) {
    const seg = tailSegments[newlyFinalized];
    const localEndLine = seg.endLine - cache.reparseLineBase;
    if (!isSegmentFinalized(seg, lines, localEndLine)) {
      break;
    }
    newlyFinalized += 1;
  }

  const newlyFinalizedStart = cache.finalizedSegments.length;
  if (newlyFinalized > 0) {
    for (let idx = 0; idx < newlyFinalized; idx++) {
      const seg = tailSegments[idx];
      cache.finalizedSegments.push(seg);
      if (seg.hi0UiIndex !== null) {
        cache.finalizedHi0UiCount += 1;
      }
    }
    const lastFinalized = tailSegments[newlyFinalized - 1];
    cache.reparseLineBase = lastFinalized.endLine;
    cache.reparseOffset = lastFinalized.endOffset;
  }

  cache.activeSegments = newlyFinalized > 0 ? tailSegments.slice(newlyFinalized) : tailSegments;
  cache.prevSource = source;

  return {
    reset: !isAppend,
    finalizedSegments: cache.finalizedSegments,
    newlyFinalizedStart,
    activeSegments: cache.activeSegments,
  };
}

export function parseMarkdownBlocks(source: string): MarkdownBlockToken[] {
  const { lines, offsets } = scanLinesWithOffsets(source, 0);
  return parseLinesToSegments(lines, offsets, source, 0, 0).map((seg) => seg.token);
}

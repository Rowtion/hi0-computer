import { memo, useCallback, useMemo, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { useI18n } from '../i18n';
import { useCopyFeedback } from '../lib/clipboard';
import type { EditorLanguage } from '../lib/file-types';
import { renderHighlightedCode } from '../native-apps/editor-render';
import {
  IntelligentUiMarkdownBlock,
  useIntelligentUiActions,
} from './IntelligentUiRenderer';

export interface ManagedMarkdownProps {
  text: string;
  className?: string;
}

function parseCodeLang(raw: string): EditorLanguage {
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

function isSafeHref(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase();
  return (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('mailto:') ||
    trimmed.startsWith('#')
  );
}

function isHttpUrl(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase();
  return trimmed.startsWith('https://') || trimmed.startsWith('http://');
}

function ManagedMarkdownLink({
  href,
  children,
}: {
  href: string;
  children: ReactNode;
}) {
  const actions = useIntelligentUiActions();
  const isWebLink = isHttpUrl(href);

  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className="hi0-mmd__link"
      onPointerEnter={isWebLink ? () => actions?.onHoverUrl?.(href) : undefined}
      onPointerLeave={isWebLink ? () => actions?.onHoverUrl?.(null) : undefined}
      onFocus={isWebLink ? () => actions?.onHoverUrl?.(href) : undefined}
      onBlur={isWebLink ? () => actions?.onHoverUrl?.(null) : undefined}
      onClick={
        isWebLink && actions?.onOpenUrl
          ? (ev) => {
              if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0) {
                return;
              }
              ev.preventDefault();
              actions.onHoverUrl?.(null);
              actions.onOpenUrl?.(href);
            }
          : undefined
      }
    >
      {children}
    </a>
  );
}

export function renderRichInlineMarkdown(text: string, depth = 0): ReactNode[] {
  if (!text) return [];
  if (depth > 3) return [text];

  const nodes: ReactNode[] = [];
  const re =
    /(`[^`\n]+`)|(\*\*(?=\S)([\s\S]+?\S)\*\*|\*\*\S\*\*)|(__([^_\n]+)__)|(~~([^~\n]+)~~)|(\*(?=\S)([^*\n]+?\S)\*|\*\S\*)|(\[([^\]]+)\]\(([^)\s]+)\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let key = 0;

  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      nodes.push(text.slice(last, m.index));
    }
    if (m[1]) {
      nodes.push(
        <code key={key++} className="hi0-mmd__inline-code">
          {m[1].slice(1, -1)}
        </code>,
      );
    } else if (m[2]) {
      const inner = m[2].slice(2, -2);
      nodes.push(<strong key={key++}>{renderRichInlineMarkdown(inner, depth + 1)}</strong>);
    } else if (m[4]) {
      nodes.push(<strong key={key++}>{renderRichInlineMarkdown(m[5], depth + 1)}</strong>);
    } else if (m[6]) {
      nodes.push(<del key={key++}>{renderRichInlineMarkdown(m[7], depth + 1)}</del>);
    } else if (m[8]) {
      const inner = m[8].slice(1, -1);
      nodes.push(<em key={key++}>{renderRichInlineMarkdown(inner, depth + 1)}</em>);
    } else if (m[10]) {
      const label = m[11];
      const href = m[12];
      if (isSafeHref(href)) {
        nodes.push(
          <ManagedMarkdownLink key={key++} href={href}>
            {renderRichInlineMarkdown(label, depth + 1)}
          </ManagedMarkdownLink>,
        );
      } else {
        nodes.push(label);
      }
    }
    last = re.lastIndex;
  }

  if (last < text.length) {
    nodes.push(text.slice(last));
  }
  return nodes;
}

const CodeFenceBlock = memo(function CodeFenceBlock({
  langTag,
  code,
}: {
  langTag: string;
  code: string;
}) {
  const { t } = useI18n();
  const { copied, copy } = useCopyFeedback(1400);
  const lang = parseCodeLang(langTag);
  const highlighted = useMemo(() => renderHighlightedCode(code, lang), [code, lang]);

  const handleCopy = useCallback(() => {
    void copy(code);
  }, [copy, code]);

  return (
    <div className="hi0-mmd__codeblock">
      <div className="hi0-mmd__codehead">
        <span className="hi0-mmd__codelang">{langTag || 'code'}</span>
        <button
          type="button"
          className="hi0-mmd__codecopy"
          onClick={handleCopy}
          aria-label={copied ? t('common.copied') : t('common.copy')}
        >
          {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          <span>{copied ? t('common.copied') : t('common.copy')}</span>
        </button>
      </div>
      <pre className="hi0-mmd__codepre">
        <code>{highlighted}</code>
      </pre>
    </div>
  );
});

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

interface ListTreeItem {
  rawText: string;
  children: ListTreeGroup | null;
}

interface ListTreeGroup {
  ordered: boolean;
  start: number;
  items: ListTreeItem[];
}

function consumeNestedList(
  lines: readonly string[],
  startIdx: number,
  minIndent: number,
): { group: ListTreeGroup; nextIdx: number } {
  const first = parseListLine(lines[startIdx])!;
  const baseIndent = first.indent;
  const group: ListTreeGroup = {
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

function renderListGroup(group: ListTreeGroup, keyPrefix: string): ReactNode {
  const children = group.items.map((item, idx) => {
    const taskMatch = /^\[( |x|X)\]\s+(.*)$/.exec(item.rawText);
    if (taskMatch) {
      const checked = taskMatch[1].toLowerCase() === 'x';
      return (
        <li key={`${keyPrefix}-${idx}`} className="hi0-mmd__task-item">
          <span className="hi0-mmd__task-row">
            <span className="hi0-mmd__checkbox" data-checked={checked ? 'true' : 'false'} aria-hidden="true">
              {checked ? '✓' : ''}
            </span>
            <span>{renderRichInlineMarkdown(taskMatch[2])}</span>
          </span>
          {item.children ? renderListGroup(item.children, `${keyPrefix}-${idx}-c`) : null}
        </li>
      );
    }
    return (
      <li key={`${keyPrefix}-${idx}`}>
        <span>{renderRichInlineMarkdown(item.rawText)}</span>
        {item.children ? renderListGroup(item.children, `${keyPrefix}-${idx}-c`) : null}
      </li>
    );
  });

  if (group.ordered) {
    return (
      <ol key={keyPrefix} start={group.start}>
        {children}
      </ol>
    );
  }
  return <ul key={keyPrefix}>{children}</ul>;
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

export function renderManagedMarkdownBlocks(source: string): ReactNode[] {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;
  let hi0UiBlockIdx = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i += 1;
      continue;
    }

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
      const rawCode = codeLines.join('\n');
      const normalizedLang = langTag.toLowerCase();
      if (
        normalizedLang === 'hi0-ui' ||
        normalizedLang === 'hi0_ui' ||
        normalizedLang === 'hi0ui'
      ) {
        const uiIdx = hi0UiBlockIdx++;
        blocks.push(
          <IntelligentUiMarkdownBlock
            key={`hi0ui-${uiIdx}`}
            blockKey={`block-${uiIdx}`}
            rawCode={rawCode}
            fenceClosed={fenceClosed}
            fallback={<CodeFenceBlock langTag={langTag} code={rawCode} />}
          />,
        );
        continue;
      }
      blocks.push(<CodeFenceBlock key={key++} langTag={langTag} code={rawCode} />);
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push(<hr key={key++} />);
      i += 1;
      continue;
    }

    // Headings
    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2].trim();
      const content = headingText ? renderRichInlineMarkdown(headingText) : '\u00A0';
      if (level === 1) blocks.push(<h1 key={key++}>{content}</h1>);
      else if (level === 2) blocks.push(<h2 key={key++}>{content}</h2>);
      else if (level === 3) blocks.push(<h3 key={key++}>{content}</h3>);
      else blocks.push(<h4 key={key++}>{content}</h4>);
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      blocks.push(
        <blockquote key={key++}>
          {quoteLines.map((q, qIdx) => (
            <p key={qIdx}>{renderRichInlineMarkdown(q)}</p>
          ))}
        </blockquote>,
      );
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
      blocks.push(
        <div key={key++} className="hi0-mmd__table-wrap">
          <table>
            <thead>
              <tr>
                {headers.map((h, hIdx) => (
                  <th key={hIdx}>{renderRichInlineMarkdown(h)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {headers.map((_, cIdx) => (
                    <td key={cIdx}>{renderRichInlineMarkdown(row[cIdx] ?? '')}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Nested Ordered / Unordered / Task lists
    const listCheck = parseListLine(line);
    if (listCheck) {
      const { group, nextIdx } = consumeNestedList(lines, i, listCheck.indent);
      blocks.push(renderListGroup(group, `lst-${key++}`));
      i = nextIdx > i ? nextIdx : i + 1;
      continue;
    }

    // Paragraph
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
    if (paraLines.length === 0) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push(
      <p key={key++}>
        {paraLines.map((pLine, pIdx) => (
          <span key={pIdx}>
            {renderRichInlineMarkdown(pLine)}
            {pIdx < paraLines.length - 1 ? <br /> : null}
          </span>
        ))}
      </p>,
    );
  }

  return blocks;
}

export const ManagedMarkdown = memo(function ManagedMarkdown({
  text,
  className,
}: ManagedMarkdownProps) {
  const clean = text.trim();
  const blocks = useMemo(() => (clean ? renderManagedMarkdownBlocks(clean) : null), [clean]);
  if (!clean) return null;
  return (
    <div className={className ? `hi0-mmd ${className}` : 'hi0-mmd'}>
      {blocks}
    </div>
  );
});

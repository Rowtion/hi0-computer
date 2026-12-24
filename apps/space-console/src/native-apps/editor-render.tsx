import type { ReactNode } from 'react';
import { t } from '../i18n';
import type { EditorLanguage } from '../lib/file-types';
import { StatusBadge } from '../ui/a11y-primitives';

export type SyntaxTokenKind = 'plain' | 'kw' | 'str' | 'num' | 'cmt' | 'key' | 'tag' | 'op';

export interface SyntaxToken {
  kind: SyntaxTokenKind;
  text: string;
}

const KEYWORDS_BY_LANG: Partial<Record<EditorLanguage, Set<string>>> = {
  typescript: new Set([
    'import',
    'export',
    'from',
    'default',
    'as',
    'type',
    'interface',
    'enum',
    'class',
    'extends',
    'implements',
    'function',
    'const',
    'let',
    'var',
    'return',
    'if',
    'else',
    'for',
    'while',
    'do',
    'switch',
    'case',
    'break',
    'continue',
    'try',
    'catch',
    'finally',
    'throw',
    'new',
    'async',
    'await',
    'typeof',
    'keyof',
    'readonly',
    'private',
    'public',
    'protected',
    'true',
    'false',
    'null',
    'undefined',
    'void',
    'never',
    'unknown',
    'any',
    'string',
    'number',
    'boolean',
  ]),
  javascript: new Set([
    'import',
    'export',
    'from',
    'default',
    'class',
    'extends',
    'function',
    'const',
    'let',
    'var',
    'return',
    'if',
    'else',
    'for',
    'while',
    'do',
    'switch',
    'case',
    'break',
    'continue',
    'try',
    'catch',
    'finally',
    'throw',
    'new',
    'async',
    'await',
    'typeof',
    'true',
    'false',
    'null',
    'undefined',
    'this',
    'super',
    'of',
    'in',
  ]),
  python: new Set([
    'import',
    'from',
    'as',
    'def',
    'class',
    'return',
    'if',
    'elif',
    'else',
    'for',
    'while',
    'break',
    'continue',
    'pass',
    'try',
    'except',
    'finally',
    'raise',
    'with',
    'yield',
    'lambda',
    'async',
    'await',
    'and',
    'or',
    'not',
    'in',
    'is',
    'True',
    'False',
    'None',
    'self',
    'print',
  ]),
  rust: new Set([
    'fn',
    'let',
    'mut',
    'const',
    'pub',
    'use',
    'mod',
    'struct',
    'enum',
    'impl',
    'trait',
    'for',
    'while',
    'loop',
    'if',
    'else',
    'match',
    'return',
    'async',
    'await',
    'move',
    'ref',
    'where',
    'type',
    'true',
    'false',
    'Some',
    'None',
    'Ok',
    'Err',
    'Self',
    'self',
  ]),
  go: new Set([
    'package',
    'import',
    'func',
    'var',
    'const',
    'type',
    'struct',
    'interface',
    'map',
    'chan',
    'return',
    'if',
    'else',
    'for',
    'range',
    'switch',
    'case',
    'default',
    'break',
    'continue',
    'go',
    'defer',
    'select',
    'true',
    'false',
    'nil',
    'error',
    'string',
    'int',
    'bool',
  ]),
  c: new Set([
    'include',
    'define',
    'struct',
    'enum',
    'typedef',
    'class',
    'public',
    'private',
    'protected',
    'static',
    'const',
    'void',
    'int',
    'long',
    'float',
    'double',
    'char',
    'bool',
    'auto',
    'return',
    'if',
    'else',
    'for',
    'while',
    'switch',
    'case',
    'break',
    'continue',
    'new',
    'true',
    'false',
    'nullptr',
    'NULL',
    'final',
    'override',
    'val',
    'var',
    'fun',
    'func',
    'let',
  ]),
  shell: new Set([
    'if',
    'then',
    'else',
    'elif',
    'fi',
    'for',
    'in',
    'do',
    'done',
    'while',
    'case',
    'esac',
    'function',
    'export',
    'local',
    'readonly',
    'return',
    'exit',
    'echo',
    'set',
    'unset',
    'cd',
    'true',
    'false',
    'FROM',
    'RUN',
    'COPY',
    'ADD',
    'WORKDIR',
    'ENV',
    'CMD',
    'ENTRYPOINT',
    'ARG',
  ]),
  sql: new Set([
    'SELECT',
    'FROM',
    'WHERE',
    'JOIN',
    'LEFT',
    'RIGHT',
    'INNER',
    'OUTER',
    'ON',
    'AS',
    'AND',
    'OR',
    'NOT',
    'IN',
    'IS',
    'NULL',
    'ORDER',
    'BY',
    'GROUP',
    'HAVING',
    'LIMIT',
    'OFFSET',
    'INSERT',
    'INTO',
    'VALUES',
    'UPDATE',
    'SET',
    'DELETE',
    'CREATE',
    'TABLE',
    'INDEX',
    'DROP',
    'ALTER',
    'PRIMARY',
    'KEY',
    'DISTINCT',
    'COUNT',
    'SUM',
    'AVG',
    'MIN',
    'MAX',
    'CASE',
    'WHEN',
    'THEN',
    'ELSE',
    'END',
    'UNION',
    'ALL',
    'TRUE',
    'FALSE',
  ]),
};

export function tokenizeCodeLine(line: string, lang: EditorLanguage): SyntaxToken[] {
  if (!line || lang === 'text' || lang === 'markdown') {
    return [{ kind: 'plain', text: line }];
  }

  if (lang === 'json') {
    const tokens: SyntaxToken[] = [];
    const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      if (m.index > last) tokens.push({ kind: 'plain', text: line.slice(last, m.index) });
      if (m[1]) {
        tokens.push({ kind: m[2] ? 'key' : 'str', text: m[1] });
        if (m[2]) tokens.push({ kind: 'plain', text: m[2] });
      } else if (m[3]) {
        tokens.push({ kind: 'kw', text: m[3] });
      } else {
        tokens.push({ kind: 'num', text: m[0] });
      }
      last = re.lastIndex;
    }
    if (last < line.length) tokens.push({ kind: 'plain', text: line.slice(last) });
    return tokens;
  }

  if (lang === 'yaml') {
    const commentIdx = line.search(/(^|\s)#/);
    const codePart = commentIdx >= 0 ? line.slice(0, commentIdx === 0 ? 0 : commentIdx + 1) : line;
    const commentPart = commentIdx >= 0 ? line.slice(commentIdx === 0 ? 0 : commentIdx + 1) : '';
    const tokens: SyntaxToken[] = [];
    const keyMatch = /^(\s*-\s+|\s*)([A-Za-z0-9_.-]+)(\s*:\s*)(.*)$/.exec(codePart);
    if (keyMatch) {
      if (keyMatch[1]) tokens.push({ kind: 'plain', text: keyMatch[1] });
      tokens.push({ kind: 'key', text: keyMatch[2] });
      tokens.push({ kind: 'plain', text: keyMatch[3] });
      const val = keyMatch[4];
      if (/^(['"]).*\1$/.test(val.trim())) {
        tokens.push({ kind: 'str', text: val });
      } else if (/^(true|false|null|yes|no)$/i.test(val.trim())) {
        tokens.push({ kind: 'kw', text: val });
      } else if (/^-?\d+(?:\.\d+)?$/.test(val.trim())) {
        tokens.push({ kind: 'num', text: val });
      } else if (val) {
        tokens.push({ kind: 'plain', text: val });
      }
    } else if (codePart) {
      tokens.push({ kind: 'plain', text: codePart });
    }
    if (commentPart) tokens.push({ kind: 'cmt', text: commentPart });
    return tokens;
  }

  if (lang === 'html') {
    const tokens: SyntaxToken[] = [];
    const re =
      /(<!--.*?-->)|(<\/?[A-Za-z0-9_-]+)|(\/?>)|(\s[A-Za-z0-9_:-]+)(?==)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      if (m.index > last) tokens.push({ kind: 'plain', text: line.slice(last, m.index) });
      if (m[1]) tokens.push({ kind: 'cmt', text: m[1] });
      else if (m[2] || m[3]) tokens.push({ kind: 'tag', text: m[0] });
      else if (m[4]) tokens.push({ kind: 'key', text: m[4] });
      else if (m[5]) tokens.push({ kind: 'str', text: m[5] });
      last = re.lastIndex;
    }
    if (last < line.length) tokens.push({ kind: 'plain', text: line.slice(last) });
    return tokens;
  }

  if (lang === 'css') {
    const tokens: SyntaxToken[] = [];
    const re =
      /(\/\*.*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|ms|s|deg)?\b)|(@[a-zA-Z-]+)|([a-zA-Z-]+)(?=\s*:)/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      if (m.index > last) tokens.push({ kind: 'plain', text: line.slice(last, m.index) });
      if (m[1]) tokens.push({ kind: 'cmt', text: m[1] });
      else if (m[2]) tokens.push({ kind: 'str', text: m[2] });
      else if (m[3]) tokens.push({ kind: 'num', text: m[3] });
      else if (m[4]) tokens.push({ kind: 'kw', text: m[4] });
      else if (m[5]) tokens.push({ kind: 'key', text: m[5] });
      last = re.lastIndex;
    }
    if (last < line.length) tokens.push({ kind: 'plain', text: line.slice(last) });
    return tokens;
  }

  const kwSet = KEYWORDS_BY_LANG[lang];
  const isHashComment = lang === 'python' || lang === 'shell';
  const isSqlComment = lang === 'sql';
  const commentPattern = isHashComment
    ? '(#.*$)'
    : isSqlComment
      ? '(--.*$)'
      : '(\\/\\/.*$|\\/\\*.*?\\*\\/)';

  const re = new RegExp(
    `${commentPattern}|("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\`(?:\\\\.|[^\`\\\\])*\`)|(\\$\\{?[A-Za-z_][A-Za-z0-9_]*\\}?)|\\b(0x[0-9a-fA-F]+|\\d+(?:\\.\\d+)?)\\b|\\b([A-Za-z_][A-Za-z0-9_]*)\\b`,
    'g',
  );

  const tokens: SyntaxToken[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    if (m.index > last) tokens.push({ kind: 'plain', text: line.slice(last, m.index) });
    if (m[1]) {
      tokens.push({ kind: 'cmt', text: m[1] });
    } else if (m[2]) {
      tokens.push({ kind: 'str', text: m[2] });
    } else if (m[3]) {
      tokens.push({ kind: 'key', text: m[3] });
    } else if (m[4]) {
      tokens.push({ kind: 'num', text: m[4] });
    } else if (m[5]) {
      const word = m[5];
      const hit = kwSet && (lang === 'sql' ? kwSet.has(word.toUpperCase()) : kwSet.has(word));
      tokens.push({ kind: hit ? 'kw' : 'plain', text: word });
    }
    last = re.lastIndex;
  }
  if (last < line.length) tokens.push({ kind: 'plain', text: line.slice(last) });
  return tokens;
}

export function renderHighlightedCode(code: string, lang: EditorLanguage): ReactNode {
  const lines = code.split('\n');
  return lines.map((line, idx) => {
    const tokens = tokenizeCodeLine(line, lang);
    return (
      <span key={idx} className="hi0-ed-hl-line">
        {tokens.map((tok, tIdx) =>
          tok.kind === 'plain' ? (
            tok.text
          ) : (
            <span key={tIdx} className={`hi0-tok-${tok.kind}`}>
              {tok.text}
            </span>
          ),
        )}
        {idx < lines.length - 1 ? '\n' : ''}
      </span>
    );
  });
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

export function renderInlineMarkdown(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const re =
    /(`[^`]+`)|(\*\*[^*]+\*\*)|(__[^_]+__)|(~~[^~]+~~)|(\*[^*\n]+\*)|(\[([^\]]+)\]\(([^)]+)\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let key = 0;

  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      nodes.push(text.slice(last, m.index));
    }
    if (m[1]) {
      nodes.push(<code key={key++}>{m[1].slice(1, -1)}</code>);
    } else if (m[2] || m[3]) {
      const inner = (m[2] ?? m[3]).slice(2, -2);
      nodes.push(<strong key={key++}>{inner}</strong>);
    } else if (m[4]) {
      nodes.push(<del key={key++}>{m[4].slice(2, -2)}</del>);
    } else if (m[5]) {
      nodes.push(<em key={key++}>{m[5].slice(1, -1)}</em>);
    } else if (m[6]) {
      const label = m[7];
      const href = m[8];
      if (isSafeHref(href)) {
        nodes.push(
          <a key={key++} href={href} target="_blank" rel="noreferrer noopener">
            {label}
          </a>,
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
  if (clean === 'c' || clean === 'cpp' || clean === 'c++' || clean === 'java' || clean === 'swift')
    return 'c';
  if (clean === 'sql') return 'sql';
  return 'text';
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

export function renderMarkdownDocument(source: string): ReactNode[] {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^```(.*)$/.exec(line.trim());
    if (fenceMatch) {
      const langTag = (fenceMatch[1] || '').trim().split(/\s+/)[0] || '';
      const lang = parseCodeLang(langTag);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const body = codeLines.join('\n');
      blocks.push(
        <div key={key++} className="hi0-md-codeblock">
          {langTag ? <div className="hi0-md-codeblock__lang">{langTag}</div> : null}
          <pre>
            <code>{renderHighlightedCode(body, lang)}</code>
          </pre>
        </div>,
      );
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push(<hr key={key++} />);
      i += 1;
      continue;
    }

    // Headings (allow empty heading text like "# " from a fresh template without stalling)
    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2].trim();
      const content = headingText ? renderInlineMarkdown(headingText) : '\u00A0';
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
            <p key={qIdx}>{renderInlineMarkdown(q)}</p>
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
        <div key={key++} className="hi0-md-table-wrap">
          <table>
            <thead>
              <tr>
                {headers.map((h, hIdx) => (
                  <th key={hIdx}>{renderInlineMarkdown(h)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {headers.map((_, cIdx) => (
                    <td key={cIdx}>{renderInlineMarkdown(row[cIdx] ?? '')}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Unordered / Task list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: ReactNode[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const rawItem = lines[i].replace(/^\s*[-*+]\s+/, '');
        const taskMatch = /^\[( |x|X)\]\s+(.*)$/.exec(rawItem);
        if (taskMatch) {
          const checked = taskMatch[1].toLowerCase() === 'x';
          items.push(
            <li key={items.length} className="hi0-md-task">
              <StatusBadge
                className="hi0-md-checkbox"
                data-checked={checked}
                label={checked ? t('editor.task.completed') : t('editor.task.incomplete')}
              >
                {checked ? '✓' : ''}
              </StatusBadge>
              <span>{renderInlineMarkdown(taskMatch[2])}</span>
            </li>,
          );
        } else {
          items.push(<li key={items.length}>{renderInlineMarkdown(rawItem)}</li>);
        }
        i += 1;
      }
      blocks.push(<ul key={key++}>{items}</ul>);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: ReactNode[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const rawItem = lines[i].replace(/^\s*\d+\.\s+/, '');
        items.push(<li key={items.length}>{renderInlineMarkdown(rawItem)}</li>);
        i += 1;
      }
      blocks.push(<ol key={key++}>{items}</ol>);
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
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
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
    blocks.push(
      <p key={key++}>
        {paraLines.map((pLine, pIdx) => (
          <span key={pIdx}>
            {renderInlineMarkdown(pLine)}
            {pIdx < paraLines.length - 1 ? <br /> : null}
          </span>
        ))}
      </p>,
    );
  }

  return blocks;
}

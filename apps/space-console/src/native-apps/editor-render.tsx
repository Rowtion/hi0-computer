import type { ReactNode } from 'react';
import { t } from '../i18n';
import type { EditorLanguage } from '../lib/file-types';
import {
  isSafeHref,
  parseCodeLang,
  parseMarkdownBlocks,
  type MarkdownListGroup,
} from '../lib/markdown-blocks';
import { StatusBadge } from '../ui/a11y-primitives';

export type SyntaxTokenKind = 'plain' | 'kw' | 'str' | 'num' | 'cmt' | 'key' | 'tag' | 'op';

export interface SyntaxToken {
  kind: SyntaxTokenKind;
  text: string;
}

const KEYWORDS_BY_LANG: Partial<Record<EditorLanguage, Set<string>>> = {
  typescript: new Set([
    'import', 'export', 'from', 'default', 'as', 'type', 'interface', 'enum', 'class', 'extends',
    'implements', 'function', 'const', 'let', 'var', 'return', 'if', 'else', 'for', 'while', 'do',
    'switch', 'case', 'break', 'continue', 'try', 'catch', 'finally', 'throw', 'new', 'async',
    'await', 'typeof', 'keyof', 'readonly', 'private', 'public', 'protected', 'true', 'false',
    'null', 'undefined', 'void', 'never', 'unknown', 'any', 'string', 'number', 'boolean',
  ]),
  javascript: new Set([
    'import', 'export', 'from', 'default', 'class', 'extends', 'function', 'const', 'let', 'var',
    'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'try',
    'catch', 'finally', 'throw', 'new', 'async', 'await', 'typeof', 'true', 'false', 'null',
    'undefined', 'this', 'super', 'of', 'in',
  ]),
  python: new Set([
    'import', 'from', 'as', 'def', 'class', 'return', 'if', 'elif', 'else', 'for', 'while',
    'break', 'continue', 'pass', 'try', 'except', 'finally', 'raise', 'with', 'yield', 'lambda',
    'async', 'await', 'and', 'or', 'not', 'in', 'is', 'True', 'False', 'None', 'self', 'print',
  ]),
  rust: new Set([
    'fn', 'let', 'mut', 'const', 'pub', 'use', 'mod', 'struct', 'enum', 'impl', 'trait', 'for',
    'while', 'loop', 'if', 'else', 'match', 'return', 'async', 'await', 'move', 'ref', 'where',
    'type', 'true', 'false', 'Some', 'None', 'Ok', 'Err', 'Self', 'self',
  ]),
  go: new Set([
    'package', 'import', 'func', 'var', 'const', 'type', 'struct', 'interface', 'map', 'chan',
    'return', 'if', 'else', 'for', 'range', 'switch', 'case', 'default', 'break', 'continue',
    'go', 'defer', 'select', 'true', 'false', 'nil', 'error', 'string', 'int', 'bool',
  ]),
  c: new Set([
    'include', 'define', 'struct', 'enum', 'typedef', 'class', 'public', 'private', 'protected',
    'static', 'const', 'void', 'int', 'long', 'float', 'double', 'char', 'bool', 'auto', 'return',
    'if', 'else', 'for', 'while', 'switch', 'case', 'break', 'continue', 'new', 'true', 'false',
    'nullptr', 'NULL', 'final', 'override', 'val', 'var', 'fun', 'func', 'let',
  ]),
  shell: new Set([
    'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'case', 'esac',
    'function', 'export', 'local', 'readonly', 'return', 'exit', 'echo', 'set', 'unset', 'cd',
    'true', 'false', 'FROM', 'RUN', 'COPY', 'ADD', 'WORKDIR', 'ENV', 'CMD', 'ENTRYPOINT', 'ARG',
  ]),
  sql: new Set([
    'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'ON', 'AS', 'AND',
    'OR', 'NOT', 'IN', 'IS', 'NULL', 'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT', 'OFFSET',
    'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'INDEX', 'DROP',
    'ALTER', 'PRIMARY', 'KEY', 'DISTINCT', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'CASE', 'WHEN',
    'THEN', 'ELSE', 'END', 'UNION', 'ALL', 'TRUE', 'FALSE',
  ]),
};

const JSON_TOKEN_RE =
  /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
const YAML_COMMENT_RE = /(^|\s)#/;
const YAML_KEY_RE = /^(\s*-\s+|\s*)([A-Za-z0-9_.-]+)(\s*:\s*)(.*)$/;
const YAML_STR_RE = /^(['"]).*\1$/;
const YAML_KW_RE = /^(true|false|null|yes|no)$/i;
const YAML_NUM_RE = /^-?\d+(?:\.\d+)?$/;
const HTML_TOKEN_RE =
  /(<!--.*?-->)|(<\/?[A-Za-z0-9_-]+)|(\/?>)|(\s[A-Za-z0-9_:-]+)(?==)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g;
const CSS_TOKEN_RE =
  /(\/\*.*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|ms|s|deg)?\b)|(@[a-zA-Z-]+)|([a-zA-Z-]+)(?=\s*:)/g;

const CODE_SHARED_TOKEN_TAIL =
  '|("(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'|`(?:\\\\.|[^`\\\\])*`)|(\\$\\{?[A-Za-z_][A-Za-z0-9_]*\\}?)|\\b(0x[0-9a-fA-F]+|\\d+(?:\\.\\d+)?)\\b|\\b([A-Za-z_][A-Za-z0-9_]*)\\b';
const HASH_COMMENT_CODE_RE = new RegExp(`(#.*$)${CODE_SHARED_TOKEN_TAIL}`, 'g');
const SQL_COMMENT_CODE_RE = new RegExp(`(--.*$)${CODE_SHARED_TOKEN_TAIL}`, 'g');
const SLASH_COMMENT_CODE_RE = new RegExp(
  `(\\/\\/.*$|\\/\\*.*?\\*\\/)${CODE_SHARED_TOKEN_TAIL}`,
  'g',
);

export function tokenizeCodeLine(line: string, lang: EditorLanguage): SyntaxToken[] {
  if (!line || lang === 'text' || lang === 'markdown') {
    return [{ kind: 'plain', text: line }];
  }

  if (lang === 'json') {
    const tokens: SyntaxToken[] = [];
    const re = JSON_TOKEN_RE;
    re.lastIndex = 0;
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
    const commentIdx = line.search(YAML_COMMENT_RE);
    const codePart = commentIdx >= 0 ? line.slice(0, commentIdx === 0 ? 0 : commentIdx + 1) : line;
    const commentPart = commentIdx >= 0 ? line.slice(commentIdx === 0 ? 0 : commentIdx + 1) : '';
    const tokens: SyntaxToken[] = [];
    const keyMatch = YAML_KEY_RE.exec(codePart);
    if (keyMatch) {
      if (keyMatch[1]) tokens.push({ kind: 'plain', text: keyMatch[1] });
      tokens.push({ kind: 'key', text: keyMatch[2] });
      tokens.push({ kind: 'plain', text: keyMatch[3] });
      const val = keyMatch[4];
      if (YAML_STR_RE.test(val.trim())) {
        tokens.push({ kind: 'str', text: val });
      } else if (YAML_KW_RE.test(val.trim())) {
        tokens.push({ kind: 'kw', text: val });
      } else if (YAML_NUM_RE.test(val.trim())) {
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
    const re = HTML_TOKEN_RE;
    re.lastIndex = 0;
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
    const re = CSS_TOKEN_RE;
    re.lastIndex = 0;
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
  const re =
    lang === 'python' || lang === 'shell'
      ? HASH_COMMENT_CODE_RE
      : lang === 'sql'
        ? SQL_COMMENT_CODE_RE
        : SLASH_COMMENT_CODE_RE;
  re.lastIndex = 0;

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

function renderHighlightedLine(
  line: string,
  lineIdx: number,
  hasNewline: boolean,
  lang: EditorLanguage,
): ReactNode {
  const tokens = tokenizeCodeLine(line, lang);
  return (
    <span key={lineIdx} className="hi0-ed-hl-line">
      {tokens.map((tok, tIdx) =>
        tok.kind === 'plain' ? (
          tok.text
        ) : (
          <span key={tIdx} className={`hi0-tok-${tok.kind}`}>
            {tok.text}
          </span>
        ),
      )}
      {hasNewline ? '\n' : ''}
    </span>
  );
}

export interface IncrementalCodeHighlightCache {
  prevCode: string;
  prevLang: EditorLanguage | null;
  completedNodes: ReactNode[];
  completedEndOffset: number;
  lastResult: ReactNode[];
}

export function createIncrementalCodeHighlightCache(): IncrementalCodeHighlightCache {
  return {
    prevCode: '',
    prevLang: null,
    completedNodes: [],
    completedEndOffset: 0,
    lastResult: [],
  };
}

export function renderHighlightedCodeIncremental(
  cache: IncrementalCodeHighlightCache,
  code: string,
  lang: EditorLanguage,
): ReactNode[] {
  if (cache.prevLang === lang && code === cache.prevCode && cache.lastResult.length > 0) {
    return cache.lastResult;
  }

  const isAppend =
    cache.prevLang === lang &&
    code.length >= cache.prevCode.length &&
    code.startsWith(cache.prevCode);

  if (!isAppend) {
    cache.completedNodes = [];
    cache.completedEndOffset = 0;
  }

  const tail = cache.completedEndOffset === 0 ? code : code.slice(cache.completedEndOffset);
  const tailLines = tail.split('\n');
  const completedTailCount = tailLines.length - 1;
  const baseIdx = cache.completedNodes.length;

  for (let i = 0; i < completedTailCount; i++) {
    cache.completedNodes.push(renderHighlightedLine(tailLines[i], baseIdx + i, true, lang));
  }

  if (completedTailCount > 0) {
    cache.completedEndOffset = code.lastIndexOf('\n') + 1;
  }

  const trailingNode = renderHighlightedLine(
    tailLines[completedTailCount],
    cache.completedNodes.length,
    false,
    lang,
  );

  const result = [...cache.completedNodes, trailingNode];
  cache.prevCode = code;
  cache.prevLang = lang;
  cache.lastResult = result;
  return result;
}

export function renderHighlightedCode(code: string, lang: EditorLanguage): ReactNode {
  const lines = code.split('\n');
  return lines.map((line, idx) => renderHighlightedLine(line, idx, idx < lines.length - 1, lang));
}

export function renderInlineMarkdown(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(__[^_]+__)|(~~[^~]+~~)|(\*[^*\n]+\*)|(\[([^\]]+)\]\(([^)]+)\))/g;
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

function renderEditorListGroup(group: MarkdownListGroup, key: number | string): ReactNode {
  if (group.ordered) {
    return (
      <ol key={key} start={group.start !== 1 ? group.start : undefined}>
        {group.items.map((item, idx) => (
          <li key={idx}>
            {renderInlineMarkdown(item.rawText)}
            {item.children ? renderEditorListGroup(item.children, `${key}-${idx}-c`) : null}
          </li>
        ))}
      </ol>
    );
  }
  return (
    <ul key={key}>
      {group.items.map((item, idx) => {
        const taskMatch = /^\[( |x|X)\]\s+(.*)$/.exec(item.rawText);
        if (taskMatch) {
          const checked = taskMatch[1].toLowerCase() === 'x';
          return (
            <li key={idx} className="hi0-md-task">
              <StatusBadge
                className="hi0-md-checkbox"
                data-checked={checked}
                label={checked ? t('editor.task.completed') : t('editor.task.incomplete')}
              >
                {checked ? '✓' : ''}
              </StatusBadge>
              <span>{renderInlineMarkdown(taskMatch[2])}</span>
              {item.children ? renderEditorListGroup(item.children, `${key}-${idx}-c`) : null}
            </li>
          );
        }
        return (
          <li key={idx}>
            {renderInlineMarkdown(item.rawText)}
            {item.children ? renderEditorListGroup(item.children, `${key}-${idx}-c`) : null}
          </li>
        );
      })}
    </ul>
  );
}

export function renderMarkdownDocument(source: string): ReactNode[] {
  const tokens = parseMarkdownBlocks(source);
  const blocks: ReactNode[] = [];
  let key = 0;

  for (const token of tokens) {
    switch (token.type) {
      case 'code': {
        const lang = parseCodeLang(token.langTag);
        blocks.push(
          <div key={key++} className="hi0-md-codeblock">
            {token.langTag ? <div className="hi0-md-codeblock__lang">{token.langTag}</div> : null}
            <pre>
              <code>{renderHighlightedCode(token.code, lang)}</code>
            </pre>
          </div>,
        );
        break;
      }
      case 'hr':
        blocks.push(<hr key={key++} />);
        break;
      case 'heading': {
        const content = token.text ? renderInlineMarkdown(token.text) : '\u00A0';
        if (token.level === 1) blocks.push(<h1 key={key++}>{content}</h1>);
        else if (token.level === 2) blocks.push(<h2 key={key++}>{content}</h2>);
        else if (token.level === 3) blocks.push(<h3 key={key++}>{content}</h3>);
        else blocks.push(<h4 key={key++}>{content}</h4>);
        break;
      }
      case 'blockquote':
        blocks.push(
          <blockquote key={key++}>
            {token.lines.map((q, qIdx) => (
              <p key={qIdx}>{renderInlineMarkdown(q)}</p>
            ))}
          </blockquote>,
        );
        break;
      case 'table':
        blocks.push(
          <div key={key++} className="hi0-md-table-wrap">
            <table>
              <thead>
                <tr>
                  {token.headers.map((h, hIdx) => (
                    <th key={hIdx}>{renderInlineMarkdown(h)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {token.rows.map((row, rIdx) => (
                  <tr key={rIdx}>
                    {token.headers.map((_, cIdx) => (
                      <td key={cIdx}>{renderInlineMarkdown(row[cIdx] ?? '')}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        );
        break;
      case 'list':
        blocks.push(renderEditorListGroup(token.group, key++));
        break;
      case 'paragraph':
        blocks.push(
          <p key={key++}>
            {token.lines.map((pLine, pIdx) => (
              <span key={pIdx}>
                {renderInlineMarkdown(pLine)}
                {pIdx < token.lines.length - 1 ? <br /> : null}
              </span>
            ))}
          </p>,
        );
        break;
    }
  }

  return blocks;
}

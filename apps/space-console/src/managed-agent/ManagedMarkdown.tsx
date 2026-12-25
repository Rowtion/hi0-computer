import { memo, Suspense, useCallback, useMemo, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { useI18n } from '../i18n';
import { useCopyFeedback } from '../lib/clipboard';
import { lazyWithReload } from '../lib/lazy-with-reload';
import {
  isSafeHref,
  parseCodeLang,
  parseMarkdownBlocks,
  type MarkdownListGroup,
} from '../lib/markdown-blocks';
import { renderHighlightedCode } from '../native-apps/editor-render';
import { getRegisteredHi0UiRenderers } from './hi0-ui-compiler-registry';
import { useIntelligentUiActions } from './intelligent-ui-actions';

const LazyIntelligentUiMarkdownBlock = lazyWithReload(() =>
  import('./IntelligentUiRenderer').then((m) => ({ default: m.IntelligentUiMarkdownBlock })),
);

export interface ManagedMarkdownProps {
  text: string;
  className?: string;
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

function renderListGroup(group: MarkdownListGroup, keyPrefix: string): ReactNode {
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

export function renderManagedMarkdownBlocks(source: string): ReactNode[] {
  const tokens = parseMarkdownBlocks(source);
  const blocks: ReactNode[] = [];
  let key = 0;
  let hi0UiBlockIdx = 0;

  for (const token of tokens) {
    switch (token.type) {
      case 'code': {
        const normalizedLang = token.langTag.toLowerCase();
        if (
          normalizedLang === 'hi0-ui' ||
          normalizedLang === 'hi0_ui' ||
          normalizedLang === 'hi0ui'
        ) {
          const uiIdx = hi0UiBlockIdx++;
          const codeFallback = <CodeFenceBlock langTag={token.langTag} code={token.code} />;
          const registered = getRegisteredHi0UiRenderers();
          if (registered) {
            const SyncBlock = registered.IntelligentUiMarkdownBlock;
            blocks.push(
              <SyncBlock
                key={`hi0ui-${uiIdx}`}
                blockKey={`block-${uiIdx}`}
                rawCode={token.code}
                fenceClosed={token.fenceClosed}
                fallback={codeFallback}
              />,
            );
          } else {
            blocks.push(
              <Suspense key={`hi0ui-${uiIdx}`} fallback={codeFallback}>
                <LazyIntelligentUiMarkdownBlock
                  blockKey={`block-${uiIdx}`}
                  rawCode={token.code}
                  fenceClosed={token.fenceClosed}
                  fallback={codeFallback}
                />
              </Suspense>,
            );
          }
        } else {
          blocks.push(<CodeFenceBlock key={key++} langTag={token.langTag} code={token.code} />);
        }
        break;
      }
      case 'hr':
        blocks.push(<hr key={key++} />);
        break;
      case 'heading': {
        const content = token.text ? renderRichInlineMarkdown(token.text) : '\u00A0';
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
              <p key={qIdx}>{renderRichInlineMarkdown(q)}</p>
            ))}
          </blockquote>,
        );
        break;
      case 'table':
        blocks.push(
          <div key={key++} className="hi0-mmd__table-wrap">
            <table>
              <thead>
                <tr>
                  {token.headers.map((h, hIdx) => (
                    <th key={hIdx}>{renderRichInlineMarkdown(h)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {token.rows.map((row, rIdx) => (
                  <tr key={rIdx}>
                    {token.headers.map((_, cIdx) => (
                      <td key={cIdx}>{renderRichInlineMarkdown(row[cIdx] ?? '')}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        );
        break;
      case 'list':
        blocks.push(renderListGroup(token.group, `lst-${key++}`));
        break;
      case 'paragraph':
        blocks.push(
          <p key={key++}>
            {token.lines.map((pLine, pIdx) => (
              <span key={pIdx}>
                {renderRichInlineMarkdown(pLine)}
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

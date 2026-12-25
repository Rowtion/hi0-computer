import { memo, Suspense, useCallback, useMemo, useRef, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { useI18n } from '../i18n';
import { useCopyFeedback } from '../lib/clipboard';
import { lazyWithReload } from '../lib/lazy-with-reload';
import {
  createIncrementalMarkdownBlockCache,
  isSafeHref,
  parseCodeLang,
  parseMarkdownBlocksIncremental,
  type IncrementalMarkdownBlockCache,
  type MarkdownBlockSegment,
  type MarkdownListGroup,
} from '../lib/markdown-blocks';
import {
  createIncrementalCodeHighlightCache,
  renderHighlightedCodeIncremental,
  type IncrementalCodeHighlightCache,
} from '../native-apps/editor-render';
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
  const highlightCacheRef = useRef<IncrementalCodeHighlightCache | null>(null);
  const highlighted = useMemo(() => {
    if (!highlightCacheRef.current) {
      highlightCacheRef.current = createIncrementalCodeHighlightCache();
    }
    return renderHighlightedCodeIncremental(highlightCacheRef.current, code, lang);
  }, [code, lang]);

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

const Hi0UiMarkdownBlock = memo(function Hi0UiMarkdownBlock({
  blockKey,
  langTag,
  rawCode,
  fenceClosed,
}: {
  blockKey: string;
  langTag: string;
  rawCode: string;
  fenceClosed: boolean;
}) {
  const fallback = useMemo(
    () => <CodeFenceBlock langTag={langTag} code={rawCode} />,
    [langTag, rawCode],
  );

  const registered = getRegisteredHi0UiRenderers();
  if (registered) {
    const SyncBlock = registered.IntelligentUiMarkdownBlock;
    return (
      <SyncBlock
        blockKey={blockKey}
        rawCode={rawCode}
        fenceClosed={fenceClosed}
        fallback={fallback}
      />
    );
  }

  return (
    <Suspense fallback={fallback}>
      <LazyIntelligentUiMarkdownBlock
        blockKey={blockKey}
        rawCode={rawCode}
        fenceClosed={fenceClosed}
        fallback={fallback}
      />
    </Suspense>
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

function renderMarkdownSegment(segment: MarkdownBlockSegment, blockKey: number): ReactNode {
  const { token, hi0UiIndex } = segment;
  switch (token.type) {
    case 'code': {
      if (hi0UiIndex !== null) {
        return (
          <Hi0UiMarkdownBlock
            key={`hi0ui-${hi0UiIndex}`}
            blockKey={`block-${hi0UiIndex}`}
            langTag={token.langTag}
            rawCode={token.code}
            fenceClosed={token.fenceClosed}
          />
        );
      }
      return <CodeFenceBlock key={blockKey} langTag={token.langTag} code={token.code} />;
    }
    case 'hr':
      return <hr key={blockKey} />;
    case 'heading': {
      const content = token.text ? renderRichInlineMarkdown(token.text) : '\u00A0';
      if (token.level === 1) return <h1 key={blockKey}>{content}</h1>;
      if (token.level === 2) return <h2 key={blockKey}>{content}</h2>;
      if (token.level === 3) return <h3 key={blockKey}>{content}</h3>;
      return <h4 key={blockKey}>{content}</h4>;
    }
    case 'blockquote':
      return (
        <blockquote key={blockKey}>
          {token.lines.map((q, qIdx) => (
            <p key={qIdx}>{renderRichInlineMarkdown(q)}</p>
          ))}
        </blockquote>
      );
    case 'table':
      return (
        <div key={blockKey} className="hi0-mmd__table-wrap">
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
        </div>
      );
    case 'list':
      return renderListGroup(token.group, `lst-${blockKey}`);
    case 'paragraph':
      return (
        <p key={blockKey}>
          {token.lines.map((pLine, pIdx) => (
            <span key={pIdx}>
              {renderRichInlineMarkdown(pLine)}
              {pIdx < token.lines.length - 1 ? <br /> : null}
            </span>
          ))}
        </p>
      );
  }
}

interface ManagedMarkdownNodeCache {
  finalizedNodes: ReactNode[];
  finalizedNonUiCount: number;
  lastSource: string;
  lastNodes: ReactNode[];
}

const nodeCacheByBlockCache = new WeakMap<
  IncrementalMarkdownBlockCache,
  ManagedMarkdownNodeCache
>();

function getOrCreateNodeCache(
  blockCache: IncrementalMarkdownBlockCache,
): ManagedMarkdownNodeCache {
  let nodeCache = nodeCacheByBlockCache.get(blockCache);
  if (!nodeCache) {
    nodeCache = {
      finalizedNodes: [],
      finalizedNonUiCount: 0,
      lastSource: '',
      lastNodes: [],
    };
    nodeCacheByBlockCache.set(blockCache, nodeCache);
  }
  return nodeCache;
}

export function renderManagedMarkdownBlocks(
  source: string,
  cache?: IncrementalMarkdownBlockCache,
): ReactNode[] {
  const blockCache = cache ?? createIncrementalMarkdownBlockCache();
  const nodeCache = getOrCreateNodeCache(blockCache);

  if (source === nodeCache.lastSource && nodeCache.lastNodes.length > 0) {
    return nodeCache.lastNodes;
  }

  const parsed = parseMarkdownBlocksIncremental(blockCache, source);
  if (parsed.reset) {
    nodeCache.finalizedNodes = [];
    nodeCache.finalizedNonUiCount = 0;
  }

  for (let i = parsed.newlyFinalizedStart; i < parsed.finalizedSegments.length; i++) {
    const seg = parsed.finalizedSegments[i];
    const blockKey = seg.hi0UiIndex === null ? nodeCache.finalizedNonUiCount++ : -1;
    nodeCache.finalizedNodes.push(renderMarkdownSegment(seg, blockKey));
  }

  let activeNonUiKey = nodeCache.finalizedNonUiCount;
  const activeNodes: ReactNode[] = new Array(parsed.activeSegments.length);
  for (let i = 0; i < parsed.activeSegments.length; i++) {
    const seg = parsed.activeSegments[i];
    const blockKey = seg.hi0UiIndex === null ? activeNonUiKey++ : -1;
    activeNodes[i] = renderMarkdownSegment(seg, blockKey);
  }

  const nodes =
    nodeCache.finalizedNodes.length === 0
      ? activeNodes
      : activeNodes.length === 0
        ? [...nodeCache.finalizedNodes]
        : [...nodeCache.finalizedNodes, ...activeNodes];

  nodeCache.lastSource = source;
  nodeCache.lastNodes = nodes;
  return nodes;
}

export const ManagedMarkdown = memo(function ManagedMarkdown({
  text,
  className,
}: ManagedMarkdownProps) {
  const clean = text.trim();
  const cacheRef = useRef<IncrementalMarkdownBlockCache | null>(null);
  const blocks = useMemo(() => {
    if (!clean) {
      cacheRef.current = null;
      return null;
    }
    if (!cacheRef.current) {
      cacheRef.current = createIncrementalMarkdownBlockCache();
    }
    return renderManagedMarkdownBlocks(clean, cacheRef.current);
  }, [clean]);
  if (!clean) return null;
  return (
    <div className={className ? `hi0-mmd ${className}` : 'hi0-mmd'}>
      {blocks}
    </div>
  );
});

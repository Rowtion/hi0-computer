import './intelligent-ui.css';
import { ArrowUpRight, Check, Pin, Search } from 'lucide-react';
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { SurfaceErrorBoundary } from '../components/SurfaceErrorBoundary';
import { useI18n } from '../i18n';
import type { EditorLanguage } from '../lib/file-types';
import { renderHighlightedCode } from '../native-apps/editor-render';
import {
  Badge,
  Button,
  Input,
  SegmentedControl,
  Select,
  Switch,
} from '../ui';
import {
  IntelligentUiActionProvider,
  useIntelligentUiActions,
  type Hi0UiHostActionHandlers,
} from './intelligent-ui-actions';
import { registerHi0UiRenderers } from './hi0-ui-compiler-registry';
import {
  collectDefaultHi0UiState,
  createStreamingHi0UiCompiler,
  evaluateHi0UiExpression,
  formatHi0UiNumber,
  getHi0UiScopeState,
  interpolateHi0UiPrompt,
  isValidHi0UiActionUrl,
  normalizeHi0UiDocument,
  resolveInlineHi0UiScopeKey,
  setHi0UiScopeValue,
  snapshotHi0UiDocumentWithState,
  subscribeHi0UiScope,
  syncHi0UiScopeDefaults,
  type StreamingHi0UiCompiler,
  type Hi0UiActionButtonNode,
  type Hi0UiBarChartNode,
  type Hi0UiCalloutNode,
  type Hi0UiChecklistNode,
  type Hi0UiDocument,
  type Hi0UiDonutNode,
  type Hi0UiEditorialIcon,
  type Hi0UiGap,
  type Hi0UiHeroStatNode,
  type Hi0UiListNode,
  type Hi0UiMetricNode,
  type Hi0UiNode,
  type Hi0UiProgressNode,
  type Hi0UiRangeListNode,
  type Hi0UiSliderNode,
  type Hi0UiSparklineNode,
  type Hi0UiStateMap,
  type Hi0UiStateValue,
  type Hi0UiTableNode,
  type Hi0UiTabsNode,
  type Hi0UiTimelineNode,
  type Hi0UiTone,
} from './intelligent-ui-compiler';
import {
  patchDesktopCustomization,
  type DesktopWidgetSlot,
} from './useDesktopCustomization';

export {
  IntelligentUiActionProvider,
  useIntelligentUiActions,
  type Hi0UiHostActionHandlers,
};

export interface IntelligentUiRendererProps {
  document: Hi0UiDocument;
  scopeKey: string;
  surface?: 'inline' | 'desktop' | 'canvas';
  streaming?: boolean;
  hidePinAction?: boolean;
  hideDocumentHeader?: boolean;
  /** Suppresses chatbot-style `send_prompt` filler buttons on voice-first Spatial Canvas briefings. */
  hideVoicePromptButtons?: boolean;
  titleOverride?: string;
  subtitleOverride?: string;
  badgeOverride?: string;
  /** Optional custom fallback rendered if this generated UI tree throws during render. */
  fallback?: ReactNode;
  onAction?: Hi0UiHostActionHandlers;
  className?: string;
}

function slugifyWidgetId(raw: string | undefined): string {
  const base = (raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 44);
  if (base && /^[a-z0-9]/.test(base)) {
    return base;
  }
  return `iui-${Date.now().toString(36).slice(-5)}`;
}

function resolveGapPx(gap: Hi0UiGap | undefined, fallback = 10): number {
  if (typeof gap === 'number' && Number.isFinite(gap)) return gap;
  switch (gap) {
    case 'xs':
      return 6;
    case 'sm':
      return 8;
    case 'md':
      return 12;
    case 'lg':
      return 16;
    default:
      return fallback;
  }
}

function parseCodeLanguage(raw?: string): EditorLanguage {
  const clean = (raw ?? '').trim().toLowerCase();
  if (clean === 'ts' || clean === 'tsx' || clean === 'typescript') return 'typescript';
  if (clean === 'js' || clean === 'jsx' || clean === 'javascript') return 'javascript';
  if (clean === 'py' || clean === 'python') return 'python';
  if (clean === 'json' || clean === 'jsonc') return 'json';
  if (clean === 'yml' || clean === 'yaml' || clean === 'toml') return 'yaml';
  if (clean === 'sh' || clean === 'bash' || clean === 'zsh' || clean === 'shell') return 'shell';
  if (clean === 'css' || clean === 'scss') return 'css';
  if (clean === 'html' || clean === 'xml' || clean === 'svg') return 'html';
  if (clean === 'sql') return 'sql';
  return 'text';
}

const MemoizedHi0UiCodeBlock = memo(function Hi0UiCodeBlock({
  code,
  language,
}: {
  code: string;
  language?: string;
}) {
  const highlighted = useMemo(
    () => (code ? renderHighlightedCode(code, parseCodeLanguage(language)) : null),
    [code, language],
  );
  return (
    <pre className="hi0-iui__code">
      <code>{highlighted}</code>
    </pre>
  );
});

function mapBadgeTone(tone?: Hi0UiTone): 'neutral' | 'info' | 'success' | 'warning' | 'danger' {
  if (
    tone === 'info' ||
    tone === 'success' ||
    tone === 'warning' ||
    tone === 'danger'
  ) {
    return tone;
  }
  return 'neutral';
}

function renderEditorialIcon(icon: Hi0UiEditorialIcon, size = 24): ReactNode {
  const commonProps = {
    width: size,
    height: size,
    viewBox: '0 0 32 32',
    fill: 'none',
    className: 'hi0-iui__editorial-icon',
    'aria-hidden': true as const,
  };
  switch (icon) {
    case 'sun':
      return (
        <svg {...commonProps}>
          <circle cx="16" cy="16" r="11.5" className="hi0-iui__icon-sun-halo" />
          <circle cx="16" cy="16" r="6.8" className="hi0-iui__icon-sun" />
          <g className="hi0-iui__icon-sun-ray" strokeWidth="1.9" strokeLinecap="round">
            <line x1="16" y1="3.2" x2="16" y2="5.6" />
            <line x1="16" y1="26.4" x2="16" y2="28.8" />
            <line x1="3.2" y1="16" x2="5.6" y2="16" />
            <line x1="26.4" y1="16" x2="28.8" y2="16" />
            <line x1="6.95" y1="6.95" x2="8.65" y2="8.65" />
            <line x1="23.35" y1="23.35" x2="25.05" y2="25.05" />
            <line x1="25.05" y1="6.95" x2="23.35" y2="8.65" />
            <line x1="8.65" y1="23.35" x2="6.95" y2="25.05" />
          </g>
        </svg>
      );
    case 'partly-cloudy':
      return (
        <svg {...commonProps}>
          <circle cx="20.5" cy="11.5" r="5.5" className="hi0-iui__icon-sun" />
          <path
            d="M9.5 24.5h12.2a4.3 4.3 0 0 0 .4-8.58 6.2 6.2 0 0 0-11.82-1.2A4.8 4.8 0 0 0 9.5 24.5Z"
            className="hi0-iui__icon-cloud"
          />
        </svg>
      );
    case 'cloud':
      return (
        <svg {...commonProps}>
          <path
            d="M8.8 23.8h14.1a4.6 4.6 0 0 0 .5-9.17 6.8 6.8 0 0 0-13.06-1.38A5.2 5.2 0 0 0 8.8 23.8Z"
            className="hi0-iui__icon-cloud"
          />
        </svg>
      );
    case 'rain':
    case 'drizzle':
      return (
        <svg {...commonProps}>
          <path
            d="M8.6 19.8h14.4a4.2 4.2 0 0 0 .45-8.38 6.2 6.2 0 0 0-11.95-1.26A4.7 4.7 0 0 0 8.6 19.8Z"
            className="hi0-iui__icon-cloud"
          />
          <g className="hi0-iui__icon-rain" strokeWidth="2" strokeLinecap="round">
            <line x1="11.5" y1="23" x2="10.2" y2="27.2" />
            <line x1="16.5" y1="23" x2="15.2" y2={icon === 'drizzle' ? '26.2' : '27.8'} />
            <line x1="21.5" y1="23" x2="20.2" y2="27.2" />
          </g>
        </svg>
      );
    case 'storm':
      return (
        <svg {...commonProps}>
          <path
            d="M8.6 19.2h14.4a4.1 4.1 0 0 0 .45-8.18 6 6 0 0 0-11.85-1.22A4.6 4.6 0 0 0 8.6 19.2Z"
            className="hi0-iui__icon-cloud"
          />
          <path
            d="M17.2 19.5 13.6 24.4h3.1l-1.3 4.4 5.2-5.8h-3.1l1.2-3.5Z"
            className="hi0-iui__icon-sun"
          />
        </svg>
      );
    case 'snow':
      return (
        <svg {...commonProps}>
          <path
            d="M8.6 19.5h14.4a4.2 4.2 0 0 0 .45-8.38 6.2 6.2 0 0 0-11.95-1.26A4.7 4.7 0 0 0 8.6 19.5Z"
            className="hi0-iui__icon-cloud"
          />
          <circle cx="11.5" cy="24.2" r="1.4" className="hi0-iui__icon-rain" />
          <circle cx="16.2" cy="26.4" r="1.4" className="hi0-iui__icon-rain" />
          <circle cx="21" cy="24.2" r="1.4" className="hi0-iui__icon-rain" />
        </svg>
      );
    case 'fog':
      return (
        <svg {...commonProps}>
          <path
            d="M9 17.5h13.8a3.8 3.8 0 0 0 .4-7.58 5.6 5.6 0 0 0-10.9-1.12A4.2 4.2 0 0 0 9 17.5Z"
            className="hi0-iui__icon-cloud"
          />
          <g className="hi0-iui__icon-mist" strokeWidth="2" strokeLinecap="round">
            <line x1="7.5" y1="21.5" x2="24.5" y2="21.5" />
            <line x1="10" y1="25.5" x2="22" y2="25.5" />
          </g>
        </svg>
      );
    case 'wind':
      return (
        <svg {...commonProps}>
          <g className="hi0-iui__icon-rain" strokeWidth="2.1" strokeLinecap="round">
            <path d="M5 13h14.5a2.8 2.8 0 1 0-2.8-2.8" />
            <path d="M5 18h18.5a2.5 2.5 0 1 1-2.5 2.5" />
            <path d="M8 23h7.5" />
          </g>
        </svg>
      );
    case 'moon':
      return (
        <svg {...commonProps}>
          <path
            d="M21.4 20.6A8.8 8.8 0 0 1 11.4 10.6a8.8 8.8 0 1 0 10 10Z"
            className="hi0-iui__icon-moon"
          />
        </svg>
      );
    case 'trend-up':
      return (
        <svg {...commonProps}>
          <path
            d="M6 22 13 15l4.2 4.2L26 10.4M20.5 10.4H26v5.5"
            className="hi0-iui__icon-success"
            strokeWidth="2.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'trend-down':
      return (
        <svg {...commonProps}>
          <path
            d="M6 10.4 13 17.4l4.2-4.2L26 22M20.5 22H26v-5.5"
            className="hi0-iui__icon-danger"
            strokeWidth="2.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'clock':
      return (
        <svg {...commonProps}>
          <circle cx="16" cy="16" r="10.2" className="hi0-iui__icon-accent-stroke" strokeWidth="2.1" />
          <path
            d="M16 10.5V16l4 2.5"
            className="hi0-iui__icon-accent-stroke"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'globe':
      return (
        <svg {...commonProps}>
          <circle cx="16" cy="16" r="10.2" className="hi0-iui__icon-accent-stroke" strokeWidth="1.9" />
          <ellipse cx="16" cy="16" rx="4.6" ry="10.2" className="hi0-iui__icon-accent-stroke" strokeWidth="1.7" />
          <line x1="6" y1="16" x2="26" y2="16" className="hi0-iui__icon-accent-stroke" strokeWidth="1.7" />
        </svg>
      );
    case 'compass':
      return (
        <svg {...commonProps}>
          <circle cx="16" cy="16" r="10.2" className="hi0-iui__icon-accent-stroke" strokeWidth="1.9" />
          <polygon points="19.8,12.2 17.4,17.4 12.2,19.8 14.6,14.6" className="hi0-iui__icon-sun" />
        </svg>
      );
  }
}

function renderHeroStatNode(
  node: Hi0UiHeroStatNode,
  state: Hi0UiStateMap,
  key: string,
): ReactNode {
  const evaluated = node.expression
    ? evaluateHi0UiExpression(node.expression, state)
    : null;
  let displayValue = '—';
  if (evaluated !== null) {
    displayValue = formatHi0UiNumber(evaluated, {
      format: node.format,
      decimals: node.decimals,
      prefix: node.prefix,
    });
  } else if (typeof node.value === 'number') {
    displayValue = formatHi0UiNumber(node.value, {
      format: node.format,
      decimals: node.decimals,
      prefix: node.prefix,
    });
  } else if (typeof node.value === 'string') {
    displayValue = `${node.prefix ?? ''}${node.value}`;
  }

  return (
    <div key={key} className="hi0-iui__hero-stat" data-tone={node.tone}>
      <div className="hi0-iui__hero-main">
        {node.icon ? (
          <span className="hi0-iui__hero-icon">
            {renderEditorialIcon(node.icon, 46)}
          </span>
        ) : null}
        <span className="hi0-iui__hero-value tabular-nums">
          {displayValue}
          {node.unit ? <span className="hi0-iui__hero-unit">{node.unit}</span> : null}
        </span>
      </div>
      {node.label || node.detail || node.delta ? (
        <div className="hi0-iui__hero-copy">
          <div className="hi0-iui__hero-label-row">
            {node.label ? <span className="hi0-iui__hero-label">{node.label}</span> : null}
            {node.delta ? (
              <span className="hi0-iui__hero-delta tabular-nums" data-tone={node.tone ?? 'info'}>
                {node.delta}
              </span>
            ) : null}
          </div>
          {node.detail ? <p className="hi0-iui__hero-detail">{node.detail}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

function renderRangeListNode(node: Hi0UiRangeListNode, key: string): ReactNode {
  const allLows = node.items.map((it) => it.low);
  const allHighs = node.items.map((it) => it.high);
  const allCurrents = node.items
    .map((it) => it.current)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const domainMin = node.min ?? Math.min(...allLows, ...allCurrents);
  const domainMax = node.max ?? Math.max(...allHighs, ...allCurrents);
  const span = Math.max(0.001, domainMax - domainMin);
  const hasMeta = node.items.some((it) => Boolean(it.icon || it.badge));
  const unit = node.unit ?? '';
  const palette =
    node.palette ??
    (unit.includes('°') || node.items.some((it) => Boolean(it.icon)) ? 'thermal' : 'editorial');

  return (
    <div
      key={key}
      className="hi0-iui__rangelist"
      data-palette={palette}
      data-has-meta={hasMeta ? 'true' : undefined}
    >
      {node.title ? <div className="hi0-iui__section-title">{node.title}</div> : null}
      <div className="hi0-iui__rangelist-rows">
        {node.items.map((item, idx) => {
          const rawLeft = ((item.low - domainMin) / span) * 100;
          const rawRight = ((item.high - domainMin) / span) * 100;
          const leftPct = Math.max(0, Math.min(92, rawLeft));
          const widthPct = Math.max(8, Math.min(100 - leftPct, rawRight - leftPct));
          const bgScalePct = (100 / widthPct) * 100;
          const bgPosPct = widthPct >= 99.5 ? 0 : (leftPct / (100 - widthPct)) * 100;
          const currentPct =
            typeof item.current === 'number' && Number.isFinite(item.current)
              ? Math.max(2, Math.min(98, ((item.current - domainMin) / span) * 100))
              : null;
          const lowText = item.lowLabel ?? `${formatHi0UiNumber(item.low)}${unit}`;
          const highText = item.highLabel ?? `${formatHi0UiNumber(item.high)}${unit}`;

          return (
            <div key={`${idx}-${item.label}`} className="hi0-iui__rangelist-row">
              <span className="hi0-iui__rangelist-label">{item.label}</span>
              {hasMeta ? (
                <span className="hi0-iui__rangelist-meta">
                  {item.icon ? renderEditorialIcon(item.icon, 19) : null}
                  {item.badge ? (
                    <span className="hi0-iui__rangelist-badge tabular-nums">{item.badge}</span>
                  ) : null}
                </span>
              ) : null}
              <span className="hi0-iui__rangelist-bound hi0-iui__rangelist-bound--low tabular-nums">
                {lowText}
              </span>
              <div className="hi0-iui__rangelist-track" aria-hidden="true">
                <span
                  className="hi0-iui__rangelist-fill"
                  data-tone={item.tone}
                  style={{
                    left: `${leftPct.toFixed(2)}%`,
                    width: `${widthPct.toFixed(2)}%`,
                    backgroundSize: `${bgScalePct.toFixed(1)}% 100%`,
                    backgroundPosition: `${bgPosPct.toFixed(2)}% 0%`,
                  }}
                />
                {currentPct !== null ? (
                  <span
                    className="hi0-iui__rangelist-marker"
                    style={{ left: `${currentPct.toFixed(2)}%` }}
                  />
                ) : null}
              </div>
              <span className="hi0-iui__rangelist-bound hi0-iui__rangelist-bound--high tabular-nums">
                {highText}
              </span>
            </div>
          );
        })}
      </div>
      {node.footnote ? <div className="hi0-iui__rangelist-footnote">{node.footnote}</div> : null}
    </div>
  );
}

function renderDonutNode(
  node: Hi0UiDonutNode,
  state: Hi0UiStateMap,
  key: string,
): ReactNode {
  const computed = node.items.map((it) => {
    const rawVal = it.expression
      ? (evaluateHi0UiExpression(it.expression, state) ?? it.value ?? 0)
      : (it.value ?? 0);
    const val = Number.isFinite(rawVal) ? Math.max(0, rawVal) : 0;
    return { ...it, numericValue: val };
  });
  const total = computed.reduce((acc, item) => acc + item.numericValue, 0);
  const positiveCount = computed.filter((it) => it.numericValue > 0).length;
  const radius = 50;
  const circumference = 2 * Math.PI * radius;
  const gapLen = positiveCount > 1 ? 3 : 0;

  let runningOffset = 0;
  const slices = computed.map((item, idx) => {
    const share = total > 0 ? item.numericValue / total : 0;
    const rawArc = share * circumference;
    const segLen = rawArc > 0 ? Math.max(2, rawArc - gapLen) : 0;
    const offset = runningOffset;
    runningOffset += rawArc;
    const pctNum = share * 100;
    const pctLabel =
      item.percent ??
      (pctNum > 0 && pctNum < 1 ? '<1%' : `${Math.round(pctNum)}%`);
    const valLabel =
      item.displayValue ??
      `${formatHi0UiNumber(item.numericValue)}${node.unit ? node.unit : ''}`;
    return {
      ...item,
      idx,
      segLen,
      offset,
      pctLabel,
      valLabel,
    };
  });

  const centerMain =
    node.centerValue !== undefined
      ? typeof node.centerValue === 'number'
        ? formatHi0UiNumber(node.centerValue)
        : node.centerValue
      : formatHi0UiNumber(total);
  const centerSub = node.centerLabel ?? node.unit ?? '';

  return (
    <div key={key} className="hi0-iui__donut">
      {node.title || node.subtitle ? (
        <div className="hi0-iui__donut-head">
          {node.title ? <div className="hi0-iui__section-title">{node.title}</div> : null}
          {node.subtitle ? <div className="hi0-iui__donut-sub">{node.subtitle}</div> : null}
        </div>
      ) : null}
      <div className="hi0-iui__donut-layout">
        <div className="hi0-iui__donut-ring">
          <svg
            className="hi0-iui__donut-svg"
            viewBox="0 0 136 136"
            role="img"
            aria-label={node.title || 'Distribution chart'}
          >
            <circle
              cx="68"
              cy="68"
              r={radius}
              fill="none"
              strokeWidth="14"
              className="hi0-iui__donut-track"
            />
            <g transform="rotate(-90 68 68)">
              {slices.map((s) =>
                s.segLen > 0 ? (
                  <circle
                    key={`${s.idx}-${s.label}`}
                    cx="68"
                    cy="68"
                    r={radius}
                    fill="none"
                    strokeWidth="14"
                    strokeDasharray={`${s.segLen.toFixed(2)} ${(circumference - s.segLen).toFixed(2)}`}
                    strokeDashoffset={(-s.offset).toFixed(2)}
                    className="hi0-iui__donut-slice"
                    data-series={s.idx % 5}
                    data-tone={s.tone}
                  />
                ) : null,
              )}
            </g>
          </svg>
          <div className="hi0-iui__donut-center">
            <span className="hi0-iui__donut-center-val tabular-nums">{centerMain}</span>
            {centerSub ? <span className="hi0-iui__donut-center-label">{centerSub}</span> : null}
          </div>
        </div>
        <div className="hi0-iui__donut-legend">
          {slices.map((s) => (
            <div key={`${s.idx}-${s.label}`} className="hi0-iui__donut-row">
              <span
                className="hi0-iui__donut-dot"
                data-series={s.idx % 5}
                data-tone={s.tone}
                aria-hidden="true"
              />
              <span className="hi0-iui__donut-label">{s.label}</span>
              <span className="hi0-iui__donut-val tabular-nums">{s.valLabel}</span>
              <span className="hi0-iui__donut-pct tabular-nums">{s.pctLabel}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function renderCalloutNode(node: Hi0UiCalloutNode, key: string): ReactNode {
  return (
    <aside key={key} className="hi0-iui__callout" data-tone={node.tone ?? 'neutral'}>
      {node.title ? <div className="hi0-iui__callout-title">{node.title}</div> : null}
      {node.content ? <p className="hi0-iui__callout-body">{node.content}</p> : null}
      {node.items && node.items.length > 0 ? (
        <ul className="hi0-iui__callout-list">
          {node.items.map((item, idx) => (
            <li key={idx}>{item}</li>
          ))}
        </ul>
      ) : null}
    </aside>
  );
}

function renderTimelineNode(node: Hi0UiTimelineNode, key: string): ReactNode {
  return (
    <div key={key} className="hi0-iui__timeline">
      {node.title ? <div className="hi0-iui__section-title">{node.title}</div> : null}
      <ol className="hi0-iui__timeline-list">
        {node.items.map((item, idx) => {
          const status = item.status ?? 'upcoming';
          return (
            <li
              key={`${idx}-${item.title}`}
              className="hi0-iui__timeline-item"
              data-status={status}
              data-tone={item.tone}
            >
              <span className="hi0-iui__timeline-rail" aria-hidden="true">
                <span className="hi0-iui__timeline-dot" />
                {idx < node.items.length - 1 ? <span className="hi0-iui__timeline-line" /> : null}
              </span>
              <div className="hi0-iui__timeline-body">
                {item.time ? (
                  <div className="hi0-iui__timeline-time tabular-nums">{item.time}</div>
                ) : null}
                <div className="hi0-iui__timeline-title">{item.title}</div>
                {item.detail ? <p className="hi0-iui__timeline-detail">{item.detail}</p> : null}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function renderSparklineNode(node: Hi0UiSparklineNode, key: string): ReactNode {
  const values = node.values;
  const width = 220;
  const height = node.height ?? 52;
  const padX = 3;
  const padY = 5;
  const minVal = Math.min(...values);
  const maxVal = Math.max(...values);
  const span = maxVal - minVal || 1;
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;

  const coords = values.map((v, idx) => {
    const x =
      values.length === 1
        ? width / 2
        : padX + (idx / (values.length - 1)) * innerW;
    const y = padY + innerH - ((v - minVal) / span) * innerH;
    return { x: Number(x.toFixed(2)), y: Number(y.toFixed(2)) };
  });

  const linePoints = coords.map((pt) => `${pt.x},${pt.y}`).join(' ');
  const areaPoints =
    coords.length >= 2
      ? `${coords[0].x},${height - padY} ${linePoints} ${coords[coords.length - 1].x},${height - padY}`
      : '';
  const latest = values[values.length - 1];
  const latestFormatted = formatHi0UiNumber(latest);

  return (
    <div
      key={key}
      className="hi0-iui__sparkline"
      data-tone={node.tone ?? 'info'}
    >
      {node.label || node.unit ? (
        <div className="hi0-iui__sparkline-head">
          {node.label ? <span className="hi0-iui__label">{node.label}</span> : <span />}
          <span className="hi0-iui__sparkline-val tabular-nums">
            {latestFormatted}
            {node.unit ? ` ${node.unit}` : ''}
          </span>
        </div>
      ) : null}
      <svg
        className="hi0-iui__sparkline-svg"
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={node.label || 'Sparkline'}
        style={{ height: `${height}px` }}
      >
        {node.showArea !== false && areaPoints ? (
          <polygon className="hi0-iui__sparkline-area" points={areaPoints} />
        ) : null}
        <polyline
          className="hi0-iui__sparkline-line"
          fill="none"
          points={linePoints}
        />
        {coords.length > 0 ? (
          <circle
            className="hi0-iui__sparkline-dot"
            cx={coords[coords.length - 1].x}
            cy={coords[coords.length - 1].y}
            r={2.5}
          />
        ) : null}
      </svg>
    </div>
  );
}

function renderBarChartNode(
  node: Hi0UiBarChartNode,
  state: Hi0UiStateMap,
  key: string,
): ReactNode {
  const computed = node.items.map((it) => {
    const rawVal = it.expression
      ? (evaluateHi0UiExpression(it.expression, state) ?? it.value ?? 0)
      : (it.value ?? 0);
    return {
      ...it,
      numericValue: Number.isFinite(rawVal) ? rawVal : 0,
    };
  });

  const maxVal =
    node.max && node.max > 0
      ? node.max
      : Math.max(1, ...computed.map((c) => Math.abs(c.numericValue)));

  if (node.orientation === 'vertical') {
    const svgW = 280;
    const svgH = 122;
    const topLabelH = 18;
    const bottomLabelH = 22;
    const barAreaH = svgH - topLabelH - bottomLabelH;
    const count = Math.max(1, computed.length);
    const slotW = svgW / count;
    const barW = Math.max(14, Math.min(40, slotW * 0.56));

    return (
      <div key={key} className="hi0-iui__barchart hi0-iui__barchart--vertical">
        {node.title ? <div className="hi0-iui__section-title">{node.title}</div> : null}
        <svg
          className="hi0-iui__barchart-svg"
          viewBox={`0 0 ${svgW} ${svgH}`}
          role="img"
          aria-label={node.title || 'Bar chart'}
        >
          {computed.map((item, idx) => {
            const ratio = Math.max(0, Math.min(1, Math.abs(item.numericValue) / maxVal));
            const h = Math.max(4, ratio * barAreaH);
            const x = idx * slotW + (slotW - barW) / 2;
            const y = topLabelH + (barAreaH - h);
            const valLabel =
              item.displayValue ??
              `${formatHi0UiNumber(item.numericValue)}${node.unit ? node.unit : ''}`;
            return (
              <g
                key={`${idx}-${item.label}`}
                data-series={idx % 5}
                data-tone={item.tone}
              >
                <rect
                  className="hi0-iui__barchart-vtrack"
                  x={x}
                  y={topLabelH}
                  width={barW}
                  height={barAreaH}
                  rx={5}
                />
                <rect
                  className="hi0-iui__barchart-vfill"
                  x={x}
                  y={y}
                  width={barW}
                  height={h}
                  rx={5}
                />
                <text
                  className="hi0-iui__barchart-vval"
                  x={idx * slotW + slotW / 2}
                  y={Math.max(11, y - 5)}
                  textAnchor="middle"
                >
                  {valLabel.slice(0, 12)}
                </text>
                <text
                  className="hi0-iui__barchart-vlabel"
                  x={idx * slotW + slotW / 2}
                  y={svgH - 5}
                  textAnchor="middle"
                >
                  {item.label.slice(0, 14)}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    );
  }

  return (
    <div key={key} className="hi0-iui__barchart">
      {node.title ? <div className="hi0-iui__section-title">{node.title}</div> : null}
      <div className="hi0-iui__barchart-rows">
        {computed.map((item, idx) => {
          const pct = Math.max(0, Math.min(100, (Math.abs(item.numericValue) / maxVal) * 100));
          const display =
            item.displayValue ??
            `${formatHi0UiNumber(item.numericValue)}${node.unit ? ` ${node.unit}` : ''}`;
          return (
            <div
              key={`${idx}-${item.label}`}
              className="hi0-iui__barchart-row"
              data-series={idx % 5}
              data-tone={item.tone}
            >
              <div className="hi0-iui__barchart-meta">
                <span className="hi0-iui__barchart-label">{item.label}</span>
                <span className="hi0-iui__barchart-val tabular-nums">{display}</span>
              </div>
              <svg
                className="hi0-iui__barchart-hbar"
                viewBox="0 0 240 6"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <rect className="hi0-iui__barchart-htrack" x={0} y={0} width={240} height={6} rx={3} />
                <rect
                  className="hi0-iui__barchart-hfill"
                  x={0}
                  y={0}
                  width={Math.max(4, (pct / 100) * 240)}
                  height={6}
                  rx={3}
                />
              </svg>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function resolveIntelligentUiSurfaceName(
  document: Hi0UiDocument | null | undefined,
  titleOverride?: string,
): string {
  try {
    const candidate = (titleOverride ?? document?.title ?? '').trim();
    if (candidate) return candidate;
  } catch {
    // Ignore malformed document getters so the boundary always mounts cleanly
  }
  return 'Interactive UI';
}

function isHi0UiNodeVisible(node: Hi0UiNode, suppressSendPrompt: boolean): boolean {
  switch (node.type) {
    case 'action-button':
      return !(suppressSendPrompt && node.intent === 'send_prompt');
    case 'stack':
    case 'row':
    case 'grid':
      return node.children.some((child) => isHi0UiNodeVisible(child, suppressSendPrompt));
    default:
      return true;
  }
}

interface Hi0UiNodeViewProps {
  node: Hi0UiNode;
  pathKey: string;
  state: Hi0UiStateMap;
  baseId: string;
  suppressSendPrompt: boolean;
  sentButtonKeys: Record<string, boolean>;
  handlers: Hi0UiHostActionHandlers;
  setField: (stateKey: string, value: Hi0UiStateValue) => void;
  handleActionButton: (node: Hi0UiActionButtonNode, pathKey: string) => void;
  t: ReturnType<typeof useI18n>['t'];
}

const MemoizedHi0UiNode = memo(function Hi0UiNodeView({
  node,
  pathKey,
  state,
  baseId,
  suppressSendPrompt,
  sentButtonKeys,
  handlers,
  setField,
  handleActionButton,
  t,
}: Hi0UiNodeViewProps): ReactNode {
  const renderChild = (child: Hi0UiNode, childPathKey: string): ReactNode => (
    <MemoizedHi0UiNode
      key={childPathKey}
      node={child}
      pathKey={childPathKey}
      state={state}
      baseId={baseId}
      suppressSendPrompt={suppressSendPrompt}
      sentButtonKeys={sentButtonKeys}
      handlers={handlers}
      setField={setField}
      handleActionButton={handleActionButton}
      t={t}
    />
  );

  const renderList = (listNode: Hi0UiListNode, key: string): ReactNode => {
    const ListTag = listNode.ordered ? 'ol' : 'ul';
    return (
      <div key={key} className="hi0-iui__list">
        {listNode.title ? <div className="hi0-iui__section-title">{listNode.title}</div> : null}
        <ListTag
          className="hi0-iui__list-items"
          data-ordered={listNode.ordered ? 'true' : undefined}
        >
          {listNode.items.map((item, idx) => {
            const indexLabel =
              item.index ?? (listNode.ordered ? String(idx + 1).padStart(2, '0') : undefined);
            const url = isValidHi0UiActionUrl(item.sourceUrl) ? item.sourceUrl : null;
            const inner = (
              <>
                {indexLabel ? (
                  <span className="hi0-iui__list-index tabular-nums" aria-hidden="true">
                    {indexLabel}
                  </span>
                ) : item.icon ? (
                  <span className="hi0-iui__list-icon">
                    {renderEditorialIcon(item.icon, 20)}
                  </span>
                ) : (
                  <span className="hi0-iui__list-bullet" data-tone={item.tone} aria-hidden="true" />
                )}
                <div className="hi0-iui__list-copy">
                  <div className="hi0-iui__list-title">{item.title}</div>
                  {item.detail ? <p className="hi0-iui__list-detail">{item.detail}</p> : null}
                </div>
                {item.meta || url ? (
                  <div className="hi0-iui__list-tail">
                    {item.meta ? (
                      <span
                        className="hi0-iui__list-meta tabular-nums"
                        data-tone={item.tone}
                      >
                        {item.meta}
                      </span>
                    ) : null}
                    {url ? (
                      <ArrowUpRight
                        size={13}
                        strokeWidth={2}
                        className="hi0-iui__list-link-icon"
                        aria-hidden="true"
                      />
                    ) : null}
                  </div>
                ) : null}
              </>
            );
            return (
              <li
                key={`${idx}-${item.title}`}
                className="hi0-iui__list-row"
                data-has-source={url ? 'true' : undefined}
                data-tone={item.tone}
              >
                {url ? (
                  <button
                    type="button"
                    className="hi0-iui__list-btn"
                    title={url}
                    onPointerEnter={() => handlers.onHoverUrl?.(url)}
                    onPointerLeave={() => handlers.onHoverUrl?.(null)}
                    onFocus={() => handlers.onHoverUrl?.(url)}
                    onBlur={() => handlers.onHoverUrl?.(null)}
                    onClick={() => {
                      handlers.onHoverUrl?.(null);
                      if (handlers.onOpenUrl) {
                        handlers.onOpenUrl(url);
                      } else if (typeof window !== 'undefined') {
                        window.open(url, '_blank', 'noopener,noreferrer');
                      }
                    }}
                  >
                    {inner}
                  </button>
                ) : (
                  <div className="hi0-iui__list-static">{inner}</div>
                )}
              </li>
            );
          })}
        </ListTag>
      </div>
    );
  };

  const renderMetric = (metricNode: Hi0UiMetricNode, key: string): ReactNode => {
    const evaluated = metricNode.expression
      ? evaluateHi0UiExpression(metricNode.expression, state)
      : null;
    let displayValue = '—';
    if (evaluated !== null) {
      displayValue = formatHi0UiNumber(evaluated, {
        format: metricNode.format,
        decimals: metricNode.decimals,
        prefix: metricNode.prefix,
      });
    } else if (typeof metricNode.value === 'number') {
      displayValue = formatHi0UiNumber(metricNode.value, {
        format: metricNode.format,
        decimals: metricNode.decimals,
        prefix: metricNode.prefix,
      });
    } else if (typeof metricNode.value === 'string') {
      displayValue = `${metricNode.prefix ?? ''}${metricNode.value}`;
    }

    let deltaLabel = metricNode.delta;
    let resolvedTone: Hi0UiTone | undefined = metricNode.tone;
    if (metricNode.deltaExpression) {
      const deltaNum = evaluateHi0UiExpression(metricNode.deltaExpression, state);
      if (deltaNum !== null) {
        const sign = deltaNum > 0 ? '+' : '';
        deltaLabel = `${sign}${formatHi0UiNumber(deltaNum, { decimals: 1 })}%`;
        if (!resolvedTone) {
          resolvedTone = deltaNum > 0 ? 'success' : deltaNum < 0 ? 'danger' : 'neutral';
        }
      }
    } else if (deltaLabel && !resolvedTone) {
      const trimmedDelta = deltaLabel.trim();
      if (/^\+/.test(trimmedDelta)) {
        resolvedTone = 'success';
      } else if (/^[-−]/.test(trimmedDelta)) {
        resolvedTone = 'danger';
      }
    }

    return (
      <div key={key} className="hi0-iui__metric" data-tone={resolvedTone}>
        <div className="hi0-iui__metric-label">{metricNode.label}</div>
        <div className="hi0-iui__metric-main">
          <span className="hi0-iui__metric-value tabular-nums">
            {displayValue}
            {metricNode.unit ? <span className="hi0-iui__metric-unit">{metricNode.unit}</span> : null}
          </span>
          {deltaLabel ? (
            <span
              className="hi0-iui__metric-delta tabular-nums"
              data-tone={resolvedTone ?? 'neutral'}
            >
              {deltaLabel}
            </span>
          ) : null}
        </div>
      </div>
    );
  };

  const renderProgress = (progressNode: Hi0UiProgressNode, key: string): ReactNode => {
    const rawVal = progressNode.expression
      ? (evaluateHi0UiExpression(progressNode.expression, state) ?? progressNode.value ?? 0)
      : (progressNode.value ?? 0);
    const max = progressNode.max && progressNode.max > 0 ? progressNode.max : 100;
    const pct = Math.max(0, Math.min(100, (rawVal / max) * 100));
    const display = progressNode.unit
      ? `${formatHi0UiNumber(rawVal)} ${progressNode.unit}`
      : max === 100
        ? `${formatHi0UiNumber(pct, { decimals: 0 })}%`
        : `${formatHi0UiNumber(rawVal)} / ${formatHi0UiNumber(max)}`;

    return (
      <div key={key} className="hi0-iui__progress" data-tone={progressNode.tone ?? 'info'}>
        <div className="hi0-iui__progress-head">
          {progressNode.label ? <span className="hi0-iui__label">{progressNode.label}</span> : <span />}
          <span className="hi0-iui__progress-val tabular-nums">{display}</span>
        </div>
        <div
          className="hi0-iui__progress-track"
          role="progressbar"
          aria-valuenow={Math.round(rawVal)}
          aria-valuemin={0}
          aria-valuemax={max}
          aria-label={progressNode.label || 'Progress'}
        >
          <div className="hi0-iui__progress-fill" style={{ width: `${pct}%` }} />
        </div>
      </div>
    );
  };

  const renderSlider = (sliderNode: Hi0UiSliderNode, key: string): ReactNode => {
    const rawCurrent = state[sliderNode.stateKey];
    const currentNum =
      typeof rawCurrent === 'number' && Number.isFinite(rawCurrent)
        ? Math.min(sliderNode.max, Math.max(sliderNode.min, rawCurrent))
        : (sliderNode.defaultValue ?? sliderNode.min);
    const step = sliderNode.step ?? (sliderNode.max - sliderNode.min <= 10 ? 0.1 : 1);
    const pct = Math.max(
      0,
      Math.min(100, ((currentNum - sliderNode.min) / (sliderNode.max - sliderNode.min)) * 100),
    );
    const inputId = `${baseId}-slider-${sliderNode.stateKey}`;

    return (
      <div key={key} className="hi0-iui__control hi0-iui__slider">
        <div className="hi0-iui__slider-head">
          <label htmlFor={inputId} className="hi0-iui__label">
            {sliderNode.label}
          </label>
          <span className="hi0-iui__slider-readout tabular-nums">
            {formatHi0UiNumber(currentNum)}
            {sliderNode.unit ? ` ${sliderNode.unit}` : ''}
          </span>
        </div>
        <input
          id={inputId}
          type="range"
          className="hi0-iui__slider-input"
          min={sliderNode.min}
          max={sliderNode.max}
          step={step}
          value={currentNum}
          title={t('managed.iui.resetSliderHint')}
          style={{ '--hi0-iui-pct': `${pct}%` } as CSSProperties}
          onChange={(ev) => setField(sliderNode.stateKey, Number(ev.target.value))}
          onDoubleClick={() =>
            setField(sliderNode.stateKey, sliderNode.defaultValue ?? sliderNode.min)
          }
        />
      </div>
    );
  };

  const renderChecklist = (checklistNode: Hi0UiChecklistNode, key: string): ReactNode => {
    const rawChecked = state[checklistNode.stateKey];
    const checkedList: string[] = Array.isArray(rawChecked)
      ? rawChecked.filter((x): x is string => typeof x === 'string')
      : checklistNode.items.filter((it) => it.defaultChecked).map((it) => it.id);
    const checkedSet = new Set(checkedList);
    const checkedCount = checklistNode.items.reduce(
      (acc, it) => acc + (checkedSet.has(it.id) ? 1 : 0),
      0,
    );

    const toggleItem = (itemId: string) => {
      const next = checkedSet.has(itemId)
        ? checkedList.filter((x) => x !== itemId)
        : [...checkedList, itemId];
      setField(checklistNode.stateKey, next);
    };

    return (
      <div key={key} className="hi0-iui__checklist" role="group" aria-label={checklistNode.label}>
        {checklistNode.label ? (
          <div className="hi0-iui__checklist-head">
            <span className="hi0-iui__section-title">{checklistNode.label}</span>
            <span className="hi0-iui__checklist-count tabular-nums">
              {checkedCount}/{checklistNode.items.length}
            </span>
          </div>
        ) : null}
        <ul className="hi0-iui__checklist-list">
          {checklistNode.items.map((it) => {
            const isChecked = checkedSet.has(it.id);
            return (
              <li key={it.id}>
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={isChecked}
                  className="hi0-iui__checklist-btn"
                  data-checked={isChecked || undefined}
                  onClick={() => toggleItem(it.id)}
                >
                  <span className="hi0-iui__check-box" data-checked={isChecked || undefined}>
                    {isChecked ? <Check size={11} aria-hidden="true" /> : null}
                  </span>
                  <span className="hi0-iui__checklist-label">{it.label}</span>
                  {it.meta ? (
                    <span className="hi0-iui__checklist-meta tabular-nums">{it.meta}</span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    );
  };

  const renderTabs = (tabsNode: Hi0UiTabsNode, key: string): ReactNode => {
    const stateKey = tabsNode.stateKey ?? `__tabs_${tabsNode.id ?? key}`;
    const rawActive = state[stateKey];
    const activeTabId =
      typeof rawActive === 'string' && tabsNode.tabs.some((tab) => tab.id === rawActive)
        ? rawActive
        : (tabsNode.defaultTab && tabsNode.tabs.some((tab) => tab.id === tabsNode.defaultTab)
            ? tabsNode.defaultTab
            : tabsNode.tabs[0]?.id);
    const activeTab = tabsNode.tabs.find((tab) => tab.id === activeTabId) ?? tabsNode.tabs[0];

    return (
      <div key={key} className="hi0-iui__tabs">
        <SegmentedControl
          options={tabsNode.tabs.map((tab) => ({
            value: tab.id,
            label: tab.badge ? `${tab.label} · ${tab.badge}` : tab.label,
          }))}
          value={activeTab?.id ?? ''}
          onValueChange={(nextId) => setField(stateKey, nextId)}
        />
        {activeTab ? (
          <div className="hi0-iui__tab-panel">
            {activeTab.children.map((child, idx) =>
              renderChild(child, `${key}.tab-${activeTab.id}.${idx}`),
            )}
          </div>
        ) : null}
      </div>
    );
  };

  const renderTable = (tableNode: Hi0UiTableNode, key: string): ReactNode => {
    const filterKey = tableNode.stateKey ?? `__table_${tableNode.id ?? key}`;
    const query = typeof state[filterKey] === 'string' ? (state[filterKey] as string) : '';
    const qLower = query.trim().toLowerCase();

    const filteredRows = qLower
      ? tableNode.rows.filter((row) =>
          tableNode.columns.some((col) =>
            String(row[col.key] ?? '')
              .toLowerCase()
              .includes(qLower),
          ),
        )
      : tableNode.rows;

    const showFilter =
      Boolean(tableNode.filterable) && (tableNode.rows.length >= 7 || query.length > 0);

    return (
      <div key={key} className="hi0-iui__table-block">
        {showFilter ? (
          <div className="hi0-iui__table-filter">
            <Search size={13} className="hi0-iui__table-filter-icon" aria-hidden="true" />
            <Input
              label={tableNode.filterPlaceholder || t('managed.iui.filterPlaceholder')}
              hideLabel
              type="search"
              className="hi0-iui__table-filter-input"
              placeholder={tableNode.filterPlaceholder || t('managed.iui.filterPlaceholder')}
              value={query}
              onChange={(ev) => setField(filterKey, ev.target.value)}
            />
          </div>
        ) : null}
        <div
          className="hi0-iui__table-wrap"
          tabIndex={0}
          role="region"
          aria-label={tableNode.columns.map((c) => c.label).join(' · ') || 'Data table'}
        >
          <table className="hi0-iui__table">
            <thead>
              <tr>
                {tableNode.columns.map((col) => (
                  <th
                    key={col.key}
                    scope="col"
                    style={{ textAlign: col.align ?? (col.numeric ? 'right' : 'left') }}
                  >
                    {col.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {filteredRows.length === 0 ? (
                <tr>
                  <td colSpan={tableNode.columns.length} className="hi0-iui__table-empty">
                    {t('managed.iui.noMatchingRows')}
                  </td>
                </tr>
              ) : (
                filteredRows.map((row, rIdx) => {
                  const rowSourceUrl =
                    typeof row.__sourceUrl === 'string' && isValidHi0UiActionUrl(row.__sourceUrl)
                      ? row.__sourceUrl
                      : null;
                  const openRowSource = (url: string) => {
                    handlers.onHoverUrl?.(null);
                    if (handlers.onOpenUrl) {
                      handlers.onOpenUrl(url);
                    } else if (typeof window !== 'undefined') {
                      window.open(url, '_blank', 'noopener,noreferrer');
                    }
                  };
                  return (
                    <tr
                      key={rIdx}
                      data-has-source={rowSourceUrl ? 'true' : undefined}
                      onPointerEnter={
                        rowSourceUrl ? () => handlers.onHoverUrl?.(rowSourceUrl) : undefined
                      }
                      onPointerLeave={
                        rowSourceUrl ? () => handlers.onHoverUrl?.(null) : undefined
                      }
                      onClick={
                        rowSourceUrl
                          ? (ev) => {
                              const target = ev.target as HTMLElement | null;
                              if (target?.closest('a, button')) return;
                              openRowSource(rowSourceUrl);
                            }
                          : undefined
                      }
                    >
                      {tableNode.columns.map((col, colIdx) => {
                        const rawCell = row[col.key];
                        const isNumeric = col.numeric || typeof rawCell === 'number';
                        const isFirstCol = colIdx === 0;
                        const isLastCol = colIdx === tableNode.columns.length - 1;
                        const text =
                          typeof rawCell === 'number'
                            ? formatHi0UiNumber(rawCell)
                            : typeof rawCell === 'boolean'
                              ? rawCell
                                ? 'Yes'
                                : 'No'
                              : String(rawCell ?? '—');
                        return (
                          <td
                            key={col.key}
                            className={isNumeric ? 'tabular-nums' : undefined}
                            style={{ textAlign: col.align ?? (isNumeric ? 'right' : 'left') }}
                          >
                            {rowSourceUrl && isFirstCol ? (
                              <a
                                href={rowSourceUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="hi0-iui__table-row-link"
                                aria-label={t('managed.iui.openRowSourceAria', {
                                  label: text === '—' ? rowSourceUrl : text,
                                })}
                                onFocus={() => handlers.onHoverUrl?.(rowSourceUrl)}
                                onBlur={() => handlers.onHoverUrl?.(null)}
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  handlers.onHoverUrl?.(null);
                                  if (handlers.onOpenUrl) {
                                    ev.preventDefault();
                                    handlers.onOpenUrl(rowSourceUrl);
                                  }
                                }}
                              >
                                {text}
                              </a>
                            ) : (
                              text
                            )}
                            {rowSourceUrl && isLastCol ? (
                              <ArrowUpRight
                                size={11.5}
                                strokeWidth={2}
                                className="hi0-iui__table-link-icon"
                                aria-hidden="true"
                              />
                            ) : null}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  switch (node.type) {
    case 'card': {
      const cardSourceUrl =
        node.sourceUrl && isValidHi0UiActionUrl(node.sourceUrl) ? node.sourceUrl : null;
      let cardSourceHost = '';
      if (cardSourceUrl) {
        try {
          const parsedHost = new URL(cardSourceUrl).hostname.replace(/^www\./, '');
          if (
            !/(?:^|\.)(?:vertexaisearch\.cloud\.google\.com|grounding\.googleapis\.com)$/i.test(
              parsedHost,
            )
          ) {
            cardSourceHost = parsedHost;
          }
        } catch {
          cardSourceHost = '';
        }
      }
      return (
        <div
          key={pathKey}
          className="hi0-iui__subcard"
          data-has-source={cardSourceUrl ? 'true' : undefined}
          onPointerEnter={
            cardSourceUrl ? () => handlers.onHoverUrl?.(cardSourceUrl) : undefined
          }
          onPointerLeave={cardSourceUrl ? () => handlers.onHoverUrl?.(null) : undefined}
        >
          {node.title || node.subtitle || node.badge || cardSourceUrl ? (
            <div className="hi0-iui__subcard-head">
              <div className="hi0-iui__subcard-titles">
                {node.title ? <div className="hi0-iui__subcard-title">{node.title}</div> : null}
                {node.subtitle ? (
                  <div className="hi0-iui__subcard-sub">{node.subtitle}</div>
                ) : null}
              </div>
              <div className="hi0-iui__subcard-badges">
                {cardSourceUrl && cardSourceHost ? (
                  <button
                    type="button"
                    className="hi0-iui__source-chip"
                    title={cardSourceUrl}
                    onFocus={() => handlers.onHoverUrl?.(cardSourceUrl)}
                    onBlur={() => handlers.onHoverUrl?.(null)}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      handlers.onHoverUrl?.(null);
                      if (handlers.onOpenUrl) {
                        handlers.onOpenUrl(cardSourceUrl);
                      } else if (typeof window !== 'undefined') {
                        window.open(cardSourceUrl, '_blank', 'noopener,noreferrer');
                      }
                    }}
                  >
                    <span>{cardSourceHost}</span>
                    <ArrowUpRight size={11} strokeWidth={1.9} aria-hidden="true" />
                  </button>
                ) : null}
                {node.badge ? (
                  <Badge size="sm" tone={mapBadgeTone(node.badgeTone)}>
                    {node.badge}
                  </Badge>
                ) : null}
              </div>
            </div>
          ) : null}
          <div className="hi0-iui__stack" style={{ gap: '10px' }}>
            {node.children.map((child, idx) => renderChild(child, `${pathKey}.${idx}`))}
          </div>
        </div>
      );
    }

    case 'stack': {
      const rendered = node.children
        .map((child, idx) =>
          isHi0UiNodeVisible(child, suppressSendPrompt)
            ? renderChild(child, `${pathKey}.${idx}`)
            : null,
        )
        .filter((item) => item !== null && item !== undefined);
      if (rendered.length === 0) return null;
      return (
        <div
          key={pathKey}
          className="hi0-iui__stack"
          style={{ gap: `${resolveGapPx(node.gap, 10)}px` }}
        >
          {rendered}
        </div>
      );
    }

    case 'row': {
      const hasWeightedChild = node.children.some((child) => typeof child.weight === 'number');
      const rendered = node.children
        .map((child, idx) => {
          if (!isHi0UiNodeVisible(child, suppressSendPrompt)) return null;
          const el = renderChild(child, `${pathKey}.${idx}`);
          if (!hasWeightedChild) return el;
          const weight = typeof child.weight === 'number' ? child.weight : 1;
          return (
            <div
              key={`${pathKey}.${idx}.w`}
              className="hi0-iui__row-slot"
              style={{ flex: `${weight} 1 0%` }}
            >
              {el}
            </div>
          );
        })
        .filter((item) => item !== null && item !== undefined);
      if (rendered.length === 0) return null;
      return (
        <div
          key={pathKey}
          className="hi0-iui__row"
          data-align={node.align ?? (hasWeightedChild ? 'stretch' : 'center')}
          data-wrap={!hasWeightedChild && node.wrap !== false ? 'true' : undefined}
          data-weighted={hasWeightedChild ? 'true' : undefined}
          style={{ gap: `${resolveGapPx(node.gap, hasWeightedChild ? 16 : 8)}px` }}
        >
          {rendered}
        </div>
      );
    }

    case 'grid': {
      const rendered = node.children
        .map((child, idx) =>
          isHi0UiNodeVisible(child, suppressSendPrompt)
            ? renderChild(child, `${pathKey}.${idx}`)
            : null,
        )
        .filter((item) => item !== null && item !== undefined);
      if (rendered.length === 0) return null;
      return (
        <div
          key={pathKey}
          className="hi0-iui__grid"
          style={
            {
              '--hi0-iui-cols': node.columns ?? 2,
              gap: `${resolveGapPx(node.gap, 8)}px`,
            } as CSSProperties
          }
        >
          {rendered}
        </div>
      );
    }

    case 'tabs':
      return renderTabs(node, pathKey);

    case 'divider':
      return (
        <div key={pathKey} className="hi0-iui__divider" role="separator">
          {node.label ? <span className="hi0-iui__divider-label">{node.label}</span> : null}
        </div>
      );

    case 'metric':
      return renderMetric(node, pathKey);

    case 'hero-stat':
      return renderHeroStatNode(node, state, pathKey);

    case 'range-list':
      return renderRangeListNode(node, pathKey);

    case 'donut':
      return renderDonutNode(node, state, pathKey);

    case 'callout':
      return renderCalloutNode(node, pathKey);

    case 'list':
      return renderList(node, pathKey);

    case 'timeline':
      return renderTimelineNode(node, pathKey);

    case 'sparkline':
      return renderSparklineNode(node, pathKey);

    case 'bar-chart':
      return renderBarChartNode(node, state, pathKey);

    case 'progress':
      return renderProgress(node, pathKey);

    case 'key-value':
      return (
        <dl key={pathKey} className="hi0-iui__kv">
          {node.items.map((entry, idx) => {
            const evalVal = entry.expression
              ? evaluateHi0UiExpression(entry.expression, state)
              : null;
            const valStr =
              evalVal !== null
                ? formatHi0UiNumber(evalVal)
                : typeof entry.value === 'number'
                  ? formatHi0UiNumber(entry.value)
                  : String(entry.value ?? '—');
            return (
              <div
                key={`${idx}-${entry.key}`}
                className="hi0-iui__kv-row"
                data-tone={entry.tone}
              >
                <dt className="hi0-iui__kv-key">{entry.key}</dt>
                <dd
                  className={[
                    'hi0-iui__kv-val',
                    'tabular-nums',
                    entry.mono ? 'hi0-iui__kv-val--mono' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  {valStr}
                  {entry.unit ? ` ${entry.unit}` : ''}
                </dd>
              </div>
            );
          })}
        </dl>
      );

    case 'table':
      return renderTable(node, pathKey);

    case 'badge':
      return (
        <Badge key={pathKey} size="sm" tone={mapBadgeTone(node.tone)}>
          {node.label}
        </Badge>
      );

    case 'text':
      return (
        <p
          key={pathKey}
          className={`hi0-iui__text hi0-iui__text--${node.variant ?? 'body'}`}
        >
          {node.content}
        </p>
      );

    case 'code':
      return <MemoizedHi0UiCodeBlock key={pathKey} code={node.code} language={node.language} />;

    case 'slider':
      return renderSlider(node, pathKey);

    case 'toggle': {
      const checked =
        typeof state[node.stateKey] === 'boolean'
          ? (state[node.stateKey] as boolean)
          : (node.defaultValue ?? false);
      return (
        <div key={pathKey} className="hi0-iui__toggle-row">
          <div className="hi0-iui__toggle-copy">
            <span className="hi0-iui__label">{node.label}</span>
            {node.description ? (
              <span className="hi0-iui__toggle-desc">{node.description}</span>
            ) : null}
          </div>
          <Switch
            checked={checked}
            aria-label={node.label}
            onCheckedChange={(next) => setField(node.stateKey, next)}
          />
        </div>
      );
    }

    case 'segmented': {
      const rawVal = state[node.stateKey];
      const current =
        typeof rawVal === 'string' && node.options.some((o) => o.value === rawVal)
          ? rawVal
          : (node.defaultValue && node.options.some((o) => o.value === node.defaultValue)
              ? node.defaultValue
              : (node.options[0]?.value ?? ''));
      return (
        <div key={pathKey} className="hi0-iui__control">
          {node.label ? <div className="hi0-iui__control-label">{node.label}</div> : null}
          <SegmentedControl
            label={node.label}
            options={node.options.map((o) => ({ value: o.value, label: o.label }))}
            value={current}
            onValueChange={(val) => setField(node.stateKey, val)}
          />
        </div>
      );
    }

    case 'select': {
      const rawVal = state[node.stateKey];
      const current =
        typeof rawVal === 'string' && node.options.some((o) => o.value === rawVal)
          ? rawVal
          : (node.defaultValue && node.options.some((o) => o.value === node.defaultValue)
              ? node.defaultValue
              : (node.options[0]?.value ?? ''));
      return (
        <div key={pathKey} className="hi0-iui__control">
          <Select
            size="sm"
            label={node.label}
            hideLabel={node.hideLabel}
            options={node.options}
            value={current}
            onValueChange={(val) => setField(node.stateKey, val)}
          />
        </div>
      );
    }

    case 'checklist':
      return renderChecklist(node, pathKey);

    case 'action-button': {
      if (suppressSendPrompt && node.intent === 'send_prompt') {
        return null;
      }
      const hoverUrl =
        node.intent === 'open_url' && isValidHi0UiActionUrl(node.url) ? node.url : null;
      const isSent = Boolean(sentButtonKeys[pathKey]);
      return (
        <Button
          key={pathKey}
          size="sm"
          variant={node.variant ?? 'secondary'}
          data-intent={node.intent}
          onPointerEnter={hoverUrl ? () => handlers.onHoverUrl?.(hoverUrl) : undefined}
          onPointerLeave={hoverUrl ? () => handlers.onHoverUrl?.(null) : undefined}
          onFocus={hoverUrl ? () => handlers.onHoverUrl?.(hoverUrl) : undefined}
          onBlur={hoverUrl ? () => handlers.onHoverUrl?.(null) : undefined}
          onClick={() => {
            if (hoverUrl) handlers.onHoverUrl?.(null);
            handleActionButton(node, pathKey);
          }}
        >
          {isSent ? (
            <>
              <Check size={12} strokeWidth={2.2} aria-hidden="true" />
              <span>{t('managed.iui.promptSent')}</span>
            </>
          ) : (
            <>
              <span>{node.label}</span>
              {hoverUrl ? <ArrowUpRight size={12} strokeWidth={2} aria-hidden="true" /> : null}
            </>
          )}
        </Button>
      );
    }
  }
});

function IntelligentUiRendererInner({
  document,
  scopeKey,
  surface = 'inline',
  streaming = false,
  hidePinAction = false,
  hideDocumentHeader = false,
  hideVoicePromptButtons,
  titleOverride,
  subtitleOverride,
  badgeOverride,
  onAction,
  className,
}: IntelligentUiRendererProps) {
  const { t } = useI18n();
  const baseId = useId();
  const suppressSendPrompt = hideVoicePromptButtons ?? surface === 'canvas';
  const [sentButtonKeys, setSentButtonKeys] = useState<Record<string, boolean>>({});
  const sentTimersRef = useRef<Map<string, number>>(new Map());
  const ctxHandlers = useIntelligentUiActions();
  const handlers: Hi0UiHostActionHandlers = useMemo(
    () => ({ ...ctxHandlers, ...onAction }),
    [ctxHandlers, onAction],
  );

  // Synchronously merge any new control defaults into the scope without clobbering user edits
  syncHi0UiScopeDefaults(scopeKey, document);

  const subscribe = useCallback(
    (listener: () => void) => subscribeHi0UiScope(scopeKey, listener),
    [scopeKey],
  );
  const getSnap = useCallback(() => getHi0UiScopeState(scopeKey), [scopeKey]);
  const state = useSyncExternalStore(subscribe, getSnap, getSnap);

  const setField = useCallback(
    (stateKey: string, value: Hi0UiStateValue) => {
      setHi0UiScopeValue(scopeKey, stateKey, value);
    },
    [scopeKey],
  );

  const [pinnedFeedback, setPinnedFeedback] = useState(false);
  const pinTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const timers = sentTimersRef.current;
    return () => {
      if (pinTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(pinTimerRef.current);
        pinTimerRef.current = null;
      }
      if (typeof window !== 'undefined') {
        for (const tid of timers.values()) {
          window.clearTimeout(tid);
        }
        timers.clear();
      }
    };
  }, []);

  const handlePinToDesktop = useCallback(() => {
    const snapDoc = snapshotHi0UiDocumentWithState(document, scopeKey);
    const widgetId = slugifyWidgetId(snapDoc.id ?? snapDoc.title);
    const targetSlot: DesktopWidgetSlot = snapDoc.slot ?? 'top-right';
    const desktopScope = `desktop:${widgetId}`;
    const currentValues = {
      ...collectDefaultHi0UiState(snapDoc),
      ...getHi0UiScopeState(scopeKey),
    };
    for (const [k, v] of Object.entries(currentValues)) {
      if (!k.startsWith('__')) {
        setHi0UiScopeValue(desktopScope, k, v);
      }
    }

    if (handlers.onPinToDesktop) {
      void handlers.onPinToDesktop(snapDoc, widgetId, targetSlot);
    } else {
      void patchDesktopCustomization({
        upsertWidget: {
          id: widgetId,
          kind: 'intelligent-ui',
          slot: targetSlot,
          tone: snapDoc.tone ?? 'auto',
          ...(snapDoc.title ? { title: snapDoc.title } : {}),
          ...(snapDoc.subtitle ? { subtitle: snapDoc.subtitle } : {}),
          ...(snapDoc.badge ? { badge: snapDoc.badge } : {}),
          ui: snapDoc,
        },
      });
    }

    setPinnedFeedback(true);
    if (typeof window !== 'undefined') {
      if (pinTimerRef.current !== null) {
        window.clearTimeout(pinTimerRef.current);
      }
      pinTimerRef.current = window.setTimeout(() => {
        pinTimerRef.current = null;
        setPinnedFeedback(false);
      }, 1800);
    }
  }, [document, handlers, scopeKey]);

  const handleActionButton = useCallback(
    (node: Hi0UiActionButtonNode, pathKey: string) => {
      switch (node.intent) {
        case 'send_prompt': {
          const text = interpolateHi0UiPrompt(
            node.prompt || node.label,
            state,
            node.includeState,
          );
          handlers.onSendPrompt?.(text);
          setSentButtonKeys((prev) => ({ ...prev, [pathKey]: true }));
          if (typeof window !== 'undefined') {
            const existing = sentTimersRef.current.get(pathKey);
            if (existing !== undefined) window.clearTimeout(existing);
            const tid = window.setTimeout(() => {
              sentTimersRef.current.delete(pathKey);
              setSentButtonKeys((prev) => {
                if (!prev[pathKey]) return prev;
                const next = { ...prev };
                delete next[pathKey];
                return next;
              });
            }, 1800);
            sentTimersRef.current.set(pathKey, tid);
          }
          break;
        }
        case 'launch_app': {
          if (node.appId) {
            handlers.onLaunchApp?.(node.appId);
          }
          break;
        }
        case 'open_outputs':
          handlers.onOpenOutputs?.();
          break;
        case 'open_wallpapers':
          handlers.onOpenWallpapers?.();
          break;
        case 'open_settings':
          handlers.onOpenSettings?.();
          break;
        case 'open_url': {
          if (!isValidHi0UiActionUrl(node.url)) return;
          if (handlers.onOpenUrl) {
            handlers.onOpenUrl(node.url);
          } else if (typeof window !== 'undefined') {
            window.open(node.url, '_blank', 'noopener,noreferrer');
          }
          break;
        }
      }
    },
    [handlers, state],
  );

  const resolvedTitle = titleOverride ?? document.title;
  const resolvedSubtitle = subtitleOverride ?? document.subtitle;
  const resolvedBadge = badgeOverride ?? document.badge;
  const showPinButton = surface === 'inline' && !hidePinAction;
  const hasHeader =
    !hideDocumentHeader &&
    Boolean(resolvedTitle || resolvedSubtitle || resolvedBadge || showPinButton || streaming);

  return (
    <section
      className={['hi0-iui', `hi0-iui--${surface}`, className].filter(Boolean).join(' ')}
      data-surface={surface}
      data-streaming={streaming ? 'true' : undefined}
      aria-label={resolvedTitle || 'Interactive UI'}
    >
      {hasHeader ? (
        <header className="hi0-iui__header">
          <div className="hi0-iui__header-copy">
            <div className="hi0-iui__header-title-row">
              {resolvedTitle ? (
                <strong className="hi0-iui__title">{resolvedTitle}</strong>
              ) : null}
              {resolvedBadge ? (
                <Badge size="sm" tone={mapBadgeTone(document.badgeTone)}>
                  {resolvedBadge}
                </Badge>
              ) : null}
              {streaming ? (
                <span className="hi0-iui__stream-pill">
                  <span className="hi0-iui__stream-dot" aria-hidden="true" />
                  <span>{t('managed.iui.streaming')}</span>
                </span>
              ) : null}
            </div>
            {resolvedSubtitle ? (
              <p className="hi0-iui__subtitle">{resolvedSubtitle}</p>
            ) : null}
          </div>

          {showPinButton ? (
            <div className="hi0-iui__header-actions">
              <Button
                variant="ghost"
                size="sm"
                data-action="pin-to-desktop"
                onClick={handlePinToDesktop}
                aria-label={pinnedFeedback ? t('managed.iui.pinned') : t('managed.iui.pinToDesktop')}
              >
                {pinnedFeedback ? (
                  <Check size={12} aria-hidden="true" />
                ) : (
                  <Pin size={12} aria-hidden="true" />
                )}
                <span>
                  {pinnedFeedback ? t('managed.iui.pinned') : t('managed.iui.pinToDesktop')}
                </span>
              </Button>
            </div>
          ) : null}
        </header>
      ) : null}

      <div className="hi0-iui__body">
        <MemoizedHi0UiNode
          node={document.root}
          pathKey="root"
          state={state}
          baseId={baseId}
          suppressSendPrompt={suppressSendPrompt}
          sentButtonKeys={sentButtonKeys}
          handlers={handlers}
          setField={setField}
          handleActionButton={handleActionButton}
          t={t}
        />
      </div>
    </section>
  );
}

export function IntelligentUiRenderer(props: IntelligentUiRendererProps) {
  const lastDocRef = useRef<Hi0UiDocument | null | undefined>(props.document);
  const docRevisionRef = useRef(0);
  if (lastDocRef.current !== props.document) {
    lastDocRef.current = props.document;
    docRevisionRef.current += 1;
  }
  const surfaceName = resolveIntelligentUiSurfaceName(props.document, props.titleOverride);
  const resetKey = `${props.scopeKey}:rev:${docRevisionRef.current}:s:${props.streaming ? 1 : 0}`;

  return (
    <SurfaceErrorBoundary
      surfaceName={surfaceName}
      resetKey={resetKey}
      fallback={props.fallback}
      presentation="inline"
    >
      <IntelligentUiRendererInner {...props} />
    </SurfaceErrorBoundary>
  );
}

const STREAMING_UI_THROTTLE_MS = 64;

export function IntelligentUiMarkdownBlock({
  rawCode,
  fenceClosed,
  blockKey,
  fallback,
  renderErrorFallback,
}: {
  rawCode: string;
  fenceClosed: boolean;
  blockKey: string;
  fallback: ReactNode;
  renderErrorFallback?: ReactNode;
}) {
  const { t } = useI18n();
  const [throttledCode, setThrottledCode] = useState(rawCode);
  const lastCompileAtRef = useRef<number>(rawCode.trim().length > 0 ? Date.now() : 0);
  const hasCompiledNonEmptyRef = useRef<boolean>(rawCode.trim().length > 0);
  const lastBlockKeyRef = useRef<string>(blockKey);
  const lastValidDocRef = useRef<Hi0UiDocument | null>(null);
  const compilerRef = useRef<StreamingHi0UiCompiler | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestRawCodeRef = useRef<string>(rawCode);
  latestRawCodeRef.current = rawCode;

  if (lastBlockKeyRef.current !== blockKey) {
    lastBlockKeyRef.current = blockKey;
    hasCompiledNonEmptyRef.current = rawCode.trim().length > 0;
    lastCompileAtRef.current = rawCode.trim().length > 0 ? Date.now() : 0;
    lastValidDocRef.current = null;
    compilerRef.current?.reset();
  }

  const isFirstNonEmpty = !hasCompiledNonEmptyRef.current && rawCode.trim().length > 0;
  const effectiveRawCode = fenceClosed || isFirstNonEmpty ? rawCode : throttledCode;

  useEffect(() => {
    if (fenceClosed) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (rawCode.trim().length > 0) {
        hasCompiledNonEmptyRef.current = true;
        lastCompileAtRef.current = Date.now();
      }
      setThrottledCode(rawCode);
      return;
    }

    if (!rawCode.trim()) {
      return;
    }

    if (!hasCompiledNonEmptyRef.current) {
      hasCompiledNonEmptyRef.current = true;
      lastCompileAtRef.current = Date.now();
      setThrottledCode(rawCode);
      return;
    }

    if (rawCode === throttledCode) {
      return;
    }

    const elapsed = Date.now() - lastCompileAtRef.current;
    if (elapsed >= STREAMING_UI_THROTTLE_MS) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      lastCompileAtRef.current = Date.now();
      setThrottledCode(rawCode);
      return;
    }

    if (timerRef.current === null) {
      const delay = Math.max(1, STREAMING_UI_THROTTLE_MS - elapsed);
      const timer = setTimeout(() => {
        timerRef.current = null;
        lastCompileAtRef.current = Date.now();
        setThrottledCode(latestRawCodeRef.current);
      }, delay);
      if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
        timer.unref();
      }
      timerRef.current = timer;
    }
  }, [rawCode, fenceClosed, throttledCode, blockKey]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      compilerRef.current?.reset();
      compilerRef.current = null;
    },
    [],
  );

  const compiled = useMemo(() => {
    if (!compilerRef.current) {
      compilerRef.current = createStreamingHi0UiCompiler();
    }
    const result = compilerRef.current.compile(effectiveRawCode, { fenceClosed });
    if (fenceClosed) {
      compilerRef.current.reset();
    }
    return result;
  }, [effectiveRawCode, fenceClosed]);

  if (compiled.ok && compiled.document) {
    lastValidDocRef.current = compiled.document;
  }

  const activeDocument =
    compiled.ok && compiled.document
      ? compiled.document
      : !fenceClosed
        ? lastValidDocRef.current
        : null;

  if (!activeDocument) {
    if (!fenceClosed) {
      return (
        <div className="hi0-iui hi0-iui--inline hi0-iui--skeleton" data-streaming="true">
          <div className="hi0-iui__header">
            <span className="hi0-iui__stream-pill">
              <span className="hi0-iui__stream-dot" aria-hidden="true" />
              <span>{t('managed.iui.streaming')}</span>
            </span>
          </div>
          <div className="hi0-iui__skeleton-bars" aria-hidden="true">
            <span className="hi0-iui__skeleton-bar hi0-iui__skeleton-bar--wide" />
            <span className="hi0-iui__skeleton-bar" />
          </div>
        </div>
      );
    }
    return <>{fallback}</>;
  }

  const scopeKey = resolveInlineHi0UiScopeKey(activeDocument, blockKey);

  return (
    <IntelligentUiRenderer
      document={activeDocument}
      scopeKey={scopeKey}
      surface="inline"
      streaming={compiled.ok && compiled.document ? compiled.streaming : true}
      fallback={renderErrorFallback}
    />
  );
}

export interface IntelligentUiDesktopWidgetProps {
  rawUi: unknown;
  widgetId: string;
  titleOverride?: string;
  subtitleOverride?: string;
  badgeOverride?: string;
  onAction?: Hi0UiHostActionHandlers;
}

export function IntelligentUiDesktopWidget({
  rawUi,
  widgetId,
  titleOverride,
  subtitleOverride,
  badgeOverride,
  onAction,
}: IntelligentUiDesktopWidgetProps) {
  const doc = useMemo(() => (rawUi ? normalizeHi0UiDocument(rawUi) : null), [rawUi]);
  if (!doc) return null;
  return (
    <IntelligentUiRenderer
      document={doc}
      scopeKey={`desktop:${widgetId}`}
      surface="desktop"
      hidePinAction
      titleOverride={titleOverride}
      subtitleOverride={subtitleOverride}
      badgeOverride={badgeOverride}
      onAction={onAction}
    />
  );
}

registerHi0UiRenderers({
  IntelligentUiRenderer,
  IntelligentUiMarkdownBlock,
  IntelligentUiDesktopWidget,
});

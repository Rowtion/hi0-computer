import { ArrowUpRight, Check, Pin, Search } from 'lucide-react';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from 'react';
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
  collectDefaultHi0UiState,
  compileStreamingHi0Ui,
  evaluateHi0UiExpression,
  formatHi0UiNumber,
  getHi0UiScopeState,
  interpolateHi0UiPrompt,
  isValidHi0UiActionUrl,
  resolveInlineHi0UiScopeKey,
  setHi0UiScopeValue,
  snapshotHi0UiDocumentWithState,
  subscribeHi0UiScope,
  syncHi0UiScopeDefaults,
  type Hi0UiActionButtonNode,
  type Hi0UiBarChartNode,
  type Hi0UiChecklistNode,
  type Hi0UiDocument,
  type Hi0UiGap,
  type Hi0UiMetricNode,
  type Hi0UiNode,
  type Hi0UiProgressNode,
  type Hi0UiSliderNode,
  type Hi0UiSparklineNode,
  type Hi0UiStateMap,
  type Hi0UiStateValue,
  type Hi0UiTableNode,
  type Hi0UiTabsNode,
  type Hi0UiTone,
} from './intelligent-ui-compiler';
import {
  patchDesktopCustomization,
  type DesktopWidgetSlot,
} from './useDesktopCustomization';

export interface Hi0UiHostActionHandlers {
  onSendPrompt?: (prompt: string) => void;
  onLaunchApp?: (appId: string) => void;
  onOpenOutputs?: () => void;
  onOpenWallpapers?: () => void;
  onOpenSettings?: () => void;
  onOpenUrl?: (url: string) => void;
  onHoverUrl?: (url: string | null) => void;
  onPinToDesktop?: (
    document: Hi0UiDocument,
    widgetId: string,
    slot: DesktopWidgetSlot,
  ) => Promise<unknown> | void;
}

const IntelligentUiActionContext = createContext<Hi0UiHostActionHandlers | null>(null);

export function IntelligentUiActionProvider({
  handlers,
  children,
}: {
  handlers: Hi0UiHostActionHandlers;
  children: ReactNode;
}) {
  return (
    <IntelligentUiActionContext.Provider value={handlers}>
      {children}
    </IntelligentUiActionContext.Provider>
  );
}

export function useIntelligentUiActions(): Hi0UiHostActionHandlers | null {
  return useContext(IntelligentUiActionContext);
}

export interface IntelligentUiRendererProps {
  document: Hi0UiDocument;
  scopeKey: string;
  surface?: 'inline' | 'desktop' | 'canvas';
  streaming?: boolean;
  hidePinAction?: boolean;
  hideDocumentHeader?: boolean;
  titleOverride?: string;
  subtitleOverride?: string;
  badgeOverride?: string;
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
    const svgW = 240;
    const svgH = 92;
    const barAreaH = 68;
    const count = Math.max(1, computed.length);
    const slotW = svgW / count;
    const barW = Math.max(10, Math.min(34, slotW * 0.62));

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
            const h = Math.max(3, ratio * barAreaH);
            const x = idx * slotW + (slotW - barW) / 2;
            const y = 4 + (barAreaH - h);
            return (
              <g key={`${idx}-${item.label}`} data-tone={item.tone ?? 'info'}>
                <rect
                  className="hi0-iui__barchart-vtrack"
                  x={x}
                  y={4}
                  width={barW}
                  height={barAreaH}
                  rx={4}
                />
                <rect
                  className="hi0-iui__barchart-vfill"
                  x={x}
                  y={y}
                  width={barW}
                  height={h}
                  rx={4}
                />
                <text
                  className="hi0-iui__barchart-vlabel"
                  x={idx * slotW + slotW / 2}
                  y={svgH - 4}
                  textAnchor="middle"
                >
                  {item.label.slice(0, 8)}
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
              data-tone={item.tone ?? 'info'}
            >
              <div className="hi0-iui__barchart-meta">
                <span className="hi0-iui__barchart-label">{item.label}</span>
                <span className="hi0-iui__barchart-val tabular-nums">{display}</span>
              </div>
              <svg
                className="hi0-iui__barchart-hbar"
                viewBox="0 0 200 7"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <rect className="hi0-iui__barchart-htrack" x={0} y={0} width={200} height={7} rx={3.5} />
                <rect
                  className="hi0-iui__barchart-hfill"
                  x={0}
                  y={0}
                  width={Math.max(3, (pct / 100) * 200)}
                  height={7}
                  rx={3.5}
                />
              </svg>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function IntelligentUiRenderer({
  document,
  scopeKey,
  surface = 'inline',
  streaming = false,
  hidePinAction = false,
  hideDocumentHeader = false,
  titleOverride,
  subtitleOverride,
  badgeOverride,
  onAction,
  className,
}: IntelligentUiRendererProps) {
  const { t } = useI18n();
  const baseId = useId();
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
    return () => {
      if (pinTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(pinTimerRef.current);
        pinTimerRef.current = null;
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
    (node: Hi0UiActionButtonNode) => {
      switch (node.intent) {
        case 'send_prompt': {
          const text = interpolateHi0UiPrompt(
            node.prompt || node.label,
            state,
            node.includeState,
          );
          handlers.onSendPrompt?.(text);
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

  const renderMetric = (node: Hi0UiMetricNode, key: string): ReactNode => {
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

    let deltaLabel = node.delta;
    let resolvedTone: Hi0UiTone | undefined = node.tone;
    if (node.deltaExpression) {
      const deltaNum = evaluateHi0UiExpression(node.deltaExpression, state);
      if (deltaNum !== null) {
        const sign = deltaNum > 0 ? '+' : '';
        deltaLabel = `${sign}${formatHi0UiNumber(deltaNum, { decimals: 1 })}%`;
        if (!resolvedTone) {
          resolvedTone = deltaNum > 0 ? 'success' : deltaNum < 0 ? 'danger' : 'neutral';
        }
      }
    }

    return (
      <div key={key} className="hi0-iui__metric" data-tone={resolvedTone}>
        <div className="hi0-iui__metric-label">{node.label}</div>
        <div className="hi0-iui__metric-main">
          <span className="hi0-iui__metric-value tabular-nums">
            {displayValue}
            {node.unit ? <span className="hi0-iui__metric-unit">{node.unit}</span> : null}
          </span>
          {deltaLabel ? (
            <Badge size="sm" tone={mapBadgeTone(resolvedTone)}>
              {deltaLabel}
            </Badge>
          ) : null}
        </div>
      </div>
    );
  };

  const renderProgress = (node: Hi0UiProgressNode, key: string): ReactNode => {
    const rawVal = node.expression
      ? (evaluateHi0UiExpression(node.expression, state) ?? node.value ?? 0)
      : (node.value ?? 0);
    const max = node.max && node.max > 0 ? node.max : 100;
    const pct = Math.max(0, Math.min(100, (rawVal / max) * 100));
    const display = node.unit
      ? `${formatHi0UiNumber(rawVal)} ${node.unit}`
      : max === 100
        ? `${formatHi0UiNumber(pct, { decimals: 0 })}%`
        : `${formatHi0UiNumber(rawVal)} / ${formatHi0UiNumber(max)}`;

    return (
      <div key={key} className="hi0-iui__progress" data-tone={node.tone ?? 'info'}>
        <div className="hi0-iui__progress-head">
          {node.label ? <span className="hi0-iui__label">{node.label}</span> : <span />}
          <span className="hi0-iui__progress-val tabular-nums">{display}</span>
        </div>
        <div
          className="hi0-iui__progress-track"
          role="progressbar"
          aria-valuenow={Math.round(rawVal)}
          aria-valuemin={0}
          aria-valuemax={max}
          aria-label={node.label || 'Progress'}
        >
          <div className="hi0-iui__progress-fill" style={{ width: `${pct}%` }} />
        </div>
      </div>
    );
  };

  const renderSlider = (node: Hi0UiSliderNode, key: string): ReactNode => {
    const rawCurrent = state[node.stateKey];
    const currentNum =
      typeof rawCurrent === 'number' && Number.isFinite(rawCurrent)
        ? Math.min(node.max, Math.max(node.min, rawCurrent))
        : (node.defaultValue ?? node.min);
    const step = node.step ?? (node.max - node.min <= 10 ? 0.1 : 1);
    const pct = Math.max(0, Math.min(100, ((currentNum - node.min) / (node.max - node.min)) * 100));
    const inputId = `${baseId}-slider-${node.stateKey}`;

    return (
      <div key={key} className="hi0-iui__control hi0-iui__slider">
        <div className="hi0-iui__slider-head">
          <label htmlFor={inputId} className="hi0-iui__label">
            {node.label}
          </label>
          <span className="hi0-iui__slider-readout tabular-nums">
            {formatHi0UiNumber(currentNum)}
            {node.unit ? ` ${node.unit}` : ''}
          </span>
        </div>
        <input
          id={inputId}
          type="range"
          className="hi0-iui__slider-input"
          min={node.min}
          max={node.max}
          step={step}
          value={currentNum}
          title={t('managed.iui.resetSliderHint')}
          style={{ '--hi0-iui-pct': `${pct}%` } as CSSProperties}
          onChange={(ev) => setField(node.stateKey, Number(ev.target.value))}
          onDoubleClick={() => setField(node.stateKey, node.defaultValue ?? node.min)}
        />
      </div>
    );
  };

  const renderChecklist = (node: Hi0UiChecklistNode, key: string): ReactNode => {
    const rawChecked = state[node.stateKey];
    const checkedList: string[] = Array.isArray(rawChecked)
      ? rawChecked.filter((x): x is string => typeof x === 'string')
      : node.items.filter((it) => it.defaultChecked).map((it) => it.id);
    const checkedSet = new Set(checkedList);
    const checkedCount = node.items.reduce(
      (acc, it) => acc + (checkedSet.has(it.id) ? 1 : 0),
      0,
    );

    const toggleItem = (itemId: string) => {
      const next = checkedSet.has(itemId)
        ? checkedList.filter((x) => x !== itemId)
        : [...checkedList, itemId];
      setField(node.stateKey, next);
    };

    return (
      <div key={key} className="hi0-iui__checklist" role="group" aria-label={node.label}>
        {node.label ? (
          <div className="hi0-iui__checklist-head">
            <span className="hi0-iui__section-title">{node.label}</span>
            <span className="hi0-iui__checklist-count tabular-nums">
              {checkedCount}/{node.items.length}
            </span>
          </div>
        ) : null}
        <ul className="hi0-iui__checklist-list">
          {node.items.map((it) => {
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

  const renderTabs = (node: Hi0UiTabsNode, pathKey: string): ReactNode => {
    const stateKey = node.stateKey ?? `__tabs_${node.id ?? pathKey}`;
    const rawActive = state[stateKey];
    const activeTabId =
      typeof rawActive === 'string' && node.tabs.some((tab) => tab.id === rawActive)
        ? rawActive
        : (node.defaultTab && node.tabs.some((tab) => tab.id === node.defaultTab)
            ? node.defaultTab
            : node.tabs[0]?.id);
    const activeTab = node.tabs.find((tab) => tab.id === activeTabId) ?? node.tabs[0];

    return (
      <div key={pathKey} className="hi0-iui__tabs">
        <SegmentedControl
          options={node.tabs.map((tab) => ({
            value: tab.id,
            label: tab.badge ? `${tab.label} · ${tab.badge}` : tab.label,
          }))}
          value={activeTab?.id ?? ''}
          onValueChange={(nextId) => setField(stateKey, nextId)}
        />
        {activeTab ? (
          <div className="hi0-iui__tab-panel">
            {activeTab.children.map((child, idx) =>
              renderNode(child, `${pathKey}.tab-${activeTab.id}.${idx}`),
            )}
          </div>
        ) : null}
      </div>
    );
  };

  const renderTable = (node: Hi0UiTableNode, pathKey: string): ReactNode => {
    const filterKey = node.stateKey ?? `__table_${node.id ?? pathKey}`;
    const query = typeof state[filterKey] === 'string' ? (state[filterKey] as string) : '';
    const qLower = query.trim().toLowerCase();

    const filteredRows = qLower
      ? node.rows.filter((row) =>
          node.columns.some((col) =>
            String(row[col.key] ?? '')
              .toLowerCase()
              .includes(qLower),
          ),
        )
      : node.rows;

    const showFilter = Boolean(node.filterable) && (node.rows.length >= 7 || query.length > 0);

    return (
      <div key={pathKey} className="hi0-iui__table-block">
        {showFilter ? (
          <div className="hi0-iui__table-filter">
            <Search size={13} className="hi0-iui__table-filter-icon" aria-hidden="true" />
            <Input
              label={node.filterPlaceholder || t('managed.iui.filterPlaceholder')}
              hideLabel
              type="search"
              className="hi0-iui__table-filter-input"
              placeholder={node.filterPlaceholder || t('managed.iui.filterPlaceholder')}
              value={query}
              onChange={(ev) => setField(filterKey, ev.target.value)}
            />
          </div>
        ) : null}
        <div className="hi0-iui__table-wrap">
          <table className="hi0-iui__table">
            <thead>
              <tr>
                {node.columns.map((col) => (
                  <th
                    key={col.key}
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
                  <td colSpan={node.columns.length} className="hi0-iui__table-empty">
                    {t('managed.iui.noMatchingRows')}
                  </td>
                </tr>
              ) : (
                filteredRows.map((row, rIdx) => {
                  const rowSourceUrl =
                    typeof row.__sourceUrl === 'string' && isValidHi0UiActionUrl(row.__sourceUrl)
                      ? row.__sourceUrl
                      : null;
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
                          ? () => {
                              handlers.onHoverUrl?.(null);
                              if (handlers.onOpenUrl) {
                                handlers.onOpenUrl(rowSourceUrl);
                              } else if (typeof window !== 'undefined') {
                                window.open(rowSourceUrl, '_blank', 'noopener,noreferrer');
                              }
                            }
                          : undefined
                      }
                    >
                      {node.columns.map((col) => {
                        const rawCell = row[col.key];
                        const isNumeric = col.numeric || typeof rawCell === 'number';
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
                            {text}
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

  const renderNode = (node: Hi0UiNode, pathKey: string): ReactNode => {
    switch (node.type) {
      case 'card': {
        const cardSourceUrl =
          node.sourceUrl && isValidHi0UiActionUrl(node.sourceUrl) ? node.sourceUrl : null;
        let cardSourceHost = '';
        if (cardSourceUrl) {
          try {
            cardSourceHost = new URL(cardSourceUrl).hostname.replace(/^www\./, '');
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
              {node.children.map((child, idx) => renderNode(child, `${pathKey}.${idx}`))}
            </div>
          </div>
        );
      }

      case 'stack':
        return (
          <div
            key={pathKey}
            className="hi0-iui__stack"
            style={{ gap: `${resolveGapPx(node.gap, 10)}px` }}
          >
            {node.children.map((child, idx) => renderNode(child, `${pathKey}.${idx}`))}
          </div>
        );

      case 'row':
        return (
          <div
            key={pathKey}
            className="hi0-iui__row"
            data-align={node.align ?? 'center'}
            data-wrap={node.wrap !== false ? 'true' : undefined}
            style={{ gap: `${resolveGapPx(node.gap, 8)}px` }}
          >
            {node.children.map((child, idx) => renderNode(child, `${pathKey}.${idx}`))}
          </div>
        );

      case 'grid':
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
            {node.children.map((child, idx) => renderNode(child, `${pathKey}.${idx}`))}
          </div>
        );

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
        return (
          <pre key={pathKey} className="hi0-iui__code">
            <code>{renderHighlightedCode(node.code, parseCodeLanguage(node.language))}</code>
          </pre>
        );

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
        const hoverUrl =
          node.intent === 'open_url' && isValidHi0UiActionUrl(node.url) ? node.url : null;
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
              handleActionButton(node);
            }}
          >
            {node.label}
          </Button>
        );
      }
    }
  };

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

      <div className="hi0-iui__body">{renderNode(document.root, 'root')}</div>
    </section>
  );
}

export function IntelligentUiMarkdownBlock({
  rawCode,
  fenceClosed,
  blockKey,
  fallback,
}: {
  rawCode: string;
  fenceClosed: boolean;
  blockKey: string;
  fallback: ReactNode;
}) {
  const { t } = useI18n();
  const compiled = useMemo(
    () => compileStreamingHi0Ui(rawCode, { fenceClosed }),
    [rawCode, fenceClosed],
  );

  if (!compiled.ok || !compiled.document) {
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

  const scopeKey = resolveInlineHi0UiScopeKey(compiled.document, blockKey);

  return (
    <IntelligentUiRenderer
      document={compiled.document}
      scopeKey={scopeKey}
      surface="inline"
      streaming={compiled.streaming}
    />
  );
}

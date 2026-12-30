/**
 * Browser-side Preserved Interactive State Store and Card Layout Helpers for Hi0 Intelligent UI (`hi0-ui`).
 *
 * Re-exports the canonical Intelligent UI compiler, normalizer, streaming JSON auto-closer,
 * and safe AST expression evaluator from `@hi0/protocol/intelligent-ui`.
 */

import {
  cleanStateKey,
  createStreamingHi0UiCompiler,
  type Hi0UiDocument,
  type Hi0UiNode,
  type Hi0UiStateMap,
  type Hi0UiStateValue,
} from '@hi0/protocol/intelligent-ui';
import { registerHi0UiCompiler } from './hi0-ui-compiler-registry';

export * from '@hi0/protocol/intelligent-ui';

// ── Preserved Interactive State Runtime (Zero State Wipe Across Streaming) ───

interface CachedSubtreeDefaults {
  pathKey: string;
  usesPathKey: boolean;
  entries: ReadonlyArray<readonly [string, Hi0UiStateValue]>;
}

const EMPTY_DEFAULTS_ENTRIES: ReadonlyArray<readonly [string, Hi0UiStateValue]> = [];
const nodeDefaultsCache = new WeakMap<Hi0UiNode, CachedSubtreeDefaults>();

function collectSubtreeDefaults(node: Hi0UiNode, pathKey: string): CachedSubtreeDefaults {
  const cached = nodeDefaultsCache.get(node);
  if (cached !== undefined && (!cached.usesPathKey || cached.pathKey === pathKey)) {
    return cached;
  }

  let usesPathKey = false;
  let entries: Array<readonly [string, Hi0UiStateValue]> | null = null;
  let seenKeys: Set<string> | null = null;

  const addEntry = (key: string, value: Hi0UiStateValue): void => {
    if (seenKeys === null) {
      seenKeys = new Set<string>();
      entries = [];
    }
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    entries!.push([key, value]);
  };

  const mergeChild = (child: Hi0UiNode, childPathKey: string): void => {
    const sub = collectSubtreeDefaults(child, childPathKey);
    if (sub.usesPathKey) usesPathKey = true;
    for (let i = 0; i < sub.entries.length; i += 1) {
      const pair = sub.entries[i]!;
      addEntry(pair[0], pair[1]);
    }
  };

  switch (node.type) {
    case 'card':
    case 'stack':
    case 'row':
    case 'grid':
      for (let idx = 0; idx < node.children.length; idx += 1) {
        mergeChild(node.children[idx]!, `${pathKey}.${idx}`);
      }
      break;
    case 'tabs': {
      if (!node.stateKey && !node.id) {
        usesPathKey = true;
      }
      const key = node.stateKey ?? `__tabs_${node.id ?? pathKey}`;
      addEntry(
        key,
        node.defaultTab && node.tabs.some((t) => t.id === node.defaultTab)
          ? node.defaultTab
          : (node.tabs[0]?.id ?? ''),
      );
      for (let idx = 0; idx < node.tabs.length; idx += 1) {
        const tab = node.tabs[idx]!;
        for (let cIdx = 0; cIdx < tab.children.length; cIdx += 1) {
          mergeChild(tab.children[cIdx]!, `${pathKey}.t${idx}.${cIdx}`);
        }
      }
      break;
    }
    case 'slider':
      addEntry(node.stateKey, node.defaultValue ?? node.min);
      break;
    case 'toggle':
      addEntry(node.stateKey, node.defaultValue ?? false);
      break;
    case 'segmented': {
      const validDef =
        node.defaultValue && node.options.some((o) => o.value === node.defaultValue)
          ? node.defaultValue
          : node.options[0]?.value;
      if (validDef !== undefined) addEntry(node.stateKey, validDef);
      break;
    }
    case 'select': {
      const validDef =
        node.defaultValue && node.options.some((o) => o.value === node.defaultValue)
          ? node.defaultValue
          : node.options[0]?.value;
      if (validDef !== undefined) addEntry(node.stateKey, validDef);
      break;
    }
    case 'checklist':
      addEntry(
        node.stateKey,
        node.items.filter((it) => it.defaultChecked === true).map((it) => it.id),
      );
      break;
    case 'table':
      if (node.filterable) {
        if (!node.stateKey && !node.id) {
          usesPathKey = true;
        }
        const key = node.stateKey ?? `__table_${node.id ?? pathKey}`;
        addEntry(key, '');
      }
      break;
    default:
      break;
  }

  const result: CachedSubtreeDefaults = {
    pathKey,
    usesPathKey,
    entries: entries ?? EMPTY_DEFAULTS_ENTRIES,
  };
  nodeDefaultsCache.set(node, result);
  return result;
}

export function collectDefaultHi0UiState(document: Hi0UiDocument): Hi0UiStateMap {
  const defaults: Hi0UiStateMap = {};
  if (document.initialState) {
    for (const [k, v] of Object.entries(document.initialState)) {
      defaults[k] = Array.isArray(v) ? [...v] : v;
    }
  }

  const subtree = collectSubtreeDefaults(document.root, 'root');
  for (let i = 0; i < subtree.entries.length; i += 1) {
    const [k, v] = subtree.entries[i]!;
    if (defaults[k] === undefined) {
      defaults[k] = Array.isArray(v) ? [...v] : v;
    }
  }
  return defaults;
}

interface ScopedUiStateRecord {
  values: Hi0UiStateMap;
  touchedKeys: Set<string>;
  listeners: Set<() => void>;
  lastSyncedDocument: Hi0UiDocument | null;
}

const MAX_STATE_SCOPES = 256;
const stateScopes = new Map<string, ScopedUiStateRecord>();

function getOrCreateScope(scopeKey: string): ScopedUiStateRecord {
  let rec = stateScopes.get(scopeKey);
  if (!rec) {
    if (stateScopes.size >= MAX_STATE_SCOPES) {
      const oldestKey = stateScopes.keys().next().value;
      if (oldestKey !== undefined) stateScopes.delete(oldestKey);
    }
    rec = {
      values: {},
      touchedKeys: new Set(),
      listeners: new Set(),
      lastSyncedDocument: null,
    };
    stateScopes.set(scopeKey, rec);
  }
  return rec;
}

export function resolveInlineHi0UiScopeKey(
  document: Hi0UiDocument | null,
  fallbackBlockKey: string,
): string {
  if (document?.id) {
    return `inline:id:${document.id}`;
  }
  if (document?.title) {
    return `inline:title:${document.title.toLowerCase().replace(/\s+/g, '-')}`;
  }
  return `inline:block:${fallbackBlockKey}`;
}

/**
 * Merges newly streamed control defaults into `scopeKey` WITHOUT ever overwriting
 * keys that the user has interacted with (`touchedKeys`).
 */
export function syncHi0UiScopeDefaults(
  scopeKey: string,
  document: Hi0UiDocument,
): Hi0UiStateMap {
  const rec = getOrCreateScope(scopeKey);
  if (rec.lastSyncedDocument === document) {
    return rec.values;
  }
  const incoming = collectDefaultHi0UiState(document);
  let changed = false;
  const nextValues: Hi0UiStateMap = { ...rec.values };

  for (const [k, v] of Object.entries(incoming)) {
    if (rec.touchedKeys.has(k)) {
      continue;
    }
    const prev = nextValues[k];
    const isSame =
      Array.isArray(prev) && Array.isArray(v)
        ? prev.length === v.length && prev.every((item, idx) => item === v[idx])
        : prev === v;
    if (!isSame) {
      nextValues[k] = v;
      changed = true;
    }
  }

  if (changed) {
    rec.values = nextValues;
  }
  rec.lastSyncedDocument = document;
  return rec.values;
}

export function getHi0UiScopeState(scopeKey: string): Hi0UiStateMap {
  return getOrCreateScope(scopeKey).values;
}

export function setHi0UiScopeValue(
  scopeKey: string,
  stateKey: string,
  value: Hi0UiStateValue,
): Hi0UiStateMap {
  const safeKey = cleanStateKey(stateKey) ?? (stateKey.startsWith('__') ? stateKey : null);
  const rec = getOrCreateScope(scopeKey);
  if (!safeKey) return rec.values;
  rec.touchedKeys.add(safeKey);
  rec.values = {
    ...rec.values,
    [safeKey]: Array.isArray(value) ? [...value] : value,
  };
  for (const fn of rec.listeners) fn();
  return rec.values;
}

export function subscribeHi0UiScope(scopeKey: string, listener: () => void): () => void {
  const rec = getOrCreateScope(scopeKey);
  rec.listeners.add(listener);
  return () => {
    rec.listeners.delete(listener);
  };
}

export function snapshotHi0UiDocumentWithState(
  document: Hi0UiDocument,
  scopeKey: string,
): Hi0UiDocument {
  const merged = {
    ...collectDefaultHi0UiState(document),
    ...getHi0UiScopeState(scopeKey),
  };
  const persistedInitial: Record<string, number | boolean | string | string[]> = {};
  for (const [k, v] of Object.entries(merged)) {
    if (k.startsWith('__')) continue;
    const safeKey = cleanStateKey(k);
    if (!safeKey) continue;
    persistedInitial[safeKey] = Array.isArray(v) ? [...v] : (v as number | boolean | string);
  }
  return {
    ...document,
    ...(Object.keys(persistedInitial).length > 0 ? { initialState: persistedInitial } : {}),
  };
}

export function interpolateHi0UiPrompt(
  promptTemplate: string,
  state: Hi0UiStateMap,
  includeState = false,
): string {
  const replaced = promptTemplate.replace(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_-]*)\s*\}\}/g, (_m, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(state, key)) return '';
    const v = state[key];
    return Array.isArray(v) ? v.join(', ') : String(v);
  });

  if (!includeState) return replaced;

  const publicEntries = Object.entries(state).filter(([k]) => !k.startsWith('__'));
  if (publicEntries.length === 0) return replaced;
  const summary = publicEntries
    .map(([k, v]) => `${k}=${Array.isArray(v) ? `[${v.join(', ')}]` : String(v)}`)
    .join(', ');
  return `${replaced} (${summary})`;
}

export type Hi0UiCardSize = 'compact' | 'editorial' | 'wide';

/**
 * Classifies a `Hi0UiDocument` into intrinsic Apple Editorial proportions so a crisp weather
 * widget or quick snapshot floats naturally at ~480px wide instead of stretching into a giant
 * 1280px empty billboard, while rich tables, tabbed briefs, and multi-column spreads expand wide.
 */
export function classifyHi0UiDocumentSize(
  doc: Hi0UiDocument | null | undefined,
): Hi0UiCardSize {
  if (!doc?.root) return 'editorial';
  let hasWidePrimitive = false;
  let hasWeightedSpread = false;
  let hasMultiColCards = false;
  let chartOrTimelineCount = 0;
  let maxGridCols = 1;
  let cardCount = 0;
  let topBlocks = 0;

  const visit = (node: Hi0UiNode, depth: number) => {
    if (depth <= 1 && node.type !== 'stack' && node.type !== 'divider') {
      topBlocks += 1;
    }
    switch (node.type) {
      case 'table':
      case 'tabs':
      case 'code':
        hasWidePrimitive = true;
        break;
      case 'bar-chart':
      case 'donut':
      case 'sparkline':
      case 'timeline':
        chartOrTimelineCount += 1;
        break;
      case 'card':
        cardCount += 1;
        for (const child of node.children) visit(child, depth + 1);
        break;
      case 'row': {
        const weighted = node.children.some(
          (c) => typeof c.weight === 'number' && Number.isFinite(c.weight) && c.weight > 0,
        );
        const complexCount = node.children.filter(
          (c) =>
            c.type === 'card' ||
            c.type === 'bar-chart' ||
            c.type === 'donut' ||
            c.type === 'range-list' ||
            c.type === 'list' ||
            c.type === 'timeline' ||
            c.type === 'table',
        ).length;
        if (weighted || complexCount >= 2) {
          hasWeightedSpread = true;
        }
        for (const child of node.children) visit(child, depth + 1);
        break;
      }
      case 'grid': {
        const cols = node.columns ?? 2;
        if (cols > maxGridCols) maxGridCols = cols;
        const cardChildren = node.children.filter((c) => c.type === 'card').length;
        if (cols >= 2 && cardChildren >= 2) {
          hasMultiColCards = true;
        }
        for (const child of node.children) visit(child, depth + 1);
        break;
      }
      case 'stack':
        for (const child of node.children) visit(child, depth + 1);
        break;
      default:
        break;
    }
  };

  visit(doc.root, 0);

  if (hasWidePrimitive || hasWeightedSpread || (maxGridCols >= 3 && chartOrTimelineCount >= 1)) {
    return 'wide';
  }
  if (!hasMultiColCards && cardCount <= 1 && chartOrTimelineCount <= 1 && topBlocks <= 6) {
    return 'compact';
  }
  return 'editorial';
}

export function resetHi0UiStateStoreForTest(): void {
  stateScopes.clear();
}

registerHi0UiCompiler({
  createStreamingHi0UiCompiler,
  resolveInlineHi0UiScopeKey,
});

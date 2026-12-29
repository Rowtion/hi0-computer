import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  formatBodyScreenTransform,
  formatCardScreenTransform,
  seedSpatialCardEnterTransitions,
  type SpatialCanvasCamera,
  type SpatialFrameSnapshot,
  type SpatialWindowPlacement,
} from '../src/components/spatial-browser-canvas';

type DomOp =
  | { kind: 'querySelectorAll'; selector: string }
  | { kind: 'write'; target: string; prop: 'transition' | 'transform'; value: string }
  | { kind: 'readOffsetWidth'; target: string };

function makePlacement(tabId: string, index: number, x: number, y = 40): SpatialWindowPlacement {
  const headerHeight = 44;
  return {
    tabId,
    index,
    row: 0,
    col: index,
    x,
    y,
    width: 1280,
    height: 800 + headerHeight,
    headerHeight,
    bodyY: y + headerHeight,
    bodyWidth: 1280,
    bodyHeight: 800,
    cardScale: 1,
  };
}

function createMockElement(name: string, ops: DomOp[], spatialCardId?: string) {
  let transitionValue = '';
  let transformValue = '';

  const el = {
    dataset: spatialCardId !== undefined ? { spatialCardId } : {},
    style: {
      get transition() {
        return transitionValue;
      },
      set transition(value: string) {
        transitionValue = value;
        ops.push({ kind: 'write', target: name, prop: 'transition', value });
      },
      get transform() {
        return transformValue;
      },
      set transform(value: string) {
        transformValue = value;
        ops.push({ kind: 'write', target: name, prop: 'transform', value });
      },
    },
    get offsetWidth() {
      ops.push({ kind: 'readOffsetWidth', target: name });
      return 1280;
    },
  };

  return el;
}

function createMockWorld(
  cards: ReturnType<typeof createMockElement>[],
  ops: DomOp[],
) {
  return {
    querySelectorAll(selector: string) {
      ops.push({ kind: 'querySelectorAll', selector });
      return cards;
    },
  };
}

test('multi-card mount with activeTab change batches into 1 DOM scan, 1 layout flush, and strict write-read-write ordering', () => {
  const ops: DomOp[] = [];
  const prevCamera: SpatialCanvasCamera = { translateX: 0, translateY: 0, scale: 1 };
  const activeCamera: SpatialCanvasCamera = { translateX: -640, translateY: 20, scale: 0.8 };

  const existingCard = makePlacement('tab-existing', 0, 0);
  const newCards = [
    makePlacement('tab-new-1', 1, 1304),
    makePlacement('tab-new-2', 2, 2608),
    makePlacement('wayland:term-1', 3, 3912),
    makePlacement('deliverable:out-1', 4, 5216),
    makePlacement('__hi0_task__:active', 5, 6520),
  ];
  const allCards = [existingCard, ...newCards];

  const cardEls = allCards.map((c) => createMockElement(c.tabId, ops, c.tabId));
  const slotEl = createMockElement('slot', ops);
  const worldEl = createMockWorld(cardEls, ops);

  const prev: SpatialFrameSnapshot = {
    camera: prevCamera,
    cardsById: new Map([[existingCard.tabId, existingCard]]),
    activeTabId: existingCard.tabId,
  };

  const activeSpatialCard = newCards[0]!;
  const applied = seedSpatialCardEnterTransitions({
    worldEl,
    slotEl,
    prev,
    cards: allCards,
    activeCamera,
    activeTabId: activeSpatialCard.tabId,
    activeSpatialCard,
    skipSlotTransition: false,
  });

  // 5 new cards + 1 active viewport slot = 6 transitioned elements
  assert.equal(applied, newCards.length + 1);

  const queryCalls = ops.filter((op) => op.kind === 'querySelectorAll');
  const reflowCalls = ops.filter((op) => op.kind === 'readOffsetWidth');

  // Speedup benchmark invariants: K -> 1 DOM queries, K + 1 -> 1 forced reflows
  assert.equal(queryCalls.length, 1, 'expected exactly 1 querySelectorAll call regardless of K new cards');
  assert.equal(queryCalls[0]!.selector, '[data-spatial-card-id]');
  assert.equal(reflowCalls.length, 1, 'expected exactly 1 synchronous offsetWidth reflow across all K cards + slot');

  // Verify strict write-read-write ordering:
  // 1) querySelectorAll once
  // 2) all enter-phase writes (transition='none', transform=enterTransform)
  // 3) single offsetWidth read
  // 4) all target-phase writes (transition='', transform=targetTransform)
  const reflowIndex = ops.findIndex((op) => op.kind === 'readOffsetWidth');
  assert.ok(reflowIndex > 0);
  const beforeReflow = ops.slice(1, reflowIndex);
  const afterReflow = ops.slice(reflowIndex + 1);

  assert.equal(beforeReflow.length, (newCards.length + 1) * 2);
  assert.equal(afterReflow.length, (newCards.length + 1) * 2);
  assert.ok(beforeReflow.every((op) => op.kind === 'write'));
  assert.ok(afterReflow.every((op) => op.kind === 'write'));

  // Verify exact final styles and enter/target transforms for every new card and slot
  for (let i = 0; i < newCards.length; i += 1) {
    const card = newCards[i]!;
    const enterTransform = formatCardScreenTransform(card, prevCamera);
    const targetTransform = formatCardScreenTransform(card, activeCamera);

    assert.deepEqual(beforeReflow[i * 2], {
      kind: 'write',
      target: card.tabId,
      prop: 'transition',
      value: 'none',
    });
    assert.deepEqual(beforeReflow[i * 2 + 1], {
      kind: 'write',
      target: card.tabId,
      prop: 'transform',
      value: enterTransform,
    });
    assert.deepEqual(afterReflow[i * 2], {
      kind: 'write',
      target: card.tabId,
      prop: 'transition',
      value: '',
    });
    assert.deepEqual(afterReflow[i * 2 + 1], {
      kind: 'write',
      target: card.tabId,
      prop: 'transform',
      value: targetTransform,
    });
  }

  const slotIdx = newCards.length * 2;
  assert.deepEqual(beforeReflow[slotIdx], {
    kind: 'write',
    target: 'slot',
    prop: 'transition',
    value: 'none',
  });
  assert.deepEqual(beforeReflow[slotIdx + 1], {
    kind: 'write',
    target: 'slot',
    prop: 'transform',
    value: formatBodyScreenTransform(activeSpatialCard, prevCamera),
  });
  assert.deepEqual(afterReflow[slotIdx], {
    kind: 'write',
    target: 'slot',
    prop: 'transition',
    value: '',
  });
  assert.deepEqual(afterReflow[slotIdx + 1], {
    kind: 'write',
    target: 'slot',
    prop: 'transform',
    value: formatBodyScreenTransform(activeSpatialCard, activeCamera),
  });
});

test('skips querySelectorAll completely when no new cards mount even if activeTab changes', () => {
  const ops: DomOp[] = [];
  const prevCamera: SpatialCanvasCamera = { translateX: 0, translateY: 0, scale: 1 };
  const activeCamera: SpatialCanvasCamera = { translateX: -1304, translateY: 0, scale: 1 };

  const tabA = makePlacement('tab-a', 0, 0);
  const tabB = makePlacement('tab-b', 1, 1304);
  const worldEl = createMockWorld(
    [createMockElement('tab-a', ops, 'tab-a'), createMockElement('tab-b', ops, 'tab-b')],
    ops,
  );
  const slotEl = createMockElement('slot', ops);

  const prev: SpatialFrameSnapshot = {
    camera: prevCamera,
    cardsById: new Map([
      [tabA.tabId, tabA],
      [tabB.tabId, tabB],
    ]),
    activeTabId: tabA.tabId,
  };

  const applied = seedSpatialCardEnterTransitions({
    worldEl,
    slotEl,
    prev,
    cards: [tabA, tabB],
    activeCamera,
    activeTabId: tabB.tabId,
    activeSpatialCard: tabB,
    skipSlotTransition: false,
  });

  assert.equal(applied, 1);
  assert.equal(ops.filter((op) => op.kind === 'querySelectorAll').length, 0);
  assert.equal(ops.filter((op) => op.kind === 'readOffsetWidth').length, 1);
  assert.equal(slotEl.style.transition, '');
  assert.equal(slotEl.style.transform, formatBodyScreenTransform(tabB, activeCamera));
});

test('skips offsetWidth completely when no transforms change or newly mounted cards are absent from DOM', () => {
  const ops: DomOp[] = [];
  const camera: SpatialCanvasCamera = { translateX: 120, translateY: 40, scale: 0.75 };
  const existing = makePlacement('tab-1', 0, 0);
  const added = makePlacement('tab-2', 1, 1304);

  const worldEl = createMockWorld([createMockElement('tab-2', ops, 'tab-2')], ops);
  const slotEl = createMockElement('slot', ops);
  const prev: SpatialFrameSnapshot = {
    camera,
    cardsById: new Map([[existing.tabId, existing]]),
    activeTabId: existing.tabId,
  };

  // Identical camera => enterTransform === targetTransform for both card and slot
  const appliedSameCamera = seedSpatialCardEnterTransitions({
    worldEl,
    slotEl,
    prev,
    cards: [existing, added],
    activeCamera: camera,
    activeTabId: added.tabId,
    activeSpatialCard: added,
    skipSlotTransition: false,
  });

  assert.equal(appliedSameCamera, 0);
  assert.equal(ops.filter((op) => op.kind === 'querySelectorAll').length, 1);
  assert.equal(ops.filter((op) => op.kind === 'readOffsetWidth').length, 0);
  assert.equal(ops.filter((op) => op.kind === 'write').length, 0);

  // Cards not yet present in DOM => zero writes and zero reflows
  ops.length = 0;
  const emptyWorld = createMockWorld([], ops);
  const appliedMissingDom = seedSpatialCardEnterTransitions({
    worldEl: emptyWorld,
    slotEl,
    prev,
    cards: [existing, added],
    activeCamera: { translateX: -200, translateY: 40, scale: 0.75 },
    activeTabId: existing.tabId,
    activeSpatialCard: existing,
    skipSlotTransition: false,
  });

  assert.equal(appliedMissingDom, 0);
  assert.equal(ops.filter((op) => op.kind === 'querySelectorAll').length, 1);
  assert.equal(ops.filter((op) => op.kind === 'readOffsetWidth').length, 0);
  assert.equal(ops.filter((op) => op.kind === 'write').length, 0);
});

test('respects skipSlotTransition and preserves first-match semantics for duplicate card IDs', () => {
  const ops: DomOp[] = [];
  const prevCamera: SpatialCanvasCamera = { translateX: 0, translateY: 0, scale: 1 };
  const activeCamera: SpatialCanvasCamera = { translateX: -300, translateY: 0, scale: 0.9 };

  const existing = makePlacement('tab-1', 0, 0);
  const added = makePlacement('tab-2', 1, 1304);
  const firstMatch = createMockElement('tab-2-first', ops, 'tab-2');
  const duplicateMatch = createMockElement('tab-2-dup', ops, 'tab-2');
  const slotEl = createMockElement('slot', ops);
  const worldEl = createMockWorld([firstMatch, duplicateMatch], ops);

  const prev: SpatialFrameSnapshot = {
    camera: prevCamera,
    cardsById: new Map([[existing.tabId, existing]]),
    activeTabId: existing.tabId,
  };

  const applied = seedSpatialCardEnterTransitions({
    worldEl,
    slotEl,
    prev,
    cards: [existing, added],
    activeCamera,
    activeTabId: added.tabId,
    activeSpatialCard: added,
    skipSlotTransition: true,
  });

  assert.equal(applied, 1);
  assert.equal(ops.filter((op) => op.kind === 'readOffsetWidth').length, 1);
  assert.equal(firstMatch.style.transform, formatCardScreenTransform(added, activeCamera));
  assert.equal(duplicateMatch.style.transform, '');
  assert.equal(slotEl.style.transform, '');
});

test('Hi0BrowserWindow.tsx delegates pre-paint enter transitions to seedSpatialCardEnterTransitions without per-card DOM scans or reflows', () => {
  const srcPath = path.resolve(import.meta.dirname, '../src/components/Hi0BrowserWindow.tsx');
  const source = readFileSync(srcPath, 'utf8');

  assert.match(source, /seedSpatialCardEnterTransitions\(\{/);
  assert.doesNotMatch(source, /worldEl\.querySelectorAll<HTMLElement>\('\[data-spatial-card-id\]'\)/);
  assert.doesNotMatch(source, /void cardEl\.offsetWidth;/);
  assert.doesNotMatch(source, /void slotEl\.offsetWidth;/);
});

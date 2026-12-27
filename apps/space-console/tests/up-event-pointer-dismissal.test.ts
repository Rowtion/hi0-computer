import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('?raw')) {
    return nextResolve(specifier.slice(0, -4), context);
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(url) + ';',
    };
  }
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default {};',
    };
  }
  if (/\\.md(\\?.*)?$/i.test(url)) {
    const cleanPath = fileURLToPath(url.split('?')[0]);
    const raw = readFileSync(cleanPath, 'utf8');
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(raw) + ';',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

interface FakeNode {
  name: string;
  children: FakeNode[];
  contains: (node: unknown) => boolean;
}

function makeFakeNode(name: string, children: FakeNode[] = []): FakeNode {
  const node: FakeNode = {
    name,
    children,
    contains(other: unknown) {
      if (other === node) return true;
      return node.children.some((child) => child.contains(other));
    },
  };
  return node;
}

class FakeEventTarget implements EventTarget {
  private listeners = new Map<
    string,
    Array<{ listener: EventListenerOrEventListenerObject; capture: boolean }>
  >();

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (!listener) return;
    const capture = Boolean(typeof options === 'boolean' ? options : options?.capture);
    let list = this.listeners.get(type);
    if (!list) {
      list = [];
      this.listeners.set(type, list);
    }
    if (!list.some((item) => item.listener === listener && item.capture === capture)) {
      list.push({ listener, capture });
    }
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void {
    if (!listener) return;
    const capture = Boolean(typeof options === 'boolean' ? options : options?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((item) => item.listener === listener && item.capture === capture);
    if (idx >= 0) {
      list.splice(idx, 1);
    }
  }

  dispatchEvent(event: Event): boolean {
    const list = this.listeners.get(event.type);
    if (list) {
      const ordered = [
        ...list.filter((item) => item.capture),
        ...list.filter((item) => !item.capture),
      ];
      for (const { listener } of ordered) {
        if (typeof listener === 'function') {
          listener(event);
        } else {
          listener.handleEvent(event);
        }
      }
    }
    return !event.defaultPrevented;
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.length ?? 0;
  }
}

function makeFakeDomEvent(
  type: string,
  target: unknown,
  opts?: { button?: number; pointerId?: number; isTrusted?: boolean },
): Event {
  return {
    type,
    target,
    button: opts?.button ?? 0,
    pointerId: opts?.pointerId ?? 1,
    isTrusted: opts?.isTrusted ?? true,
    defaultPrevented: false,
    preventDefault() {
      (this as { defaultPrevented: boolean }).defaultPrevented = true;
    },
    stopPropagation() {},
  } as unknown as Event;
}

function makeReactPointerEvent(
  currentTarget: unknown,
  target: unknown,
  opts?: { button?: number; pointerId?: number; isTrusted?: boolean },
): ReactPointerEvent<HTMLElement> {
  return {
    currentTarget,
    target,
    button: opts?.button ?? 0,
    pointerId: opts?.pointerId ?? 1,
    isTrusted: opts?.isTrusted ?? true,
    preventDefault() {},
    stopPropagation() {},
  } as unknown as ReactPointerEvent<HTMLElement>;
}

function makeReactMouseEvent(
  currentTarget: unknown,
  target: unknown,
  opts?: { button?: number; isTrusted?: boolean },
): ReactMouseEvent<HTMLElement> {
  return {
    currentTarget,
    target,
    button: opts?.button ?? 0,
    isTrusted: opts?.isTrusted ?? true,
    preventDefault() {},
    stopPropagation() {},
  } as unknown as ReactMouseEvent<HTMLElement>;
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

/**
 * Minimal synchronous React 19 hook runner supporting useRef, useCallback, and useEffect
 * for deterministic Node unit testing without requiring jsdom or a browser process.
 */
function mountHook<Props, Result>(useHook: (props: Props) => Result, initialProps: Props) {
  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  assert.ok(internals, 'React 19 client internals must be present to run hooks in unit tests');

  const refs: Array<{ current: unknown }> = [];
  const callbacks: Array<{ fn: unknown; deps?: readonly unknown[] }> = [];
  const effects: Array<{
    create: () => void | (() => void);
    deps?: readonly unknown[];
    cleanup?: void | (() => void);
  }> = [];

  let result!: Result;

  const render = (props: Props) => {
    let refIdx = 0;
    let cbIdx = 0;
    let effIdx = 0;
    const pendingEffects: Array<() => void> = [];

    const prevH = internals.H;
    internals.H = {
      useRef(initialValue: unknown) {
        const idx = refIdx++;
        if (idx >= refs.length) {
          refs.push({ current: initialValue });
        }
        return refs[idx];
      },
      useCallback(fn: unknown, deps?: readonly unknown[]) {
        const idx = cbIdx++;
        const existing = callbacks[idx];
        if (!existing || depsChanged(existing.deps, deps)) {
          callbacks[idx] = { fn, deps };
        }
        return callbacks[idx].fn;
      },
      useEffect(create: () => void | (() => void), deps?: readonly unknown[]) {
        const idx = effIdx++;
        const existing = effects[idx];
        if (!existing || depsChanged(existing.deps, deps)) {
          pendingEffects.push(() => {
            if (existing?.cleanup) existing.cleanup();
            const cleanup = create();
            effects[idx] = { create, deps, cleanup };
          });
        }
      },
    };

    try {
      result = useHook(props);
    } finally {
      internals.H = prevH;
    }

    for (const runEffect of pendingEffects) {
      runEffect();
    }
  };

  render(initialProps);

  return {
    get current() {
      return result;
    },
    rerender(nextProps: Props) {
      render(nextProps);
    },
    unmount() {
      for (const eff of effects) {
        if (eff?.cleanup) {
          eff.cleanup();
          eff.cleanup = undefined;
        }
      }
    },
  };
}

test('src/ui exports useUpEventBackdropDismiss and useOutsideClickDismiss', async () => {
  const ui = await import('../src/ui');
  assert.equal(typeof ui.useUpEventBackdropDismiss, 'function');
  assert.equal(typeof ui.useOutsideClickDismiss, 'function');
});

test('useUpEventBackdropDismiss enforces up-event completion, drag-off cancellation, pointercancel, guards, and AT clicks', async () => {
  const { useUpEventBackdropDismiss } = await import('../src/ui/a11y-primitives');

  const backdrop = makeFakeNode('backdrop');
  const dialog = makeFakeNode('dialog');
  backdrop.children.push(dialog);

  let dismissCount = 0;
  const hook = mountHook(
    (props: { disabled?: boolean; requireTrusted?: boolean }) =>
      useUpEventBackdropDismiss({
        onDismiss: () => {
          dismissCount += 1;
        },
        disabled: props.disabled,
        requireTrusted: props.requireTrusted,
      }),
    { disabled: false, requireTrusted: false },
  );

  // 1) Pointer down on backdrop does NOT dismiss
  hook.current.onPointerDown(makeReactPointerEvent(backdrop, backdrop));
  assert.equal(dismissCount, 0);

  // Release on backdrop + click on backdrop dismisses once
  hook.current.onPointerUp(makeReactPointerEvent(backdrop, backdrop));
  assert.equal(dismissCount, 0);
  hook.current.onClick(makeReactMouseEvent(backdrop, backdrop));
  assert.equal(dismissCount, 1);

  // 2) Press on backdrop, drag onto child dialog, release on dialog -> LCA click on backdrop cancels dismissal
  hook.current.onPointerDown(makeReactPointerEvent(backdrop, backdrop));
  hook.current.onPointerUp(makeReactPointerEvent(backdrop, dialog));
  hook.current.onClick(makeReactMouseEvent(backdrop, backdrop));
  assert.equal(dismissCount, 1);

  // 3) Press inside dialog (e.g. text selection), drag onto backdrop, release on backdrop -> stays open
  hook.current.onPointerDown(makeReactPointerEvent(backdrop, dialog));
  hook.current.onPointerUp(makeReactPointerEvent(backdrop, backdrop));
  hook.current.onClick(makeReactMouseEvent(backdrop, backdrop));
  assert.equal(dismissCount, 1);

  // 4) pointercancel clears armed state cleanly
  hook.current.onPointerDown(makeReactPointerEvent(backdrop, backdrop));
  hook.current.onPointerCancel(makeReactPointerEvent(backdrop, backdrop));
  assert.equal(dismissCount, 1);

  // 5) Non-primary button (right click) does not dismiss
  hook.current.onPointerDown(makeReactPointerEvent(backdrop, backdrop, { button: 2 }));
  hook.current.onPointerUp(makeReactPointerEvent(backdrop, backdrop, { button: 2 }));
  hook.current.onClick(makeReactMouseEvent(backdrop, backdrop, { button: 2 }));
  assert.equal(dismissCount, 1);

  // 6) Unrelated secondary pointerId does not abort primary pointer gesture
  hook.current.onPointerDown(makeReactPointerEvent(backdrop, backdrop, { pointerId: 1 }));
  hook.current.onPointerUp(makeReactPointerEvent(backdrop, dialog, { pointerId: 2 }));
  hook.current.onPointerUp(makeReactPointerEvent(backdrop, backdrop, { pointerId: 1 }));
  hook.current.onClick(makeReactMouseEvent(backdrop, backdrop));
  assert.equal(dismissCount, 2);

  // 7) Assistive technology synthesized click (no preceding pointerdown) dismisses
  hook.current.onClick(makeReactMouseEvent(backdrop, backdrop));
  assert.equal(dismissCount, 3);

  // 8) disabled=true suppresses dismissal and clears armed state
  hook.rerender({ disabled: true, requireTrusted: false });
  hook.current.onPointerDown(makeReactPointerEvent(backdrop, backdrop));
  hook.current.onPointerUp(makeReactPointerEvent(backdrop, backdrop));
  hook.current.onClick(makeReactMouseEvent(backdrop, backdrop));
  assert.equal(dismissCount, 3);

  // 9) requireTrusted=true rejects untrusted events and accepts trusted up-event clicks
  hook.rerender({ disabled: false, requireTrusted: true });
  hook.current.onPointerDown(makeReactPointerEvent(backdrop, backdrop, { isTrusted: false }));
  hook.current.onPointerUp(makeReactPointerEvent(backdrop, backdrop, { isTrusted: false }));
  hook.current.onClick(makeReactMouseEvent(backdrop, backdrop, { isTrusted: false }));
  assert.equal(dismissCount, 3);

  hook.current.onPointerDown(makeReactPointerEvent(backdrop, backdrop, { isTrusted: true }));
  hook.current.onPointerUp(makeReactPointerEvent(backdrop, backdrop, { isTrusted: true }));
  hook.current.onClick(makeReactMouseEvent(backdrop, backdrop, { isTrusted: true }));
  assert.equal(dismissCount, 4);

  hook.unmount();
});

test('useOutsideClickDismiss enforces outside down+up matching, cancels when moving back inside, and cleans up listeners', async () => {
  const { useOutsideClickDismiss } = await import('../src/ui/a11y-primitives');

  const fakeDoc = new FakeEventTarget();
  const fakeWin = new FakeEventTarget();
  const prevDoc = (globalThis as { document?: unknown }).document;
  const prevWin = (globalThis as { window?: unknown }).window;
  (globalThis as { document?: unknown }).document = fakeDoc;
  (globalThis as { window?: unknown }).window = fakeWin;

  try {
    const outside = makeFakeNode('outside');
    const menuItem = makeFakeNode('menu-item');
    const menu = makeFakeNode('menu', [menuItem]);
    const trigger = makeFakeNode('trigger');

    const menuRef = { current: menu as unknown as Node };
    const triggerRef = { current: trigger as unknown as Node };

    let dismissCount = 0;
    const hook = mountHook(
      (props: { enabled: boolean; target?: 'document' | 'window' }) =>
        useOutsideClickDismiss({
          enabled: props.enabled,
          excludeRefs: [menuRef, triggerRef],
          target: props.target,
          onDismiss: () => {
            dismissCount += 1;
          },
        }),
      { enabled: true, target: 'document' },
    );

    assert.equal(fakeDoc.listenerCount('pointerdown'), 1);
    assert.equal(fakeDoc.listenerCount('pointerup'), 1);
    assert.equal(fakeDoc.listenerCount('pointercancel'), 1);
    assert.equal(fakeDoc.listenerCount('click'), 1);

    // 1) Outside pointerdown does NOT dismiss immediately
    fakeDoc.dispatchEvent(makeFakeDomEvent('pointerdown', outside));
    assert.equal(dismissCount, 0);

    // Outside pointerup + outside click dismisses once
    fakeDoc.dispatchEvent(makeFakeDomEvent('pointerup', outside));
    assert.equal(dismissCount, 0);
    fakeDoc.dispatchEvent(makeFakeDomEvent('click', outside));
    assert.equal(dismissCount, 1);

    // 2) Outside pointerdown -> move back inside menu -> inside pointerup -> LCA outside click cancels dismissal
    fakeDoc.dispatchEvent(makeFakeDomEvent('pointerdown', outside));
    fakeDoc.dispatchEvent(makeFakeDomEvent('pointerup', menuItem));
    fakeDoc.dispatchEvent(makeFakeDomEvent('click', outside));
    assert.equal(dismissCount, 1);

    // 3) Outside pointerdown -> move back onto trigger -> trigger pointerup -> LCA outside click cancels dismissal
    fakeDoc.dispatchEvent(makeFakeDomEvent('pointerdown', outside));
    fakeDoc.dispatchEvent(makeFakeDomEvent('pointerup', trigger));
    fakeDoc.dispatchEvent(makeFakeDomEvent('click', outside));
    assert.equal(dismissCount, 1);

    // 4) Inside pointerdown -> drag outside -> outside pointerup -> outside click stays open
    fakeDoc.dispatchEvent(makeFakeDomEvent('pointerdown', menuItem));
    fakeDoc.dispatchEvent(makeFakeDomEvent('pointerup', outside));
    fakeDoc.dispatchEvent(makeFakeDomEvent('click', outside));
    assert.equal(dismissCount, 1);

    // 5) Non-primary button outside does not dismiss
    fakeDoc.dispatchEvent(makeFakeDomEvent('pointerdown', outside, { button: 2 }));
    fakeDoc.dispatchEvent(makeFakeDomEvent('pointerup', outside, { button: 2 }));
    fakeDoc.dispatchEvent(makeFakeDomEvent('click', outside, { button: 2 }));
    assert.equal(dismissCount, 1);

    // 6) pointercancel clears state
    fakeDoc.dispatchEvent(makeFakeDomEvent('pointerdown', outside));
    fakeDoc.dispatchEvent(makeFakeDomEvent('pointercancel', outside));
    assert.equal(dismissCount, 1);

    // 7) Assistive technology click outside with no preceding pointerdown dismisses
    fakeDoc.dispatchEvent(makeFakeDomEvent('click', outside));
    assert.equal(dismissCount, 2);

    // 8) target='window' switches listeners to window
    hook.rerender({ enabled: true, target: 'window' });
    assert.equal(fakeDoc.listenerCount('pointerdown'), 0);
    assert.equal(fakeWin.listenerCount('pointerdown'), 1);
    fakeWin.dispatchEvent(makeFakeDomEvent('pointerdown', outside));
    assert.equal(dismissCount, 2);
    fakeWin.dispatchEvent(makeFakeDomEvent('pointerup', outside));
    fakeWin.dispatchEvent(makeFakeDomEvent('click', outside));
    assert.equal(dismissCount, 3);

    // 9) enabled=false removes all listeners
    hook.rerender({ enabled: false, target: 'window' });
    assert.equal(fakeWin.listenerCount('pointerdown'), 0);
    assert.equal(fakeWin.listenerCount('click'), 0);

    hook.unmount();
  } finally {
    (globalThis as { document?: unknown }).document = prevDoc;
    (globalThis as { window?: unknown }).window = prevWin;
  }
});

test('all seven audited surfaces use up-event primitives and have no down-event discrete activations (WCAG 2.5.2 / F101)', () => {
  // 1) App.tsx takeover shield
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /useUpEventBackdropDismiss/);
  const shieldMatch = appSrc.match(
    /className="hi0-agent-control-shield"[\s\S]*?<OverlayDragStrip\s+zIndex=\{4240\}\s*\/>/,
  );
  assert.ok(shieldMatch, 'App.tsx must render .hi0-agent-control-shield with OverlayDragStrip');
  assert.doesNotMatch(
    shieldMatch[0],
    /onPointerDown=\{\(ev\)\s*=>\s*\{[\s\S]*?handleTakeover\(/,
    '.hi0-agent-control-shield must not call handleTakeover on onPointerDown',
  );
  assert.match(
    shieldMatch[0],
    /onClick=\{\(ev\)\s*=>\s*\{[\s\S]*?takeoverShieldDismiss\.onClick\(ev\)/,
    '.hi0-agent-control-shield must trigger takeover via up-event onClick handler',
  );

  // 2 & 3) SettingsModal.tsx Clear Browser Data and Reset confirmation dialog backdrops
  const settingsSrc = readFileSync(resolve(consoleRoot, 'src/settings/SettingsModal.tsx'), 'utf8');
  assert.match(settingsSrc, /clearBrowserBackdropDismiss\s*=\s*useUpEventBackdropDismiss/);
  assert.match(settingsSrc, /resetBackdropDismiss\s*=\s*useUpEventBackdropDismiss/);
  assert.match(settingsSrc, /disabled:\s*clearingBrowserData/);
  assert.match(settingsSrc, /disabled:\s*resetting/);
  assert.doesNotMatch(
    settingsSrc,
    /hi0-macset__confirm-overlay[\s\S]{0,400}onPointerDown=/,
    'SettingsModal confirmation overlays must not dismiss on onPointerDown',
  );

  // 4) UninstallSection.tsx confirmation dialog backdrop
  const uninstallSrc = readFileSync(resolve(consoleRoot, 'src/settings/UninstallSection.tsx'), 'utf8');
  assert.match(uninstallSrc, /uninstallBackdropDismiss\s*=\s*useUpEventBackdropDismiss/);
  assert.match(uninstallSrc, /disabled:\s*submitting/);
  assert.doesNotMatch(
    uninstallSrc,
    /hi0-macset__confirm-overlay[\s\S]{0,400}onPointerDown=/,
    'UninstallSection confirmation overlay must not dismiss on onPointerDown',
  );

  // 5) WlandStage.tsx spatial stage overview switch
  const stageSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');
  const liveStageMatch = stageSrc.match(/className="hi0-live-stage"[\s\S]*?className="hi0-wland-canvas-host"/);
  assert.ok(liveStageMatch, 'WlandStage.tsx must render .hi0-live-stage');
  assert.match(liveStageMatch[0], /onPointerUp=/, '.hi0-live-stage must switch to overview on onPointerUp');
  assert.match(liveStageMatch[0], /onPointerCancel=/, '.hi0-live-stage must clear pending press on onPointerCancel');
  const stageDownMatch = liveStageMatch[0].match(/onPointerDown=\{\(ev\)\s*=>\s*\{([\s\S]*?)\}\}\s*onPointerCancel=/);
  assert.ok(stageDownMatch, 'WlandStage.tsx .hi0-live-stage must have onPointerDown followed by onPointerCancel');
  assert.doesNotMatch(
    stageDownMatch[1],
    /setBrowserPreferredLayout\('overview'\)|input\.blur\(\)/,
    'WlandStage.tsx must not switch to overview or blur input inside onPointerDown',
  );

  // 6) PlacementMenu.tsx
  const placementSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/PlacementMenu.tsx'), 'utf8');
  assert.match(placementSrc, /useOutsideClickDismiss\(/);
  assert.doesNotMatch(
    placementSrc,
    /addEventListener\('pointerdown'/,
    'PlacementMenu must not attach outside pointerdown dismiss listener',
  );

  // 7) ModelPickerCombobox.tsx
  const modelPickerSrc = readFileSync(resolve(consoleRoot, 'src/settings/ModelPickerCombobox.tsx'), 'utf8');
  assert.match(modelPickerSrc, /useOutsideClickDismiss\(/);
  assert.doesNotMatch(
    modelPickerSrc,
    /addEventListener\('mousedown'/,
    'ModelPickerCombobox must not attach outside mousedown dismiss listener',
  );

  // 8) SpiritOrbDock.tsx
  const spiritOrbSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/SpiritOrbDock.tsx'), 'utf8');
  assert.match(spiritOrbSrc, /useOutsideClickDismiss\(/);
  assert.doesNotMatch(
    spiritOrbSrc,
    /window\.addEventListener\('pointerdown',\s*onPointerDown,\s*true\)/,
    'SpiritOrbDock must not collapse capsule on window pointerdown',
  );
});

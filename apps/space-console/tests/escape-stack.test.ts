import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createEscapeStack,
  ESCAPE_LAYER_PRIORITY,
} from '../src/lib/escape-stack';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

class FakeEventTarget implements EventTarget {
  private listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  public addCalls = 0;
  public removeCalls = 0;
  public lastCaptureFlag: boolean | undefined;

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (!listener) return;
    this.addCalls += 1;
    this.lastCaptureFlag = typeof options === 'boolean' ? options : options?.capture;
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
  ): void {
    if (!listener) return;
    this.removeCalls += 1;
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: Event): boolean {
    const set = this.listeners.get(event.type);
    if (set) {
      for (const listener of Array.from(set)) {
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
    return this.listeners.get(type)?.size ?? 0;
  }
}

function dispatchKey(
  target: FakeEventTarget,
  key: string,
  opts: { defaultPrevented?: boolean; isComposing?: boolean } = {},
): { defaultPrevented: boolean } {
  let prevented = Boolean(opts.defaultPrevented);
  const event = {
    type: 'keydown',
    key,
    isComposing: Boolean(opts.isComposing),
    get defaultPrevented() {
      return prevented;
    },
    preventDefault() {
      prevented = true;
    },
  } as unknown as Event;
  target.dispatchEvent(event);
  return { defaultPrevented: prevented };
}

test('ESCAPE_LAYER_PRIORITY matches visual z-index stacking order and tokens.css bands', () => {
  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/tokens.css'), 'utf8');
  const readTokenNum = (name: string): number => {
    const match = tokensCss.match(new RegExp(`${name}:\\s*(\\d+)\\s*;`));
    assert.ok(match, `tokens.css must define ${name}`);
    return Number(match[1]);
  };

  assert.equal(ESCAPE_LAYER_PRIORITY.SYSTEM_CONTEXT_MENU, 5400);
  assert.equal(ESCAPE_LAYER_PRIORITY.LAUNCHER, readTokenNum('--z-overlay-launcher'));
  assert.equal(ESCAPE_LAYER_PRIORITY.SETTINGS_CONFIRM, 4460);
  assert.equal(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, readTokenNum('--z-overlay-settings'));
  assert.equal(ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER, readTokenNum('--z-island-open'));
  assert.equal(ESCAPE_LAYER_PRIORITY.QUICK_LOOK, readTokenNum('--z-overlay-quicklook'));
  assert.equal(ESCAPE_LAYER_PRIORITY.ACTIVITY, readTokenNum('--z-overlay-activity'));

  assert.ok(ESCAPE_LAYER_PRIORITY.SYSTEM_CONTEXT_MENU > ESCAPE_LAYER_PRIORITY.LAUNCHER);
  assert.ok(ESCAPE_LAYER_PRIORITY.LAUNCHER > ESCAPE_LAYER_PRIORITY.SETTINGS_CONFIRM);
  assert.ok(ESCAPE_LAYER_PRIORITY.SETTINGS_CONFIRM > ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL);
  assert.ok(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL > ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER);
  assert.ok(ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER > ESCAPE_LAYER_PRIORITY.QUICK_LOOK);
  assert.ok(ESCAPE_LAYER_PRIORITY.QUICK_LOOK > ESCAPE_LAYER_PRIORITY.ACTIVITY);
});

test('createEscapeStack attaches one bubble-phase listener lazily and detaches when empty', () => {
  const target = new FakeEventTarget();
  const stack = createEscapeStack(target);

  assert.equal(target.listenerCount('keydown'), 0);
  assert.equal(stack.size(), 0);

  const unsubA = stack.register(ESCAPE_LAYER_PRIORITY.ACTIVITY, () => {});
  const unsubB = stack.register(ESCAPE_LAYER_PRIORITY.LAUNCHER, () => {});
  assert.equal(target.listenerCount('keydown'), 1);
  assert.equal(target.addCalls, 1);
  assert.equal(Boolean(target.lastCaptureFlag), false, 'listener must attach in bubble phase');
  assert.equal(stack.size(), 2);

  unsubA();
  assert.equal(target.listenerCount('keydown'), 1);
  assert.equal(stack.size(), 1);

  // Double-unregister is a safe no-op
  unsubA();
  assert.equal(target.listenerCount('keydown'), 1);

  unsubB();
  assert.equal(target.listenerCount('keydown'), 0);
  assert.equal(target.removeCalls, 1);
  assert.equal(stack.size(), 0);
});

test('Launcher over Activity dismisses only Launcher on first Escape and Activity on second', () => {
  const target = new FakeEventTarget();
  const stack = createEscapeStack(target);

  let activityOpen = true;
  let launcherOpen = true;

  const unsubActivity = stack.register(ESCAPE_LAYER_PRIORITY.ACTIVITY, () => {
    activityOpen = false;
    unsubActivity();
  });
  const unsubLauncher = stack.register(ESCAPE_LAYER_PRIORITY.LAUNCHER, () => {
    launcherOpen = false;
    unsubLauncher();
  });

  const first = dispatchKey(target, 'Escape');
  assert.equal(first.defaultPrevented, true);
  assert.equal(launcherOpen, false);
  assert.equal(activityOpen, true);

  const second = dispatchKey(target, 'Escape');
  assert.equal(second.defaultPrevented, true);
  assert.equal(activityOpen, false);
});

test('Settings confirmation alertdialogs dismiss before SettingsModal with LIFO tie-breaking', () => {
  const target = new FakeEventTarget();
  const stack = createEscapeStack(target);
  const dismissed: string[] = [];

  const unsubSettings = stack.register(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, () => {
    dismissed.push('settings');
    unsubSettings();
  });
  const unsubClearConfirm = stack.register(ESCAPE_LAYER_PRIORITY.SETTINGS_CONFIRM, () => {
    dismissed.push('clear-confirm');
    unsubClearConfirm();
  });
  const unsubResetConfirm = stack.register(ESCAPE_LAYER_PRIORITY.SETTINGS_CONFIRM, () => {
    dismissed.push('reset-confirm');
    unsubResetConfirm();
  });

  dispatchKey(target, 'Escape');
  assert.deepEqual(dismissed, ['reset-confirm']);

  dispatchKey(target, 'Escape');
  assert.deepEqual(dismissed, ['reset-confirm', 'clear-confirm']);

  dispatchKey(target, 'Escape');
  assert.deepEqual(dismissed, ['reset-confirm', 'clear-confirm', 'settings']);
});

test('Full overlay stack unwinds strictly from highest to lowest priority', () => {
  const target = new FakeEventTarget();
  const stack = createEscapeStack(target);
  const dismissed: string[] = [];

  // Register out of priority order to verify priority sorting does not depend on mount order
  const unsubQuickLook = stack.register(ESCAPE_LAYER_PRIORITY.QUICK_LOOK, () => {
    dismissed.push('quick-look');
    unsubQuickLook();
  });
  const unsubDrawer = stack.register(ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER, () => {
    dismissed.push('drawer');
    unsubDrawer();
  });
  const unsubContextMenu = stack.register(ESCAPE_LAYER_PRIORITY.SYSTEM_CONTEXT_MENU, () => {
    dismissed.push('context-menu');
    unsubContextMenu();
  });
  const unsubSettings = stack.register(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, () => {
    dismissed.push('settings');
    unsubSettings();
  });
  const unsubLauncher = stack.register(ESCAPE_LAYER_PRIORITY.LAUNCHER, () => {
    dismissed.push('launcher');
    unsubLauncher();
  });
  const unsubActivity = stack.register(ESCAPE_LAYER_PRIORITY.ACTIVITY, () => {
    dismissed.push('activity');
    unsubActivity();
  });

  for (let i = 0; i < 6; i += 1) {
    const res = dispatchKey(target, 'Escape');
    assert.equal(res.defaultPrevented, true);
  }

  assert.deepEqual(dismissed, [
    'context-menu',
    'launcher',
    'settings',
    'drawer',
    'quick-look',
    'activity',
  ]);
});

test('Dynamic Island drawer over Quick Look and Activity dismisses drawer first on Escape', () => {
  const target = new FakeEventTarget();
  const stack = createEscapeStack(target);
  const dismissed: string[] = [];

  const unsubActivity = stack.register(ESCAPE_LAYER_PRIORITY.ACTIVITY, () => {
    dismissed.push('activity');
    unsubActivity();
  });
  const unsubQuickLook = stack.register(ESCAPE_LAYER_PRIORITY.QUICK_LOOK, () => {
    dismissed.push('quick-look');
    unsubQuickLook();
  });
  const unsubDrawer = stack.register(ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER, () => {
    dismissed.push('drawer');
    unsubDrawer();
  });

  dispatchKey(target, 'Escape');
  assert.deepEqual(dismissed, ['drawer']);

  dispatchKey(target, 'Escape');
  assert.deepEqual(dismissed, ['drawer', 'quick-look']);

  dispatchKey(target, 'Escape');
  assert.deepEqual(dismissed, ['drawer', 'quick-look', 'activity']);
});

test('Launcher over Settings dismisses Launcher first and Settings on the next Escape', () => {
  const target = new FakeEventTarget();
  const stack = createEscapeStack(target);
  const dismissed: string[] = [];

  const unsubSettings = stack.register(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, () => {
    dismissed.push('settings');
    unsubSettings();
  });
  const unsubLauncher = stack.register(ESCAPE_LAYER_PRIORITY.LAUNCHER, () => {
    dismissed.push('launcher');
    unsubLauncher();
  });

  dispatchKey(target, 'Escape');
  assert.deepEqual(dismissed, ['launcher']);

  dispatchKey(target, 'Escape');
  assert.deepEqual(dismissed, ['launcher', 'settings']);
});

test('Coordinator ignores defaultPrevented Escape, IME composing Escape, and non-Escape keys', () => {
  const target = new FakeEventTarget();
  const stack = createEscapeStack(target);
  let calls = 0;

  const unsub = stack.register(ESCAPE_LAYER_PRIORITY.LAUNCHER, () => {
    calls += 1;
  });

  // Inner control (e.g. ExpandingSearch or Radix Dialog) already called ev.preventDefault()
  dispatchKey(target, 'Escape', { defaultPrevented: true });
  assert.equal(calls, 0);

  // IME composition cancel
  dispatchKey(target, 'Escape', { isComposing: true });
  assert.equal(calls, 0);

  // Non-Escape key
  const nonEsc = dispatchKey(target, 'Enter');
  assert.equal(nonEsc.defaultPrevented, false);
  assert.equal(calls, 0);

  // Normal unhandled Escape dismisses
  const esc = dispatchKey(target, 'Escape');
  assert.equal(esc.defaultPrevented, true);
  assert.equal(calls, 1);

  unsub();
});

test('Desktop overlay components route Escape exclusively through useEscapeLayer and drop overlayAboveActive', () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  const nativeMgrSrc = readFileSync(resolve(consoleRoot, 'src/native-apps/NativeAppManager.tsx'), 'utf8');
  const settingsSrc = readFileSync(resolve(consoleRoot, 'src/settings/SettingsModal.tsx'), 'utf8');
  const quickLookSrc = readFileSync(resolve(consoleRoot, 'src/components/SpaceQuickLookOverlay.tsx'), 'utf8');
  const drawerSrc = readFileSync(resolve(consoleRoot, 'src/agent-island/AgentActivityDrawer.tsx'), 'utf8');
  const ctxMenuSrc = readFileSync(resolve(consoleRoot, 'src/SystemContextMenu.tsx'), 'utf8');

  // All six surfaces register with useEscapeLayer + matching priority
  assert.match(appSrc, /useEscapeLayer\(\s*launcherOpen && !launcherInteractionBlocked,\s*ESCAPE_LAYER_PRIORITY\.LAUNCHER/);
  assert.match(nativeMgrSrc, /useEscapeLayer\(isOpen,\s*ESCAPE_LAYER_PRIORITY\.ACTIVITY/);
  assert.match(settingsSrc, /useEscapeLayer\(\s*open && clearBrowserConfirmOpen,\s*ESCAPE_LAYER_PRIORITY\.SETTINGS_CONFIRM/);
  assert.match(settingsSrc, /useEscapeLayer\(\s*open && resetConfirmOpen,\s*ESCAPE_LAYER_PRIORITY\.SETTINGS_CONFIRM/);
  assert.match(settingsSrc, /useEscapeLayer\(open,\s*ESCAPE_LAYER_PRIORITY\.SETTINGS_MODAL/);
  assert.match(quickLookSrc, /useEscapeLayer\(Boolean\(activeMeta\) && !deleteConfirmOpen,\s*ESCAPE_LAYER_PRIORITY\.QUICK_LOOK/);
  assert.match(drawerSrc, /useEscapeLayer\(open,\s*ESCAPE_LAYER_PRIORITY\.AGENT_ACTIVITY_DRAWER/);
  assert.match(ctxMenuSrc, /useEscapeLayer\(Boolean\(menu\),\s*ESCAPE_LAYER_PRIORITY\.SYSTEM_CONTEXT_MENU/);

  // No independent Escape keydown checks remain in the six migrated components
  for (const [name, src] of [
    ['App.tsx', appSrc],
    ['NativeAppManager.tsx', nativeMgrSrc],
    ['SettingsModal.tsx', settingsSrc],
    ['SpaceQuickLookOverlay.tsx', quickLookSrc],
    ['AgentActivityDrawer.tsx', drawerSrc],
    ['SystemContextMenu.tsx', ctxMenuSrc],
  ] as const) {
    assert.doesNotMatch(
      src,
      /ev\.key\s*===\s*['"]Escape['"]/,
      `${name} must not retain an independent Escape keydown handler`,
    );
  }

  // Manual overlayAboveActive prop is removed
  assert.doesNotMatch(nativeMgrSrc, /overlayAboveActive/);
  assert.doesNotMatch(appSrc, /overlayAboveActive/);

  // Non-Escape keyboard shortcuts remain intact (SettingsModal delegates focus trapping to Radix DialogContent and blocks Radix Escape preemption; SystemContextMenu delegates arrow-key navigation to Radix DropdownMenu.Content)
  assert.match(appSrc, /ev\.key\.toLowerCase\(\) === 'k'/);
  assert.match(settingsSrc, /<DialogContent[\s\S]*?onEscapeKeyDown=/);
  assert.match(quickLookSrc, /<OverlayDialog\b/);
  assert.match(quickLookSrc, /ev\.key === 'ArrowLeft'/);
  assert.match(nativeMgrSrc, /ev\.key\.toLowerCase\(\) === 'f'/);
  assert.match(ctxMenuSrc, /<DropdownMenu\.Root/);
});

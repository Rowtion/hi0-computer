import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createEscapeStack,
  ESCAPE_LAYER_PRIORITY,
} from '../src/lib/escape-stack';
import { shouldCloseQuickLookFromMessage } from '../src/components/quick-look-helpers';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

class FakeEventTarget implements EventTarget {
  private listeners = new Map<
    string,
    Array<{ listener: EventListenerOrEventListenerObject; capture: boolean }>
  >();
  public addCalls = 0;
  public removeCalls = 0;
  public lastCaptureFlag: boolean | undefined;
  public lastRemoveCaptureFlag: boolean | undefined;

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (!listener) return;
    const capture = Boolean(typeof options === 'boolean' ? options : options?.capture);
    this.addCalls += 1;
    this.lastCaptureFlag = capture;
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
    this.removeCalls += 1;
    this.lastRemoveCaptureFlag = capture;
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
      // Capture-phase listeners run before bubble-phase listeners
      const ordered = [
        ...list.filter((item) => item.capture),
        ...list.filter((item) => !item.capture),
      ];
      for (const { listener } of ordered) {
        if ((event as { __immediateStopped?: boolean }).__immediateStopped) break;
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

function dispatchKey(
  target: FakeEventTarget,
  key: string,
  opts: { defaultPrevented?: boolean; isComposing?: boolean } = {},
): { defaultPrevented: boolean; immediatePropagationStopped: boolean } {
  let prevented = Boolean(opts.defaultPrevented);
  let immediateStopped = false;
  const event = {
    type: 'keydown',
    key,
    isComposing: Boolean(opts.isComposing),
    get defaultPrevented() {
      return prevented;
    },
    get __immediateStopped() {
      return immediateStopped;
    },
    preventDefault() {
      prevented = true;
    },
    stopImmediatePropagation() {
      immediateStopped = true;
    },
  } as unknown as Event;
  target.dispatchEvent(event);
  return {
    defaultPrevented: prevented,
    immediatePropagationStopped: immediateStopped,
  };
}

test('ESCAPE_LAYER_PRIORITY matches visual z-index stacking order and tokens.css bands', () => {
  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/tokens.css'), 'utf8');
  const readTokenNum = (name: string): number => {
    const match = tokensCss.match(new RegExp(`${name}:\\s*(\\d+)\\s*;`));
    assert.ok(match, `tokens.css must define ${name}`);
    return Number(match[1]);
  };

  assert.equal(ESCAPE_LAYER_PRIORITY.SYSTEM_CONTEXT_MENU, readTokenNum('--z-overlay-popover-portal'));
  assert.equal(ESCAPE_LAYER_PRIORITY.ONBOARDING, readTokenNum('--z-overlay-onboarding'));
  assert.equal(ESCAPE_LAYER_PRIORITY.LAUNCHER, readTokenNum('--z-overlay-launcher'));
  assert.equal(ESCAPE_LAYER_PRIORITY.SETTINGS_CONFIRM, 4460);
  assert.equal(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, readTokenNum('--z-overlay-settings'));
  assert.equal(ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER, readTokenNum('--z-island-open'));
  assert.equal(ESCAPE_LAYER_PRIORITY.QUICK_LOOK, readTokenNum('--z-overlay-quicklook'));
  assert.equal(ESCAPE_LAYER_PRIORITY.ACTIVITY, readTokenNum('--z-overlay-activity'));

  assert.ok(ESCAPE_LAYER_PRIORITY.SYSTEM_CONTEXT_MENU > ESCAPE_LAYER_PRIORITY.ONBOARDING);
  assert.ok(ESCAPE_LAYER_PRIORITY.ONBOARDING > ESCAPE_LAYER_PRIORITY.LAUNCHER);
  assert.ok(ESCAPE_LAYER_PRIORITY.LAUNCHER > ESCAPE_LAYER_PRIORITY.SETTINGS_CONFIRM);
  assert.ok(ESCAPE_LAYER_PRIORITY.SETTINGS_CONFIRM > ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL);
  assert.ok(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL > ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER);
  assert.ok(ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER > ESCAPE_LAYER_PRIORITY.QUICK_LOOK);
  assert.ok(ESCAPE_LAYER_PRIORITY.QUICK_LOOK > ESCAPE_LAYER_PRIORITY.ACTIVITY);
  assert.ok(ESCAPE_LAYER_PRIORITY.ACTIVITY > ESCAPE_LAYER_PRIORITY.VOICE_BOOTSTRAP);
  assert.ok(ESCAPE_LAYER_PRIORITY.VOICE_BOOTSTRAP > ESCAPE_LAYER_PRIORITY.SPIRIT_ORB_DOCK);
  assert.ok(ESCAPE_LAYER_PRIORITY.SPIRIT_ORB_DOCK > ESCAPE_LAYER_PRIORITY.BROWSER_CONTEXT_MENU);
  assert.ok(ESCAPE_LAYER_PRIORITY.BROWSER_CONTEXT_MENU > ESCAPE_LAYER_PRIORITY.DELIVERABLE_MENU);
  assert.ok(ESCAPE_LAYER_PRIORITY.DELIVERABLE_MENU > ESCAPE_LAYER_PRIORITY.DELIVERABLE_FOCUS);
  assert.ok(ESCAPE_LAYER_PRIORITY.DELIVERABLE_FOCUS > ESCAPE_LAYER_PRIORITY.WIDGET_SLOT_PICKER);
  assert.ok(ESCAPE_LAYER_PRIORITY.WIDGET_SLOT_PICKER > ESCAPE_LAYER_PRIORITY.BROWSER_WINDOW);
});

test('createEscapeStack attaches one capture-phase listener lazily and detaches with capture=true when empty', () => {
  const target = new FakeEventTarget();
  const stack = createEscapeStack(target);

  assert.equal(target.listenerCount('keydown'), 0);
  assert.equal(stack.size(), 0);

  const unsubA = stack.register(ESCAPE_LAYER_PRIORITY.ACTIVITY, () => {});
  const unsubB = stack.register(ESCAPE_LAYER_PRIORITY.LAUNCHER, () => {});
  assert.equal(target.listenerCount('keydown'), 1);
  assert.equal(target.addCalls, 1);
  assert.equal(target.lastCaptureFlag, true, 'listener must attach in capture phase');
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
  assert.equal(target.lastRemoveCaptureFlag, true, 'listener must detach with capture=true');
  assert.equal(stack.size(), 0);
});

test('Capture-phase dispatch stops immediate propagation ahead of bubble-phase listeners', () => {
  const target = new FakeEventTarget();
  const stack = createEscapeStack(target);
  const fired: string[] = [];

  // Simulate an already-mounted bubble-phase listener (e.g. Radix or third-party listener)
  target.addEventListener('keydown', () => {
    fired.push('bubble-listener');
  });

  const unsubMenu = stack.register(ESCAPE_LAYER_PRIORITY.SYSTEM_CONTEXT_MENU, () => {
    fired.push('context-menu');
    unsubMenu();
  });

  const res = dispatchKey(target, 'Escape');
  assert.equal(res.defaultPrevented, true);
  assert.equal(res.immediatePropagationStopped, true);
  assert.deepEqual(fired, ['context-menu']);
});

test('Top layer returning false yields to inner controls without consuming Escape or falling through to lower layers', () => {
  const target = new FakeEventTarget();
  const stack = createEscapeStack(target);
  const fired: string[] = [];

  // Simulate an inner control / popover handler listening in bubble phase
  target.addEventListener('keydown', () => {
    fired.push('inner-control');
  });

  const unsubBrowser = stack.register(ESCAPE_LAYER_PRIORITY.BROWSER_WINDOW, () => {
    fired.push('browser-window');
  });
  const unsubCard = stack.register(ESCAPE_LAYER_PRIORITY.DELIVERABLE_FOCUS, (ev) => {
    fired.push(`card-yield:${ev.key}`);
    return false;
  });

  const res = dispatchKey(target, 'Escape');
  assert.equal(res.defaultPrevented, false);
  assert.equal(res.immediatePropagationStopped, false);
  assert.deepEqual(fired, ['card-yield:Escape', 'inner-control']);

  unsubCard();
  unsubBrowser();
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

test('Migrated desktop surfaces unwind strictly from SystemContextMenu down to BrowserWindow', () => {
  const target = new FakeEventTarget();
  const stack = createEscapeStack(target);
  const dismissed: string[] = [];

  const entries: Array<[string, number]> = [
    ['browser-window', ESCAPE_LAYER_PRIORITY.BROWSER_WINDOW],
    ['widget-slot-picker', ESCAPE_LAYER_PRIORITY.WIDGET_SLOT_PICKER],
    ['deliverable-focus', ESCAPE_LAYER_PRIORITY.DELIVERABLE_FOCUS],
    ['deliverable-menu', ESCAPE_LAYER_PRIORITY.DELIVERABLE_MENU],
    ['browser-context-menu', ESCAPE_LAYER_PRIORITY.BROWSER_CONTEXT_MENU],
    ['spirit-orb-dock', ESCAPE_LAYER_PRIORITY.SPIRIT_ORB_DOCK],
    ['voice-bootstrap', ESCAPE_LAYER_PRIORITY.VOICE_BOOTSTRAP],
    ['activity', ESCAPE_LAYER_PRIORITY.ACTIVITY],
    ['quick-look', ESCAPE_LAYER_PRIORITY.QUICK_LOOK],
    ['drawer', ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER],
    ['settings', ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL],
    ['settings-confirm', ESCAPE_LAYER_PRIORITY.SETTINGS_CONFIRM],
    ['launcher', ESCAPE_LAYER_PRIORITY.LAUNCHER],
    ['onboarding', ESCAPE_LAYER_PRIORITY.ONBOARDING],
    ['system-context-menu', ESCAPE_LAYER_PRIORITY.SYSTEM_CONTEXT_MENU],
  ];

  // Register in reverse order to prove unwind order is purely priority-driven
  for (const [label, priority] of entries) {
    const unsub = stack.register(priority, () => {
      dismissed.push(label);
      unsub();
    });
  }

  for (let i = 0; i < entries.length; i += 1) {
    const res = dispatchKey(target, 'Escape');
    assert.equal(res.defaultPrevented, true);
    assert.equal(res.immediatePropagationStopped, true);
  }

  assert.deepEqual(dismissed, [
    'system-context-menu',
    'onboarding',
    'launcher',
    'settings-confirm',
    'settings',
    'drawer',
    'quick-look',
    'activity',
    'voice-bootstrap',
    'spirit-orb-dock',
    'browser-context-menu',
    'deliverable-menu',
    'deliverable-focus',
    'widget-slot-picker',
    'browser-window',
  ]);
});

test('All five newly migrated components use useEscapeLayer with zero raw window Escape listeners', () => {
  const browserSrc = readFileSync(resolve(consoleRoot, 'src/components/Hi0BrowserWindow.tsx'), 'utf8');
  const cardSrc = readFileSync(resolve(consoleRoot, 'src/components/SpatialDeliverableCard.tsx'), 'utf8');
  const dockSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/SpiritOrbDock.tsx'), 'utf8');
  const widgetSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/DesktopWidgetLayer.tsx'), 'utf8');
  const onboardingSrc = readFileSync(resolve(consoleRoot, 'src/onboarding/Hi0Onboarding.tsx'), 'utf8');

  // Every migrated surface registers via useEscapeLayer with its priority band
  assert.match(browserSrc, /useEscapeLayer\(\s*Boolean\(contextMenu\),\s*ESCAPE_LAYER_PRIORITY\.BROWSER_CONTEXT_MENU/);
  assert.match(browserSrc, /useEscapeLayer\([\s\S]*?ESCAPE_LAYER_PRIORITY\.BROWSER_WINDOW/);
  assert.match(cardSrc, /useEscapeLayer\(\s*menuOpen,\s*ESCAPE_LAYER_PRIORITY\.DELIVERABLE_MENU/);
  assert.match(cardSrc, /useEscapeLayer\(\s*!isTile && !menuOpen,\s*ESCAPE_LAYER_PRIORITY\.DELIVERABLE_FOCUS/);
  assert.match(dockSrc, /useEscapeLayer\(\s*isBootstrapActive,\s*ESCAPE_LAYER_PRIORITY\.VOICE_BOOTSTRAP/);
  assert.match(dockSrc, /useEscapeLayer\([\s\S]*?ESCAPE_LAYER_PRIORITY\.SPIRIT_ORB_DOCK/);
  assert.match(widgetSrc, /useEscapeLayer\(\s*Boolean\(slotPickerWidgetId\),\s*ESCAPE_LAYER_PRIORITY\.WIDGET_SLOT_PICKER/);
  assert.match(onboardingSrc, /useEscapeLayer\(\s*open,\s*ESCAPE_LAYER_PRIORITY\.ONBOARDING/);
  assert.match(onboardingSrc, /hasHigherEscapeLayer\(ESCAPE_LAYER_PRIORITY\.ONBOARDING\)/);

  // None of the five components register a raw window keydown listener handling Escape
  const rawWindowEscapeRe = /const\s+on\w*Key\w*\s*=\s*\([^)]*\)\s*=>\s*\{[\s\S]*?['"]Escape['"][\s\S]*?window\.addEventListener\(\s*['"]keydown['"]/m;
  for (const [name, src] of [
    ['Hi0BrowserWindow.tsx', browserSrc],
    ['SpatialDeliverableCard.tsx', cardSrc],
    ['SpiritOrbDock.tsx', dockSrc],
    ['DesktopWidgetLayer.tsx', widgetSrc],
    ['Hi0Onboarding.tsx', onboardingSrc],
  ] as const) {
    assert.doesNotMatch(
      src,
      rawWindowEscapeRe,
      `${name} must not register a raw window keydown listener for Escape`,
    );
  }

  // SpatialDeliverableCard, SpiritOrbDock, and DesktopWidgetLayer have zero raw Escape checks
  for (const [name, src] of [
    ['SpatialDeliverableCard.tsx', cardSrc],
    ['SpiritOrbDock.tsx', dockSrc],
    ['DesktopWidgetLayer.tsx', widgetSrc],
  ] as const) {
    assert.doesNotMatch(
      src,
      /ev\.key\s*[!=]==\s*['"]Escape['"]/,
      `${name} must not retain an independent Escape keydown check`,
    );
  }

  // Non-Escape keyboard shortcuts remain intact in Hi0BrowserWindow and SpiritOrbDock
  assert.match(browserSrc, /ev\.key === 'Tab'/);
  assert.match(browserSrc, /if \(k === 'l'\)/);
  assert.match(browserSrc, /ev\.code === 'ArrowLeft'/);
  assert.match(dockSrc, /keyLower === 'k' \|\| keyLower === 'j'/);
});

interface FakeDialogNode {
  role: 'dialog' | 'alertdialog';
  escapeManaged?: string;
  ariaModal?: string;
}

function matchesSingleDialogSelector(node: FakeDialogNode, rawSelector: string): boolean {
  const selector = rawSelector.trim();
  const roleMatch = selector.match(/^\[role="(dialog|alertdialog)"\]/);
  if (!roleMatch || roleMatch[1] !== node.role) return false;
  let rest = selector.slice(roleMatch[0].length);
  while (rest.length > 0) {
    const notMatch = rest.match(/^:not\(\[([a-z-]+)="([^"]+)"\]\)/);
    if (!notMatch) {
      throw new Error(`Unsupported selector fragment in test matcher: ${rest}`);
    }
    const [, attr, value] = notMatch;
    const actual =
      attr === 'data-escape-managed'
        ? node.escapeManaged
        : attr === 'aria-modal'
          ? node.ariaModal
          : undefined;
    if (actual === value) return false;
    rest = rest.slice(notMatch[0].length);
  }
  return true;
}

function withFakeDocument(nodes: FakeDialogNode[], fn: () => void): void {
  const prevDocument = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    activeElement: null,
    querySelector(selector: string) {
      if (selector.includes('[data-radix-popper-content-wrapper]')) {
        return null;
      }
      const parts = selector.split(',');
      return nodes.find((node) => parts.some((part) => matchesSingleDialogSelector(node, part))) ?? null;
    },
  };
  try {
    fn();
  } finally {
    if (prevDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  }
}

test('escape-stack uses declarative data-escape-managed selector with no hardcoded .hi0-* classes', () => {
  const escapeStackSrc = readFileSync(resolve(consoleRoot, 'src/lib/escape-stack.ts'), 'utf8');
  assert.doesNotMatch(
    escapeStackSrc,
    /\.hi0-/,
    'escape-stack.ts must not reference hardcoded .hi0-* CSS classes in its dialog bailout selector',
  );
  assert.match(
    escapeStackSrc,
    /\[role="dialog"\]:not\(\[data-escape-managed="true"\]\):not\(\[aria-modal="false"\]\)/,
  );
  assert.match(
    escapeStackSrc,
    /\[role="alertdialog"\]:not\(\[data-escape-managed="true"\]\):not\(\[aria-modal="false"\]\)/,
  );
});

test('createEscapeStack skips bailout for data-escape-managed and non-modal dialogs, and yields for unmanaged dialogs below 5000', () => {
  // 1. Managed desktop overlays (Task History, Dynamic Island, Launcher, Settings, inline confirmations)
  //    and non-modal alertdialogs (HostFolderApprovalBanner) must NOT block Escape below 5000.
  withFakeDocument(
    [
      { role: 'dialog', escapeManaged: 'true', ariaModal: 'true' },
      { role: 'alertdialog', escapeManaged: 'true', ariaModal: 'true' },
      { role: 'alertdialog', ariaModal: 'false' },
    ],
    () => {
      const target = new FakeEventTarget();
      const stack = createEscapeStack(target);
      const dismissed: string[] = [];

      const unsubSettings = stack.register(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, () => {
        dismissed.push('settings');
        unsubSettings();
      });
      const unsubConfirm = stack.register(ESCAPE_LAYER_PRIORITY.SETTINGS_CONFIRM, () => {
        dismissed.push('inline-confirm');
        unsubConfirm();
      });
      const unsubPopover = stack.register(ESCAPE_LAYER_PRIORITY.LAUNCHER + 20, () => {
        dismissed.push('stage-model-popover');
        unsubPopover();
      });

      assert.equal(dispatchKey(target, 'Escape').defaultPrevented, true);
      assert.equal(dispatchKey(target, 'Escape').defaultPrevented, true);
      assert.equal(dispatchKey(target, 'Escape').defaultPrevented, true);
      assert.deepEqual(dismissed, ['stage-model-popover', 'inline-confirm', 'settings']);
    },
  );

  // 2. Genuine unmanaged [role="dialog"] without data-escape-managed="true" causes bailout when priority < 5000
  withFakeDocument([{ role: 'dialog' }], () => {
    const target = new FakeEventTarget();
    const stack = createEscapeStack(target);
    let dismissed = 0;

    const unsub = stack.register(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, () => {
      dismissed += 1;
    });

    const res = dispatchKey(target, 'Escape');
    assert.equal(res.defaultPrevented, false);
    assert.equal(dismissed, 0);
    unsub();
  });

  // 3. Genuine unmanaged [role="alertdialog"] without data-escape-managed="true" also yields when priority < 5000
  withFakeDocument([{ role: 'alertdialog', ariaModal: 'true' }], () => {
    const target = new FakeEventTarget();
    const stack = createEscapeStack(target);
    let dismissed = 0;

    const unsub = stack.register(ESCAPE_LAYER_PRIORITY.LAUNCHER + 20, () => {
      dismissed += 1;
    });

    const res = dispatchKey(target, 'Escape');
    assert.equal(res.defaultPrevented, false);
    assert.equal(dismissed, 0);
    unsub();
  });

  // 4. Priority >= 5000 (e.g. Onboarding / SystemContextMenu) still handles Escape over unmanaged dialogs
  withFakeDocument([{ role: 'dialog' }], () => {
    const target = new FakeEventTarget();
    const stack = createEscapeStack(target);
    let dismissed = 0;

    const unsub = stack.register(ESCAPE_LAYER_PRIORITY.ONBOARDING, () => {
      dismissed += 1;
      unsub();
    });

    const res = dispatchKey(target, 'Escape');
    assert.equal(res.defaultPrevented, true);
    assert.equal(dismissed, 1);
  });
});

test('Managed overlay dialogs declare data-escape-managed="true" while non-modal approval banner stays aria-modal="false"', () => {
  const dialogSrc = readFileSync(resolve(consoleRoot, 'src/components/arc/dialog/dialog.tsx'), 'utf8');
  const settingsSrc = readFileSync(resolve(consoleRoot, 'src/settings/SettingsModal.tsx'), 'utf8');
  const agentModelsSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/AgentModelsSettingsSection.tsx'),
    'utf8',
  );
  const bannerSrc = readFileSync(
    resolve(consoleRoot, 'src/security/HostFolderApprovalBanner.tsx'),
    'utf8',
  );

  // OverlayDialog defaults escapeManaged=true; DialogContent defaults escapeManaged=false
  assert.match(dialogSrc, /escapeManaged = true,/);
  assert.match(dialogSrc, /escapeManaged = false,/);
  assert.match(dialogSrc, /data-escape-managed=\{escapeManaged \? "true" : undefined\}/);

  // SettingsModal marks DialogContent with escapeManaged and inline restore alertdialog with data-escape-managed="true"
  assert.match(settingsSrc, /<DialogContent[\s\S]*?escapeManaged[\s\S]*?onEscapeKeyDown=/);
  assert.match(
    settingsSrc,
    /className="hi0-macset__inline-confirm-wrap"[\s\S]*?role="alertdialog"[\s\S]*?data-escape-managed="true"/,
  );

  // AgentModelsSettingsSection coordinates voice & provider removal confirmations via useEscapeLayer and marks both alertdialogs
  assert.match(
    agentModelsSrc,
    /useEscapeLayer\([\s\S]*?confirmRemoveVoice[\s\S]*?ESCAPE_LAYER_PRIORITY\.SETTINGS_CONFIRM/,
  );
  assert.match(
    agentModelsSrc,
    /useEscapeLayer\([\s\S]*?confirmRemoveId[\s\S]*?ESCAPE_LAYER_PRIORITY\.SETTINGS_CONFIRM/,
  );
  const managedAlertMatches = agentModelsSrc.match(
    /role="alertdialog"\s+data-escape-managed="true"/g,
  );
  assert.equal(managedAlertMatches?.length, 2);

  // HostFolderApprovalBanner remains non-modal (excluded by :not([aria-modal="false"]))
  assert.match(bannerSrc, /role="alertdialog"[\s\S]*?aria-modal="false"/);
});

test('SpaceQuickLookOverlay postMessage Escape guard requires mounted iframe window, !deleteConfirmOpen, and no higher Escape layer', () => {
  const fakeIframeWindow = {} as Window;
  const otherWindow = {} as Window;
  const escapePayload = { type: 'hi0-quicklook-escape' };

  // Valid message from mounted HTML preview iframe with no blockers closes Quick Look
  assert.equal(
    shouldCloseQuickLookFromMessage({
      data: escapePayload,
      source: fakeIframeWindow,
      iframeContentWindow: fakeIframeWindow,
      deleteConfirmOpen: false,
      higherEscapeLayerActive: false,
    }),
    true,
  );

  // Ignored when delete confirmation dialog is open
  assert.equal(
    shouldCloseQuickLookFromMessage({
      data: escapePayload,
      source: fakeIframeWindow,
      iframeContentWindow: fakeIframeWindow,
      deleteConfirmOpen: true,
      higherEscapeLayerActive: false,
    }),
    false,
  );

  // Ignored when a higher Escape layer (e.g. Settings or Launcher) is active
  assert.equal(
    shouldCloseQuickLookFromMessage({
      data: escapePayload,
      source: fakeIframeWindow,
      iframeContentWindow: fakeIframeWindow,
      deleteConfirmOpen: false,
      higherEscapeLayerActive: true,
    }),
    false,
  );

  // Ignored when no HTML preview iframe is mounted (null or undefined)
  assert.equal(
    shouldCloseQuickLookFromMessage({
      data: escapePayload,
      source: null,
      iframeContentWindow: null,
      deleteConfirmOpen: false,
      higherEscapeLayerActive: false,
    }),
    false,
  );
  assert.equal(
    shouldCloseQuickLookFromMessage({
      data: escapePayload,
      source: otherWindow,
      iframeContentWindow: undefined,
      deleteConfirmOpen: false,
      higherEscapeLayerActive: false,
    }),
    false,
  );

  // Ignored when ev.source does not strictly match the mounted iframe contentWindow
  assert.equal(
    shouldCloseQuickLookFromMessage({
      data: escapePayload,
      source: otherWindow,
      iframeContentWindow: fakeIframeWindow,
      deleteConfirmOpen: false,
      higherEscapeLayerActive: false,
    }),
    false,
  );

  // Ignored for unrelated message payloads
  assert.equal(
    shouldCloseQuickLookFromMessage({
      data: { type: 'other-message' },
      source: fakeIframeWindow,
      iframeContentWindow: fakeIframeWindow,
      deleteConfirmOpen: false,
      higherEscapeLayerActive: false,
    }),
    false,
  );

  // Verify SpaceQuickLookOverlay wires all three guards into shouldCloseQuickLookFromMessage
  const quickLookSrc = readFileSync(
    resolve(consoleRoot, 'src/components/SpaceQuickLookOverlay.tsx'),
    'utf8',
  );
  assert.match(
    quickLookSrc,
    /shouldCloseQuickLookFromMessage\(\{[\s\S]*?iframeContentWindow:\s*htmlIframeRef\.current\?\.contentWindow,[\s\S]*?deleteConfirmOpen,[\s\S]*?higherEscapeLayerActive:\s*hasHigherEscapeLayer\(ESCAPE_LAYER_PRIORITY\.QUICK_LOOK\),[\s\S]*?\}\)/,
  );
});

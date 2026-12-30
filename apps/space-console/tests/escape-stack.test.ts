import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  canCompanionDrawerHandleEscape,
  createEscapeStack,
  ESCAPE_LAYER_PRIORITY,
  ESCAPE_PASS_THROUGH,
} from '../src/lib/escape-stack';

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
  assert.equal(ESCAPE_LAYER_PRIORITY.DIALOG_MODAL, readTokenNum('--z-dialog'));
  assert.equal(ESCAPE_LAYER_PRIORITY.LAUNCHER, readTokenNum('--z-overlay-launcher'));
  assert.equal(ESCAPE_LAYER_PRIORITY.SETTINGS_CONFIRM, 4460);
  assert.equal(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, readTokenNum('--z-overlay-settings'));
  assert.equal(ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER, readTokenNum('--z-island-open'));
  assert.equal(ESCAPE_LAYER_PRIORITY.QUICK_LOOK, readTokenNum('--z-overlay-quicklook'));
  assert.equal(ESCAPE_LAYER_PRIORITY.ACTIVITY, readTokenNum('--z-overlay-activity'));
  assert.equal(ESCAPE_LAYER_PRIORITY.COMPANION_DRAWER, readTokenNum('--z-companion-drawer'));

  const companionDrawerCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/right-companion-drawer.css'),
    'utf8',
  );
  assert.match(
    companionDrawerCss,
    /\.hi0-companion-sheet\s*\{[\s\S]*?z-index:\s*var\(--z-companion-drawer\b/,
    'right-companion-drawer.css must derive .hi0-companion-sheet z-index from --z-companion-drawer',
  );

  assert.ok(ESCAPE_LAYER_PRIORITY.SYSTEM_CONTEXT_MENU > ESCAPE_LAYER_PRIORITY.ONBOARDING);
  assert.ok(ESCAPE_LAYER_PRIORITY.ONBOARDING > ESCAPE_LAYER_PRIORITY.DIALOG_MODAL);
  assert.ok(ESCAPE_LAYER_PRIORITY.DIALOG_MODAL > ESCAPE_LAYER_PRIORITY.LAUNCHER);
  assert.ok(ESCAPE_LAYER_PRIORITY.LAUNCHER > ESCAPE_LAYER_PRIORITY.SETTINGS_CONFIRM);
  assert.ok(ESCAPE_LAYER_PRIORITY.SETTINGS_CONFIRM > ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL);
  assert.ok(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL > ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER);
  assert.ok(ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER > ESCAPE_LAYER_PRIORITY.QUICK_LOOK);
  assert.ok(ESCAPE_LAYER_PRIORITY.QUICK_LOOK > ESCAPE_LAYER_PRIORITY.ACTIVITY);
  assert.ok(ESCAPE_LAYER_PRIORITY.ACTIVITY > ESCAPE_LAYER_PRIORITY.VOICE_BOOTSTRAP);
  assert.ok(ESCAPE_LAYER_PRIORITY.VOICE_BOOTSTRAP > ESCAPE_LAYER_PRIORITY.SPIRIT_ORB_DOCK);
  assert.ok(ESCAPE_LAYER_PRIORITY.SPIRIT_ORB_DOCK > ESCAPE_LAYER_PRIORITY.ARTIFACT_WORKBENCH);
  assert.ok(ESCAPE_LAYER_PRIORITY.ARTIFACT_WORKBENCH > ESCAPE_LAYER_PRIORITY.BROWSER_CONTEXT_MENU);
  assert.ok(ESCAPE_LAYER_PRIORITY.BROWSER_CONTEXT_MENU > ESCAPE_LAYER_PRIORITY.ARTIFACTS_LIBRARY);
  assert.ok(ESCAPE_LAYER_PRIORITY.ARTIFACTS_LIBRARY > ESCAPE_LAYER_PRIORITY.COMPANION_DRAWER);
  assert.ok(ESCAPE_LAYER_PRIORITY.COMPANION_DRAWER > ESCAPE_LAYER_PRIORITY.DELIVERABLE_MENU);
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
  const companionSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/RightCompanionDrawer.tsx'), 'utf8');
  const ctxMenuSrc = readFileSync(resolve(consoleRoot, 'src/SystemContextMenu.tsx'), 'utf8');

  // All six surfaces register with useEscapeLayer + matching priority
  assert.match(appSrc, /useEscapeLayer\(\s*launcherOpen && !launcherInteractionBlocked,\s*ESCAPE_LAYER_PRIORITY\.LAUNCHER/);
  assert.match(nativeMgrSrc, /useEscapeLayer\(isOpen,\s*ESCAPE_LAYER_PRIORITY\.ACTIVITY/);
  assert.match(settingsSrc, /useEscapeLayer\(\s*open && clearBrowserConfirmOpen,\s*ESCAPE_LAYER_PRIORITY\.SETTINGS_CONFIRM/);
  assert.match(settingsSrc, /useEscapeLayer\(\s*open && resetConfirmOpen,\s*ESCAPE_LAYER_PRIORITY\.SETTINGS_CONFIRM/);
  assert.match(settingsSrc, /useEscapeLayer\(open,\s*ESCAPE_LAYER_PRIORITY\.SETTINGS_MODAL/);
  assert.match(quickLookSrc, /useEscapeLayer\(Boolean\(activeMeta\) && !deleteConfirmOpen,\s*ESCAPE_LAYER_PRIORITY\.QUICK_LOOK/);
  assert.match(companionSrc, /useEscapeLayer\(open,\s*ESCAPE_LAYER_PRIORITY\.COMPANION_DRAWER/);
  assert.match(companionSrc, /if\s*\(!canCompanionDrawerHandleEscape\(\)\)\s*return\s+ESCAPE_PASS_THROUGH/);
  assert.match(ctxMenuSrc, /useEscapeLayer\(Boolean\(menu\),\s*ESCAPE_LAYER_PRIORITY\.SYSTEM_CONTEXT_MENU/);

  // No independent Escape keydown checks remain in the six migrated components
  for (const [name, src] of [
    ['App.tsx', appSrc],
    ['NativeAppManager.tsx', nativeMgrSrc],
    ['SettingsModal.tsx', settingsSrc],
    ['SpaceQuickLookOverlay.tsx', quickLookSrc],
    ['RightCompanionDrawer.tsx', companionSrc],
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

  // Non-Escape keyboard shortcuts remain intact while windowed system apps route Escape solely through useEscapeLayer
  assert.match(appSrc, /ev\.key\.toLowerCase\(\) === 'k'/);
  assert.match(settingsSrc, /<SystemWindow\b/);
  assert.match(quickLookSrc, /<SystemWindow\b/);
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

test('Programmatic stack.dispatch() unwinds overlays by priority and yields when empty or handler returns false', () => {
  const target = new FakeEventTarget();
  const stack = createEscapeStack(target);
  const dismissed: string[] = [];

  assert.equal(stack.dispatch(), false, 'dispatch on empty stack returns false');

  const unsubWorkbench = stack.register(ESCAPE_LAYER_PRIORITY.ARTIFACT_WORKBENCH, () => {
    dismissed.push('workbench');
    unsubWorkbench();
    return true;
  });
  const unsubPopover = stack.register(ESCAPE_LAYER_PRIORITY.ARTIFACT_INSPECTOR + 2, () => {
    dismissed.push('toolbar-popover');
    unsubPopover();
    return true;
  });
  const unsubSettings = stack.register(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, () => {
    dismissed.push('settings');
    unsubSettings();
    return true;
  });
  const unsubDialog = stack.register(ESCAPE_LAYER_PRIORITY.DIALOG_MODAL, () => {
    dismissed.push('share-dialog');
    unsubDialog();
    return true;
  });

  assert.equal(stack.dispatch(), true);
  assert.deepEqual(dismissed, ['share-dialog']);

  assert.equal(stack.dispatch(), true);
  assert.deepEqual(dismissed, ['share-dialog', 'settings']);

  assert.equal(stack.dispatch(), true);
  assert.deepEqual(dismissed, ['share-dialog', 'settings', 'toolbar-popover']);

  // Top layer yielding returns false without falling through to lower layers
  const unsubYield = stack.register(ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER, () => {
    dismissed.push('drawer-yield');
    return false;
  });
  assert.equal(stack.dispatch(), false);
  assert.deepEqual(dismissed, ['share-dialog', 'settings', 'toolbar-popover', 'drawer-yield']);
  unsubYield();

  assert.equal(stack.dispatch(), true);
  assert.deepEqual(dismissed, [
    'share-dialog',
    'settings',
    'toolbar-popover',
    'drawer-yield',
    'workbench',
  ]);
  assert.equal(stack.dispatch(), false);
});

test('Programmatic stack.dispatch() enforces data-keyboard-captured and Radix popper/dialog guards', () => {
  const target = new FakeEventTarget();
  const stack = createEscapeStack(target);
  const dismissed: string[] = [];

  const prevDocument = (globalThis as { document?: unknown }).document;
  try {
    let keyboardCaptured = false;
    let hasRadixPopper = false;
    let hasUnregisteredDialog = false;

    (globalThis as { document?: unknown }).document = {
      get activeElement() {
        return {
          closest(sel: string) {
            return keyboardCaptured && sel === '[data-keyboard-captured="true"]' ? {} : null;
          },
        };
      },
      querySelector(sel: string) {
        if (hasRadixPopper && sel.includes('data-radix-popper-content-wrapper')) {
          return {};
        }
        if (hasUnregisteredDialog && sel.includes('[role="dialog"]')) {
          return {};
        }
        return null;
      },
    };

    const unsubWorkbench = stack.register(ESCAPE_LAYER_PRIORITY.ARTIFACT_WORKBENCH, () => {
      dismissed.push('workbench');
      return true;
    });

    // 1. data-keyboard-captured="true" blocks programmatic dispatch
    keyboardCaptured = true;
    assert.equal(stack.dispatch(), false);
    assert.equal(dismissed.length, 0);
    keyboardCaptured = false;

    // 2. Open Radix popper menu/listbox blocks non-menu layers below 6100
    hasRadixPopper = true;
    assert.equal(stack.dispatch(), false);
    assert.equal(dismissed.length, 0);
    hasRadixPopper = false;

    // 3. Unregistered Radix dialog blocks layers below DIALOG_MODAL (5000)
    hasUnregisteredDialog = true;
    assert.equal(stack.dispatch(), false);
    assert.equal(dismissed.length, 0);

    // 4. Registered DIALOG_MODAL (5000) is NOT blocked by the < 5000 dialog DOM guard
    const unsubShareDialog = stack.register(ESCAPE_LAYER_PRIORITY.DIALOG_MODAL, () => {
      dismissed.push('share-dialog');
      unsubShareDialog();
      return true;
    });
    assert.equal(stack.dispatch(), true);
    assert.deepEqual(dismissed, ['share-dialog']);

    // 5. After dialog closes and is removed from DOM, workbench dismisses normally
    hasUnregisteredDialog = false;
    assert.equal(stack.dispatch(), true);
    assert.deepEqual(dismissed, ['share-dialog', 'workbench']);
    unsubWorkbench();
  } finally {
    if (prevDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  }
});

test('ArtifactsLibraryWindow registers ARTIFACTS_LIBRARY (4235) and unwinds after Settings, QuickLook, and SpiritOrbDock, and before CompanionDrawer', () => {
  const artLibSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactsLibraryWindow.tsx'),
    'utf8',
  );

  // ArtifactsLibraryWindow uses SystemWindow with ARTIFACTS_LIBRARY escape layer priority (4235)
  assert.match(artLibSrc, /<SystemWindow\b/);
  assert.equal(ESCAPE_LAYER_PRIORITY.ARTIFACTS_LIBRARY, 4235);

  // Ranks strictly below SettingsModal, QuickLook, and SpiritOrbDock, and strictly above RightCompanionDrawer (COMPANION_DRAWER)
  assert.ok(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL > ESCAPE_LAYER_PRIORITY.ARTIFACTS_LIBRARY);
  assert.ok(ESCAPE_LAYER_PRIORITY.QUICK_LOOK > ESCAPE_LAYER_PRIORITY.ARTIFACTS_LIBRARY);
  assert.ok(ESCAPE_LAYER_PRIORITY.SPIRIT_ORB_DOCK > ESCAPE_LAYER_PRIORITY.ARTIFACTS_LIBRARY);
  assert.ok(ESCAPE_LAYER_PRIORITY.ARTIFACTS_LIBRARY > ESCAPE_LAYER_PRIORITY.COMPANION_DRAWER);

  // Component registers ARTIFACTS_LIBRARY (not LAUNCHER)
  assert.match(artLibSrc, /useEscapeLayer\(open,\s*ESCAPE_LAYER_PRIORITY\.ARTIFACTS_LIBRARY/);
  assert.doesNotMatch(artLibSrc, /ESCAPE_LAYER_PRIORITY\.LAUNCHER/);

  // Escape stack dismisses foreground overlays before RightCompanionDrawer
  const target = new FakeEventTarget();
  const stack = createEscapeStack(target);
  const dismissed: string[] = [];

  const unsubCompanion = stack.register(ESCAPE_LAYER_PRIORITY.COMPANION_DRAWER, () => {
    dismissed.push('right-companion');
    unsubCompanion();
  });
  const unsubArtLib = stack.register(ESCAPE_LAYER_PRIORITY.ARTIFACTS_LIBRARY, () => {
    dismissed.push('artifacts-library');
    unsubArtLib();
  });
  const unsubSpirit = stack.register(ESCAPE_LAYER_PRIORITY.SPIRIT_ORB_DOCK, () => {
    dismissed.push('spirit-orb-dock');
    unsubSpirit();
  });
  const unsubQuickLook = stack.register(ESCAPE_LAYER_PRIORITY.QUICK_LOOK, () => {
    dismissed.push('quick-look');
    unsubQuickLook();
  });
  const unsubSettings = stack.register(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, () => {
    dismissed.push('settings-modal');
    unsubSettings();
  });

  for (let i = 0; i < 5; i += 1) {
    const res = dispatchKey(target, 'Escape');
    assert.equal(res.defaultPrevented, true);
  }

  assert.deepEqual(dismissed, [
    'settings-modal',
    'quick-look',
    'spirit-orb-dock',
    'artifacts-library',
    'right-companion',
  ]);
});

test('RightCompanionDrawer unwinds after foreground overlays (QuickLook, Activity, SpiritOrbDock, ArtifactWorkbench, ArtifactsLibrary)', () => {
  const target = new FakeEventTarget();
  const stack = createEscapeStack(target);
  const dismissed: string[] = [];

  const unsubCompanion = stack.register(ESCAPE_LAYER_PRIORITY.COMPANION_DRAWER, () => {
    dismissed.push('companion-drawer');
    unsubCompanion();
    return true;
  });
  const unsubArtLib = stack.register(ESCAPE_LAYER_PRIORITY.ARTIFACTS_LIBRARY, () => {
    dismissed.push('artifacts-library');
    unsubArtLib();
    return true;
  });
  const unsubWorkbench = stack.register(ESCAPE_LAYER_PRIORITY.ARTIFACT_WORKBENCH, () => {
    dismissed.push('artifact-workbench');
    unsubWorkbench();
    return true;
  });
  const unsubSpirit = stack.register(ESCAPE_LAYER_PRIORITY.SPIRIT_ORB_DOCK, () => {
    dismissed.push('spirit-orb-dock');
    unsubSpirit();
    return true;
  });
  const unsubActivity = stack.register(ESCAPE_LAYER_PRIORITY.ACTIVITY, () => {
    dismissed.push('activity');
    unsubActivity();
    return true;
  });
  const unsubQuickLook = stack.register(ESCAPE_LAYER_PRIORITY.QUICK_LOOK, () => {
    dismissed.push('quick-look');
    unsubQuickLook();
    return true;
  });

  for (let i = 0; i < 6; i += 1) {
    const res = dispatchKey(target, 'Escape');
    assert.equal(res.defaultPrevented, true);
  }

  assert.deepEqual(dismissed, [
    'quick-look',
    'activity',
    'spirit-orb-dock',
    'artifact-workbench',
    'artifacts-library',
    'companion-drawer',
  ]);
});

test('RightCompanionDrawer focus-aware Escape closes on drawer/neutral focus and passes through for external surfaces', () => {
  const target = new FakeEventTarget();
  const stack = createEscapeStack(target);

  const prevDocument = (globalThis as { document?: unknown }).document;
  try {
    const fakeBody = {
      closest: () => null,
    };
    const fakeDocEl = {
      closest: () => null,
    };
    let activeElement: unknown = null;

    (globalThis as { document?: unknown }).document = {
      body: fakeBody,
      documentElement: fakeDocEl,
      get activeElement() {
        return activeElement;
      },
      querySelector: () => null,
    };

    const makeFocusedEl = (matchedSelectors: readonly string[]) => ({
      closest(sel: string) {
        return matchedSelectors.includes(sel) ? {} : null;
      },
    });

    // 1. Neutral focus (null, document.body, document.documentElement) allows drawer dismissal
    activeElement = null;
    assert.equal(canCompanionDrawerHandleEscape(), true);
    activeElement = fakeBody;
    assert.equal(canCompanionDrawerHandleEscape(), true);
    activeElement = fakeDocEl;
    assert.equal(canCompanionDrawerHandleEscape(), true);

    // 2. Focus inside [data-companion-drawer="true"] closes only the drawer while side-by-side SystemWindow passes through
    let systemWindowOpen = true;
    let companionOpen = true;
    const unsubSystemWindow = stack.register(ESCAPE_LAYER_PRIORITY.ARTIFACTS_LIBRARY, () => {
      const active = (globalThis as { document: { activeElement: { closest?: (s: string) => unknown } | null } }).document.activeElement;
      if (!active?.closest?.('[data-system-window]')) return ESCAPE_PASS_THROUGH;
      systemWindowOpen = false;
      unsubSystemWindow();
      return true;
    });
    const unsubCompanion = stack.register(ESCAPE_LAYER_PRIORITY.COMPANION_DRAWER, () => {
      if (!canCompanionDrawerHandleEscape()) return ESCAPE_PASS_THROUGH;
      companionOpen = false;
      unsubCompanion();
      return true;
    });

    activeElement = makeFocusedEl(['[data-companion-drawer="true"]']);
    assert.equal(canCompanionDrawerHandleEscape(), true);
    const drawerRes = dispatchKey(target, 'Escape');
    assert.equal(drawerRes.defaultPrevented, true);
    assert.equal(companionOpen, false, 'drawer should close when focus is inside it');
    assert.equal(systemWindowOpen, true, 'side-by-side SystemWindow should stay open');

    // 3. Focus inside a guest app or Hi0BrowserWindow passes through without closing RightCompanionDrawer
    companionOpen = true;
    let browserHandled = false;
    const unsubCompanion2 = stack.register(ESCAPE_LAYER_PRIORITY.COMPANION_DRAWER, () => {
      if (!canCompanionDrawerHandleEscape()) return ESCAPE_PASS_THROUGH;
      companionOpen = false;
      unsubCompanion2();
      return true;
    });
    const unsubBrowser = stack.register(ESCAPE_LAYER_PRIORITY.BROWSER_WINDOW, () => {
      browserHandled = true;
      return true;
    });

    // Focus in guest app / browser window (neither drawer nor system window)
    activeElement = makeFocusedEl(['.hi0-browser-win']);
    assert.equal(canCompanionDrawerHandleEscape(), false);
    const browserRes = dispatchKey(target, 'Escape');
    assert.equal(browserRes.defaultPrevented, true);
    assert.equal(companionOpen, true, 'drawer must remain open when browser/guest app has focus');
    assert.equal(browserHandled, true, 'Escape must pass through to lower browser layer');

    // Without a lower Escape layer, guest app focus yields unhandled so the guest app receives Escape
    unsubBrowser();
    activeElement = makeFocusedEl(['.hi0-guest-terminal']);
    assert.equal(canCompanionDrawerHandleEscape(), false);
    const guestRes = dispatchKey(target, 'Escape');
    assert.equal(guestRes.defaultPrevented, false);
    assert.equal(companionOpen, true, 'drawer must remain open when guest app has focus');

    unsubCompanion2();
    unsubSystemWindow();
  } finally {
    if (prevDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  }
});

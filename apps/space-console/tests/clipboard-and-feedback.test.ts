import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyTextToClipboard } from '../src/lib/clipboard';
import {
  appendToastWithCap,
  createToastTimerController,
  resolveToastDurationMs,
} from '../src/lib/action-feedback';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = join(__dirname, '../src');

function walkSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...walkSourceFiles(full));
    } else if (full.endsWith('.ts') || full.endsWith('.tsx')) {
      results.push(full);
    }
  }
  return results;
}

test('copyTextToClipboard returns false for empty text without touching clipboard', async () => {
  const ok = await copyTextToClipboard('');
  assert.equal(ok, false);
});

test('copyTextToClipboard uses navigator.clipboard.writeText when available and resolves true', async () => {
  const origDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let written = '';
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (text: string) => {
          written = text;
        },
      },
    },
  });
  try {
    const ok = await copyTextToClipboard('hello-hi0');
    assert.equal(ok, true);
    assert.equal(written, 'hello-hi0');
  } finally {
    if (origDescriptor) {
      Object.defineProperty(globalThis, 'navigator', origDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
  }
});

test('copyTextToClipboard falls back to textarea execCommand copy when navigator.clipboard.writeText rejects', async () => {
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');

  let appended = false;
  let removed = false;
  let selected = false;
  let execCommandCalledWith = '';

  const fakeTextarea: Record<string, unknown> = {
    value: '',
    style: {},
    parentNode: null,
    setAttribute: () => undefined,
    select: () => {
      selected = true;
    },
  };
  const fakeBody = {
    appendChild: (node: Record<string, unknown>) => {
      appended = true;
      node.parentNode = fakeBody;
      return node;
    },
    removeChild: (node: Record<string, unknown>) => {
      removed = true;
      node.parentNode = null;
      return node;
    },
  };

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText: async () => {
          throw new Error('NotAllowedError');
        },
      },
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      body: fakeBody,
      createElement: () => fakeTextarea,
      execCommand: (cmd: string) => {
        execCommandCalledWith = cmd;
        return true;
      },
    },
  });

  try {
    const ok = await copyTextToClipboard('fallback-secret');
    assert.equal(ok, true);
    assert.equal(fakeTextarea.value, 'fallback-secret');
    assert.equal(appended, true);
    assert.equal(selected, true);
    assert.equal(execCommandCalledWith, 'copy');
    assert.equal(removed, true);
  } finally {
    if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
    else delete (globalThis as Record<string, unknown>).navigator;
    if (origDoc) Object.defineProperty(globalThis, 'document', origDoc);
    else delete (globalThis as Record<string, unknown>).document;
  }
});

test('copyTextToClipboard returns false without throwing when both Clipboard API and execCommand fail', async () => {
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');

  let removed = false;
  const fakeTextarea: Record<string, unknown> = {
    value: '',
    style: {},
    parentNode: null,
    setAttribute: () => undefined,
    select: () => undefined,
  };
  const fakeBody = {
    appendChild: (node: Record<string, unknown>) => {
      node.parentNode = fakeBody;
      return node;
    },
    removeChild: (node: Record<string, unknown>) => {
      removed = true;
      node.parentNode = null;
      return node;
    },
  };

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText: async () => {
          throw new Error('NotAllowedError');
        },
      },
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      body: fakeBody,
      createElement: () => fakeTextarea,
      execCommand: () => false,
    },
  });

  try {
    const ok = await copyTextToClipboard('cannot-copy');
    assert.equal(ok, false);
    assert.equal(removed, true);
  } finally {
    if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
    else delete (globalThis as Record<string, unknown>).navigator;
    if (origDoc) Object.defineProperty(globalThis, 'document', origDoc);
    else delete (globalThis as Record<string, unknown>).document;
  }
});

test('all clipboard writes in space-console go through src/lib/clipboard.ts', () => {
  const files = walkSourceFiles(SRC_DIR);
  const normSrcDir = SRC_DIR.replace(/\\/g, '/');
  const offenders: string[] = [];
  for (const file of files) {
    const norm = file.replace(/\\/g, '/');
    if (norm.endsWith('/lib/clipboard.ts')) continue;
    const src = readFileSync(file, 'utf8');
    if (/navigator\.clipboard\??\.writeText/.test(src)) {
      offenders.push(norm.replace(`${normSrcDir}/`, ''));
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Direct navigator.clipboard.writeText calls found outside lib/clipboard.ts: ${offenders.join(', ')}`,
  );
});

test('no openInFinder caller discards the returned boolean with bare void openInFinder(...)', () => {
  const files = walkSourceFiles(SRC_DIR);
  const normSrcDir = SRC_DIR.replace(/\\/g, '/');
  const offenders: string[] = [];
  for (const file of files) {
    const norm = file.replace(/\\/g, '/');
    if (norm.endsWith('/settings/space-types.ts')) continue;
    const src = readFileSync(file, 'utf8');
    if (/void\s+openInFinder\([^)]*\)\s*[;})]/.test(src)) {
      offenders.push(norm.replace(`${normSrcDir}/`, ''));
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Unchecked void openInFinder(...) calls found in: ${offenders.join(', ')}`,
  );
});

test('optimistic state rollback and global ActionFeedbackProvider are wired across settings and desktop controls', () => {
  const mainSrc = readFileSync(join(SRC_DIR, 'main.tsx'), 'utf8');
  assert.match(mainSrc, /<ActionFeedbackProvider>/, 'main.tsx must wrap App in ActionFeedbackProvider');

  const networkSrc = readFileSync(join(SRC_DIR, 'settings/NetworkSettingsSection.tsx'), 'utf8');
  assert.match(networkSrc, /const prevMode = egressMode;/, 'saveNetworkPolicy must snapshot egressMode');
  assert.match(networkSrc, /const prevDomains = allowedDomains;/, 'saveNetworkPolicy must snapshot allowedDomains');
  assert.match(networkSrc, /setHubEgressMode\(prevMode\)/, 'saveNetworkPolicy must roll back hub egress mode');

  const settingsModalSrc = readFileSync(join(SRC_DIR, 'settings/SettingsModal.tsx'), 'utf8');
  assert.match(settingsModalSrc, /const prevLocale = locale;/, 'handleSelectLanguage must snapshot locale');
  assert.match(settingsModalSrc, /await setLocale\(prevLocale, \{ persist: false \}\)/, 'handleSelectLanguage must roll back locale on failure');
  assert.match(settingsModalSrc, /feedback\.updateCheckFailed/, 'handleCheckUpdate must surface warning on manual check failure');

  const appSrc = readFileSync(join(SRC_DIR, 'App.tsx'), 'utf8');
  assert.match(appSrc, /useActionFeedback\(\)/, 'App.tsx must use ActionFeedbackContext');
  assert.match(appSrc, /const prevWallpaperUrl = customWallpaperUrl;/, 'handleRemoveCustomWallpaper must snapshot wallpaper');
  assert.match(appSrc, /feedback\.agentControlFailed/, 'App.tsx agent control handlers must warn on failure');
  assert.match(appSrc, /feedback\.wallpaperUploadFailed/, 'handleWallpaperFile must warn on failure');

  const drawerSrc = readFileSync(join(SRC_DIR, 'agent-island/AgentActivityDrawer.tsx'), 'utf8');
  assert.match(drawerSrc, /feedback\.allowDomainFailed/, 'handleAllowBlockedDomain must warn on failure');
});

test('WlandStage bridges guest clipboard reads through copyTextToClipboard and skips sync during agent control', () => {
  const stageSrc = readFileSync(join(SRC_DIR, 'WlandStage.tsx'), 'utf8');

  // Preserve Wayland clipboard isolation and explicit host-to-guest paste
  assert.match(stageSrc, /clipboard:\s*false/, 'WlandStage must keep clipboard: false in createWland');
  assert.match(
    stageSrc,
    /el\.addEventListener\('paste',\s*onExplicitPaste,\s*true\)/,
    'WlandStage must preserve onExplicitPaste listener',
  );

  // Route all host clipboard writes through copyTextToClipboard (single-writer invariant)
  assert.match(
    stageSrc,
    /import\s*\{\s*copyTextToClipboard\s*\}\s*from\s*'\.\/lib\/clipboard'/,
    'WlandStage must import copyTextToClipboard from ./lib/clipboard',
  );
  assert.match(
    stageSrc,
    /await copyTextToClipboard\(text\)/,
    'WlandStage must write guest clipboard text via copyTextToClipboard',
  );
  assert.doesNotMatch(
    stageSrc,
    /navigator\.clipboard\??\.writeText/,
    'WlandStage must not call navigator.clipboard.writeText directly',
  );

  // Fetch /api/clipboard with cache: no-store and retry once on empty/unchanged text
  assert.match(
    stageSrc,
    /hubFetch\('\/api\/clipboard',\s*\{\s*cache:\s*'no-store'\s*\}\)/,
    'WlandStage must fetch /api/clipboard with cache: no-store',
  );
  assert.match(
    stageSrc,
    /attempt === 0 && \(!text \|\| text === lastSyncedGuestClipboard\)/,
    'WlandStage must retry once when guest clipboard text is empty or unchanged',
  );

  // Guard handlers and async sync against agent control and re-entrant copy events
  assert.match(
    stageSrc,
    /const onExplicitCopyOrCut = \(\) => \{\s*if \(cancelled \|\| !instance \|\| isAgentControlRef\.current \|\| isSyncingHostClipboard\) return;/,
    'onExplicitCopyOrCut must skip sync during agent control or re-entrant writes',
  );
  assert.match(
    stageSrc,
    /const onCopyShortcutKeyDown = \(ev: KeyboardEvent\) => \{\s*if \(cancelled \|\| !instance \|\| isAgentControlRef\.current \|\| isSyncingHostClipboard\) return;/,
    'onCopyShortcutKeyDown must skip sync during agent control or re-entrant writes',
  );
  assert.match(
    stageSrc,
    /const runGuestClipboardSync = async \(seq: number, attempt: number\): Promise<void> => \{\s*if \(cancelled \|\| !instance \|\| isAgentControlRef\.current \|\| seq !== clipboardSyncSeq\)/,
    'runGuestClipboardSync must abort if agent control becomes active',
  );

  // Register and clean up copy, cut, and keydown listeners + pending timers
  assert.match(stageSrc, /el\.addEventListener\('copy',\s*onExplicitCopyOrCut,\s*true\)/);
  assert.match(stageSrc, /el\.addEventListener\('cut',\s*onExplicitCopyOrCut,\s*true\)/);
  assert.match(stageSrc, /el\.addEventListener\('keydown',\s*onCopyShortcutKeyDown,\s*true\)/);
  assert.match(stageSrc, /el\.removeEventListener\('copy',\s*onExplicitCopyOrCut,\s*true\)/);
  assert.match(stageSrc, /el\.removeEventListener\('cut',\s*onExplicitCopyOrCut,\s*true\)/);
  assert.match(stageSrc, /el\.removeEventListener\('keydown',\s*onCopyShortcutKeyDown,\s*true\)/);
  assert.match(stageSrc, /if \(clipboardSyncTimer !== undefined\) \{\s*window\.clearTimeout\(clipboardSyncTimer\);/);
});

test('resolveToastDurationMs defaults warnings to persistent (0ms) while keeping info/success timed', () => {
  assert.equal(resolveToastDurationMs('warning'), 0);
  assert.equal(resolveToastDurationMs('info'), 5500);
  assert.equal(resolveToastDurationMs('success'), 5500);
  // Explicit caller durations continue to be respected
  assert.equal(resolveToastDurationMs('warning', 4000), 4000);
  assert.equal(resolveToastDurationMs('info', 0), 0);
  assert.equal(resolveToastDurationMs('success', 9000), 9000);
});

test('createToastTimerController pauses and resumes from remaining time with 1500ms floor and multi-reason support', () => {
  let nowMs = 1000;
  let nextHandle = 1;
  const scheduled = new Map<number, { cb: () => void; delay: number; cleared: boolean }>();
  const expired: string[] = [];

  const controller = createToastTimerController({
    onExpire: (id) => expired.push(id),
    now: () => nowMs,
    setTimeoutFn: (cb, ms) => {
      const handle = nextHandle++;
      scheduled.set(handle, { cb, delay: ms, cleared: false });
      return handle as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn: (handle) => {
      const entry = scheduled.get(handle as unknown as number);
      if (entry) entry.cleared = true;
    },
  });

  // Persistent warning (durationMs = 0) creates no timer
  controller.schedule('warn-1', 0);
  assert.equal(controller.getEntry('warn-1'), undefined);
  assert.equal(controller.size(), 0);

  // Timed info toast schedules for 5500ms
  controller.schedule('info-1', 5500);
  assert.equal(controller.size(), 1);
  const firstHandle = controller.getEntry('info-1')?.timeoutId as unknown as number;
  assert.equal(scheduled.get(firstHandle)?.delay, 5500);

  // Advance 2000ms and pause on hover -> 3500ms remaining
  nowMs += 2000;
  controller.pause('info-1', 'hover');
  assert.equal(scheduled.get(firstHandle)?.cleared, true);
  assert.equal(controller.getEntry('info-1')?.remainingMs, 3500);
  assert.equal(controller.getEntry('info-1')?.timeoutId, null);

  // Add focus pause while hovered; leaving hover must keep timer paused
  nowMs += 500;
  controller.pause('info-1', 'focus');
  controller.resume('info-1', 'hover');
  assert.equal(controller.getEntry('info-1')?.timeoutId, null);
  assert.equal(controller.getEntry('info-1')?.pauseReasons.has('focus'), true);

  // Clearing focus resumes with remaining 3500ms
  controller.resume('info-1', 'focus');
  const secondHandle = controller.getEntry('info-1')?.timeoutId as unknown as number;
  assert.notEqual(secondHandle, null);
  assert.equal(scheduled.get(secondHandle)?.delay, 3500);

  // Advance 3200ms (only 300ms left), pause on visibility, then resume -> clamped to 1500ms floor
  nowMs += 3200;
  controller.pauseAll('visibility');
  assert.equal(scheduled.get(secondHandle)?.cleared, true);
  assert.equal(controller.getEntry('info-1')?.remainingMs, 300);

  nowMs += 10_000;
  controller.resumeAll('visibility');
  const thirdHandle = controller.getEntry('info-1')?.timeoutId as unknown as number;
  assert.equal(scheduled.get(thirdHandle)?.delay, 1500);

  // Firing the resumed timer expires the toast and cleans up the map
  scheduled.get(thirdHandle)?.cb();
  assert.deepEqual(expired, ['info-1']);
  assert.equal(controller.size(), 0);
});

test('appendToastWithCap reports evicted IDs and controller clears timers on cap eviction and clearAll', () => {
  const clearedHandles: number[] = [];
  let nextHandle = 1;
  const controller = createToastTimerController({
    onExpire: () => undefined,
    setTimeoutFn: () => (nextHandle++) as unknown as ReturnType<typeof setTimeout>,
    clearTimeoutFn: (handle) => {
      clearedHandles.push(handle as unknown as number);
    },
  });

  let list: Array<{ id: string; title: string; tone: 'info' | 'success' | 'warning' }> = [];
  for (const id of ['t1', 't2', 't3', 't4']) {
    const { next, evictedIds } = appendToastWithCap(list, { id, title: id, tone: 'info' });
    for (const evictedId of evictedIds) {
      controller.clear(evictedId);
    }
    list = next;
    controller.schedule(id, 5500);
  }

  assert.deepEqual(
    list.map((t) => t.id),
    ['t2', 't3', 't4'],
  );
  assert.equal(controller.getEntry('t1'), undefined);
  assert.equal(controller.size(), 3);
  assert.deepEqual(clearedHandles, [1]);

  controller.clearAll();
  assert.equal(controller.size(), 0);
  assert.deepEqual(clearedHandles, [1, 2, 3, 4]);
});

test('DesktopToastLayer and App.tsx wire hover/focus pause handlers and persistent warning defaults', () => {
  const layerSrc = readFileSync(join(SRC_DIR, 'agent-island/DesktopToastLayer.tsx'), 'utf8');
  assert.match(layerSrc, /onPauseToast\?: \(id: string\) => void/);
  assert.match(layerSrc, /onResumeToast\?: \(id: string\) => void/);
  assert.match(layerSrc, /onPointerEnter=\{\(\) => handlePointerEnter\(toast\.id\)\}/);
  assert.match(layerSrc, /onPointerLeave=\{\(\) => handlePointerLeave\(toast\.id\)\}/);
  assert.match(layerSrc, /onFocusCapture=\{\(\) => handleFocusCapture\(toast\.id\)\}/);
  assert.match(layerSrc, /onBlurCapture=\{\(event\) => handleBlurCapture\(toast\.id, event\)\}/);
  assert.match(layerSrc, /event\.currentTarget\.contains\(event\.relatedTarget as Node \| null\)/);

  const feedbackSrc = readFileSync(join(SRC_DIR, 'lib/action-feedback.tsx'), 'utf8');
  assert.match(feedbackSrc, /document\.visibilityState === 'hidden'/);
  assert.match(feedbackSrc, /document\.addEventListener\('visibilitychange'/);
  assert.match(feedbackSrc, /durationMs = 0/);

  const appSrc = readFileSync(join(SRC_DIR, 'App.tsx'), 'utf8');
  assert.match(appSrc, /onPauseToast=\{pauseToast\}/);
  assert.match(appSrc, /onResumeToast=\{resumeToast\}/);
  assert.match(appSrc, /\(toast: DesktopToastInput, durationMs\?: number\)/);
  assert.doesNotMatch(appSrc, /toastFailedTitle[\s\S]{0,200}7500/);
  assert.doesNotMatch(appSrc, /toastPartialTitle[\s\S]{0,260}7500/);
});

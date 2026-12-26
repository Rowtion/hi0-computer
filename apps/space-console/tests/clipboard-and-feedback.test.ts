import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyTextToClipboard } from '../src/lib/clipboard';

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

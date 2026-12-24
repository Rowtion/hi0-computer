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
  const offenders: string[] = [];
  for (const file of files) {
    if (file.endsWith('/lib/clipboard.ts')) continue;
    const src = readFileSync(file, 'utf8');
    if (/navigator\.clipboard\??\.writeText/.test(src)) {
      offenders.push(file.replace(`${SRC_DIR}/`, ''));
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
  const offenders: string[] = [];
  for (const file of files) {
    if (file.endsWith('/settings/space-types.ts')) continue;
    const src = readFileSync(file, 'utf8');
    if (/void\s+openInFinder\([^)]*\)\s*[;})]/.test(src)) {
      offenders.push(file.replace(`${SRC_DIR}/`, ''));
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
  assert.match(
    mainSrc,
    /<ActionFeedbackProvider>/,
    'main.tsx must wrap App in ActionFeedbackProvider',
  );

  const networkSrc = readFileSync(join(SRC_DIR, 'settings/NetworkSettingsSection.tsx'), 'utf8');
  assert.match(
    networkSrc,
    /const prevMode = egressMode;/,
    'saveNetworkPolicy must snapshot egressMode',
  );
  assert.match(
    networkSrc,
    /const prevDomains = allowedDomains;/,
    'saveNetworkPolicy must snapshot allowedDomains',
  );
  assert.match(
    networkSrc,
    /setHubEgressMode\(prevMode\)/,
    'saveNetworkPolicy must roll back hub egress mode',
  );

  const settingsModalSrc = readFileSync(join(SRC_DIR, 'settings/SettingsModal.tsx'), 'utf8');
  assert.match(
    settingsModalSrc,
    /const prevLocale = locale;/,
    'handleSelectLanguage must snapshot locale',
  );
  assert.match(
    settingsModalSrc,
    /await setLocale\(prevLocale, \{ persist: false \}\)/,
    'handleSelectLanguage must roll back locale on failure',
  );
  assert.match(
    settingsModalSrc,
    /feedback\.updateCheckFailed/,
    'handleCheckUpdate must surface warning on manual check failure',
  );

  const appSrc = readFileSync(join(SRC_DIR, 'App.tsx'), 'utf8');
  assert.match(appSrc, /useActionFeedback\(\)/, 'App.tsx must use ActionFeedbackContext');
  assert.match(
    appSrc,
    /const prevWallpaperUrl = customWallpaperUrl;/,
    'handleRemoveCustomWallpaper must snapshot wallpaper',
  );
  assert.match(
    appSrc,
    /feedback\.agentControlFailed/,
    'App.tsx agent control handlers must warn on failure',
  );
  assert.match(
    appSrc,
    /feedback\.wallpaperUploadFailed/,
    'handleWallpaperFile must warn on failure',
  );

  const drawerSrc = readFileSync(join(SRC_DIR, 'agent-island/AgentActivityDrawer.tsx'), 'utf8');
  assert.match(
    drawerSrc,
    /feedback\.allowDomainFailed/,
    'handleAllowBlockedDomain must warn on failure',
  );
});

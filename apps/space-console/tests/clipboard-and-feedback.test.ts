import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  convertImageBlobToPng,
  copyImageToClipboard,
  copyTextToClipboard,
  extractPastedImageBlob,
  MAX_CLIPBOARD_IMAGE_BYTES,
} from '../src/lib/clipboard';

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

test('copyImageToClipboard writes image/png via navigator.clipboard.write and enforces 16 MiB cap', async () => {
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const origClipboardItem = Object.getOwnPropertyDescriptor(globalThis, 'ClipboardItem');
  let writtenItems: unknown[] = [];

  class FakeClipboardItem {
    readonly items: Record<string, Blob>;
    constructor(items: Record<string, Blob>) {
      this.items = items;
    }
  }

  Object.defineProperty(globalThis, 'ClipboardItem', {
    configurable: true,
    value: FakeClipboardItem,
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        write: async (items: unknown[]) => {
          writtenItems = items;
        },
      },
    },
  });

  try {
    const emptyResult = await copyImageToClipboard(new Blob([], { type: 'image/png' }));
    assert.deepEqual(emptyResult, { ok: false, reason: 'write_failed' });
    assert.equal(writtenItems.length, 0);

    const pngBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });
    const okResult = await copyImageToClipboard(pngBlob);
    assert.deepEqual(okResult, { ok: true });
    assert.equal(writtenItems.length, 1);
    const writtenItem = writtenItems[0] as FakeClipboardItem;
    assert.ok(writtenItem.items['image/png']);
    assert.equal(writtenItem.items['image/png'].type, 'image/png');

    const oversized = { size: MAX_CLIPBOARD_IMAGE_BYTES + 1, type: 'image/png' } as Blob;
    const tooLargeResult = await copyImageToClipboard(oversized);
    assert.deepEqual(tooLargeResult, { ok: false, reason: 'too_large' });
  } finally {
    if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
    else delete (globalThis as Record<string, unknown>).navigator;
    if (origClipboardItem) Object.defineProperty(globalThis, 'ClipboardItem', origClipboardItem);
    else delete (globalThis as Record<string, unknown>).ClipboardItem;
  }
});

test('copyImageToClipboard distinguishes api_unsupported, permission_or_gesture_blocked, and write_failed', async () => {
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const origClipboardItem = Object.getOwnPropertyDescriptor(globalThis, 'ClipboardItem');
  const pngBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });

  class FakeClipboardItem {
    readonly items: Record<string, Blob>;
    constructor(items: Record<string, Blob>) {
      this.items = items;
    }
  }

  try {
    // Missing ClipboardItem / navigator.clipboard.write -> api_unsupported
    delete (globalThis as Record<string, unknown>).ClipboardItem;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {},
    });
    assert.deepEqual(await copyImageToClipboard(pngBlob), {
      ok: false,
      reason: 'api_unsupported',
    });

    // NotAllowedError -> permission_or_gesture_blocked
    Object.defineProperty(globalThis, 'ClipboardItem', {
      configurable: true,
      value: FakeClipboardItem,
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          write: async () => {
            const err = new Error('Document is not focused.');
            err.name = 'NotAllowedError';
            throw err;
          },
        },
      },
    });
    assert.deepEqual(await copyImageToClipboard(pngBlob), {
      ok: false,
      reason: 'permission_or_gesture_blocked',
    });

    // Generic error -> write_failed
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          write: async () => {
            throw new Error('Unexpected OS clipboard error');
          },
        },
      },
    });
    assert.deepEqual(await copyImageToClipboard(pngBlob), {
      ok: false,
      reason: 'write_failed',
    });
  } finally {
    if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
    else delete (globalThis as Record<string, unknown>).navigator;
    if (origClipboardItem) Object.defineProperty(globalThis, 'ClipboardItem', origClipboardItem);
    else delete (globalThis as Record<string, unknown>).ClipboardItem;
  }
});

test('convertImageBlobToPng distinguishes too_large, unsupported_format, dimensions_exceeded, and decode_failed', async () => {
  const origCreateImageBitmap = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  const origOffscreenCanvas = Object.getOwnPropertyDescriptor(globalThis, 'OffscreenCanvas');

  try {
    // Empty blob -> decode_failed
    assert.deepEqual(await convertImageBlobToPng(new Blob([], { type: 'image/jpeg' })), {
      ok: false,
      reason: 'decode_failed',
    });

    // Oversized input (> 32 MiB) -> too_large
    const oversizedInput = { size: MAX_CLIPBOARD_IMAGE_BYTES * 2 + 1, type: 'image/jpeg' } as Blob;
    assert.deepEqual(await convertImageBlobToPng(oversizedInput), {
      ok: false,
      reason: 'too_large',
    });

    // Oversized PNG (> 16 MiB) -> too_large
    const oversizedPng = { size: MAX_CLIPBOARD_IMAGE_BYTES + 1, type: 'image/png' } as Blob;
    assert.deepEqual(await convertImageBlobToPng(oversizedPng), {
      ok: false,
      reason: 'too_large',
    });

    // Valid PNG passes through directly
    const validPng = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });
    const pngResult = await convertImageBlobToPng(validPng);
    assert.equal(pngResult.ok, true);
    if (pngResult.ok) {
      assert.equal(pngResult.blob, validPng);
    }

    // Unsupported MIME type -> unsupported_format
    const svgBlob = new Blob(['<svg></svg>'], { type: 'image/svg+xml' });
    assert.deepEqual(await convertImageBlobToPng(svgBlob), {
      ok: false,
      reason: 'unsupported_format',
    });

    // Dimensions > 8192px -> dimensions_exceeded (and closes bitmap)
    let closed = false;
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      value: async () => ({
        width: 9000,
        height: 1000,
        close: () => {
          closed = true;
        },
      }),
    });
    const jpegBlob = new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: 'image/jpeg' });
    assert.deepEqual(await convertImageBlobToPng(jpegBlob), {
      ok: false,
      reason: 'dimensions_exceeded',
    });
    assert.equal(closed, true);

    // Total pixels > 33,554,432 -> dimensions_exceeded
    closed = false;
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      value: async () => ({
        width: 7000,
        height: 5000,
        close: () => {
          closed = true;
        },
      }),
    });
    assert.deepEqual(await convertImageBlobToPng(jpegBlob), {
      ok: false,
      reason: 'dimensions_exceeded',
    });
    assert.equal(closed, true);

    // Valid JPEG conversion via OffscreenCanvas -> ok: true
    const encodedPng = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      value: async () => ({
        width: 640,
        height: 480,
        close: () => undefined,
      }),
    });
    class FakeOffscreenCanvas {
      width: number;
      height: number;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }
      getContext() {
        return { drawImage: () => undefined };
      }
      async convertToBlob() {
        return encodedPng;
      }
    }
    Object.defineProperty(globalThis, 'OffscreenCanvas', {
      configurable: true,
      value: FakeOffscreenCanvas,
    });
    const converted = await convertImageBlobToPng(jpegBlob);
    assert.equal(converted.ok, true);
    if (converted.ok) {
      assert.equal(converted.blob, encodedPng);
    }

    // Decode failure when createImageBitmap rejects and document is unavailable -> decode_failed
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      value: async () => {
        throw new Error('Corrupt image');
      },
    });
    assert.deepEqual(await convertImageBlobToPng(jpegBlob), {
      ok: false,
      reason: 'decode_failed',
    });
  } finally {
    if (origCreateImageBitmap) {
      Object.defineProperty(globalThis, 'createImageBitmap', origCreateImageBitmap);
    } else {
      delete (globalThis as Record<string, unknown>).createImageBitmap;
    }
    if (origOffscreenCanvas) {
      Object.defineProperty(globalThis, 'OffscreenCanvas', origOffscreenCanvas);
    } else {
      delete (globalThis as Record<string, unknown>).OffscreenCanvas;
    }
  }
});

test('extractPastedImageBlob prefers image/png over other image MIME types and ignores text-only clipboardData', () => {
  const jpegBlob = new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: 'image/jpeg' });
  const pngBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });

  const mixedData = {
    items: [
      { kind: 'string', type: 'text/plain', getAsFile: () => null },
      { kind: 'file', type: 'image/jpeg', getAsFile: () => jpegBlob },
      { kind: 'file', type: 'image/png', getAsFile: () => pngBlob },
    ],
    files: [],
  } as unknown as DataTransfer;
  assert.equal(extractPastedImageBlob(mixedData), pngBlob);

  const jpegOnly = {
    items: [{ kind: 'file', type: 'image/jpeg', getAsFile: () => jpegBlob }],
    files: [],
  } as unknown as DataTransfer;
  assert.equal(extractPastedImageBlob(jpegOnly), jpegBlob);

  const textOnly = {
    items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
    files: [],
  } as unknown as DataTransfer;
  assert.equal(extractPastedImageBlob(textOnly), null);

  // Security: reject image/svg+xml to prevent SVG script/foreignObject decoding inside canvas
  const svgBlob = new Blob(['<svg xmlns="http://www.w3.org/2000/svg"></svg>'], {
    type: 'image/svg+xml',
  });
  const svgOnly = {
    items: [{ kind: 'file', type: 'image/svg+xml', getAsFile: () => svgBlob }],
    files: [svgBlob],
  } as unknown as DataTransfer;
  assert.equal(extractPastedImageBlob(svgOnly), null);
});

test('all clipboard writes in space-console go through src/lib/clipboard.ts', () => {
  const files = walkSourceFiles(SRC_DIR);
  const normSrcDir = SRC_DIR.replace(/\\/g, '/');
  const offenders: string[] = [];
  for (const file of files) {
    const norm = file.replace(/\\/g, '/');
    if (norm.endsWith('/lib/clipboard.ts')) continue;
    const src = readFileSync(file, 'utf8');
    if (/navigator\.clipboard\??\.write(?:Text)?\b/.test(src)) {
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
  assert.match(appSrc, /feedback\.allowDomainFailed/, 'handleAllowBlockedDomain must warn on failure');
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

  // Route all host clipboard writes through lib/clipboard helpers (single-writer invariant)
  assert.match(
    stageSrc,
    /import\s*\{[\s\S]*\bcopyImageToClipboard\b[\s\S]*\bcopyTextToClipboard\b[\s\S]*\}\s*from\s*'\.\/lib\/clipboard'/,
    'WlandStage must import copyImageToClipboard and copyTextToClipboard from ./lib/clipboard',
  );
  assert.match(
    stageSrc,
    /await copyTextToClipboard\(text\)/,
    'WlandStage must write guest clipboard text via copyTextToClipboard',
  );
  assert.match(
    stageSrc,
    /await copyImageToClipboard\(blob\)/,
    'WlandStage must write guest clipboard images via copyImageToClipboard',
  );
  assert.doesNotMatch(
    stageSrc,
    /navigator\.clipboard\??\.write(?:Text)?\b/,
    'WlandStage must not call navigator.clipboard.write/writeText directly',
  );

  // Fetch /api/clipboard with HEAD mount seeding, cache: no-store, Accept: image/png, application/json,
  // If-None-Match conditional sync, 304 handling, and POST image/png on paste
  assert.match(
    stageSrc,
    /CLIPBOARD_ACCEPT_HEADER\s*=\s*'image\/png,\s*application\/json'/,
    'WlandStage must negotiate image/png and application/json on /api/clipboard',
  );
  assert.match(
    stageSrc,
    /hubFetch\('\/api\/clipboard',\s*\{\s*method:\s*'HEAD',\s*cache:\s*'no-store',\s*headers:\s*\{\s*Accept:\s*CLIPBOARD_ACCEPT_HEADER\s*\},?\s*\}\)/,
    'WlandStage must seed baseline clipboard state via HEAD /api/clipboard with cache: no-store',
  );
  assert.match(
    stageSrc,
    /reqHeaders\['If-None-Match'\]\s*=\s*lastSyncedGuestEtag/,
    'WlandStage must send If-None-Match on guest clipboard sync polls when ETag is known',
  );
  assert.match(
    stageSrc,
    /hubFetch\('\/api\/clipboard',\s*\{\s*cache:\s*'no-store',\s*headers:\s*reqHeaders,?\s*\}\)/,
    'WlandStage must poll /api/clipboard with cache: no-store and conditional headers',
  );
  assert.match(
    stageSrc,
    /if \(res\.status === 304\)/,
    'WlandStage must treat 304 Not Modified as unchanged without reading a response body',
  );
  assert.match(
    stageSrc,
    /hubMutate<[^>]+>\('\/api\/clipboard',\s*\{\s*method:\s*'POST',\s*init:\s*\{\s*headers:\s*\{\s*'Content-Type':\s*'image\/png'\s*\},\s*body:\s*pngBlob,?\s*\},?\s*\}\)/,
    'WlandStage must upload pasted PNG images to POST /api/clipboard',
  );
  assert.match(
    stageSrc,
    /if \(attempt === 0 && unchanged\)/,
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

  // Surface clipboard paste/copy failures and one-click recovery via ActionFeedback
  assert.match(stageSrc, /import\s*\{\s*useActionFeedback\s*\}\s*from\s*'\.\/lib\/action-feedback'/);
  assert.match(stageSrc, /clipboard\.paste\.tooLargeTitle/);
  assert.match(stageSrc, /clipboard\.paste\.dimensionsExceededTitle/);
  assert.match(stageSrc, /clipboard\.paste\.unsupportedFormatTitle/);
  assert.match(stageSrc, /clipboard\.paste\.decodeFailedTitle/);
  assert.match(stageSrc, /clipboard\.paste\.uploadFailedHttpBody/);
  assert.match(stageSrc, /clipboard\.paste\.networkFailedBody/);
  assert.match(stageSrc, /clipboard\.copy\.tooLargeTitle/);
  assert.match(stageSrc, /clipboard\.copy\.blockedBody/);
  assert.match(stageSrc, /clipboard\.copy\.actionCopyImage/);
  assert.match(stageSrc, /copyResult\.reason === 'permission_or_gesture_blocked'/);
  assert.match(stageSrc, /clearPendingGuestImage\(true\)/);
});

test('clipboard sync warning toast strings are localized in both English and Simplified Chinese', () => {
  const enDesktop = JSON.parse(
    readFileSync(join(SRC_DIR, 'i18n/locales/en/desktop.json'), 'utf8'),
  ) as Record<string, string>;
  const zhDesktop = JSON.parse(
    readFileSync(join(SRC_DIR, 'i18n/locales/zh-Hans/desktop.json'), 'utf8'),
  ) as Record<string, string>;

  const requiredKeys = [
    'clipboard.paste.tooLargeTitle',
    'clipboard.paste.tooLargeBody',
    'clipboard.paste.dimensionsExceededTitle',
    'clipboard.paste.dimensionsExceededBody',
    'clipboard.paste.unsupportedFormatTitle',
    'clipboard.paste.unsupportedFormatBody',
    'clipboard.paste.decodeFailedTitle',
    'clipboard.paste.decodeFailedBody',
    'clipboard.paste.uploadFailedTitle',
    'clipboard.paste.uploadFailedHttpBody',
    'clipboard.paste.networkFailedBody',
    'clipboard.copy.failedTitle',
    'clipboard.copy.blockedBody',
    'clipboard.copy.actionCopyImage',
    'clipboard.copy.tooLargeTitle',
    'clipboard.copy.tooLargeBody',
    'clipboard.copy.apiUnsupportedBody',
    'clipboard.copy.permissionDeniedBody',
    'clipboard.copy.writeFailedBody',
    'clipboard.copy.httpFailedBody',
  ];

  for (const key of requiredKeys) {
    assert.ok(enDesktop[key] && enDesktop[key].trim().length > 0, `Missing en locale key: ${key}`);
    assert.ok(zhDesktop[key] && zhDesktop[key].trim().length > 0, `Missing zh-Hans locale key: ${key}`);
  }
});

test('ActionFeedbackProvider exposes clearToasts and clears timers and toast state for abyss transitions', () => {
  const feedbackSrc = readFileSync(join(SRC_DIR, 'lib/action-feedback.tsx'), 'utf8');
  assert.match(
    feedbackSrc,
    /clearToasts:\s*\(\)\s*=>\s*void;/,
    'ActionFeedbackContextValue must declare clearToasts()',
  );
  assert.match(
    feedbackSrc,
    /const clearToasts = useCallback\(\(\) => \{\s*for \(const entry of schedulesRef\.current\.values\(\)\) \{\s*if \(entry\.timer !== null\) \{\s*clearTimeout\(entry\.timer\);\s*\}\s*\}\s*schedulesRef\.current\.clear\(\);\s*setToasts\(\[\]\);\s*\},\s*\[\]\);/,
    'clearToasts must cancel every scheduled toast timer, clear schedulesRef, and reset toasts to []',
  );
  assert.match(
    feedbackSrc,
    /useMemo<ActionFeedbackContextValue>\([\s\S]*\bclearToasts\b[\s\S]*\[toasts,\s*pushToast,\s*dismissToast,\s*clearToasts,\s*notifyWarning,\s*setTrayPaused\]/,
    'ActionFeedbackProvider must expose clearToasts in its memoized context value',
  );
});


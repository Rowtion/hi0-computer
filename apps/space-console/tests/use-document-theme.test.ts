import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getCurrentConsoleTheme } from '../src/artifacts/artifact-api';
import {
  readDocumentTheme,
  subscribeDocumentTheme,
  useDocumentTheme,
  type DocumentTheme,
} from '../src/lib/use-document-theme';

interface FakeObserverRecord {
  callback: MutationCallback;
  observedTargets: Array<{ target: Node; options?: MutationObserverInit }>;
  disconnected: boolean;
}

function withMockDom(
  initialTheme: string | null,
  run: (controls: {
    setThemeAttr: (next: string | null) => void;
    triggerMutation: () => void;
    observers: FakeObserverRecord[];
  }) => void,
  options?: { omitMutationObserver?: boolean; prefersLight?: boolean },
) {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const originalMutationObserver = globalThis.MutationObserver;

  let currentTheme = initialTheme;
  const observers: FakeObserverRecord[] = [];

  const fakeRoot = {
    getAttribute(name: string): string | null {
      return name === 'data-theme' ? currentTheme : null;
    },
  };

  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: { documentElement: fakeRoot },
  });

  if (options?.prefersLight !== undefined) {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        matchMedia: (query: string) => ({
          matches: query === '(prefers-color-scheme: light)' ? options.prefersLight : false,
        }),
      },
    });
  }

  if (options?.omitMutationObserver) {
    Object.defineProperty(globalThis, 'MutationObserver', {
      configurable: true,
      writable: true,
      value: undefined,
    });
  } else {
    class FakeMutationObserver {
      private record: FakeObserverRecord;

      constructor(callback: MutationCallback) {
        this.record = {
          callback,
          observedTargets: [],
          disconnected: false,
        };
        observers.push(this.record);
      }

      observe(target: Node, init?: MutationObserverInit) {
        this.record.observedTargets.push({ target, options: init });
      }

      disconnect() {
        this.record.disconnected = true;
      }

      takeRecords(): MutationRecord[] {
        return [];
      }
    }

    Object.defineProperty(globalThis, 'MutationObserver', {
      configurable: true,
      writable: true,
      value: FakeMutationObserver,
    });
  }

  try {
    run({
      setThemeAttr(next: string | null) {
        currentTheme = next;
      },
      triggerMutation() {
        for (const rec of observers) {
          if (!rec.disconnected) {
            rec.callback([], {} as MutationObserver);
          }
        }
      },
      observers,
    });
  } finally {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: originalDocument,
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: originalWindow,
    });
    Object.defineProperty(globalThis, 'MutationObserver', {
      configurable: true,
      writable: true,
      value: originalMutationObserver,
    });
  }
}

test('readDocumentTheme handles non-browser environments, data-theme values, and fallbacks', () => {
  assert.equal(typeof globalThis.document, 'undefined');
  assert.equal(readDocumentTheme(), 'light');
  assert.equal(readDocumentTheme('dark'), 'dark');
  assert.equal(
    readDocumentTheme(() => 'dark'),
    'dark',
  );

  withMockDom('dark', ({ setThemeAttr }) => {
    assert.equal(readDocumentTheme(), 'dark');
    assert.equal(readDocumentTheme('light'), 'dark');

    let fallbackCalls = 0;
    assert.equal(
      readDocumentTheme(() => {
        fallbackCalls += 1;
        return 'light';
      }),
      'dark',
    );
    assert.equal(fallbackCalls, 0, 'lazy fallback should not run when data-theme is set');

    setThemeAttr('light');
    assert.equal(readDocumentTheme(), 'light');
    assert.equal(readDocumentTheme('dark'), 'light');

    setThemeAttr(null);
    assert.equal(readDocumentTheme(), 'light');
    assert.equal(readDocumentTheme('dark'), 'dark');
    assert.equal(
      readDocumentTheme(() => {
        fallbackCalls += 1;
        return 'dark';
      }),
      'dark',
    );
    assert.equal(fallbackCalls, 1);

    setThemeAttr('unexpected');
    assert.equal(readDocumentTheme(), 'light');
    assert.equal(readDocumentTheme('dark'), 'dark');
  });
});

test('getCurrentConsoleTheme delegates to readDocumentTheme while preserving prefers-color-scheme and dark fallback', () => {
  // Outside browser: defaults to dark
  assert.equal(getCurrentConsoleTheme(), 'dark');

  withMockDom(
    null,
    ({ setThemeAttr }) => {
      assert.equal(getCurrentConsoleTheme(), 'light');
      setThemeAttr('dark');
      assert.equal(getCurrentConsoleTheme(), 'dark');
      setThemeAttr('light');
      assert.equal(getCurrentConsoleTheme(), 'light');
    },
    { prefersLight: true },
  );

  withMockDom(
    null,
    () => {
      assert.equal(getCurrentConsoleTheme(), 'dark');
    },
    { prefersLight: false },
  );
});

test('subscribeDocumentTheme uses a single reference-counted MutationObserver and disconnects on last unsubscribe', () => {
  // Non-browser guard: returns safe no-op unsubscribe
  const noopUnsub = subscribeDocumentTheme(() => {});
  assert.equal(typeof noopUnsub, 'function');
  noopUnsub();

  withMockDom(
    'light',
    () => {
      const unsub = subscribeDocumentTheme(() => {});
      assert.equal(typeof unsub, 'function');
      unsub();
    },
    { omitMutationObserver: true },
  );

  withMockDom('light', ({ setThemeAttr, triggerMutation, observers }) => {
    let countA = 0;
    let countB = 0;
    const seenThemes: DocumentTheme[] = [];

    const unsubA = subscribeDocumentTheme(() => {
      countA += 1;
      seenThemes.push(readDocumentTheme());
    });
    assert.equal(observers.length, 1, 'first subscriber creates one MutationObserver');
    assert.equal(observers[0].disconnected, false);
    assert.deepEqual(observers[0].observedTargets[0]?.options, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-hi0-theme'],
    });

    const unsubB = subscribeDocumentTheme(() => {
      countB += 1;
    });
    assert.equal(observers.length, 1, 'second subscriber reuses the singleton MutationObserver');

    // Duplicate callback registration gets independent ref-counting
    let sharedCount = 0;
    const sharedListener = () => {
      sharedCount += 1;
    };
    const unsubShared1 = subscribeDocumentTheme(sharedListener);
    const unsubShared2 = subscribeDocumentTheme(sharedListener);
    assert.equal(observers.length, 1);

    setThemeAttr('dark');
    triggerMutation();
    assert.equal(countA, 1);
    assert.equal(countB, 1);
    assert.equal(sharedCount, 2);
    assert.deepEqual(seenThemes, ['dark']);

    // Unsubscribing one duplicate keeps the other active and observer connected
    unsubShared1();
    unsubShared1(); // idempotent
    assert.equal(observers[0].disconnected, false);

    setThemeAttr('light');
    triggerMutation();
    assert.equal(countA, 2);
    assert.equal(countB, 2);
    assert.equal(sharedCount, 3);
    assert.deepEqual(seenThemes, ['dark', 'light']);

    // Still connected while any subscriber remains
    unsubA();
    unsubShared2();
    assert.equal(observers[0].disconnected, false);

    // Last subscriber unsubscribes -> observer disconnects
    unsubB();
    assert.equal(observers[0].disconnected, true);

    // Subscribing again after disconnect creates a fresh observer
    let countC = 0;
    const unsubC = subscribeDocumentTheme(() => {
      countC += 1;
    });
    assert.equal(observers.length, 2);
    assert.equal(observers[1].disconnected, false);
    triggerMutation();
    assert.equal(countC, 1);

    unsubC();
    assert.equal(observers[1].disconnected, true);
  });
});

test('useDocumentTheme returns light server snapshot during SSR', () => {
  function ThemeProbe() {
    const theme = useDocumentTheme();
    return React.createElement('span', { 'data-probe-theme': theme }, theme);
  }

  const html = renderToStaticMarkup(React.createElement(ThemeProbe));
  assert.equal(html, '<span data-probe-theme="light">light</span>');
});

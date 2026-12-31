import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createProxyAwareFetch,
  createProxyWebSocketAgent,
  resolveProxyUrlForTarget,
  resolveProxyUrlForTargetAsync,
  setRuntimeProxyConfig,
  setWindowsWinInetProxyReaderForTests,
  type WindowsWinInetProxySettings,
} from '../src/proxy-fetch.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolveFn!: (value: T) => void;
  let rejectFn!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

test('resolveProxyUrlForTargetAsync coalesces concurrent cold-cache reads into a single flight', async () => {
  let readCount = 0;
  const deferred = createDeferred<WindowsWinInetProxySettings | null>();

  setWindowsWinInetProxyReaderForTests({
    platform: 'win32',
    now: () => 1_000,
    ttlMs: 5_000,
    readSettingsAsync: () => {
      readCount += 1;
      return deferred.promise;
    },
  });

  try {
    const pending = Promise.all([
      resolveProxyUrlForTargetAsync('https://dl.hi0.dev/a', {}),
      resolveProxyUrlForTargetAsync('http://example.com/b', {}),
      resolveProxyUrlForTargetAsync('wss://example.com/c', {}),
      resolveProxyUrlForTargetAsync('https://api.example.com/d', {}),
    ]);

    // All concurrent cold-cache requests share the single in-flight read
    assert.equal(readCount, 1);

    deferred.resolve({
      proxyEnable: true,
      proxyServer: '127.0.0.1:7890',
      proxyOverride: '',
    });

    const results = await pending;
    assert.deepEqual(results, [
      'http://127.0.0.1:7890/',
      'http://127.0.0.1:7890/',
      'http://127.0.0.1:7890/',
      'http://127.0.0.1:7890/',
    ]);
    assert.equal(readCount, 1);
  } finally {
    setWindowsWinInetProxyReaderForTests(null);
  }
});

test('resolveProxyUrlForTargetAsync returns stale settings while refreshing in background after TTL expiry', async () => {
  let currentNow = 10_000;
  let readCount = 0;
  const refreshDeferred = createDeferred<WindowsWinInetProxySettings | null>();

  setWindowsWinInetProxyReaderForTests({
    platform: 'win32',
    now: () => currentNow,
    ttlMs: 5_000,
    readSettingsAsync: async () => {
      readCount += 1;
      if (readCount === 1) {
        return {
          proxyEnable: true,
          proxyServer: '127.0.0.1:7890',
          proxyOverride: '',
        };
      }
      return refreshDeferred.promise;
    },
  });

  try {
    // 1. Cold cache awaits initial async read
    const initial = await resolveProxyUrlForTargetAsync('https://dl.hi0.dev/file', {});
    assert.equal(initial, 'http://127.0.0.1:7890/');
    assert.equal(readCount, 1);

    // 2. Expire cache; concurrent calls immediately return stale value and coalesce 1 background refresh
    currentNow += 5_000;
    const [staleA, staleB] = await Promise.all([
      resolveProxyUrlForTargetAsync('https://dl.hi0.dev/file', {}),
      resolveProxyUrlForTargetAsync('https://dl.hi0.dev/file', {}),
    ]);
    assert.equal(staleA, 'http://127.0.0.1:7890/');
    assert.equal(staleB, 'http://127.0.0.1:7890/');
    assert.equal(readCount, 2);

    // 3. Complete background refresh with updated proxy
    refreshDeferred.resolve({
      proxyEnable: true,
      proxyServer: '127.0.0.1:8899',
      proxyOverride: '',
    });
    await refreshDeferred.promise;
    // Allow microtask continuation in startWinInetProxyRefresh to commit cache
    await Promise.resolve();
    await Promise.resolve();

    const updated = await resolveProxyUrlForTargetAsync('https://dl.hi0.dev/file', {});
    assert.equal(updated, 'http://127.0.0.1:8899/');
    assert.equal(readCount, 2);
  } finally {
    setWindowsWinInetProxyReaderForTests(null);
  }
});

test('in-flight WinINET read cannot repopulate cache invalidated by setRuntimeProxyConfig or test reset', async () => {
  let currentNow = 20_000;
  let readCount = 0;
  const firstRead = createDeferred<WindowsWinInetProxySettings | null>();
  const secondRead = createDeferred<WindowsWinInetProxySettings | null>();

  setRuntimeProxyConfig({ mode: 'system' });
  setWindowsWinInetProxyReaderForTests({
    platform: 'win32',
    now: () => currentNow,
    ttlMs: 5_000,
    readSettingsAsync: () => {
      readCount += 1;
      return readCount === 1 ? firstRead.promise : secondRead.promise;
    },
  });

  try {
    // 1. Start an in-flight read at generation N
    const firstPromise = resolveProxyUrlForTargetAsync('https://dl.hi0.dev/file', {});
    assert.equal(readCount, 1);

    // 2. Runtime proxy config changes twice (system -> off -> system), advancing generation
    setRuntimeProxyConfig({ mode: 'off' });
    setRuntimeProxyConfig({ mode: 'system' });

    // 3. Stale first read finishes after invalidation
    firstRead.resolve({
      proxyEnable: true,
      proxyServer: '127.0.0.1:7001',
      proxyOverride: '',
    });
    await firstPromise;
    await Promise.resolve();

    // 4. Cache must NOT contain stale generation N result; next request triggers a fresh read
    const secondPromise = resolveProxyUrlForTargetAsync('https://dl.hi0.dev/file', {});
    assert.equal(readCount, 2);

    secondRead.resolve({
      proxyEnable: true,
      proxyServer: '127.0.0.1:7002',
      proxyOverride: '',
    });
    assert.equal(await secondPromise, 'http://127.0.0.1:7002/');

    // 5. Same guarantee when setWindowsWinInetProxyReaderForTests invalidates during an in-flight read
    const staleBeforeReset = createDeferred<WindowsWinInetProxySettings | null>();
    let postResetReads = 0;

    setWindowsWinInetProxyReaderForTests({
      platform: 'win32',
      now: () => currentNow,
      ttlMs: 5_000,
      readSettingsAsync: () => staleBeforeReset.promise,
    });
    const preResetPromise = resolveProxyUrlForTargetAsync('https://dl.hi0.dev/file', {});

    setWindowsWinInetProxyReaderForTests({
      platform: 'win32',
      now: () => currentNow,
      ttlMs: 5_000,
      readSettingsAsync: async () => {
        postResetReads += 1;
        return {
          proxyEnable: true,
          proxyServer: '127.0.0.1:7003',
          proxyOverride: '',
        };
      },
    });

    staleBeforeReset.resolve({
      proxyEnable: true,
      proxyServer: '127.0.0.1:9999',
      proxyOverride: '',
    });
    await preResetPromise;
    await Promise.resolve();

    assert.equal(
      await resolveProxyUrlForTargetAsync('https://dl.hi0.dev/file', {}),
      'http://127.0.0.1:7003/',
    );
    assert.equal(postResetReads, 1);
  } finally {
    setRuntimeProxyConfig({ mode: 'system' });
    setWindowsWinInetProxyReaderForTests(null);
  }
});

test('WinINET read failures cache null for the TTL and fall back to direct fetch', async () => {
  let currentNow = 30_000;
  let readCount = 0;
  let baseFetchCalls = 0;

  setWindowsWinInetProxyReaderForTests({
    platform: 'win32',
    now: () => currentNow,
    ttlMs: 5_000,
    readSettingsAsync: async () => {
      readCount += 1;
      throw new Error('reg.exe timed out');
    },
  });

  try {
    const customFetch = createProxyAwareFetch({
      env: {},
      baseFetch: async () => {
        baseFetchCalls += 1;
        return new Response('direct-ok', { status: 200 });
      },
    });

    const first = await customFetch('https://dl.hi0.dev/a');
    assert.equal(await first.text(), 'direct-ok');
    assert.equal(readCount, 1);
    assert.equal(baseFetchCalls, 1);

    // Within TTL: cached null is reused without re-querying
    currentNow += 4_999;
    const second = await customFetch('https://dl.hi0.dev/b');
    assert.equal(await second.text(), 'direct-ok');
    assert.equal(readCount, 1);
    assert.equal(baseFetchCalls, 2);
  } finally {
    setWindowsWinInetProxyReaderForTests(null);
  }
});

test('synchronous callers trigger background async warmup without blocking and use cached proxy once populated', async () => {
  let readCount = 0;
  const deferred = createDeferred<WindowsWinInetProxySettings | null>();

  setWindowsWinInetProxyReaderForTests({
    platform: 'win32',
    now: () => 40_000,
    ttlMs: 5_000,
    readSettingsAsync: () => {
      readCount += 1;
      return deferred.promise;
    },
  });

  try {
    // Cold cache: synchronous WebSocket agent creation does not block, starts background warmup
    const coldAgent = createProxyWebSocketAgent('wss://example.com/ws', { env: {} });
    assert.equal(coldAgent, undefined);
    assert.equal(readCount, 1);
    assert.equal(resolveProxyUrlForTarget('https://dl.hi0.dev/file', {}), null);
    assert.equal(readCount, 1);

    // Complete background warmup
    deferred.resolve({
      proxyEnable: true,
      proxyServer: '127.0.0.1:7890',
      proxyOverride: '',
    });
    await deferred.promise;
    await Promise.resolve();
    await Promise.resolve();

    // Subsequent synchronous calls immediately see the warmed cache
    assert.equal(
      resolveProxyUrlForTarget('https://dl.hi0.dev/file', {}),
      'http://127.0.0.1:7890/',
    );
    const warmAgent = createProxyWebSocketAgent('wss://example.com/ws', { env: {} });
    assert.ok(warmAgent, 'expected warmed cache to produce proxy WebSocket agent');
    warmAgent.destroy();
    assert.equal(readCount, 1);
  } finally {
    setWindowsWinInetProxyReaderForTests(null);
  }
});

test('createProxyAwareFetch does not block the event loop and production WinINET code has zero execFileSync usage', async () => {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const proxyFetchSrc = readFileSync(resolve(testDir, '../src/proxy-fetch.ts'), 'utf8');
  const winInetCacheSrc = readFileSync(resolve(testDir, '../src/wininet-proxy-cache.ts'), 'utf8');

  assert.equal(/\bexecFileSync\b/.test(proxyFetchSrc), false);
  assert.equal(/\bexecFileSync\b/.test(winInetCacheSrc), false);

  // Verify the event loop remains responsive while WinINET lookup is pending during fetch
  const pendingRead = createDeferred<WindowsWinInetProxySettings | null>();
  let timerFiredWhilePending = false;

  setWindowsWinInetProxyReaderForTests({
    platform: 'win32',
    now: () => 50_000,
    ttlMs: 5_000,
    readSettingsAsync: () => pendingRead.promise,
  });

  try {
    const customFetch = createProxyAwareFetch({
      env: {},
      baseFetch: async () => new Response('non-blocking-ok', { status: 200 }),
    });

    const fetchPromise = customFetch('https://dl.hi0.dev/check');
    await new Promise<void>((resolveTimer) => {
      setTimeout(() => {
        timerFiredWhilePending = true;
        resolveTimer();
      }, 15);
    });

    assert.equal(timerFiredWhilePending, true);
    pendingRead.resolve({ proxyEnable: false, proxyServer: '', proxyOverride: '' });
    const response = await fetchPromise;
    assert.equal(await response.text(), 'non-blocking-ok');
  } finally {
    setWindowsWinInetProxyReaderForTests(null);
  }
});

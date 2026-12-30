import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acquireLiveMicStream,
  attachMicDisconnectRecovery,
  attachPrewarmTrackEndedListener,
  isAudioStreamLive,
  LIVE_MIC_AUDIO_CONSTRAINTS,
  type PrewarmedMicEntry,
} from '../src/managed-agent/live-mic-recovery';

interface MockAudioTrack {
  id: string;
  kind: 'audio';
  readyState: 'live' | 'ended';
  onended: (() => void) | null;
  stopped: boolean;
  endedListeners: Set<() => void>;
  getSettings: () => { deviceId: string };
  addEventListener: (type: string, fn: () => void) => void;
  removeEventListener: (type: string, fn: () => void) => void;
  stop: () => void;
  triggerEnded: () => void;
}

function makeMockTrack(
  id: string,
  deviceId: string,
  initialState: 'live' | 'ended' = 'live',
): MockAudioTrack {
  const endedListeners = new Set<() => void>();
  const track: MockAudioTrack = {
    id,
    kind: 'audio',
    readyState: initialState,
    onended: null,
    stopped: false,
    endedListeners,
    getSettings: () => ({ deviceId }),
    addEventListener: (type, fn) => {
      if (type === 'ended') endedListeners.add(fn);
    },
    removeEventListener: (type, fn) => {
      if (type === 'ended') endedListeners.delete(fn);
    },
    stop: () => {
      track.stopped = true;
      track.readyState = 'ended';
    },
    triggerEnded: () => {
      track.readyState = 'ended';
      track.onended?.();
      for (const fn of [...endedListeners]) {
        fn();
      }
    },
  };
  return track;
}

function makeMockStream(...tracks: MockAudioTrack[]): MediaStream {
  return {
    getTracks: () => tracks,
    getAudioTracks: () => tracks,
  } as unknown as MediaStream;
}

function makeDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMockMediaDevices(gumQueue: Array<() => Promise<MediaStream>>) {
  const listeners = new Map<string, Set<() => void>>();
  let gumCalls = 0;
  const mediaDevices = {
    getUserMedia: async () => {
      gumCalls += 1;
      const next = gumQueue.shift();
      if (!next) throw new Error('Unexpected getUserMedia call');
      return next();
    },
    addEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn as () => void);
    },
    removeEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
      listeners.get(type)?.delete(fn as () => void);
    },
  };
  return {
    mediaDevices: mediaDevices as unknown as MediaDevices,
    listeners,
    getGumCalls: () => gumCalls,
    fireDeviceChange: () => {
      for (const fn of [...(listeners.get('devicechange') ?? [])]) {
        fn();
      }
    },
  };
}

async function flushAsync(ms = 20): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

test('isAudioStreamLive checks for at least one live audio track', () => {
  assert.equal(isAudioStreamLive(null), false);
  assert.equal(isAudioStreamLive(undefined), false);
  assert.equal(isAudioStreamLive(makeMockStream()), false);

  const liveTrack = makeMockTrack('t-live', 'dev-1', 'live');
  const endedTrack = makeMockTrack('t-ended', 'dev-1', 'ended');
  assert.equal(isAudioStreamLive(makeMockStream(endedTrack)), false);
  assert.equal(isAudioStreamLive(makeMockStream(liveTrack)), true);
  assert.equal(isAudioStreamLive(makeMockStream(endedTrack, liveTrack)), true);

  liveTrack.stop();
  assert.equal(isAudioStreamLive(makeMockStream(liveTrack)), false);
});

test('track_ended arriving during in-flight devicechange recovery triggers follow-up recovery and replaces dead stream', async () => {
  const track1 = makeMockTrack('t1', 'dev-1');
  const stream1 = makeMockStream(track1);
  const track2 = makeMockTrack('t2', 'dev-2');
  const stream2 = makeMockStream(track2);
  const track3 = makeMockTrack('t3', 'dev-3');
  const stream3 = makeMockStream(track3);

  const firstGum = makeDeferred<MediaStream>();
  const mock = makeMockMediaDevices([
    () => firstGum.promise,
    async () => stream3,
  ]);

  const replaced: Array<{ nextId: string; reason: string }> = [];
  const failures: Array<{ err: unknown; reason: string }> = [];
  const cleanup = attachMicDisconnectRecovery({
    initialStream: stream1,
    mediaDevices: mock.mediaDevices,
    isActive: () => true,
    deviceChangeDebounceMs: 10,
    onStreamReplaced: (nextStream, _prevStream, reason) => {
      replaced.push({ nextId: nextStream.getAudioTracks()[0]?.id ?? '', reason });
    },
    onRecoveryFailed: (err, reason) => {
      failures.push({ err, reason });
    },
  });

  // Start devicechange recovery and wait until getUserMedia #1 is in flight
  mock.fireDeviceChange();
  await flushAsync(25);
  assert.equal(mock.getGumCalls(), 1);

  // While getUserMedia #1 is pending, initial track ends AND another devicechange fires
  track1.triggerEnded();
  mock.fireDeviceChange();
  await flushAsync(20);

  // Resolve getUserMedia #1 -> should accept stream2 and immediately run queued track_ended follow-up
  firstGum.resolve(stream2);
  await flushAsync(25);

  assert.equal(mock.getGumCalls(), 2, 'Queued track_ended should trigger one follow-up getUserMedia');
  assert.deepEqual(replaced, [
    { nextId: 't2', reason: 'devicechange' },
    { nextId: 't3', reason: 'track_ended' },
  ]);
  assert.equal(track1.stopped, true);
  assert.equal(track2.stopped, true);
  assert.equal(track3.stopped, false);
  assert.equal(failures.length, 0);
  cleanup();
});

test('devicechange burst overlapping in-flight recovery coalesces into one follow-up check', async () => {
  const track1 = makeMockTrack('t1', 'dev-1');
  const stream1 = makeMockStream(track1);
  const track2 = makeMockTrack('t2', 'dev-2');
  const stream2 = makeMockStream(track2);
  const track3 = makeMockTrack('t3', 'dev-3');
  const stream3 = makeMockStream(track3);

  const firstGum = makeDeferred<MediaStream>();
  const mock = makeMockMediaDevices([
    () => firstGum.promise,
    async () => stream3,
  ]);

  const replaced: Array<{ nextId: string; reason: string }> = [];
  const cleanup = attachMicDisconnectRecovery({
    initialStream: stream1,
    mediaDevices: mock.mediaDevices,
    isActive: () => true,
    deviceChangeDebounceMs: 10,
    onStreamReplaced: (nextStream, _prevStream, reason) => {
      replaced.push({ nextId: nextStream.getAudioTracks()[0]?.id ?? '', reason });
    },
    onRecoveryFailed: () => {
      assert.fail('onRecoveryFailed should not be called');
    },
  });

  // Trigger initial devicechange -> enters in-flight getUserMedia #1
  mock.fireDeviceChange();
  await flushAsync(25);
  assert.equal(mock.getGumCalls(), 1);

  // Fire multiple devicechange bursts whose debounces expire while still recovering
  mock.fireDeviceChange();
  await flushAsync(18);
  mock.fireDeviceChange();
  await flushAsync(18);
  assert.equal(mock.getGumCalls(), 1, 'Overlapping bursts must wait for in-flight call');

  // Complete first call -> single coalesced follow-up runs
  firstGum.resolve(stream2);
  await flushAsync(25);

  assert.equal(mock.getGumCalls(), 2, 'Overlapping devicechange bursts should coalesce into one follow-up');
  assert.deepEqual(replaced, [
    { nextId: 't2', reason: 'devicechange' },
    { nextId: 't3', reason: 'devicechange' },
  ]);
  cleanup();
});

test('same-device getUserMedia response still recovers to live stream when currentStream dies during call', async () => {
  const track1 = makeMockTrack('t1', 'dev-same');
  const stream1 = makeMockStream(track1);
  const track2 = makeMockTrack('t2', 'dev-same');
  const stream2 = makeMockStream(track2);

  const firstGum = makeDeferred<MediaStream>();
  const mock = makeMockMediaDevices([() => firstGum.promise]);

  const replaced: Array<{ nextId: string; reason: string }> = [];
  const cleanup = attachMicDisconnectRecovery({
    initialStream: stream1,
    mediaDevices: mock.mediaDevices,
    isActive: () => true,
    deviceChangeDebounceMs: 10,
    onStreamReplaced: (nextStream, _prevStream, reason) => {
      replaced.push({ nextId: nextStream.getAudioTracks()[0]?.id ?? '', reason });
    },
    onRecoveryFailed: () => {
      assert.fail('onRecoveryFailed should not be called');
    },
  });

  mock.fireDeviceChange();
  await flushAsync(25);
  assert.equal(mock.getGumCalls(), 1);

  // currentStream dies while getUserMedia is in flight (even before onended runs)
  track1.readyState = 'ended';
  firstGum.resolve(stream2);
  await flushAsync(25);

  assert.deepEqual(replaced, [{ nextId: 't2', reason: 'devicechange' }]);
  assert.equal(track2.stopped, false, 'Live replacement stream must not be discarded when currentStream died');
  assert.equal(track1.stopped, true);
  cleanup();
});

test('same-device discard re-checks currentStream liveness and recovers if currentStream dies during discard', async () => {
  const track1 = makeMockTrack('t1', 'dev-same');
  const stream1 = makeMockStream(track1);
  const track2 = makeMockTrack('t2', 'dev-same');
  // Simulate track1 dying right when same-device stream2 is stopped/discarded
  const origStop2 = track2.stop;
  track2.stop = () => {
    origStop2();
    track1.readyState = 'ended';
  };
  const stream2 = makeMockStream(track2);
  const track3 = makeMockTrack('t3', 'dev-new');
  const stream3 = makeMockStream(track3);

  const mock = makeMockMediaDevices([
    async () => stream2,
    async () => stream3,
  ]);

  const replaced: Array<{ nextId: string; reason: string }> = [];
  const cleanup = attachMicDisconnectRecovery({
    initialStream: stream1,
    mediaDevices: mock.mediaDevices,
    isActive: () => true,
    deviceChangeDebounceMs: 10,
    onStreamReplaced: (nextStream, _prevStream, reason) => {
      replaced.push({ nextId: nextStream.getAudioTracks()[0]?.id ?? '', reason });
    },
    onRecoveryFailed: () => {
      assert.fail('onRecoveryFailed should not be called');
    },
  });

  mock.fireDeviceChange();
  await flushAsync(30);

  assert.equal(mock.getGumCalls(), 2);
  assert.equal(track2.stopped, true);
  assert.deepEqual(replaced, [{ nextId: 't3', reason: 'track_ended' }]);
  assert.equal(track3.stopped, false);
  cleanup();
});

test('dead nextStream responses are stopped, retried up to bounded cap, then reported once via onRecoveryFailed', async () => {
  const track1 = makeMockTrack('t1', 'dev-1');
  const stream1 = makeMockStream(track1);
  const dead1 = makeMockTrack('dead-1', 'dev-2', 'ended');
  const dead2 = makeMockTrack('dead-2', 'dev-2', 'ended');
  const dead3 = makeMockTrack('dead-3', 'dev-2', 'ended');
  const dead4 = makeMockTrack('dead-4', 'dev-2', 'ended');

  const mock = makeMockMediaDevices([
    async () => makeMockStream(dead1),
    async () => makeMockStream(dead2),
    async () => makeMockStream(dead3),
    async () => makeMockStream(dead4),
  ]);

  const replaced: string[] = [];
  const failures: Array<{ msg: string; reason: string }> = [];
  const cleanup = attachMicDisconnectRecovery({
    initialStream: stream1,
    mediaDevices: mock.mediaDevices,
    isActive: () => true,
    deviceChangeDebounceMs: 10,
    onStreamReplaced: (nextStream) => {
      replaced.push(nextStream.getAudioTracks()[0]?.id ?? '');
    },
    onRecoveryFailed: (err, reason) => {
      failures.push({ msg: err instanceof Error ? err.message : String(err), reason });
    },
  });

  track1.triggerEnded();
  await flushAsync(30);

  assert.equal(replaced.length, 0, 'Dead streams must never be passed to onStreamReplaced');
  assert.equal(mock.getGumCalls(), 3, 'Retries must stop at bounded cap of 3');
  assert.equal(dead1.stopped, true);
  assert.equal(dead2.stopped, true);
  assert.equal(dead3.stopped, true);
  assert.equal(dead4.stopped, false, 'Must not acquire beyond retry cap');
  assert.equal(failures.length, 1, 'onRecoveryFailed must be called exactly once');
  assert.equal(failures[0]?.reason, 'track_ended');
  assert.equal(mock.listeners.get('devicechange')?.size ?? 0, 0, 'Listeners must be removed after failure');
  cleanup();
});

test('dead nextStream followed by live nextStream before cap recovers cleanly', async () => {
  const track1 = makeMockTrack('t1', 'dev-1');
  const stream1 = makeMockStream(track1);
  const dead1 = makeMockTrack('dead-1', 'dev-2', 'ended');
  const live2 = makeMockTrack('live-2', 'dev-2', 'live');

  const mock = makeMockMediaDevices([
    async () => makeMockStream(dead1),
    async () => makeMockStream(live2),
  ]);

  const replaced: Array<{ nextId: string; reason: string }> = [];
  const cleanup = attachMicDisconnectRecovery({
    initialStream: stream1,
    mediaDevices: mock.mediaDevices,
    isActive: () => true,
    deviceChangeDebounceMs: 10,
    onStreamReplaced: (nextStream, _prevStream, reason) => {
      replaced.push({ nextId: nextStream.getAudioTracks()[0]?.id ?? '', reason });
    },
    onRecoveryFailed: () => {
      assert.fail('onRecoveryFailed should not be called when retry succeeds');
    },
  });

  track1.triggerEnded();
  await flushAsync(25);

  assert.equal(dead1.stopped, true);
  assert.equal(live2.stopped, false);
  assert.deepEqual(replaced, [{ nextId: 'live-2', reason: 'track_ended' }]);
  cleanup();
});

test('already-ended initialStream triggers immediate track_ended recovery when active, and skips when inactive', async () => {
  const deadInitial = makeMockTrack('init-dead', 'dev-1', 'ended');
  const liveRecovered = makeMockTrack('recovered-live', 'dev-2', 'live');

  const mock = makeMockMediaDevices([async () => makeMockStream(liveRecovered)]);
  const replaced: Array<{ nextId: string; reason: string }> = [];
  const cleanup = attachMicDisconnectRecovery({
    initialStream: makeMockStream(deadInitial),
    mediaDevices: mock.mediaDevices,
    isActive: () => true,
    onStreamReplaced: (nextStream, _prevStream, reason) => {
      replaced.push({ nextId: nextStream.getAudioTracks()[0]?.id ?? '', reason });
    },
    onRecoveryFailed: () => {
      assert.fail('onRecoveryFailed should not be called');
    },
  });

  await flushAsync(20);
  assert.equal(mock.getGumCalls(), 1);
  assert.deepEqual(replaced, [{ nextId: 'recovered-live', reason: 'track_ended' }]);
  assert.equal(deadInitial.stopped, true);
  cleanup();

  // Inactive epoch must NOT trigger recovery on dead initialStream
  const inactiveMock = makeMockMediaDevices([async () => makeMockStream(makeMockTrack('unused', 'dev-3'))]);
  const cleanupInactive = attachMicDisconnectRecovery({
    initialStream: makeMockStream(makeMockTrack('init-dead-2', 'dev-1', 'ended')),
    mediaDevices: inactiveMock.mediaDevices,
    isActive: () => false,
    onStreamReplaced: () => {
      assert.fail('Inactive session must not replace stream');
    },
    onRecoveryFailed: () => {
      assert.fail('Inactive session must not report failure');
    },
  });
  await flushAsync(20);
  assert.equal(inactiveMock.getGumCalls(), 0);
  cleanupInactive();
});

test('attachPrewarmTrackEndedListener invalidates cache on track ended and detaches cleanly on claim or cancel', () => {
  const track = makeMockTrack('prewarm-1', 'dev-1', 'live');
  const stream = makeMockStream(track);
  let invalidations = 0;

  const detach = attachPrewarmTrackEndedListener(stream, () => {
    invalidations += 1;
  });
  assert.equal(track.endedListeners.size, 1);

  // Detaching before ended (e.g. start() claim or cancelPrewarmMic()) prevents invalidation
  detach();
  assert.equal(track.endedListeners.size, 0);
  track.triggerEnded();
  assert.equal(invalidations, 0);

  // Without detaching, track ended immediately invalidates
  const track2 = makeMockTrack('prewarm-2', 'dev-1', 'live');
  const stream2 = makeMockStream(track2);
  let invalidations2 = 0;
  attachPrewarmTrackEndedListener(stream2, () => {
    invalidations2 += 1;
  });
  track2.triggerEnded();
  assert.equal(invalidations2, 1);
});

test('acquireLiveMicStream falls back to fresh getUserMedia when claimed prewarm stream is ended or promise rejects', async () => {
  // 1. Claimed prewarm with already-ended stream -> stops residual track and acquires fresh live stream
  const deadPrewarmTrack = makeMockTrack('prewarm-dead', 'dev-1', 'ended');
  const deadPrewarmStream = makeMockStream(deadPrewarmTrack);
  const freshTrack = makeMockTrack('fresh-live', 'dev-2', 'live');
  const freshStream = makeMockStream(freshTrack);

  let gumCalls = 0;
  const mediaDevices = {
    getUserMedia: async () => {
      gumCalls += 1;
      return freshStream;
    },
  };

  const claimedDead: PrewarmedMicEntry = {
    promise: Promise.resolve(deadPrewarmStream),
    stream: deadPrewarmStream,
    cancelled: false,
    expiryTimer: null,
    detachEndedListeners: null,
  };

  const acquired1 = await acquireLiveMicStream({
    claimedPrewarm: claimedDead,
    mediaDevices,
    constraints: { audio: { ...LIVE_MIC_AUDIO_CONSTRAINTS } },
    isActive: () => true,
  });
  assert.equal(acquired1, freshStream);
  assert.equal(gumCalls, 1);
  assert.equal(deadPrewarmTrack.stopped, true);

  // 2. Claimed prewarm whose promise rejects due to invalidation -> falls back to fresh getUserMedia
  const rejectedEntry: PrewarmedMicEntry = {
    promise: Promise.reject(new Error('Prewarmed microphone cancelled')),
    stream: null,
    cancelled: false,
    expiryTimer: null,
    detachEndedListeners: null,
  };
  void rejectedEntry.promise.catch(() => undefined);

  const acquired2 = await acquireLiveMicStream({
    claimedPrewarm: rejectedEntry,
    mediaDevices,
    constraints: { audio: { ...LIVE_MIC_AUDIO_CONSTRAINTS } },
    isActive: () => true,
  });
  assert.equal(acquired2, freshStream);
  assert.equal(gumCalls, 2);

  // 3. Claimed prewarm with live stream -> returns immediately without calling getUserMedia
  const livePrewarmTrack = makeMockTrack('prewarm-live', 'dev-1', 'live');
  const livePrewarmStream = makeMockStream(livePrewarmTrack);
  const claimedLive: PrewarmedMicEntry = {
    promise: Promise.resolve(livePrewarmStream),
    stream: livePrewarmStream,
    cancelled: false,
    expiryTimer: null,
    detachEndedListeners: null,
  };

  const acquired3 = await acquireLiveMicStream({
    claimedPrewarm: claimedLive,
    mediaDevices,
    constraints: { audio: { ...LIVE_MIC_AUDIO_CONSTRAINTS } },
    isActive: () => true,
  });
  assert.equal(acquired3, livePrewarmStream);
  assert.equal(gumCalls, 2, 'Live claimed prewarm must not invoke extra getUserMedia');
});

test('useLiveDuplexVoice prewarmMic invalidates cache when cached track ends during TTL and detaches on cancel', async () => {
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { useLiveDuplexVoice } = await import('../src/managed-agent/useLiveDuplexVoice');
  const { I18nProvider } = await import('../src/i18n');

  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevFetch = globalThis.fetch;

  const track1 = makeMockTrack('prewarm-hook-1', 'dev-1', 'live');
  const track2 = makeMockTrack('prewarm-hook-2', 'dev-2', 'live');
  const streamQueue = [makeMockStream(track1), makeMockStream(track2)];
  let gumCalls = 0;

  let capturedHook: ReturnType<typeof useLiveDuplexVoice> | null = null;
  try {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, warmed: true, interactionPrecreated: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    const storage = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'http://127.0.0.1:17788', search: '' },
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storage.set(k, v);
        },
        removeItem: (k: string) => {
          storage.delete(k);
        },
      },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => undefined,
    };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        mediaDevices: {
          getUserMedia: async () => {
            gumCalls += 1;
            const next = streamQueue.shift();
            if (!next) throw new Error('Unexpected getUserMedia call');
            return next;
          },
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        },
      },
    });

    function Harness() {
      capturedHook = useLiveDuplexVoice({ sessionId: null, configured: true });
      return null;
    }

    renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(Harness)));
    assert.ok(capturedHook, 'expected useLiveDuplexVoice hook to be captured');
    const hook = capturedHook as ReturnType<typeof useLiveDuplexVoice>;

    // 1. Prewarm mic with 12s TTL; while live, a second prewarmMic call reuses the cache
    hook.prewarmMic({ force: true, ttlMs: 12_000 });
    await flushAsync(15);
    assert.equal(gumCalls, 1);
    assert.equal(track1.endedListeners.size, 1, 'prewarmMic must attach ended listener on cached track');

    hook.prewarmMic({ force: true, ttlMs: 12_000 });
    assert.equal(gumCalls, 1, 'Live cached prewarm must be reused');

    // 2. Cached track ends during TTL -> immediately invalidates prewarmedMicRef.current and detaches listener
    track1.triggerEnded();
    assert.equal(track1.endedListeners.size, 0, 'Invalidation must detach ended listener');
    assert.equal(track1.stopped, true);

    // 3. Subsequent prewarmMic acquires a fresh stream because cache was cleared
    hook.prewarmMic({ force: true, ttlMs: 12_000 });
    await flushAsync(15);
    assert.equal(gumCalls, 2, 'Cleared cache must allow fresh getUserMedia acquisition');
    assert.equal(track2.endedListeners.size, 1);

    // 4. cancelPrewarmMic detaches listener and stops tracks
    hook.cancelPrewarmMic();
    assert.equal(track2.endedListeners.size, 0, 'cancelPrewarmMic must detach ended listener');
    assert.equal(track2.stopped, true);
  } finally {
    if (capturedHook) {
      try {
        (capturedHook as ReturnType<typeof useLiveDuplexVoice>).cancelPrewarmMic();
        (capturedHook as ReturnType<typeof useLiveDuplexVoice>).stop();
      } catch {
        // Ignore cleanup
      }
    }
    globalThis.fetch = prevFetch;
    (globalThis as { window?: unknown }).window = prevWindow;
    if (prevNavigatorDesc) {
      Object.defineProperty(globalThis, 'navigator', prevNavigatorDesc);
    } else {
      delete (globalThis as { navigator?: unknown }).navigator;
    }
  }
});

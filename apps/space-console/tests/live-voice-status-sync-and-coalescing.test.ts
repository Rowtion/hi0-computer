import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { React?: unknown }).React = React;

const cssStubLoader = `
export async function load(url, context, nextLoad) {
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default {};',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(cssStubLoader, 'utf8').toString('base64')}`);

test('coalesceQueuedVoiceCommands cancels rapid toggle/start pairs, deduplicates non-bootstrap starts, and preserves bootstrap/overrideModel behavior', async () => {
  const { coalesceQueuedVoiceCommands } = await import('../src/managed-agent/SpiritOrbDock');

  // Paired [toggle, toggle] cancels to empty
  assert.deepEqual(coalesceQueuedVoiceCommands([{ type: 'toggle' }, { type: 'toggle' }]), []);

  // Odd number of toggles leaves a single toggle
  assert.deepEqual(
    coalesceQueuedVoiceCommands([{ type: 'toggle' }, { type: 'toggle' }, { type: 'toggle' }]),
    [{ type: 'toggle' }],
  );

  // Paired [start, toggle] cancels to empty
  assert.deepEqual(coalesceQueuedVoiceCommands([{ type: 'start' }, { type: 'toggle' }]), []);

  // Bootstrap start with prewarmMic followed by toggle cancels start+toggle, keeping prewarmMic
  assert.deepEqual(
    coalesceQueuedVoiceCommands([
      { type: 'prewarmMic', opts: { force: true, ttlMs: 6_000 } },
      { type: 'start', startOpts: { bootstrap: true, locale: 'en' } },
      { type: 'toggle' },
    ]),
    [{ type: 'prewarmMic', opts: { force: true, ttlMs: 6_000 } }],
  );

  // Consecutive non-bootstrap start entries deduplicate to one start
  assert.deepEqual(
    coalesceQueuedVoiceCommands([
      { type: 'start', startOpts: { locale: 'en' } },
      { type: 'start', startOpts: { locale: 'en' } },
    ]),
    [{ type: 'start', startOpts: { locale: 'en' } }],
  );

  // Deduplicated [start, start] followed by toggle cancels completely
  assert.deepEqual(
    coalesceQueuedVoiceCommands([{ type: 'start' }, { type: 'start' }, { type: 'toggle' }]),
    [],
  );

  // Existing bootstrap onboarding exit coalescing remains unchanged
  assert.deepEqual(
    coalesceQueuedVoiceCommands([
      { type: 'start', startOpts: { bootstrap: true, locale: 'en' } },
      { type: 'sendBootstrapProgress', ready: true },
      { type: 'sendBootstrapStageCue', cue: 'ready' },
      { type: 'completeBootstrap' },
    ]),
    [{ type: 'start', startOpts: { bootstrap: false, locale: 'en' } }],
  );

  // Bootstrap exit coalesced to desktop start followed by toggle cancels completely
  assert.deepEqual(
    coalesceQueuedVoiceCommands([
      { type: 'start', startOpts: { bootstrap: true, locale: 'en' } },
      { type: 'completeBootstrap' },
      { type: 'toggle' },
    ]),
    [],
  );

  // Explicit overrideModel restart is preserved
  assert.deepEqual(
    coalesceQueuedVoiceCommands([
      { type: 'start' },
      { type: 'start', overrideModel: 'gemini-live-1' },
    ]),
    [
      { type: 'start' },
      { type: 'start', overrideModel: 'gemini-live-1' },
    ],
  );

  // Explicit bootstrap start restart is preserved
  assert.deepEqual(
    coalesceQueuedVoiceCommands([
      { type: 'start', startOpts: { bootstrap: true } },
      { type: 'start', startOpts: { bootstrap: true } },
    ]),
    [
      { type: 'start', startOpts: { bootstrap: true } },
      { type: 'start', startOpts: { bootstrap: true } },
    ],
  );
});

test('useLiveDuplexVoice synchronous statusRef guards rapid double-toggle, start+toggle, duplicate start, and prewarmMic before React re-renders', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { useLiveDuplexVoice } = await import('../src/managed-agent/useLiveDuplexVoice');
  const { preUnlockAudioContext } = await import('../src/managed-agent/live-audio-preunlock');

  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const prevWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
  const prevCancelRaf = (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;
  const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  const activeHooks: Array<{ stop: () => void }> = [];

  type FakeSocket = {
    url: string;
    readyState: number;
    closeCalls: number;
    sent: unknown[];
    onopen: ((ev: Event) => void) | null;
    onmessage: ((ev: MessageEvent) => void) | null;
    onerror: ((ev: Event) => void) | null;
    onclose: ((ev: CloseEvent) => void) | null;
    send: (data: unknown) => void;
    close: () => void;
  };

  type FakeAudioCtx = {
    state: AudioContextState;
    sampleRate: number;
    currentTime: number;
    destination: Record<string, unknown>;
    resumeCalls: number;
    closeCalls: number;
    resume: () => Promise<void>;
    close: () => Promise<void>;
    createGain: () => {
      gain: {
        value: number;
        setValueAtTime: () => void;
        linearRampToValueAtTime: () => void;
        exponentialRampToValueAtTime: () => void;
      };
      connect: () => void;
      disconnect: () => void;
    };
    createOscillator: () => {
      type: string;
      frequency: {
        value: number;
        setValueAtTime: () => void;
        exponentialRampToValueAtTime: () => void;
      };
      connect: () => void;
      start: () => void;
      stop: () => void;
      disconnect: () => void;
    };
  };

  const setupHarness = () => {
    const sockets: FakeSocket[] = [];
    const audioContexts: FakeAudioCtx[] = [];
    let getUserMediaCalls = 0;

    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      url: string;
      readyState = MockWebSocket.CONNECTING;
      binaryType = 'arraybuffer';
      closeCalls = 0;
      sent: unknown[] = [];
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      constructor(url: string) {
        this.url = url;
        sockets.push(this as unknown as FakeSocket);
      }
      send(data: unknown) {
        this.sent.push(data);
      }
      close() {
        this.closeCalls += 1;
        this.readyState = MockWebSocket.CLOSED;
      }
    }

    class MockAudioContext {
      state: AudioContextState = 'suspended';
      sampleRate = 24_000;
      currentTime = 0;
      destination = {};
      resumeCalls = 0;
      closeCalls = 0;
      constructor() {
        audioContexts.push(this as unknown as FakeAudioCtx);
      }
      resume() {
        this.resumeCalls += 1;
        this.state = 'running';
        return Promise.resolve();
      }
      close() {
        this.closeCalls += 1;
        this.state = 'closed';
        return Promise.resolve();
      }
      createGain() {
        return {
          gain: {
            value: 1,
            setValueAtTime: () => undefined,
            linearRampToValueAtTime: () => undefined,
            exponentialRampToValueAtTime: () => undefined,
          },
          connect: () => undefined,
          disconnect: () => undefined,
        };
      }
      createOscillator() {
        return {
          type: 'sine',
          frequency: {
            value: 440,
            setValueAtTime: () => undefined,
            exponentialRampToValueAtTime: () => undefined,
          },
          connect: () => undefined,
          start: () => undefined,
          stop: () => undefined,
          disconnect: () => undefined,
        };
      }
      createAnalyser() {
        return {
          fftSize: 256,
          smoothingTimeConstant: 0.8,
          connect: () => undefined,
          disconnect: () => undefined,
          getFloatTimeDomainData: () => undefined,
        };
      }
    }

    const storage = new Map<string, string>();
    const fakeLocalStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    };

    (globalThis as { WebSocket?: unknown }).WebSocket = MockWebSocket;
    (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = () => undefined;
    (globalThis as { document?: unknown }).document = {
      hidden: false,
      visibilityState: 'visible',
      createElement: () => ({
        setAttribute: () => undefined,
        play: () => Promise.resolve(),
        pause: () => undefined,
        remove: () => undefined,
      }),
    };
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'http://127.0.0.1:17788', search: '' },
      localStorage: fakeLocalStorage,
      AudioContext: MockAudioContext,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => undefined,
    };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        mediaDevices: {
          getUserMedia: () => {
            getUserMediaCalls += 1;
            return new Promise(() => undefined);
          },
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        },
      },
    });

    const sharedPreUnlockedRef: { current: AudioContext | null } = { current: null };
    let capturedHook: ReturnType<typeof useLiveDuplexVoice> | null = null;
    function Harness() {
      capturedHook = useLiveDuplexVoice({
        sessionId: 'msess_sync_ref',
        configured: true,
        preUnlockedAudioCtxRef: sharedPreUnlockedRef,
      });
      return null;
    }

    renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(Harness)));
    assert.ok(capturedHook, 'expected useLiveDuplexVoice hook to be captured');
    const hook = capturedHook as ReturnType<typeof useLiveDuplexVoice>;
    activeHooks.push(hook);

    return {
      hook,
      sharedPreUnlockedRef,
      sockets,
      audioContexts,
      getUserMediaCallCount: () => getUserMediaCalls,
    };
  };

  try {
    // 1. Two synchronous toggle() calls before React re-renders: first starts, second stops (no second socket)
    {
      const env = setupHarness();
      env.hook.toggle();
      assert.equal(env.sockets.length, 1, 'First toggle() should open one WebSocket');
      assert.equal(env.sockets[0]!.closeCalls, 0, 'First socket should still be open before second toggle');

      env.hook.toggle();
      assert.equal(
        env.sockets.length,
        1,
        'Second synchronous toggle() must stop instead of opening a second WebSocket',
      );
      assert.equal(
        env.sockets[0]!.closeCalls,
        1,
        'Second synchronous toggle() must close the in-flight WebSocket',
      );
    }

    // 2. Synchronous start() followed by toggle() before React re-renders: stops in-flight session
    {
      const env = setupHarness();
      void env.hook.start();
      assert.equal(env.sockets.length, 1, 'start() should open one WebSocket');

      env.hook.toggle();
      assert.equal(
        env.sockets.length,
        1,
        'Synchronous toggle() after start() must stop instead of starting a second connection',
      );
      assert.equal(
        env.sockets[0]!.closeCalls,
        1,
        'Synchronous toggle() after start() must close the in-flight WebSocket',
      );
    }

    // 3. Two synchronous start() calls without overrideModel or bootstrap: single handshake, AudioContext intact
    {
      const env = setupHarness();
      const preUnlocked = preUnlockAudioContext(env.sharedPreUnlockedRef);
      assert.ok(preUnlocked, 'Expected pre-unlocked AudioContext');
      assert.equal(env.audioContexts.length, 1);

      void env.hook.start();
      assert.equal(env.sockets.length, 1, 'First start() should open one WebSocket');
      assert.equal(env.audioContexts[0]!.closeCalls, 0, 'Claimed AudioContext must remain open');

      void env.hook.start();
      assert.equal(
        env.sockets.length,
        1,
        'Duplicate synchronous start() must return early without opening a second WebSocket',
      );
      assert.equal(
        env.sockets[0]!.closeCalls,
        0,
        'Duplicate synchronous start() must not tear down the first WebSocket',
      );
      assert.equal(
        env.audioContexts[0]!.closeCalls,
        0,
        'Duplicate synchronous start() must not close the unlocked AudioContext via releaseAllResources',
      );
      assert.equal(
        env.audioContexts[0]!.state,
        'running',
        'Unlocked AudioContext should stay running',
      );
      env.hook.stop();
    }

    // 4. Synchronous prewarmMic() right after start() returns early without invoking getUserMedia again
    {
      const env = setupHarness();
      void env.hook.start();
      const callsAfterStart = env.getUserMediaCallCount();
      env.hook.prewarmMic();
      assert.equal(
        env.getUserMediaCallCount(),
        callsAfterStart,
        'prewarmMic() must see connecting status via statusRef and return early',
      );
      env.hook.stop();
    }

    // 5. Explicit overrideModel and bootstrap starts still restart an in-flight session
    {
      const env = setupHarness();
      void env.hook.start();
      assert.equal(env.sockets.length, 1);

      void env.hook.start('gemini-live-1');
      assert.equal(
        env.sockets.length,
        2,
        'Explicit overrideModel start() must still trigger a restart',
      );
      assert.equal(env.sockets[0]!.closeCalls, 1, 'Previous socket should be closed on overrideModel restart');

      void env.hook.start(undefined, { bootstrap: true });
      assert.equal(
        env.sockets.length,
        3,
        'Explicit bootstrap start() must still trigger a restart',
      );
      assert.equal(env.sockets[1]!.closeCalls, 1, 'Previous socket should be closed on bootstrap restart');
      env.hook.stop();
    }
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    for (const h of activeHooks) {
      try {
        h.stop();
      } catch {
        // Ignore cleanup errors
      }
    }
    (globalThis as { window?: unknown }).window = prevWindow;
    (globalThis as { document?: unknown }).document = prevDocument;
    (globalThis as { WebSocket?: unknown }).WebSocket = prevWebSocket;
    (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = prevCancelRaf;
    if (prevNavigatorDesc) {
      Object.defineProperty(globalThis, 'navigator', prevNavigatorDesc);
    } else {
      delete (globalThis as { navigator?: unknown }).navigator;
    }
  }
});

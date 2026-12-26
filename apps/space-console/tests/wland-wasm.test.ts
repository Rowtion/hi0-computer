import assert from 'node:assert/strict';
import test from 'node:test';
import { createWlandWithPreloadedWasm, preloadWlandWasm } from '../src/lib/wland-wasm';

// Minimal valid WebAssembly module header (magic + version 1)
const MINIMAL_WASM_BYTES = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

function makeWasmResponse(bytes: Uint8Array = MINIMAL_WASM_BYTES, status = 200): Response {
  return new Response(new Uint8Array(bytes), {
    status,
    headers: { 'content-type': 'application/wasm' },
  });
}

test('preloadWlandWasm compiles once via compileStreaming and reuses the same WebAssembly.Module across attaches', async () => {
  const cache = new Map<string, Promise<WebAssembly.Module>>();
  const compiledModule = await WebAssembly.compile(MINIMAL_WASM_BYTES);
  let fetchCalls = 0;
  let compileStreamingCalls = 0;
  let compileCalls = 0;

  const deps = {
    cache,
    fetchFn: async () => {
      fetchCalls += 1;
      return makeWasmResponse();
    },
    wasmApi: {
      compileStreaming: async () => {
        compileStreamingCalls += 1;
        return compiledModule;
      },
      compile: async () => {
        compileCalls += 1;
        return compiledModule;
      },
    },
  };

  const p1 = preloadWlandWasm('/assets/wland-abc.wasm', deps);
  const p2 = preloadWlandWasm('/assets/wland-abc.wasm', deps);
  assert.equal(p1, p2, 'Concurrent warmup calls must share the same singleton promise');

  const [m1, m2] = await Promise.all([p1, p2]);
  const m3 = await preloadWlandWasm('/assets/wland-abc.wasm', deps);

  assert.equal(m1, compiledModule);
  assert.equal(m2, compiledModule);
  assert.equal(m3, compiledModule);
  assert.equal(fetchCalls, 1, 'wland.wasm must only be fetched once');
  assert.equal(compileStreamingCalls, 1, 'compileStreaming must only run once');
  assert.equal(compileCalls, 0);
});

test('preloadWlandWasm falls back to WebAssembly.compile when compileStreaming is unavailable or fails', async () => {
  // 1. compileStreaming unavailable
  {
    const cache = new Map<string, Promise<WebAssembly.Module>>();
    let compileCalls = 0;
    const mod = await preloadWlandWasm('/assets/wland-no-streaming.wasm', {
      cache,
      fetchFn: async () => makeWasmResponse(),
      wasmApi: {
        compile: async (bytes) => {
          compileCalls += 1;
          return WebAssembly.compile(bytes);
        },
      },
    });
    assert.ok(mod instanceof WebAssembly.Module);
    assert.equal(compileCalls, 1);
  }

  // 2. compileStreaming rejects (e.g., wrong MIME type) -> falls back to WebAssembly.compile without re-fetching
  {
    const cache = new Map<string, Promise<WebAssembly.Module>>();
    let fetchCalls = 0;
    let streamingCalls = 0;
    let compileCalls = 0;
    const mod = await preloadWlandWasm('/assets/wland-mime-fallback.wasm', {
      cache,
      fetchFn: async () => {
        fetchCalls += 1;
        return makeWasmResponse();
      },
      wasmApi: {
        compileStreaming: async () => {
          streamingCalls += 1;
          throw new TypeError('Incorrect response MIME type');
        },
        compile: async (bytes) => {
          compileCalls += 1;
          return WebAssembly.compile(bytes);
        },
      },
    });
    assert.ok(mod instanceof WebAssembly.Module);
    assert.equal(fetchCalls, 1, 'Fallback must reuse cloned response without a second network fetch');
    assert.equal(streamingCalls, 1);
    assert.equal(compileCalls, 1);
  }
});

test('preloadWlandWasm clears its cache on fetch or compilation failure so subsequent attempts recover', async () => {
  const cache = new Map<string, Promise<WebAssembly.Module>>();
  let attempt = 0;

  const deps = {
    cache,
    fetchFn: async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('transient network error');
      }
      if (attempt === 2) {
        return makeWasmResponse(MINIMAL_WASM_BYTES, 503);
      }
      return makeWasmResponse();
    },
    wasmApi: {
      compile: (bytes: BufferSource) => WebAssembly.compile(bytes),
    },
  };

  await assert.rejects(
    () => preloadWlandWasm('/assets/wland-recover.wasm', deps),
    /transient network error/,
  );
  assert.equal(cache.size, 0, 'Cache must be cleared after a failed fetch');

  await assert.rejects(
    () => preloadWlandWasm('/assets/wland-recover.wasm', deps),
    /HTTP 503/,
  );
  assert.equal(cache.size, 0, 'Cache must be cleared after a non-OK HTTP response');

  const recovered = await preloadWlandWasm('/assets/wland-recover.wasm', deps);
  assert.ok(recovered instanceof WebAssembly.Module);
  assert.equal(cache.size, 1, 'Successful recovery must populate the cache');

  const reused = await preloadWlandWasm('/assets/wland-recover.wasm', deps);
  assert.equal(reused, recovered);
  assert.equal(attempt, 3, 'Subsequent call after recovery must reuse cached module');
});

test('createWlandWithPreloadedWasm passes precompiled WebAssembly.Module and falls back cleanly to wasmUrl', async () => {
  const mod = await WebAssembly.compile(MINIMAL_WASM_BYTES);

  // 1. Happy path: passes precompiled WebAssembly.Module directly
  {
    const receivedWasm: Array<string | WebAssembly.Module | undefined> = [];
    const result = await createWlandWithPreloadedWasm(
      async (opts: { wasm?: string | WebAssembly.Module; clipboard: boolean }) => {
        receivedWasm.push(opts.wasm);
        return { ok: true, clipboard: opts.clipboard };
      },
      (wasm) => ({ wasm, clipboard: false }),
      '/assets/wland-123.wasm',
      { loadModule: async () => mod },
    );
    assert.deepEqual(result, { ok: true, clipboard: false });
    assert.deepEqual(receivedWasm, [mod]);
  }

  // 2. Fallback when createWland rejects a precompiled module
  {
    const receivedWasm: Array<string | WebAssembly.Module | undefined> = [];
    const result = await createWlandWithPreloadedWasm(
      async (opts: { wasm?: string | WebAssembly.Module }) => {
        receivedWasm.push(opts.wasm);
        if (opts.wasm instanceof WebAssembly.Module) {
          throw new TypeError('Precompiled module unsupported');
        }
        return { recoveredWith: opts.wasm };
      },
      (wasm) => ({ wasm }),
      '/assets/wland-123.wasm',
      { loadModule: async () => mod },
    );
    assert.deepEqual(result, { recoveredWith: '/assets/wland-123.wasm' });
    assert.deepEqual(receivedWasm, [mod, '/assets/wland-123.wasm']);
  }

  // 3. Fallback when preload fails before createWland
  {
    const receivedWasm: Array<string | WebAssembly.Module | undefined> = [];
    const result = await createWlandWithPreloadedWasm(
      async (opts: { wasm?: string | WebAssembly.Module }) => {
        receivedWasm.push(opts.wasm);
        return { recoveredWith: opts.wasm };
      },
      (wasm) => ({ wasm }),
      '/assets/wland-123.wasm',
      { loadModule: async () => Promise.reject(new Error('warmup failed')) },
    );
    assert.deepEqual(result, { recoveredWith: '/assets/wland-123.wasm' });
    assert.deepEqual(receivedWasm, ['/assets/wland-123.wasm']);
  }
});

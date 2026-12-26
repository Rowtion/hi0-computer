interface WlandWasmApi {
  compileStreaming?: (source: Response | PromiseLike<Response>) => Promise<WebAssembly.Module>;
  compile: (bytes: BufferSource) => Promise<WebAssembly.Module>;
}

interface WlandWasmLoaderDeps {
  fetchFn?: (input: string) => Promise<Response>;
  wasmApi?: WlandWasmApi;
  cache?: Map<string, Promise<WebAssembly.Module>>;
}

const defaultWasmModuleCache = new Map<string, Promise<WebAssembly.Module>>();

async function compileWlandWasmResponse(
  response: Response,
  wasmApi: WlandWasmApi,
): Promise<WebAssembly.Module> {
  if (!response.ok) {
    throw new Error(`Failed to fetch wland.wasm: HTTP ${response.status}`);
  }

  if (typeof wasmApi.compileStreaming === 'function') {
    const fallbackClone = typeof response.clone === 'function' ? response.clone() : null;
    try {
      return await wasmApi.compileStreaming(response);
    } catch (streamingErr) {
      if (fallbackClone) {
        const bytes = await fallbackClone.arrayBuffer();
        return await wasmApi.compile(bytes);
      }
      if (!response.bodyUsed && typeof response.arrayBuffer === 'function') {
        const bytes = await response.arrayBuffer();
        return await wasmApi.compile(bytes);
      }
      throw streamingErr;
    }
  }

  const bytes = await response.arrayBuffer();
  return await wasmApi.compile(bytes);
}

/**
 * Eagerly fetches and compiles `wland.wasm` into a cached `WebAssembly.Module` singleton.
 * Clears the cached promise on fetch or compilation failure so subsequent attempts recover cleanly.
 */
export function preloadWlandWasm(
  url: string,
  deps?: WlandWasmLoaderDeps,
): Promise<WebAssembly.Module> {
  const cache = deps?.cache ?? defaultWasmModuleCache;
  const existing = cache.get(url);
  if (existing) return existing;

  const fetchFn = deps?.fetchFn ?? ((input: string) => fetch(input));
  const wasmApi: WlandWasmApi = deps?.wasmApi ?? WebAssembly;

  const pending = (async () => {
    const response = await fetchFn(url);
    return await compileWlandWasmResponse(response, wasmApi);
  })().catch((err) => {
    if (cache.get(url) === pending) {
      cache.delete(url);
    }
    throw err;
  });

  cache.set(url, pending);
  return pending;
}

/**
 * Instantiates `createWland` using the precompiled `WebAssembly.Module` when available,
 * falling back cleanly to `wasmUrl` if warmup fails or if `createWland` rejects a precompiled module.
 */
export async function createWlandWithPreloadedWasm<
  TOptions extends { wasm?: string | URL | BufferSource | WebAssembly.Module },
  TResult,
>(
  createWlandFn: (options: TOptions) => Promise<TResult>,
  buildOptions: (wasm: string | WebAssembly.Module) => NoInfer<TOptions>,
  wasmUrl: string,
  options?: {
    loadModule?: () => Promise<WebAssembly.Module>;
    isCancelled?: () => boolean;
  },
): Promise<TResult | null> {
  const loadModule = options?.loadModule ?? (() => preloadWlandWasm(wasmUrl));
  const isCancelled = options?.isCancelled ?? (() => false);

  let precompiled: WebAssembly.Module | null = null;
  try {
    precompiled = await loadModule();
  } catch {
    precompiled = null;
  }

  if (isCancelled()) return null;

  if (precompiled) {
    try {
      return await createWlandFn(buildOptions(precompiled));
    } catch {
      if (isCancelled()) return null;
      return await createWlandFn(buildOptions(wasmUrl));
    }
  }

  return await createWlandFn(buildOptions(wasmUrl));
}

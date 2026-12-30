import assert from 'node:assert/strict';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import test from 'node:test';
import vm from 'node:vm';
import {
  getArtifactImportMapJson,
  isTranspilableArtifactScript,
  listArtifactLibs,
  listVirtualEsmArtifactLibs,
  readArtifactLib,
  shutdownArtifactJsxWorker,
  transformArtifactScript,
  transformArtifactScriptAsync,
  wrapStandaloneReactArtifact,
  wrapStandaloneReactArtifactAsync,
} from '../src/artifacts/index.js';

test('offline artifact libraries resolve cleanly, guard traversal, and ship zero Magpie alias trailers', () => {
  const libs = listArtifactLibs();
  assert.ok(libs.length >= 18, `Expected at least 18 offline libs, got ${libs.length}`);
  assert.ok(libs.some((l) => l.name === 'react.js'));
  assert.ok(libs.some((l) => l.name === 'three.js'));
  assert.ok(libs.some((l) => l.name === 'fonts.css'));

  // Path traversal & unknown files are rejected
  assert.equal(readArtifactLib('../package.json'), null);
  assert.equal(readArtifactLib('foo/bar.js'), null);
  assert.equal(readArtifactLib('nonexistent.js'), null);

  // Fonts CSS uses relative ./woff2 paths and loads Inter font
  const fontsCss = readArtifactLib('fonts.css');
  assert.ok(fontsCss);
  const fontsText = fontsCss.data.toString('utf8');
  assert.match(fontsText, /url\('\.\/inter\.woff2'\)/);
  assert.equal(fontsText.includes('/a/_libs/'), false);
  const interWoff = readArtifactLib('inter.woff2');
  assert.ok(interWoff && interWoff.contentType === 'font/woff2' && interWoff.data.length > 10_000);

  // Upstream libraries contain zero Magpie alias trailers
  for (const name of ['chart.js', 'grid.js', 'marked.js', 'mermaid.js']) {
    const lib = readArtifactLib(name);
    assert.ok(lib, `Expected offline lib ${name}`);
    const body = lib.data.toString('utf8');
    assert.equal(body.includes('Magpie'), false, `${name} should not contain Magpie globals`);
  }

  // marked.js has XSS guard appended cleanly
  const markedLib = readArtifactLib('marked.js');
  assert.ok(markedLib);
  assert.match(markedLib.data.toString('utf8'), /__hi0SafePatched/);

  // jsx.js includes browser <script type="text/tsx"> runner & LucideReact 3-tuple proxy
  const jsxLib = readArtifactLib('jsx.js');
  assert.ok(jsxLib);
  const jsxBody = jsxLib.data.toString('utf8');
  assert.match(jsxBody, /LucideReact/);
  assert.match(jsxBody, /text\/tsx/);
  assert.match(jsxBody, /strokeWidth/);
  assert.match(jsxBody, /Array\.isArray\(iconDef\[2\]\)/);

  // tailwind.js includes Tailwind v3.4 950 palette extension (slate-950 = #020617)
  const tailwindLib = readArtifactLib('tailwind.js');
  assert.ok(tailwindLib);
  const twBody = tailwindLib.data.toString('utf8');
  assert.match(twBody, /#020617/);
  assert.match(twBody, /twind\.install/);

  // Virtual importmap + esm-three.mjs expose all Three.js r188 exports
  const importMapRaw = getArtifactImportMapJson();
  const importMap = JSON.parse(importMapRaw) as { imports: Record<string, string> };
  assert.equal(importMap.imports.react, '/__hi0_libs/esm-react.mjs');
  assert.equal(importMap.imports.three, '/__hi0_libs/esm-three.mjs');
  assert.equal(importMap.imports['three/addons'], '/__hi0_libs/esm-three-addons.mjs');
  assert.equal(importMap.imports['lucide-react'], '/__hi0_libs/esm-lucide-react.mjs');

  const esmThree = readArtifactLib('esm-three.mjs');
  assert.ok(esmThree);
  const threeShim = esmThree.data.toString('utf8');
  assert.match(threeShim, /export const Scene = __mod\.Scene;/);
  assert.match(threeShim, /export const WebGLRenderer = __mod\.WebGLRenderer;/);

  const threeAddons = readArtifactLib('three-addons.js');
  assert.ok(threeAddons && threeAddons.data.length > 20_000);
  const esmThreeAddons = readArtifactLib('esm-three-addons.mjs');
  assert.ok(esmThreeAddons);
  const threeAddonsShim = esmThreeAddons.data.toString('utf8');
  assert.match(threeAddonsShim, /export const RoomEnvironment = __mod\.RoomEnvironment;/);
  assert.match(threeAddonsShim, /export const EffectComposer = __mod\.EffectComposer;/);
  assert.match(threeAddonsShim, /export const RoundedBoxGeometry = __mod\.RoundedBoxGeometry;/);
});

test('listVirtualEsmArtifactLibs exposes all 14 canonical offline ESM shims and every shim resolves', () => {
  const expectedShims = [
    'esm-react.mjs',
    'esm-react-dom.mjs',
    'esm-lucide-react.mjs',
    'esm-recharts.mjs',
    'esm-papaparse.mjs',
    'esm-lodash.mjs',
    'esm-d3.mjs',
    'esm-three.mjs',
    'esm-three-addons.mjs',
    'esm-katex.mjs',
    'esm-chart.mjs',
    'esm-mermaid.mjs',
    'esm-pele.mjs',
    'esm-marked.mjs',
  ];

  const shims = listVirtualEsmArtifactLibs();
  assert.equal(shims.length, 14);
  assert.deepEqual(shims, expectedShims);

  for (const name of shims) {
    const resolved = readArtifactLib(name);
    assert.ok(resolved, `Expected virtual ESM shim ${name} to resolve via readArtifactLib()`);
    assert.equal(resolved.ok, true);
    assert.equal(resolved.contentType, 'text/javascript; charset=utf-8');
    assert.equal(resolved.cacheable, true);
    assert.ok(resolved.data.byteLength > 0, `Expected non-empty payload for ${name}`);
    assert.match(resolved.data.toString('utf8'), /export default __mod;/);
  }
});

test('server-side Sucrase TSX/JSX transpiler runs inside node:vm and rewrites bare imports', () => {
  assert.equal(isTranspilableArtifactScript('app.tsx'), true);
  assert.equal(isTranspilableArtifactScript('widget.jsx'), true);
  assert.equal(isTranspilableArtifactScript('util.ts'), true);
  assert.equal(isTranspilableArtifactScript('plain.js'), false);

  const tsxSource = `
import React, { useState } from 'react';
import { Check } from 'lucide-react';
interface Props { initial: number; }
export default function Counter({ initial = 1 }: Props) {
  const [n, setN] = useState<number>(initial);
  return <button onClick={() => setN(n + 1)}><Check size={14} /> Count: {n}</button>;
}
`;
  const compiledRes = transformArtifactScript('Counter.tsx', tsxSource);
  assert.equal(compiledRes.ok, true);
  if (compiledRes.ok) {
    assert.match(compiledRes.code, /globalThis\.React/);
    assert.match(compiledRes.code, /globalThis\.LucideReact/);
    assert.match(compiledRes.code, /React\.createElement\(\s*['"]button['"]/);
    assert.equal(compiledRes.code.includes('interface Props'), false);
  }

  const wrappedRes = wrapStandaloneReactArtifact({
    filename: 'Counter.tsx',
    source: tsxSource,
    title: 'Live Counter',
  });
  assert.equal(wrappedRes.ok, true);
  if (wrappedRes.ok) {
    assert.match(wrappedRes.html, /<!doctype html>/i);
    assert.match(wrappedRes.html, /<title>Live Counter<\/title>/);
    assert.match(wrappedRes.html, /\/__hi0_libs\/react\.js/);
    assert.match(wrappedRes.html, /\/__hi0_libs\/tailwind\.js/);
    assert.match(wrappedRes.html, /createRoot/);
  }
});

test('reuses a single hardened vm.Context across repeated compiles and clears temporary globals', (t) => {
  // Force a clean reset first so we can observe the newly created sandbox and context.
  const resetRes = transformArtifactScript(
    'ForceResetForSandboxInspection.tsx',
    'export default function ( { return <div />; }',
  );
  assert.equal(resetRes.ok, false);

  let capturedSandbox: Record<string, unknown> | null = null;
  let capturedOptions: vm.CreateContextOptions | undefined;
  const origCreateContext = vm.createContext.bind(vm);
  const createContextSpy = t.mock.method(
    vm,
    'createContext',
    (sandbox?: vm.Context, options?: vm.CreateContextOptions) => {
      capturedSandbox = (sandbox ?? null) as Record<string, unknown> | null;
      capturedOptions = options;
      return origCreateContext(sandbox, options);
    },
  );

  const first = transformArtifactScript(
    'Repeated0.tsx',
    'export default function Repeated0() { return <span>hello-0</span>; }',
  );
  assert.equal(first.ok, true);
  assert.equal(createContextSpy.mock.callCount(), 1);
  assert.ok(capturedSandbox);
  assert.equal(Object.getPrototypeOf(capturedSandbox), null);
  assert.deepEqual(capturedOptions, { codeGeneration: { strings: false, wasm: false } });
  assert.equal(Object.isFrozen((capturedSandbox as Record<string, unknown>).Sucrase), true);
  assert.equal('__src' in capturedSandbox, false);
  assert.equal('__transforms' in capturedSandbox, false);

  const samples = [
    { file: 'Repeated1.tsx', src: 'const x: number = 1; export default () => <div>{x}</div>;' },
    { file: 'Repeated2.jsx', src: 'export default function Card() { return <section>ok</section>; }' },
    { file: 'Repeated3.ts', src: 'export function add(a: number, b: number): number { return a + b; }' },
    { file: 'Repeated4.tsx', src: 'export default function Badge() { return <em>4</em>; }' },
  ];
  for (const sample of samples) {
    const res = transformArtifactScript(sample.file, sample.src);
    assert.equal(res.ok, true, `Expected ${sample.file} to compile`);
  }

  assert.equal(
    createContextSpy.mock.callCount(),
    1,
    'Expected subsequent compiles to reuse the cached vm.Context',
  );
  assert.equal('__src' in capturedSandbox, false);
  assert.equal('__transforms' in capturedSandbox, false);
});

test('resets cached vm.Context after syntax errors, timeouts, and invalid output and recovers cleanly', (t) => {
  const createContextSpy = t.mock.method(vm, 'createContext');

  // Ensure a warm context exists before testing failure recovery.
  const warmup = transformArtifactScript(
    'RecoveryWarmup.tsx',
    'export default function Warmup() { return <div>warm</div>; }',
  );
  assert.equal(warmup.ok, true);
  const countAfterWarmup = createContextSpy.mock.callCount();

  // 1. Syntax error resets context; next valid compile recreates it and succeeds.
  const syntaxErr = transformArtifactScript(
    'Broken.tsx',
    'export default function Broken( { return <div>; }',
  );
  assert.equal(syntaxErr.ok, false);
  if (!syntaxErr.ok) {
    assert.match(syntaxErr.error, /^JSX\/TSX compile error in Broken\.tsx:/);
  }
  const afterSyntax = transformArtifactScript(
    'AfterSyntax.tsx',
    'export default function AfterSyntax() { return <div>ok-after-syntax</div>; }',
  );
  assert.equal(afterSyntax.ok, true);
  assert.equal(createContextSpy.mock.callCount(), countAfterWarmup + 1);

  // 2. Timeout resets context; next valid compile recreates it and succeeds.
  const countBeforeTimeout = createContextSpy.mock.callCount();
  const origRunInContext = vm.Script.prototype.runInContext;
  let shouldTimeout = true;
  const timeoutSpy = t.mock.method(
    vm.Script.prototype,
    'runInContext',
    function (this: vm.Script, context: vm.Context, options?: vm.RunningScriptOptions) {
      if (shouldTimeout) {
        shouldTimeout = false;
        const err = new Error('Script execution timed out after 4000ms') as Error & {
          code?: string;
        };
        err.code = 'ERR_SCRIPT_EXECUTION_TIMEOUT';
        throw err;
      }
      return origRunInContext.call(this, context, options);
    },
  );

  const timedOut = transformArtifactScript(
    'Slow.tsx',
    'export default function Slow() { return <div>slow</div>; }',
  );
  assert.equal(timedOut.ok, false);
  if (!timedOut.ok) {
    assert.match(timedOut.error, /^JSX\/TSX compile error in Slow\.tsx:.*timed out/);
  }
  timeoutSpy.mock.restore();

  const afterTimeout = transformArtifactScript(
    'AfterTimeout.tsx',
    'export default function AfterTimeout() { return <div>ok-after-timeout</div>; }',
  );
  assert.equal(afterTimeout.ok, true);
  assert.equal(createContextSpy.mock.callCount(), countBeforeTimeout + 1);

  // 3. Non-string / empty output resets context; next valid compile recreates it and succeeds.
  const countBeforeEmpty = createContextSpy.mock.callCount();
  let returnInvalid = true;
  const invalidOutSpy = t.mock.method(
    vm.Script.prototype,
    'runInContext',
    function (this: vm.Script, context: vm.Context, options?: vm.RunningScriptOptions) {
      if (returnInvalid) {
        returnInvalid = false;
        return null;
      }
      return origRunInContext.call(this, context, options);
    },
  );

  const emptyRes = transformArtifactScript(
    'EmptyOut.tsx',
    'export default function EmptyOut() { return <div>empty</div>; }',
  );
  assert.equal(emptyRes.ok, false);
  if (!emptyRes.ok) {
    assert.equal(emptyRes.error, 'JSX/TSX compiler returned empty output for EmptyOut.tsx.');
  }
  invalidOutSpy.mock.restore();

  const afterEmpty = transformArtifactScript(
    'AfterEmpty.tsx',
    'export default function AfterEmpty() { return <div>ok-after-empty</div>; }',
  );
  assert.equal(afterEmpty.ok, true);
  assert.equal(createContextSpy.mock.callCount(), countBeforeEmpty + 1);
});

test('evicts least-recently-used entries rather than FIFO across more than 256 cache entries', (t) => {
  const JSX_CACHE_MAX_ENTRIES = 256;
  const makeEntry = (i: number) => ({
    file: `LruItem${i}.tsx`,
    src: `export default function LruItem_${i}() { return <span>lru-entry-${i}</span>; }`,
  });

  // Warm the VM context before spying on runInContext so Sucrase bootstrap doesn't skew counts.
  const warm = transformArtifactScript(
    'LruWarmup.tsx',
    'export default function LruWarmup() { return <div />; }',
  );
  assert.equal(warm.ok, true);

  const runSpy = t.mock.method(vm.Script.prototype, 'runInContext');

  // Fill the entire 256-entry cache with fresh entries (0..255).
  for (let i = 0; i < JSX_CACHE_MAX_ENTRIES; i++) {
    const entry = makeEntry(i);
    const res = transformArtifactScript(entry.file, entry.src);
    assert.equal(res.ok, true);
  }
  const callsAfterFill = runSpy.mock.callCount();
  assert.equal(callsAfterFill, JSX_CACHE_MAX_ENTRIES);

  // Touch entry 0 so LRU promotes it to most-recently-used (making entry 1 the oldest).
  const entry0 = makeEntry(0);
  const hit0 = transformArtifactScript(entry0.file, entry0.src);
  assert.equal(hit0.ok, true);
  assert.equal(runSpy.mock.callCount(), callsAfterFill, 'Entry 0 should be a cache hit');

  // Insert entry 256, forcing eviction of 1 entry (must evict entry 1, not entry 0).
  const entry256 = makeEntry(JSX_CACHE_MAX_ENTRIES);
  const miss256 = transformArtifactScript(entry256.file, entry256.src);
  assert.equal(miss256.ok, true);
  assert.equal(runSpy.mock.callCount(), callsAfterFill + 1);

  // Entry 0 must still be cached (hit -> no VM execution).
  const hit0Again = transformArtifactScript(entry0.file, entry0.src);
  assert.equal(hit0Again.ok, true);
  assert.equal(
    runSpy.mock.callCount(),
    callsAfterFill + 1,
    'Promoted entry 0 must remain cached after eviction',
  );

  // Entry 1 must have been evicted (miss -> triggers 1 VM execution).
  const entry1 = makeEntry(1);
  const miss1 = transformArtifactScript(entry1.file, entry1.src);
  assert.equal(miss1.ok, true);
  assert.equal(
    runSpy.mock.callCount(),
    callsAfterFill + 2,
    'Unaccessed entry 1 must be evicted before promoted entry 0',
  );
});

test('transformArtifactScriptAsync and wrapStandaloneReactArtifactAsync match sync output and recover cleanly after worker errors or teardown', async () => {
  try {
    const cases = [
      {
        file: 'AsyncCounter.tsx',
        src: `
import React, { useState } from 'react';
import { Sparkles } from 'lucide-react';
interface CounterProps { start: number; }
export default function AsyncCounter({ start = 3 }: CounterProps) {
  const [count, setCount] = useState<number>(start);
  return <button onClick={() => setCount(count + 1)}><Sparkles size={14} /> Async: {count}</button>;
}
`,
      },
      {
        file: 'AsyncCard.jsx',
        src: `export default function AsyncCard() { return <article className="card">Worker JSX</article>; }`,
      },
      {
        file: 'AsyncUtil.ts',
        src: `export function multiply(a: number, b: number): number { return a * b; }`,
      },
    ];

    // Compile via async worker first (cold miss) and compare against sync compilation on a distinct cache key
    for (const c of cases) {
      const asyncRes = await transformArtifactScriptAsync(c.file, c.src);
      assert.equal(asyncRes.ok, true, `Expected async compile of ${c.file} to succeed`);
      // Use a distinct filename extension-preserving variant only for sync comparison via comment-free check:
      // Compare against sync on identical source (note: cache hit would match too, so verify sync with a fresh suffix or compare structure)
      const syncFresh = transformArtifactScript(c.file, `${c.src}\n`);
      assert.equal(syncFresh.ok, true);
      if (asyncRes.ok && syncFresh.ok) {
        assert.equal(asyncRes.code.trim(), syncFresh.code.trim());
      }
    }

    // Wrap standalone React artifact async and verify exact HTML parity with sync
    const wrapSource = `
import React from 'react';
export default function AsyncWrappedDemo() {
  return <main><h1>Async Wrapped</h1></main>;
}
`;
    const asyncWrapped = await wrapStandaloneReactArtifactAsync({
      filename: 'AsyncWrappedDemo.tsx',
      source: wrapSource,
      title: 'Async Wrapped Title',
      theme: 'light',
    });
    const syncWrapped = wrapStandaloneReactArtifact({
      filename: 'AsyncWrappedDemo.tsx',
      source: wrapSource,
      title: 'Async Wrapped Title',
      theme: 'light',
    });
    assert.deepEqual(asyncWrapped, syncWrapped);

    // Syntax error inside worker resets VM context and returns structured error; next compile succeeds
    const brokenAsync = await transformArtifactScriptAsync(
      'AsyncBroken.tsx',
      'export default function AsyncBroken( { return <div />; }',
    );
    assert.equal(brokenAsync.ok, false);
    if (!brokenAsync.ok) {
      assert.match(brokenAsync.error, /^JSX\/TSX compile error in AsyncBroken\.tsx:/);
    }

    const recoveredAsync = await transformArtifactScriptAsync(
      'AsyncRecovered.tsx',
      'export default function AsyncRecovered() { return <span>recovered-ok</span>; }',
    );
    assert.equal(recoveredAsync.ok, true);
    if (recoveredAsync.ok) {
      assert.match(recoveredAsync.code, /recovered-ok/);
    }

    // Unexpected worker teardown while a job is in flight returns structured { ok: false, error }
    // and subsequent compiles cleanly respawn the worker.
    const bigSrc =
      'export default function TearDownTarget() {\n' +
      Array.from({ length: 1200 }, (_, i) => `  const v${i}: number = ${i};`).join('\n') +
      '\n  return <div>{v0}</div>;\n}\n';
    const inflightPromise = transformArtifactScriptAsync('TeardownInflight.tsx', bigSrc);
    shutdownArtifactJsxWorker();
    const teardownRes = await inflightPromise;
    assert.equal(teardownRes.ok, false);
    if (!teardownRes.ok) {
      assert.match(teardownRes.error, /^JSX\/TSX compile error in TeardownInflight\.tsx:/);
    }

    const afterTeardown = await transformArtifactScriptAsync(
      'AfterTeardown.tsx',
      'export default function AfterTeardown() { return <div>respawned</div>; }',
    );
    assert.equal(afterTeardown.ok, true);
    if (afterTeardown.ok) {
      assert.match(afterTeardown.code, /respawned/);
    }
  } finally {
    shutdownArtifactJsxWorker();
  }
});

function buildSizedTsxSource(targetBytes: number, tag: string): string {
  const header = `import React from 'react';\ninterface Row_${tag} { id: number; label: string; }\nexport default function Bench_${tag}() {\n  const rows: Row_${tag}[] = [\n`;
  const footer = `  ];\n  return <section data-tag="${tag}">{rows.map((r) => <div key={r.id}><span>{r.label}</span></div>)}</section>;\n}\n`;
  const rows: string[] = [];
  let len = header.length + footer.length;
  let i = 0;
  while (len < targetBytes) {
    const line = `    { id: ${i}, label: "${tag}-item-${i}-payload-data" },\n`;
    rows.push(line);
    len += line.length;
    i += 1;
  }
  return header + rows.join('') + footer;
}

test('Benchmark: async worker JSX compilation keeps main-thread event-loop delay low on cold start and 50 KiB to 1 MiB TSX', async () => {
  try {
    // Ensure cold worker startup (including gunzipSync + VM init inside worker)
    shutdownArtifactJsxWorker();

    const asyncSmall = buildSizedTsxSource(50 * 1024, 'async_50k');
    const asyncLarge = buildSizedTsxSource(1024 * 1024, 'async_1m');
    const syncSmall = buildSizedTsxSource(50 * 1024, 'sync_50k');
    const syncLarge = buildSizedTsxSource(1024 * 1024, 'sync_1m');

    // Measure async worker path (cold 50 KiB + warm 1 MiB)
    const asyncMonitor = monitorEventLoopDelay({ resolution: 1 });
    asyncMonitor.enable();
    const asyncTick = setInterval(() => undefined, 2);
    await new Promise((r) => setTimeout(r, 10));

    const asyncResSmall = await transformArtifactScriptAsync('BenchAsync50k.tsx', asyncSmall);
    const asyncResLarge = await transformArtifactScriptAsync('BenchAsync1m.tsx', asyncLarge);
    assert.equal(asyncResSmall.ok, true);
    assert.equal(asyncResLarge.ok, true);

    await new Promise((r) => setTimeout(r, 15));
    clearInterval(asyncTick);
    asyncMonitor.disable();
    const asyncP99Ms = asyncMonitor.percentile(99) / 1e6;
    const asyncMaxMs = asyncMonitor.max / 1e6;

    // Measure synchronous main-thread baseline (50 KiB + 1 MiB)
    const syncMonitor = monitorEventLoopDelay({ resolution: 1 });
    syncMonitor.enable();
    const syncTick = setInterval(() => undefined, 2);
    await new Promise((r) => setTimeout(r, 10));

    const syncResSmall = transformArtifactScript('BenchSync50k.tsx', syncSmall);
    const syncResLarge = transformArtifactScript('BenchSync1m.tsx', syncLarge);
    assert.equal(syncResSmall.ok, true);
    assert.equal(syncResLarge.ok, true);

    await new Promise((r) => setTimeout(r, 15));
    clearInterval(syncTick);
    syncMonitor.disable();
    const syncP99Ms = syncMonitor.percentile(99) / 1e6;
    const syncMaxMs = syncMonitor.max / 1e6;

    console.log(
      `[bench] JSX compile (cold 50 KiB + 1 MiB TSX): sync p99=${syncP99Ms.toFixed(1)}ms max=${syncMaxMs.toFixed(1)}ms | async p99=${asyncP99Ms.toFixed(1)}ms max=${asyncMaxMs.toFixed(1)}ms`,
    );

    const maxAsyncP99Ms = process.platform === 'win32' ? 60 : 25;
    assert.ok(
      asyncP99Ms < maxAsyncP99Ms,
      `Expected async JSX p99 event-loop lag < ${maxAsyncP99Ms}ms, got ${asyncP99Ms.toFixed(2)}ms (sync p99=${syncP99Ms.toFixed(2)}ms, max=${syncMaxMs.toFixed(2)}ms)`,
    );
    assert.ok(
      asyncMaxMs < syncMaxMs,
      `Expected async JSX max lag (${asyncMaxMs.toFixed(2)}ms) to improve over sync max lag (${syncMaxMs.toFixed(2)}ms)`,
    );
  } finally {
    shutdownArtifactJsxWorker();
  }
});

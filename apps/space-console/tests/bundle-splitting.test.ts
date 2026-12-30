import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const consoleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = resolve(consoleRoot, 'dist');
const distIndexHtml = resolve(distDir, 'index.html');
const distAssetsDir = resolve(distDir, 'assets');

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function ensureBuiltDist(): void {
  if (existsSync(distIndexHtml) && existsSync(distAssetsDir)) return;
  execFileSync('pnpm', ['build'], {
    cwd: consoleRoot,
    stdio: 'pipe',
  });
}

function extractEagerAssetPaths(indexHtml: string): { js: string[]; css: string[] } {
  const js: string[] = [];
  const css: string[] = [];

  for (const m of indexHtml.matchAll(/<script\b[^>]*\bsrc="([^"]+\.js)"/g)) {
    if (m[1]) js.push(m[1].replace(/^\//, ''));
  }
  for (const m of indexHtml.matchAll(/<link\b[^>]*rel="modulepreload"[^>]*\bhref="([^"]+\.js)"/g)) {
    if (m[1]) js.push(m[1].replace(/^\//, ''));
  }
  for (const m of indexHtml.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*\bhref="([^"]+\.css)"/g)) {
    if (m[1]) css.push(m[1].replace(/^\//, ''));
  }

  return {
    js: [...new Set(js)],
    css: [...new Set(css)],
  };
}

test('vite.config.ts splits vendor chunks while preserving wland optimizeDeps and assetsInlineLimit', () => {
  const viteConfig = readFileSync(resolve(consoleRoot, 'vite.config.ts'), 'utf8');
  assert.match(viteConfig, /optimizeDeps:\s*\{[\s\S]*?exclude:\s*\[\s*['"]wland['"]\s*\]/);
  assert.match(viteConfig, /assetsInlineLimit:\s*0/);
  assert.match(viteConfig, /manualChunks:/);
  assert.match(viteConfig, /['"]vendor-react['"]/);
  assert.match(viteConfig, /['"]vendor-motion['"]/);
  assert.match(viteConfig, /['"]vendor-wland['"]/);
  assert.match(viteConfig, /['"]vendor-ui['"]/);
  assert.match(viteConfig, /['"]motion-features['"]/);
});

test('main.tsx wraps root App in LazyMotion with async domMax and no src file imports full motion', () => {
  const mainSrc = readFileSync(resolve(consoleRoot, 'src/main.tsx'), 'utf8');
  assert.match(mainSrc, /import\s*\{[^}]*\bLazyMotion\b[^}]*\}\s*from\s*['"]motion\/react['"]/);
  assert.match(mainSrc, /import\(['"]\.\/lib\/motion-features['"]\)/);
  assert.match(mainSrc, /<LazyMotion\s+features=\{loadMotionFeatures\}>/);

  const motionFeaturesSrc = readFileSync(
    resolve(consoleRoot, 'src/lib/motion-features.ts'),
    'utf8',
  );
  assert.match(motionFeaturesSrc, /import\s*\{[^}]*\bdomMax\b[^}]*\}\s*from\s*['"]motion\/react['"]/);
  assert.match(motionFeaturesSrc, /export\s+default\s+domMax\b/);

  const srcFiles = collectSourceFiles(resolve(consoleRoot, 'src'));
  for (const filePath of srcFiles) {
    const src = readFileSync(filePath, 'utf8');
    assert.doesNotMatch(
      src,
      /import\s*\{[^}]*\bmotion\b[^}]*\}\s*from\s*['"]motion\/react['"]/,
      `${filePath} must import lightweight m instead of full motion from motion/react`,
    );
  }
});

test('App.tsx and WlandStage.tsx lazy-load overlays, stage, and browser views without static component imports', () => {
  const mainSrc = readFileSync(resolve(consoleRoot, 'src/main.tsx'), 'utf8');
  assert.doesNotMatch(
    mainSrc,
    /import\s*\{[^}]*\bApp\b[^}]*\}\s*from\s*['"]\.\/App['"]/,
    'main.tsx must not statically import App',
  );
  assert.match(
    mainSrc,
    /const\s+App\s*=\s*lazyWithReload\([\s\S]*?import\(['"]\.\/App['"]\)/,
  );
  assert.match(
    mainSrc,
    /import\s*\{[^}]*\bLiveAnnouncerProvider\b[^}]*\}\s*from\s*['"]\.\/ui\/live-announcer['"]/,
  );

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.doesNotMatch(
    appSrc,
    /import\s*\{[^}]*\bWlandStage\b[^}]*\}\s*from\s*['"]\.\/WlandStage['"]/,
    'App.tsx must not statically import WlandStage',
  );
  assert.match(
    appSrc,
    /const\s+WlandStage\s*=\s*lazyWithReload\([\s\S]*?import\(['"]\.\/WlandStage['"]\)/,
  );
  assert.doesNotMatch(
    appSrc,
    /import\s*\{[^}]*\bSpaceQuickLookOverlay\b[^}]*\}\s*from\s*['"]\.\/components\/SpaceQuickLookOverlay['"]/,
    'App.tsx must not statically import SpaceQuickLookOverlay',
  );
  assert.match(
    appSrc,
    /const\s+SpaceQuickLookOverlay\s*=\s*lazyWithReload\([\s\S]*?import\(['"]\.\/components\/SpaceQuickLookOverlay['"]\)/,
  );
  assert.match(
    appSrc,
    /<Suspense\s+fallback=\{<ModalSuspenseFallback\s*\/>\}>\s*<SpaceQuickLookOverlay\b/,
  );

  const stageSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');
  assert.doesNotMatch(
    stageSrc,
    /from\s*['"]\.\/components\/Hi0BrowserWindow['"]/,
    'WlandStage.tsx must not statically import Hi0BrowserWindow',
  );
  assert.doesNotMatch(
    stageSrc,
    /from\s*['"]\.\/components\/HostBrowserViewport['"]/,
    'WlandStage.tsx must not statically import HostBrowserViewport',
  );
  assert.match(stageSrc, /from\s*['"]\.\/components\/hi0-browser-helpers['"]/);
  assert.match(stageSrc, /from\s*['"]\.\/components\/host-browser-helpers['"]/);
  assert.match(
    stageSrc,
    /const\s+Hi0BrowserWindow\s*=\s*lazyWithReload\([\s\S]*?import\(['"]\.\/components\/Hi0BrowserWindow['"]\)/,
  );
  assert.match(
    stageSrc,
    /const\s+HostBrowserViewport\s*=\s*lazyWithReload\([\s\S]*?import\(['"]\.\/components\/HostBrowserViewport['"]\)/,
  );
  assert.match(
    stageSrc,
    /<Suspense\s+fallback=\{<ModalSuspenseFallback\s+variant="inline"\s*\/>\}>\s*<HostBrowserViewport\b/,
  );
  assert.match(
    stageSrc,
    /<Suspense\s+fallback=\{<ModalSuspenseFallback\s*\/>\}>\s*<Hi0BrowserWindow\b/,
  );
});

test('production dist bundle keeps entry chunk under 500 kB and defers lazy chunks', () => {
  if (!existsSync(distIndexHtml) || !existsSync(distAssetsDir)) {
    // Allow running unit tests standalone before a production build.
    return;
  }

  const indexHtml = readFileSync(distIndexHtml, 'utf8');
  const assets = readdirSync(distAssetsDir);

  const entryMatch = indexHtml.match(/<script[^>]+src="\/assets\/(index-[^"]+\.js)"/);
  assert.ok(entryMatch, 'dist/index.html must reference an index-*.js entry script');
  const entryFile = entryMatch[1];
  const entryBytes = statSync(join(distAssetsDir, entryFile)).size;
  assert.ok(
    entryBytes < 500_000,
    `Expected entry chunk ${entryFile} to be < 500 kB, got ${entryBytes} bytes`,
  );

  for (const prefix of ['vendor-react-', 'vendor-motion-', 'vendor-wland-', 'vendor-ui-']) {
    const match = assets.find((name) => name.startsWith(prefix) && name.endsWith('.js'));
    assert.ok(match, `Expected dedicated vendor chunk matching ${prefix}*.js`);
  }

  for (const lazyPrefix of [
    'SpaceQuickLookOverlay-',
    'Hi0BrowserWindow-',
    'HostBrowserViewport-',
    'motion-features-',
  ]) {
    const jsMatches = assets.filter((name) => name.startsWith(lazyPrefix) && name.endsWith('.js'));
    assert.ok(jsMatches.length > 0, `Expected separate lazy chunk matching ${lazyPrefix}*.js`);
    for (const chunkName of jsMatches) {
      assert.ok(
        !indexHtml.includes(chunkName),
        `Lazy chunk ${chunkName} must not be eagerly preloaded in dist/index.html`,
      );
    }
  }
});

test('Production bundle splits voice runtime, generative UI, and settings i18n into lazy async chunks within eager budgets', () => {
  ensureBuiltDist();

  const indexHtml = readFileSync(distIndexHtml, 'utf8');
  const eager = extractEagerAssetPaths(indexHtml);
  const allAssets = readdirSync(distAssetsDir);

  assert.ok(eager.js.length > 0, 'dist/index.html must reference eager JS chunks');
  assert.ok(eager.css.length > 0, 'dist/index.html must reference eager CSS files');

  // 1. Eager JS & CSS budgets
  let totalEagerJsBytes = 0;
  const eagerJsContents = new Map<string, string>();

  for (const relPath of eager.js) {
    const absPath = resolve(distDir, relPath);
    assert.ok(existsSync(absPath), `Expected eager JS asset to exist: ${relPath}`);
    const bytes = statSync(absPath).size;
    totalEagerJsBytes += bytes;
    eagerJsContents.set(relPath, readFileSync(absPath, 'utf8'));
  }

  assert.ok(
    totalEagerJsBytes < 420 * 1024,
    `Expected total eager JS (${(totalEagerJsBytes / 1024).toFixed(2)} KB) to be < 420 KB uncompressed`,
  );

  const orbJsAsset = allAssets.find((f) => /^managed-agent-orb-[^.]+\.js$/.test(f));
  assert.ok(orbJsAsset, 'Expected managed-agent-orb JS chunk in dist/assets');
  const orbJsBytes = statSync(resolve(distAssetsDir, orbJsAsset)).size;
  assert.ok(
    orbJsBytes < 420 * 1024,
    `Expected managed-agent-orb JS (${(orbJsBytes / 1024).toFixed(2)} KB) to be < 420 KB uncompressed`,
  );

  const orbCssAsset = allAssets.find((f) => /^managed-agent-orb-[^.]+\.css$/.test(f));
  assert.ok(orbCssAsset, 'Expected managed-agent-orb CSS chunk in dist/assets');
  const orbCssBytes = statSync(resolve(distAssetsDir, orbCssAsset)).size;
  assert.ok(
    orbCssBytes < 150 * 1024,
    `Expected managed-agent-orb CSS (${(orbCssBytes / 1024).toFixed(2)} KB) to drop below 150 KB after extracting voice/IUI CSS`,
  );

  // 2. Lazy modules & settings.json payloads must NOT appear in managed-agent-orb or any eager chunk
  const forbiddenEagerMarkers: Array<{ label: string; marker: string; lazyChunkPrefix: string }> = [
    {
      label: 'gemini-live-webrtc-client.ts',
      marker: 'webrtc.connected',
      lazyChunkPrefix: 'LiveVoiceRuntimeBridge-',
    },
    {
      label: 'live-audio-output.ts',
      marker: 'createMediaStreamDestination',
      lazyChunkPrefix: 'LiveVoiceRuntimeBridge-',
    },
    {
      label: 'LiveVoiceAmbientOverlay.tsx',
      marker: 'hi0-voice-ambient__canvas',
      lazyChunkPrefix: 'LiveVoiceRuntimeBridge-',
    },
    {
      label: 'LiveSubtitleOverlay.tsx',
      marker: 'hi0-live-subtitles__viewport',
      lazyChunkPrefix: 'LiveVoiceRuntimeBridge-',
    },
    {
      label: 'IntelligentUiRenderer.tsx',
      marker: 'hi0-iui__rangelist-row',
      lazyChunkPrefix: 'IntelligentUiRenderer-',
    },
    {
      label: '@hi0/protocol/intelligent-ui compiler',
      marker: 'range-list',
      lazyChunkPrefix: 'intelligent-ui-compiler-',
    },
    {
      label: 'en/settings.json',
      marker: 'App Token (xapp-)',
      lazyChunkPrefix: 'settings-',
    },
    {
      label: 'zh-Hans/settings.json',
      marker: '应用令牌（xapp-）',
      lazyChunkPrefix: 'settings-',
    },
  ];

  for (const [relPath, content] of eagerJsContents) {
    for (const { label, marker } of forbiddenEagerMarkers) {
      assert.equal(
        content.includes(marker),
        false,
        `Eager chunk ${relPath} must not contain lazy ${label} marker "${marker}"`,
      );
    }
  }

  // Confirm each marker actually exists in its target lazy JS chunk (guards against vacuous minification checks)
  for (const { label, marker, lazyChunkPrefix } of forbiddenEagerMarkers) {
    const candidateFiles = allAssets.filter(
      (f) => f.startsWith(lazyChunkPrefix) && f.endsWith('.js'),
    );
    const foundInLazy = candidateFiles.some((f) =>
      readFileSync(resolve(distAssetsDir, f), 'utf8').includes(marker),
    );
    assert.equal(
      foundInLazy,
      true,
      `Expected lazy chunk (${lazyChunkPrefix}*.js) to contain ${label} marker "${marker}"`,
    );
  }

  // Eager CSS must not contain extracted voice overlay or generative UI stylesheet rules
  for (const relPath of eager.css) {
    const css = readFileSync(resolve(distDir, relPath), 'utf8');
    assert.equal(
      css.includes('.hi0-voice-ambient'),
      false,
      `Eager CSS ${relPath} must not contain extracted .hi0-voice-ambient rules`,
    );
    assert.equal(
      css.includes('.hi0-live-subtitles'),
      false,
      `Eager CSS ${relPath} must not contain extracted .hi0-live-subtitles rules`,
    );
    assert.equal(
      css.includes('.hi0-iui__rangelist-row'),
      false,
      `Eager CSS ${relPath} must not contain extracted .hi0-iui rules`,
    );
  }

  // 3. Expected lazy async chunks must be emitted and NOT preloaded in dist/index.html
  const eagerSet = new Set([...eager.js, ...eager.css]);
  const expectedLazyPatterns: Array<{ label: string; re: RegExp; minCount?: number }> = [
    { label: 'App JS', re: /^App-[^.]+\.js$/ },
    { label: 'space-stage JS', re: /^space-stage-[^.]+\.js$/ },
    { label: 'vendor-wland JS', re: /^vendor-wland-[^.]+\.js$/ },
    { label: 'managed-agent-orb JS', re: /^managed-agent-orb-[^.]+\.js$/ },
    { label: 'managed-agent-orb CSS', re: /^managed-agent-orb-[^.]+\.css$/ },
    { label: 'vendor-ui JS', re: /^vendor-ui-[^.]+\.js$/ },
    { label: 'vendor-ui CSS', re: /^vendor-ui-[^.]+\.css$/ },
    { label: 'en base locale JS chunk', re: /^locale-en-[^.]+\.js$/ },
    { label: 'zh-Hans base locale JS chunk', re: /^locale-zh-Hans-[^.]+\.js$/ },
    { label: 'LiveVoiceRuntimeBridge JS', re: /^LiveVoiceRuntimeBridge-[^.]+\.js$/ },
    { label: 'LiveVoiceRuntimeBridge CSS', re: /^LiveVoiceRuntimeBridge-[^.]+\.css$/ },
    { label: 'IntelligentUiRenderer JS', re: /^IntelligentUiRenderer-[^.]+\.js$/ },
    { label: 'IntelligentUiRenderer CSS', re: /^IntelligentUiRenderer-[^.]+\.css$/ },
    { label: 'intelligent-ui-compiler JS', re: /^intelligent-ui-compiler-[^.]+\.js$/ },
    { label: 'settings locale JS chunks (en & zh-Hans)', re: /^settings-[^.]+\.js$/, minCount: 2 },
  ];

  for (const { label, re, minCount = 1 } of expectedLazyPatterns) {
    const matches = allAssets.filter((f) => re.test(f));
    assert.ok(
      matches.length >= minCount,
      `Expected at least ${minCount} lazy chunk(s) for ${label}, found: ${matches.join(', ') || 'none'}`,
    );
    for (const file of matches) {
      assert.equal(
        eagerSet.has(`assets/${file}`),
        false,
        `Lazy chunk assets/${file} must not be preloaded in dist/index.html`,
      );
    }
  }
});

function extractStaticChunkImports(code: string): string[] {
  const imports: string[] = [];
  const staticImportRe =
    /\b(?:import|export)\s*(?:(?:\*\s*(?:as\s+[\w$]+\s+)?|\{[^}]*\}|[\w$]+(?:\s*,\s*(?:\*\s*as\s+[\w$]+|\{[^}]*\}))?)\s*from\s*)?['"]\.\/([^'"]+\.js)['"]/g;
  for (const match of code.matchAll(staticImportRe)) {
    if (match[1]) imports.push(match[1]);
  }
  return [...new Set(imports)];
}

let cachedBuildOutput: { stdout: string; stderr: string } | null = null;

function runProductionBuild(): { stdout: string; stderr: string } {
  if (cachedBuildOutput) return cachedBuildOutput;
  const result = spawnSync('pnpm', ['build'], {
    cwd: consoleRoot,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  assert.equal(
    result.status,
    0,
    `pnpm build failed (exit ${result.status}):\n${result.stdout ?? ''}\n${result.stderr ?? ''}`,
  );
  cachedBuildOutput = {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
  return cachedBuildOutput;
}

test('production build emits zero Circular chunk warnings and isolates managed-agent-orb from store and lazy routes', () => {
  const { stdout, stderr } = runProductionBuild();
  const combinedOutput = `${stdout}\n${stderr}`;
  assert.doesNotMatch(
    combinedOutput,
    /Circular chunk:/i,
    `Expected zero Rollup Circular chunk warnings during production build, got:\n${combinedOutput}`,
  );

  const jsAssets = readdirSync(distAssetsDir).filter((name) => name.endsWith('.js'));
  const sharedCoreChunk = jsAssets.find((name) => name.startsWith('shared-core-'));
  const storeChunk = jsAssets.find((name) => name.startsWith('managed-agent-store-'));
  const orbChunk = jsAssets.find((name) => name.startsWith('managed-agent-orb-'));

  assert.ok(sharedCoreChunk, 'Expected dedicated shared-core-*.js chunk');
  assert.ok(storeChunk, 'Expected dedicated managed-agent-store-*.js chunk');
  assert.ok(orbChunk, 'Expected dedicated managed-agent-orb-*.js chunk');

  const sharedCoreImports = extractStaticChunkImports(
    readFileSync(join(distAssetsDir, sharedCoreChunk), 'utf8'),
  );
  assert.equal(
    sharedCoreImports.includes(storeChunk),
    false,
    `shared-core (${sharedCoreChunk}) must not statically import managed-agent-store (${storeChunk})`,
  );
  assert.equal(
    sharedCoreImports.includes(orbChunk),
    false,
    `shared-core (${sharedCoreChunk}) must not statically import managed-agent-orb (${orbChunk})`,
  );

  const storeImports = extractStaticChunkImports(
    readFileSync(join(distAssetsDir, storeChunk), 'utf8'),
  );
  assert.equal(
    storeImports.includes(orbChunk),
    false,
    `managed-agent-store (${storeChunk}) must not statically import managed-agent-orb (${orbChunk})`,
  );

  const isolatedLazyRoutePrefixes = [
    'SettingsModal-',
    'Hi0Onboarding-',
    'ConnectorsSettingsSection-',
    'ArtifactInspectorDrawer-',
    'ManagedMarkdown-',
    'Hi0BrowserWindow-',
    'StandaloneArtifactViewer-',
    'Hi0ActivityApp-',
  ];

  for (const prefix of isolatedLazyRoutePrefixes) {
    const matches = jsAssets.filter((name) => name.startsWith(prefix));
    assert.ok(matches.length > 0, `Expected lazy route chunk matching ${prefix}*.js`);
    for (const chunkName of matches) {
      const staticImports = extractStaticChunkImports(
        readFileSync(join(distAssetsDir, chunkName), 'utf8'),
      );
      assert.equal(
        staticImports.includes(orbChunk),
        false,
        `Lazy route chunk ${chunkName} must not statically import managed-agent-orb (${orbChunk})`,
      );
    }
  }

  // Only direct orb consumers (the lazy App shell chunk) should statically import managed-agent-orb.
  const allOrbImporters = jsAssets.filter((chunkName) =>
    extractStaticChunkImports(readFileSync(join(distAssetsDir, chunkName), 'utf8')).includes(
      orbChunk,
    ),
  );
  assert.ok(allOrbImporters.length > 0, 'Expected lazy App chunk to import managed-agent-orb');
  for (const importer of allOrbImporters) {
    assert.match(
      importer,
      /^App-/,
      `Unexpected non-App chunk ${importer} statically importing managed-agent-orb (${orbChunk})`,
    );
  }

  // Zero chunks should statically import space-stage (it must load strictly on demand via dynamic import).
  const stageChunk = jsAssets.find((name) => name.startsWith('space-stage-'));
  const wlandChunk = jsAssets.find((name) => name.startsWith('vendor-wland-'));
  assert.ok(stageChunk, 'Expected dedicated space-stage-*.js chunk');
  assert.ok(wlandChunk, 'Expected dedicated vendor-wland-*.js chunk');
  const stageStaticImporters = jsAssets.filter((chunkName) =>
    extractStaticChunkImports(readFileSync(join(distAssetsDir, chunkName), 'utf8')).includes(
      stageChunk,
    ),
  );
  assert.deepEqual(
    stageStaticImporters,
    [],
    `No chunk should statically import space-stage (${stageChunk}), found: ${stageStaticImporters.join(', ')}`,
  );
  const wlandStaticImporters = jsAssets.filter((chunkName) =>
    extractStaticChunkImports(readFileSync(join(distAssetsDir, chunkName), 'utf8')).includes(
      wlandChunk,
    ),
  );
  assert.ok(wlandStaticImporters.includes(stageChunk), 'Expected space-stage to import vendor-wland');
  for (const importer of wlandStaticImporters) {
    assert.match(
      importer,
      /^(space-stage|keymaps)-/,
      `Unexpected chunk ${importer} statically importing vendor-wland (${wlandChunk})`,
    );
  }
});

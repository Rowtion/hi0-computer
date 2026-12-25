import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const consoleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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

test('App.tsx and WlandStage.tsx lazy-load overlays and browser views without static component imports', () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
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
  const distHtmlPath = resolve(consoleRoot, 'dist/index.html');
  const distAssetsDir = resolve(consoleRoot, 'dist/assets');
  if (!existsSync(distHtmlPath) || !existsSync(distAssetsDir)) {
    // Allow running unit tests standalone before a production build.
    return;
  }

  const indexHtml = readFileSync(distHtmlPath, 'utf8');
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

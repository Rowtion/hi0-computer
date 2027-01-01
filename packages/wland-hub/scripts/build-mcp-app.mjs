#!/usr/bin/env node
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, '..');
const liveEntryFile = join(pkgRoot, 'mcp-app-ui', 'live-desktop.ts');
const distDir = join(pkgRoot, 'dist');
const liveOutHtmlFile = join(distDir, 'mcp-app-live.html');
const firewallSrcFile = resolve(pkgRoot, '..', '..', 'container', 'firewall.py');
const firewallOutFile = join(distDir, 'firewall.py');
const artifactLibsSrcDir = join(pkgRoot, 'assets', 'artifact-libs');
const artifactLibsOutDir = join(distDir, 'artifact-libs');
const desktopAssetsSrcDir = join(pkgRoot, 'assets', 'desktop');
const desktopAssetsOutDir = join(distDir, 'desktop');

async function bundleEntry(entry) {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    define: {
      'process.env.NODE_ENV': '"production"',
    },
  });
  return result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
}

const liveJsCode = await bundleEntry(liveEntryFile);

const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Hi0 Computer</title>
<style>
  :root {
    --bg: var(--color-background-primary, #0b0e13);
    --fg: var(--color-text-primary, #eaf0f7);
    --fg-muted: var(--color-text-secondary, #92a2b4);
    --border: var(--color-border-primary, rgba(196, 226, 248, 0.12));
    --warn: #d4891c;
    --btn-bg: rgba(196, 226, 248, 0.08);
    --btn-bg-hover: rgba(196, 226, 248, 0.15);
    --font: var(--font-sans, -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", system-ui, sans-serif);
  }
  [data-hi0-theme="light"],
  [data-theme="light"] {
    --bg: var(--color-background-primary, #ffffff);
    --fg: var(--color-text-primary, #111318);
    --fg-muted: var(--color-text-secondary, #525866);
    --border: var(--color-border-primary, rgba(17, 19, 24, 0.12));
    --warn: #a65d08;
    --btn-bg: rgba(17, 19, 24, 0.05);
    --btn-bg-hover: rgba(17, 19, 24, 0.1);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    min-height: 440px;
    background: var(--bg);
    color: var(--fg);
    font-family: var(--font);
    font-size: 13px;
    overflow: hidden;
    -webkit-font-smoothing: antialiased;
  }
  .shell {
    position: fixed;
    inset: 0;
    width: 100%;
    height: 100%;
    background: var(--bg);
  }
  iframe.console-frame {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    border: 0;
    background: var(--bg);
    opacity: 0;
    pointer-events: none;
    transition: opacity 160ms ease;
  }
  .shell.is-ready iframe.console-frame {
    opacity: 1;
    pointer-events: auto;
  }
  .placeholder {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    padding: 24px;
    text-align: center;
  }
  .shell.is-ready .placeholder {
    display: none;
  }
  .status-title {
    font-size: 14px;
    font-weight: 600;
    color: var(--fg);
  }
  .status-hint {
    margin: 0;
    max-width: 300px;
    line-height: 1.45;
    color: var(--fg-muted);
    font-size: 12px;
  }
  .btn {
    appearance: none;
    height: 30px;
    padding: 0 14px;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: var(--btn-bg);
    color: var(--fg);
    font: inherit;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
  }
  .btn:hover { background: var(--btn-bg-hover); }
  .btn-accent { background: var(--warn); border-color: transparent; color: #0b0e13; }
  [data-theme="light"] .btn-accent { color: #ffffff; }
  .btn[hidden] { display: none; }
</style>
</head>
<body>
<div class="shell" id="live-shell">
  <iframe
    id="console-frame"
    class="console-frame"
    title="Hi0 Computer"
    allow="clipboard-read; clipboard-write"
  ></iframe>
  <div class="placeholder">
    <span class="status-title" id="status-label">Connecting to Hi0 Computer…</span>
    <p class="status-hint" id="status-hint">Loading live desktop console</p>
    <button type="button" class="btn" id="btn-retry" hidden>Retry</button>
  </div>
</div>
<script>${liveJsCode}</script>
</body>
</html>
`;

mkdirSync(distDir, { recursive: true });
writeFileSync(liveOutHtmlFile, html, 'utf8');
console.log(
  `[build-mcp-app] wrote ${liveOutHtmlFile} (${(Buffer.byteLength(html, 'utf8') / 1024).toFixed(1)} KB)`,
);

if (!existsSync(firewallSrcFile)) {
  throw new Error(`[build-mcp-app] missing single-source firewall script: ${firewallSrcFile}`);
}
copyFileSync(firewallSrcFile, firewallOutFile);
try {
  chmodSync(firewallOutFile, 0o755);
} catch {
  // Non-fatal on Windows
}
console.log(`[build-mcp-app] copied ${firewallSrcFile} -> ${firewallOutFile}`);

if (existsSync(artifactLibsSrcDir)) {
  mkdirSync(artifactLibsOutDir, { recursive: true });
  let copiedLibs = 0;
  for (const name of readdirSync(artifactLibsSrcDir)) {
    if (name.startsWith('.')) continue;
    copyFileSync(join(artifactLibsSrcDir, name), join(artifactLibsOutDir, name));
    copiedLibs += 1;
  }
  console.log(`[build-mcp-app] synced ${copiedLibs} offline artifact libs -> ${artifactLibsOutDir}`);
}

if (existsSync(desktopAssetsSrcDir)) {
  mkdirSync(desktopAssetsOutDir, { recursive: true });
  let copiedDesktop = 0;
  for (const name of readdirSync(desktopAssetsSrcDir)) {
    if (name.startsWith('.')) continue;
    copyFileSync(join(desktopAssetsSrcDir, name), join(desktopAssetsOutDir, name));
    copiedDesktop += 1;
  }
  console.log(`[build-mcp-app] synced ${copiedDesktop} desktop assets -> ${desktopAssetsOutDir}`);
}

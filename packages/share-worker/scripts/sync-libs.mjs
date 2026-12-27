#!/usr/bin/env node
/**
 * Syncs Hi0's shared offline frontend libraries (`/__hi0_libs/*`) to the deployed
 * `@hi0/share-worker` Cloudflare Worker R2 bucket once per release so individual
 * Artifact uploads stay tiny (~20–80 KiB) and publish in < 1 second.
 *
 * Usage:
 *   HI0_SHARE_ENDPOINT=https://hi0.app HI0_SHARE_ADMIN_SECRET=... pnpm --filter @hi0/share-worker sync-libs
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..', '..');
const libsDir = resolve(repoRoot, 'packages', 'wland-hub', 'assets', 'artifact-libs');

const endpoint = (process.env.HI0_SHARE_ENDPOINT || '').trim().replace(/\/+$/, '');
const adminSecret = (process.env.HI0_SHARE_ADMIN_SECRET || '').trim();

if (!endpoint || !adminSecret) {
  console.error(
    'Missing HI0_SHARE_ENDPOINT or HI0_SHARE_ADMIN_SECRET.\n' +
      'Example: HI0_SHARE_ENDPOINT=https://hi0.app HI0_SHARE_ADMIN_SECRET=your-secret pnpm --filter @hi0/share-worker sync-libs',
  );
  process.exit(1);
}

const MIME_MAP = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
};

async function main() {
  const entries = readdirSync(libsDir).sort();
  let uploaded = 0;

  for (const rawFile of entries) {
    const isGz = rawFile.endsWith('.gz');
    const logicalName = isGz ? rawFile.slice(0, -3) : rawFile;
    const ext = extname(logicalName).toLowerCase();
    const contentType = MIME_MAP[ext] || 'application/octet-stream';
    const rawData = readFileSync(resolve(libsDir, rawFile));
    // Decompress local .gz assets before uploading to R2 so Cloudflare Edge can negotiate
    // Brotli/Gzip cleanly for every client without double-encoding issues.
    const data = isGz ? gunzipSync(rawData) : rawData;

    const res = await fetch(`${endpoint}/api/v1/admin/libs/${encodeURIComponent(logicalName)}`, {
      method: 'PUT',
      headers: {
        'x-hi0-admin-secret': adminSecret,
        'content-type': contentType,
      },
      body: data,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Failed uploading ${logicalName}: HTTP ${res.status} ${text}`);
    }
    uploaded += 1;
    console.log(`[sync-libs] uploaded ${logicalName} (${data.byteLength} bytes)`);
  }

  // Also upload virtual ESM shims from compiled @hi0/wland-hub so `import ... from 'three'` / `'three/addons'` works on the public edge
  const hubArtifactsMod = await import(
    resolve(repoRoot, 'packages', 'wland-hub', 'dist', 'artifacts', 'artifact-libs.js')
  );
  const virtualEsmNames = [
    'esm-react.mjs',
    'esm-react-dom.mjs',
    'esm-react-dom-client.mjs',
    'esm-lucide-react.mjs',
    'esm-three.mjs',
    'esm-three-addons.mjs',
  ];
  for (const name of virtualEsmNames) {
    const lib = hubArtifactsMod.readArtifactLib(name);
    if (!lib) continue;
    const res = await fetch(`${endpoint}/api/v1/admin/libs/${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: {
        'x-hi0-admin-secret': adminSecret,
        'content-type': lib.contentType,
      },
      body: lib.data,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Failed uploading ${name}: HTTP ${res.status} ${text}`);
    }
    uploaded += 1;
    console.log(`[sync-libs] uploaded virtual shim ${name} (${lib.data.byteLength} bytes)`);
  }

  console.log(`[sync-libs] done: synced ${uploaded} shared libraries -> ${endpoint}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

#!/usr/bin/env node
/**
 * Syncs Hi0's shared offline frontend libraries (`/__hi0_libs/*`) to the deployed
 * `@hi0/share-worker` Cloudflare Worker R2 bucket once per release so individual
 * Artifact uploads stay tiny (~20–80 KiB) and publish in < 1 second.
 *
 * Usage:
 *   HI0_SHARE_ENDPOINT=https://hi0.app HI0_SHARE_ADMIN_SECRET=... pnpm --filter @hi0/share-worker sync-libs
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..', '..');

const endpoint = (process.env.HI0_SHARE_ENDPOINT || '').trim().replace(/\/+$/, '');
const adminSecret = (process.env.HI0_SHARE_ADMIN_SECRET || '').trim();

if (!endpoint || !adminSecret) {
  console.error(
    'Missing HI0_SHARE_ENDPOINT or HI0_SHARE_ADMIN_SECRET.\n' +
      'Example: HI0_SHARE_ENDPOINT=https://hi0.app HI0_SHARE_ADMIN_SECRET=your-secret pnpm --filter @hi0/share-worker sync-libs',
  );
  process.exit(1);
}

async function uploadLibrary(name, lib, kind) {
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
    throw new Error(`Failed uploading ${kind} ${name}: HTTP ${res.status} ${text}`);
  }
  console.log(`[sync-libs] uploaded ${kind} ${name} (${lib.data.byteLength} bytes)`);
}

async function main() {
  const hubArtifactsMod = await import(
    pathToFileURL(resolve(repoRoot, 'packages', 'wland-hub', 'dist', 'artifacts', 'artifact-libs.js')).href
  );

  let uploaded = 0;

  const bundledEntries = hubArtifactsMod.listArtifactLibs();
  for (const entry of bundledEntries) {
    const lib = hubArtifactsMod.readArtifactLib(entry.name);
    if (!lib) {
      throw new Error(`Canonical bundled library failed to resolve via readArtifactLib(): ${entry.name}`);
    }
    await uploadLibrary(entry.name, lib, 'bundled library');
    uploaded += 1;
  }

  const virtualEsmNames = hubArtifactsMod.listVirtualEsmArtifactLibs();
  for (const name of virtualEsmNames) {
    const lib = hubArtifactsMod.readArtifactLib(name);
    if (!lib) {
      throw new Error(`Canonical virtual ESM shim failed to resolve via readArtifactLib(): ${name}`);
    }
    await uploadLibrary(name, lib, 'virtual shim');
    uploaded += 1;
  }

  console.log(`[sync-libs] done: synced ${uploaded} shared libraries -> ${endpoint}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

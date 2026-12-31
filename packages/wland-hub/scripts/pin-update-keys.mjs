#!/usr/bin/env node
/**
 * Build-time Ed25519 update public key pinning script for @hi0/wland-hub.
 *
 * Reads `HI0_UPDATE_PUBLIC_KEY` (single key or comma-separated list of base64
 * raw/SPKI or PEM Ed25519 public keys), validates each key with `node:crypto`,
 * and writes `dist/pinned-update-keys.json` so shipped bundles pin the
 * production signing key(s) in `DEFAULT_UPDATE_PUBLIC_KEYS`.
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(__dirname, '..');

async function loadUpdateSignatureModule() {
  const distPath = join(pkgRoot, 'dist', 'update-signature.js');
  const srcPath = join(pkgRoot, 'src', 'update-signature.ts');
  const candidates = existsSync(distPath) ? [distPath, srcPath] : [srcPath, distPath];
  let lastErr;
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      return await import(pathToFileURL(candidate).href);
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `Unable to load @hi0/wland-hub update-signature module. Build @hi0/wland-hub or run with 'node --import tsx'.` +
      (lastErr ? ` (${lastErr instanceof Error ? lastErr.message : String(lastErr)})` : ''),
  );
}

const { normalizePublicKeyList, parseEd25519PublicKey } = await loadUpdateSignatureModule();

export function writePinnedUpdateKeys(options = {}) {
  const outFile = resolve(options.outFile ?? join(pkgRoot, 'dist', 'pinned-update-keys.json'));
  const rawInput =
    options.rawPublicKey !== undefined ? options.rawPublicKey : process.env.HI0_UPDATE_PUBLIC_KEY;
  const requireKey = Boolean(options.requireKey);

  const keys = normalizePublicKeyList(rawInput);
  for (const key of keys) {
    parseEd25519PublicKey(key);
  }
  if (requireKey && keys.length === 0) {
    throw new Error(
      'Pinned Ed25519 update public key is required (--require-key), but HI0_UPDATE_PUBLIC_KEY is empty.',
    );
  }

  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify({ keys }, null, 2)}\n`, 'utf8');
  return { outFile, keys };
}

const isDirectRun =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const args = new Set(process.argv.slice(2));
  const requireKey = args.has('--require-key');
  const { outFile, keys } = writePinnedUpdateKeys({ requireKey });
  if (keys.length > 0) {
    console.log(`Pinned ${keys.length} Ed25519 update public key(s) into ${outFile}`);
  }
}

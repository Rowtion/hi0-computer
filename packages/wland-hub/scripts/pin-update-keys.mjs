#!/usr/bin/env node
/**
 * Build-time Ed25519 update public key pinning script for @hi0/wland-hub.
 *
 * Reads `HI0_UPDATE_PUBLIC_KEY` (single key or comma-separated list of base64
 * raw/SPKI or PEM Ed25519 public keys), validates each key with `node:crypto`,
 * and writes `dist/pinned-update-keys.json` so shipped bundles pin the
 * production signing key(s) in `DEFAULT_UPDATE_PUBLIC_KEYS`.
 */

import { createPublicKey } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function parseUpdatePublicKeyList(rawInput) {
  if (typeof rawInput !== 'string') return [];
  const trimmed = rawInput.trim();
  if (!trimmed) return [];
  const normalized = trimmed.includes('BEGIN PUBLIC KEY') && trimmed.includes('\\n')
    ? trimmed.replace(/\\n/g, '\n')
    : trimmed;
  const out = [];
  const pemRe = /-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g;
  let matchedPem = false;
  let m;
  while ((m = pemRe.exec(normalized)) !== null) {
    matchedPem = true;
    out.push(m[0].trim());
  }
  const remainder = matchedPem ? normalized.replace(pemRe, '') : normalized;
  for (const part of remainder.split(',')) {
    const key = part.trim();
    if (key) out.push(key);
  }
  return Array.from(new Set(out));
}

function validateEd25519PublicKey(keyInput) {
  const trimmed = String(keyInput || '').trim();
  if (!trimmed) {
    throw new Error('Empty Ed25519 public key');
  }
  let keyObj;
  if (trimmed.includes('BEGIN PUBLIC KEY')) {
    const pem = trimmed.includes('\\n') ? trimmed.replace(/\\n/g, '\n') : trimmed;
    keyObj = createPublicKey({ key: pem, format: 'pem', type: 'spki' });
  } else {
    const derOrRaw = Buffer.from(trimmed, 'base64');
    if (derOrRaw.length === 0) {
      throw new Error('Invalid base64 Ed25519 public key');
    }
    const spki =
      derOrRaw.length === 32 ? Buffer.concat([ED25519_SPKI_PREFIX, derOrRaw]) : derOrRaw;
    keyObj = createPublicKey({ key: spki, format: 'der', type: 'spki' });
  }
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error(
      `Expected Ed25519 public key, received ${keyObj.asymmetricKeyType ?? 'unknown'}`,
    );
  }
}

export function writePinnedUpdateKeys(options = {}) {
  const here = dirname(fileURLToPath(import.meta.url));
  const pkgRoot = resolve(here, '..');
  const outFile = resolve(options.outFile ?? join(pkgRoot, 'dist', 'pinned-update-keys.json'));
  const rawInput =
    options.rawPublicKey !== undefined ? options.rawPublicKey : process.env.HI0_UPDATE_PUBLIC_KEY;
  const requireKey = Boolean(options.requireKey);

  const keys = parseUpdatePublicKeyList(rawInput);
  for (const key of keys) {
    validateEd25519PublicKey(key);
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

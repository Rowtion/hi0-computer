#!/usr/bin/env node
/**
 * Prunes superseded versioned runtime builds under R2 prefix `runtime/v1/builds/<build_id>/`.
 *
 * Safety invariants:
 *   1. Never deletes any build ID referenced by `runtime/v1/manifest.json` (any platform or mirror)
 *      or explicitly protected via `RUNTIME_BUILD_ID`.
 *   2. Refuses to delete anything if the protected build ID set is empty (prevents accidental
 *      mass deletion when manifest parsing fails or before versioned builds are live).
 *   3. Always retains the `KEEP_RECENT_BUILDS` (default: 3) most recent superseded builds AND
 *      any superseded build modified within `RETENTION_DAYS` (default: 30) days.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const BUILDS_KEY_PREFIX = 'runtime/v1/builds/';
const BUILD_URL_PATH_RE = /^\/runtime\/v1\/builds\/([^/]+)\//;
const BUILD_KEY_RE = /^runtime\/v1\/builds\/([^/]+)\/.+$/;
const MS_PER_DAY = 86_400_000;

function extractBuildIdFromUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    const match = BUILD_URL_PATH_RE.exec(parsed.pathname);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/**
 * Extracts all versioned runtime build IDs referenced by a runtime manifest.
 * Supports top-level legacy `url`, `platforms`, `images`, and `mirrors`.
 */
export function extractProtectedBuildIds(manifest) {
  const protectedIds = new Set();
  if (!manifest || typeof manifest !== 'object') {
    return protectedIds;
  }

  const collectFromEntry = (entry) => {
    if (!entry || typeof entry !== 'object') return;
    const directId = extractBuildIdFromUrl(entry.url);
    if (directId) protectedIds.add(directId);
    if (Array.isArray(entry.mirrors)) {
      for (const mirrorUrl of entry.mirrors) {
        const mirrorId = extractBuildIdFromUrl(mirrorUrl);
        if (mirrorId) protectedIds.add(mirrorId);
      }
    }
  };

  collectFromEntry(manifest);
  for (const mapKey of ['platforms', 'images']) {
    const map = manifest[mapKey];
    if (map && typeof map === 'object') {
      for (const entry of Object.values(map)) {
        collectFromEntry(entry);
      }
    }
  }

  return protectedIds;
}

/**
 * Selects superseded runtime build prefixes eligible for deletion.
 */
export function selectBuildsToPrune(
  objects,
  { protectedBuildIds, nowMs = Date.now(), retentionDays = 30, keepRecent = 3 } = {},
) {
  const protectedSet = new Set(protectedBuildIds || []);
  const byBuildId = new Map();

  for (const obj of Array.isArray(objects) ? objects : []) {
    if (!obj || typeof obj.Key !== 'string') continue;
    const match = BUILD_KEY_RE.exec(obj.Key);
    if (!match) continue;
    const buildId = match[1];
    const modifiedMs =
      obj.LastModified instanceof Date
        ? obj.LastModified.getTime()
        : Date.parse(String(obj.LastModified || ''));
    if (!Number.isFinite(modifiedMs)) continue;

    const existing = byBuildId.get(buildId);
    if (existing) {
      existing.keys.push(obj.Key);
      if (modifiedMs > existing.latestModifiedMs) {
        existing.latestModifiedMs = modifiedMs;
      }
    } else {
      byBuildId.set(buildId, {
        buildId,
        keys: [obj.Key],
        latestModifiedMs: modifiedMs,
      });
    }
  }

  const protectedFound = [];
  const superseded = [];

  for (const group of byBuildId.values()) {
    if (protectedSet.has(group.buildId)) {
      protectedFound.push(group.buildId);
    } else {
      superseded.push(group);
    }
  }

  // Newest superseded builds first so the recent rollback buffer is always kept.
  superseded.sort((a, b) => b.latestModifiedMs - a.latestModifiedMs || a.buildId.localeCompare(b.buildId));

  const retentionMs = Math.max(0, Number(retentionDays) || 0) * MS_PER_DAY;
  const keepCount = Math.max(0, Math.floor(Number(keepRecent) || 0));

  const keptBuildIds = [];
  const prunedBuildIds = [];
  const keysToDelete = [];

  for (let i = 0; i < superseded.length; i++) {
    const group = superseded[i];
    const ageMs = nowMs - group.latestModifiedMs;
    if (i < keepCount || ageMs <= retentionMs) {
      keptBuildIds.push(group.buildId);
    } else {
      prunedBuildIds.push(group.buildId);
      keysToDelete.push(...group.keys);
    }
  }

  return {
    protectedBuildIds: protectedFound.sort(),
    keptBuildIds,
    prunedBuildIds,
    keysToDelete,
  };
}

function parseNonNegativeInt(raw, fallback, name) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Invalid ${name}: expected non-negative integer, got ${raw}`);
  }
  return n;
}

function runAws(args) {
  return execFileSync('aws', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function listAllRuntimeBuildObjects(bucket, endpointUrl) {
  const objects = [];
  let continuationToken = '';

  while (true) {
    const args = [
      's3api',
      'list-objects-v2',
      '--endpoint-url',
      endpointUrl,
      '--bucket',
      bucket,
      '--prefix',
      BUILDS_KEY_PREFIX,
      '--output',
      'json',
    ];
    if (continuationToken) {
      args.push('--continuation-token', continuationToken);
    }
    const raw = runAws(args).trim();
    if (!raw) break;
    const page = JSON.parse(raw);
    if (Array.isArray(page.Contents)) {
      objects.push(...page.Contents);
    }
    if (page.IsTruncated && page.NextContinuationToken) {
      continuationToken = String(page.NextContinuationToken);
    } else {
      break;
    }
  }

  return objects;
}

function readLiveManifestFromR2(bucket, endpointUrl) {
  const raw = runAws([
    's3',
    'cp',
    `s3://${bucket}/runtime/v1/manifest.json`,
    '-',
    '--endpoint-url',
    endpointUrl,
  ]);
  return JSON.parse(raw);
}

function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run') || process.env.DRY_RUN === '1' || process.env.DRY_RUN === 'true';

  const accountId = (process.env.R2_ACCOUNT_ID || '').trim();
  const bucket = (process.env.R2_BUCKET || '').trim();
  const accessKeyId = (process.env.AWS_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (process.env.AWS_SECRET_ACCESS_KEY || '').trim();

  for (const [name, value] of [
    ['R2_ACCOUNT_ID', accountId],
    ['R2_BUCKET', bucket],
    ['AWS_ACCESS_KEY_ID', accessKeyId],
    ['AWS_SECRET_ACCESS_KEY', secretAccessKey],
  ]) {
    if (!value) {
      throw new Error(`Required environment variable is missing: ${name}`);
    }
  }

  const retentionDays = parseNonNegativeInt(process.env.RETENTION_DAYS, 30, 'RETENTION_DAYS');
  const keepRecent = parseNonNegativeInt(process.env.KEEP_RECENT_BUILDS, 3, 'KEEP_RECENT_BUILDS');
  const endpointUrl = `https://${accountId}.r2.cloudflarestorage.com`;

  const liveManifest = readLiveManifestFromR2(bucket, endpointUrl);
  const protectedBuildIds = extractProtectedBuildIds(liveManifest);

  const localManifestPath = (process.env.RUNTIME_MANIFEST_PATH || '').trim();
  if (localManifestPath) {
    const localManifest = JSON.parse(readFileSync(localManifestPath, 'utf8'));
    for (const id of extractProtectedBuildIds(localManifest)) {
      protectedBuildIds.add(id);
    }
  }

  const explicitBuildId = (process.env.RUNTIME_BUILD_ID || '').trim();
  if (explicitBuildId) {
    protectedBuildIds.add(explicitBuildId);
  }

  if (protectedBuildIds.size === 0) {
    console.log(
      'No versioned build IDs referenced in runtime/v1/manifest.json; skipping pruning for safety.',
    );
    return;
  }

  const objects = listAllRuntimeBuildObjects(bucket, endpointUrl);
  const plan = selectBuildsToPrune(objects, {
    protectedBuildIds,
    nowMs: Date.now(),
    retentionDays,
    keepRecent,
  });

  console.log(
    `Runtime R2 build retention (retentionDays=${retentionDays}, keepRecent=${keepRecent}, dryRun=${dryRun}):`,
  );
  console.log(`  Protected builds (${plan.protectedBuildIds.length}): ${plan.protectedBuildIds.join(', ') || 'none'}`);
  console.log(`  Kept superseded (${plan.keptBuildIds.length}): ${plan.keptBuildIds.join(', ') || 'none'}`);
  console.log(`  Prunable builds (${plan.prunedBuildIds.length}): ${plan.prunedBuildIds.join(', ') || 'none'}`);

  if (plan.keysToDelete.length === 0) {
    console.log('No expired superseded runtime build objects to delete.');
    return;
  }

  if (dryRun) {
    console.log(`[dry-run] Would delete ${plan.keysToDelete.length} object(s):`);
    for (const key of plan.keysToDelete) {
      console.log(`  s3://${bucket}/${key}`);
    }
    return;
  }

  for (const key of plan.keysToDelete) {
    console.log(`Deleting s3://${bucket}/${key}...`);
    runAws(['s3', 'rm', `s3://${bucket}/${key}`, '--endpoint-url', endpointUrl]);
  }
  console.log(
    `Pruned ${plan.prunedBuildIds.length} superseded runtime build(s) (${plan.keysToDelete.length} object(s)).`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

#!/usr/bin/env node
/**
 * Download pinned Chrome for Testing archives from Google's official bucket,
 * compute SHA-256 digests, and optionally upload them to Cloudflare R2 (`dl.hi0.app`)
 * under `deps/cft/<version>/<platform>/chrome-<platform>.zip`.
 *
 * Usage:
 *   node scripts/sync-cft-mirror.mjs [--version 159.0.8154.107] [--platforms mac-arm64,mac-x64,win64] [--bucket hi0-downloads] [--upload]
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const DEFAULT_VERSION = '159.0.8154.107';
const DEFAULT_PLATFORMS = ['mac-arm64', 'mac-x64', 'win64', 'linux64', 'linux-arm64'];
const UPSTREAM_BASE = 'https://storage.googleapis.com/chrome-for-testing-public';

function parseArgs(argv) {
  const out = {
    version: DEFAULT_VERSION,
    platforms: DEFAULT_PLATFORMS,
    bucket: process.env.HI0_R2_BUCKET || 'hi0-downloads',
    upload: false,
    keepFiles: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--version' && argv[i + 1]) {
      out.version = argv[++i];
    } else if (arg === '--platforms' && argv[i + 1]) {
      out.platforms = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--bucket' && argv[i + 1]) {
      out.bucket = argv[++i];
    } else if (arg === '--upload') {
      out.upload = true;
    } else if (arg === '--keep-files') {
      out.keepFiles = true;
    }
  }
  return out;
}

async function sha256File(filePath) {
  const hash = createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', resolve);
    stream.on('error', reject);
  });
  return hash.digest('hex');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const workDir = join(tmpdir(), `hi0-cft-sync-${opts.version}-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });

  const checksums = {};
  try {
    for (const platform of opts.platforms) {
      const filename = `chrome-${platform}.zip`;
      const url = `${UPSTREAM_BASE}/${opts.version}/${platform}/${filename}`;
      const localPath = join(workDir, filename);
      console.log(`[cft-sync] Downloading ${url} ...`);
      const res = await fetch(url);
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status} downloading ${url}`);
      }
      await pipeline(Readable.fromWeb(res.body), createWriteStream(localPath));
      const size = statSync(localPath).size;
      const sha256 = await sha256File(localPath);
      checksums[platform] = sha256;
      console.log(`[cft-sync] ${platform}: ${(size / (1024 * 1024)).toFixed(1)} MB | sha256=${sha256}`);

      if (opts.upload) {
        const key = `deps/cft/${opts.version}/${platform}/${filename}`;
        console.log(`[cft-sync] Uploading to R2 ${opts.bucket}/${key} ...`);
        execFileSync(
          'npx',
          [
            'wrangler',
            'r2',
            'object',
            'put',
            `${opts.bucket}/${key}`,
            '--file',
            localPath,
            '--content-type',
            'application/zip',
            '--remote',
          ],
          { stdio: 'inherit' },
        );
      }

      if (!opts.keepFiles) {
        rmSync(localPath, { force: true });
      }
    }

    console.log('\n// Paste into packages/wland-hub/src/cft-installer.ts (CFT_EXPECTED_SHA256):');
    console.log(JSON.stringify(checksums, null, 2));
  } finally {
    if (!opts.keepFiles) {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error('[cft-sync] Error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});

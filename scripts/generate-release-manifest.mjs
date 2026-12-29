#!/usr/bin/env node
/**
 * Hi0 Computer — Release Checksum & Manifest Generator (`pnpm release:manifest`)
 *
 * Scans a directory of built release installer assets, generates:
 *   - SHA256SUMS.txt (standard sha256sum format, sorted by filename)
 *   - latest.json    (Hi0ReleaseManifest schema accepted by packages/wland-hub/src/update-checker.ts)
 *
 * When HI0_UPDATE_PRIVATE_KEY is provided in the environment, signs latest.json
 * with Ed25519 via packages/wland-hub's signReleaseManifest and verifies the
 * resulting signature before writing/completing.
 */

import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const INSTALLER_FILE_RE = /\.(dmg|exe|msi|zip|appimage|deb|tar\.gz)$/i;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

let cachedSignatureMod = null;

async function loadUpdateSignatureModule() {
  if (cachedSignatureMod) return cachedSignatureMod;
  const distPath = join(ROOT, 'packages/wland-hub/dist/update-signature.js');
  const srcPath = join(ROOT, 'packages/wland-hub/src/update-signature.ts');
  const candidates = existsSync(distPath) ? [distPath, srcPath] : [srcPath, distPath];
  let lastErr;
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      cachedSignatureMod = await import(pathToFileURL(candidate).href);
      return cachedSignatureMod;
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `Unable to load @hi0/wland-hub update-signature module. Build @hi0/wland-hub or run with 'node --import tsx'.` +
      (lastErr ? ` (${lastErr instanceof Error ? lastErr.message : String(lastErr)})` : ''),
  );
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function normalizePrivateKeyInput(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.includes('BEGIN PRIVATE KEY') && trimmed.includes('\\n')) {
    return trimmed.replace(/\\n/g, '\n');
  }
  return trimmed;
}

function normalizePublicKeyInput(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.includes('BEGIN PUBLIC KEY') && trimmed.includes('\\n')) {
    return trimmed.replace(/\\n/g, '\n');
  }
  return trimmed;
}

function derivePublicKeyPem(privateKeyInput) {
  const trimmed = normalizePrivateKeyInput(privateKeyInput);
  const keyObj = trimmed.includes('BEGIN PRIVATE KEY')
    ? createPrivateKey({ key: trimmed, format: 'pem', type: 'pkcs8' })
    : createPrivateKey({ key: Buffer.from(trimmed, 'base64'), format: 'der', type: 'pkcs8' });
  return createPublicKey(keyObj).export({ format: 'pem', type: 'spki' }).toString();
}

export function resolvePlatformKeyForAsset(fileName, version) {
  const escapedVersion = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`^Hi0-${escapedVersion}(?:-arm64)?\\.dmg$`, 'i').test(fileName)) {
    return 'darwin-arm64';
  }
  const winSetupMatch = fileName.match(
    new RegExp(`^Hi0-${escapedVersion}-win-(x64|arm64)-setup\\.exe$`, 'i'),
  );
  if (winSetupMatch) {
    return `win32-${winSetupMatch[1].toLowerCase()}`;
  }
  const linuxAppImageMatch = fileName.match(
    new RegExp(`^Hi0-${escapedVersion}-linux-(x64|arm64)\\.AppImage$`, 'i'),
  );
  if (linuxAppImageMatch) {
    return `linux-${linuxAppImageMatch[1].toLowerCase()}-appimage`;
  }
  const linuxTarballMatch = fileName.match(
    new RegExp(`^Hi0-${escapedVersion}-linux-(x64|arm64)\\.tar\\.gz$`, 'i'),
  );
  if (linuxTarballMatch) {
    return `linux-${linuxTarballMatch[1].toLowerCase()}-tarball`;
  }
  return null;
}

export async function generateReleaseArtifacts(options) {
  const assetsDir = resolve(options.assetsDir);
  const outDir = resolve(options.outDir ?? assetsDir);
  const version = String(options.version || '').trim().replace(/^v/i, '');
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid SemVer version: '${options.version ?? ''}'`);
  }

  const tag = String(options.tag || `v${version}`).trim();
  const repo = String(options.repo || 'Rowtion/hi0-computer').trim();
  const releaseUrl = String(
    options.releaseUrl || `https://github.com/${repo}/releases/tag/${tag}`,
  ).trim();
  const downloadBaseUrl = String(
    options.downloadBaseUrl || `https://github.com/${repo}/releases/download/${tag}`,
  )
    .trim()
    .replace(/\/+$/, '');
  const publishedAt = String(options.publishedAt || new Date().toISOString()).trim();
  const prerelease =
    options.prerelease !== undefined ? Boolean(options.prerelease) : version.includes('-');
  const releaseName = String(options.releaseName || `Hi0 v${version}`).trim();
  const notes = typeof options.notes === 'string' && options.notes.trim() ? options.notes.trim() : undefined;

  if (!existsSync(assetsDir)) {
    throw new Error(`Assets directory does not exist: ${assetsDir}`);
  }

  const entries = readdirSync(assetsDir, { withFileTypes: true })
    .filter((ent) => ent.isFile() && INSTALLER_FILE_RE.test(ent.name))
    .map((ent) => ent.name)
    .sort((a, b) => a.localeCompare(b));

  if (entries.length === 0) {
    throw new Error(`No release installer assets found in ${assetsDir}`);
  }

  const checksumLines = [];
  const checksumByFile = new Map();
  const platforms = {};

  for (const fileName of entries) {
    const fullPath = join(assetsDir, fileName);
    const stat = statSync(fullPath);
    const sha256 = sha256File(fullPath);
    checksumLines.push(`${sha256}  ${fileName}`);
    checksumByFile.set(fileName, { sha256, sizeBytes: stat.size });

    const platformKey = resolvePlatformKeyForAsset(fileName, version);
    if (platformKey) {
      const artifactEntry = {
        url: `${downloadBaseUrl}/${encodeURIComponent(fileName)}`,
        sha256,
        sizeBytes: stat.size,
      };
      platforms[platformKey] = artifactEntry;
      const linuxAppImageKey = platformKey.match(/^linux-(x64|arm64)-appimage$/);
      if (linuxAppImageKey) {
        const genericLinuxKey = `linux-${linuxAppImageKey[1]}`;
        if (!platforms[genericLinuxKey]) {
          platforms[genericLinuxKey] = { ...artifactEntry };
        }
      }
    }
  }

  if (Object.keys(platforms).length === 0) {
    throw new Error(
      `No platform installer assets matched version '${version}' in ${assetsDir} (found: ${entries.join(', ')})`,
    );
  }

  // Sort platform keys deterministically
  const sortedPlatforms = {};
  for (const key of Object.keys(platforms).sort()) {
    sortedPlatforms[key] = platforms[key];
  }

  let manifest = {
    version,
    releaseName,
    prerelease,
    releaseUrl,
    publishedAt,
    ...(notes ? { notes } : {}),
    platforms: sortedPlatforms,
  };

  const requireSignature = Boolean(options.requireSignature);
  const privateKey = normalizePrivateKeyInput(options.privateKey);
  const configuredPublicKey = normalizePublicKeyInput(options.publicKey);
  let signed = false;

  if (privateKey) {
    const { signReleaseManifest, verifyReleaseManifestSignature } = await loadUpdateSignatureModule();
    manifest = signReleaseManifest(manifest, privateKey);
    const verifyKey = configuredPublicKey || derivePublicKeyPem(privateKey);
    const verification = verifyReleaseManifestSignature(manifest, verifyKey);
    if (!verification.valid) {
      throw new Error(
        `Generated latest.json failed Ed25519 signature verification: ${verification.reason || 'unknown error'}`,
      );
    }
    signed = true;
  } else if (requireSignature) {
    throw new Error(
      'Release manifest signature is required (--require-signature), but HI0_UPDATE_PRIVATE_KEY is missing or empty.',
    );
  }

  if (
    requireSignature &&
    (!signed ||
      typeof manifest.signature !== 'string' ||
      !manifest.signature.trim() ||
      typeof manifest.signatureAlg !== 'string' ||
      !manifest.signatureAlg.trim())
  ) {
    throw new Error(
      'Release manifest signature is required (--require-signature), but generated latest.json is unsigned.',
    );
  }

  mkdirSync(outDir, { recursive: true });
  const sha256SumsPath = join(outDir, 'SHA256SUMS.txt');
  const manifestPath = join(outDir, 'latest.json');
  const sha256SumsContent = `${checksumLines.join('\n')}\n`;
  const manifestContent = `${JSON.stringify(manifest, null, 2)}\n`;

  writeFileSync(sha256SumsPath, sha256SumsContent, 'utf8');
  writeFileSync(manifestPath, manifestContent, 'utf8');

  return {
    sha256SumsPath,
    manifestPath,
    manifest,
    checksums: Object.fromEntries(checksumByFile),
    signed,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      continue;
    }
    if (arg === '--prerelease') {
      opts.prerelease = true;
      continue;
    }
    if (arg === '--no-prerelease') {
      opts.prerelease = false;
      continue;
    }
    if (arg === '--require-signature') {
      opts.requireSignature = true;
      continue;
    }
    const next = argv[i + 1];
    if (arg === '--assets-dir' && next) {
      opts.assetsDir = next;
      i++;
    } else if (arg === '--out-dir' && next) {
      opts.outDir = next;
      i++;
    } else if (arg === '--version' && next) {
      opts.version = next;
      i++;
    } else if (arg === '--tag' && next) {
      opts.tag = next;
      i++;
    } else if (arg === '--repo' && next) {
      opts.repo = next;
      i++;
    } else if (arg === '--release-url' && next) {
      opts.releaseUrl = next;
      i++;
    } else if (arg === '--download-base-url' && next) {
      opts.downloadBaseUrl = next;
      i++;
    } else if (arg === '--published-at' && next) {
      opts.publishedAt = next;
      i++;
    } else if (arg === '--notes' && next) {
      opts.notes = next;
      i++;
    } else if (arg === '--release-name' && next) {
      opts.releaseName = next;
      i++;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return opts;
}

const isDirectRun =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    if (cli.help) {
      console.log(
        [
          'Usage: node scripts/generate-release-manifest.mjs --assets-dir <dir> [options]',
          '',
          'Options:',
          '  --assets-dir <dir>          Directory containing release installer assets (required)',
          '  --out-dir <dir>             Output directory for SHA256SUMS.txt & latest.json (default: --assets-dir)',
          '  --version <ver>             Release version without leading v (default: package.json version)',
          '  --tag <tag>                 Git release tag (default: v<version>)',
          '  --repo <owner/repo>         GitHub repository (default: GITHUB_REPOSITORY or Rowtion/hi0-computer)',
          '  --release-url <url>         Release page URL',
          '  --download-base-url <url>   Base download URL for installer assets',
          '  --published-at <iso>        ISO-8601 UTC timestamp (default: now)',
          '  --release-name <name>       Release display name (default: Hi0 v<version>)',
          '  --notes <text>              Optional release notes (also read from HI0_RELEASE_NOTES)',
          '  --prerelease                Force prerelease=true (default: auto from hyphen in version)',
          '  --require-signature         Fail if HI0_UPDATE_PRIVATE_KEY is missing or latest.json is unsigned',
          '',
          'Environment:',
          '  HI0_UPDATE_PRIVATE_KEY      Optional Ed25519 PKCS#8 private key (PEM or base64 DER) to sign latest.json',
          '  HI0_UPDATE_PUBLIC_KEY       Optional Ed25519 public key to cross-check signature after signing',
        ].join('\n'),
      );
      process.exit(0);
    }

    if (!cli.assetsDir) {
      throw new Error('Missing required --assets-dir <dir> argument');
    }

    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    const result = await generateReleaseArtifacts({
      assetsDir: cli.assetsDir,
      outDir: cli.outDir,
      version: cli.version || pkg.version,
      tag: cli.tag,
      repo: cli.repo || process.env.GITHUB_REPOSITORY || 'Rowtion/hi0-computer',
      releaseUrl: cli.releaseUrl,
      downloadBaseUrl: cli.downloadBaseUrl || process.env.HI0_RELEASE_DOWNLOAD_BASE_URL,
      publishedAt: cli.publishedAt,
      releaseName: cli.releaseName,
      notes: cli.notes ?? process.env.HI0_RELEASE_NOTES,
      prerelease: cli.prerelease,
      requireSignature: cli.requireSignature,
      privateKey: process.env.HI0_UPDATE_PRIVATE_KEY,
      publicKey: process.env.HI0_UPDATE_PUBLIC_KEY,
    });

    console.log(`Generated ${result.sha256SumsPath}`);
    console.log(
      `Generated ${result.manifestPath} (version=${result.manifest.version}, platforms=${Object.keys(result.manifest.platforms).join(',')}, signed=${result.signed})`,
    );
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

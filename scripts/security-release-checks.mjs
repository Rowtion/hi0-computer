import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Validate Node.js version against CVE-2026-143945 (Node 26.0.0 - 26.15.0 V8 JSON.parse UAF).
 * Allows Node 22.x (LTS >= 22.15.0), 24.x (LTS), or >= 26.15.1 (or > 26).
 */
export function checkNodeVersionCve2026143945(versionString) {
  const clean = String(versionString || '').trim().replace(/^v/i, '');
  const match = clean.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) {
    return {
      ok: false,
      version: clean,
      reason: `Unparseable Node.js version: ${versionString}`,
    };
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);

  if (major === 26 && (minor < 15 || (minor === 15 && patch < 1))) {
    return {
      ok: false,
      version: clean,
      reason: `Node.js ${clean} is vulnerable to CVE-2026-143945 (JSON.parse deep-nesting UAF). Pin 22.x, 24.x, or >=26.15.1.`,
    };
  }
  if (major < 22 || (major === 22 && minor < 15)) {
    return {
      ok: false,
      version: clean,
      reason: `Node.js ${clean} is below the required >=22.15.0 baseline.`,
    };
  }
  return { ok: true, version: clean };
}

export const DEFAULT_ALLOWED_PYTHON_PTH_FILES = new Set([
  '_distutils_hack.pth',
  'distutils-precedence.pth',
  'easy-install.pth',
  'setuptools.pth',
  'sitecustomize.pth',
  'usr_local.pth',
  'hi0_guest.pth',
]);

const SUSPICIOUS_PTH_EXEC_RE = /^\s*import\s+/m;
const KNOWN_MALICIOUS_PTH_NAME_RE = /^zzzz_adlrt\.pth$/i;

/**
 * Audit Python `site-packages` directories for anomalous or executable `.pth`
 * persistence files (e.g. AdalFlow supply-chain attack `zzzz_adlrt.pth`).
 */
export function auditPythonSitePackagesPth(
  sitePackagesDirs,
  allowedFilenames = DEFAULT_ALLOWED_PYTHON_PTH_FILES,
) {
  const findings = [];
  for (const dir of sitePackagesDirs) {
    if (!dir || !existsSync(dir)) continue;
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.name.endsWith('.pth')) continue;
      const fullPath = join(dir, ent.name);
      if (KNOWN_MALICIOUS_PTH_NAME_RE.test(ent.name)) {
        findings.push({
          file: fullPath,
          reason: 'Known malicious persistence .pth filename matched',
        });
        continue;
      }
      let content = '';
      try {
        content = readFileSync(fullPath, 'utf8');
      } catch {
        findings.push({
          file: fullPath,
          reason: 'Unable to read .pth file for audit (fail-closed)',
        });
        continue;
      }
      if (!allowedFilenames.has(ent.name)) {
        const hasExec = SUSPICIOUS_PTH_EXEC_RE.test(content);
        findings.push({
          file: fullPath,
          reason: hasExec
            ? 'Unallowlisted .pth file contains executable Python import statement'
            : 'Unallowlisted .pth file in site-packages',
        });
      }
    }
  }
  return {
    ok: findings.length === 0,
    findings,
  };
}

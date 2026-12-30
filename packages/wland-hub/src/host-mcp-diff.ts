import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { dirname } from 'node:path';

export type HostMcpWriteOperation = 'install' | 'uninstall' | 'sync' | 'provision' | 'revoke';

export interface HostMcpWriteConfirmationOptions {
  /**
   * Must be explicitly `true` after human review of `previewDiff()` before mutating
   * host client config files (`~/.claude.json`, `~/.cursor/mcp.json`, `~/.gemini/config/mcp_config.json`, etc.).
   */
  confirmWrite?: boolean;
  /**
   * Optional SHA-256 diff hash returned by `previewDiff().diffHash`.
   * When supplied, the write aborts with `HOST_MCP_DIFF_MISMATCH` if the target file changed since preview.
   */
  approvedDiffHash?: string;
}

export interface HostMcpFileDiff {
  readonly path: string;
  readonly existed: boolean;
  readonly changed: boolean;
  readonly before: string;
  readonly after: string;
  readonly unifiedDiff: string;
}

export interface HostMcpConfigDiffPreview {
  readonly clientId: string;
  readonly operation: 'install' | 'uninstall';
  readonly primaryConfigPath: string;
  readonly hasChanges: boolean;
  readonly diffHash: string;
  readonly files: readonly HostMcpFileDiff[];
  readonly unifiedDiff: string;
}

export type HostMcpWriteConfirmationErrorCode =
  | 'HOST_MCP_CONFIRMATION_REQUIRED'
  | 'HOST_MCP_DIFF_MISMATCH';

/**
 * Fail-closed error thrown whenever code attempts to mutate host MCP client configuration
 * files without explicit human diff confirmation (`confirmWrite: true`) or with a stale
 * `approvedDiffHash`.
 */
export class HostMcpWriteConfirmationError extends Error {
  readonly code: HostMcpWriteConfirmationErrorCode;
  readonly statusCode: 409 | 412;
  readonly clientId: string;
  readonly operation: HostMcpWriteOperation;
  readonly configPaths: readonly string[];
  readonly diffPreview: HostMcpConfigDiffPreview | readonly HostMcpConfigDiffPreview[];

  constructor(params: {
    code: HostMcpWriteConfirmationErrorCode;
    clientId: string;
    operation: HostMcpWriteOperation;
    configPaths: readonly string[];
    diffPreview: HostMcpConfigDiffPreview | readonly HostMcpConfigDiffPreview[];
    message: string;
  }) {
    super(params.message);
    this.name = 'HostMcpWriteConfirmationError';
    this.code = params.code;
    this.statusCode = params.code === 'HOST_MCP_DIFF_MISMATCH' ? 409 : 412;
    this.clientId = params.clientId;
    this.operation = params.operation;
    this.configPaths = params.configPaths;
    this.diffPreview = params.diffPreview;
  }
}

export function writeHostMcpFileAtomic(filePath: string, content: string): void {
  const dir = dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmp = `${filePath}.hi0tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(tmp, 0o600);
    } catch (err) {
      console.warn(
        `[host-mcp] chmod 0600 skipped on temp config ${tmp}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  fs.renameSync(tmp, filePath);
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch (err) {
      console.warn(
        `[host-mcp] chmod 0600 skipped on config ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

function stripJsonComments(input: string): string {
  let out = '';
  let inString = false;
  let escape = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < input.length && input[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

export function parseHostMcpJsonObject(
  rawContent: string,
  filePath: string,
): Record<string, unknown> {
  const raw = rawContent.trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (_jsonErr) {
    parsed = JSON.parse(stripJsonComments(raw));
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

function setNestedHostMcpEntry(
  obj: Record<string, unknown>,
  keyPath: readonly string[],
  serverKey: string,
  entry: unknown,
): void {
  let parent = obj;
  for (let i = 0; i < keyPath.length - 1; i += 1) {
    const key = keyPath[i];
    const existing = parent[key];
    if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
      parent[key] = { ...(existing as Record<string, unknown>) };
    } else {
      parent[key] = {};
    }
    parent = parent[key] as Record<string, unknown>;
  }
  const leaf = keyPath[keyPath.length - 1];
  const rawMap = parent[leaf];
  const servers: Record<string, unknown> =
    rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)
      ? { ...(rawMap as Record<string, unknown>) }
      : {};
  delete servers['hi0-runtime'];
  servers[serverKey] = entry;
  parent[leaf] = servers;
}

function deleteNestedHostMcpEntry(
  obj: Record<string, unknown>,
  keyPaths: readonly (readonly string[])[],
  serverKeys: readonly string[],
): boolean {
  let changed = false;
  for (const keyPath of keyPaths) {
    let parent: Record<string, unknown> | null = obj;
    for (let i = 0; i < keyPath.length - 1; i += 1) {
      const next: unknown = parent?.[keyPath[i]];
      if (!next || typeof next !== 'object' || Array.isArray(next)) {
        parent = null;
        break;
      }
      parent = next as Record<string, unknown>;
    }
    if (!parent) continue;
    const leaf = keyPath[keyPath.length - 1];
    const rawMap = parent[leaf];
    if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) continue;
    const servers = { ...(rawMap as Record<string, unknown>) };
    let leafChanged = false;
    for (const key of serverKeys) {
      if (key in servers) {
        delete servers[key];
        leafChanged = true;
      }
    }
    if (leafChanged) {
      parent[leaf] = servers;
      changed = true;
    }
  }
  return changed;
}

function splitLinesForDiff(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/**
 * Builds a deterministic unified diff between `before` and `after` config contents without
 * touching disk. Preserves exact line additions and removals so humans can audit every edit.
 */
function buildUnifiedConfigDiff(filePath: string, before: string, after: string): string {
  if (before === after) {
    return '';
  }
  const oldLines = splitLinesForDiff(before);
  const newLines = splitLinesForDiff(after);

  let prefixLen = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < oldLines.length - prefixLen &&
    suffixLen < newLines.length - prefixLen &&
    oldLines[oldLines.length - 1 - suffixLen] === newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const contextLines = 2;
  const hunkStartOld = Math.max(0, prefixLen - contextLines);
  const hunkStartNew = Math.max(0, prefixLen - contextLines);
  const hunkEndOld = Math.min(oldLines.length, oldLines.length - suffixLen + contextLines);
  const hunkEndNew = Math.min(newLines.length, newLines.length - suffixLen + contextLines);

  const oldCount = hunkEndOld - hunkStartOld;
  const newCount = hunkEndNew - hunkStartNew;

  const out: string[] = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -${oldCount === 0 ? 0 : hunkStartOld + 1},${oldCount} +${newCount === 0 ? 0 : hunkStartNew + 1},${newCount} @@`,
  ];

  for (let i = hunkStartOld; i < prefixLen; i += 1) {
    out.push(` ${oldLines[i]}`);
  }
  for (let i = prefixLen; i < oldLines.length - suffixLen; i += 1) {
    out.push(`-${oldLines[i]}`);
  }
  for (let i = prefixLen; i < newLines.length - suffixLen; i += 1) {
    out.push(`+${newLines[i]}`);
  }
  for (let i = oldLines.length - suffixLen; i < hunkEndOld; i += 1) {
    out.push(` ${oldLines[i]}`);
  }
  return `${out.join('\n')}\n`;
}

function computeHostMcpDiffHash(
  operation: 'install' | 'uninstall',
  clientId: string,
  files: readonly HostMcpFileDiff[],
): string {
  const hash = createHash('sha256');
  hash.update(
    JSON.stringify({
      operation,
      clientId,
      files: files.map((f) => ({
        path: f.path,
        existed: f.existed,
        before: f.before,
        after: f.after,
      })),
    }),
  );
  return hash.digest('hex');
}

export function assembleHostMcpDiffPreview(params: {
  clientId: string;
  operation: 'install' | 'uninstall';
  primaryConfigPath: string;
  files: readonly HostMcpFileDiff[];
}): HostMcpConfigDiffPreview {
  const { clientId, operation, primaryConfigPath, files } = params;
  const hasChanges = files.some((f) => f.changed);
  const unifiedDiff = files
    .map((f) => f.unifiedDiff)
    .filter((d) => d.length > 0)
    .join('\n');
  const diffHash = computeHostMcpDiffHash(operation, clientId, files);
  return {
    clientId,
    operation,
    primaryConfigPath,
    hasChanges,
    diffHash,
    files,
    unifiedDiff,
  };
}

export function assertHostMcpWriteConfirmed(params: {
  clientId: string;
  operation: HostMcpWriteOperation;
  preview: HostMcpConfigDiffPreview;
  confirmation?: HostMcpWriteConfirmationOptions;
}): void {
  const { clientId, operation, preview, confirmation } = params;
  const configPaths = preview.files.map((f) => f.path);

  if (confirmation?.confirmWrite !== true) {
    throw new HostMcpWriteConfirmationError({
      code: 'HOST_MCP_CONFIRMATION_REQUIRED',
      clientId,
      operation,
      configPaths,
      diffPreview: preview,
      message: `Host MCP config ${operation} for "${clientId}" (${preview.primaryConfigPath}) requires explicit human confirmation (confirmWrite: true) after reviewing previewDiff().`,
    });
  }

  if (confirmation.approvedDiffHash !== undefined) {
    const provided = confirmation.approvedDiffHash.trim().toLowerCase();
    if (!provided || provided !== preview.diffHash) {
      throw new HostMcpWriteConfirmationError({
        code: 'HOST_MCP_DIFF_MISMATCH',
        clientId,
        operation,
        configPaths,
        diffPreview: preview,
        message: `Host MCP config ${operation} for "${clientId}" aborted: approvedDiffHash does not match current previewDiff() hash (config changed on disk since preview).`,
      });
    }
  }
}

export function assertHostMcpBatchWriteConfirmed(params: {
  operation: 'provision' | 'sync' | 'revoke';
  previews: readonly HostMcpConfigDiffPreview[];
  confirmation?: HostMcpWriteConfirmationOptions;
}): void {
  const { operation, previews, confirmation } = params;
  if (confirmation?.confirmWrite === true) {
    return;
  }
  const configPaths = previews.flatMap((p) => p.files.map((f) => f.path));
  throw new HostMcpWriteConfirmationError({
    code: 'HOST_MCP_CONFIRMATION_REQUIRED',
    clientId: '*',
    operation,
    configPaths,
    diffPreview: previews,
    message: `Host MCP batch ${operation} requires explicit human confirmation (confirmWrite: true) after reviewing previewDiff(). Silent host config mutation is disabled.`,
  });
}

export function planHostMcpInstallFiles(params: {
  primaryConfigPath: string;
  allConfigPaths: readonly string[];
  format: 'json' | 'toml';
  jsonKeyPath: readonly string[];
  allJsonKeyPaths: readonly (readonly string[])[];
  serverKey: string;
  legacyServerKeys: readonly string[];
  renderToml: (before: string) => string;
  buildJsonEntry: () => Record<string, unknown>;
}): HostMcpFileDiff[] {
  const { primaryConfigPath: cfg, allConfigPaths, format, jsonKeyPath, allJsonKeyPaths, serverKey, legacyServerKeys, renderToml, buildJsonEntry } = params;
  const files: HostMcpFileDiff[] = [];
  const existed = fs.existsSync(cfg);
  const before = existed ? fs.readFileSync(cfg, 'utf8') : '';

  if (format === 'toml') {
    const after = renderToml(before);
    files.push({ path: cfg, existed, changed: !existed || before !== after, before, after, unifiedDiff: buildUnifiedConfigDiff(cfg, before, after) });
    return files;
  }

  const obj = existed ? parseHostMcpJsonObject(before, cfg) : {};
  setNestedHostMcpEntry(obj, jsonKeyPath, serverKey, buildJsonEntry());
  const after = `${JSON.stringify(obj, null, 2)}\n`;
  files.push({ path: cfg, existed, changed: !existed || before !== after, before, after, unifiedDiff: buildUnifiedConfigDiff(cfg, before, after) });

  for (const altCfg of allConfigPaths) {
    if (altCfg === cfg || !fs.existsSync(altCfg)) continue;
    try {
      const altBefore = fs.readFileSync(altCfg, 'utf8');
      const altObj = parseHostMcpJsonObject(altBefore, altCfg);
      if (deleteNestedHostMcpEntry(altObj, allJsonKeyPaths, legacyServerKeys)) {
        const altAfter = `${JSON.stringify(altObj, null, 2)}\n`;
        files.push({ path: altCfg, existed: true, changed: altBefore !== altAfter, before: altBefore, after: altAfter, unifiedDiff: buildUnifiedConfigDiff(altCfg, altBefore, altAfter) });
      }
    } catch (err) {
      console.warn(`[host-mcp] skipping unreadable legacy config ${altCfg}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return files;
}

export function planHostMcpUninstallFiles(params: {
  allConfigPaths: readonly string[];
  format: 'json' | 'toml';
  allJsonKeyPaths: readonly (readonly string[])[];
  legacyServerKeys: readonly string[];
  removeToml: (before: string) => string;
}): HostMcpFileDiff[] {
  const { allConfigPaths, format, allJsonKeyPaths, legacyServerKeys, removeToml } = params;
  const files: HostMcpFileDiff[] = [];

  for (const cfg of allConfigPaths) {
    if (!fs.existsSync(cfg)) continue;
    const before = fs.readFileSync(cfg, 'utf8');
    if (format === 'toml') {
      const after = removeToml(before);
      files.push({ path: cfg, existed: true, changed: before !== after, before, after, unifiedDiff: buildUnifiedConfigDiff(cfg, before, after) });
    } else {
      const obj = parseHostMcpJsonObject(before, cfg);
      if (deleteNestedHostMcpEntry(obj, allJsonKeyPaths, legacyServerKeys)) {
        const after = `${JSON.stringify(obj, null, 2)}\n`;
        files.push({ path: cfg, existed: true, changed: before !== after, before, after, unifiedDiff: buildUnifiedConfigDiff(cfg, before, after) });
      }
    }
  }
  return files;
}

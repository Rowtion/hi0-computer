import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { MAX_TOOL_RESULT_BYTES } from '@hi0/managed-agent';

export const TOOL_RESULT_INLINE_MAX_BYTES = MAX_TOOL_RESULT_BYTES;
export const TOOL_RESULTS_REL_DIR = '.hi0/tool-results';
export const TOOL_RESULTS_CONTAINER_DIR = '/workspace/.hi0/tool-results';
export const MAX_SPILL_PREVIEW_CHARS = 2_000;

export const MAX_SPILL_FILES_PER_SPACE = 50;
export const MAX_SPILL_TOTAL_BYTES_PER_SPACE = 50 * 1024 * 1024;
export const MAX_SPILL_FILE_AGE_MS = 24 * 60 * 60 * 1000;

export interface ToolResultSpillDescriptor {
  truncated: true;
  spilledTo: string;
  totalBytes: number;
  preview: string;
  hint: string;
}

export interface SpillJsonPayloadOptions {
  workspaceDir?: string;
  runId: string;
  maxFiles?: number;
  maxTotalBytes?: number;
  maxAgeMs?: number;
}

function sanitizeSpillId(rawId: string): string {
  const cleaned = rawId
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 96);
  return cleaned || `spill_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
}

/**
 * Return a bounded UTF-8 preview snippet of a serialized JSON payload.
 * Never claims to be complete JSON; always paired with `truncated: true` and `spilledTo`.
 */
export function buildSpillPreview(rawJson: string, maxChars = MAX_SPILL_PREVIEW_CHARS): string {
  if (rawJson.length <= maxChars) return rawJson;
  return `${rawJson.slice(0, maxChars)}...`;
}

/**
 * Type guard recognizing a structured `ToolResultSpillDescriptor` produced either
 * by the guest Code Mode SDK or by the host hub.
 */
export function isToolResultSpillDescriptor(value: unknown): value is ToolResultSpillDescriptor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    obj.truncated === true &&
    typeof obj.spilledTo === 'string' &&
    obj.spilledTo.length > 0 &&
    typeof obj.totalBytes === 'number' &&
    Number.isFinite(obj.totalBytes) &&
    typeof obj.preview === 'string' &&
    typeof obj.hint === 'string'
  );
}

/**
 * Ensure `.hi0/tool-results` exists under `workspaceDir` without following symlinks.
 */
function ensureSafeSpillDir(workspaceDir: string): string | null {
  try {
    const hi0Dir = join(workspaceDir, '.hi0');
    if (existsSync(hi0Dir)) {
      const hi0Stat = lstatSync(hi0Dir);
      if (hi0Stat.isSymbolicLink() || !hi0Stat.isDirectory()) return null;
    } else {
      mkdirSync(hi0Dir, { recursive: true });
    }

    const spillDir = join(hi0Dir, 'tool-results');
    if (existsSync(spillDir)) {
      const spillStat = lstatSync(spillDir);
      if (spillStat.isSymbolicLink() || !spillStat.isDirectory()) return null;
    } else {
      mkdirSync(spillDir, { recursive: true });
    }
    return spillDir;
  } catch {
    return null;
  }
}

/**
 * Rotate/prune old spill files in `<workspaceDir>/.hi0/tool-results/` so
 * oversized tool payloads never exhaust container or host disk space.
 */
export function pruneToolResultSpillDir(
  spillDir: string,
  options?: {
    keepFileName?: string;
    maxFiles?: number;
    maxTotalBytes?: number;
    maxAgeMs?: number;
    nowMs?: number;
  },
): void {
  const maxFiles = Math.max(1, options?.maxFiles ?? MAX_SPILL_FILES_PER_SPACE);
  const maxTotalBytes = Math.max(1024, options?.maxTotalBytes ?? MAX_SPILL_TOTAL_BYTES_PER_SPACE);
  const maxAgeMs = Math.max(0, options?.maxAgeMs ?? MAX_SPILL_FILE_AGE_MS);
  const nowMs = options?.nowMs ?? Date.now();
  const keepFileName = options?.keepFileName;

  try {
    if (!existsSync(spillDir) || lstatSync(spillDir).isSymbolicLink()) return;
    const entries = readdirSync(spillDir, { withFileTypes: true });
    const files: Array<{ name: string; fullPath: string; mtimeMs: number; size: number }> = [];

    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const fullPath = join(spillDir, ent.name);
      try {
        const lst = lstatSync(fullPath);
        if (lst.isSymbolicLink() || !lst.isFile()) continue;
        const st = statSync(fullPath);
        files.push({
          name: ent.name,
          fullPath,
          mtimeMs: st.mtimeMs,
          size: st.size,
        });
      } catch {
        // Ignore transient/vanished files
      }
    }

    // Sort newest first so we retain the most recent spill files
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);

    let keptCount = 0;
    let keptBytes = 0;
    for (const f of files) {
      const isKept = keepFileName !== undefined && f.name === keepFileName;
      const expired = maxAgeMs > 0 && nowMs - f.mtimeMs > maxAgeMs;
      const overCount = keptCount >= maxFiles;
      const overBytes = keptBytes + f.size > maxTotalBytes && keptCount > 0;

      if (!isKept && (expired || overCount || overBytes)) {
        try {
          rmSync(f.fullPath, { force: true });
        } catch {
          // Non-fatal cleanup error
        }
        continue;
      }

      keptCount += 1;
      keptBytes += f.size;
    }
  } catch {
    // Non-fatal rotation error
  }
}

/**
 * Write a complete, unmodified JSON string to `<workspaceDir>/.hi0/tool-results/<runId>.json`
 * (falling back to a temp directory only when no workspace directory is available),
 * prune old spill files in that directory, and return a compact structured descriptor.
 */
export function spillJsonPayloadToWorkspace(
  rawJson: string,
  options: SpillJsonPayloadOptions,
): ToolResultSpillDescriptor {
  const totalBytes = Buffer.byteLength(rawJson, 'utf8');
  const fileName = `${sanitizeSpillId(options.runId)}.json`;

  let spillDir: string | null = null;
  let spilledTo: string;

  if (options.workspaceDir && options.workspaceDir.trim()) {
    spillDir = ensureSafeSpillDir(options.workspaceDir);
    spilledTo = posix.join(TOOL_RESULTS_CONTAINER_DIR, fileName);
  } else {
    spillDir = join(tmpdir(), 'hi0-tool-results');
    try {
      mkdirSync(spillDir, { recursive: true });
    } catch {
      spillDir = null;
    }
    spilledTo = spillDir
      ? join(spillDir, fileName)
      : posix.join(TOOL_RESULTS_CONTAINER_DIR, fileName);
  }

  if (spillDir) {
    const targetPath = join(spillDir, fileName);
    let tmpPath: string | null = null;
    try {
      tmpPath = join(spillDir, `.${fileName}.${randomBytes(6).toString('hex')}.tmp`);
      writeFileSync(tmpPath, rawJson, { encoding: 'utf8', flag: 'wx' });
      renameSync(tmpPath, targetPath);
      tmpPath = null;
      pruneToolResultSpillDir(spillDir, {
        keepFileName: fileName,
        maxFiles: options.maxFiles,
        maxTotalBytes: options.maxTotalBytes,
        maxAgeMs: options.maxAgeMs,
      });
    } catch {
      if (tmpPath) {
        try {
          rmSync(tmpPath, { force: true });
        } catch {
          // Ignore cleanup error
        }
      }
    }
  }

  return {
    truncated: true,
    spilledTo,
    totalBytes,
    preview: buildSpillPreview(rawJson),
    hint: `Full unmodified JSON payload (${totalBytes} bytes) saved to ${spilledTo}. Read slices with read_file or inspect with hi0_execute.`,
  };
}

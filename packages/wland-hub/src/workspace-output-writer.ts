import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { buildDeliverableMarkdownFilename } from '@hi0/managed-agent';
import type { OutputOwnerInfo } from './activity.js';
import type { DeclaredOutputRecord, DeclaredOutputsStore } from './declared-outputs.js';
import { redactSecretText } from './redaction.js';
import { resolveSafeSpacePath, type LinkedHostFolder } from './space-config.js';

export interface SaveTextDeliverableInput {
  wsRoot: string | undefined;
  extraRoots?: readonly LinkedHostFolder[];
  declaredOutputs: DeclaredOutputsStore;
  title?: string;
  content: string;
  filename?: string;
  sessionId?: string;
  owner?: OutputOwnerInfo;
  now?: Date;
}

export interface SaveTextDeliverableResult {
  ok: true;
  relPath: string;
  path: string;
  name: string;
  title: string;
  record: DeclaredOutputRecord | null;
}

function sanitizeDeliverableFilename(
  rawFilename: string | undefined,
  title: string | undefined,
  now?: Date,
): string {
  if (typeof rawFilename === 'string' && rawFilename.trim()) {
    const base = rawFilename
      .trim()
      .replace(/\\/g, '/')
      .split('/')
      .pop()
      ?.toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (base && /^[a-z0-9][a-z0-9._-]{0,72}$/.test(base)) {
      return /\.(?:md|txt|json|csv|html)$/i.test(base)
        ? base
        : `${base.replace(/\.[^.]+$/, '')}.md`;
    }
  }
  return buildDeliverableMarkdownFilename(title, now);
}

/**
 * Atomically writes a secret-redacted deliverable into `<wsRoot>/out/<filename>`
 * (rejecting symlinks and path traversal via `resolveSafeSpacePath`) and registers it
 * in `DeclaredOutputsStore` so it immediately appears in `SpaceOutputsBoard` and the sidebar Outputs gallery.
 */
export function saveTextDeliverableToOutputs(
  input: SaveTextDeliverableInput,
): SaveTextDeliverableResult | { ok: false; error: string } {
  const wsRoot = input.wsRoot?.trim();
  if (!wsRoot) {
    return { ok: false, error: 'Active workspace directory is not initialized.' };
  }

  const cleanTitle = redactSecretText(input.title || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 96);
  const cleanContent = redactSecretText(input.content || '').trim();
  if (!cleanContent) {
    return { ok: false, error: 'Output content must not be empty.' };
  }
  if (Buffer.byteLength(cleanContent, 'utf8') > 512 * 1024) {
    return { ok: false, error: 'Output content exceeds 512 KiB limit.' };
  }

  const fileName = sanitizeDeliverableFilename(input.filename, cleanTitle || undefined, input.now);
  const relPath = `out/${fileName}`;

  let absTarget: string;
  try {
    const outDirAbs = resolveSafeSpacePath(wsRoot, 'out', input.extraRoots ?? []);
    mkdirSync(outDirAbs, { recursive: true });
    if (lstatSync(outDirAbs).isSymbolicLink()) {
      return { ok: false, error: 'Workspace out/ directory must not be a symbolic link.' };
    }
    absTarget = resolveSafeSpacePath(wsRoot, relPath, input.extraRoots ?? []);
    if (existsSync(absTarget) && lstatSync(absTarget).isSymbolicLink()) {
      return { ok: false, error: 'Target deliverable path must not be a symbolic link.' };
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Invalid workspace output path.',
    };
  }

  const formattedBody =
    cleanTitle && fileName.endsWith('.md') && !/^#\s+/m.test(cleanContent)
      ? `# ${cleanTitle}\n\n${cleanContent}\n`
      : `${cleanContent}\n`;

  let tmpPath: string | null = null;
  try {
    mkdirSync(dirname(absTarget), { recursive: true });
    tmpPath = `${absTarget}.${randomBytes(5).toString('hex')}.tmp`;
    writeFileSync(tmpPath, formattedBody, { encoding: 'utf8', flag: 'wx' });
    renameSync(tmpPath, absTarget);
    tmpPath = null;
  } catch (err) {
    if (tmpPath) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup failure
      }
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to write workspace deliverable.',
    };
  }

  const canonicalPath = `/workspace/${relPath}`;
  const displayTitle = cleanTitle || fileName.replace(/\.[^.]+$/, '');
  const declared = input.declaredOutputs.declareOutputs(
    [{ path: canonicalPath, title: displayTitle }],
    {
      wsRoot,
      extraRoots: input.extraRoots ?? [],
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.owner ? { owner: input.owner } : {}),
    },
  );

  return {
    ok: true,
    relPath,
    path: canonicalPath,
    name: fileName,
    title: displayTitle,
    record: declared[0] ?? null,
  };
}

/**
 * Encodes mono signed 16-bit little-endian PCM samples into a standard 44-byte RIFF/WAVE buffer.
 */
export function encodeMonoPcm16Wav(pcmBytes: Buffer, sampleRateHz = 16_000): Buffer {
  const alignedLen = pcmBytes.byteLength & ~1;
  const rate = Math.max(8_000, Math.min(96_000, Math.round(sampleRateHz)));
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (rate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;

  const out = Buffer.allocUnsafe(44 + alignedLen);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + alignedLen, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16); // PCM fmt chunk size
  out.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
  out.writeUInt16LE(numChannels, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(byteRate, 28);
  out.writeUInt16LE(blockAlign, 32);
  out.writeUInt16LE(bitsPerSample, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(alignedLen, 40);
  if (alignedLen > 0) {
    pcmBytes.copy(out, 44, 0, alignedLen);
  }
  return out;
}

export interface SaveLiveAudioClipInput {
  wsRoot: string | undefined;
  extraRoots?: readonly LinkedHostFolder[];
  pcmBytes: Buffer;
  sampleRateHz?: number;
  label?: string;
  now?: Date;
}

export interface SaveLiveAudioClipResult {
  ok: true;
  relPath: string;
  path: string;
  durationSec: number;
  sampleRateHz: number;
  byteLength: number;
}

/**
 * Atomically writes a recent live microphone PCM16 snapshot as `/workspace/input/live-audio-*.wav`
 * (strictly enforcing `resolveSafeSpacePath` symlink/traversal guards and `< 2 MiB` size cap).
 */
export function saveLiveAudioClipToWorkspaceInput(
  input: SaveLiveAudioClipInput,
): SaveLiveAudioClipResult | { ok: false; error: string } {
  const wsRoot = input.wsRoot?.trim();
  if (!wsRoot) {
    return { ok: false, error: 'Active workspace directory is not initialized.' };
  }
  const sampleRateHz = Math.max(8_000, Math.min(96_000, Math.round(input.sampleRateHz || 16_000)));
  const alignedLen = input.pcmBytes.byteLength & ~1;
  if (alignedLen <= 0) {
    return { ok: false, error: 'No recent microphone audio has been captured yet.' };
  }
  if (alignedLen > 2 * 1024 * 1024) {
    return { ok: false, error: 'Audio clip exceeds 2 MiB limit.' };
  }

  const slug = (input.label ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const stamp = (input.now ?? new Date())
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  const fileName = `live-audio-${slug ? `${slug}-` : ''}${stamp}.wav`;
  const relPath = `input/${fileName}`;

  let absTarget: string;
  try {
    const inputDirAbs = resolveSafeSpacePath(wsRoot, 'input', input.extraRoots ?? []);
    mkdirSync(inputDirAbs, { recursive: true });
    if (lstatSync(inputDirAbs).isSymbolicLink()) {
      return { ok: false, error: 'Workspace input/ directory must not be a symbolic link.' };
    }
    absTarget = resolveSafeSpacePath(wsRoot, relPath, input.extraRoots ?? []);
    if (existsSync(absTarget) && lstatSync(absTarget).isSymbolicLink()) {
      return { ok: false, error: 'Target audio clip path must not be a symbolic link.' };
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Invalid workspace input path.',
    };
  }

  const wavBuffer = encodeMonoPcm16Wav(input.pcmBytes.subarray(0, alignedLen), sampleRateHz);
  let tmpPath: string | null = null;
  try {
    mkdirSync(dirname(absTarget), { recursive: true });
    tmpPath = `${absTarget}.${randomBytes(5).toString('hex')}.tmp`;
    writeFileSync(tmpPath, wavBuffer, { flag: 'wx' });
    renameSync(tmpPath, absTarget);
    tmpPath = null;
  } catch (err) {
    if (tmpPath) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup failure
      }
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to write workspace audio clip.',
    };
  }

  const durationSec = Number((alignedLen / 2 / sampleRateHz).toFixed(2));
  return {
    ok: true,
    relPath,
    path: `/workspace/${relPath}`,
    durationSec,
    sampleRateHz,
    byteLength: wavBuffer.byteLength,
  };
}

export const MAX_WORKSPACE_INPUT_UPLOAD_BYTES = 24 * 1024 * 1024;

export interface SaveUploadedFileToWorkspaceInputOptions {
  wsRoot: string | undefined;
  extraRoots?: readonly LinkedHostFolder[];
  filename: string;
  bytes: Buffer;
}

export interface SaveUploadedFileToWorkspaceInputResult {
  ok: true;
  name: string;
  relPath: string;
  path: string;
  byteLength: number;
}

function sanitizeUploadedInputFilename(rawName: string): string {
  const leaf = rawName.replace(/\\/g, '/').split('/').pop() ?? '';
  const cleaned = leaf
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally strip ASCII control characters from output filenames
    .replace(/[\x00-\x1f\x7f]+/g, '')
    .replace(/[<>:"/\\|?*]+/g, '-')
    .replace(/^\.+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return `file-${Date.now().toString(36)}`;
  const dotIdx = cleaned.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < cleaned.length - 1) {
    const stem = cleaned.slice(0, dotIdx).trim().slice(0, 72) || 'file';
    const ext = cleaned
      .slice(dotIdx + 1)
      .replace(/[^a-zA-Z0-9_-]+/g, '')
      .slice(0, 16);
    return ext ? `${stem}.${ext}` : stem;
  }
  return cleaned.slice(0, 80);
}

/**
 * Atomically stages a host-dropped or attached file into `<wsRoot>/input/<filename>`
 * (`resolveSafeSpacePath` guarded, symlink-safe, collision-safe without clobbering existing files).
 */
export function saveUploadedFileToWorkspaceInput(
  input: SaveUploadedFileToWorkspaceInputOptions,
): SaveUploadedFileToWorkspaceInputResult | { ok: false; error: string } {
  const wsRoot = input.wsRoot?.trim();
  if (!wsRoot) {
    return { ok: false, error: 'Active workspace directory is not initialized.' };
  }
  if (input.bytes.byteLength > MAX_WORKSPACE_INPUT_UPLOAD_BYTES) {
    return { ok: false, error: 'Uploaded file exceeds 24 MiB limit.' };
  }

  const baseName = sanitizeUploadedInputFilename(input.filename || 'file');
  const dotIdx = baseName.lastIndexOf('.');
  const stem = dotIdx > 0 ? baseName.slice(0, dotIdx) : baseName;
  const ext = dotIdx > 0 ? baseName.slice(dotIdx) : '';

  let finalName = baseName;
  let relPath = `input/${finalName}`;
  let absTarget: string;

  try {
    const inputDirAbs = resolveSafeSpacePath(wsRoot, 'input', input.extraRoots ?? []);
    mkdirSync(inputDirAbs, { recursive: true });
    if (lstatSync(inputDirAbs).isSymbolicLink()) {
      return { ok: false, error: 'Workspace input/ directory must not be a symbolic link.' };
    }
    absTarget = resolveSafeSpacePath(wsRoot, relPath, input.extraRoots ?? []);
    let suffix = 2;
    while (existsSync(absTarget) && suffix <= 999) {
      finalName = `${stem}-${suffix}${ext}`;
      relPath = `input/${finalName}`;
      absTarget = resolveSafeSpacePath(wsRoot, relPath, input.extraRoots ?? []);
      suffix += 1;
    }
    if (existsSync(absTarget) && lstatSync(absTarget).isSymbolicLink()) {
      return { ok: false, error: 'Target workspace input path must not be a symbolic link.' };
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Invalid workspace input path.',
    };
  }

  let tmpPath: string | null = null;
  try {
    mkdirSync(dirname(absTarget), { recursive: true });
    tmpPath = `${absTarget}.${randomBytes(5).toString('hex')}.tmp`;
    writeFileSync(tmpPath, input.bytes, { flag: 'wx' });
    renameSync(tmpPath, absTarget);
    tmpPath = null;
  } catch (err) {
    if (tmpPath) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup error
      }
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to write file into /workspace/input.',
    };
  }

  return {
    ok: true,
    name: finalName,
    relPath,
    path: `/workspace/${relPath}`,
    byteLength: input.bytes.byteLength,
  };
}

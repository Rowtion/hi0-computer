import { lstatSync, readdirSync, rmSync, type Stats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { realpathCanonical } from './platform.js';
import {
  assertSafeSharedAncestors,
  ensureSubdirNoSymlink,
  safeReadFileNoFollow,
  writeWorkspaceSubpathNoSymlink,
} from './space-config.js';

export function lstatOrNull(targetPath: string): Stats | null {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

export function resolveSafeArtifactsRootForBackup(
  artifactsRootDir: string,
  options: {
    createIfMissing: boolean;
    createUnsafePathError: (message: string) => Error;
  },
): string | null {
  const resolvedRoot = resolve(artifactsRootDir);
  if (basename(resolvedRoot) !== 'artifacts' || basename(dirname(resolvedRoot)) !== '.hi0') {
    throw options.createUnsafePathError(
      'Artifact storage root path does not match expected workspace .hi0/artifacts layout.',
    );
  }
  const spaceDir = dirname(dirname(resolvedRoot));
  let spaceReal: string;
  try {
    spaceReal = realpathCanonical(spaceDir);
  } catch (err) {
    if (!options.createIfMissing && (err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw options.createUnsafePathError(
      `Unable to resolve canonical workspace directory for artifacts: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const canonicalTarget = join(spaceReal, '.hi0', 'artifacts');
  if (options.createIfMissing) {
    try {
      ensureSubdirNoSymlink(spaceReal, ['.hi0', 'artifacts']);
      assertSafeSharedAncestors(spaceReal, canonicalTarget, false);
      return canonicalTarget;
    } catch (err) {
      throw options.createUnsafePathError(
        `Refusing unsafe artifact directory path inside workspace: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  try {
    assertSafeSharedAncestors(spaceReal, canonicalTarget, false);
    return canonicalTarget;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw options.createUnsafePathError(
      `Refusing unsafe artifact directory path inside workspace: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function removeArtifactEntriesNoFollow(
  dir: string,
  isValidId: (name: string) => boolean,
): void {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (!isValidId(ent.name)) continue;
    const entryPath = join(dir, ent.name);
    const st = lstatOrNull(entryPath);
    if (!st || (!st.isDirectory() && !st.isSymbolicLink())) continue;
    rmSync(entryPath, { recursive: true, force: true });
  }
}

export function copyDirRecursiveNoSymlink(
  srcDir: string,
  destRootDir: string,
  destRelSegments: readonly string[] = [],
): void {
  const srcStat = lstatSync(srcDir);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw Object.assign(new Error(`ELOOP: Refusing to copy symlink or non-directory: ${srcDir}`), {
      code: 'ELOOP',
    });
  }
  ensureSubdirNoSymlink(destRootDir, destRelSegments);
  for (const ent of readdirSync(srcDir, { withFileTypes: true })) {
    if (!ent.name || ent.name === '.' || ent.name === '..' || ent.name.includes('/') || ent.name.includes('\\')) {
      continue;
    }
    const src = join(srcDir, ent.name);
    const st = lstatSync(src);
    if (st.isSymbolicLink()) continue;
    const nextSegments = [...destRelSegments, ent.name];
    if (st.isDirectory()) {
      copyDirRecursiveNoSymlink(src, destRootDir, nextSegments);
    } else if (st.isFile()) {
      const { data } = safeReadFileNoFollow(src);
      writeWorkspaceSubpathNoSymlink(destRootDir, nextSegments, data);
    }
  }
}

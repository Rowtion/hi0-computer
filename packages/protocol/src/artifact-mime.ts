/**
 * Canonical static MIME type lookup for Hi0 Artifacts across local preview,
 * LAN share, offline library serving, R2 library sync, and public edge share.
 *
 * Pure ES2022 with zero runtime dependencies so it runs identically in
 * Node.js and Cloudflare Workers.
 */

export const ARTIFACT_MIME_BY_EXT: Readonly<Record<string, string>> = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.jsx': 'text/javascript; charset=utf-8',
  '.ts': 'text/javascript; charset=utf-8',
  '.tsx': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wgsl': 'text/plain; charset=utf-8',
  '.glsl': 'text/plain; charset=utf-8',
  '.vert': 'text/plain; charset=utf-8',
  '.frag': 'text/plain; charset=utf-8',
  '.vs': 'text/plain; charset=utf-8',
  '.fs': 'text/plain; charset=utf-8',
  '.obj': 'text/plain; charset=utf-8',
  '.mtl': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/mp4',
  '.flac': 'audio/flac',
  '.bin': 'application/octet-stream',
  '.hdr': 'application/octet-stream',
  '.exr': 'application/octet-stream',
  '.ktx2': 'application/octet-stream',
  '.dds': 'application/octet-stream',
});

const DEFAULT_MIME = 'application/octet-stream';

/**
 * Pure-string extension extractor matching Node `path.extname` semantics
 * for both POSIX (`/`) and Windows (`\`) separators without importing `node:path`.
 */
function extractLowerExtension(filePath: string): string {
  let end = filePath.length;
  while (end > 0 && (filePath.charCodeAt(end - 1) === 47 || filePath.charCodeAt(end - 1) === 92)) {
    end -= 1;
  }
  if (end === 0) return '';

  let start = end;
  while (
    start > 0 &&
    filePath.charCodeAt(start - 1) !== 47 &&
    filePath.charCodeAt(start - 1) !== 92
  ) {
    start -= 1;
  }

  const dot = filePath.lastIndexOf('.', end - 1);
  if (dot <= start) return '';
  if (dot === start + 1 && filePath.charCodeAt(start) === 46 && end === start + 2) {
    return '';
  }
  return filePath.slice(dot, end).toLowerCase();
}

export function lookupArtifactMime(filePath: string): string {
  const ext = extractLowerExtension(filePath);
  if (ext && Object.hasOwn(ARTIFACT_MIME_BY_EXT, ext)) {
    return ARTIFACT_MIME_BY_EXT[ext]!;
  }
  return DEFAULT_MIME;
}

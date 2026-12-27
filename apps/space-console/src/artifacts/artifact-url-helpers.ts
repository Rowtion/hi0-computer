const ARTIFACT_PREVIEW_PATH_RE = /^\/a\/([a-zA-Z0-9][a-zA-Z0-9_-]{1,63})(?:@(\d+))?(?:\/|$)/;
const DEDICATED_ARTIFACT_SUBDOMAIN_URL_RE = /^http:\/\/[a-z2-7]{26}\.a\.localhost:\d+\/a\//i;

const DEFAULT_HTML_PREVIEW_SANDBOX =
  'allow-scripts allow-forms allow-modals allow-popups allow-downloads';
const DEDICATED_ARTIFACT_SANDBOX =
  'allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock';

export const ARTIFACT_IFRAME_ALLOW =
  'fullscreen; autoplay; clipboard-write; accelerometer; gyroscope';

/**
 * True ONLY when the URL targets a per-artifact isolated Secure Context origin
 * (`http://<26-char-id>.a.localhost:<port>/a/...`), completely cross-origin from Hub
 * and sibling artifacts, so `allow-same-origin` + `allow-pointer-lock` safely unlock
 * WebGPU, WebGL2, Pointer Lock, Web Workers, AudioWorklet, WASM, and relative ES modules.
 */
export function isDedicatedArtifactSubdomainUrl(rawUrl?: string | null): boolean {
  return typeof rawUrl === 'string' && DEDICATED_ARTIFACT_SUBDOMAIN_URL_RE.test(rawUrl.trim());
}

export function getArtifactIframeSandbox(rawUrl?: string | null): string {
  return isDedicatedArtifactSubdomainUrl(rawUrl)
    ? DEDICATED_ARTIFACT_SANDBOX
    : DEFAULT_HTML_PREVIEW_SANDBOX;
}

export function extractArtifactIdFromPreviewUrl(rawUrl?: string | null): {
  artifactId: string;
  version?: number;
} | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    const match = ARTIFACT_PREVIEW_PATH_RE.exec(parsed.pathname);
    if (!match) return null;
    const artifactId = match[1];
    const version = match[2] ? Number(match[2]) : undefined;
    return {
      artifactId,
      ...(version && Number.isFinite(version) && version > 0 ? { version } : {}),
    };
  } catch {
    return null;
  }
}

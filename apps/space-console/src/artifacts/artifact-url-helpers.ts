const ARTIFACT_PREVIEW_PATH_RE = /^\/a\/([a-zA-Z0-9][a-zA-Z0-9_-]{1,63})(?:@(\d+))?(?:\/|$)/;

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

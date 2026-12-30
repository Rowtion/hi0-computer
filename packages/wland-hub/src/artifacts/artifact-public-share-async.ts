import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ArtifactPublicShareRecord } from './artifact-public-share.js';

export async function readPublicShareRecordAsync(
  artifactDir: string | null,
  recordFilename: string,
): Promise<ArtifactPublicShareRecord | null> {
  if (!artifactDir) return null;
  const recPath = join(artifactDir, recordFilename);
  try {
    const raw = await readFile(recPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ArtifactPublicShareRecord>;
    if (
      typeof parsed.slug === 'string' &&
      typeof parsed.url === 'string' &&
      typeof parsed.endpoint === 'string'
    ) {
      return {
        slug: parsed.slug,
        url: parsed.url,
        referenceUrl:
          typeof parsed.referenceUrl === 'string'
            ? parsed.referenceUrl
            : `${parsed.url.replace(/\/+$/, '')}/agent.md`,
        version: typeof parsed.version === 'number' ? parsed.version : 1,
        endpoint: parsed.endpoint,
        sharedAt: typeof parsed.sharedAt === 'number' ? parsed.sharedAt : Date.now(),
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
      };
    }
  } catch {
    // Missing or malformed local record
  }
  return null;
}

export async function readConfiguredShareEndpointAsync(
  artifactsRootDir: string | null,
  configFilename: string,
  defaultEndpoint: string | null,
  normalize: (raw: string | null) => string | null,
): Promise<string | null> {
  if (artifactsRootDir) {
    const cfgPath = join(artifactsRootDir, configFilename);
    try {
      const raw = await readFile(cfgPath, 'utf8');
      const parsed = JSON.parse(raw) as { endpoint?: unknown };
      const saved = normalize(typeof parsed.endpoint === 'string' ? parsed.endpoint : null);
      if (saved) return saved;
    } catch {
      // Missing or invalid config file; fall back to default
    }
  }
  return defaultEndpoint;
}

import type { OffscreenPageVerificationResult } from '../deliverable-quality-gate.js';
import {
  ARTIFACT_PAGE_FILE,
  cleanArtifactRelPath,
  type ArtifactStore,
} from './artifact-store.js';
import { ARTIFACT_REFERENCE_ALIAS, ARTIFACT_REFERENCE_FILE } from './artifact-reference.js';
import {
  COMPAT_ARTIFACT_LIBS_PREFIX,
  HI0_ARTIFACT_LIBS_PREFIX,
  readArtifactLib,
} from './artifact-libs.js';
import type { ArtifactAssetManager } from './artifact-assets.js';

interface ArtifactStaticCheckResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export interface ArtifactCheckAction {
  type: 'eval' | 'click' | 'type' | 'wait';
  selector?: string;
  expression?: string;
  text?: string;
  ms?: number;
}

export interface ArtifactCheckOptions {
  id: string;
  version?: number;
  mode?: 'verify' | 'preview';
  widths?: number[];
  theme?: 'light' | 'dark';
  captureScreenshot?: boolean;
  captureFrames?: number;
  frameDelayMs?: number;
  actions?: ArtifactCheckAction[];
}

export interface ArtifactCheckReport {
  ok: boolean;
  artifactId: string;
  version: number;
  staticCheck: ArtifactStaticCheckResult;
  previews?: OffscreenPageVerificationResult[];
}

const USE_CALL_RE = /(?:window\.)?(?:hi0|claude)\.use\(\s*["']([a-z0-9_-]+)["']\s*\)/gi;
const LOCAL_REF_RE = /(?:src|href)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;

function runStaticArtifactCheck(
  store: ArtifactStore,
  assets: ArtifactAssetManager,
  id: string,
  versionNum?: number,
): ArtifactStaticCheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const meta = store.get(id);
  if (!meta) {
    return { ok: false, errors: [`Artifact "${id}" not found.`], warnings };
  }
  const ver = store.getVersion(meta, versionNum);
  if (!ver) {
    return { ok: false, errors: [`Artifact version not found.`], warnings };
  }
  const pageRead = store.readVersionFile(id, ver.n, ARTIFACT_PAGE_FILE);
  if (!pageRead.ok) {
    return { ok: false, errors: [pageRead.error], warnings };
  }

  const html = pageRead.data.toString('utf8');
  if (!html.trim()) {
    errors.push('index.html is empty.');
  }
  if (/^\uFEFF?\s*```/.test(html)) {
    errors.push('index.html starts with a literal Markdown code fence.');
  }

  const openScripts = (html.match(/<script\b[^>]*>/gi) ?? []).length;
  const closeScripts = (html.match(/<\/script\s*>/gi) ?? []).length;
  if (openScripts !== closeScripts) {
    errors.push(`Unbalanced <script> tags (${openScripts} open vs ${closeScripts} close).`);
  }

  // Validate JSON script blocks
  for (const m of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const body = (m[1] ?? '').trim();
    if (body) {
      try {
        JSON.parse(body);
      } catch (err) {
        errors.push(`Invalid <script type="application/json"> block: ${(err as Error).message}`);
      }
    }
  }

  // Validate relative files, /__hi0_libs/*, and /_blob/* references
  const versionFiles = new Set([
    ARTIFACT_PAGE_FILE,
    ARTIFACT_REFERENCE_FILE,
    ARTIFACT_REFERENCE_ALIAS,
    ...ver.files,
  ]);
  for (const m of html.matchAll(LOCAL_REF_RE)) {
    const rawRef = (m[1] ?? m[2] ?? '').trim();
    if (!rawRef || rawRef.startsWith('#') || rawRef.startsWith('data:') || rawRef.startsWith('blob:')) {
      continue;
    }
    if (/^https?:\/\//i.test(rawRef) || rawRef.startsWith('//')) {
      warnings.push(`External URL "${rawRef.slice(0, 80)}" is blocked by offline CSP; use /__hi0_libs/ instead.`);
      continue;
    }
    if (rawRef.startsWith(HI0_ARTIFACT_LIBS_PREFIX) || rawRef.startsWith(COMPAT_ARTIFACT_LIBS_PREFIX)) {
      const prefix = rawRef.startsWith(HI0_ARTIFACT_LIBS_PREFIX)
        ? HI0_ARTIFACT_LIBS_PREFIX
        : COMPAT_ARTIFACT_LIBS_PREFIX;
      const libName = rawRef.slice(prefix.length).split(/[?#]/, 1)[0] ?? '';
      if (!readArtifactLib(libName, prefix)) {
        errors.push(`Referenced offline library not found: ${rawRef}`);
      }
      continue;
    }
    if (rawRef.startsWith('/_blob/')) {
      const assetId = rawRef.slice('/_blob/'.length).split(/[?#]/, 1)[0] ?? '';
      if (!assets.resolveBlob(assetId, id)) {
        errors.push(`Referenced blob asset not found: ${rawRef}`);
      }
      continue;
    }
    if (rawRef.startsWith('./') || (!rawRef.startsWith('/') && !rawRef.includes(':'))) {
      const rel = rawRef.split(/[?#]/, 1)[0] ?? '';
      const clean = cleanArtifactRelPath(rel, true);
      if (clean && !versionFiles.has(clean)) {
        errors.push(`Referenced relative file missing from v${ver.n}: ${rawRef}`);
      }
    }
  }

  // Warn on undeclared capability usage
  const declared = new Set(Object.keys(ver.capabilities ?? {}));
  for (const m of html.matchAll(USE_CALL_RE)) {
    const cap = (m[1] ?? '').toLowerCase();
    if (!cap || cap === 'permissions') continue;
    const ok =
      declared.has(cap) ||
      (cap === 'self' && declared.has('artifact')) ||
      (cap === 'artifact' && declared.has('self'));
    if (!ok) {
      warnings.push(`Page calls use("${cap}") but capabilities.${cap} is not declared.`);
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

export async function checkArtifactWithBrowser(
  deps: {
    store: ArtifactStore;
    assets: ArtifactAssetManager;
    getArtifactPreviewUrl: (id: string, version?: number) => string | null;
    inspectOffscreenPageUrl?: (
      url: string,
      options?: {
        timeoutMs?: number;
        width?: number;
        height?: number;
        theme?: 'light' | 'dark';
        captureScreenshot?: boolean;
        captureFrames?: number;
        frameDelayMs?: number;
        measureFps?: boolean;
        screenshotFormat?: 'jpeg' | 'png';
        actions?: readonly ArtifactCheckAction[];
      },
    ) => Promise<OffscreenPageVerificationResult | null>;
    inspectOffscreenPageViewports?: (
      url: string,
      options?: {
        timeoutMs?: number;
        widths?: readonly number[];
        viewports?: ReadonlyArray<{ width: number; height: number }>;
        theme?: 'light' | 'dark';
        captureScreenshot?: boolean;
        captureFrames?: number;
        frameDelayMs?: number;
        measureFps?: boolean;
        screenshotFormat?: 'jpeg' | 'png';
        actions?: readonly ArtifactCheckAction[];
      },
    ) => Promise<OffscreenPageVerificationResult[] | null>;
  },
  options: ArtifactCheckOptions,
): Promise<ArtifactCheckReport> {
  const meta = deps.store.get(options.id);
  const ver = meta ? deps.store.getVersion(meta, options.version) : null;
  const resolvedVersion = ver?.n ?? options.version ?? 0;

  const staticCheck = runStaticArtifactCheck(deps.store, deps.assets, options.id, resolvedVersion);
  if (
    !staticCheck.ok ||
    options.mode === 'verify' ||
    (!deps.inspectOffscreenPageViewports && !deps.inspectOffscreenPageUrl)
  ) {
    return {
      ok: staticCheck.ok,
      artifactId: options.id,
      version: resolvedVersion,
      staticCheck,
    };
  }

  const previewUrl = deps.getArtifactPreviewUrl(options.id, resolvedVersion);
  if (!previewUrl) {
    return {
      ok: staticCheck.ok,
      artifactId: options.id,
      version: resolvedVersion,
      staticCheck: {
        ...staticCheck,
        warnings: [...staticCheck.warnings, 'Isolated preview origin unavailable; skipped live CDP check.'],
      },
    };
  }

  const widths =
    Array.isArray(options.widths) && options.widths.length > 0
      ? options.widths.slice(0, 3).map((w) => Math.max(320, Math.min(2000, Math.round(w))))
      : [1280];

  let previews: OffscreenPageVerificationResult[] = [];
  if (deps.inspectOffscreenPageViewports) {
    const swept = await deps
      .inspectOffscreenPageViewports(previewUrl, {
        viewports: widths.map((w) => ({ width: w, height: w <= 500 ? 840 : 800 })),
        theme: options.theme,
        captureScreenshot: Boolean(options.captureScreenshot),
        captureFrames: options.captureFrames,
        frameDelayMs: options.frameDelayMs,
        actions: options.actions,
        measureFps: true,
      })
      .catch(() => null);
    if (Array.isArray(swept)) {
      previews = swept;
    }
  } else if (deps.inspectOffscreenPageUrl) {
    const rawPreviews = await Promise.all(
      widths.map((w, i) =>
        deps
          .inspectOffscreenPageUrl!(previewUrl, {
            width: w,
            height: w <= 500 ? 840 : 800,
            theme: options.theme,
            captureScreenshot: Boolean(options.captureScreenshot),
            captureFrames: i === 0 ? options.captureFrames : undefined,
            frameDelayMs: options.frameDelayMs,
            // Run interactive actions and full FPS probe only on first viewport pass
            actions: i === 0 ? options.actions : undefined,
            measureFps: i === 0,
          })
          .catch(() => null),
      ),
    );
    previews = rawPreviews.filter((res): res is OffscreenPageVerificationResult => res !== null);
  }

  const firstShot = previews.find(
    (p) => typeof p.screenshotBase64 === 'string' && p.screenshotBase64.length > 0,
  )?.screenshotBase64;
  if (firstShot) {
    try {
      await deps.store.writeThumbnailAsync(options.id, Buffer.from(firstShot, 'base64'));
    } catch {
      // Non-fatal thumbnail caching error
    }
  }

  const allPreviewsOk = previews.every((p) => p.ok);
  return {
    ok: staticCheck.ok && allPreviewsOk,
    artifactId: options.id,
    version: resolvedVersion,
    staticCheck,
    ...(previews.length > 0 ? { previews } : {}),
  };
}

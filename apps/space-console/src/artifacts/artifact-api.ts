import { appendViewerTokenToUrl } from '../lib/hub-auth';
import { hubMutate } from '../lib/hub-mutation';
import { readDocumentTheme, type DocumentTheme } from '../lib/use-document-theme';
export {
  ARTIFACT_IFRAME_ALLOW,
  extractArtifactIdFromPreviewUrl,
  getArtifactIframeSandbox,
  isDedicatedArtifactSubdomainUrl,
} from './artifact-url-helpers';

export interface ArtifactVersionSummary {
  n: number;
  createdAt: number;
  agent?: string;
  label?: string;
  files: string[];
  capabilities?: Record<string, unknown>;
  hasReference?: boolean;
}

export interface ArtifactDetailResponse {
  ok: true;
  artifact: {
    id: string;
    title: string;
    description?: string;
    icon?: string;
    folder?: string;
    pinned?: boolean;
    archived?: boolean;
    createdAt: number;
    updatedAt: number;
    versions: ArtifactVersionSummary[];
  };
  version: ArtifactVersionSummary | null;
  previewUrl: string | null;
  referenceUrl?: string | null;
  hasReference?: boolean;
  dbStats: { docs: number; bytes: number };
  assets: { files: Array<{ id: string; mime: string; size: number }>; usage: { files: number; bytes: number } };
  lan: ArtifactLanShareState;
  publicShare?: ArtifactPublicShareState;
}

export interface ArtifactLanShareState {
  shared: boolean;
  port?: number;
  token?: string;
  primaryUrl: string | null;
  urls?: string[];
  qrSvg?: string | null;
}

export interface ArtifactPublicShareState {
  shared: boolean;
  slug: string | null;
  url: string | null;
  referenceUrl: string | null;
  sharedVersion: number | null;
  latestVersion: number;
  outdated: boolean;
  updatedAt: number | null;
  endpoint: string | null;
  configuredEndpoint: string | null;
  suggestedSlug: string;
}

export interface ArtifactCommentAnchor {
  selector?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  label?: string;
  quote?: string;
}

interface ArtifactCommentMessage {
  id: string;
  author: 'owner' | 'agent' | 'visitor';
  authorName?: string;
  text: string;
  at: number;
}

export interface ArtifactCommentThread {
  id: string;
  version: number;
  resolved: boolean;
  visitor?: boolean;
  anchor?: ArtifactCommentAnchor;
  messages: ArtifactCommentMessage[];
  createdAt: number;
  updatedAt: number;
}

export interface ArtifactSourceFile {
  path: string;
  size: number;
  binary: boolean;
  text?: string;
}

export interface ArtifactDiffFile {
  path: string;
  status: 'added' | 'removed' | 'modified' | 'unchanged';
  lines: Array<{ kind: 'context' | 'add' | 'del'; text: string }>;
}

export interface ArtifactDbDoc {
  path: string;
  collection: string;
  data: Record<string, unknown>;
  version: number;
  updatedAt: number;
}

export type ArtifactViewportPreset = 'full' | 1280 | 768 | 400;

export function getArtifactStandaloneUrl(artifactId: string): string {
  const url = `/?artifact=${encodeURIComponent(artifactId)}`;
  return appendViewerTokenToUrl(url);
}

export function buildArtifactVersionPreviewUrl(
  basePreviewUrl: string | null | undefined,
  artifactId: string,
  version?: number | null,
): string | null {
  if (!basePreviewUrl) return null;
  try {
    const parsed = new URL(basePreviewUrl);
    const ref = version && version > 0 ? `${artifactId}@${version}` : artifactId;
    return `${parsed.origin}/a/${ref}/`;
  } catch {
    return basePreviewUrl;
  }
}

export function getCurrentConsoleTheme(): DocumentTheme {
  return readDocumentTheme(() => {
    if (
      typeof document !== 'undefined' &&
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-color-scheme: light)').matches
    ) {
      return 'light';
    }
    return 'dark';
  });
}

export function postThemeToArtifactIframe(iframe: HTMLIFrameElement | null, theme?: 'light' | 'dark'): void {
  const win = iframe?.contentWindow;
  if (!win) return;
  try {
    win.postMessage({ type: 'hi0-theme', theme: theme ?? getCurrentConsoleTheme() }, '*');
  } catch {
    // Sandboxed iframe may not be ready yet
  }
}

export function postAnnotateModeToArtifactIframe(iframe: HTMLIFrameElement | null, active: boolean): void {
  const win = iframe?.contentWindow;
  if (!win) return;
  try {
    win.postMessage({ type: 'hi0-annotate-mode', active }, '*');
  } catch {
    // Ignore transient postMessage failure
  }
}

type ArtifactApiErrorKind = 'not_found' | 'network' | 'server';

export interface ArtifactApiError {
  ok: false;
  kind: ArtifactApiErrorKind;
  status: number | null;
  error: string;
}

export type ArtifactApiResult<T> = { ok: true; data: T } | ArtifactApiError;

async function artifactRequest<T extends Record<string, unknown>>(
  path: string,
  options?: {
    method?: string;
    json?: unknown;
    requireOk?: boolean;
    validate?: (data: T) => boolean;
  },
): Promise<ArtifactApiResult<T>> {
  const requireOk = options?.requireOk ?? true;
  const res = await hubMutate<T>(path, {
    method: options?.method,
    json: options?.json,
    validate: (parsed) => {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return !requireOk;
      }
      const body = parsed as T & { ok?: unknown };
      if (requireOk && !body.ok) return false;
      return options?.validate ? options.validate(body) : true;
    },
  });
  if (!res.ok) {
    return res.status === 0
      ? { ok: false, kind: 'network', status: null, error: res.error }
      : {
          ok: false,
          kind: res.status === 404 ? 'not_found' : 'server',
          status: res.status,
          error: res.error,
        };
  }
  return { ok: true, data: res.data };
}

export async function getArtifactDetail(
  id: string,
  version?: number,
): Promise<ArtifactApiResult<ArtifactDetailResponse>> {
  const qs = version && version > 0 ? `?version=${version}` : '';
  return artifactRequest<ArtifactDetailResponse & Record<string, unknown>>(
    `/api/artifacts/${encodeURIComponent(id)}${qs}`,
  );
}

export interface ArtifactMetaPatch {
  title?: string;
  description?: string;
  icon?: string;
  folder?: string | null;
  pinned?: boolean;
  archived?: boolean;
}

export interface DuplicateArtifactResult {
  ok: boolean;
  artifact?: {
    id: string;
    title: string;
    description?: string;
    icon?: string;
    folder?: string;
    pinned?: boolean;
    archived?: boolean;
    createdAt: number;
    updatedAt: number;
    versions?: ArtifactVersionSummary[];
  };
  previewUrl?: string | null;
  error?: string;
}

export async function patchArtifactMeta(
  id: string,
  patch: ArtifactMetaPatch,
): Promise<
  | {
      ok: true;
      pinned?: boolean;
      archived?: boolean;
      artifact?: {
        title?: string;
        description?: string;
        icon?: string;
        folder?: string;
        pinned?: boolean;
        archived?: boolean;
        updatedAt?: number;
      };
    }
  | ArtifactApiError
> {
  const res = await artifactRequest<{
    ok?: boolean;
    artifact?: {
      title?: string;
      description?: string;
      icon?: string;
      folder?: string;
      pinned?: boolean;
      archived?: boolean;
      updatedAt?: number;
    };
  }>(`/api/artifacts/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    json: patch,
  });
  if (!res.ok) return res;
  return {
    ok: true,
    pinned: res.data.artifact?.pinned,
    archived: res.data.artifact?.archived,
    artifact: res.data.artifact,
  };
}

export async function duplicateArtifactById(
  id: string,
  title?: string,
): Promise<DuplicateArtifactResult> {
  const res = await artifactRequest<{
    ok?: boolean;
    artifact?: DuplicateArtifactResult['artifact'];
    previewUrl?: string | null;
  }>(`/api/artifacts/${encodeURIComponent(id)}/duplicate`, {
    method: 'POST',
    json: title ? { title } : {},
    validate: (body) => Boolean(body.artifact),
  });
  if (!res.ok) {
    return { ok: false, error: res.error };
  }
  return {
    ok: true,
    artifact: res.data.artifact,
    previewUrl: res.data.previewUrl ?? null,
  };
}

export async function deleteArtifactById(id: string): Promise<ArtifactApiResult<null>> {
  const res = await artifactRequest(`/api/artifacts/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!res.ok) return res;
  return { ok: true, data: null };
}

export async function fetchArtifactSources(
  id: string,
  version?: number,
): Promise<ArtifactApiResult<{ version: number; files: ArtifactSourceFile[] }>> {
  const qs = version && version > 0 ? `?version=${version}` : '';
  const res = await artifactRequest<{
    ok?: boolean;
    version?: number;
    files?: Array<{
      path: string;
      size: number;
      binary?: boolean;
      isText?: boolean;
      text?: string;
      content?: string;
    }>;
  }>(`/api/artifacts/${encodeURIComponent(id)}/source${qs}`);
  if (!res.ok) return res;
  const normalized: ArtifactSourceFile[] = (res.data.files ?? []).map((f) => ({
    path: f.path,
    size: f.size,
    binary: f.binary !== undefined ? f.binary : f.isText === false,
    ...(typeof (f.text ?? f.content) === 'string' ? { text: f.text ?? f.content } : {}),
  }));
  return { ok: true, data: { version: res.data.version ?? version ?? 1, files: normalized } };
}

export async function fetchArtifactDiff(
  id: string,
  from: number,
  to: number,
): Promise<ArtifactApiResult<ArtifactDiffFile[]>> {
  const res = await artifactRequest<{
    ok?: boolean;
    diffs?: ArtifactDiffFile[];
  }>(`/api/artifacts/${encodeURIComponent(id)}/diff?from=${from}&to=${to}`);
  if (!res.ok) return res;
  return { ok: true, data: Array.isArray(res.data.diffs) ? res.data.diffs : [] };
}

export async function restoreArtifactVersion(
  id: string,
  version: number,
): Promise<
  | {
      ok: true;
      artifact?: ArtifactDetailResponse['artifact'];
      version?: ArtifactVersionSummary;
      previewUrl?: string | null;
    }
  | ArtifactApiError
> {
  const res = await artifactRequest<{
    ok?: boolean;
    artifact?: ArtifactDetailResponse['artifact'];
    version?: ArtifactVersionSummary;
    previewUrl?: string | null;
  }>(`/api/artifacts/${encodeURIComponent(id)}/restore`, {
    method: 'POST',
    json: { version },
  });
  if (!res.ok) return res;
  return {
    ok: true,
    artifact: res.data.artifact,
    version: res.data.version,
    previewUrl: res.data.previewUrl,
  };
}

export async function fetchArtifactComments(
  id: string,
): Promise<ArtifactApiResult<ArtifactCommentThread[]>> {
  const res = await artifactRequest<{
    ok?: boolean;
    threads?: ArtifactCommentThread[];
  }>(`/api/artifacts/${encodeURIComponent(id)}/comments`);
  if (!res.ok) return res;
  return { ok: true, data: Array.isArray(res.data.threads) ? res.data.threads : [] };
}

export async function createArtifactComment(
  id: string,
  input: {
    text: string;
    version?: number;
    anchor?: ArtifactCommentAnchor;
    sendToAgent?: boolean;
  },
): Promise<
  | {
      ok: true;
      thread?: ArtifactCommentThread;
      agentDispatch?: { ok: boolean; error?: string };
    }
  | ArtifactApiError
> {
  const res = await artifactRequest<{
    ok?: boolean;
    thread?: ArtifactCommentThread;
    refinement?: { ok: boolean; error?: string };
  }>(`/api/artifacts/${encodeURIComponent(id)}/comments`, {
    method: 'POST',
    json: { op: 'create', ...input },
  });
  if (!res.ok) return res;
  return { ok: true, thread: res.data.thread, agentDispatch: res.data.refinement };
}

export async function updateArtifactComment(
  id: string,
  threadId: string,
  patch: { resolved?: boolean; reply?: string },
): Promise<ArtifactApiResult<null>> {
  const payload =
    patch.reply !== undefined
      ? { op: 'reply', threadId, text: patch.reply }
      : { op: 'resolve', threadId, resolved: Boolean(patch.resolved) };
  const res = await artifactRequest(`/api/artifacts/${encodeURIComponent(id)}/comments`, {
    method: 'POST',
    json: payload,
    requireOk: false,
  });
  if (!res.ok) return res;
  return { ok: true, data: null };
}

export async function deleteArtifactComment(
  id: string,
  threadId: string,
): Promise<ArtifactApiResult<null>> {
  const res = await artifactRequest(`/api/artifacts/${encodeURIComponent(id)}/comments`, {
    method: 'POST',
    json: { op: 'delete', threadId },
    requireOk: false,
  });
  if (!res.ok) return res;
  return { ok: true, data: null };
}

export async function fetchArtifactDbDocs(
  id: string,
): Promise<
  ArtifactApiResult<{
    stats: { docs: number; bytes: number };
    docs: ArtifactDbDoc[];
  }>
> {
  const res = await artifactRequest<{
    ok?: boolean;
    stats?: { docs: number; bytes: number };
    docs?: ArtifactDbDoc[];
  }>(`/api/artifacts/${encodeURIComponent(id)}/db`);
  if (!res.ok) return res;
  return {
    ok: true,
    data: {
      stats: res.data.stats ?? { docs: 0, bytes: 0 },
      docs: Array.isArray(res.data.docs) ? res.data.docs : [],
    },
  };
}

export async function saveArtifactDbDoc(
  id: string,
  path: string,
  data: Record<string, unknown>,
): Promise<ArtifactApiResult<null>> {
  const res = await artifactRequest(`/api/artifacts/${encodeURIComponent(id)}/db`, {
    method: 'POST',
    json: { op: 'set', path, data },
  });
  if (!res.ok) return res;
  return { ok: true, data: null };
}

export async function deleteArtifactDbDoc(
  id: string,
  path?: string,
): Promise<ArtifactApiResult<null>> {
  const payload = path ? { op: 'delete', path } : { op: 'clear' };
  const res = await artifactRequest(`/api/artifacts/${encodeURIComponent(id)}/db`, {
    method: 'POST',
    json: payload,
    requireOk: false,
  });
  if (!res.ok) return res;
  return { ok: true, data: null };
}

export async function toggleArtifactLanShare(
  id: string,
  enabled: boolean,
): Promise<ArtifactApiResult<ArtifactLanShareState>> {
  const res = await artifactRequest<{
    ok?: boolean;
    lan?: ArtifactLanShareState;
  }>(`/api/artifacts/${encodeURIComponent(id)}/lan`, {
    method: 'POST',
    json: { on: enabled },
    validate: (body) => Boolean(body.lan),
  });
  if (!res.ok) return res;
  return { ok: true, data: res.data.lan! };
}

export async function getArtifactPublicShare(
  id: string,
): Promise<ArtifactApiResult<ArtifactPublicShareState>> {
  const res = await artifactRequest<{
    ok?: boolean;
    publicShare?: ArtifactPublicShareState;
  }>(`/api/artifacts/${encodeURIComponent(id)}/public-share`, {
    validate: (body) => Boolean(body.publicShare),
  });
  if (!res.ok) return res;
  return { ok: true, data: res.data.publicShare! };
}

export async function mutateArtifactPublicShare(
  id: string,
  payload: {
    action: 'publish' | 'rename' | 'unpublish' | 'set_endpoint';
    slug?: string;
    endpoint?: string;
  },
): Promise<{ ok: true; publicShare: ArtifactPublicShareState } | ArtifactApiError> {
  const res = await artifactRequest<{
    ok?: boolean;
    publicShare?: ArtifactPublicShareState;
  }>(`/api/artifacts/${encodeURIComponent(id)}/public-share`, {
    method: 'POST',
    json: payload,
    validate: (body) => Boolean(body.publicShare),
  });
  if (!res.ok) return res;
  return { ok: true, publicShare: res.data.publicShare! };
}

export function getArtifactExportUrl(
  id: string,
  format: 'html' | 'zip',
  version?: number | null,
): string {
  const params = new URLSearchParams({ format });
  if (version && version > 0) params.set('version', String(version));
  return appendViewerTokenToUrl(
    `/api/artifacts/${encodeURIComponent(id)}/export?${params.toString()}`,
  );
}

export function getArtifactReferenceDownloadUrl(
  id: string,
  version?: number | null,
): string {
  const params = new URLSearchParams({ download: '1' });
  if (version && version > 0) params.set('version', String(version));
  return appendViewerTokenToUrl(
    `/api/artifacts/${encodeURIComponent(id)}/reference.md?${params.toString()}`,
  );
}

export async function fetchArtifactReference(
  id: string,
  version?: number | null,
): Promise<
  | {
      ok: true;
      markdown: string;
      explicit?: boolean;
      tokens?: number;
      filename?: string;
    }
  | ArtifactApiError
> {
  const qs = version && version > 0 ? `?version=${version}` : '';
  const res = await artifactRequest<{
    ok?: boolean;
    markdown?: string;
    explicit?: boolean;
    tokens?: number;
    filename?: string;
  }>(`/api/artifacts/${encodeURIComponent(id)}/reference${qs}`, {
    validate: (body) => typeof body.markdown === 'string',
  });
  if (!res.ok) return res;
  return {
    ok: true,
    markdown: res.data.markdown!,
    explicit: res.data.explicit,
    tokens: res.data.tokens,
    filename: res.data.filename,
  };
}

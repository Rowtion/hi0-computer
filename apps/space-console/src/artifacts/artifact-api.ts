import { appendViewerTokenToUrl, hubFetch } from '../lib/hub-auth';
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

function makeHttpError(status: number, bodyError?: unknown, fallback?: string): ArtifactApiError {
  const msg =
    typeof bodyError === 'string' && bodyError.trim().length > 0
      ? bodyError.trim()
      : (fallback ?? `HTTP ${status}`);
  return {
    ok: false,
    kind: status === 404 ? 'not_found' : 'server',
    status,
    error: msg,
  };
}

function makeNetworkError(err: unknown, fallback = 'Network error'): ArtifactApiError {
  const msg =
    err instanceof Error && err.message.trim().length > 0 ? err.message.trim() : fallback;
  return {
    ok: false,
    kind: 'network',
    status: null,
    error: msg,
  };
}

async function safeHubFetch(
  path: string,
  init?: RequestInit,
): Promise<{ ok: true; res: Response } | ArtifactApiError> {
  try {
    const res = await hubFetch(path, init);
    return { ok: true, res };
  } catch (err) {
    return makeNetworkError(err);
  }
}

export async function getArtifactDetail(
  id: string,
  version?: number,
): Promise<ArtifactApiResult<ArtifactDetailResponse>> {
  const qs = version && version > 0 ? `?version=${version}` : '';
  const fetched = await safeHubFetch(`/api/artifacts/${encodeURIComponent(id)}${qs}`);
  if (!fetched.ok) return fetched;
  const { res } = fetched;
  const body = (await res.json().catch(() => null)) as
    | (ArtifactDetailResponse & { error?: string })
    | { ok?: false; error?: string }
    | null;
  if (!res.ok || !body?.ok) {
    return makeHttpError(res.status, body?.error);
  }
  return { ok: true, data: body };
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
  const fetched = await safeHubFetch(`/api/artifacts/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!fetched.ok) return fetched;
  const { res } = fetched;
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    error?: string;
    artifact?: {
      title?: string;
      description?: string;
      icon?: string;
      folder?: string;
      pinned?: boolean;
      archived?: boolean;
      updatedAt?: number;
    };
  } | null;
  if (!res.ok || !body?.ok) {
    return makeHttpError(res.status, body?.error);
  }
  return {
    ok: true,
    pinned: body.artifact?.pinned,
    archived: body.artifact?.archived,
    artifact: body.artifact,
  };
}

export async function duplicateArtifactById(
  id: string,
  title?: string,
): Promise<DuplicateArtifactResult> {
  const fetched = await safeHubFetch(`/api/artifacts/${encodeURIComponent(id)}/duplicate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(title ? { title } : {}),
  });
  if (!fetched.ok) {
    return { ok: false, error: fetched.error };
  }
  const { res } = fetched;
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    artifact?: DuplicateArtifactResult['artifact'];
    previewUrl?: string | null;
    error?: string;
  } | null;
  if (!res.ok || !body?.ok || !body.artifact) {
    return { ok: false, error: body?.error || `HTTP ${res.status}` };
  }
  return {
    ok: true,
    artifact: body.artifact,
    previewUrl: body.previewUrl ?? null,
  };
}

export async function deleteArtifactById(id: string): Promise<ArtifactApiResult<null>> {
  const fetched = await safeHubFetch(`/api/artifacts/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (!fetched.ok) return fetched;
  const { res } = fetched;
  const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
  if (!res.ok || !body?.ok) {
    return makeHttpError(res.status, body?.error);
  }
  return { ok: true, data: null };
}

export async function fetchArtifactSources(
  id: string,
  version?: number,
): Promise<ArtifactApiResult<{ version: number; files: ArtifactSourceFile[] }>> {
  const qs = version && version > 0 ? `?version=${version}` : '';
  const fetched = await safeHubFetch(`/api/artifacts/${encodeURIComponent(id)}/source${qs}`);
  if (!fetched.ok) return fetched;
  const { res } = fetched;
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    error?: string;
    version?: number;
    files?: Array<{
      path: string;
      size: number;
      binary?: boolean;
      isText?: boolean;
      text?: string;
      content?: string;
    }>;
  } | null;
  if (!res.ok || !body?.ok) {
    return makeHttpError(res.status, body?.error);
  }
  const normalized: ArtifactSourceFile[] = (body.files ?? []).map((f) => ({
    path: f.path,
    size: f.size,
    binary: f.binary !== undefined ? f.binary : f.isText === false,
    ...(typeof (f.text ?? f.content) === 'string' ? { text: f.text ?? f.content } : {}),
  }));
  return { ok: true, data: { version: body.version ?? version ?? 1, files: normalized } };
}

export async function publishArtifactSourceUpdate(input: {
  id: string;
  baseVersion: number;
  files: Record<string, string>;
  tsxFilename?: string;
}): Promise<
  | {
      ok: true;
      version: ArtifactVersionSummary;
      previewUrl: string | null;
    }
  | {
      ok: false;
      status: number;
      conflict: boolean;
      error: string;
    }
> {
  const res = await hubFetch('/api/artifacts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: input.id,
      baseVersion: input.baseVersion,
      files: input.files,
      ...(input.tsxFilename ? { tsxFilename: input.tsxFilename } : {}),
      agent: 'user',
      openOnStage: false,
    }),
  });
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    error?: string;
    code?: string;
    version?: ArtifactVersionSummary;
    previewUrl?: string | null;
  } | null;
  if (!res.ok || !body?.ok || !body.version) {
    return {
      ok: false,
      status: res.status,
      conflict: res.status === 409 || body?.code === 'conflict',
      error: body?.error || `HTTP ${res.status}`,
    };
  }
  return {
    ok: true,
    version: body.version,
    previewUrl: body.previewUrl ?? null,
  };
}

export async function fetchArtifactDiff(
  id: string,
  from: number,
  to: number,
): Promise<ArtifactApiResult<ArtifactDiffFile[]>> {
  const fetched = await safeHubFetch(
    `/api/artifacts/${encodeURIComponent(id)}/diff?from=${from}&to=${to}`,
  );
  if (!fetched.ok) return fetched;
  const { res } = fetched;
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    error?: string;
    diffs?: ArtifactDiffFile[];
  } | null;
  if (!res.ok || !body?.ok) {
    return makeHttpError(res.status, body?.error);
  }
  return { ok: true, data: Array.isArray(body.diffs) ? body.diffs : [] };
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
  const fetched = await safeHubFetch(`/api/artifacts/${encodeURIComponent(id)}/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ version }),
  });
  if (!fetched.ok) return fetched;
  const { res } = fetched;
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    artifact?: ArtifactDetailResponse['artifact'];
    version?: ArtifactVersionSummary;
    previewUrl?: string | null;
    error?: string;
  } | null;
  if (!res.ok || !body?.ok) {
    return makeHttpError(res.status, body?.error);
  }
  return {
    ok: true,
    artifact: body.artifact,
    version: body.version,
    previewUrl: body.previewUrl,
  };
}

export async function fetchArtifactComments(
  id: string,
): Promise<ArtifactApiResult<ArtifactCommentThread[]>> {
  const fetched = await safeHubFetch(`/api/artifacts/${encodeURIComponent(id)}/comments`);
  if (!fetched.ok) return fetched;
  const { res } = fetched;
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    error?: string;
    threads?: ArtifactCommentThread[];
  } | null;
  if (!res.ok || !body?.ok) {
    return makeHttpError(res.status, body?.error);
  }
  return { ok: true, data: Array.isArray(body.threads) ? body.threads : [] };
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
  const fetched = await safeHubFetch(`/api/artifacts/${encodeURIComponent(id)}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op: 'create', ...input }),
  });
  if (!fetched.ok) return fetched;
  const { res } = fetched;
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    thread?: ArtifactCommentThread;
    refinement?: { ok: boolean; error?: string };
    error?: string;
  } | null;
  if (!res.ok || !body?.ok) {
    return makeHttpError(res.status, body?.error);
  }
  return { ok: true, thread: body.thread, agentDispatch: body.refinement };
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
  const fetched = await safeHubFetch(`/api/artifacts/${encodeURIComponent(id)}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!fetched.ok) return fetched;
  const { res } = fetched;
  const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
  if (!res.ok || body?.ok === false) {
    return makeHttpError(res.status, body?.error);
  }
  return { ok: true, data: null };
}

export async function deleteArtifactComment(
  id: string,
  threadId: string,
): Promise<ArtifactApiResult<null>> {
  const fetched = await safeHubFetch(`/api/artifacts/${encodeURIComponent(id)}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op: 'delete', threadId }),
  });
  if (!fetched.ok) return fetched;
  const { res } = fetched;
  const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
  if (!res.ok || body?.ok === false) {
    return makeHttpError(res.status, body?.error);
  }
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
  const fetched = await safeHubFetch(`/api/artifacts/${encodeURIComponent(id)}/db`);
  if (!fetched.ok) return fetched;
  const { res } = fetched;
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    error?: string;
    stats?: { docs: number; bytes: number };
    docs?: ArtifactDbDoc[];
  } | null;
  if (!res.ok || !body?.ok) {
    return makeHttpError(res.status, body?.error);
  }
  return {
    ok: true,
    data: {
      stats: body.stats ?? { docs: 0, bytes: 0 },
      docs: Array.isArray(body.docs) ? body.docs : [],
    },
  };
}

export async function saveArtifactDbDoc(
  id: string,
  path: string,
  data: Record<string, unknown>,
): Promise<ArtifactApiResult<null>> {
  const fetched = await safeHubFetch(`/api/artifacts/${encodeURIComponent(id)}/db`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op: 'set', path, data }),
  });
  if (!fetched.ok) return fetched;
  const { res } = fetched;
  const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
  if (!res.ok || !body?.ok) {
    return makeHttpError(res.status, body?.error);
  }
  return { ok: true, data: null };
}

export async function deleteArtifactDbDoc(
  id: string,
  path?: string,
): Promise<ArtifactApiResult<null>> {
  const payload = path ? { op: 'delete', path } : { op: 'clear' };
  const fetched = await safeHubFetch(`/api/artifacts/${encodeURIComponent(id)}/db`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!fetched.ok) return fetched;
  const { res } = fetched;
  const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
  if (!res.ok || body?.ok === false) {
    return makeHttpError(res.status, body?.error);
  }
  return { ok: true, data: null };
}

export async function toggleArtifactLanShare(
  id: string,
  enabled: boolean,
): Promise<ArtifactApiResult<ArtifactLanShareState>> {
  const fetched = await safeHubFetch(`/api/artifacts/${encodeURIComponent(id)}/lan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ on: enabled }),
  });
  if (!fetched.ok) return fetched;
  const { res } = fetched;
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    error?: string;
    lan?: ArtifactLanShareState;
  } | null;
  if (!res.ok || !body?.ok || !body.lan) {
    return makeHttpError(res.status, body?.error);
  }
  return { ok: true, data: body.lan };
}

export async function getArtifactPublicShare(
  id: string,
): Promise<ArtifactApiResult<ArtifactPublicShareState>> {
  const fetched = await safeHubFetch(`/api/artifacts/${encodeURIComponent(id)}/public-share`);
  if (!fetched.ok) return fetched;
  const { res } = fetched;
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    error?: string;
    publicShare?: ArtifactPublicShareState;
  } | null;
  if (!res.ok || !body?.ok || !body.publicShare) {
    return makeHttpError(res.status, body?.error);
  }
  return { ok: true, data: body.publicShare };
}

export async function mutateArtifactPublicShare(
  id: string,
  payload: {
    action: 'publish' | 'rename' | 'unpublish' | 'set_endpoint';
    slug?: string;
    endpoint?: string;
  },
): Promise<{ ok: true; publicShare: ArtifactPublicShareState } | ArtifactApiError> {
  const fetched = await safeHubFetch(`/api/artifacts/${encodeURIComponent(id)}/public-share`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!fetched.ok) return fetched;
  const { res } = fetched;
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    error?: string;
    publicShare?: ArtifactPublicShareState;
  } | null;
  if (!res.ok || !body?.ok || !body.publicShare) {
    return makeHttpError(res.status, body?.error);
  }
  return { ok: true, publicShare: body.publicShare };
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
  const fetched = await safeHubFetch(`/api/artifacts/${encodeURIComponent(id)}/reference${qs}`);
  if (!fetched.ok) return fetched;
  const { res } = fetched;
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    error?: string;
    markdown?: string;
    explicit?: boolean;
    tokens?: number;
    filename?: string;
  } | null;
  if (!res.ok || !body?.ok || typeof body.markdown !== 'string') {
    return makeHttpError(res.status, body?.error);
  }
  return {
    ok: true,
    markdown: body.markdown,
    explicit: body.explicit,
    tokens: body.tokens,
    filename: body.filename,
  };
}

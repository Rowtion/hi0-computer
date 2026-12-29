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

export async function getArtifactDetail(
  id: string,
  version?: number,
): Promise<ArtifactDetailResponse | null> {
  const qs = version && version > 0 ? `?version=${version}` : '';
  const res = await hubFetch(`/api/artifacts/${encodeURIComponent(id)}${qs}`);
  const body = (await res.json().catch(() => null)) as ArtifactDetailResponse | null;
  if (!res.ok || !body?.ok) return null;
  return body;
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
): Promise<{
  ok: boolean;
  pinned?: boolean;
  artifact?: {
    title?: string;
    description?: string;
    icon?: string;
    folder?: string;
    pinned?: boolean;
    archived?: boolean;
    updatedAt?: number;
  };
}> {
  const res = await hubFetch(`/api/artifacts/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const body = (await res.json().catch(() => null)) as {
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
  } | null;
  return res.ok && body?.ok
    ? { ok: true, pinned: body.artifact?.pinned, artifact: body.artifact }
    : { ok: false };
}

export async function duplicateArtifactById(
  id: string,
  title?: string,
): Promise<DuplicateArtifactResult> {
  const res = await hubFetch(`/api/artifacts/${encodeURIComponent(id)}/duplicate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(title ? { title } : {}),
  });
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

export async function deleteArtifactById(id: string): Promise<boolean> {
  const res = await hubFetch(`/api/artifacts/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  const body = (await res.json().catch(() => null)) as { ok?: boolean } | null;
  return Boolean(res.ok && body?.ok);
}

export async function fetchArtifactSources(
  id: string,
  version?: number,
): Promise<{ version: number; files: ArtifactSourceFile[] }> {
  const qs = version && version > 0 ? `?version=${version}` : '';
  const res = await hubFetch(`/api/artifacts/${encodeURIComponent(id)}/source${qs}`);
  const body = (await res.json().catch(() => null)) as {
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
  } | null;
  if (!res.ok || !body?.ok) {
    return { version: version ?? 1, files: [] };
  }
  const normalized: ArtifactSourceFile[] = (body.files ?? []).map((f) => ({
    path: f.path,
    size: f.size,
    binary: f.binary !== undefined ? f.binary : f.isText === false,
    ...(typeof (f.text ?? f.content) === 'string' ? { text: f.text ?? f.content } : {}),
  }));
  return { version: body.version ?? version ?? 1, files: normalized };
}

export async function fetchArtifactDiff(
  id: string,
  from: number,
  to: number,
): Promise<ArtifactDiffFile[]> {
  const res = await hubFetch(
    `/api/artifacts/${encodeURIComponent(id)}/diff?from=${from}&to=${to}`,
  );
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    diffs?: ArtifactDiffFile[];
  } | null;
  return res.ok && body?.ok && Array.isArray(body.diffs) ? body.diffs : [];
}

export async function fetchArtifactComments(id: string): Promise<ArtifactCommentThread[]> {
  const res = await hubFetch(`/api/artifacts/${encodeURIComponent(id)}/comments`);
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    threads?: ArtifactCommentThread[];
  } | null;
  return res.ok && body?.ok && Array.isArray(body.threads) ? body.threads : [];
}

export async function createArtifactComment(
  id: string,
  input: {
    text: string;
    version?: number;
    anchor?: ArtifactCommentAnchor;
    sendToAgent?: boolean;
  },
): Promise<{ ok: boolean; thread?: ArtifactCommentThread; agentDispatch?: { ok: boolean; error?: string }; error?: string }> {
  const res = await hubFetch(`/api/artifacts/${encodeURIComponent(id)}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op: 'create', ...input }),
  });
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    thread?: ArtifactCommentThread;
    refinement?: { ok: boolean; error?: string };
    error?: string;
  } | null;
  if (!res.ok || !body?.ok) {
    return { ok: false, error: body?.error || 'Failed to save comment' };
  }
  return { ok: true, thread: body.thread, agentDispatch: body.refinement };
}

export async function updateArtifactComment(
  id: string,
  threadId: string,
  patch: { resolved?: boolean; reply?: string },
): Promise<boolean> {
  const payload =
    patch.reply !== undefined
      ? { op: 'reply', threadId, text: patch.reply }
      : { op: 'resolve', threadId, resolved: Boolean(patch.resolved) };
  const res = await hubFetch(`/api/artifacts/${encodeURIComponent(id)}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return res.ok;
}

export async function deleteArtifactComment(id: string, threadId: string): Promise<boolean> {
  const res = await hubFetch(`/api/artifacts/${encodeURIComponent(id)}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op: 'delete', threadId }),
  });
  return res.ok;
}

export async function fetchArtifactDbDocs(id: string): Promise<{
  stats: { docs: number; bytes: number };
  docs: ArtifactDbDoc[];
}> {
  const res = await hubFetch(`/api/artifacts/${encodeURIComponent(id)}/db`);
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    stats?: { docs: number; bytes: number };
    docs?: ArtifactDbDoc[];
  } | null;
  if (!res.ok || !body?.ok) {
    return { stats: { docs: 0, bytes: 0 }, docs: [] };
  }
  return {
    stats: body.stats ?? { docs: 0, bytes: 0 },
    docs: Array.isArray(body.docs) ? body.docs : [],
  };
}

export async function saveArtifactDbDoc(
  id: string,
  path: string,
  data: Record<string, unknown>,
): Promise<{ ok: boolean; error?: string }> {
  const res = await hubFetch(`/api/artifacts/${encodeURIComponent(id)}/db`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op: 'set', path, data }),
  });
  const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
  return res.ok && body?.ok ? { ok: true } : { ok: false, error: body?.error || 'Save failed' };
}

export async function deleteArtifactDbDoc(id: string, path?: string): Promise<boolean> {
  const payload = path ? { op: 'delete', path } : { op: 'clear' };
  const res = await hubFetch(`/api/artifacts/${encodeURIComponent(id)}/db`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return res.ok;
}

export async function toggleArtifactLanShare(
  id: string,
  enabled: boolean,
): Promise<ArtifactLanShareState | null> {
  const res = await hubFetch(`/api/artifacts/${encodeURIComponent(id)}/lan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ on: enabled }),
  });
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    lan?: ArtifactLanShareState;
  } | null;
  return res.ok && body?.ok && body.lan ? body.lan : null;
}

export async function getArtifactPublicShare(
  id: string,
): Promise<ArtifactPublicShareState | null> {
  const res = await hubFetch(`/api/artifacts/${encodeURIComponent(id)}/public-share`);
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    publicShare?: ArtifactPublicShareState;
  } | null;
  return res.ok && body?.ok && body.publicShare ? body.publicShare : null;
}

export async function mutateArtifactPublicShare(
  id: string,
  payload: {
    action: 'publish' | 'rename' | 'unpublish' | 'set_endpoint';
    slug?: string;
    endpoint?: string;
  },
): Promise<{ ok: true; publicShare: ArtifactPublicShareState } | { ok: false; error: string }> {
  const res = await hubFetch(`/api/artifacts/${encodeURIComponent(id)}/public-share`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    error?: string;
    publicShare?: ArtifactPublicShareState;
  } | null;
  if (!res.ok || !body?.ok || !body.publicShare) {
    return { ok: false, error: body?.error || `HTTP ${res.status}` };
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
): Promise<{
  ok: boolean;
  markdown?: string;
  explicit?: boolean;
  tokens?: number;
  filename?: string;
}> {
  const qs = version && version > 0 ? `?version=${version}` : '';
  const res = await hubFetch(`/api/artifacts/${encodeURIComponent(id)}/reference${qs}`);
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    markdown?: string;
    explicit?: boolean;
    tokens?: number;
    filename?: string;
  } | null;
  if (!res.ok || !body?.ok || typeof body.markdown !== 'string') {
    return { ok: false };
  }
  return {
    ok: true,
    markdown: body.markdown,
    explicit: body.explicit,
    tokens: body.tokens,
    filename: body.filename,
  };
}

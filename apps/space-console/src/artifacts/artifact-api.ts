import { appendViewerTokenToUrl, hubFetch } from '../lib/hub-auth';

const ARTIFACT_QUICKLOOK_PREFIX = 'artifact:';

export interface ArtifactVersionSummary {
  n: number;
  createdAt: number;
  agent?: string;
  label?: string;
  files: string[];
  capabilities?: Record<string, unknown>;
}

export interface ArtifactListItem {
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
  latestVersion: number;
  capabilities: string[];
  previewUrl: string | null;
  dbDocs: number;
  dbBytes: number;
  assetFiles: number;
  assetBytes: number;
  openComments: number;
  lanShared: boolean;
  lanUrl: string | null;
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
  dbStats: { docs: number; bytes: number };
  assets: { files: Array<{ id: string; mime: string; size: number }>; usage: { files: number; bytes: number } };
  lan: ArtifactLanShareState;
}

export interface ArtifactLanShareState {
  shared: boolean;
  port?: number;
  token?: string;
  primaryUrl: string | null;
  urls?: string[];
  qrSvg?: string | null;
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

export function getArtifactStandaloneUrl(artifactId: string): string {
  const url = `/?artifact=${encodeURIComponent(artifactId)}`;
  return appendViewerTokenToUrl(url);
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

export function isArtifactQuickLookPath(rawPath: string | null | undefined): boolean {
  return typeof rawPath === 'string' && rawPath.startsWith(ARTIFACT_QUICKLOOK_PREFIX);
}

export function parseArtifactQuickLookPath(rawPath: string | null | undefined): string | null {
  if (!isArtifactQuickLookPath(rawPath)) return null;
  const id = rawPath!.slice(ARTIFACT_QUICKLOOK_PREFIX.length).trim();
  return id || null;
}

export function makeArtifactQuickLookPath(artifactId: string): string {
  return `${ARTIFACT_QUICKLOOK_PREFIX}${artifactId}`;
}

export function getCurrentConsoleTheme(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'dark';
  const attr = document.documentElement.getAttribute('data-theme');
  if (attr === 'light' || attr === 'dark') return attr;
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches) {
    return 'light';
  }
  return 'dark';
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

export async function listArtifacts(query?: string): Promise<{
  artifacts: ArtifactListItem[];
}> {
  const qs = query?.trim() ? `?query=${encodeURIComponent(query.trim())}` : '';
  const res = await hubFetch(`/api/artifacts${qs}`);
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    artifacts?: ArtifactListItem[];
  } | null;
  if (!res.ok || !body?.ok) {
    return { artifacts: [] };
  }
  return {
    artifacts: Array.isArray(body.artifacts) ? body.artifacts : [],
  };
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

export async function deleteArtifactById(id: string): Promise<boolean> {
  const res = await hubFetch(`/api/artifacts/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  const body = (await res.json().catch(() => null)) as { ok?: boolean } | null;
  return Boolean(res.ok && body?.ok);
}

export async function duplicateArtifactById(id: string): Promise<{ ok: boolean; id?: string }> {
  const res = await hubFetch(`/api/artifacts/${encodeURIComponent(id)}/duplicate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    artifact?: { id: string };
  } | null;
  return body?.ok ? { ok: true, id: body.artifact?.id } : { ok: false };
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

import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { safeReadFileNoFollow, safeReadFileNoFollowAsync } from '../space-config.js';
import {
  atomicWriteNoFollowSync,
  resolveSafeArtifactDirAsync,
  resolveSafeArtifactDirSync,
} from './artifact-fs-guards.js';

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

interface PersistedCommentsFile {
  threads: ArtifactCommentThread[];
}

const MAX_THREADS = 200;
const MAX_MESSAGES_PER_THREAD = 50;
const MAX_COMMENT_TEXT_LEN = 4096;

function sanitizeText(raw: string, maxLen = MAX_COMMENT_TEXT_LEN): string {
  // Strip control characters except tab and newline, plus bidi overrides
  return raw
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
    .slice(0, maxLen);
}

function sanitizeAnchor(raw?: ArtifactCommentAnchor): ArtifactCommentAnchor | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: ArtifactCommentAnchor = {};
  if (typeof raw.selector === 'string' && raw.selector.trim()) {
    out.selector = sanitizeText(raw.selector, 240);
  }
  if (typeof raw.x === 'number' && Number.isFinite(raw.x)) out.x = Math.round(raw.x * 100) / 100;
  if (typeof raw.y === 'number' && Number.isFinite(raw.y)) out.y = Math.round(raw.y * 100) / 100;
  if (typeof raw.w === 'number' && Number.isFinite(raw.w) && raw.w > 0) out.w = Math.round(raw.w);
  if (typeof raw.h === 'number' && Number.isFinite(raw.h) && raw.h > 0) out.h = Math.round(raw.h);
  if (typeof raw.label === 'string' && raw.label.trim()) out.label = sanitizeText(raw.label, 100);
  if (typeof raw.quote === 'string' && raw.quote.trim()) out.quote = sanitizeText(raw.quote, 512);
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Manages element-anchored comment threads per artifact.
 * Strictly separates owner/agent threads (`comments.json`) from untrusted LAN guest threads
 * (`visitors.json`) so stranger input never enters autonomous agent prompts unreviewed.
 */
export class ArtifactCommentsManager {
  private readonly getArtifactDir: (id: string) => string | null;
  private readonly getArtifactDirAsync?: (id: string) => Promise<string | null>;

  constructor(
    getArtifactDir: (id: string) => string | null,
    getArtifactDirAsync?: (id: string) => Promise<string | null>,
  ) {
    this.getArtifactDir = getArtifactDir;
    this.getArtifactDirAsync = getArtifactDirAsync;
  }

  private resolveSafeDirSync(artifactId: string): string | null {
    return resolveSafeArtifactDirSync(this.getArtifactDir(artifactId));
  }

  private async resolveSafeDirAsync(artifactId: string): Promise<string | null> {
    const raw = this.getArtifactDirAsync
      ? await this.getArtifactDirAsync(artifactId)
      : this.getArtifactDir(artifactId);
    return resolveSafeArtifactDirAsync(raw);
  }

  private filePath(artifactId: string, visitor: boolean): string | null {
    const dir = this.resolveSafeDirSync(artifactId);
    if (!dir) return null;
    return join(dir, visitor ? 'visitors.json' : 'comments.json');
  }

  private readThreads(artifactId: string, visitor: boolean): ArtifactCommentThread[] {
    const fp = this.filePath(artifactId, visitor);
    if (!fp) return [];
    try {
      const { data } = safeReadFileNoFollow(fp);
      const parsed = JSON.parse(data.toString('utf8')) as Partial<PersistedCommentsFile>;
      return Array.isArray(parsed.threads) ? parsed.threads : [];
    } catch {
      return [];
    }
  }

  private async readThreadsAsync(
    artifactId: string,
    visitor: boolean,
  ): Promise<ArtifactCommentThread[]> {
    const dir = await this.resolveSafeDirAsync(artifactId);
    if (!dir) return [];
    const fp = join(dir, visitor ? 'visitors.json' : 'comments.json');
    try {
      const { data } = await safeReadFileNoFollowAsync(fp);
      const parsed = JSON.parse(data.toString('utf8')) as Partial<PersistedCommentsFile>;
      return Array.isArray(parsed.threads) ? parsed.threads : [];
    } catch {
      return [];
    }
  }

  private writeThreads(
    artifactId: string,
    visitor: boolean,
    threads: ArtifactCommentThread[],
  ): void {
    const dir = this.resolveSafeDirSync(artifactId);
    if (!dir) throw new Error('Artifact directory unavailable.');
    const filename = visitor ? 'visitors.json' : 'comments.json';
    const fp = join(dir, filename);
    const payload = Buffer.from(`${JSON.stringify({ threads }, null, 2)}\n`, 'utf8');
    atomicWriteNoFollowSync(dir, fp, payload, filename, 0o600);
  }

  /**
   * Lists owner/agent threads (and optionally merges LAN visitor threads for human UI display only).
   */
  list(
    artifactId: string,
    options?: { includeVisitors?: boolean; version?: number },
  ): ArtifactCommentThread[] {
    const own = this.readThreads(artifactId, false);
    const combined = options?.includeVisitors
      ? [...own, ...this.readThreads(artifactId, true).map((t) => ({ ...t, visitor: true }))]
      : own;
    const filtered =
      typeof options?.version === 'number' && options.version > 0
        ? combined.filter((t) => t.version === options.version)
        : combined;
    return filtered.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * Non-blocking counterpart to `list()` for async read handlers.
   */
  async listAsync(
    artifactId: string,
    options?: { includeVisitors?: boolean; version?: number },
  ): Promise<ArtifactCommentThread[]> {
    const own = await this.readThreadsAsync(artifactId, false);
    const combined = options?.includeVisitors
      ? [
          ...own,
          ...(await this.readThreadsAsync(artifactId, true)).map((t) => ({
            ...t,
            visitor: true,
          })),
        ]
      : own;
    const filtered =
      typeof options?.version === 'number' && options.version > 0
        ? combined.filter((t) => t.version === options.version)
        : combined;
    return filtered.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  create(
    artifactId: string,
    input: {
      version: number;
      author: 'owner' | 'agent' | 'visitor';
      authorName?: string;
      text: string;
      anchor?: ArtifactCommentAnchor;
    },
  ): ArtifactCommentThread {
    const cleanText = sanitizeText(input.text);
    if (!cleanText) throw new Error('Comment text must not be empty.');
    const isVisitor = input.author === 'visitor';
    const threads = this.readThreads(artifactId, isVisitor);
    if (threads.length >= MAX_THREADS) {
      throw new Error(`Maximum ${MAX_THREADS} comment threads reached.`);
    }
    const now = Date.now();
    const thread: ArtifactCommentThread = {
      id: `cmt_${randomBytes(6).toString('hex')}`,
      version: Math.max(1, Math.floor(input.version)),
      resolved: false,
      ...(isVisitor ? { visitor: true } : {}),
      ...(sanitizeAnchor(input.anchor) ? { anchor: sanitizeAnchor(input.anchor) } : {}),
      messages: [
        {
          id: `msg_${randomBytes(6).toString('hex')}`,
          author: input.author,
          ...(input.authorName?.trim()
            ? { authorName: sanitizeText(input.authorName, 40) }
            : {}),
          text: cleanText,
          at: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
    };
    this.writeThreads(artifactId, isVisitor, [thread, ...threads]);
    return thread;
  }

  reply(
    artifactId: string,
    threadId: string,
    input: { author: 'owner' | 'agent' | 'visitor'; authorName?: string; text: string },
  ): ArtifactCommentThread {
    const cleanText = sanitizeText(input.text);
    if (!cleanText) throw new Error('Reply text must not be empty.');

    for (const isVisitor of [false, true]) {
      const threads = this.readThreads(artifactId, isVisitor);
      const idx = threads.findIndex((t) => t.id === threadId);
      if (idx < 0) continue;
      if (isVisitor && input.author === 'agent') {
        throw new Error('Agents may not directly reply inside isolated visitor threads.');
      }
      const target = threads[idx]!;
      if (target.messages.length >= MAX_MESSAGES_PER_THREAD) {
        throw new Error('Thread reply limit reached.');
      }
      const now = Date.now();
      const updated: ArtifactCommentThread = {
        ...target,
        resolved: input.author === 'agent' ? target.resolved : false,
        updatedAt: now,
        messages: [
          ...target.messages,
          {
            id: `msg_${randomBytes(6).toString('hex')}`,
            author: input.author,
            ...(input.authorName?.trim()
              ? { authorName: sanitizeText(input.authorName, 40) }
              : {}),
            text: cleanText,
            at: now,
          },
        ],
      };
      threads[idx] = updated;
      this.writeThreads(artifactId, isVisitor, threads);
      return updated;
    }
    throw new Error(`Comment thread "${threadId}" not found.`);
  }

  setResolved(artifactId: string, threadId: string, resolved: boolean): ArtifactCommentThread {
    for (const isVisitor of [false, true]) {
      const threads = this.readThreads(artifactId, isVisitor);
      const idx = threads.findIndex((t) => t.id === threadId);
      if (idx < 0) continue;
      const updated: ArtifactCommentThread = {
        ...threads[idx]!,
        resolved,
        updatedAt: Date.now(),
      };
      threads[idx] = updated;
      this.writeThreads(artifactId, isVisitor, threads);
      return updated;
    }
    throw new Error(`Comment thread "${threadId}" not found.`);
  }

  deleteThread(artifactId: string, threadId: string): boolean {
    for (const isVisitor of [false, true]) {
      const threads = this.readThreads(artifactId, isVisitor);
      const next = threads.filter((t) => t.id !== threadId);
      if (next.length !== threads.length) {
        this.writeThreads(artifactId, isVisitor, next);
        return true;
      }
    }
    return false;
  }
}

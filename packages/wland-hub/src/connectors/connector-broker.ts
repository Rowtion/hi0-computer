import { createHash, randomBytes } from 'node:crypto';
import type { FxAgentHostTool } from '@hi0/managed-agent';
import { REDACTED_VALUE, redactSecretText, redactStructuredValue } from '../redaction.js';
import type {
  ConnectorApprovalPolicy,
  ConnectorId,
  HostConnectorVault,
} from './connector-vault.js';

export interface ConnectorToolSchema {
  type: 'object';
  properties: Record<string, Record<string, unknown>>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

export interface ConnectorToolExecutionContext {
  sessionId: string | null;
  signal?: AbortSignal;
}

export interface ConnectorToolDefinition {
  name: string;
  connector: ConnectorId;
  title: string;
  description: string;
  keywords: readonly string[];
  writes: boolean;
  idempotent: boolean;
  alwaysRequireApproval?: boolean;
  defaultApprovalPolicy?: 'auto' | 'needs_approval';
  validateBeforeApproval?: (args: Record<string, unknown>) => void;
  shouldRequireApproval?: (
    args: Record<string, unknown>,
    policy: ConnectorApprovalPolicy,
    ctx?: { sessionId?: string | null },
  ) => boolean;
  summarizeCall?: (args: Record<string, unknown>) => string;
  inputSchema: ConnectorToolSchema;
  execute: (
    args: Record<string, unknown>,
    ctx: ConnectorToolExecutionContext,
  ) => Promise<unknown>;
}

export interface ConnectorToolSearchHit {
  name: string;
  connector: ConnectorId;
  title: string;
  description: string;
  writes: boolean;
  requiresApproval: boolean;
  connectorConnected: boolean;
  score: number;
  inputSchema: ConnectorToolSchema;
}

export type ConnectorApprovalStatus =
  | 'pending'
  | 'approved'
  | 'consumed'
  | 'denied'
  | 'invalidated';

export interface ConnectorApprovalItem {
  id: string;
  connector: ConnectorId;
  tool: string;
  summary: string;
  args: Record<string, unknown>;
  argsPreview: string;
  argHash: string;
  sessionId: string | null;
  status: ConnectorApprovalStatus;
  createdAt: number;
  decidedAt: number | null;
  consumedAt: number | null;
  reason?: string;
}

export type ConnectorCallOutcome =
  | {
      ok: true;
      status: 'executed';
      tool: string;
      connector: ConnectorId;
      result: unknown;
      approvalId?: string;
    }
  | {
      ok: false;
      status: 'approval_required';
      code: 'APPROVAL_REQUIRED';
      tool: string;
      connector: ConnectorId;
      error: string;
      approval: ConnectorApprovalItem;
    }
  | {
      ok: false;
      status: 'denied';
      code: 'APPROVAL_DENIED';
      tool: string;
      connector: ConnectorId;
      error: string;
      approval: ConnectorApprovalItem;
    }
  | {
      ok: false;
      status: 'error';
      code: string;
      tool: string;
      connector?: ConnectorId;
      error: string;
      statusCode?: number;
    };

const MAX_LEDGER_ITEMS = 200;
const BM25_K1 = 1.5;
const BM25_B = 0.75;

const STEM_ALIASES: Readonly<Record<string, string>> = {
  prs: 'pr',
  pulls: 'pull',
  requests: 'request',
  issues: 'issue',
  comments: 'comment',
  commenting: 'comment',
  commented: 'comment',
  branches: 'branch',
  merging: 'merge',
  merged: 'merge',
  merges: 'merge',
  pushing: 'push',
  pushed: 'push',
  pushes: 'push',
  channels: 'channel',
  messages: 'message',
  messaging: 'message',
  threads: 'thread',
  replies: 'reply',
  replying: 'reply',
  repositories: 'repo',
  repository: 'repo',
  repos: 'repo',
  notifications: 'notification',
  photos: 'photo',
  images: 'image',
  charts: 'chart',
  screenshots: 'screenshot',
  chats: 'chat',
  bots: 'bot',
};

/**
 * Deterministic canonical JSON serializer with lexicographically sorted object keys.
 * Ensures semantically identical JSON argument payloads hash identically while any
 * single-character or single-field mutation changes the SHA-256 digest.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(String(value));
}

/**
 * Computes `sha256(connector + ':' + tool + ':' + canonicalJson(args))`.
 */
export function computeConnectorApprovalHash(
  connector: string,
  tool: string,
  args: Record<string, unknown>,
): string {
  const payload = `${connector}:${tool}:${canonicalJson(args)}`;
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

const SENSITIVE_ARG_KEY_RE = /secret|token|password|pem|private[_-]?key/i;

export function tokenizeForBm25(raw: string): string[] {
  if (!raw) return [];
  // Split camelCase and snake_case boundaries before lowercasing
  const expanded = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-./:]+/g, ' ')
    .toLowerCase();

  const tokens: string[] = [];
  const latinMatches = expanded.match(/[a-z0-9]+/g);
  if (latinMatches) {
    for (const word of latinMatches) {
      const normalized = STEM_ALIASES[word] ?? word;
      if (normalized.length > 0) {
        tokens.push(normalized);
      }
    }
  }

  // CJK unigrams + bigrams so Chinese queries ("合并", "频道", "线程") score cleanly
  const cjkRuns = expanded.match(/[\u4e00-\u9fff]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      const chars = Array.from(run);
      for (let i = 0; i < chars.length; i += 1) {
        tokens.push(chars[i]!);
        if (i + 1 < chars.length) {
          tokens.push(`${chars[i]!}${chars[i + 1]!}`);
        }
      }
    }
  }

  return tokens;
}

interface PendingWaiter {
  resolve: (decision: { approved: boolean; item: ConnectorApprovalItem }) => void;
  cleanupAbort?: () => void;
}

/**
 * NOCA-Style Host-Side Argument-Hash Approval Ledger.
 *
 * High-risk mutations bind human approval strictly to `sha256(connector + ':' + tool + ':' + canonicalJson(args))`.
 * Mutating even a single argument produces a different SHA-256 hash and invalidates any unconsumed approval
 * for `(sessionScope, connector, tool)`.
 */
export class ConnectorApprovalLedger {
  private readonly items = new Map<string, ConnectorApprovalItem>();
  private readonly waiters = new Map<string, Set<PendingWaiter>>();
  private readonly listeners = new Set<(items: ConnectorApprovalItem[]) => void>();

  private cloneItem(item: ConnectorApprovalItem): ConnectorApprovalItem {
    return {
      ...item,
      args: { ...item.args },
    };
  }

  private emitChange(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.list();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private trimOldItems(): void {
    if (this.items.size <= MAX_LEDGER_ITEMS) return;
    for (const [id, item] of this.items.entries()) {
      if (this.items.size <= MAX_LEDGER_ITEMS) break;
      if (item.status !== 'pending') {
        this.items.delete(id);
      }
    }
  }

  subscribe(listener: (items: ConnectorApprovalItem[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  list(filter?: { status?: ConnectorApprovalStatus | 'all' }): ConnectorApprovalItem[] {
    const out: ConnectorApprovalItem[] = [];
    for (const item of this.items.values()) {
      if (filter?.status && filter.status !== 'all' && item.status !== filter.status) {
        continue;
      }
      out.push(this.cloneItem(item));
    }
    out.sort((a, b) => b.createdAt - a.createdAt);
    return out;
  }

  getPendingCount(): number {
    let count = 0;
    for (const item of this.items.values()) {
      if (item.status === 'pending') count += 1;
    }
    return count;
  }

  get(id: string): ConnectorApprovalItem | null {
    const found = this.items.get(id);
    return found ? this.cloneItem(found) : null;
  }

  /**
   * Checks for an exact-hash unconsumed `'approved'` grant, invalidating any mismatched-argument
   * unconsumed grant for the same `(sessionScope, connector, tool)`. If not yet approved, records
   * a `'pending'` item for the `"Needs You"` tray.
   */
  checkOrRequestApproval(input: {
    connector: ConnectorId;
    tool: string;
    args: Record<string, unknown>;
    summary: string;
    sessionId: string | null;
  }):
    | { status: 'approved'; item: ConnectorApprovalItem }
    | { status: 'pending'; item: ConnectorApprovalItem } {
    const argHash = computeConnectorApprovalHash(input.connector, input.tool, input.args);
    const scopeSession = input.sessionId ?? null;
    let changed = false;

    // 1. Invalidate any unconsumed approved/pending item for the same (sessionId, connector, tool) whose argHash differs!
    for (const existing of this.items.values()) {
      if (
        existing.connector === input.connector &&
        existing.tool === input.tool &&
        existing.sessionId === scopeSession &&
        existing.argHash !== argHash &&
        (existing.status === 'approved' || existing.status === 'pending')
      ) {
        existing.status = 'invalidated';
        existing.decidedAt = Date.now();
        existing.reason = 'Arguments mutated; prior approval invalidated.';
        changed = true;
        const staleWaiters = this.waiters.get(existing.id);
        if (staleWaiters) {
          this.waiters.delete(existing.id);
          for (const w of staleWaiters) {
            w.cleanupAbort?.();
            w.resolve({ approved: false, item: this.cloneItem(existing) });
          }
        }
      }
    }

    // 2. Consume an exact-hash approved grant if present
    for (const existing of this.items.values()) {
      if (
        existing.connector === input.connector &&
        existing.tool === input.tool &&
        existing.argHash === argHash &&
        existing.status === 'approved' &&
        (existing.sessionId === scopeSession || existing.sessionId === null || scopeSession === null)
      ) {
        existing.status = 'consumed';
        existing.consumedAt = Date.now();
        this.emitChange();
        return { status: 'approved', item: this.cloneItem(existing) };
      }
    }

    // 3. Reuse existing pending item with identical argHash & session scope if already queued
    for (const existing of this.items.values()) {
      if (
        existing.connector === input.connector &&
        existing.tool === input.tool &&
        existing.argHash === argHash &&
        existing.sessionId === scopeSession &&
        existing.status === 'pending'
      ) {
        if (changed) this.emitChange();
        return { status: 'pending', item: this.cloneItem(existing) };
      }
    }

    // 4. Create new pending approval item
    const id = `cappr_${randomBytes(8).toString('hex')}`;
    const preview = redactStructuredValue(input.args, {
      maxDepth: 4,
      depthExceededValue: '[truncated]',
      maxArrayLength: 12,
      maxObjectKeys: 20,
      maxStringLength: 240,
      sensitiveKeyPattern: SENSITIVE_ARG_KEY_RE,
      sensitiveKeyPlaceholder: REDACTED_VALUE,
      omitUndefinedObjectValues: true,
      stringifyUnknownPrimitives: true,
    });
    const safeArgsObj =
      preview && typeof preview === 'object' && !Array.isArray(preview)
        ? (preview as Record<string, unknown>)
        : {};
    const rawPreviewStr = JSON.stringify(safeArgsObj);
    const argsPreview =
      rawPreviewStr.length > 160 ? `${rawPreviewStr.slice(0, 157)}...` : rawPreviewStr;
    const created: ConnectorApprovalItem = {
      id,
      connector: input.connector,
      tool: input.tool,
      summary: redactSecretText(input.summary),
      args: safeArgsObj,
      argsPreview,
      argHash,
      sessionId: scopeSession,
      status: 'pending',
      createdAt: Date.now(),
      decidedAt: null,
      consumedAt: null,
    };
    this.items.set(id, created);
    this.trimOldItems();
    this.emitChange();
    return { status: 'pending', item: this.cloneItem(created) };
  }

  waitForDecision(
    approvalId: string,
    signal?: AbortSignal,
  ): Promise<{ approved: boolean; item: ConnectorApprovalItem }> {
    const existing = this.items.get(approvalId);
    if (!existing) {
      return Promise.reject(new Error(`Approval item not found: ${approvalId}`));
    }
    if (existing.status === 'approved') {
      existing.status = 'consumed';
      existing.consumedAt = Date.now();
      this.emitChange();
      return Promise.resolve({ approved: true, item: this.cloneItem(existing) });
    }
    if (existing.status !== 'pending') {
      return Promise.resolve({ approved: false, item: this.cloneItem(existing) });
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    }

    return new Promise((resolve, reject) => {
      let set = this.waiters.get(approvalId);
      if (!set) {
        set = new Set();
        this.waiters.set(approvalId, set);
      }
      const waiter: PendingWaiter = {
        resolve,
      };
      if (signal) {
        const onAbort = () => {
          set?.delete(waiter);
          if (set && set.size === 0) {
            this.waiters.delete(approvalId);
          }
          reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }
      set.add(waiter);
    });
  }

  decide(
    id: string,
    decision: 'approve' | 'deny',
    reason?: string,
  ): ConnectorApprovalItem {
    const item = this.items.get(id);
    if (!item) {
      const err = new Error(`Connector approval not found: ${id}`) as Error & {
        statusCode?: number;
        code?: string;
      };
      err.statusCode = 404;
      err.code = 'APPROVAL_NOT_FOUND';
      throw err;
    }
    if (item.status !== 'pending') {
      const err = new Error(
        `Connector approval ${id} is already in state "${item.status}".`,
      ) as Error & { statusCode?: number; code?: string };
      err.statusCode = 409;
      err.code = 'APPROVAL_NOT_PENDING';
      throw err;
    }

    const now = Date.now();
    const attachedWaiters = this.waiters.get(id);
    const hasLiveWaiter = Boolean(attachedWaiters && attachedWaiters.size > 0);

    if (decision === 'approve') {
      item.status = hasLiveWaiter ? 'consumed' : 'approved';
      item.decidedAt = now;
      if (hasLiveWaiter) {
        item.consumedAt = now;
      }
    } else {
      item.status = 'denied';
      item.decidedAt = now;
    }
    if (reason && reason.trim()) {
      item.reason = redactSecretText(reason.trim());
    }

    if (attachedWaiters) {
      this.waiters.delete(id);
      const cloned = this.cloneItem(item);
      for (const w of attachedWaiters) {
        w.cleanupAbort?.();
        w.resolve({ approved: decision === 'approve', item: cloned });
      }
    }

    this.emitChange();
    return this.cloneItem(item);
  }

  close(): void {
    for (const [id, set] of this.waiters.entries()) {
      const item = this.items.get(id);
      if (item && item.status === 'pending') {
        item.status = 'denied';
        item.decidedAt = Date.now();
        item.reason = 'Connector broker closed.';
      }
      for (const w of set) {
        w.cleanupAbort?.();
        if (item) {
          w.resolve({ approved: false, item: this.cloneItem(item) });
        }
      }
    }
    this.waiters.clear();
    this.listeners.clear();
  }
}

interface IndexedBm25Doc {
  tool: ConnectorToolDefinition;
  tf: Map<string, number>;
  length: number;
}

/**
 * NOCA-Style Local BM25 Lazy Tool Broker + SHA-256 Argument-Hash Approval Gatekeeper.
 */
export class ConnectorBroker {
  private readonly vault: HostConnectorVault;
  readonly approvals: ConnectorApprovalLedger;
  private readonly tools = new Map<string, ConnectorToolDefinition>();
  private bm25Cache: {
    docs: IndexedBm25Doc[];
    df: Map<string, number>;
    avgDocLen: number;
  } | null = null;

  constructor(options: {
    vault: HostConnectorVault;
    approvals?: ConnectorApprovalLedger;
  }) {
    this.vault = options.vault;
    this.approvals = options.approvals ?? new ConnectorApprovalLedger();
  }

  registerTool(tool: ConnectorToolDefinition): void {
    this.tools.set(tool.name, tool);
    this.bm25Cache = null;
  }

  registerTools(list: readonly ConnectorToolDefinition[]): void {
    for (const t of list) {
      this.tools.set(t.name, t);
    }
    this.bm25Cache = null;
  }

  unregisterToolsForConnector(connector: ConnectorId): number {
    let removed = 0;
    for (const [name, tool] of this.tools.entries()) {
      if (tool.connector === connector) {
        this.tools.delete(name);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.bm25Cache = null;
    }
    return removed;
  }

  listRegisteredTools(): ConnectorToolDefinition[] {
    return Array.from(this.tools.values());
  }

  private ensureBm25Index(): {
    docs: IndexedBm25Doc[];
    df: Map<string, number>;
    avgDocLen: number;
  } {
    if (this.bm25Cache) return this.bm25Cache;
    const docs: IndexedBm25Doc[] = [];
    const df = new Map<string, number>();
    let totalLen = 0;

    for (const tool of this.tools.values()) {
      const weightedTokens: string[] = [];
      const nameTokens = tokenizeForBm25(`${tool.name} ${tool.title}`);
      const kwTokens = tokenizeForBm25(`${tool.connector} ${tool.keywords.join(' ')}`);
      const schemaText = Object.entries(tool.inputSchema.properties)
        .map(([propName, spec]) => `${propName} ${typeof spec.description === 'string' ? spec.description : ''}`)
        .join(' ');
      const bodyTokens = tokenizeForBm25(`${tool.description} ${schemaText}`);

      // Field boosting: 3x name/title, 2x connector/keywords, 1x description/schema
      for (let i = 0; i < 3; i += 1) weightedTokens.push(...nameTokens);
      for (let i = 0; i < 2; i += 1) weightedTokens.push(...kwTokens);
      weightedTokens.push(...bodyTokens);

      const tf = new Map<string, number>();
      for (const tok of weightedTokens) {
        tf.set(tok, (tf.get(tok) ?? 0) + 1);
      }
      for (const uniqueTok of tf.keys()) {
        df.set(uniqueTok, (df.get(uniqueTok) ?? 0) + 1);
      }
      const docLen = Math.max(1, weightedTokens.length);
      totalLen += docLen;
      docs.push({ tool, tf, length: docLen });
    }

    const avgDocLen = docs.length > 0 ? totalLen / docs.length : 1;
    this.bm25Cache = { docs, df, avgDocLen };
    return this.bm25Cache;
  }

  private isConnectorConnected(connector: ConnectorId): boolean {
    const snap = this.vault.getPublicSnapshot();
    if (connector === 'github') return snap.github.connected;
    if (connector === 'telegram') return snap.telegram.connected;
    if (connector === 'slack') return snap.slack.connected;
    if (connector.startsWith('mcp:')) {
      const serverId = connector.slice(4);
      const server = snap.mcpServers.find((s) => s.id === serverId);
      return Boolean(server?.connected);
    }
    return false;
  }

  doesToolRequireApproval(
    tool: ConnectorToolDefinition,
    args: Record<string, unknown> = {},
    ctx?: { sessionId?: string | null },
  ): boolean {
    const policy = this.vault.getApprovalPolicy();
    if (tool.alwaysRequireApproval) return true;
    if (tool.writes && policy.requireApprovalForAllWrites) return true;
    if (tool.name === 'github_merge_pr') return policy.requireApprovalForMergePr;
    if (tool.name === 'github_push_branch') {
      return args.force === true || policy.requireApprovalForPushBranch;
    }
    if (tool.name === 'slack_post_uninvited_channel') {
      return policy.requireApprovalForUninvitedChannel;
    }
    if (tool.shouldRequireApproval) {
      return tool.shouldRequireApproval(args, policy, ctx);
    }
    if (tool.defaultApprovalPolicy === 'needs_approval') {
      return true;
    }
    return false;
  }

  /**
   * Pure TypeScript local Okapi BM25 lexical tool search (zero LLM calls, zero external dependencies).
   */
  searchConnectorTools(query: string, limit = 8): ConnectorToolSearchHit[] {
    const clampedLimit = Math.max(1, Math.min(50, Math.floor(limit || 8)));
    const trimmed = query.trim();
    const { docs, df, avgDocLen } = this.ensureBm25Index();
    const totalDocs = docs.length;
    if (totalDocs === 0) return [];

    if (!trimmed || trimmed === '*') {
      return docs.slice(0, clampedLimit).map(({ tool }) => ({
        name: tool.name,
        connector: tool.connector,
        title: tool.title,
        description: tool.description,
        writes: tool.writes,
        requiresApproval: this.doesToolRequireApproval(tool),
        connectorConnected: this.isConnectorConnected(tool.connector),
        score: 1,
        inputSchema: tool.inputSchema,
      }));
    }

    const queryTokens = Array.from(new Set(tokenizeForBm25(trimmed)));
    if (queryTokens.length === 0) return [];

    const scored: Array<{ tool: ConnectorToolDefinition; score: number }> = [];
    for (const doc of docs) {
      let score = 0;
      for (const qTok of queryTokens) {
        const termFreq = doc.tf.get(qTok) ?? 0;
        if (termFreq <= 0) continue;
        const docFreq = df.get(qTok) ?? 0;
        const idf = Math.log(1 + (totalDocs - docFreq + 0.5) / (docFreq + 0.5));
        const normDenom =
          termFreq + BM25_K1 * (1 - BM25_B + BM25_B * (doc.length / avgDocLen));
        score += idf * ((termFreq * (BM25_K1 + 1)) / normDenom);
      }
      // Substring bonus for exact tool-name prefix/fragment matches
      if (doc.tool.name.includes(trimmed.toLowerCase())) {
        score += 2.5;
      }
      if (score > 0) {
        scored.push({ tool: doc.tool, score: Number(score.toFixed(4)) });
      }
    }

    scored.sort((a, b) =>
      b.score !== a.score ? b.score - a.score : a.tool.name.localeCompare(b.tool.name),
    );

    return scored.slice(0, clampedLimit).map(({ tool, score }) => ({
      name: tool.name,
      connector: tool.connector,
      title: tool.title,
      description: tool.description,
      writes: tool.writes,
      requiresApproval: this.doesToolRequireApproval(tool),
      connectorConnected: this.isConnectorConnected(tool.connector),
      score,
      inputSchema: tool.inputSchema,
    }));
  }

  /**
   * Compact <= 600 char connector catalog summary for system prompts / tool descriptions.
   */
  getCompactConnectorSummary(): string {
    const snap = this.vault.getPublicSnapshot();
    const ghState = snap.github.connected
      ? `connected as ${snap.github.identityLabel} (${snap.github.allowedRepos.length} allowlisted repos)`
      : 'not connected';
    const slackState = snap.slack.connected
      ? `connected as ${snap.slack.identityLabel}${snap.slack.socketConnected ? ' [Socket Mode live]' : ''}`
      : 'not connected';
    const tgState = snap.telegram.connected
      ? `connected as ${snap.telegram.identityLabel}${snap.telegram.pollingActive ? ' [Long-Polling live]' : ''} (${snap.telegram.allowedChatIds.length} allowlisted chats)`
      : 'not connected';
    const connectedMcp = snap.mcpServers.filter((s) => s.connected);
    const mcpPart =
      connectedMcp.length > 0
        ? `; External MCP (${connectedMcp.map((s) => `${s.name}:${s.toolCount}`).join(', ').slice(0, 140)})`
        : '';
    return `GitHub [bot] (${ghState}); Slack @Hi0 (${slackState}); Telegram (${tgState})${mcpPart}. Use connector_search_tools(query) to load exact schemas on demand.`;
  }

  async callTool(input: {
    tool: string;
    args?: Record<string, unknown>;
    sessionId?: string | null;
    signal?: AbortSignal;
    waitForDecision?: boolean;
  }): Promise<ConnectorCallOutcome> {
    const toolName = input.tool.trim();
    const toolDef = this.tools.get(toolName);
    if (!toolDef) {
      return {
        ok: false,
        status: 'error',
        code: 'UNKNOWN_CONNECTOR_TOOL',
        tool: toolName,
        error: `Unknown connector tool "${toolName}". Call connector_search_tools first to discover valid tool names.`,
        statusCode: 404,
      };
    }

    const args =
      input.args && typeof input.args === 'object' && !Array.isArray(input.args)
        ? input.args
        : {};
    const sessionId = input.sessionId ?? null;

    if (toolDef.validateBeforeApproval) {
      try {
        toolDef.validateBeforeApproval(args);
      } catch (err) {
        const typed = err as { code?: string; statusCode?: number; message?: string };
        const rawMessage = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          status: 'error',
          code: typeof typed?.code === 'string' ? typed.code : 'CONNECTOR_VALIDATION_ERROR',
          tool: toolDef.name,
          connector: toolDef.connector,
          error: redactSecretText(rawMessage),
          ...(typeof typed?.statusCode === 'number' ? { statusCode: typed.statusCode } : {}),
        };
      }
    }

    let approvedItemId: string | undefined;
    if (this.doesToolRequireApproval(toolDef, args, { sessionId })) {
      const summary =
        toolDef.summarizeCall?.(args) ??
        `${toolDef.connector}:${toolDef.name}(${Object.keys(args).join(', ')})`;
      const check = this.approvals.checkOrRequestApproval({
        connector: toolDef.connector,
        tool: toolDef.name,
        args,
        summary,
        sessionId,
      });

      if (check.status === 'approved') {
        approvedItemId = check.item.id;
      } else if (input.waitForDecision) {
        const decision = await this.approvals.waitForDecision(check.item.id, input.signal);
        if (!decision.approved) {
          return {
            ok: false,
            status: 'denied',
            code: 'APPROVAL_DENIED',
            tool: toolDef.name,
            connector: toolDef.connector,
            error: `Human denied approval for ${toolDef.name} (${decision.item.id}).`,
            approval: decision.item,
          };
        }
        approvedItemId = decision.item.id;
      } else {
        return {
          ok: false,
          status: 'approval_required',
          code: 'APPROVAL_REQUIRED',
          tool: toolDef.name,
          connector: toolDef.connector,
          error: `Action "${toolDef.name}" requires human approval in the "Needs You" tray (approvalId=${check.item.id}, argHash=${check.item.argHash.slice(0, 12)}).`,
          approval: check.item,
        };
      }
    }

    try {
      const rawResult = await toolDef.execute(args, {
        sessionId,
        signal: input.signal,
      });
      return {
        ok: true,
        status: 'executed',
        tool: toolDef.name,
        connector: toolDef.connector,
        result: rawResult,
        ...(approvedItemId ? { approvalId: approvedItemId } : {}),
      };
    } catch (err) {
      const typed = err as { code?: string; statusCode?: number; message?: string };
      const rawMessage = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        status: 'error',
        code: typeof typed?.code === 'string' ? typed.code : 'CONNECTOR_EXECUTION_ERROR',
        tool: toolDef.name,
        connector: toolDef.connector,
        error: redactSecretText(rawMessage),
        ...(typeof typed?.statusCode === 'number' ? { statusCode: typed.statusCode } : {}),
      };
    }
  }

  close(): void {
    this.approvals.close();
  }
}

/**
 * Builds the 2 NOCA-style lazy connector tools (`connector_search_tools` & `connector_call`)
 * for `ManagedAgentHost` so full schemas are only loaded into context on demand.
 */
export function createConnectorAgentTools(broker: ConnectorBroker): FxAgentHostTool[] {
  const searchTool: FxAgentHostTool<Record<string, unknown>> = {
    name: 'connector_search_tools',
    description:
      'Search local Agent-Identity Connectors (GitHub <slug>[bot], Slack @Hi0, Telegram Bot) and connected external MCP servers using zero-cost local BM25 lexical ranking to load exact tool schemas before calling connector_call.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Keywords describing the external action (e.g. "create github pull request", "comment issue", "reply slack thread", or "*" to list all).',
        },
        limit: {
          type: 'number',
          description: 'Maximum matching tools to return (1-20, default 6).',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    idempotent: true,
    writes: false,
    execute: async (rawInput) => {
      const input =
        rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
      const query = typeof input.query === 'string' ? input.query : '*';
      const limit = typeof input.limit === 'number' ? input.limit : 6;
      const hits = broker.searchConnectorTools(query, limit);
      return JSON.stringify({
        ok: true,
        summary: broker.getCompactConnectorSummary(),
        tools: hits,
      });
    },
  };

  const callTool: FxAgentHostTool<Record<string, unknown>> = {
    name: 'connector_call',
    description:
      'Execute an Agent-Identity Connector action discovered via connector_search_tools on the host (zero secrets enter container; high-risk mutations enforce SHA-256 argument-hash approval in Needs You).',
    inputSchema: {
      type: 'object',
      properties: {
        tool: {
          type: 'string',
          description: 'Exact connector tool name returned by connector_search_tools.',
        },
        args: {
          type: 'object',
          description: 'Arguments matching the discovered tool inputSchema.',
        },
        waitForApproval: {
          type: 'boolean',
          description:
            'When true (default for interactive sessions), pause until the human approves or denies in the Needs You tray.',
        },
      },
      required: ['tool'],
      additionalProperties: false,
    },
    idempotent: false,
    writes: true,
    execute: async (rawInput, context) => {
      const input =
        rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
      const tool = typeof input.tool === 'string' ? input.tool : '';
      const args =
        input.args && typeof input.args === 'object' && !Array.isArray(input.args)
          ? (input.args as Record<string, unknown>)
          : {};
      const waitForDecision = input.waitForApproval !== false;
      const outcome = await broker.callTool({
        tool,
        args,
        sessionId: context.sessionId,
        signal: context.signal,
        waitForDecision,
      });
      const serialized = redactSecretText(JSON.stringify(outcome));
      return {
        type: 'libfx.tool-result',
        text: serialized,
        images: [],
        isError: !outcome.ok,
      };
    },
  };

  return [searchTool, callTool];
}

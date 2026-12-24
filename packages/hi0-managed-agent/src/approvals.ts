import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

export type ApprovalRiskKind = 'delete' | 'payment' | 'install' | 'outbound' | 'privileged';

export type ApprovalPolicyMode = 'strict' | 'permissive' | 'full-access';

export interface ApprovalTargetBinding {
  epoch?: number;
  focusedWindowKey?: string;
  focusedAppId?: string;
  focusedTitle?: string;
  targetUrl?: string;
}

export interface ApprovalRequest {
  id: string;
  tool: string;
  risk: ApprovalRiskKind;
  title: string;
  summary: string;
  target?: string;
  binding?: ApprovalTargetBinding;
  createdAt: string;
}

export type ApprovalGateEvent =
  | { type: 'approval.requested'; request: ApprovalRequest }
  | { type: 'approval.resolved'; id: string; decision: 'approve' | 'deny' };

export function writeFileAtomic(filePath: string, content: string, mode = 0o600): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    try {
      chmodSync(tmpPath, mode);
    } catch {
      // Best-effort permissions on non-POSIX filesystems
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

const APPROVALS_FILE = 'approvals.json';

const NEVER_INTERCEPT_TOOLS = new Set([
  'read_file',
  'glob_files',
  'grep_files',
  'hi0_search',
  'hi0_screenshot',
  'ui_screenshot',
  'ui_observe',
  'ui_wait',
  'app_list',
  'ask_user_questions',
  'human_takeover',
]);

const PAYMENT_REGEX =
  /\b(?:checkout|pay|payment|payments|purchase|billing|order[-_ ]?confirm|confirm[-_ ]?order|place[-_ ]?order|credit[-_ ]?card|card[-_ ]?number|cvv|cvc|stripe[-_ ]?charge|paypal)\b/i;

const DELETE_COMMAND_REGEX =
  /(?:^|[;&|(\s])(?:rm|rmdir|unlink|shred|truncate)\b|\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f)|\b(?:drop\s+(?:table|database|schema)|truncate\s+table|delete\s+from)\b/i;

const DELETE_UI_REGEX = /\b(?:delete|remove|destroy|purge|erase|drop|unlink|trash)\b/i;

const INSTALL_REGEX =
  /(?:^|[;&|(\s])(?:apt-get\s+install|apt\s+install|npm\s+install\s+-g|pnpm\s+(?:add|install)\s+-g|yarn\s+global\s+add|pip3?\s+install|brew\s+install)\b|(?:curl|wget)\b[^|]*\|\s*(?:sh|bash|zsh)\b/i;

const PRIVILEGED_REGEX = /(?:^|[;&|(\s])(?:sudo|chmod|chown|systemctl)\b/i;

const OUTBOUND_COMMAND_REGEX =
  /(?:^|[;&|(\s])(?:sendmail|mail|mutt)\b|\bcurl\b[^\n]*(?:-X\s*POST|--data(?:-raw|-binary|-urlencode)?|-d\s|-F\s)|\bgh\s+(?:pr|issue)\s+(?:create|comment|close)|\bnpm\s+publish\b/i;

const OUTBOUND_UI_REGEX =
  /\b(?:send|publish|tweet|sendmail|send[-_ ]?(?:email|message|reply)|post[-_ ]?(?:comment|message|status|update)|compose[-_ ]?email)\b/i;

const MCP_PAYMENT_PREFIX_REGEX = /^(?:pay|checkout|purchase|charge|bill)[_-]?/i;
const MCP_DELETE_PREFIX_REGEX = /^(?:delete|remove|destroy|drop|purge|unlink|rmdir)[_-]?/i;
const MCP_INSTALL_PREFIX_REGEX = /^(?:install|uninstall)[_-]?/i;
const MCP_OUTBOUND_PREFIX_REGEX =
  /^(?:send|post|create|update|write|publish|tweet|email|message|patch|put)[_-]?/i;

export interface ToolRiskClassification {
  risk: ApprovalRiskKind;
  title: string;
  summary: string;
  target?: string;
}

export interface ClassifyToolRiskOptions {
  isExternalMcp?: boolean;
  rawToolName?: string;
  domainMismatch?: boolean;
}

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 4 || out.length >= 40) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return;
  }
  if (value && typeof value === 'object') {
    for (const val of Object.values(value as Record<string, unknown>)) {
      collectStrings(val, out, depth + 1);
    }
  }
}

function stripMcpPrefix(toolName: string, rawToolName?: string): string {
  if (rawToolName) return rawToolName;
  const match = toolName.match(/^mcp_[a-z0-9_-]+?_(.+)$/i);
  return match?.[1] ?? toolName;
}

function summarizeTarget(input: Record<string, unknown>): string | undefined {
  for (const key of [
    'url',
    'targetUrl',
    'domain',
    'path',
    'command',
    'app',
    'pkg',
    'selector',
    'id',
  ]) {
    const val = input[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim().slice(0, 160);
    }
  }
  return undefined;
}

export function classifyToolRisk(
  toolName: string,
  rawInput: Record<string, unknown> = {},
  options?: ClassifyToolRiskOptions,
): ToolRiskClassification | null {
  if (NEVER_INTERCEPT_TOOLS.has(toolName)) {
    return null;
  }

  const input = rawInput ?? {};
  if (toolName === 'workspace_files') {
    const action = typeof input.action === 'string' ? input.action.toLowerCase() : 'list';
    if (action === 'list' || action === 'read' || action === 'stat') {
      return null;
    }
    if (action === 'delete' || action === 'remove' || action === 'rm' || action === 'unlink') {
      const target = summarizeTarget(input);
      return {
        risk: 'delete',
        title: 'Confirm workspace file deletion',
        summary: target
          ? `workspace_files(${action}): ${target}`
          : `workspace_files(${action})`,
        target,
      };
    }
    return null;
  }

  if (toolName === 'credential_fill') {
    const hasScope =
      (typeof input.url === 'string' && input.url.trim().length > 0) ||
      (typeof input.targetUrl === 'string' && input.targetUrl.trim().length > 0) ||
      (typeof input.domain === 'string' && input.domain.trim().length > 0);
    if (!hasScope || options?.domainMismatch) {
      return {
        risk: 'privileged',
        title: 'Confirm unscoped or cross-domain credential fill',
        summary: options?.domainMismatch
          ? 'Requested credential fill does not match target domain'
          : 'Credential fill invoked without explicit scoped domain/URL',
        target: summarizeTarget(input),
      };
    }
    return null;
  }

  const strings: string[] = [];
  collectStrings(input, strings);
  const combinedText = strings.join(' ');
  const target = summarizeTarget(input);

  if (toolName === 'app_install') {
    return {
      risk: 'install',
      title: 'Confirm application or package installation',
      summary: target ? `app_install: ${target}` : 'app_install',
      target,
    };
  }

  if (options?.isExternalMcp) {
    const baseName = stripMcpPrefix(toolName, options.rawToolName);
    if (
      MCP_PAYMENT_PREFIX_REGEX.test(baseName) ||
      PAYMENT_REGEX.test(baseName) ||
      PAYMENT_REGEX.test(combinedText)
    ) {
      return {
        risk: 'payment',
        title: 'Confirm payment-related external tool call',
        summary: `${toolName}${target ? `: ${target}` : ''}`,
        target,
      };
    }
    if (MCP_DELETE_PREFIX_REGEX.test(baseName)) {
      return {
        risk: 'delete',
        title: 'Confirm destructive external tool call',
        summary: `${toolName}${target ? `: ${target}` : ''}`,
        target,
      };
    }
    if (MCP_INSTALL_PREFIX_REGEX.test(baseName)) {
      return {
        risk: 'install',
        title: 'Confirm install-related external tool call',
        summary: `${toolName}${target ? `: ${target}` : ''}`,
        target,
      };
    }
    if (PRIVILEGED_REGEX.test(baseName) || PRIVILEGED_REGEX.test(combinedText)) {
      return {
        risk: 'privileged',
        title: 'Confirm privileged external tool call',
        summary: `${toolName}${target ? `: ${target}` : ''}`,
        target,
      };
    }
    if (MCP_OUTBOUND_PREFIX_REGEX.test(baseName) || OUTBOUND_UI_REGEX.test(baseName)) {
      return {
        risk: 'outbound',
        title: 'Confirm outbound or write external tool call',
        summary: `${toolName}${target ? `: ${target}` : ''}`,
        target,
      };
    }
    return null;
  }

  if (PAYMENT_REGEX.test(toolName) || PAYMENT_REGEX.test(combinedText)) {
    return {
      risk: 'payment',
      title: 'Confirm payment or checkout action',
      summary: target ? `${toolName}: ${target}` : toolName,
      target,
    };
  }

  if (toolName === 'shell_exec' || toolName === 'shell') {
    const command = typeof input.command === 'string' ? input.command : combinedText;
    if (DELETE_COMMAND_REGEX.test(command)) {
      return {
        risk: 'delete',
        title: 'Confirm destructive shell command',
        summary: command.slice(0, 180),
        target: command.slice(0, 160),
      };
    }
    if (INSTALL_REGEX.test(command)) {
      return {
        risk: 'install',
        title: 'Confirm package or script installation command',
        summary: command.slice(0, 180),
        target: command.slice(0, 160),
      };
    }
    if (PRIVILEGED_REGEX.test(command)) {
      return {
        risk: 'privileged',
        title: 'Confirm privileged command execution',
        summary: command.slice(0, 180),
        target: command.slice(0, 160),
      };
    }
    if (OUTBOUND_COMMAND_REGEX.test(command)) {
      return {
        risk: 'outbound',
        title: 'Confirm outbound network command',
        summary: command.slice(0, 180),
        target: command.slice(0, 160),
      };
    }
    return null;
  }

  if (DELETE_UI_REGEX.test(combinedText)) {
    return {
      risk: 'delete',
      title: 'Confirm UI delete action',
      summary: target ? `${toolName}: ${target}` : toolName,
      target,
    };
  }
  if (OUTBOUND_UI_REGEX.test(combinedText)) {
    return {
      risk: 'outbound',
      title: 'Confirm outbound or publish UI action',
      summary: target ? `${toolName}: ${target}` : toolName,
      target,
    };
  }
  if (PRIVILEGED_REGEX.test(combinedText)) {
    return {
      risk: 'privileged',
      title: 'Confirm privileged UI action',
      summary: target ? `${toolName}: ${target}` : toolName,
      target,
    };
  }

  return null;
}

export function requiresHumanApproval(
  risk: ApprovalRiskKind,
  mode: ApprovalPolicyMode,
): boolean {
  if (mode === 'full-access') {
    return false;
  }
  if (risk === 'payment' || risk === 'delete') {
    return true;
  }
  return mode === 'strict';
}

const GUI_BOUND_TOOLS = new Set([
  'hi0_execute',
  'ui_act',
  'ui_pointer',
  'ui_type',
  'credential_fill',
]);

function normalizeOrigin(rawUrl: string | undefined): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  try {
    return new URL(rawUrl.trim()).origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Verifies that the desktop/target context captured when an approval was
 * requested still matches right before executing the approved action.
 * Returns a concise drift reason if the target changed, or null when safe.
 */
export function checkApprovalTargetDrift(
  tool: string,
  expected: ApprovalTargetBinding | undefined,
  current: ApprovalTargetBinding | undefined,
): string | null {
  if (!expected || !current) return null;

  if (
    typeof expected.epoch === 'number' &&
    typeof current.epoch === 'number' &&
    expected.epoch !== current.epoch
  ) {
    return `Control epoch changed (${expected.epoch} -> ${current.epoch}) while awaiting approval; re-observe before retrying.`;
  }

  if (GUI_BOUND_TOOLS.has(tool)) {
    if (
      expected.focusedWindowKey &&
      current.focusedWindowKey &&
      expected.focusedWindowKey !== current.focusedWindowKey
    ) {
      const prevLabel = expected.focusedAppId || expected.focusedWindowKey;
      const nextLabel = current.focusedAppId || current.focusedWindowKey;
      return `Focused window changed (${prevLabel} -> ${nextLabel}) while awaiting approval; re-observe before retrying.`;
    }

    const expectedOrigin = normalizeOrigin(expected.targetUrl);
    const currentOrigin = normalizeOrigin(current.targetUrl);
    if (expectedOrigin && currentOrigin && expectedOrigin !== currentOrigin) {
      return `Target URL origin changed (${expectedOrigin} -> ${currentOrigin}) while awaiting approval; re-observe before retrying.`;
    }
  }

  return null;
}

export type ApprovalOutcome =
  | { approved: true; id: string }
  | { approved: false; id: string; decision: 'deny' | 'aborted' | 'drift'; error: string };

interface PendingApprovalEntry {
  request: ApprovalRequest;
  resolve: (outcome: ApprovalOutcome) => void;
  cleanupAbort?: () => void;
  getCurrentBinding?: () => ApprovalTargetBinding | undefined;
}

interface PersistedApprovalsConfig {
  policyMode: ApprovalPolicyMode;
}

export interface ApprovalGateManagerOptions {
  agentDir?: string;
  policyMode?: ApprovalPolicyMode;
  defaultPolicyMode?: ApprovalPolicyMode;
  onEvent?: (event: ApprovalGateEvent) => void;
}

export class ApprovalGateManager {
  private readonly configPath: string | null;
  private readonly agentDir: string | null;
  private readonly defaultPolicyMode: ApprovalPolicyMode;
  private readonly onEvent?: (event: ApprovalGateEvent) => void;
  private policyMode: ApprovalPolicyMode;
  private readonly pending = new Map<string, PendingApprovalEntry>();

  constructor(options?: ApprovalGateManagerOptions) {
    this.agentDir = options?.agentDir ?? null;
    this.configPath = this.agentDir ? join(this.agentDir, APPROVALS_FILE) : null;
    this.defaultPolicyMode = options?.defaultPolicyMode ?? 'permissive';
    this.onEvent = options?.onEvent;
    this.policyMode = options?.policyMode ?? this.loadPersistedPolicyMode();
  }

  private loadPersistedPolicyMode(): ApprovalPolicyMode {
    if (!this.configPath || !existsSync(this.configPath)) {
      return this.defaultPolicyMode;
    }
    try {
      const parsed = JSON.parse(
        readFileSync(this.configPath, 'utf8'),
      ) as Partial<PersistedApprovalsConfig>;
      if (
        parsed.policyMode === 'permissive' ||
        parsed.policyMode === 'full-access' ||
        parsed.policyMode === 'strict'
      ) {
        return parsed.policyMode;
      }
      return this.defaultPolicyMode;
    } catch {
      return this.defaultPolicyMode;
    }
  }

  private savePolicyMode(): void {
    if (!this.configPath || !this.agentDir) return;
    writeFileAtomic(
      this.configPath,
      `${JSON.stringify({ policyMode: this.policyMode } satisfies PersistedApprovalsConfig, null, 2)}\n`,
      0o600,
    );
  }

  getPolicyMode(): ApprovalPolicyMode {
    return this.policyMode;
  }

  setPolicyMode(mode: ApprovalPolicyMode): ApprovalPolicyMode {
    this.policyMode =
      mode === 'permissive' || mode === 'full-access' || mode === 'strict'
        ? mode
        : this.defaultPolicyMode;
    this.savePolicyMode();
    return this.policyMode;
  }

  requiresApproval(risk: ApprovalRiskKind): boolean {
    return requiresHumanApproval(risk, this.policyMode);
  }

  listPending(): ApprovalRequest[] {
    return Array.from(this.pending.values()).map((entry) => ({ ...entry.request }));
  }

  requestApproval(params: {
    tool: string;
    risk: ApprovalRiskKind;
    title: string;
    summary: string;
    target?: string;
    binding?: ApprovalTargetBinding;
    getCurrentBinding?: () => ApprovalTargetBinding | undefined;
    signal?: AbortSignal;
  }): Promise<ApprovalOutcome> {
    const id = `apr_${randomUUID().slice(0, 10)}`;
    if (params.signal?.aborted) {
      return Promise.resolve({
        approved: false,
        id,
        decision: 'aborted',
        error: `Approval cancelled before prompt for ${params.tool}`,
      });
    }

    const request: ApprovalRequest = {
      id,
      tool: params.tool,
      risk: params.risk,
      title: params.title,
      summary: params.summary,
      ...(params.target ? { target: params.target } : {}),
      ...(params.binding ? { binding: params.binding } : {}),
      createdAt: new Date().toISOString(),
    };

    return new Promise<ApprovalOutcome>((resolve) => {
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        this.onEvent?.({ type: 'approval.resolved', id, decision: 'deny' });
        resolve({
          approved: false,
          id,
          decision: 'aborted',
          error: `Approval cancelled for ${params.tool}`,
        });
      };

      let cleanupAbort: (() => void) | undefined;
      if (params.signal) {
        params.signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => params.signal?.removeEventListener('abort', onAbort);
      }

      this.pending.set(id, {
        request,
        resolve,
        cleanupAbort,
        getCurrentBinding: params.getCurrentBinding,
      });
      this.onEvent?.({ type: 'approval.requested', request });
    });
  }

  resolve(id: string, decision: 'approve' | 'deny'): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    entry.cleanupAbort?.();
    this.onEvent?.({ type: 'approval.resolved', id, decision });

    if (decision === 'approve') {
      if (entry.request.binding && entry.getCurrentBinding) {
        const driftError = checkApprovalTargetDrift(
          entry.request.tool,
          entry.request.binding,
          entry.getCurrentBinding(),
        );
        if (driftError) {
          entry.resolve({
            approved: false,
            id,
            decision: 'drift',
            error: `TARGET_DRIFT: ${driftError}`,
          });
          return true;
        }
      }
      entry.resolve({ approved: true, id });
    } else {
      entry.resolve({
        approved: false,
        id,
        decision: 'deny',
        error: `User denied ${entry.request.risk} action (${entry.request.tool})`,
      });
    }
    return true;
  }

  denyAllPending(reason = 'Approval gate closed'): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.cleanupAbort?.();
      this.onEvent?.({ type: 'approval.resolved', id, decision: 'deny' });
      entry.resolve({
        approved: false,
        id,
        decision: 'aborted',
        error: reason,
      });
    }
  }
}

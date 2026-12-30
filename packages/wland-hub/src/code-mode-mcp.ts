import { ARTIFACT_MCP_TOOL_DEFINITIONS } from './artifacts/artifact-mcp.js';
import type { McpToolSchemaDescriptor } from './mcp-runtime.js';

export const CODE_MODE_DEFAULT_TIMEOUT_MS = 60_000;
export const CODE_MODE_MAX_TIMEOUT_MS = 180_000;

const CODE_MODE_DECLARE_SCHEMA = {
  type: 'object',
  description:
    'Optional JSON session/deliverable declaration { action?: "new_session"|"new_turn"|"continue_turn", sessionId?, sessionTitle?, turnTitle?, phaseTitle?, outputs?: [{ path, title }] }.',
  properties: {
    action: { type: 'string', enum: ['new_session', 'new_turn', 'continue_turn'] },
    sessionId: { type: 'string' },
    sessionTitle: { type: 'string' },
    turnId: { type: 'string' },
    turnTitle: { type: 'string' },
    phaseTitle: { type: 'string' },
    outputs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          title: { type: 'string' },
        },
        required: ['path', 'title'],
      },
    },
  },
} as const;

/**
 * Compact 4-tool Code Mode MCP Surface (the ONLY external MCP surface).
 */
export const CODE_MODE_MCP_TOOL_DEFINITIONS: readonly McpToolSchemaDescriptor[] = [
  {
    name: 'hi0_search',
    description:
      'Discover live Hi0 Computer state (open windows, installed apps, linked /projects mounts, devPorts, controlState, recentSessions) AND search code recipes + hi0 SDK signatures. Call once at task start (optionally with query like "deploy", "spreadsheet", "webpage", "pdf", "chart", "browser") and pass declare={action:"new_session", sessionTitle, turnTitle}.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Optional topic/app query (e.g. "deploy", "spreadsheet", "webpage", "pdf", "chart", "browser") to fetch matching code recipes.',
        },
        includeSdk: {
          type: 'boolean',
          description:
            'Include compact hi0 Python/JS SDK reference (defaults to true for external MCP clients, false for built-in Managed Agent calls).',
        },
        includeWindows: {
          type: 'boolean',
          description:
            'Include raw windows objects alongside compact windowsText (defaults to false).',
        },
        workspacePath: {
          type: 'string',
          description:
            'Optional absolute host project folder path to link at /projects/<name>. Pass ONLY when working directly on files in that host folder.',
        },
        declare: CODE_MODE_DECLARE_SCHEMA,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hi0_execute',
    description:
      'PRIMARY EXECUTION ENGINE (Hi0 Code Mode). Run a Python script (default, always preinstalled with `uv`) inside the isolated pure-Wayland Hi0 Linux container (passwordless cap-locked `sudo`, `foot` terminal, Host GPU Browser) with pre-imported `hi0` SDK (`hi0.app.*`, `hi0.ui.*`, `hi0.files.*`, `hi0.desktop.*`, `hi0.phase(title)`, `hi0.deliver(path, title)`, `hi0.result(val)`). Keep continuous multi-step GUI/browser workflows inside ONE Python script (checking `hi0.ui.observe` or `hi0.ui.screenshot()[\'dataBase64\']` inside Python rather than splitting into many small LLM roundtrips), and set includeScreenshot=true on completion for visual verification. Publish ONLY final user-facing deliverables via `hi0.deliver(path, title)` in the user language.',
    inputSchema: {
      type: 'object',
      properties: {
        language: {
          type: 'string',
          enum: ['python', 'javascript'],
          description:
            'Script runtime inside the container (default "python", always preinstalled; "javascript" requires `node` to be installed in the container first). Both pre-import `hi0`.',
        },
        code: {
          type: 'string',
          description:
            'Self-contained Python or JavaScript script. In Python call `hi0.result(obj)` for structured output; in JS `return obj`. Call `hi0.phase("...")` for milestones and `hi0.deliver(path, title)` for final deliverables.',
        },
        title: {
          type: 'string',
          description: 'Short human-readable milestone title matching the user conversation language.',
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory inside container (/workspace or /projects/<name>).',
        },
        workspacePath: {
          type: 'string',
          description:
            'Optional absolute host project folder path to link at /projects/<name>. Omit for standalone tasks in /workspace.',
        },
        timeoutMs: {
          type: 'number',
          description: `Timeout in milliseconds (default ${CODE_MODE_DEFAULT_TIMEOUT_MS}, max ${CODE_MODE_MAX_TIMEOUT_MS}).`,
        },
        includeScreenshot: {
          type: 'boolean',
          description:
            'Capture and return ONE final desktop screenshot after the script completes in the same turn.',
        },
        declare: CODE_MODE_DECLARE_SCHEMA,
      },
      required: ['code'],
      additionalProperties: false,
    },
  },
  {
    name: 'hi0_screenshot',
    description:
      'Capture a visual screenshot of Hi0 Computer or a specific window/region. Prefer `hi0_execute(..., includeScreenshot=true)` at the end of a script.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', enum: ['desktop', 'window'] },
        app: { type: 'string', description: 'Optional window/app id when target="window".' },
        region: {
          type: 'array',
          items: { type: 'number' },
          description: 'Optional logical crop [x, y, width, height].',
        },
        declare: CODE_MODE_DECLARE_SCHEMA,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'human_takeover',
    description:
      'Pause and hand control to the human when login, 2FA, CAPTCHA, payment, or explicit human confirmation is required.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Short explanation shown to the human.' },
        action: {
          type: 'string',
          enum: ['request', 'wait'],
          description:
            'Optional: pass "wait" to continue waiting for an active human takeover or host-folder approval.',
        },
        kind: {
          type: 'string',
          enum: ['login', '2fa', 'captcha', 'payment', 'review', 'other'],
        },
        app: { type: 'string', description: 'Optional app window to focus for the human.' },
        windowId: { type: 'string', description: 'Optional windowId to focus for the human.' },
        waitForHandback: {
          type: 'boolean',
          description: 'Wait for the human to hand control back before returning (default true).',
        },
        timeoutSeconds: {
          type: 'number',
          description: 'Maximum seconds to wait for human handback (default 180, max 300).',
        },
        declare: CODE_MODE_DECLARE_SCHEMA,
      },
      required: ['reason'],
      additionalProperties: false,
    },
  },
];

/** Complete external MCP surface: 4 Code Mode tools + 4 unified Artifact Platform tools. */
export const ALL_EXTERNAL_MCP_TOOL_DEFINITIONS: readonly McpToolSchemaDescriptor[] = [
  ...CODE_MODE_MCP_TOOL_DEFINITIONS,
  ...ARTIFACT_MCP_TOOL_DEFINITIONS,
];

export interface McpInstructionsContext {
  userId?: string;
  userDisplayName?: string;
  cpuCores?: number;
  memoryTotalMb?: number;
  memoryAvailableMb?: number;
  diskFreeGb?: number;
  hubPort?: number;
  linkedProjectPaths?: readonly string[];
}

/**
 * Single-source concise MCP handshake `instructions` shared by BOTH HTTP `/mcp`
 * and `packages/mcp-server/src/stdio.ts` (zero repetition across modules).
 */
export function buildMcpServerInstructions(ctx: McpInstructionsContext = {}): string {
  const parts: string[] = [];
  if (ctx.userId) {
    parts.push(
      `Connected to Hi0 Computer (isolated pure-Wayland Linux desktop, Code Mode MCP) as "${ctx.userId}"${ctx.userDisplayName ? ` (${ctx.userDisplayName})` : ''}.`,
    );
  } else {
    parts.push('Connected to Hi0 Computer (isolated pure-Wayland Linux desktop, Code Mode MCP).');
  }

  const envBits: string[] = ['Workspace: /workspace (outputs in /workspace/out)'];
  if (ctx.linkedProjectPaths && ctx.linkedProjectPaths.length > 0) {
    envBits.push(`linked host folders: ${ctx.linkedProjectPaths.join(', ')}`);
  }
  if (ctx.cpuCores && ctx.memoryTotalMb) {
    envBits.push(
      `resources: ${ctx.cpuCores} vCPU, ${ctx.memoryTotalMb} MB RAM${ctx.memoryAvailableMb ? ` (${ctx.memoryAvailableMb} MB free)` : ''}${ctx.diskFreeGb !== undefined ? `, ${ctx.diskFreeGb} GB disk free` : ''}`,
    );
  }
  if (ctx.hubPort) {
    envBits.push(`dev proxy: http://<port|alias>.devport.localhost:${ctx.hubPort}`);
  }
  parts.push(`${envBits.join('; ')}.`);

  parts.push(
    'Workflow: (1) Call `hi0_search(query=...)` once at start to inspect windows, apps, and recipes; pass `workspacePath` only when operating on a specific host folder. ' +
      '(2) Put generation, filtering, retries, and continuous GUI loops inside ONE `hi0_execute` Python script with pre-imported `hi0` SDK (`hi0.app.*`, `hi0.ui.*`, `hi0.files.*`, `hi0.phase`, `hi0.deliver`, `hi0.result`); check DOM (`hi0.ui.observe`) or canvas pixel changes (`hi0.ui.screenshot()`) inside Python rather than pausing for repeated LLM roundtrips, and set `includeScreenshot=true` on the final call to verify visually. ' +
      '(3) For interactive deliverables (dashboards, charts, React TSX apps, 3D/diagrams, slides, micro-apps), prefer `hi0_artifact_publish` (with offline libs at `/__hi0_libs/` and optional `db`/`assets`/`sample`/`downloads`/`backend` capabilities) + `hi0_artifact_check` for multi-viewport visual verification — it works instantaneously even when the Linux VM is off; for ordinary files write to `/workspace/out` (or linked `/projects/<name>`) and call `hi0.deliver(path, title)` in the user language. ' +
      '(4) Pure Wayland (no XWayland): built-ins are `foot` terminal and Host GPU Browser (`hi0.app.launch("https://...")`). Install CLI tools, Python packages (`uv`), or Wayland-native GUI apps (GTK/Qt-Wayland/Electron-Wayland) freely via passwordless cap-locked `sudo apt-get update && sudo apt-get install -y <pkg>`; avoid X11-only GUI apps (fail with WAYLAND_INCOMPATIBLE). ' +
      '(5) Call `human_takeover` for login, 2FA, CAPTCHA, payment, or confirmation; Hi0 never custodies passwords.',
  );

  return parts.join(' ');
}

import type { McpToolSchemaDescriptor } from './mcp-runtime.js';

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
 * Compact 4-tool Code Mode MCP Surface (inspired by Cloudflare Code Mode &
 * Anthropic Programmatic Tool Calling).
 *
 * Cuts upfront schema footprint and structurally steers external Agents into
 * single-turn code execution (Python/JS + `hi0` SDK) instead of 100-round GUI clicks.
 */
export const CODE_MODE_MCP_TOOL_DEFINITIONS: readonly McpToolSchemaDescriptor[] = [
  {
    name: 'hi0_search',
    description:
      'Discover live Hi0 Computer state (open windows, installed apps, active /host project mounts, devPorts, controlState, recentSessions) AND search on-demand high-speed code recipes + hi0 SDK signatures. Call once at task start (optionally with query like "spreadsheet", "webpage", "pdf", "chart", "browser") and pass declare={action:"new_session", sessionTitle, turnTitle}.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Optional topic/app query (e.g. "calc spreadsheet", "webpage html", "pdf report", "chart image", "browser loop") to fetch matching code recipes & Tool Use Examples.',
        },
        includeSdk: {
          type: 'boolean',
          description: 'Include full compact hi0 Python/JS SDK reference (default true on first call).',
        },
        workspacePath: {
          type: 'string',
          description:
            'Optional absolute host project folder path. Pass ONLY when the user task explicitly works on files inside that host folder (otherwise omit so Hi0 runs in its isolated Space without prompting for host folder access).',
        },
        declare: CODE_MODE_DECLARE_SCHEMA,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hi0_execute',
    description:
      'PRIMARY EXECUTION ENGINE (Hi0 Code Mode). Run a Python or JavaScript program inside the isolated Hi0 Linux container with the pre-imported `hi0` SDK (`hi0.app.*`, `hi0.ui.*`, `hi0.files.*`, `hi0.phase(title)`, `hi0.deliver(path, title)`, `hi0.result(val)`). Use installed native libraries (openpyxl, pandas, matplotlib, Pillow, python-docx, CLI) to build spreadsheets/docs/charts/webpages in 1 second, launch them on the live desktop stage, run GUI observe/click/fill loops locally inside code, and publish ONLY final user-facing deliverables via `hi0.deliver(path, title)`. Always write phase titles and deliverable titles in the same language as the user prompt. Set includeScreenshot=true to get a final visual verification screenshot in the SAME turn.',
    inputSchema: {
      type: 'object',
      properties: {
        language: {
          type: 'string',
          enum: ['python', 'javascript'],
          description: 'Script runtime inside the container (default "python"). Both have `hi0` pre-imported.',
        },
        code: {
          type: 'string',
          description:
            'Self-contained Python or JavaScript script. In Python call `hi0.result(obj)` for structured output; in JS `return obj` directly. Call `hi0.phase("...")` for major milestones and `hi0.deliver(path, title)` for final user-facing deliverables with clear titles in the user language.',
        },
        title: {
          type: 'string',
          description: 'Short human-readable milestone title matching the user conversation language (e.g. "Build Q3 revenue model").',
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory inside container (defaults to active /host/<project> or /workspace).',
        },
        workspacePath: {
          type: 'string',
          description:
            'Optional absolute host project folder path to auto-mount at /host/<name>. Omit for standalone tasks in the isolated Hi0 Space.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Timeout in milliseconds (default 60000, max 110000).',
        },
        includeScreenshot: {
          type: 'boolean',
          description:
            'Capture and return ONE final desktop screenshot after the script completes so you can visually verify in the same turn without an extra LLM round-trip.',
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
      'Capture a visual screenshot of Hi0 Computer or a specific window/region for visual verification. Prefer `hi0_execute(..., includeScreenshot=true)` at the end of a script — NEVER call hi0_screenshot after every small action.',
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
        kind: { type: 'string', enum: ['login', 'captcha', 'payment', 'review', 'other'] },
        app: { type: 'string', description: 'Optional app window to focus for the human.' },
        declare: CODE_MODE_DECLARE_SCHEMA,
      },
      required: ['reason'],
      additionalProperties: false,
    },
  },
];

const HI0_CODE_MODE_BASE_INSTRUCTIONS = [
  'Hi0 Efficiency Model — Code Mode (10-40x faster — every extra LLM round costs 10-30s):',
  '1. Code First, Stage Second: use `hi0_execute` (Python or JavaScript with pre-imported `hi0` SDK) to generate spreadsheets (openpyxl), reports (markdown/docx/pdf), charts (matplotlib/Pillow/SVG), and interactive HTML pages in 1 turn, then call `hi0.app.launch(...)` to display them live in Hi0 Computer.',
  '2. Keep Loops & Filtering in Code: NEVER do cell-by-cell or click-by-click LLM round-trips. Put `hi0.ui.observe()`, filtering, retries, and `for`/`if` GUI loops inside a single `hi0_execute` script so raw DOM/AT-SPI trees stay in the container.',
  '3. Progressive Discovery & Optional Host Workspace: call `hi0_search(query=...)` once at start to inspect windows/apps and retrieve high-speed code recipes. Only pass `workspacePath` when the task explicitly operates on files in the user’s host project folder; omit it for standalone web research, reports, charts, HTML digests, or deliverables in the Hi0 Space.',
  '4. Save & Publish ONLY Final Deliverables: write final files into `os.getcwd()` (which is `/host/<project>` when mounted, else `/workspace/out/`) AND call `hi0.deliver(path, "<clear human title in user language>")` — including files built inside GUI apps (save/export to disk first, then call `hi0.deliver`). NEVER publish debug screenshots, CSS/JS modules, or scratch files.',
  '5. Milestones, Live Stage & Visual Checks: call `hi0.phase("<short milestone>")` at major transitions so Hi0 overlays live intent directly on the desktop screen. For live GUI workflows (Chromium browsing, Blender, Inkscape, LibreOffice) when `hi0_search` reports `liveViewerOpen: false`, launch the initial app/URL in a quick 1-2s first `hi0_execute` call so the host opens the right-side live pane BEFORE your main browsing/editing loop — and leave the main GUI window open when finishing unless asked to close it. Pass `includeScreenshot=true` on your final `hi0_execute` instead of separate screenshot loops.',
];

const HI0_STUDIO_APPS_INSTRUCTION =
  '6. Studio Apps (`hi0_present`): when a deliverable benefits from visual inspection or live fine-tuning (briefings, 3D CAD, photo/video grading, financial scenarios, interactive charts, audio/vector tools), serve a Studio App via `hi0.studio.serve_http(name, port, ...)` and mount it inline via `hi0_present(title=..., app={"port": port, "path": "/"}, imagePath=..., files=[...])`. Narrow inline card craft rules (~640px wide): NEVER render a second title header inside the HTML (the outer card already renders the title bar); keep top controls to ONE compact bar (<=44px); prefer a clean single-column scannable list with inline expand/drawer detail over box-in-box cards or tall summary grids; load `./__hi0/studio.css` (or use `var(--hi0-*)` tokens) and respect `window.hi0.theme`.';

export function getCodeModeInstructions(enableStudioApps = false): string {
  return enableStudioApps
    ? [...HI0_CODE_MODE_BASE_INSTRUCTIONS, HI0_STUDIO_APPS_INSTRUCTION].join(' ')
    : HI0_CODE_MODE_BASE_INSTRUCTIONS.join(' ');
}

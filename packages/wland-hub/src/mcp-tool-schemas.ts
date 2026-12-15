import type { McpToolName } from '@hi0/protocol';

export interface McpToolSchemaDescriptor {
  name: McpToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

const TRACE_DECLARE_SCHEMA_PRIMARY = {
  type: 'object',
  description:
    'Optional JSON work declaration sent once at the start of a new chat/turn (or when advancing a multi-step plan phase) to pin Hi0 Session, Turn, Plan, and Phase titles in the user language (subsequent tool calls inherit the pin automatically).',
  properties: {
    action: {
      type: 'string',
      enum: ['new_session', 'new_turn', 'continue_turn'],
      description: 'Start a new Session, start a new Turn in sessionId, or continue/advance an existing Turn.',
    },
    sessionId: {
      type: 'string',
      description: 'Existing Hi0 sessionId (tr_...) returned by Hi0 or app_list recentSessions.',
    },
    sessionTitle: {
      type: 'string',
      description: 'Short human-readable Session topic in the user language (used on new_session).',
    },
    turnId: {
      type: 'string',
      description: 'Optional existing turnId (e.g. turn_2) when action="continue_turn".',
    },
    turnTitle: {
      type: 'string',
      description: 'Short human-readable goal for this user turn in the user language.',
    },
    plan: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional ordered checklist of 2-8 short high-level milestone titles for this turn (renders segmented progress in Hi0 Dynamic Island).',
    },
    stepIndex: {
      type: 'number',
      description: 'Optional 1-based current step index into plan (or totalSteps) when advancing to the next milestone.',
    },
    totalSteps: {
      type: 'number',
      description: 'Optional total planned steps (1-12) if plan[] was not supplied upfront.',
    },
    phaseTitle: {
      type: 'string',
      description: 'Optional short human-readable label for the current milestone phase (e.g. "Updating 5 test files").',
    },
    outputs: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'File path of the final user-facing deliverable (e.g. "/workspace/out/solar/index.html" or "/host/<project>/report.pdf").',
          },
          title: {
            type: 'string',
            description: 'Short human-readable title in the user language (e.g. "Interactive Solar System" or "Q3 Competitive Report", NEVER raw technical filenames).',
          },
        },
        required: ['path', 'title'],
      },
      description:
        'ONLY final user-facing deliverables to publish to Hi0 Outputs Library (finished HTML pages, final images, reports, exported PDFs/tables). NEVER declare intermediate screenshots, CSS/JS/source modules, build artifacts, or scratch files.',
    },
  },
} as const;

const TRACE_DECLARE_SCHEMA_COMPACT = {
  type: 'object',
  description:
    'Optional JSON work & deliverable declaration { action?: "new_session"|"new_turn"|"continue_turn", sessionId?, sessionTitle?, turnId?, turnTitle?, plan?, stepIndex?, totalSteps?, phaseTitle?, outputs?: [{ path, title }] }. Use outputs ONLY for final user-facing deliverables with clear titles in the user language.',
  properties: {
    action: { type: 'string', enum: ['new_session', 'new_turn', 'continue_turn'] },
    sessionId: { type: 'string' },
    sessionTitle: { type: 'string' },
    turnId: { type: 'string' },
    turnTitle: { type: 'string' },
    plan: { type: 'array', items: { type: 'string' } },
    stepIndex: { type: 'number' },
    totalSteps: { type: 'number' },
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

const RAW_MCP_TOOL_DEFINITIONS: readonly McpToolSchemaDescriptor[] = [
  {
    name: 'app_list',
    description:
      'List live container apps, compositor Wayland window geometry (windowId, bounds, focused), CDP targets, AT-SPI apps, recent Hi0 Sessions (recentSessions), and current human/agent control state. Pass optional declare={...} on check-in to pin Session & Turn context.',
    inputSchema: {
      type: 'object',
      properties: {
        declare: TRACE_DECLARE_SCHEMA_PRIMARY,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'app_launch',
    description:
      'Launch `foot` terminal, the Host GPU Browser (`https://...` URL or `/workspace/*.html`), any installed Wayland-native GUI app (auto-discovered via `.desktop` files), or a script. If an app is not yet installed, install it first via shell (`sudo apt-get update && sudo apt-get install -y <pkg>`, `uv`, or `.deb`/tarball + `hi0-app register`) and call `app_launch` again. Pass layout ("maximize"|"left"|"right"|"center") or bounds ({x,y,width,height}) to position the window in the same turn, and includeScreenshot/includeObserve to avoid follow-up turns. Pure Wayland only (no XWayland): X11-only GUI apps fail with WAYLAND_INCOMPATIBLE.',
    inputSchema: {
      type: 'object',
      properties: {
        app: {
          type: 'string',
          description:
            'Installed app id (`foot` or any discovered `.desktop` app), http(s):// URL, /workspace/*.html, or executable/script path under /workspace or /opt/hi0-apps/user',
        },
        args: { type: 'array', items: { type: 'string' } },
        layout: {
          type: 'string',
          enum: ['maximize', 'left', 'right', 'center'],
          description: 'Optional: arrange the launched window in one turn ("maximize", "left", "right", or "center").',
        },
        bounds: {
          type: 'object',
          description: 'Optional: exact window geometry { x, y, width, height } applied once mapped.',
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' },
          },
        },
        includeScreenshot: {
          type: 'string',
          enum: ['desktop', 'window'],
          description: 'Optional: attach a post-launch screenshot in this same response.',
        },
        includeObserve: {
          type: 'boolean',
          description: 'Optional: attach a compact semantic ui_observe snapshot of the launched window.',
        },
      },
      required: ['app'],
    },
  },
  {
    name: 'app_window',
    description:
      'Focus, layout, move, resize, maximize, minimize, restore, close, or navigate any Wayland window or Chromium CDP target. Use action="bounds" with layout ("maximize"|"left"|"right"|"center") or x/y/width/height to set geometry in a single turn instead of separate move+resize calls; action="resize" also honors optional x/y.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'list',
            'focus',
            'move',
            'resize',
            'maximize',
            'minimize',
            'restore',
            'close',
            'navigate',
            'bounds',
          ],
        },
        windowId: { type: 'string' },
        targetId: { type: 'string' },
        cdpPort: { type: 'number' },
        app: { type: 'string' },
        url: { type: 'string' },
        layout: {
          type: 'string',
          enum: ['maximize', 'left', 'right', 'center'],
          description: 'One-turn preset layout applied with action="bounds".',
        },
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
        maximized: { type: 'boolean' },
        includeScreenshot: {
          type: 'string',
          enum: ['desktop', 'window'],
          description: 'Optional: attach a post-action screenshot in this same response.',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'ui_observe',
    description:
      'Auto-route semantic observation: Chromium CDP (T1) or Linux native AT-SPI2 (T2) with epoch-scoped @e<epoch> refs, optional substring query filtering, and fused desktop coordinates.',
    inputSchema: {
      type: 'object',
      properties: {
        app: { type: 'string' },
        windowId: { type: 'string' },
        targetId: { type: 'string' },
        cdpPort: { type: 'number' },
        channel: { type: 'string', enum: ['auto', 'cdp', 'atspi'] },
        maxNodes: { type: 'number' },
        query: {
          type: 'string',
          description: 'Optional case-insensitive substring filter over node role/name/text/value.',
        },
        includeOffscreen: {
          type: 'boolean',
          description:
            'Controls offscreen nodes: AT-SPI omits scrolled-offscreen nodes by default unless true (or query is set); CDP includes offscreen nodes unless explicitly false.',
        },
        format: {
          type: 'string',
          enum: ['json', 'compact'],
          description:
            'Output encoding: "json" returns structured nodes[] (default); "compact" returns a dense line-oriented @e text snapshot that cuts token usage by ~60%.',
        },
      },
    },
  },
  {
    name: 'ui_act',
    description:
      'Execute semantic @e<epoch> ref, direct semantic query (query="Export" without a prior ui_observe turn), Tier-2.5 coordinate actions, or atomic multi-step batch (action="batch" with steps[] including click/fill/type/press/wait/window). ALWAYS batch predictable multi-step flows (e.g. click -> fill -> wait -> press Enter) into one call. For login, passwords, or 2FA, NEVER ask for or store passwords — call human_takeover instead so the human enters secrets directly. When a click opens a new dialog/window, Hi0 automatically attaches autoObserve nodes of the new dialog to save a follow-up ui_observe turn. Pass includeScreenshot="desktop"|"window" to inspect visuals in the same turn.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['click', 'dblclick', 'fill', 'type', 'press', 'navigate', 'scroll', 'hover', 'batch'],
        },
        ref: { type: 'string' },
        query: {
          type: 'string',
          description:
            'Optional: directly locate and act on the best-matching semantic control (AT-SPI2 or CDP) by role/name/text substring without a separate ui_observe turn.',
        },
        channel: { type: 'string', enum: ['auto', 'cdp', 'atspi', 'compositor'] },
        coordinateSpace: {
          type: 'string',
          enum: ['desktop', 'window'],
          description: 'Coordinate space for x/y on compositor actions (default "desktop"; pass "window" with windowId for window-screenshot coordinates).',
        },
        windowId: { type: 'string' },
        app: { type: 'string' },
        targetId: { type: 'string' },
        cdpPort: { type: 'number' },
        x: { type: 'number' },
        y: { type: 'number' },
        text: { type: 'string' },
        key: { type: 'string' },
        url: { type: 'string' },
        deltaX: { type: 'number', description: 'Horizontal scroll delta in pixels (120 ≈ 1 wheel notch).' },
        deltaY: { type: 'number', description: 'Vertical scroll delta in pixels (120 ≈ 1 wheel notch, default 240).' },
        submit: { type: 'boolean' },
        returnDelta: { type: 'boolean' },
        steps: {
          type: 'array',
          description:
            'Ordered list of up to 12 step objects executed sequentially when action="batch". Supports all ui_act actions plus { action: "wait", ms|text|window|settled } and { action: "window", windowAction: "focus"|"bounds"|"maximize"|"restore", ... }.',
          items: { type: 'object' },
        },
        stepDelayMs: {
          type: 'number',
          description: 'Optional settle delay between batch steps in ms (0-1000, default 120).',
        },
        stopOnWindowChange: {
          type: 'boolean',
          description: 'When true in action="batch", stop remaining steps immediately if an unexpected new dialog/window opens and return its autoObserve nodes.',
        },
        includeObserve: {
          type: 'boolean',
          description: 'Optional: attach compact post-action ui_observe nodes (automatically enabled when a new dialog/window opens; pass false to suppress).',
        },
        includeScreenshot: {
          type: 'string',
          enum: ['desktop', 'window'],
          description: 'Optional: attach a compact post-action screenshot ("desktop" or "window") in this tool response to save a separate ui_screenshot turn.',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'ui_pointer',
    description:
      'Inject Tier 3 compositor pointer, drag, smooth multi-point stroke (for canvases/whiteboards/design apps), wheel, or key combo globally across any desktop window (or CDP when targetId/channel=cdp is specified). Default coordinates are desktop pixels (1280x800); when using coordinates measured on ui_screenshot(scope="window"), pass coordinateSpace="window" with windowId so Hi0 automatically adds the window origin. Wheel deltaX/deltaY are in pixels (120 ≈ 1 wheel notch, default 240).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['move', 'click', 'dblclick', 'down', 'up', 'wheel', 'drag', 'stroke', 'key'],
        },
        channel: { type: 'string', enum: ['auto', 'compositor', 'cdp'] },
        coordinateSpace: {
          type: 'string',
          enum: ['desktop', 'window'],
          description: 'Coordinate space for x/y/endX/endY/points/strokes (default "desktop"; pass "window" with windowId for window-screenshot coordinates).',
        },
        app: { type: 'string' },
        windowId: { type: 'string' },
        targetId: { type: 'string' },
        cdpPort: { type: 'number' },
        x: { type: 'number' },
        y: { type: 'number' },
        endX: { type: 'number' },
        endY: { type: 'number' },
        points: {
          type: 'array',
          description: 'Polyline of {x, y} coordinates for a single continuous stroke.',
          items: {
            type: 'object',
            properties: {
              x: { type: 'number' },
              y: { type: 'number' },
            },
            required: ['x', 'y'],
          },
        },
        strokes: {
          type: 'array',
          description: 'Batch of polylines (Array<Array<{x, y}>>) for multi-stroke drawing in one call.',
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                x: { type: 'number' },
                y: { type: 'number' },
              },
              required: ['x', 'y'],
            },
          },
        },
        stepDelayMs: {
          type: 'number',
          description: 'Optional per-interpolation-step delay in ms (0-60, default 6).',
        },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        deltaX: { type: 'number', description: 'Horizontal scroll delta in pixels (120 ≈ 1 wheel notch).' },
        deltaY: { type: 'number', description: 'Vertical scroll delta in pixels (120 ≈ 1 wheel notch, default 240).' },
        key: { type: 'string' },
        includeScreenshot: {
          type: 'string',
          enum: ['desktop', 'window'],
          description: 'Optional: attach a post-action PNG screenshot ("desktop" or "window") in this tool response.',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'ui_type',
    description:
      'Type Unicode/CJK text into any focused desktop window (via text_input_commit or race-free wl-copy paste fallback) or Chromium CDP target. Pass clear=true to select-all and clear existing text first.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        app: { type: 'string' },
        windowId: { type: 'string' },
        targetId: { type: 'string' },
        cdpPort: { type: 'number' },
        channel: { type: 'string', enum: ['auto', 'compositor', 'cdp'] },
        clear: { type: 'boolean', description: 'Select all and clear existing input before typing.' },
        pressEnter: { type: 'boolean' },
        includeScreenshot: {
          type: 'string',
          enum: ['desktop', 'window'],
          description: 'Optional: attach a post-action PNG screenshot ("desktop" or "window") in this tool response.',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'ui_screenshot',
    description:
      'Capture a compact screenshot (default JPEG q=82 at native 1280x800 logical coordinates, or lossless PNG when format="png" or saveAs ends in .png) from Shadow compositor or Chromium CDP. Pass region=[x,y,width,height] to inspect dense toolbars/icons at 1:1 native detail with minimal image tokens.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['desktop', 'window', 'cdp'] },
        windowId: { type: 'string' },
        app: { type: 'string' },
        targetId: { type: 'string' },
        cdpPort: { type: 'number' },
        fullPage: { type: 'boolean' },
        format: {
          type: 'string',
          enum: ['jpeg', 'png'],
          description: 'Image format (default "jpeg" for fast LLM inspection; automatically "png" when saveAs ends with .png).',
        },
        quality: {
          type: 'number',
          description: 'JPEG quality 40-95 (default 82).',
        },
        region: {
          description: 'Optional exact-pixel crop [x, y, width, height] or { x, y, width, height } for inspecting small UI controls.',
        },
        saveAs: { type: 'string' },
      },
    },
  },
  {
    name: 'ui_wait',
    description:
      'Wait for a UI condition (window map, page/AT-SPI text, URL substring, CSS selector, or settled compositor damage). NEVER call ui_wait with only { ms } just to pause for animations — embed { action: "wait", ms } inside ui_act(action="batch") instead.',
    inputSchema: {
      type: 'object',
      properties: {
        app: { type: 'string' },
        window: { type: 'string' },
        targetId: { type: 'string' },
        cdpPort: { type: 'number' },
        text: { type: 'string' },
        urlContains: { type: 'string' },
        selector: { type: 'string' },
        settled: { type: 'boolean' },
        ms: { type: 'number' },
        timeoutMs: { type: 'number' },
        force: { type: 'boolean', description: 'Escape hatch to bypass consecutive bare-sleep protection when strictly required.' },
      },
    },
  },
  {
    name: 'shell_exec',
    description:
      'Run a /bin/bash -lc command as `guiuser` inside /workspace, auto-mounted harness roots (/host/<name>), or linked host folders (/projects/<name>). Passwordless `sudo` is enabled (kernel capability-locked so network/egress firewall cannot be modified) and `uv`/`uvx` is preinstalled: install any needed CLI or Wayland-native GUI app freely via `sudo apt-get update && sudo apt-get install -y <pkg>`, `uv`, or `.deb`/tarball + `hi0-app register` (newly installed `.desktop` apps are auto-discovered for `app_launch`). Supports long-running background jobs via background=true and jobAction=status|log|cancel|list. Pure Wayland policy (no XWayland): do NOT install X11-only GUI apps (e.g. ONLYOFFICE Desktop, WeChat/DingTalk native, Krita, VLC 3, JetBrains Swing, WPS, Bruno, RStudio, Xmind) — prefer Host GPU Browser tabs, Wayland-native GUI apps, or headless CLI.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        cwd: {
          type: 'string',
          description: 'Working directory inside /workspace, auto-mounted harness root /host/<name>, or linked folder /projects/<name>.',
        },
        timeoutMs: { type: 'number' },
        background: {
          type: 'boolean',
          description: 'Run asynchronously in background and immediately return jobId for polling.',
        },
        jobAction: {
          type: 'string',
          enum: ['status', 'log', 'cancel', 'list'],
          description: 'Inspect, tail logs of, cancel, or list background shell jobs.',
        },
        jobId: { type: 'string' },
        tailBytes: { type: 'number' },
      },
    },
  },
  {
    name: 'workspace_files',
    description:
      'List, read, stat, write, targeted edit (action="edit"), mkdir, or copy files inside /workspace or linked host folders (/projects/<name>). To modify an existing file, ALWAYS use action="edit" with oldText/newText or edits[] instead of rewriting the whole file with action="write" (overwriting existing >=8KB files is guarded unless forceOverwrite=true). Example: {"action":"edit","path":"/workspace/app.py","edits":[{"oldText":"x = 1","newText":"x = 2"}]}.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'list',
            'read',
            'stat',
            'write',
            'edit',
            'mkdir',
            'copy',
            'resolve_host_path',
            'link_host_folder',
          ],
        },
        path: { type: 'string' },
        destPath: { type: 'string' },
        name: { type: 'string' },
        reason: { type: 'string' },
        content: { type: 'string' },
        oldText: { type: 'string', description: 'Exact text to replace when using action="edit" (single edit shorthand).' },
        newText: { type: 'string', description: 'Replacement text when using action="edit".' },
        replaceAll: { type: 'boolean', description: 'Replace every occurrence of oldText when using action="edit".' },
        edits: {
          type: 'array',
          description: 'Atomic list of { oldText, newText, replaceAll? } edits for action="edit".',
          items: {
            type: 'object',
            properties: {
              oldText: { type: 'string' },
              newText: { type: 'string' },
              replaceAll: { type: 'boolean' },
            },
            required: ['oldText', 'newText'],
          },
        },
        forceOverwrite: {
          type: 'boolean',
          description: 'Explicitly allow action="write" to overwrite an existing >=8KB file in full.',
        },
        append: { type: 'boolean' },
        maxBytes: { type: 'number' },
      },
    },
  },
  {
    name: 'human_takeover',
    description:
      'Pause agent actions and request human takeover for login, 2FA, captcha, or manual review. By default blocks up to timeoutSeconds (default 45s) waiting for the human to finish and hand control back in Hi0, automatically wipes the guest clipboard on handback, and returns status="handed_back" so you can immediately continue. If status="still_waiting" is returned, call human_takeover({ action: "wait", reason }) to keep waiting.',
    inputSchema: {
      type: 'object',
      properties: {
        windowId: { type: 'string' },
        kind: { type: 'string', enum: ['login', '2fa', 'captcha', 'review'] },
        reason: { type: 'string' },
        action: {
          type: 'string',
          enum: ['request', 'wait'],
          description:
            'Use "request" (default) to start human takeover, or "wait" to continue waiting after a still_waiting response.',
        },
        waitForHandback: {
          type: 'boolean',
          description:
            'When true (default), wait up to timeoutSeconds for the human to hand control back before returning.',
        },
        timeoutSeconds: {
          type: 'number',
          description:
            'Maximum seconds to block per call while waiting for handback (default 45, range 1..120).',
        },
      },
      required: ['reason'],
    },
  },
] as const;

/**
 * Frozen V1 12-tool definitions with optional `declare` work-context support on every tool
 * so external agents can pin Session & Turn boundaries in 0 extra LLM round-trips.
 */
export const MCP_TOOL_DEFINITIONS: readonly McpToolSchemaDescriptor[] = RAW_MCP_TOOL_DEFINITIONS.map(
  (def) => {
    if (def.name === 'app_list') return def;
    const schema = def.inputSchema;
    const props =
      schema.properties && typeof schema.properties === 'object'
        ? (schema.properties as Record<string, unknown>)
        : {};
    return {
      ...def,
      inputSchema: {
        ...schema,
        properties: {
          ...props,
          declare: TRACE_DECLARE_SCHEMA_COMPACT,
        },
      },
    };
  },
);

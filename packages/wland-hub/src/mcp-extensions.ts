import type { ControlState } from '@hi0/protocol';
import { buildMcpServerInstructions } from './code-mode-mcp.js';
import { getDefaultGuestArch, type GuestArch } from './platform.js';
import type { GuestAppInfo, RuntimeResources } from './vm-driver.js';
import type { LinkedHostFolder } from './space-config.js';

export interface McpResourceDescriptor {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface McpResourceTemplateDescriptor {
  uriTemplate: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface McpResourceReadResult {
  contents: Array<{
    uri: string;
    mimeType: string;
    text: string;
  }>;
}

export interface McpPromptArgument {
  name: string;
  description: string;
  required?: boolean;
}

export interface McpPromptDescriptor {
  name: string;
  description: string;
  arguments?: McpPromptArgument[];
}

export interface McpPromptGetResult {
  description: string;
  messages: Array<{
    role: 'user';
    content: {
      type: 'text';
      text: string;
    };
  }>;
}

export interface McpSpaceContext {
  controlState: ControlState;
  controlLocked?: boolean;
  epoch: number;
  vmRunning: boolean;
  waylandReady: boolean;
  guestArch?: GuestArch;
  resources?: RuntimeResources | null;
  apps: GuestAppInfo[];
  userId?: string;
  spaceDir?: string;
  linkedFolders?: readonly LinkedHostFolder[];
}

export const MCP_RESOURCE_TEMPLATES: readonly McpResourceTemplateDescriptor[] = [];

export const MCP_PROMPTS: readonly McpPromptDescriptor[] = [
  {
    name: 'hi0-computer-workflow',
    description:
      'Code Mode execution workflow (`hi0_search`, `hi0_execute` + `hi0.*`, `hi0_screenshot`, `human_takeover`) for Hi0 Computer.',
  },
  {
    name: 'hi0-data-analysis',
    description:
      'Reproducible data analysis and figure reporting in `/workspace` using `hi0_execute` + `hi0.deliver`.',
    arguments: [
      {
        name: 'goal',
        description: 'Target dataset or analysis objective (optional).',
        required: false,
      },
    ],
  },
  {
    name: 'hi0-web-research',
    description:
      'Multi-page browser semantic observation via `hi0_execute` (`hi0.app.launch` + `hi0.ui.observe`) and cited Markdown synthesis.',
    arguments: [
      {
        name: 'topic',
        description: 'Research topic or starting URL (optional).',
        required: false,
      },
    ],
  },
];

export function listMcpResources(_apps: readonly GuestAppInfo[] = []): McpResourceDescriptor[] {
  return [
    {
      uri: 'hi0://space/overview',
      name: 'Hi0 Live Overview',
      description:
        'Live control state, epoch, container resources, workspace paths, linked /projects folders, and installed desktop/web applications.',
      mimeType: 'application/json',
    },
  ];
}

export function readMcpResource(
  uri: string,
  ctx: McpSpaceContext,
): McpResourceReadResult | null {
  const cleanUri = uri.trim();

  if (cleanUri === 'hi0://space/overview') {
    const installedApps = ctx.apps
      .filter((a) => a.installed && a.kind !== 'cli')
      .map((a) => ({
        id: a.id,
        title: a.title ?? a.id,
        kind: a.kind ?? 'desktop',
        running: a.running,
        ...(a.url ? { url: a.url } : {}),
      }));
    const locked = Boolean(ctx.controlLocked);
    const canDriveGui = ctx.controlState === 'AGENT_CONTROL';
    const canRunBackground =
      ctx.controlState === 'AGENT_CONTROL' ||
      (ctx.controlState === 'HUMAN_TAKEOVER' && !locked);
    const controlNote =
      ctx.controlState === 'HUMAN_TAKEOVER' && !locked
        ? 'Human is casually interacting with the desktop; background code and file operations in hi0_execute remain active while GUI input waits.'
        : ctx.controlState !== 'AGENT_CONTROL'
          ? 'Human holds exclusive control; wait for handback before mutating state.'
          : undefined;
    const linkedFolders = (ctx.linkedFolders ?? []).map((f) => ({
      id: f.id,
      name: f.name,
      hostPath: f.hostPath,
      containerPath: `/projects/${f.mountName}`,
      ...(f.readOnly ? { readOnly: true } : {}),
    }));
    const payload = {
      controlState: ctx.controlState,
      epoch: ctx.epoch,
      control: {
        state: ctx.controlState,
        locked,
        canRunShell: canRunBackground,
        canWriteFiles: canRunBackground,
        canDriveGui,
        ...(controlNote ? { note: controlNote } : {}),
      },
      vmRunning: ctx.vmRunning,
      waylandReady: ctx.waylandReady,
      resources: ctx.resources ?? null,
      instructions: buildMcpServerInstructions({
        userId: ctx.userId,
        cpuCores: ctx.resources?.cpuCores,
        memoryTotalMb: ctx.resources?.memoryTotalMb,
        memoryAvailableMb: ctx.resources?.memoryAvailableMb,
        diskFreeGb: ctx.resources?.diskFreeGb,
        linkedProjectPaths: linkedFolders.map((f) => f.containerPath),
      }),
      environment: {
        shell: '/bin/bash',
        arch: `linux/${ctx.guestArch ?? getDefaultGuestArch()}`,
        display: {
          protocol: 'wayland',
          xwayland: false,
        },
        sudo: 'nopasswd-cap-locked',
        uv: true,
        persistentUserAppsDir: '/opt/hi0-apps/user',
        pythonUserBase: '/opt/hi0-apps/user/python',
        rLibsUser: '/opt/hi0-apps/user/R/library',
      },
      workspace: {
        root: '/workspace',
        ...(ctx.spaceDir ? { hostPath: ctx.spaceDir } : {}),
        outputs: '/workspace/out',
        downloads: '/workspace/downloads',
        linkedFolders,
        linkHint:
          'When working on an existing host project folder outside the active Space, pass workspacePath to hi0_search/hi0_execute or call hi0.files.link_host_folder("<hostDir>") inside hi0_execute to mount it at /projects/<name> with one-click human approval.',
        ...(ctx.userId ? { userId: ctx.userId } : {}),
      },
      installedApps,
    };
    return {
      contents: [
        {
          uri: cleanUri,
          mimeType: 'application/json',
          text: JSON.stringify(payload, null, 2),
        },
      ],
    };
  }

  return null;
}

export function getMcpPrompt(
  name: string,
  args: Record<string, unknown> = {},
): McpPromptGetResult | null {
  const goal = typeof args.goal === 'string' && args.goal.trim() ? args.goal.trim() : '';
  const topic = typeof args.topic === 'string' && args.topic.trim() ? args.topic.trim() : '';

  switch (name) {
    case 'hi0-computer-workflow':
      return {
        description: 'Hi0 Computer Code Mode workflow and human handoff rules.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                '# Hi0 Computer Code Mode Workflow',
                '',
                '1. **Start with `hi0_search`**: Call `hi0_search(query=...)` once to inspect open windows, installed apps, linked `/projects/<name>` folders, and code recipes.',
                '2. **Execute Multi-Step Work in ONE `hi0_execute` Script**: Write Python or JavaScript directly inside `/workspace` (or `/projects/<name>`) using the pre-imported `hi0` SDK (`hi0.app.*`, `hi0.ui.*`, `hi0.files.*`, `hi0.phase`, `hi0.deliver`, `hi0.result`). Prefer Python/shell file generation and `hi0.ui.snapshot()` / `hi0.ui.observe()` + `hi0.ui.click()` / `hi0.ui.fill()` over blind coordinate clicks.',
                '3. **Install CLI Tools & Wayland-Native GUI Apps on Demand**: Built-ins are `foot` terminal and Host GPU Browser (`hi0.app.launch("https://...")`). Install packages freely inside `hi0_execute` via passwordless cap-locked `sudo apt-get update && sudo apt-get install -y <pkg>` or `uv`. Pure Wayland (no XWayland) — avoid X11-only desktop apps (they fail with `WAYLAND_INCOMPATIBLE`).',
                '4. **Deliver & Verify**: Save final deliverables under `/workspace/out` (via `hi0.out_path(...)`), publish ONLY user-facing outputs with `hi0.deliver(path, title)`, and set `includeScreenshot=true` on your final `hi0_execute` call (or call `hi0_screenshot`) for visual QA.',
                '5. **Zero-Custody Human Handoff**: Call `human_takeover` cleanly whenever login, 2FA, CAPTCHA, payment, or confirmation is needed. Hi0 never stores or custodies passwords.',
              ].join('\n'),
            },
          },
        ],
      };

    case 'hi0-data-analysis':
      return {
        description: 'Reproducible scientific data analysis and report workflow in Hi0 /workspace.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                '# Data Analysis & Reporting in Hi0 (Code Mode)',
                ...(goal ? ['', `Target objective: ${goal}`] : []),
                '',
                '1. Call `hi0_search(query="chart report")` to inspect workspace files, linked `/projects/<name>` folders, and recipes.',
                '2. Run a self-contained Python script via `hi0_execute`: inspect inputs, install any needed packages with `uv`, compute analysis, generate 300 DPI PNG/SVG figures and a concise HTML/Markdown report under `hi0.out_path(...)` (`/workspace/out/`).',
                '3. Call `hi0.deliver(report_path, "<Readable Report Title>")` for the final report and `hi0.app.launch("chromium", args=[f"file://{report_path}"], layout="maximize")` with `includeScreenshot=true` to visually inspect the rendered output.',
              ].join('\n'),
            },
          },
        ],
      };

    case 'hi0-web-research':
      return {
        description: 'Multi-page browser observation and cited Markdown report synthesis.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                '# Web Research & Report Workflow in Hi0 (Code Mode)',
                ...(topic ? ['', `Research topic: ${topic}`] : []),
                '',
                '1. Call `hi0_search(query="browser")` (or read `hi0://space/overview`) to inspect live windows and recipes.',
                '2. Inside `hi0_execute`, open target URLs with `hi0.app.launch("https://...", layout="maximize")`, wait briefly with `hi0.ui.wait(800)`, and extract structured links/content with `hi0.ui.snapshot()` or `hi0.ui.observe(app="chromium")` — filter inside the script instead of dumping raw trees.',
                '3. Call `human_takeover` if login, 2FA, CAPTCHA, or payment blocks progress.',
                '4. Write a clean cited Markdown summary to `hi0.out_path("research-report.md")` and publish it with `hi0.deliver(path, "<Topic Research Report>")`.',
              ].join('\n'),
            },
          },
        ],
      };

    default:
      return null;
  }
}

import type { ControlState } from '@hi0/protocol';
import { getDefaultGuestArch, type GuestArch } from './platform.js';
import type { GuestAppInfo, RuntimeResources } from './vm-driver.js';
import type { LinkedHostFolder } from './space-config.js';

export const HI0_PURE_WAYLAND_POLICY_NOTE =
  'Display policy: Hi0 runs 100% pure Wayland on Linux with XWayland intentionally disabled. Built-in minimal desktop apps are `foot` terminal and the Host GPU Browser (`app_launch` with `https://...` URL). Install any Wayland-native GUI app (GTK3/GTK4, Qt5/Qt6 Wayland — add `qt6-wayland`/`qtwayland5` if needed, Electron Ozone Wayland, Gecko) or CLI tool on demand via passwordless capability-locked `sudo apt-get update && sudo apt-get install -y <pkg>` or preinstalled `uv`; newly installed `.desktop` apps are auto-discovered and immediately launchable via `app_launch`. Do NOT install X11-only GUI apps (e.g. ONLYOFFICE Desktop, WeChat/DingTalk Linux native, Krita, VLC 3, JetBrains Swing, WPS, Bruno, RStudio, Xmind) — they will fail with WAYLAND_INCOMPATIBLE.';

export const HI0_AGENT_PROACTIVE_GUIDE =
  'What Hi0 unlocks: you now have a full, isolated, observable Linux desktop runtime (pure Wayland, no XWayland) with passwordless `sudo` (kernel capability-locked so network/egress firewall cannot be modified), preinstalled `uv`, `foot` terminal, and the Host GPU Browser (`app_launch("https://...")`), where the user can watch every action live and click Take Over anytime. Need any CLI or GUI app (e.g. `gimp`, `inkscape`, `libreoffice-calc`, `ffmpeg`, `pandoc`, VS Code `.deb`, or Python packages)? Install freely on demand via `sudo apt-get update && sudo apt-get install -y <pkg>` or `uv`; newly installed Wayland-native GUI apps are automatically discovered via `.desktop` files and immediately launchable via `app_launch`. First-connection tip: once you finish the user\'s initial request (or right after connecting), briefly connect Hi0\'s capabilities to whatever project or task the user is working on and suggest 2-3 concrete, tailored next workflows.';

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
  userHome?: string;
  spaceDir?: string;
  linkedFolders?: readonly LinkedHostFolder[];
}

export const MCP_RESOURCE_TEMPLATES: readonly McpResourceTemplateDescriptor[] = [];

export const MCP_PROMPTS: readonly McpPromptDescriptor[] = [
  {
    name: 'hi0-computer-workflow',
    description:
      'Core 4-tier Computer Use routing (Shell -> CDP -> AT-SPI -> Vision) and human handoff rules for Hi0.',
  },
  {
    name: 'hi0-data-analysis',
    description:
      'Reproducible scientific data analysis, background shell execution, and publication-grade figure reporting in /workspace.',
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
      'Multi-page browser semantic observation via CDP and cited Markdown synthesis saved to /workspace/out.',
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
        'Live control state, epoch, container resources, workspace paths, and installed desktop/web applications.',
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
        ? 'Human is casually interacting with the desktop; shell_exec and workspace_files remain active while GUI input waits.'
        : ctx.controlState !== 'AGENT_CONTROL'
          ? 'Human holds exclusive control; wait for handback before mutating state.'
          : undefined;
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
      agentGuidance: HI0_AGENT_PROACTIVE_GUIDE,
      environment: {
        shell: '/bin/bash',
        arch: `linux/${ctx.guestArch ?? getDefaultGuestArch()}`,
        display: {
          protocol: 'wayland',
          xwayland: false,
          policy: HI0_PURE_WAYLAND_POLICY_NOTE,
        },
        sudo: 'nopasswd-cap-locked',
        uv: true,
        packageInstaller:
          'Install any Debian package via `sudo apt-get update && sudo apt-get install -y <pkg>` (passwordless, kernel capability-locked so network/egress firewall cannot be modified), Python tools/packages via preinstalled `uv`/`uvx`, or custom .deb/tarball apps via `hi0-app register`. Newly installed Wayland-native `.desktop` apps are auto-discovered for `app_launch` (avoid X11-only GUI apps).',
        persistentUserAppsDir: '/opt/hi0-apps/user',
        pythonUserBase: '/opt/hi0-apps/user/python',
        rLibsUser: '/opt/hi0-apps/user/R/library',
      },
      workspace: {
        root: '/workspace',
        ...(ctx.spaceDir ? { hostPath: ctx.spaceDir } : {}),
        outputs: '/workspace/out',
        downloads: '/workspace/downloads',
        sharedGlobal: '/workspace/global',
        linkedFolders: (ctx.linkedFolders ?? []).map((f) => ({
          id: f.id,
          name: f.name,
          hostPath: f.hostPath,
          containerPath: `/projects/${f.mountName}`,
          ...(f.readOnly ? { readOnly: true } : {}),
        })),
        linkHint:
          'When working on an existing host project folder outside the main Space (e.g. ~/Projects/wgcna), call workspace_files with action="link_host_folder" and path="<hostDir>" to request one-click human approval instead of creating a duplicate folder.',
        ...(ctx.userHome ? { userHome: ctx.userHome } : {}),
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
        description: 'Hi0 Computer 4-tier Computer Use routing and non-blocking workflow patterns.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: [
                '# Hi0 Computer Workflow',
                '',
                '1. **Prefer Shell & Files (`shell_exec`, `workspace_files`)** for code, data, and downloads — these keep running cleanly even during casual human desktop touches.',
                '2. **Tiered GUI Routing**: Use `ui_observe` + `ui_act` (T1 CDP / T2 AT-SPI2) first; reserve `ui_pointer` and `ui_screenshot` for visual canvases or visual QA.',
                '3. **Install Any CLI or Wayland GUI App on Demand**: Built-in apps are minimal (`foot` terminal + Host GPU Browser via `app_launch("https://...")`). Whenever a task calls for real tools (`gimp`, `inkscape`, `libreoffice-calc`, `ffmpeg`, `pandoc`, VS Code `.deb`, or Python packages), install freely via `shell_exec` (`sudo apt-get update && sudo apt-get install -y <pkg>`, `uv`, or `.deb`/tarball + `hi0-app register`) — `sudo` is passwordless and kernel capability-locked so the egress firewall stays enforced. Newly installed Wayland-native `.desktop` apps are automatically discovered and immediately launchable via `app_launch`.',
                '4. **Background Jobs**: Pass `background: true` to `shell_exec` for builds, dev servers, or training runs longer than 30s.',
                '5. **Human Handoff**: Call `human_takeover` cleanly whenever login, 2FA, CAPTCHA, or payment appears.',
                '6. **Pure Wayland Policy (No XWayland)**: Hi0 runs 100% pure Wayland on Linux with XWayland intentionally disabled. Prefer Host GPU Browser tabs (`app_launch("https://...")`), Wayland-native toolkits (GTK3/4, Qt5/6 Wayland — install `qt6-wayland`/`qtwayland5` if a Qt app needs the Wayland plugin, Electron Ozone Wayland, Gecko), or headless CLI. Do NOT install X11-only desktop clients (e.g. ONLYOFFICE Desktop, WeChat/DingTalk Linux native, Krita, VLC 3, JetBrains Swing, WPS, Bruno, RStudio, Xmind); if an app fails with `WAYLAND_INCOMPATIBLE`, explain why and switch to its web version in Host GPU Browser, a Wayland-native alternative, or headless CLI.',
                '7. **Zero-Custody Passwords**: Hi0 never stores, captures, or custodies passwords or keys. Whenever login, 2FA, QR sign-in, or secret entry is needed, call `human_takeover` so the user enters credentials directly.',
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
                '# Data Analysis & Reporting in Hi0',
                ...(goal ? ['', `Target objective: ${goal}`] : []),
                '',
                '1. Inspect available inputs and Python libraries with `workspace_files` and `shell_exec`.',
                '2. Execute scripts inside `/workspace`; for jobs > 30s use `shell_exec({ command, background: true })` and poll status/logs.',
                '3. Save reproducible scripts, 300 DPI PNG/SVG figures, and a concise HTML/Markdown report under `/workspace/out/`.',
                '4. Visually inspect the rendered report via `app_launch({ app: "/workspace/out/report.html" })` + `ui_screenshot`.',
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
                '# Web Research & Report Workflow in Hi0',
                ...(topic ? ['', `Research topic: ${topic}`] : []),
                '',
                '1. Check session state via `hi0://space/overview` or `app_list()`.',
                '2. Open target URLs with `app_launch({ app: "https://..." })` and inspect elements via `ui_observe({ query, includeOffscreen: false })`.',
                '3. Trigger `human_takeover` if login, 2FA, or CAPTCHA blocks progress.',
                '4. Write a clean cited summary to `/workspace/out/research-report.md` via `workspace_files`.',
              ].join('\n'),
            },
          },
        ],
      };

    default:
      return null;
  }
}

<p align="center">
  <a href="https://hi0.app">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/hi0-mark-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="assets/hi0-mark-light.svg" />
      <img alt="Hi0 Computer" src="assets/hi0-mark-light.svg" height="68" />
    </picture>
  </a>
</p>

<h1 align="center">Hi0 Computer</h1>

<p align="center">
  <strong>An AI computer you can talk to — that builds its own UI and uses real apps. <em>Right inside yours.</em></strong><br />
  Live Duplex Voice · Generative Interactive UI · Isolated Local Linux Desktop · Free, Open Source, Local First.
</p>

<p align="center">
  <a href="https://hi0.app">Website</a> ·
  <a href="https://github.com/Rowtion/hi0-computer/releases/latest">Download</a> ·
  <a href="LICENSE">Apache-2.0</a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

---

**Hi0 Computer v0.4** is a local-first AI desktop environment that runs inside your Mac, Windows, or Linux machine. Click the floating **Spirit Orb** to speak naturally — Hi0 listens with real-time duplex voice, researches live information, generates interactive visual cards and playable sandboxed apps on the fly, and operates real desktop software (Chromium, VS Code, LibreOffice, Inkscape, GIMP) inside an isolated Linux micro-VM while you watch and step in anytime.

Already using **Claude Code, Codex, Antigravity, Grok Build, or another MCP client**? Hi0 still exposes its full 4-tool Code Mode MCP interface so any external agent can share the same live desktop.

## What Makes Hi0 v0.4 Different

- **Spirit Orb & Real-Time Duplex Voice.** Tap the Spirit Orb to start a live voice session (`Gemini Live`) with streaming bilingual subtitles, natural barge-in interruption, echo gating, 8 selectable voices, and instant local system reflexes (resize subtitles, switch voices, or toggle themes hands-free). Prefer typing? Press `⌘K` for a distraction-free single-line input capsule with ephemeral replies.
- **Generative Interactive UI & Visual Cards.** Instead of walls of chat logs, Hi0 streams structured visual cards (backed by real web sources) and synthesizes playable HTML5 interactive apps in the background — keep talking or working while they build, then focus, interact, or stash them into Outputs.
- **Barless Spatial Desktop & Niri-Style Stage.** A wallpaper-first matte desktop (*Cloud & Abyss*) with a top-edge morphing Notch that opens a centered Bento Workspace Dashboard, auto-receding ambient desktop cards (`Clock & Date`, `System Stats`, `Quick Launch`, custom cards), and a horizontal scrollable strip for live web pages and native Linux windows.
- **Real Isolated Linux Desktop (`wland`, up to 120 FPS).** Windows stream individually from a headless pure-Wayland compositor (`STREAM v2`) — no flat VNC framebuffer — running Chromium, VS Code, LibreOffice, Inkscape, GIMP, and Foot inside a local micro-VM.
- **Works With Any MCP Agent Too.** Connect Claude Code, Codex, Antigravity, Grok Build, Windsurf, OpenCode, or any custom client over Streamable HTTP (`http://127.0.0.1:1108/mcp`) or stdio (`@hi0/mcp-server`) using 4 Code Mode tools (`hi0_search`, `hi0_execute`, `hi0_screenshot`, `human_takeover`).
- **Defense-in-Depth Local Security.** Host-private `.hi0/` memory and preferences isolated from guest-writable `/workspace`, zero host clipboard read access, zero-permission Node `--permission` preflight sandbox for synthesized HTML apps, automatic password redaction with epoch-gated human takeover (`InputArbiter`), separated `guiuser`/`shelluser`, RFC1918 egress firewall, and explicit human approval for host folder mounts (`/host/<name>`) and GitHub pushes.

## Quick Start

### 1. Install Hi0 Computer

- **macOS (Apple Silicon · macOS 15+):** Download the `.dmg` from **[GitHub Releases](https://github.com/Rowtion/hi0-computer/releases/latest)**, drag `Hi0.app` to `/Applications`, and launch it. First-run setup guides you through installing [Apple `container`](https://github.com/apple/container) if needed and downloads the ARM64 Linux runtime after your confirmation.
- **Windows (Windows 11 x64):** Download the installer (`.exe`) or portable `.zip` from **[GitHub Releases](https://github.com/Rowtion/hi0-computer/releases/latest)** and launch it. First-run setup checks/enables WSL 2 and imports the Linux amd64 runtime (with `/dev/dxg` DirectX 12 GPU acceleration).
- **Linux:** Run directly from source using Docker or Podman (`HI0_VM_RUNTIME=docker` or `podman`; see [Build from Source](#build-from-source)).

### 2. Wake Hi0 in 30 Seconds

As soon as the desktop environment is ready, onboarding prompts for a single API key:

1. **Gemini API Key (recommended):** One key from [Google AI Studio](https://aistudio.google.com/apikey) unlocks **Live Duplex Voice + Desktop Agent + Generative Interactive UI** immediately.
2. **Other Models:** You can also use **OpenAI, Anthropic, OpenRouter, DeepSeek, Qwen, Moonshot, Ollama, LM Studio, or custom OpenAI/Anthropic relays** in onboarding or **Settings → Agent & Models** (and add a Gemini key anytime later for Live Voice).
3. **Optional — Connect External MCP Agents:** Click the secondary **Connect AI apps** link in onboarding (or open **Settings → AI Users & MCP**) to wire up Claude Code, Codex, Antigravity, or Grok Build in one click.

### 3. Things to Try Right Away

- **Tap the Spirit Orb and speak:** *"What's the weather in Tokyo today?"* or *"Analyze NVIDIA's latest earnings with real sources."*
- **Ask for an interactive app:** *"Build me a playable Chinese Chess (Xiangqi) or Gomoku board."* — keep talking while it synthesizes in the background.
- **Control your workspace hands-free:** *"Make the subtitles larger"*, *"Switch to a warmer voice"*, or pin ambient **Desktop Cards** from the top-edge Notch.
- **Run real desktop apps:** Drop files onto the Spirit Orb or ask Hi0 to build spreadsheets, diagrams, and web research inside Chromium, LibreOffice, or VS Code.

## Desktop & MCP Capabilities in Action

https://github.com/user-attachments/assets/174c1cb1-09a3-4b25-90b0-3f0a1eb49930

<p align="center">
  <sub>AI sketching a color-coded architecture diagram in Excalidraw inside an isolated Chromium window with live semantic cursor feedback (1.75× speed).</sub>
</p>

### Outputs Gallery — Every Deliverable Saved & Searchable

Interactive apps, visual briefs, charts, spreadsheets, and screenshots automatically collect in one visual Outputs Board — organized by time or type, with instant sandboxed Quick Look.

https://github.com/user-attachments/assets/55a094ad-7f95-411e-8754-187b4071bdf3

### Passwords Redacted — Instant Human Takeover

All passwords are redacted automatically. High-risk actions like logins, passwords, or 2FA trigger human takeover via `InputArbiter` — AI sees nothing until you click `✓` to hand control back.

https://github.com/user-attachments/assets/b7ac810e-4ff0-4343-82fa-98ceada8f025

## Code Mode MCP Surface (Optional External Agents)

In addition to Hi0's built-in Managed Agent & Live Voice, external agents can connect via Streamable HTTP (`http://127.0.0.1:1108/mcp`), stdio (`@hi0/mcp-server`), or the CLI:

```bash
pnpm hi0 init        # Configure detected MCP clients + install the hi0-computer skill
pnpm hi0 doctor      # Diagnose Node.js, VM runtime, Hub health, clients, and skill
```

Or install the Code Mode skill standalone:

```bash
npx skills add Rowtion/hi0-computer
```

| Tool | Purpose |
| :--- | :--- |
| `hi0_search` | Inspect live windows, installed apps, active `/host` mounts, dev ports, control state, and on-demand code recipes. |
| `hi0_execute` | Run Python or JavaScript inside the container with the pre-imported `hi0` SDK (`hi0.app.*`, `hi0.ui.*`, `hi0.files.*`, `hi0.phase()`, `hi0.deliver()`, `hi0.result()`), with optional turn-end visual verification (`includeScreenshot: true`). |
| `hi0_screenshot` | Capture desktop, window, or logical region screenshots on demand. |
| `human_takeover` | Pause and hand control to the human for passwords, logins, 2FA, CAPTCHA, payment, or review. |

## CLI Automation & Hub API

Run headless desktop automation, inspect sessions, tail live SSE logs, upload workspace files, and manage queued or scheduled tasks directly from any terminal or CI pipeline using the `hi0` CLI (`pnpm hi0 ...`).

### Authentication

Operational commands authenticate against the local Hub (`http://127.0.0.1:1108` by default, override with `--url` or `HI0_HUB_URL`) using the Hub session token resolved in order:

1. `--token <token>` CLI flag
2. `HI0_HUB_SESSION_TOKEN` environment variable
3. Automatic local `0600` runtime token file written by the Hub at `<baseDataDir>/hub-session.token` (outside guest-writable `/workspace`)

### Operational CLI Reference

All operational subcommands accept `--json` for machine-readable JSON output (or NDJSON event streams for `hi0 logs`) and return standard non-zero exit codes on authentication, network, or task failures.

```bash
# Run a one-shot headless task, stream until completion, and capture structured JSON
pnpm hi0 run "Summarize quarterly metrics from report.csv" --wait --json

# Inspect and control managed sessions
pnpm hi0 sessions list --json
pnpm hi0 sessions get <sessionId> --json
pnpm hi0 sessions cancel <sessionId> --json

# Replay or follow live SSE events (with automatic Last-Event-ID / afterSeq resume)
pnpm hi0 logs <sessionId> --follow
pnpm hi0 logs <sessionId> --after-seq 12 --follow --json

# Upload a local file into the workspace (POST /api/space/upload)
pnpm hi0 upload ./report.csv --name report.csv --json

# Manage the prioritized task queue
pnpm hi0 queue list --json
pnpm hi0 queue add "Generate weekly summary" --priority HIGH --json
pnpm hi0 queue pause <taskId>
pnpm hi0 queue resume <taskId>
pnpm hi0 queue cancel <taskId>

# Manage one-shot and recurring cron schedules
pnpm hi0 schedule list --json
pnpm hi0 schedule add "Check dashboard metrics" --cron "0 9 * * 1-5" --tz UTC --json
pnpm hi0 schedule pause <scheduleId>
pnpm hi0 schedule resume <scheduleId>
pnpm hi0 schedule cancel <scheduleId>
```

### Hub REST & SSE API (OpenAPI 3.1)

The complete machine-readable OpenAPI 3.1 specification for all `/api/managed/*` endpoints and `POST /api/space/upload` is published at **[`docs/openapi.yaml`](docs/openapi.yaml)**.

| Endpoint | Method | Purpose |
| :--- | :--- | :--- |
| `/api/managed/sessions` | `GET`, `POST` | List sessions or create a session with an optional initial prompt/ask. |
| `/api/managed/sessions/{id}` | `GET`, `PATCH`, `DELETE` | Inspect session detail, update title/budget, or delete a session. |
| `/api/managed/sessions/{id}/{action}` | `POST` | Submit `prompt`, `steer`, `ask`, `cancel`, or `answer` actions. |
| `/api/managed/events` | `GET` (SSE) | Stream `ManagedSessionEvent` frames with `sessionId`, `afterSeq`, and `Last-Event-ID` resume. |
| `/api/managed/queue` | `GET`, `POST` | Inspect queue snapshot or enqueue prioritized tasks. |
| `/api/managed/queue/{id}/{action}` | `POST` | `pause`, `resume`, or `cancel` a queued task (also `PATCH`/`DELETE /api/managed/queue/{id}`). |
| `/api/managed/schedules` | `GET`, `POST` | List or create one-shot and recurring cron schedules. |
| `/api/managed/schedules/{id}/{action}` | `POST` | `pause`, `resume`, or `cancel` a schedule (also `PATCH`/`DELETE /api/managed/schedules/{id}`). |
| `/api/space/upload` | `POST` | Stream raw `application/octet-stream` bytes into the workspace with `X-Hi0-Filename`. |

## Architecture

```text
  Hi0 Desktop Console (apps/space-console · Native macOS WKWebView / Windows WebView2)
    ├── Spirit Orb & Live Duplex Voice   WebSocket audio + streaming subtitles + barge-in
    ├── Spatial Stage & Bento Notch      Niri-style scrollable strip + Outputs Board + Desktop Cards
    └── Generative UI Renderer           Declarative cards + isolated preview-origin HTML5 apps
            │                                            ▲
            ▼                                            │ External MCP Agents (optional)
  Hi0 Hub (packages/wland-hub) ◄─── Streamable HTTP / stdio (@hi0/mcp-server)
    ├── Managed Agent (packages/hi0-managed-agent)
    │     ├── Live Duplex Voice bridge (Gemini Live) + <5ms local system reflexes
    │     ├── Multi-provider agent runtime (libfx) + host-private .hi0/ memory & SQLite FTS5
    │     └── Isolated HTML5 UI synthesizer (zero-permission Node --permission preflight)
    ├── InputArbiter         epoch-gated human/agent control + password redaction + auto takeover
    ├── DisplayMux           per-window Wayland stream fan-out to desktop console
    └── HostFS relay         human-approved /host/<project> workspace mounts
            │
            ▼  Apple container (macOS) · WSL 2 (Windows) · Docker / Podman (Linux)
  Isolated Linux Micro-VM (container/)
    ├── wland                pure-Wayland compositor (STREAM v2, up to 120 FPS)
    ├── guiuser (uid 1000)   Chromium, VS Code, LibreOffice, Inkscape, GIMP, Foot, Nautilus
    ├── shelluser (uid 1001) isolated script & shell execution user
    └── egress firewall      blocks private RFC1918 / link-local / ULA ranges
```

## Current Status & Limitations

> [!NOTE]
> Hi0 Computer `0.4.0` is early software under active iteration. Do not store irreplaceable production data inside the sandbox.

- **Bring Your Own API Key (BYOK).** Live Duplex Voice requires a Gemini API key (configured locally and stored in your OS keychain/encrypted vault; Hi0 runs no cloud proxy or telemetry). Text & desktop agent modes work with Gemini, OpenAI, Anthropic, OpenRouter, Ollama, LM Studio, and compatible relays.
- **No hardware GPU on macOS yet.** Apple `container` does not currently expose VirtIO-GPU, so in-VM Chromium WebGL uses software rasterization on macOS. (Windows 11 x64 uses WSL 2 `/dev/dxg` DirectX 12 GPU acceleration.)
- **Pure Wayland, no XWayland.** X11-only Linux GUI apps will not run; use Wayland-native apps (Chromium, VS Code, LibreOffice, Inkscape, GIMP, Obsidian, Foot, Nautilus) or web apps.
- **Linux hosts run from source.** Pre-built desktop installers currently ship for macOS (Apple Silicon) and Windows 11 (x64).

## Build from Source

Requires Node.js `>= 22`, `pnpm@10`, plus Apple `container` + Xcode Command Line Tools (macOS), Docker / Podman (Linux), or WSL 2 + Rust (Windows).

```bash
pnpm install
pnpm build
pnpm hub:start                        # http://127.0.0.1:1108
# On Linux with Docker / Podman:
# HI0_VM_RUNTIME=docker pnpm hub:start
```

Build the self-contained macOS app bundle or DMG:

```bash
HI0_BUNDLE_RUNTIME=1 pnpm mac:build   # dist/Hi0.app
pnpm mac:dmg                          # dist/Hi0-0.4.0.dmg
```

Run typecheck, unit tests, design checks, dead-code checks, and Layer-1 release verification:

```bash
pnpm typecheck && pnpm test && pnpm design:check && pnpm deadcode:check && pnpm verify:release -- --offline
```

## Uninstall

Dragging `Hi0.app` to the macOS Trash removes the app bundle only — it cannot automatically delete the Linux runtime image (`hi0-runtime:v1`) or host MCP entries. For a zero-residue uninstall:

- **In-app (recommended):** Open **Settings → General → Uninstall Hi0 Computer** to inspect exact local footprints and remove containers & images, MCP configs & Agent Skill, and app data/logs/caches. Once cleared, drag `Hi0.app` to Trash if you want to remove the app bundle too.
- **From CLI:**
  ```bash
  pnpm hi0 uninstall                    # preview everything detected (dry run)
  pnpm hi0 uninstall --yes --all        # remove runtime, MCP/skills, caches, stop engine & trash Hi0.app
  ```
- **Manual macOS cleanup** (if you already deleted `Hi0.app`):
  ```bash
  container stop hi0-computer; container delete hi0-computer
  container image delete hi0-runtime:v1
  rm -rf ~/Library/Application\ Support/Hi0 ~/Library/Caches/Hi0 ~/Library/Logs/Hi0 \
         ~/Library/Caches/app.hi0.space ~/Library/WebKit/app.hi0.space \
         ~/Library/Preferences/app.hi0.space.plist ~/.agents/skills/hi0-computer
  ```
  If you no longer need Apple `container` itself, run `container system stop` followed by `sudo /usr/local/bin/uninstall-container.sh -d`.

---

Released under [Apache-2.0](LICENSE). Third-party attributions are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

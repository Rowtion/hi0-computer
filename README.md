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
  <strong>Give any AI a computer to use. <em>Right inside yours.</em></strong><br />
  A software computer, as computer software. · Free, Open Source, Local First.
</p>

<p align="center">
  <a href="https://demo.hi0.app">Live Demo</a> ·
  <a href="https://hi0.app">Website</a> ·
  <a href="https://github.com/Rowtion/hi0-computer/releases/latest">Download</a> ·
  <a href="LICENSE">Apache-2.0</a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

---

https://github.com/user-attachments/assets/174c1cb1-09a3-4b25-90b0-3f0a1eb49930

<p align="center">
  <sub>AI sketching a color-coded architecture diagram in Excalidraw with live semantic cursor feedback (1.75× speed, model thinking pauses trimmed).</sub>
</p>

Most AI agents don't ship with built-in computer use — or they have to hijack your host mouse and keyboard to touch GUI apps. **Hi0 Computer** gives any MCP-compatible agent (Claude Code, Codex, Grok Build, Antigravity, Windsurf, OpenCode, OpenClaw, Gemini CLI, DeepSeek Harness, or your own custom client) a full, isolated Linux desktop running locally on your machine.

Instead of running blind in headless scripts or burning dozens of LLM turns clicking pixel by pixel, agents drive real desktop apps (Chromium, VS Code, LibreOffice, Inkscape, GIMP, and more) through a 4-tool Code Mode MCP interface while you watch every window live and step in with one click whenever needed.

## Why Hi0 Computer

- **Computer use for any MCP agent.** Any agent that speaks MCP immediately gains full GUI and desktop control — no vendor lock-in, no cloud subscription. Hi0 Computer auto-detects your installed local AI clients and connects in one click.
- **Passwords redacted. AI sees nothing.** All passwords are redacted automatically. High-risk actions like entering passwords, logins, or 2FA automatically trigger human takeover via an epoch-gated `InputArbiter` — the AI sees nothing until you click `✓` to hand control back, and stale pre-interruption element refs are invalidated automatically.
- **Every action visible, every output saved.** Follow every click, command, screenshot, and generated file in real time through the Dynamic Island and Activity inspector.
- **Pure Wayland per-window streaming, no VNC.** Windows stream directly from a headless Wayland compositor (`wland`, STREAM v2, up to 120 FPS) as independent surfaces rather than a single flat framebuffer.
- **Code Mode MCP (4 tools, 10–40× fewer turns).** Agents run Python or JavaScript inside the container with a pre-imported `hi0` SDK — querying Chromium/Electron DOM over private CDP and GTK/Qt trees over AT-SPI2 before pixels, generating deliverables with native libraries (`openpyxl`, `matplotlib`, `Pillow`, `python-docx`, `soffice`), and keeping UI loops local instead of flooding chat context.
- **Defense-in-depth local isolation.** Separate `guiuser` (uid 1000) and `shelluser` (uid 1001) inside the micro-VM, an egress firewall blocking RFC1918 / link-local / ULA private ranges, explicit human approval before mounting any new host folder under `/host/<name>`, and strict same-port Origin/CSRF checks.

## See It in Action

### Every action visible — Live Dynamic Island

Follow every click, command, and active phase straight from the Dynamic Island without breaking your flow.

https://github.com/user-attachments/assets/800af56c-4572-480b-af8f-7feb99df0bfb

### Every output saved — Outputs Gallery

Dashboards, diagrams, charts, spreadsheets, and briefs from Grok Build, Antigravity, Codex, or any MCP agent land in one visual gallery — organized by time, agent, or file type.

https://github.com/user-attachments/assets/55a094ad-7f95-411e-8754-187b4071bdf3

### Passwords redacted. AI sees nothing. — Instant Human Takeover

All passwords are redacted automatically. High-risk actions like entering passwords, logins, or 2FA automatically trigger human takeover — the AI sees nothing until you click `✓` to hand control back.

https://github.com/user-attachments/assets/b7ac810e-4ff0-4343-82fa-98ceada8f025

## Quick Start

### 1. Install Hi0 Computer

- **macOS (Apple Silicon · macOS 15+):** Download the Apple-notarized `.dmg` from **[GitHub Releases](https://github.com/Rowtion/hi0-computer/releases/latest)**, drag `Hi0.app` to `/Applications`, and launch it. First-run setup guides you through installing [Apple `container`](https://github.com/apple/container) if needed, downloads the ARM64 Linux runtime after your confirmation, and opens the desktop.
- **Windows (Windows 11 x64):** Download the installer (`.exe`) or portable ZIP from **[GitHub Releases](https://github.com/Rowtion/hi0-computer/releases/latest)** and launch it. First-run setup checks/enables WSL 2, imports the Linux amd64 runtime (with `/dev/dxg` DirectX 12 GPU acceleration), and opens the desktop.
- **Linux:** Run directly from source using Docker or Podman (`HI0_VM_RUNTIME=docker` or `podman`; see [Build from Source](#build-from-source)).

### 2. Connect Any MCP Agent

Pick whichever flow fits your setup:

1. **One-click in-app connect (recommended):** Click the **Dynamic Island** (or open **Settings → AI Users & Connections**) to auto-detect your local AI clients and connect them in one click — or create a custom MCP client token inline.
2. **CLI + official Agent Skill:**
   ```bash
   pnpm hi0 init        # Configure detected MCP clients + install the hi0-computer skill
   pnpm hi0 doctor      # Diagnose Node.js, VM runtime, Hub health, clients, and skill
   ```
   Or install the Code Mode skill standalone:
   ```bash
   npx skills add Rowtion/hi0-computer
   ```
3. **Manual Streamable HTTP MCP config:**
   ```json
   {
     "mcpServers": {
       "hi0": {
         "url": "http://127.0.0.1:17700/mcp"
       }
     }
   }
   ```

## Code Mode MCP Surface

Hi0 Computer exposes 4 tools over Streamable HTTP (`http://127.0.0.1:17700/mcp`) and stdio (`@hi0/mcp-server`):

| Tool | Purpose |
| :--- | :--- |
| `hi0_search` | Inspect live windows, installed apps, active `/host` mounts, dev ports, control state, and on-demand code recipes. |
| `hi0_execute` | Run Python or JavaScript inside the container with the pre-imported `hi0` SDK (`hi0.app.*`, `hi0.ui.*`, `hi0.files.*`, `hi0.phase()`, `hi0.deliver()`, `hi0.result()`), with optional turn-end visual check (`includeScreenshot: true`). |
| `hi0_screenshot` | Capture desktop, window, or logical region screenshots on demand. |
| `human_takeover` | Pause and hand control to the human for passwords, logins, 2FA, CAPTCHA, payment, or review. |

One-turn `hi0_execute` example (generate file → open on live desktop → publish deliverable):

```python
import os, openpyxl

hi0.phase("Build Q3 revenue model")
out_dir = os.getcwd() if os.getcwd().startswith("/host/") else "/workspace/out"
os.makedirs(out_dir, exist_ok=True)
out = os.path.join(out_dir, "q3_revenue.xlsx")

wb = openpyxl.Workbook()
ws = wb.active
ws.append(["Channel", "Q1", "Q2", "Q3", "Total"])
ws.append(["Self-Serve", 120000, 148000, 185000, "=SUM(B2:D2)"])
wb.save(out)

hi0.phase("Open in LibreOffice Calc")
hi0.app.launch("libreoffice-calc", args=[out], layout="maximize")
hi0.deliver(out, "Q3 Revenue Model")
hi0.result({"file": out})
```

## Architecture

```text
Any MCP Client (Claude Code, Codex, Grok Build, Antigravity, OpenClaw, Custom, ...)
        │  Streamable HTTP (http://127.0.0.1:17700/mcp) or stdio (@hi0/mcp-server)
        ▼
  Hi0 Hub (packages/wland-hub)
    ├── InputArbiter         epoch-gated human/agent control + password redaction + auto takeover
    ├── DisplayMux           per-window Wayland stream fan-out to desktop console
    ├── Code Mode bridge     in-container Python/JS runner with pre-imported `hi0` SDK
    └── HostFS relay         human-approved `/host/<project>` workspace mounts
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
> Hi0 Computer is early experimental software under rapid iteration. Do not store irreplaceable production data inside the sandbox.

- **No hardware GPU on macOS yet.** Apple `container` does not currently expose VirtIO-GPU, so Chromium WebGL and heavy 3D canvases use software rasterization on macOS. (Windows 11 x64 uses WSL 2 `/dev/dxg` DirectX 12 GPU acceleration.)
- **Pure Wayland, no XWayland.** X11-only Linux GUI apps will not run; use Wayland-native apps (Chromium, VS Code, LibreOffice, Inkscape, GIMP, Obsidian, Foot, Nautilus) or web apps.
- **Linux hosts run from source.** Pre-built desktop installers currently ship for macOS (Apple Silicon) and Windows 11 (x64).

## Build from Source

Requires Node.js `>= 22`, `pnpm@10`, plus Apple `container` + Xcode Command Line Tools (macOS), Docker / Podman (Linux), or WSL 2 + Rust (Windows).

```bash
pnpm install
pnpm build
pnpm hub:start                        # http://127.0.0.1:17700
# On Linux with Docker / Podman:
# HI0_VM_RUNTIME=docker pnpm hub:start
```

Build the self-contained macOS app bundle or DMG:

```bash
HI0_BUNDLE_RUNTIME=1 pnpm mac:build   # dist/Hi0.app
pnpm mac:dmg                          # dist/Hi0-*.dmg
```

Run typecheck, unit tests, and design checks:

```bash
pnpm typecheck && pnpm test && pnpm design:check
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

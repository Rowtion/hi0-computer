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
  <strong>让任何 AI 都能用上电脑。<em>就跑在你的电脑里。</em></strong><br />
  像普通软件一样打开的虚拟电脑 · 免费、开源、本地优先。
</p>

<p align="center">
  <a href="https://demo.hi0.app">在线 Demo</a> ·
  <a href="https://hi0.app">官网</a> ·
  <a href="https://github.com/Rowtion/hi0-computer/releases/latest">版本下载</a> ·
  <a href="LICENSE">Apache-2.0</a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

---

https://github.com/user-attachments/assets/174c1cb1-09a3-4b25-90b0-3f0a1eb49930

<p align="center">
  <sub>AI 在独立 Chromium 窗口中操作 Excalidraw 绘制架构图，语义节点与指针全程可见（1.75× 倍速，已剪辑模型思考过程）。</sub>
</p>

市面上大多数 AI Agent 并没有自带电脑操控（Computer Use）能力，或者只能直接抢占你本机的鼠标键盘。**Hi0 Computer** 让任何支持 MCP 的 Agent（Claude Code、Codex、Grok Build、Antigravity、Windsurf、OpenCode、OpenClaw、Gemini CLI、DeepSeek Harness 或你自己的客户端）立刻拥有一台独立隔离的本地 Linux 图形电脑。

Agent 不必在无头脚本里盲跑，也不用消耗几十轮大模型调用逐像素乱点——它通过精简的 4 工具 Code Mode MCP 直接操作真实桌面软件（Chromium、VS Code、LibreOffice、Inkscape、GIMP 等），你可以实时看到每一个窗口，遇到敏感操作时一键接管。

## 核心特点

- **让任何支持 MCP 的 AI 获得 Computer Use。** 原本没有桌面操控能力的 Agent，只要支持 MCP 就能直接接进 Hi0 Computer 用上完整电脑——无需绑定特定模型，无需租用云主机；自动探测本机 AI 客户端，一键即可接入。
- **密码自动去敏，AI 什么都看不到。** 所有密码默认自动去敏。遇到输入密码、登录、二次验证等高危行为时，基于 `epoch` 的 `InputArbiter` 会自动触发人类接管——整个过程 AI 什么都看不到，你输完点击 `✓` 无缝交回，打断前的旧元素引用自动失效。
- **每一步操作可见，每一份产物留存。** 通过顶部灵动岛与活动面板，实时追踪每一次点击、命令、截图与生成文件。
- **纯 Wayland 按窗口直出，告别 VNC。** 窗口由无头 Wayland 合成器（`wland`，STREAM v2，最高 120 FPS）按独立 Surface 流式呈现，不依赖整屏 VNC 帧缓冲。
- **Code Mode MCP（4 工具，轮次减少 10–40 倍）。** Agent 在隔离容器内运行预导入 `hi0` SDK 的 Python / JavaScript 脚本：先经私有 CDP 读取 Chromium / Electron DOM、经 AT-SPI2 读取原生 GTK / Qt 控件，再用原生库（`openpyxl`、`matplotlib`、`Pillow`、`python-docx`、`soffice`）高效交付，把 GUI 循环留在容器本地执行。
- **纵深本地隔离。** 微虚拟机内物理分离 `guiuser`（uid 1000）与 `shelluser`（uid 1001），内置出站防火墙阻断 RFC1918 / 链路本地 / ULA 私网段，挂载新的宿主机目录（`/host/<name>`）前须经人类显式批准，全链路严格校验同端口 Origin / CSRF。

## 实机演示

### 每一步操作，实时可见 — 灵动岛实时流

通过顶部灵动岛实时追踪每一次点击、命令与当前阶段，多 Agent 工作进度一目了然。

https://github.com/user-attachments/assets/800af56c-4572-480b-af8f-7feb99df0bfb

### 每一份产物，自动留存 — 产物白板

无论来自 Grok Build、Antigravity、Codex 还是任意 MCP 客户端，仪表盘、图表、架构图、表格与简报都会自动汇聚到统一产物画廊，按时间、Agent 或文件类型随时预览与定位。

https://github.com/user-attachments/assets/55a094ad-7f95-411e-8754-187b4071bdf3

### 密码自动去敏，AI 什么都看不到 — 即时人类接管

所有密码均自动去敏。遇到输入密码、登录、二次验证等高危行为时，系统会自动触发人类接管——整个过程 AI 什么都看不到，完成后点 `✓` 即可无缝交回。

https://github.com/user-attachments/assets/b7ac810e-4ff0-4343-82fa-98ceada8f025

## 快速开始

### 1. 安装 Hi0 Computer

- **macOS（Apple Silicon · macOS 15+）：** 从 **[GitHub Releases](https://github.com/Rowtion/hi0-computer/releases/latest)** 下载已通过 Apple 公证的 `.dmg`，将 `Hi0.app` 拖入 `/Applications` 并打开。首次引导会按需协助安装 [Apple `container`](https://github.com/apple/container)，经你确认后下载 ARM64 Linux 运行时并进入桌面。
- **Windows（Windows 11 x64）：** 从 **[GitHub Releases](https://github.com/Rowtion/hi0-computer/releases/latest)** 下载安装版 `.exe` 或便携版 `.zip` 并启动。首次引导会检测并配置 WSL 2，导入 Linux amd64 运行时（支持 `/dev/dxg` DirectX 12 GPU 加速）并进入桌面。
- **Linux：** 直接从源码配合 Docker 或 Podman 启动（`HI0_VM_RUNTIME=docker` 或 `podman`，见下方[从源码构建](#从源码构建)）。

### 2. 接入任意 MCP Agent

任选以下方式接入：

1. **应用内一键接入（推荐）：** 点击顶部**灵动岛**（或打开 **设置 → AI 用户与连接**），自动发现本机已安装的 AI 客户端并一键接入，也支持直接生成自定义 MCP 客户端连接令牌。
2. **命令行接入 + 官方 Agent Skill：**
   ```bash
   pnpm hi0 init        # 自动配置已检测到的 MCP 客户端并安装 hi0-computer Skill
   pnpm hi0 doctor      # 一键诊断 Node.js、VM 运行时、Hub 状态、客户端与 Skill
   ```
   也可以单独安装 Code Mode Skill：
   ```bash
   npx skills add Rowtion/hi0-computer
   ```
3. **手动配置 Streamable HTTP MCP：**
   ```json
   {
     "mcpServers": {
       "hi0": {
         "url": "http://127.0.0.1:17700/mcp"
       }
     }
   }
   ```

## Code Mode MCP 工具面

通过 Streamable HTTP（`http://127.0.0.1:17700/mcp`）或 stdio（`@hi0/mcp-server`）暴露精简的 4 工具 Code Mode 接口：

| 工具 | 作用 |
| :--- | :--- |
| `hi0_search` | 一次性查看在线窗口、已装软件、`/host` 挂载目录、开发端口、控制权状态及按需代码配方。 |
| `hi0_execute` | 在容器内运行预导入 `hi0` SDK 的 Python / JS 脚本（`hi0.app.*`、`hi0.ui.*`、`hi0.files.*`、`hi0.phase()`、`hi0.deliver()`、`hi0.result()`），可设 `includeScreenshot: true` 在同一轮完成视觉验收。 |
| `hi0_screenshot` | 按需截取桌面、单窗口或指定逻辑区域截图。 |
| `human_takeover` | 遇到密码、登录、2FA、验证码、支付或人工确认时暂停并交出控制权。 |

单轮 `hi0_execute` 示例（生成文件 → 真实桌面展示验收 → 发布交付物）：

```python
import os, openpyxl

hi0.phase("生成 Q3 收入模型")
out_dir = os.getcwd() if os.getcwd().startswith("/host/") else "/workspace/out"
os.makedirs(out_dir, exist_ok=True)
out = os.path.join(out_dir, "q3_revenue.xlsx")

wb = openpyxl.Workbook()
ws = wb.active
ws.append(["Channel", "Q1", "Q2", "Q3", "Total"])
ws.append(["Self-Serve", 120000, 148000, 185000, "=SUM(B2:D2)"])
wb.save(out)

hi0.phase("在 LibreOffice Calc 中展示验收")
hi0.app.launch("libreoffice-calc", args=[out], layout="maximize")
hi0.deliver(out, "Q3 收入模型")
hi0.result({"file": out})
```

## 架构概览

```text
任意 MCP 客户端 (Claude Code, Codex, Grok Build, Antigravity, OpenClaw, 自定义客户端, ...)
        │  Streamable HTTP (http://127.0.0.1:17700/mcp) 或 stdio (@hi0/mcp-server)
        ▼
  Hi0 Hub (packages/wland-hub)
    ├── InputArbiter         基于 epoch 的人机控制权仲裁 + 密码去敏 + 高危自动接管
    ├── DisplayMux           按独立窗口将 Wayland 画面分发到桌面控制台
    ├── Code Mode 桥接       容器内预导入 `hi0` SDK 的 Python / JS 执行引擎
    └── HostFS 中继          经人类审批的 `/host/<project>` 宿主机目录挂载
        │
        ▼  Apple container (macOS) · WSL 2 (Windows) · Docker / Podman (Linux)
  隔离 Linux 微虚拟机 (container/)
    ├── wland                纯 Wayland 合成器 (STREAM v2，最高 120 FPS)
    ├── guiuser (uid 1000)   Chromium, VS Code, LibreOffice, Inkscape, GIMP, Foot, Nautilus
    ├── shelluser (uid 1001) 与 GUI 物理隔离的脚本与命令执行账号
    └── 出站防火墙           默认阻断 RFC1918 / 链路本地 / ULA 私网段
```

## 当前状态与已知局限

> [!NOTE]
> Hi0 Computer 处于早期实验与高速迭代阶段，请勿在沙箱内长期存放不可替代的重要生产数据。

- **macOS 暂不支持硬件 GPU 直通。** Apple `container` 尚未开放 VirtIO-GPU，macOS 下 Chromium WebGL 与重度 3D 渲染走软件光栅化（Windows 11 x64 走 WSL 2 `/dev/dxg` DirectX 12 GPU 加速）。
- **纯 Wayland，不含 XWayland。** 仅支持 X11 的旧 Linux GUI 应用无法运行，请优先使用 Wayland 原生应用（Chromium、VS Code、LibreOffice、Inkscape、GIMP、Obsidian、Foot、Nautilus）或 Web 应用。
- **Linux 宿主目前需从源码运行。** 预构建安装包当前提供 macOS（Apple Silicon）与 Windows 11（x64）。

## 从源码构建

需要 Node.js `>= 22`、`pnpm@10`，以及 Apple `container` + Xcode Command Line Tools（macOS）、Docker / Podman（Linux）或 WSL 2 + Rust（Windows）。

```bash
pnpm install
pnpm build
pnpm hub:start                        # http://127.0.0.1:17700
# Linux 下使用 Docker / Podman 启动：
# HI0_VM_RUNTIME=docker pnpm hub:start
```

构建自包含 macOS 应用包或 DMG：

```bash
HI0_BUNDLE_RUNTIME=1 pnpm mac:build   # dist/Hi0.app
pnpm mac:dmg                          # dist/Hi0-*.dmg
```

运行类型检查、单元测试与设计系统校验：

```bash
pnpm typecheck && pnpm test && pnpm design:check
```

## 彻底卸载

在 macOS 上直接将 `Hi0.app` 拖入废纸篓只会移除应用本体，不会自动清理 Linux 运行镜像（`hi0-runtime:v1`）或宿主客户端中的 MCP 配置。如需零残留卸载：

- **应用内一键卸载（推荐）：** 打开 **设置 → 通用 → 卸载 Hi0 Computer**，透明查看本机占用并清理容器与镜像、MCP 配置与 Agent Skill、应用数据/日志/缓存。清理完成后直接把 `Hi0.app` 拖进废纸篓即可。
- **命令行卸载：**
  ```bash
  pnpm hi0 uninstall                    # 仅预览所有检测到的残留项（不删除任何文件）
  pnpm hi0 uninstall --yes --all        # 清理容器/镜像、MCP/Skill、缓存，停止引擎并将 Hi0.app 移至废纸篓
  ```
- **手动清理（若你已直接删掉 `Hi0.app`）：**
  ```bash
  container stop hi0-computer; container delete hi0-computer
  container image delete hi0-runtime:v1
  rm -rf ~/Library/Application\ Support/Hi0 ~/Library/Caches/Hi0 ~/Library/Logs/Hi0 \
         ~/Library/Caches/app.hi0.space ~/Library/WebKit/app.hi0.space \
         ~/Library/Preferences/app.hi0.space.plist ~/.agents/skills/hi0-computer
  ```
  如果你也不再需要 Apple `container` 本身，可先运行 `container system stop`，再执行 `sudo /usr/local/bin/uninstall-container.sh -d`。

---

基于 [Apache-2.0](LICENSE) 发布。第三方开源组件归属与声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

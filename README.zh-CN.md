<p align="center">
  <a href="https://hi0.dev">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/hi0-mark-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="assets/hi0-mark-light.svg" />
      <img alt="Hi0 Computer" src="assets/hi0-mark-light.svg" height="68" />
    </picture>
  </a>
</p>

<h1 align="center">Hi0 Computer</h1>

<p align="center">
  <strong>一台能听、会画、会动手的 AI 电脑。<em>就跑在你的电脑里。</em></strong><br />
  实时全双工语音 · 现场生成交互应用 · 隔离本地 Linux 桌面 · 免费、开源、本地优先。
</p>

<p align="center">
  <a href="https://hi0.dev">官网</a> ·
  <a href="https://github.com/Rowtion/hi0-computer/releases/latest">版本下载</a> ·
  <a href="LICENSE">Apache-2.0</a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

---

**Hi0 Computer v0.4** 是一台运行在你 Mac、Windows 或 Linux 本机内的本地优先 AI 桌面环境。点击桌面悬浮的**灵球（Spirit Orb）**直接开口说话——Hi0 支持实时全双工语音与自然打断，会联网检索真实信源、现场生成高颜值交互卡片与可玩沙箱应用，还能在独立隔离的 Linux 微虚拟机中直接操作真实桌面软件（Chromium、VS Code、LibreOffice、Inkscape、GIMP 等），全程透明可见、随时一键接管。

如果你同时在使用 **Claude Code、Codex、Antigravity、Grok Build 或自定义 MCP 客户端**，Hi0 同样完整保留了 4 工具 Code Mode MCP 接口，让任意外部 Agent 共享同一台实时桌面电脑。

## Hi0 v0.4 核心特性

- **灵球与实时全双工语音（Gemini Live）。** 点击灵球即可开启实时语音，支持流式双语字幕、随时插话打断、回声门控、8 种精选音色与 `<5ms` 本地系统反射（动嘴即可放大字幕、切换音色、切换明暗主题）。不方便说话时按 `⌘K` 唤出极简输入框，单轮回复清爽呈现、不堆砌冗长聊天记录。
- **现场生成交互应用与视觉卡片。** 不再只吐一大段纯文字——Hi0 会带着真实网页信源流式渲染画报级视觉卡片，并在后台现场合成可玩的 HTML5 交互小应用（如棋盘、计算器、看板等）；生成期间你可以继续说话或切去浏览网页，完成后直接交互或收入产物画廊。
- **Material Design 3 极简空间桌面与堆叠窗口卡。** 统一遵循 Google Material Design 3 规范（`packages/design-system/DESIGN.md`）：左上角悬浮「活动记录」卡片流（支持原地展开执行轨迹与定时任务）、灵球旁按需唤出的双行悬浮对话面板、右下角 `⋯` 快捷菜单（Chromium、终端、换一张壁纸、设置），以及支持「单窗口独占 → 平铺画布 → 桌面 1:1 堆叠缩略窗口卡」自然切换的真实应用舞台。
- **纯 Wayland 按窗口直出（最高 120 FPS）。** 窗口由无头 Wayland 合成器（`wland`，STREAM v2）按独立 Surface 实时流式呈现，告别整屏 VNC 糊画质。
- **同时兼容任意外部 MCP Agent。** 通过 Streamable HTTP（`http://127.0.0.1:1108/mcp`）或 stdio（`@hi0/mcp-server`）暴露精简的 4 工具 Code Mode 接口（`hi0_search`、`hi0_execute`、`hi0_screenshot`、`human_takeover`），一键接入 Claude Code、Codex、Antigravity、Grok Build 等客户端。
- **本地纵深安全隔离。** 长期记忆与个性化配置存放于宿主机私有目录（与容器可写 `/workspace` 彻底隔离），禁止 Agent 读取宿主机剪贴板，生成的 HTML 应用在零权限 `node --permission` 子进程中预检，密码自动去敏并由基于 `epoch` 的 `InputArbiter` 自动触发人类接管，容器内物理分离 `guiuser`/`shelluser`，默认启用 RFC1918 出站防火墙，挂载宿主机目录（`/host/<name>`）与 GitHub 推送均需人类显式审批。

## 快速开始

### 1. 安装 Hi0 Computer

- **macOS（Apple Silicon · macOS 15+）：** 从 **[GitHub Releases](https://github.com/Rowtion/hi0-computer/releases/latest)** 下载 `.dmg`，将 `Hi0.app` 拖入 `/Applications` 并打开。首次引导会按需协助安装 [Apple `container`](https://github.com/apple/container)，经你确认后下载 ARM64 Linux 运行时。
- **Windows（Windows 11 x64）：** 从 **[GitHub Releases](https://github.com/Rowtion/hi0-computer/releases/latest)** 下载安装版 `.exe` 或便携版 `.zip` 并启动。首次引导会检测并开启 WSL 2，导入 Linux amd64 运行时（支持 `/dev/dxg` DirectX 12 GPU 加速）。
- **Linux（x64 / arm64）：** 从 **[GitHub Releases](https://github.com/Rowtion/hi0-computer/releases/latest)** 下载便携版 `.AppImage`（支持应用内自动更新）或 Debian/Ubuntu `.deb` 安装包，从桌面应用菜单或终端（`hi0`）直接启动。仅需 Docker（默认）或 Podman（`HI0_VM_RUNTIME=podman`）运行隔离桌面，无需在本机安装 Node.js 或 `pnpm`。

### 2. 30 秒唤醒 Hi0

桌面运行环境就绪后，首启界面直接引导完成一步轻量配置：

1. **填入 Gemini API Key（推荐）：** 从 [Google AI Studio](https://aistudio.google.com/apikey) 获取一个 Key，即可同时解锁 **实时全双工语音 + 桌面 Agent + 现场生成交互应用**。
2. **使用其他模型：** 也支持直接填入 **OpenAI、Anthropic、OpenRouter、DeepSeek、Qwen、Moonshot、Ollama、LM Studio 或自定义中转站**（可在首启或 **设置 → 模型与服务** 中原地添加与切换）。
3. **可选 — 接入外部 AI 应用：** 在 **设置 → 偏好与连接 → 外部 Agent 接入** 一键开启并复制接入地址（或在首启底部点击「接入外部 AI 应用」），连接本机的 Claude Code、Codex、Antigravity、Grok Build 等客户端。

### 3. 上手先试这 3 件事

- **点灵球直接开口问：** 「东京今天天气怎么样？」或「帮我查英伟达最新财报，我要看真实数据和来源」。
- **让它现场做一个交互应用：** 「陪我下盘中国象棋 / 五子棋」——后台合成过程中你可以继续聊天，生成后直接落子对弈。
- **动嘴操控桌面与系统：** 「把字幕调大一点」「换个更温和的声音」，或者点击顶部刘海往壁纸固定常用桌面卡片、把本机文件直接拖到灵球上让它处理。

## 桌面与 MCP 能力演示

https://github.com/user-attachments/assets/174c1cb1-09a3-4b25-90b0-3f0a1eb49930

<p align="center">
  <sub>AI 在独立 Chromium 窗口中操作 Excalidraw 绘制架构图，语义节点与指针全程可见（1.75× 倍速）。</sub>
</p>

### 每一份产物，自动留存 — 产物白板

无论是现场生成的交互应用、画报简报、图表、表格还是截图，都会自动汇聚到统一产物画廊，按时间或类型随时在沙箱 Quick Look 中预览与回溯。

https://github.com/user-attachments/assets/55a094ad-7f95-411e-8754-187b4071bdf3

### 密码自动去敏，AI 什么都看不到 — 即时人类接管

所有密码均自动去敏。遇到输入密码、登录、二次验证等高危行为时，`InputArbiter` 会自动触发人类接管——整个过程 AI 什么都看不到，完成后点 `✓` 即可无缝交回。

https://github.com/user-attachments/assets/b7ac810e-4ff0-4343-82fa-98ceada8f025

## Code Mode MCP 工具面（可选：接入外部 Agent）

除内置的语音与托管 Agent 外，外部客户端也可通过 Streamable HTTP（`http://127.0.0.1:1108/mcp`）、stdio（`@hi0/mcp-server`）或命令行一键接入：

```bash
pnpm hi0 init        # 自动配置已检测到的 MCP 客户端并安装 hi0-computer Skill
pnpm hi0 doctor      # 一键诊断 Node.js、VM 运行时、Hub 状态、客户端与 Skill
```

也可以单独安装官方 Skill：

```bash
npx skills add Rowtion/hi0-computer
```

| 工具 | 作用 |
| :--- | :--- |
| `hi0_search` | 一次性查看在线窗口、已装软件、`/host` 挂载目录、开发端口、控制权状态及按需代码配方。 |
| `hi0_execute` | 在容器内运行预导入 `hi0` SDK 的 Python / JS 脚本（`hi0.app.*`、`hi0.ui.*`、`hi0.files.*`、`hi0.phase()`、`hi0.deliver()`、`hi0.result()`），可设 `includeScreenshot: true` 在同一轮完成视觉验收。 |
| `hi0_screenshot` | 按需截取桌面、单窗口或指定逻辑区域截图。 |
| `human_takeover` | 遇到密码、登录、2FA、验证码、支付或人工确认时暂停并交出控制权。 |

## 架构概览

```text
  Hi0 桌面控制台 (apps/space-console · 原生 macOS WKWebView / Windows WebView2)
    ├── 灵球与实时全双工语音      WebSocket 音频流 + 流式字幕 + 自然打断
    ├── 空间舞台与顶部刘海工作台  Niri 式横向平铺带 + 产物白板 + 桌面卡片
    └── 生成式交互 UI 渲染器      声明式视觉卡片 + 独立预览源隔离 HTML5 应用
            │                                            ▲
            ▼                                            │ 外部 MCP Agent（可选）
  Hi0 Hub (packages/wland-hub) ◄─── Streamable HTTP / stdio (@hi0/mcp-server)
    ├── 托管 Agent 内核 (packages/hi0-managed-agent)
    │     ├── 实时双工语音桥接 (Gemini Live) + <5ms 本地系统反射
    │     ├── 多模型引擎 (libfx) + 宿主机私有 .hi0/ 长期记忆与 SQLite FTS5
    │     └── 隔离 HTML5 应用合成器 (零权限 Node --permission 预检沙箱)
    ├── InputArbiter         基于 epoch 的人机控制权仲裁 + 密码去敏 + 高危自动接管
    ├── DisplayMux           按独立窗口将 Wayland 画面分发到桌面控制台
    └── HostFS 中继          经人类审批的 /host/<project> 宿主机目录挂载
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
> Hi0 Computer `0.4.0` 处于快速迭代的早期公开版本阶段，请勿在沙箱内长期存放不可替代的重要生产数据。

- **自带 API Key（BYOK）。** 实时全双工语音需要 Gemini API Key（所有凭据仅加密保存在你本机密钥链/私有保险库，Hi0 不设云端代理或遥测）；文本与桌面操控支持 Gemini、OpenAI、Anthropic、OpenRouter、Ollama、LM Studio 及兼容中转站。
- **macOS 暂不支持硬件 GPU 直通。** Apple `container` 尚未开放 VirtIO-GPU，macOS 下虚拟机内 Chromium WebGL 走软件光栅化（Windows 11 x64 走 WSL 2 `/dev/dxg` DirectX 12 GPU 加速）。
- **纯 Wayland，不含 XWayland。** 仅支持 X11 的旧 Linux GUI 应用无法运行，请优先使用 Wayland 原生应用（Chromium、VS Code、LibreOffice、Inkscape、GIMP、Obsidian、Foot、Nautilus）或 Web 应用。
- **Linux 桌面安装包。** 预构建安装包覆盖 macOS（Apple Silicon `.dmg`）、Windows 11（`x64` `.exe` / `.zip`）与 Linux（`x64` / `arm64` `.AppImage` 与 `.deb`）。Linux 安装包内置独立 Node.js 运行时与 Hub，通过系统浏览器（Chromium `--app` 模式或 `xdg-open`）打开 Space Console。

## 从源码构建

需要 Node.js `>= 22`、`pnpm@10`，以及 Apple `container` + Xcode Command Line Tools（macOS）、Docker / Podman（Linux）或 WSL 2 + Rust（Windows）。

```bash
pnpm install
pnpm build
pnpm hub:start                        # http://127.0.0.1:1108
# Linux 下使用 Docker / Podman 启动：
# HI0_VM_RUNTIME=docker pnpm hub:start
```

构建自包含 macOS 应用包 / DMG 或 Linux `.AppImage` / `.deb` 安装包：

```bash
HI0_BUNDLE_RUNTIME=1 pnpm mac:build   # dist/Hi0.app
pnpm mac:dmg                          # dist/Hi0-0.4.0.dmg
pnpm linux:build                      # dist/Hi0-0.4.0-linux-<arch>.AppImage 与 .deb
```

运行类型检查、单元测试、设计系统、死代码及发版契约校验：

```bash
pnpm typecheck && pnpm test && pnpm design:check && pnpm deadcode:check && pnpm verify:release -- --offline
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
